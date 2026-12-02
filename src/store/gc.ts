import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, readdir, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseLarvaConfig } from "../core/config.ts";
import { isLarvaError } from "../core/errors.ts";
import { getLarvaHomePaths } from "../core/paths.ts";
import { isRecord } from "../core/predicates.ts";
import type { GcConfig, GcReport, SessionLeaseRecord } from "../core/types.ts";
import { canonicalPath, isErrno, verifyStateRootIfPresent } from "./bounded-read.ts";
import { parseProcessReference, readMetadata } from "./capsule.ts";
import { probeProcessIdentity } from "./process-identity.ts";
import { withReclaimClaim } from "./session-lease.ts";

type GcOptions = Partial<GcConfig> & {
  dry_run?: boolean;
  leases: {
    readonly home: string;
    inspect(taskId: string): Promise<
      | { disposition: "missing" | "invalid" }
      | { disposition: "active" | "uncertain" | "stale"; record: SessionLeaseRecord }
    >;
    reclaim(taskId: string, leaseId: string): Promise<boolean>;
    acquire(taskId: string, state: "gc_unlinking"): Promise<{ release(): Promise<void> }>;
  };
  capsules: Pick<typeof import("./capsule.ts"), "capsuleParentPid" | "inspectCapsule" | "linkedCapsuleRoots">;
};

type Candidate = { path: string; session: boolean; stat: Stats };
const DAY_MS = 86_400_000;

const absent = (error: unknown) => isErrno(error, "ENOENT");
const LEASE_DEBRIS = /^[\s\S]*\.jsonl\.lock\.tmp\.([1-9][0-9]{0,9})\.[a-f0-9]{32}$/;
const GUARD_DEBRIS = /^(?:[\s\S]*\.jsonl\.lock)?\.guard\.tmp\.([1-9][0-9]{0,9})\.[a-f0-9]{32}(?:\.tmp\.[1-9][0-9]{0,9}\.[a-f0-9]{32})?$/;
// Public lease detachment is the commit point; no PID proof is needed afterward.
const RETIRED_LEASE = /^[\s\S]*\.jsonl\.lock\.retired\.([1-9][0-9]{0,9})\.[a-f0-9]{32}$/;
const CAPSULE_DEBRIS = /^\.child-([1-9][0-9]{0,9})-[a-f0-9]{32}\.tmp$/;
const RETIRED_CAPSULE = /^\.child-[1-9][0-9]*-[a-f0-9]+\.retired$/;
const ARTIFACT_DEBRIS = /^\.artifact\.tmp\.([1-9][0-9]{0,9})\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PERSONA_STAGE = /^\.write\.([1-9][0-9]{0,9})\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;
const PERSONA_RETIRED = /^\.write\.([1-9][0-9]{0,9})\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.retired$/;
const PERSONA_FILE_STAGE = /^\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;

async function entry(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

async function names(path: string): Promise<string[]> {
  try {
    return (await entry(path))?.isDirectory() ? (await readdir(path)).sort() : [];
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
}

async function retireCapsule(root: string): Promise<void> {
  const retired = join(dirname(root), `.${basename(root)}.retired`);
  try {
    // Recursive removal can partially succeed. Remove disposable payload first
    // while keeping ownership and links intact until the atomic detach commits.
    await access(root, constants.W_OK | constants.X_OK);
    await access(join(root, "descendants"), constants.W_OK | constants.X_OK);
    for (const name of await readdir(root)) {
      if (name === "owner.json" || name === "descendants") continue;
      await rm(join(root, name), { recursive: true, force: true });
    }
    await rename(root, retired);
  } catch (error) {
    if (!absent(error) || await entry(root)) throw error;
    // Another collector already detached this root.
    return;
  }
  await rm(retired, { recursive: true, force: true }).catch(() => {});
}

async function cleanDebris(
  directory: string, entries: string[], pattern: RegExp,
  ownership: "retired" | "filename" | "guard" | "persona" | "capsule" | "lease" = "filename",
) {
  for (const name of entries) {
    const pid = Number(pattern.exec(name)?.[1]);
    if (!Number.isInteger(pid) || pid > 0x7fff_ffff) continue;
    const path = join(directory, name);
    const info = await entry(path);
    if (!info?.isDirectory() && !info?.isFile()) continue;
    if (ownership !== "retired") {
      const metadata = ownership === "guard" && info.isFile() ? path
        : (ownership === "capsule" || ownership === "persona" || ownership === "lease") && info.isDirectory()
          ? join(path, ownership === "lease" ? "lease.json" : "owner.json") : undefined;
      const value = metadata === undefined ? undefined : await readMetadata(metadata).catch(() => undefined);
      const owner = parseProcessReference((ownership === "capsule" || ownership === "lease") && isRecord(value)
        ? { pid: value.owner_pid, start_token: value.owner_start_token } : value);
      if (await probeProcessIdentity(pid, owner?.pid === pid ? owner.start_token : undefined) !== "exited") continue;
    }
    await rm(path, { recursive: info.isDirectory(), force: true });
  }
}

async function sweepPersonaDebris(directory: string) {
  const entries = await names(directory);
  if (entries.includes(".write.lock")) {
    const path = join(directory, ".write.lock");
    async function readOwner() {
      if (!(await entry(path))?.isDirectory()) return;
      const value = await readMetadata(join(path, "owner.json")).catch(() => undefined);
      const owner = parseProcessReference(value);
      if (owner && isRecord(value) && typeof value.id === "string" && value.id.trim()) return { ...owner, id: value.id };
    }
    const observed = await readOwner();
    if (observed && await probeProcessIdentity(observed.pid, observed.start_token) === "exited") {
      await withReclaimClaim(path, observed.id, async () => {
        const current = await readOwner();
        if (current?.id !== observed.id || current.pid !== observed.pid || current.start_token !== observed.start_token) return false;
        // Untagged file stages can only be swept while the dead lock still
        // excludes all persona writers. Take the census inside the claim.
        for (const name of await names(directory)) {
          if (!PERSONA_FILE_STAGE.test(name)) continue;
          const staged = join(directory, name);
          if ((await entry(staged))?.isFile()) await rm(staged, { force: true });
        }
        const retired = join(directory, `.write.${process.pid}.${randomUUID()}.retired`);
        await rename(path, retired);
        await rm(retired, { recursive: true, force: true }).catch(() => {});
        return true;
      });
    }
  }
  await cleanDebris(directory, entries, PERSONA_STAGE, "persona");
  await cleanDebris(directory, entries, PERSONA_RETIRED, "retired");
  await cleanDebris(directory, entries, GUARD_DEBRIS, "guard");
}

export async function runGc(options: GcOptions): Promise<GcReport> {
  const { dry_run, leases, capsules } = options;
  const canonicalHome = await canonicalPath(leases.home);
  const paths = getLarvaHomePaths(canonicalHome);
  await verifyStateRootIfPresent(canonicalHome);
  const { max_age_days, max_bytes } = parseLarvaConfig({ gc: {
    ...(options.max_age_days === undefined ? {} : { max_age_days: options.max_age_days }),
    ...(options.max_bytes === undefined ? {} : { max_bytes: options.max_bytes }),
  } }).gc;
  const now = Date.now();
  const retention = max_bytes === undefined ? 60_000 : DAY_MS;
  const report: GcReport & { unreconciled_capsules: string[] } = {
    deleted_sessions: 0, deleted_artifacts: 0, deleted_capsules: 0, freed_bytes: 0, remaining_bytes: 0,
    protected_bytes: 0, budget_met: true, unreconciled_capsules: [],
  };
  // Snapshot capsule proof before sweeping leases. Reap only proven-dead
  // roots that no remaining lease or retained capsule depends on.
  const capsuleNames = await names(paths.capsules);
  const roots = new Set<string>();
  const provenDead = new Set<string>();
  const retained = new Set<string>();
  const unreconciled = new Set<string>();
  for (const name of capsuleNames) {
    const root = join(paths.capsules, name);
    if (capsules.capsuleParentPid(canonicalHome, root) === undefined) continue;
    roots.add(root);
    const proof = await capsules.inspectCapsule(canonicalHome, root);
    if (proof?.all_exited) provenDead.add(root);
    else {
      retained.add(root);
      if (proof?.owner_status !== "alive_same") unreconciled.add(root);
    }
  }

  const sessionNames = await names(paths.sessions);
  for (const name of sessionNames) {
    if (!name.endsWith(".jsonl.lock")) continue;
    const path = join(paths.sessions, name.slice(0, -".lock".length));
    let inspection = await leases.inspect(path);
    if (!dry_run && "record" in inspection && (inspection.disposition === "stale" || inspection.disposition === "uncertain")) {
      await leases.reclaim(path, inspection.record.lease_id);
      inspection = await leases.inspect(path);
    }
    if (!("record" in inspection) || inspection.record.capsule_root === null) continue;
    const root = inspection.record.capsule_root;
    if (!(dry_run && inspection.disposition === "stale")) retained.add(root);
    if (inspection.disposition === "uncertain") unreconciled.add(root);
  }

  const links = new Map<string, Set<string>>();
  const incoming = new Map<string, number>();
  let unknownReferences = false;
  for (const root of retained) roots.add(root);
  for (const root of roots) {
    const descendants = new Set<string>();
    try {
      for await (const descendant of capsules.linkedCapsuleRoots(canonicalHome, root)) {
        if (descendant === null) {
          // Readable corruption retains this root and any linked reservations,
          // without blocking collection of unrelated roots.
          retained.add(root);
          unreconciled.add(root);
        } else {
          descendants.add(descendant);
        }
      }
    } catch {
      // An unreadable manifest could name any otherwise collectable reservation.
      unreconciled.add(root);
      unknownReferences = true;
    }
    links.set(root, descendants);
    for (const descendant of descendants) {
      roots.add(descendant);
      incoming.set(descendant, (incoming.get(descendant) ?? 0) + 1);
    }
  }

  if (!unknownReferences) {
    const eligible = (root: string) => provenDead.has(root) && !retained.has(root) && !incoming.get(root);
    const ready = [...provenDead].filter(eligible);
    for (const root of ready) {
      try {
        if (!dry_run) await retireCapsule(root);
      } catch {
        unreconciled.add(root);
        continue;
      }
      report.deleted_capsules++;
      // Retained and failed roots never release their outgoing edges.
      for (const descendant of links.get(root) ?? []) {
        incoming.set(descendant, (incoming.get(descendant) ?? 0) - 1);
        if (eligible(descendant)) ready.push(descendant);
      }
    }
  }
  report.unreconciled_capsules = [...unreconciled].sort();

  if (!dry_run) {
    for (const name of capsuleNames) {
      if (RETIRED_CAPSULE.test(name)) await rm(join(paths.capsules, name), { recursive: true, force: true }).catch(() => {});
    }
    await cleanDebris(paths.sessions, sessionNames, LEASE_DEBRIS, "lease");
    await cleanDebris(paths.sessions, sessionNames, GUARD_DEBRIS, "guard");
    await cleanDebris(paths.sessions, sessionNames, RETIRED_LEASE, "retired");
    await cleanDebris(paths.capsules, capsuleNames, CAPSULE_DEBRIS, "capsule");
    await cleanDebris(paths.artifacts, await names(paths.artifacts), ARTIFACT_DEBRIS);
    await sweepPersonaDebris(paths.personas);
  }

  async function locked(path: string): Promise<boolean> {
    const { disposition } = await leases.inspect(path);
    return disposition !== "missing" && !(dry_run && disposition === "stale");
  }

  const protectedMtime = (stat: Stats) => now - stat.mtimeMs <= retention;
  const rank = (a: Candidate, b: Candidate) => a.stat.mtimeMs - b.stat.mtimeMs || a.path.localeCompare(b.path);
  const deleted = new Set<string>();

  async function census(): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    for (const session of [true, false]) {
      const dir = session ? paths.sessions : paths.artifacts;
      for (const name of await names(dir)) {
        if (!name.endsWith(session ? ".jsonl" : ".txt")) continue;
        const path = join(dir, name);
        if (dry_run && deleted.has(path)) continue;
        const stat = await entry(path);
        if (stat?.isFile()) candidates.push({ path, session, stat });
      }
    }
    return candidates.sort(rank);
  }

  async function remove(candidate: Candidate, minAge: number): Promise<boolean> {
    const { path, session } = candidate;
    if (protectedMtime(candidate.stat) || (session && await locked(path))) return false;
    let lease;
    if (session && !dry_run) {
      try {
        lease = await leases.acquire(path, "gc_unlinking");
      } catch (error) {
        if (isLarvaError(error) && error.code === "LARVA_SESSION_BUSY") return false;
        throw error;
      }
    }
    try {
      const current = await entry(path);
      if (!current?.isFile() || current.dev !== candidate.stat.dev || current.ino !== candidate.stat.ino
          || current.mtimeMs !== candidate.stat.mtimeMs || current.size !== candidate.stat.size
          || protectedMtime(current) || now - current.mtimeMs <= minAge) return false;
      if (!dry_run) {
        try {
          await unlink(path);
        } catch (error) {
          if (absent(error)) return false;
          throw error;
        }
      }
      deleted.add(path);
      if (session) report.deleted_sessions++;
      else report.deleted_artifacts++;
      report.freed_bytes += current.size;
      return true;
    } finally {
      // A release failure may leave a conservative lock, but doesn't undo unlink.
      try { await lease?.release(); } catch { /* Unlink is already committed. */ }
    }
  }

  for (const candidate of await census()) {
    if (now - candidate.stat.mtimeMs > max_age_days * DAY_MS) await remove(candidate, max_age_days * DAY_MS);
  }

  if (max_bytes !== undefined) {
    const remaining = await census();
    let total = remaining.reduce((sum, candidate) => sum + candidate.stat.size, 0);
    for (const candidate of remaining) {
      if (total <= max_bytes) break;
      if (await remove(candidate, DAY_MS)) total -= candidate.stat.size;
    }
  }

  for (const { path, session, stat } of await census()) {
    report.remaining_bytes += stat.size;
    if (protectedMtime(stat) || (session && await locked(path))) report.protected_bytes += stat.size;
  }
  report.budget_met = max_bytes === undefined || report.remaining_bytes <= max_bytes;
  return report;
}

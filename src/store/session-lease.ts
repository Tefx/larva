import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { LarvaError } from "../core/errors.ts";
import { getLarvaHomePaths } from "../core/paths.ts";
import { isRecord } from "../core/predicates.ts";
import type { DiskLockState, SessionLeaseRecord } from "../core/types.ts";
import { canonicalPath, isErrno, requireStateDirectory } from "./bounded-read.ts";
import * as capsule from "./capsule.ts";
import { captureProcessIdentity, probeProcessIdentity, type ProcessIdentity } from "./process-identity.ts";
import { MAX_SESSION_NAME_BYTES } from "./session-index.ts";

type LeaseIO = Pick<typeof import("./capsule.ts"),
  "privateDirectory" | "readMetadata" | "writeMetadata" | "isPid"
  | "capsuleParentPid" | "inspectCapsule" | "readCapsuleOwner"
>;
type StoredLease = SessionLeaseRecord & { owner_start_token?: string; child_start_token?: string };
type Inspection =
  | { disposition: "missing" | "invalid" }
  | { disposition: "active" | "uncertain" | "stale"; record: StoredLease };
type LeaseHandle = {
  lease_id: string;
  markSpawning(capsuleRoot: string): Promise<void>;
  markRunning(child: number | ProcessIdentity): Promise<void>;
  markUnreconciled(): Promise<void>;
  /** Called by the owner only after ownership settlement (or before spawn). */
  release(): Promise<void>;
};

const LEASE_KEYS = ["lease_id", "owner_pid", "owner_start_token", "state", "child_pid", "child_start_token", "capsule_root"];
const randomId = () => randomBytes(16).toString("hex");

/** Serialize recovery for one observed instance; the callback must recheck its ID before mutation. */
export async function withReclaimClaim(path: string, observedId: string, recover: () => Promise<boolean>): Promise<boolean> {
  const prefix = createHash("sha256").update(observedId).digest("hex");
  const stage = join(dirname(path), `.guard.tmp.${process.pid}.${randomId()}`);
  await capsule.writeMetadata(stage, await captureProcessIdentity() ?? { pid: process.pid });
  try {
    for (let slot = 0; ; slot++) {
      const candidate = join(path, `.reclaim.${prefix}.${slot}`);
      try {
        await link(stage, candidate);
        break;
      } catch (error) {
        if (isErrno(error, "ENOENT")) return false;
        if (!isErrno(error, "EEXIST")) throw error;
      }
      try {
        // Never recycle slots. Removing the private source drops the claim's
        // link count and settles it, without rewriting the shared pathname.
        const info = await lstat(candidate);
        if (!info.isFile()) return false;
        const guard = await capsule.readMetadata(candidate);
        if (isRecord(guard) && guard.done === true) continue;
        const owner = capsule.parseProcessReference(guard);
        if (!owner || (info.nlink !== 1 && await probeProcessIdentity(owner.pid, owner.start_token) !== "exited")) return false;
      } catch {
        return false;
      }
    }
    return await recover();
  } finally {
    await rm(stage, { force: true }).catch(() => {});
  }
}

export function createSessionLeaseStore(home: string, io: LeaseIO = capsule) {
  const configuredSessions = getLarvaHomePaths(home).sessions;

  async function lockPath(taskId: string) {
    const canonicalHome = await canonicalPath(home);
    const sessions = getLarvaHomePaths(canonicalHome).sessions;
    if (!taskId.endsWith(".jsonl") || taskId.includes("\0") || resolve(taskId) !== taskId
        || (dirname(taskId) !== sessions && dirname(taskId) !== configuredSessions)) {
      throw new LarvaError("LARVA_SESSION_INVALID", "Expected a contained .jsonl task_id.");
    }
    return { path: join(sessions, `${basename(taskId)}.lock`), canonicalHome };
  }

  function parseRecord(value: unknown, canonicalHome: string): StoredLease | undefined {
    if (!isRecord(value) || Object.keys(value).some(key => !LEASE_KEYS.includes(key))) return undefined;
    const { lease_id, state, owner_pid, owner_start_token, child_pid, child_start_token, capsule_root } = value;
    if (typeof lease_id !== "string" || !lease_id.trim() || !io.isPid(owner_pid)
        || (owner_start_token !== undefined && !capsule.isStartToken(owner_start_token))
        || (child_start_token !== undefined && (!io.isPid(child_pid) || !capsule.isStartToken(child_start_token)))) return undefined;
    const owner = { lease_id, owner_pid, ...(owner_start_token === undefined ? {} : { owner_start_token }) };
    if ((state === "reserving" || state === "gc_unlinking") && child_pid === null && capsule_root === null) {
      return { ...owner, state, child_pid, capsule_root };
    }
    if (typeof capsule_root !== "string" || io.capsuleParentPid(canonicalHome, capsule_root) !== owner_pid) return undefined;
    if (state === "spawning" && child_pid === null) return { ...owner, state, child_pid, capsule_root };
    const childToken = child_start_token === undefined ? {} : { child_start_token };
    if (state === "running" && io.isPid(child_pid)) return { ...owner, state, child_pid, capsule_root, ...childToken };
    if (state === "unreconciled" && (child_pid === null || io.isPid(child_pid))) {
      return { ...owner, state, child_pid, capsule_root, ...childToken };
    }
    return undefined;
  }

  async function read(path: string, canonicalHome: string): Promise<StoredLease | "missing" | "invalid"> {
    try {
      await requireStateDirectory(dirname(path));
      if (!(await lstat(path)).isDirectory()) return "invalid";
    } catch (error) {
      return isErrno(error, "ENOENT") ? "missing" : "invalid";
    }
    try {
      return parseRecord(await io.readMetadata(join(path, "lease.json")), canonicalHome) ?? "invalid";
    } catch {
      // Present but unreadable is not equivalent to no lease.
      return "invalid";
    }
  }

  const probeOwner = (record: StoredLease) => probeProcessIdentity(record.owner_pid, record.owner_start_token);
  const sameLeaseOwner = (a: StoredLease, b: StoredLease) => a.lease_id === b.lease_id
    && a.owner_pid === b.owner_pid && a.owner_start_token === b.owner_start_token;

  async function assessExited(record: StoredLease, canonicalHome: string): Promise<"uncertain" | "stale"> {
    if (record.capsule_root === null) return "stale";
    const child = record.child_pid === null ? null : { pid: record.child_pid, start_token: record.child_start_token };
    const proof = await io.inspectCapsule(canonicalHome, record.capsule_root, child);
    return proof?.all_exited ? "stale" : "uncertain";
  }

  async function inspect(taskId: string): Promise<Inspection> {
    const { path, canonicalHome } = await lockPath(taskId);
    if (Buffer.byteLength(basename(taskId)) > MAX_SESSION_NAME_BYTES) return { disposition: "invalid" };
    const observed = await read(path, canonicalHome);
    if (typeof observed === "string") return { disposition: observed };
    const status = await probeOwner(observed);
    if (status !== "exited") {
      return { disposition: status === "alive_same" && observed.state !== "unreconciled" ? "active" : "uncertain", record: observed };
    }
    // Use the dead owner's final state, not a pre-exit snapshot of its intent.
    const record = await read(path, canonicalHome);
    if (typeof record === "string") return { disposition: record };
    if (!sameLeaseOwner(record, observed)) return { disposition: "uncertain", record };
    return { disposition: await assessExited(record, canonicalHome), record };
  }

  async function diskLockState(taskId: string): Promise<DiskLockState> {
    const lease = await inspect(taskId);
    if (lease.disposition === "missing" || lease.disposition === "stale") return "unlocked";
    if (lease.disposition !== "active") return "unreconciled";
    return lease.record.owner_pid === process.pid ? "active_local" : "active_external";
  }

  async function detach(path: string): Promise<void> {
    // Never remove lease.json at the public path while the directory is installed.
    const detached = `${path}.retired.${process.pid}.${randomId()}`;
    await rename(path, detached);
    // Detach is the commit point; cleanup of a private tombstone cannot undo it.
    await rm(detached, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Claim immutable slots scoped to this lease ID. Never recycle a slot: a delayed
   * contender could otherwise mistake a successor's guard for its own. A dead or
   * settled guard permits trying the next slot without ever unlinking a guard.
   */
  async function reclaimLock({ path, canonicalHome }: Awaited<ReturnType<typeof lockPath>>, observedId: string): Promise<boolean> {
    const observed = await read(path, canonicalHome);
    if (typeof observed === "string" || observed.lease_id !== observedId || await probeOwner(observed) !== "exited") return false;
    // Read the final intent only after exit, before installing an immutable guard slot.
    const final = await read(path, canonicalHome);
    if (typeof final === "string" || !sameLeaseOwner(final, observed)) return false;
    if (final.state !== "spawning" && await assessExited(final, canonicalHome) !== "stale") return false;

    return withReclaimClaim(path, observedId, async () => {
      const current = await read(path, canonicalHome);
      if (typeof current === "string" || !sameLeaseOwner(current, final)) return false;
      if (await assessExited(current, canonicalHome) === "stale") {
        await detach(path);
        return true;
      }
      if (current.state === "spawning") {
        await io.writeMetadata(join(path, "lease.json"), { ...current, state: "unreconciled" });
      }
      return false;
    });
  }

  async function acquire(taskId: string, state: "reserving" | "gc_unlinking" = "reserving"): Promise<LeaseHandle> {
    const target = await lockPath(taskId);
    if (Buffer.byteLength(basename(taskId)) > MAX_SESSION_NAME_BYTES) {
      throw new LarvaError("LARVA_SESSION_INVALID", `Session filename exceeds ${MAX_SESSION_NAME_BYTES} UTF-8 bytes.`);
    }
    const { path, canonicalHome } = target;
    const lease_id = randomId();
    const temp = `${path}.tmp.${process.pid}.${lease_id}`;
    const owner_pid = process.pid;
    const owner_start_token = (await captureProcessIdentity())?.start_token;
    const initial: StoredLease = { lease_id, owner_pid, owner_start_token, state, child_pid: null, capsule_root: null };
    const busy = () => new LarvaError("LARVA_SESSION_BUSY", "Session already has an active or unreconciled lease.");
    await io.privateDirectory(dirname(path));
    await mkdir(temp, { mode: 0o700 });
    try {
      await io.writeMetadata(join(temp, "lease.json"), initial);
      const current = await read(path, canonicalHome);
      if (current === "invalid") throw busy();
      if (typeof current !== "string" && !await reclaimLock(target, current.lease_id)) throw busy();
      try {
        await rename(temp, path);
      } catch (error) {
        if (isErrno(error, "EEXIST") || isErrno(error, "ENOTEMPTY") || isErrno(error, "ENOTDIR")) throw busy();
        throw error;
      }
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
    }

    // Queue calls on this handle so two owner transitions cannot read the same
    // pre-image and publish in reverse order. External reclaim needs owner exit proof.
    let settled = Promise.resolve();
    function mutate(operation: (current: StoredLease) => Promise<void>): Promise<void> {
      const next = settled.then(async () => {
        const current = await read(path, canonicalHome);
        if (typeof current === "string" || current.lease_id !== lease_id) throw busy();
        await operation(current);
      });
      settled = next.catch(() => {});
      return next;
    }

    async function publish(next: StoredLease): Promise<void> {
      await io.writeMetadata(join(path, "lease.json"), next);
    }

    async function ownedCapsule(root: string, state: "reserving" | "spawning") {
      await requireStateDirectory(dirname(root));
      if (!(await lstat(root)).isDirectory()) throw busy();
      const owner = await io.readCapsuleOwner(root);
      if (owner.owner_pid !== owner_pid || owner.state !== state
          || (owner.owner_start_token !== undefined && owner.owner_start_token !== owner_start_token)) throw busy();
      return owner;
    }

    return {
      lease_id,
      markSpawning: capsule_root => mutate(async current => {
        if (current.state !== "reserving" || io.capsuleParentPid(canonicalHome, capsule_root) !== process.pid) throw busy();
        const owner = await ownedCapsule(capsule_root, "reserving");
        if (!owner_start_token || current.owner_start_token !== owner_start_token || owner.owner_start_token !== owner_start_token
            || await probeProcessIdentity(owner_pid, owner_start_token) !== "alive_same") {
          throw new LarvaError("LARVA_CHILD_START_FAILED", "Could not verify the live Pi child owner process identity.");
        }
        // Write capsule intent first. An interruption between these writes may
        // retain an orphan, but can never erase ambiguous spawn evidence.
        await io.writeMetadata(join(capsule_root, "owner.json"), { ...owner, state: "spawning" });
        await publish({ ...current, state: "spawning", capsule_root });
      }),
      markRunning: child => mutate(async current => {
        // Numeric callers do not attest which process instance they spawned.
        const child_pid = typeof child === "number" ? child : child.pid;
        const child_start_token = typeof child === "number" ? undefined : child.start_token;
        if (current.state !== "spawning" || !io.isPid(child_pid)) throw busy();
        const owner = await ownedCapsule(current.capsule_root, "spawning");
        await io.writeMetadata(join(current.capsule_root, "owner.json"), { ...owner, state: "running", child_pid, child_start_token });
        await publish({ ...current, state: "running", child_pid, child_start_token });
      }),
      markUnreconciled: () => mutate(async current => {
        if (current.state === "unreconciled") return;
        if (current.state !== "spawning" && current.state !== "running") throw busy();
        await publish({ ...current, state: "unreconciled" });
      }),
      release: () => mutate(() => detach(path)),
    };
  }

  return { home, acquire, inspect, diskLockState,
    async reclaim(taskId: string, observedId: string) {
      const target = await lockPath(taskId);
      return Buffer.byteLength(basename(taskId)) <= MAX_SESSION_NAME_BYTES && reclaimLock(target, observedId);
    },
  };
}

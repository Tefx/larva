import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, opendir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { LarvaError } from "../core/errors.ts";
import { getLarvaHomePaths, resolveExtensionSources } from "../core/paths.ts";
import { isRecord } from "../core/predicates.ts";
import { canonicalPath, isErrno, readBoundedRegularBytes, readBoundedRegularText, requireStateDirectory } from "./bounded-read.ts";
import { captureProcessIdentity, probeProcessIdentity, type ProcessIdentity } from "./process-identity.ts";

export { isErrno } from "./bounded-read.ts";

const { O_NOFOLLOW, R_OK, X_OK } = constants;
const CAPSULE_NAME = /^child-([1-9][0-9]*)-[a-f0-9]+$/;
const MAX_TREE_DEPTH = 100;
const MAX_CENSUS_ENTRIES = 10_000;

type OwnerState = "reserving" | "spawning" | "running" | "unreconciled";
type CapsuleOwner = {
  owner_pid: number; owner_start_token?: string; state: OwnerState;
  child_pid?: number | null; child_start_token?: string; spawn_token?: string;
};
type ProcessReference = { pid: number; start_token?: string };

export function isStartToken(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseProcessReference(value: unknown): ProcessReference | undefined {
  if (!isRecord(value) || !isPid(value.pid) || (value.start_token !== undefined && !isStartToken(value.start_token))) return undefined;
  return { pid: value.pid, start_token: value.start_token };
}

type CapsuleOptions = {
  home: string;
  pi_agent_dir: string;
  user_home?: string;
  extension_sources: readonly string[];
};

export function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
}

/** Alive, inaccessible, or indeterminate are all non-reclaimable. */
export function pidExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isErrno(error, "ESRCH");
  }
}

export async function privateDirectory(path: string): Promise<void> {
  try {
    const entry = await requireStateDirectory(path, true);
    if ((entry.mode & 0o077) === 0) return;
  } catch {
    throw new LarvaError("LARVA_STORE_WRITE_FAILED", `Cannot prepare private state directory: ${path}`);
  }
  throw new LarvaError("LARVA_STORE_WRITE_FAILED", `Expected a private state directory: ${path}`);
}

/** Bounded, non-blocking reads of managed metadata, without following a final symlink. */
export async function readMetadata(path: string): Promise<unknown> {
  return JSON.parse(await readBoundedRegularText(path, { maxBytes: 65_536, flags: O_NOFOLLOW }));
}

export async function writeMetadata(path: string, value: object): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > 65_536) throw new LarvaError("LARVA_STORE_WRITE_FAILED", "Metadata exceeds the write limit.");
  const temp = `${path}.tmp.${process.pid}.${randomBytes(16).toString("hex")}`;
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

const missingBase = (error: unknown) => isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR");

async function snapshotPiConfig(agentDir: string, name: "settings.json" | "models.json") {
  const path = join(agentDir, name);
  try {
    // Distinguish an absent entry from a present but invalid/dangling symlink.
    const entry = await lstat(path).catch(error => { if (!missingBase(error)) throw error; });
    if (!entry) return undefined;
    return (await readBoundedRegularBytes(await realpath(path), { maxBytes: 1_048_576, flags: O_NOFOLLOW })).bytes;
  } catch {
    throw new LarvaError("LARVA_CONFIG_INVALID", `Pi ${name} must be a readable regular file of at most 1 MiB.`);
  }
}

/** Check exactly the models.json admission used by capsule creation, without writing state. */
export async function verifyBaseModelsForCapsule(agentDir: string): Promise<void> {
  await snapshotPiConfig(agentDir, "models.json");
}

const privatePiEntries = new Set(["settings.json", "models.json", "sessions", "backups", "crashes.json"]);
async function projectPiResources(base: string, agentDir: string) {
  const entries = await opendir(base).catch(error => { if (!missingBase(error)) throw error; });
  if (!entries) return;
  for await (const { name } of entries) {
    const folded = name.toLowerCase();
    if (privatePiEntries.has(folded) || folded.endsWith("-debug.log") || folded.endsWith(".lock")) continue;
    let target: string, info: Awaited<ReturnType<typeof stat>>;
    try {
      target = await realpath(join(base, name));
      info = await stat(target);
    } catch (error) {
      if (missingBase(error) || isErrno(error, "ELOOP")) continue;
      throw error;
    }
    if (info.isFile() || info.isDirectory()) await symlink(target, join(agentDir, name), info.isDirectory() ? "dir" : "file");
  }
}

export type CreatedCapsule = {
  root: string; agent_dir: string; settings_path: string; models_path?: string; extension_sources: string[]; spawn_token: string;
};

export async function createCapsule(options: CapsuleOptions): Promise<CreatedCapsule> {
  const home = await canonicalPath(options.home);
  const capsules = getLarvaHomePaths(home).capsules;
  const root = join(capsules, `child-${process.pid}-${randomBytes(16).toString("hex")}`);
  await privateDirectory(capsules);
  const [extension_sources, settings, models, identity] = await Promise.all([
    resolveExtensionSources(options.extension_sources, {
      larvaHome: home,
      userHome: options.user_home ?? homedir(),
      piAgentDir: options.pi_agent_dir,
      realpath,
      async assertReadable(path) {
        const entry = await stat(path);
        if (!entry.isDirectory() && !entry.isFile()) throw new Error("Expected file or directory.");
        await access(path, entry.isDirectory() ? R_OK | X_OK : R_OK);
      },
    }),
    snapshotPiConfig(options.pi_agent_dir, "settings.json"),
    snapshotPiConfig(options.pi_agent_dir, "models.json"),
    captureProcessIdentity(),
  ]);
  const spawn_token = randomBytes(16).toString("hex");
  const agent_dir = join(root, "agent");
  const settings_path = join(agent_dir, "settings.json");
  const models_path = models === undefined ? undefined : join(agent_dir, "models.json");
  const staged = join(capsules, `.${basename(root)}.tmp`);
  const stagedAgent = join(staged, "agent");
  await mkdir(staged, { mode: 0o700 });
  try {
    await mkdir(join(staged, "descendants"), { mode: 0o700 });
    await mkdir(stagedAgent, { mode: 0o700 });
    await writeFile(join(stagedAgent, "settings.json"), settings ?? "{}\n", { mode: 0o600, flag: "wx" });
    if (models !== undefined) await writeFile(join(stagedAgent, "models.json"), models, { mode: 0o600, flag: "wx" });
    await projectPiResources(options.pi_agent_dir, stagedAgent);
    await writeMetadata(join(staged, "owner.json"), {
      owner_pid: process.pid, owner_start_token: identity?.start_token, state: "reserving", child_pid: null, spawn_token,
    } satisfies CapsuleOwner);
    await rename(staged, root);
    return { root, agent_dir, settings_path, models_path, extension_sources, spawn_token };
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export function capsuleParentPid(home: string, root: string): number | undefined {
  if (dirname(root) !== getLarvaHomePaths(home).capsules) return undefined;
  const match = CAPSULE_NAME.exec(basename(root));
  if (!match || join(dirname(root), match[0]) !== root) return undefined;
  const pid = Number(match[1]);
  return isPid(pid) ? pid : undefined;
}

export async function readCapsuleOwner(root: string): Promise<CapsuleOwner> {
  const value = await readMetadata(join(root, "owner.json"));
  if (!isRecord(value) || Object.keys(value).some(key => ![
    "owner_pid", "owner_start_token", "state", "child_pid", "child_start_token", "spawn_token",
  ].includes(key))) {
    throw new Error("Invalid capsule owner metadata.");
  }
  const { owner_pid, owner_start_token, state, child_pid, child_start_token, spawn_token } = value;
  if (!isPid(owner_pid) || (state !== "reserving" && state !== "spawning" && state !== "running" && state !== "unreconciled")
      || (owner_start_token !== undefined && !isStartToken(owner_start_token))
      || (child_pid != null && !isPid(child_pid))
      || (child_start_token !== undefined && (!isPid(child_pid) || !isStartToken(child_start_token)))
      || (spawn_token !== undefined && (typeof spawn_token !== "string" || !/^[a-f0-9]{32}$/.test(spawn_token)))
      || (state === "running" && !isPid(child_pid)) || ((state === "reserving" || state === "spawning") && isPid(child_pid))) {
    throw new Error("Invalid capsule owner metadata.");
  }
  return { owner_pid, owner_start_token, state, child_pid, child_start_token, spawn_token };
}

type DescendantRecord = { child?: ProcessReference; linked?: { root: string; owner: number } };

async function* readDescendants(home: string, dir: string, names: readonly string[]): AsyncGenerator<DescendantRecord | undefined> {
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const record = await readMetadata(join(dir, name)).catch(() => undefined);
    if (!isRecord(record) || Object.keys(record).some(key => key !== "pid" && key !== "start_token" && key !== "capsule_root")) {
      yield undefined;
      continue;
    }
    const { pid, start_token, capsule_root: root } = record;
    const child = parseProcessReference(record);
    const owner = typeof root === "string" ? capsuleParentPid(home, root) : undefined;
    if ((!child && (pid !== undefined || start_token !== undefined)) || (!child && owner === undefined)) {
      yield undefined;
      continue;
    }
    yield typeof root === "string" && owner !== undefined ? { child, linked: { root, owner } }
      : root === undefined ? { child } : undefined;
  }
}

function descendantCensus() {
  let remaining = MAX_CENSUS_ENTRIES;
  return async (dir: string): Promise<string[]> => {
    const names: string[] = [];
    for await (const entry of await opendir(dir)) {
      if (--remaining < 0) throw new Error("Capsule proof exceeds the census limit.");
      names.push(entry.name);
    }
    return names.sort();
  };
}

/** Direct edges for GC's whole-census ordering, including edges without PID proof. */
export async function linkedCapsuleRoots(home: string, root: string): Promise<Set<string>> {
  const dir = join(root, "descendants");
  const links = new Set<string>();
  const canonicalHome = await canonicalPath(home);
  if (capsuleParentPid(canonicalHome, root) === undefined) throw new Error("Invalid capsule path.");
  await requireStateDirectory(dirname(root));
  if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory()) throw new Error("Invalid capsule descendant directory.");
  for await (const record of readDescendants(canonicalHome, dir, await descendantCensus()(dir))) {
    if (!record) throw new Error("Invalid capsule descendant record.");
    if (record.linked) links.add(record.linked.root);
  }
  return links;
}

async function readCapsuleChildren(root: string, owner: CapsuleOwner, expected?: number | ProcessReference | null) {
  const children: ProcessReference[] = [];
  if (expected != null) children.push(typeof expected === "number" ? { pid: expected } : expected);
  if (owner.child_pid != null) children.push({ pid: owner.child_pid, start_token: owner.child_start_token });
  let complete = true;
  try {
    const value = await readMetadata(join(root, "child_self.json"));
    const self = parseProcessReference(value);
    if (!self || !isRecord(value) || Object.keys(value).some(key => key !== "pid" && key !== "start_token")) {
      throw new Error("Invalid capsule PID record.");
    }
    children.push(self);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) complete = false;
  }
  // Tokenless records of the same child add no evidence when a token is known.
  const unique = children.filter(({ pid, start_token }, index) => start_token === undefined
    ? !children.some((other, i) => other.pid === pid && (other.start_token !== undefined || i < index))
    : !children.slice(0, index).some(other => other.pid === pid && other.start_token === start_token));
  return { children: unique, complete };
}

const probe = ({ pid, start_token }: ProcessReference) => probeProcessIdentity(pid, start_token);

/** Discover only live, verified identities. A census is not itself an exit proof. */
export async function inspectDescendantPids(home: string, root: string): Promise<{
  identities: ProcessIdentity[]; pids: number[]; complete: boolean;
}> {
  const seen = new Set<string>();
  const identities = new Map<number, ProcessIdentity>();
  const records = descendantCensus();
  let complete = true;
  async function observe(child: ProcessReference) {
    const status = await probe(child);
    if (status === "alive_same" && child.start_token !== undefined) {
      identities.set(child.pid, { pid: child.pid, start_token: child.start_token });
    } else if (status === "indeterminate") complete = false;
    return status;
  }
  async function visit(canonicalHome: string, path: string, ownerPid: number, depth: number, expected?: ProcessReference): Promise<void> {
    if (depth > MAX_TREE_DEPTH || seen.has(path) || !(await lstat(path)).isDirectory()) throw new Error("Invalid capsule tree.");
    seen.add(path);
    let state: OwnerState | undefined;
    try {
      const owner = await readCapsuleOwner(path);
      if (owner.owner_pid !== ownerPid) throw new Error("Capsule owner does not match its path.");
      state = owner.state;
      const evidence = await readCapsuleChildren(path, owner, expected);
      for (const child of evidence.children) await observe(child);
      if (!evidence.complete || (state === "reserving" ? evidence.children.length !== 0 : evidence.children.length === 0)) complete = false;
    } catch {
      complete = false;
      if (expected) await observe(expected);
    }
    const dir = join(path, "descendants");
    if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid descendant directory.");
    const names = await records(dir);
    if (state === "reserving" && names.length !== 0) complete = false;
    for await (const record of readDescendants(canonicalHome, dir, names)) {
      if (!record) { complete = false; continue; }
      const { child, linked } = record;
      if (!linked) {
        if (child) await observe(child);
        continue;
      }
      try { await visit(canonicalHome, linked.root, linked.owner, depth + 1, child); }
      catch (error) {
        if (!(child && await observe(child) === "exited" && isErrno(error, "ENOENT")
            && await probeProcessIdentity(linked.owner) === "exited")) complete = false;
      }
    }
  }
  try {
    const canonicalHome = await canonicalPath(home);
    const owner = capsuleParentPid(canonicalHome, root);
    if (owner === undefined) throw new Error("Invalid capsule path.");
    await requireStateDirectory(dirname(root));
    await visit(canonicalHome, root, owner, 0);
  } catch {
    complete = false;
  }
  return { identities: [...identities.values()], pids: [...identities.keys()], complete };
}

type CapsuleProof = {
  all_exited: boolean; has_child: boolean; state: OwnerState;
  owner_status: Awaited<ReturnType<typeof probeProcessIdentity>>;
};

/** Live settlement permits only this process as the root owner; every descendant owner must be exited. */
export async function inspectCapsule(
  home: string, root: string, leaseChild?: number | ProcessReference | null, ownerMode: "exited" | "live" = "exited",
): Promise<CapsuleProof | undefined> {
  const seen = new Set<string>();
  const records = descendantCensus();

  async function inspect(canonicalHome: string, root: string, ppid: number, expected: typeof leaseChild, depth: number): Promise<CapsuleProof> {
    if (depth > MAX_TREE_DEPTH || seen.has(root) || !(await lstat(root)).isDirectory()) {
      throw new Error("Invalid capsule tree.");
    }
    seen.add(root);
    const ownedHere = depth === 0 && ownerMode === "live";
    const observed = await readCapsuleOwner(root);
    if (observed.owner_pid !== ppid) throw new Error("Capsule owner does not match its path.");
    const owner_status = await probeProcessIdentity(ppid, observed.owner_start_token);
    const ownerSettled = ownedHere ? ppid === process.pid && owner_status === "alive_same" : owner_status === "exited";
    // A writer may have published spawn intent between the first read and exit.
    const owner = owner_status === "exited" ? await readCapsuleOwner(root) : observed;
    if (owner.owner_pid !== ppid || owner.owner_start_token !== observed.owner_start_token || owner.spawn_token !== observed.spawn_token) {
      throw new Error("Capsule owner changed during inspection.");
    }
    const proof = { all_exited: false, has_child: owner.child_pid != null, state: owner.state, owner_status };
    if (!ownerSettled) return proof;
    const { children, complete } = await readCapsuleChildren(root, owner, expected);
    proof.has_child = children.length > 0;
    if (!complete) return proof;
    if (owner.state === "reserving" ? proof.has_child : !proof.has_child) return proof;
    if (ownedHere && expected != null && children.length !== 1) return proof;
    for (const child of children) if (await probe(child) !== "exited") return proof;

    // Start the census only once the processes that publish records have exited.
    const descendants = join(root, "descendants");
    const before = await lstat(descendants, { bigint: true });
    if (!before.isDirectory()) throw new Error("Invalid descendant directory.");
    const names = await records(descendants);
    if (owner.state === "reserving" && names.length !== 0) return proof;
    for await (const record of readDescendants(canonicalHome, descendants, names)) {
      if (!record) throw new Error("Invalid descendant record.");
      const { child, linked } = record;
      if (!linked) {
        if (!child || await probe(child) !== "exited") return proof;
        continue;
      }
      if (seen.has(linked.root)) return proof;
      try {
        await lstat(linked.root);
      } catch (error) {
        // Only a published, exited child can stand in for a retired capsule.
        if (!isErrno(error, "ENOENT")) throw error;
        if (!child || await probe(child) !== "exited" || await probeProcessIdentity(linked.owner) !== "exited") return proof;
        continue;
      }
      if (!(await inspect(canonicalHome, linked.root, linked.owner, child, depth + 1)).all_exited) return proof;
    }
    const finalNames = await records(descendants);
    const after = await lstat(descendants, { bigint: true });
    proof.all_exited = before.dev === after.dev && before.ino === after.ino
      && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
      && finalNames.length === names.length && finalNames.every((name, index) => name === names[index]);
    return proof;
  }

  try {
    const canonicalHome = await canonicalPath(home);
    const ppid = capsuleParentPid(canonicalHome, root);
    if (ppid !== undefined) {
      await requireStateDirectory(dirname(root));
      return await inspect(canonicalHome, root, ppid, leaseChild, 0);
    }
  } catch {
    // Missing, partial, malformed, or over-limit evidence is not proof.
  }
  return undefined;
}

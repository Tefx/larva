import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, opendir, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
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
  child_pid?: number | null; child_start_token?: string;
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
  root: string; agent_dir: string; settings_path: string; models_path?: string; extension_sources: string[];
};

export async function createCapsule(options: CapsuleOptions): Promise<CreatedCapsule> {
  const home = await canonicalPath(options.home);
  const capsules = getLarvaHomePaths(home).capsules;
  const root = join(capsules, `child-${process.pid}-${randomBytes(16).toString("hex")}`);
  const identity = await captureProcessIdentity(process.pid);
  if (!identity) throw new LarvaError("LARVA_CHILD_START_FAILED", "Could not verify the live Pi child owner process identity.");
  await privateDirectory(capsules);
  const [extension_sources, settings, models] = await Promise.all([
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
  ]);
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
      owner_pid: process.pid, owner_start_token: identity.start_token, state: "reserving", child_pid: null,
    } satisfies CapsuleOwner);
    await rename(staged, root);
    return { root, agent_dir, settings_path, models_path, extension_sources };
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
    "owner_pid", "owner_start_token", "state", "child_pid", "child_start_token",
  ].includes(key))) {
    throw new Error("Invalid capsule owner metadata.");
  }
  const { owner_pid, owner_start_token, state, child_pid, child_start_token } = value;
  if (!isPid(owner_pid) || (state !== "reserving" && state !== "spawning" && state !== "running" && state !== "unreconciled")
      || (owner_start_token !== undefined && !isStartToken(owner_start_token))
      || (child_pid != null && !isPid(child_pid))
      || (child_start_token !== undefined && (!isPid(child_pid) || !isStartToken(child_start_token)))
      || (state === "running" && !isPid(child_pid)) || ((state === "reserving" || state === "spawning") && isPid(child_pid))) {
    throw new Error("Invalid capsule owner metadata.");
  }
  return { owner_pid, owner_start_token, state, child_pid, child_start_token };
}

/** Only the live owner with positive no-fork proof may withdraw spawn intent. */
export async function restoreUnforkedCapsule(root: string): Promise<void> {
  const owner = await readCapsuleOwner(root);
  if (owner.state === "reserving") return; // Includes failure before either intent write.
  if (owner.state !== "spawning" || owner.owner_pid !== process.pid
      || await probeProcessIdentity(owner.owner_pid, owner.owner_start_token) !== "alive_same") {
    throw new Error("Cannot withdraw capsule spawn intent without live ownership.");
  }
  await writeMetadata(join(root, "owner.json"), {
    owner_pid: owner.owner_pid, owner_start_token: owner.owner_start_token, state: "reserving", child_pid: null,
  } satisfies CapsuleOwner);
}

type DescendantRecord = { child?: ProcessReference; linked?: { root: string; owner: number } };

// undefined means the entry disappeared.
async function* readDescendants(
  home: string, dir: string, names: readonly string[],
): AsyncGenerator<DescendantRecord | { error: unknown } | { malformed: string } | undefined> {
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let record: unknown;
    try {
      record = await readMetadata(join(dir, name));
    } catch (error) {
      if (!(error instanceof SyntaxError)
          && !(error instanceof TypeError && isErrno(error, "ERR_ENCODING_INVALID_ENCODED_DATA"))) {
        yield isErrno(error, "ENOENT") ? undefined : { error };
        continue;
      }
    }
    if (isRecord(record) && Object.keys(record).every(key => key === "pid" || key === "start_token" || key === "capsule_root")) {
      const { pid, start_token, capsule_root: root } = record;
      const child = parseProcessReference(record);
      if (child || (pid === undefined && start_token === undefined)) {
        const owner = typeof root === "string" ? capsuleParentPid(home, root) : undefined;
        if (typeof root === "string" && owner !== undefined) {
          yield { child, linked: { root, owner } };
          continue;
        }
        if (root === undefined && child) {
          yield { child };
          continue;
        }
      }
    }
    yield { malformed: name };
  }
}

/** Yield direct links (including retention hints) and null for malformed entries; throw if unreadable. */
export async function* linkedCapsuleRoots(home: string, root: string): AsyncGenerator<string | null> {
  const dir = join(root, "descendants");
  let names: string[];
  try {
    if (capsuleParentPid(home, root) === undefined || !(await lstat(root)).isDirectory()) return;
    if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid descendant directory.");
    names = await readdir(dir);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
  const capsulesRoot = getLarvaHomePaths(home).capsules;
  for await (const record of readDescendants(home, dir, names)) {
    if (record === undefined) continue;
    if ("error" in record) throw record.error;
    if ("malformed" in record) {
      yield null;
      // The writer names the manifest after the reservation. Its stem can
      // retain that capsule, but cannot serve as process or exit evidence.
      const candidateRoot = join(capsulesRoot, record.malformed.slice(0, -".json".length));
      if (capsuleParentPid(home, candidateRoot) !== undefined) yield candidateRoot;
    } else if (record.linked) yield record.linked.root;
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

function readCapsuleChildren(owner: CapsuleOwner, expected?: number | ProcessReference | null): ProcessReference[] {
  const children: ProcessReference[] = [];
  if (expected != null) children.push(typeof expected === "number" ? { pid: expected } : expected);
  if (owner.child_pid != null) children.push({ pid: owner.child_pid, start_token: owner.child_start_token });
  // Tokenless records of the same child add no evidence when a token is known.
  return children.filter(({ pid, start_token }, index) => start_token === undefined
    ? !children.some((other, i) => other.pid === pid && (other.start_token !== undefined || i < index))
    : !children.slice(0, index).some(other => other.pid === pid && other.start_token === start_token));
}

const probe = ({ pid, start_token }: ProcessReference) => probeProcessIdentity(pid, start_token);

/** Discover only live, verified identities. A census is not itself an exit proof. */
export async function inspectDescendantPids(home: string, root: string, rootChild?: number | ProcessReference): Promise<{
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
      const children = readCapsuleChildren(owner, expected);
      for (const child of children) await observe(child);
      if (state === "reserving" ? children.length !== 0 : children.length === 0) complete = false;
    } catch {
      complete = false;
      if (expected) await observe(expected);
    }
    const dir = join(path, "descendants");
    if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid descendant directory.");
    const names = await records(dir);
    if (state === "reserving" && names.length !== 0) complete = false;
    for await (const record of readDescendants(canonicalHome, dir, names)) {
      if (!record || "error" in record || "malformed" in record) { complete = false; continue; }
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
    await visit(canonicalHome, root, owner, 0, typeof rootChild === "number" ? { pid: rootChild } : rootChild);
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
    // Sample the path's owner PID before reading its intent: an exit after the
    // sample can defer collection, but cannot make a pre-fork record look final.
    const identity = await captureProcessIdentity(ppid);
    const unverified = identity ? "indeterminate" : await probeProcessIdentity(ppid);
    const owner = await readCapsuleOwner(root);
    if (owner.owner_pid !== ppid) throw new Error("Capsule owner does not match its path.");
    const owner_status = identity && owner.owner_start_token
      ? identity.start_token === owner.owner_start_token ? "alive_same" : "exited"
      : unverified;
    const ownerSettled = ownedHere ? ppid === process.pid && owner_status === "alive_same" : owner_status === "exited";
    const proof = { all_exited: false, has_child: owner.child_pid != null, state: owner.state, owner_status };
    if (!ownerSettled) return proof;
    const children = readCapsuleChildren(owner, expected);
    proof.has_child = children.length > 0;
    if (owner.state === "reserving" ? proof.has_child : !proof.has_child) return proof;
    if (ownedHere && expected != null && children.length !== 1) return proof;
    for (const child of children) if (await probe(child) !== "exited") return proof;

    // Start the census only once the processes that publish records have exited.
    const descendants = join(root, "descendants");
    if (!(await lstat(descendants)).isDirectory()) throw new Error("Invalid descendant directory.");
    const names = await records(descendants);
    if (owner.state === "reserving" && names.length !== 0) return proof;
    for await (const record of readDescendants(canonicalHome, descendants, names)) {
      if (!record || "error" in record || "malformed" in record) throw new Error("Invalid descendant record.");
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
    proof.all_exited = true;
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

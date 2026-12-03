import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isLarvaError, LarvaError } from "../core/errors.ts";
import { getLarvaHomePaths, isCanonicalSessionPathSyntax } from "../core/paths.ts";
import type { DiskLockState, DiskSessionSummary } from "../core/types.ts";
import { canonicalPath, isErrno, requireStateDirectory } from "./bounded-read.ts";

export { canonicalPath } from "./bounded-read.ts";

// Leave space for .lock.retired.<up to 10 PID digits>.<32 hex digits>.
export const MAX_SESSION_NAME_BYTES = 255 - ".lock.retired.".length - 10 - 1 - 32;

const HEADER_LIMIT = 1_048_576;

type SessionHeader = { task_id: string; version: 2 | 3; cwd: string };

function invalid(): LarvaError {
  return new LarvaError("LARVA_SESSION_INVALID", "Invalid Pi session header or transcript path.");
}

function parseHeader(bytes: Uint8Array, task_id: string): SessionHeader {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  }
  if (value === null || typeof value !== "object" || !("type" in value) || value.type !== "session"
      || !("version" in value) || !("cwd" in value)) throw invalid();
  const { version, cwd } = value;
  if ((version !== 2 && version !== 3) || typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) {
    throw invalid();
  }
  return { task_id, version, cwd };
}

function sessionReadError(error: unknown): LarvaError {
  if (isErrno(error, "ENOENT")) {
    return new LarvaError("LARVA_SESSION_NOT_FOUND", "Session transcript is missing.");
  }
  return isLarvaError(error) ? error : invalid();
}

export async function resolveCanonicalSessionPath(home: string, taskId: string): Promise<string> {
  if (!isCanonicalSessionPathSyntax(taskId)) throw invalid();
  try {
    const root = getLarvaHomePaths(await canonicalPath(home)).sessions;
    if (dirname(taskId) !== root || Buffer.byteLength(basename(taskId)) > MAX_SESSION_NAME_BYTES) throw invalid();
    await requireStateDirectory(root).catch(error => { throw sessionReadError(error); });
    const info = await lstat(taskId).catch(error => { throw sessionReadError(error); });
    if (!info.isFile() || await realpath(taskId) !== taskId) throw invalid();
    return taskId;
  } catch (error) {
    throw isLarvaError(error) ? error : invalid();
  }
}

export async function readSessionHeader(home: string, taskId: string): Promise<SessionHeader & { updated_at: string }> {
  const task_id = await resolveCanonicalSessionPath(home, taskId);
  try {
    const file = await open(task_id, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw invalid();
      const parse = (bytes: Uint8Array) => ({ ...parseHeader(bytes, task_id), updated_at: info.mtime.toISOString() });
      const buffer = Buffer.alloc(HEADER_LIMIT + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await file.read(buffer, used, Math.min(8192, buffer.length - used), used);
        if (bytesRead === 0) return parse(buffer.subarray(0, used));
        const newline = buffer.subarray(used, used + bytesRead).indexOf(0x0a);
        if (newline !== -1) return parse(buffer.subarray(0, used + newline));
        used += bytesRead;
      }
      throw invalid();
    } finally {
      await file.close();
    }
  } catch (error) {
    throw sessionReadError(error);
  }
}

async function sessionCwdExists(cwd: string): Promise<boolean> {
  try {
    return (await stat(cwd)).isDirectory();
  } catch {
    return false;
  }
}

type LockReader = { diskLockState(taskId: string): Promise<DiskLockState> };

export async function readDiskSession(home: string, taskId: string, leases: LockReader): Promise<DiskSessionSummary> {
  const { task_id, cwd, updated_at } = await readSessionHeader(home, taskId);
  const [cwd_exists, lock_state] = await Promise.all([sessionCwdExists(cwd), leases.diskLockState(task_id)]);
  return { task_id, cwd, cwd_exists, lock_state, updated_at };
}

/** Page after the last returned task_id in the current mtime order. A missing cursor ends the scan. */
export async function scanDiskSessions(
  home: string, leases: LockReader, { limit, cursor }: { limit?: number; cursor?: string } = {},
): Promise<DiskSessionSummary[]> {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new LarvaError("LARVA_BAD_INPUT", "Session scan limit must be a non-negative integer.");
  }
  if (limit === 0) return [];
  let root: string, names: string[];
  try {
    root = getLarvaHomePaths(await canonicalPath(home)).sessions;
    await requireStateDirectory(root);
    names = await readdir(root);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw sessionReadError(error);
  }
  // Order the filesystem metadata first; only open transcripts needed to fill this page.
  const candidates: { path: string; mtime: bigint }[] = [];
  for (const name of names) {
    if (Buffer.byteLength(name) > MAX_SESSION_NAME_BYTES) continue;
    const path = join(root, name);
    if (!isCanonicalSessionPathSyntax(path)) continue;
    const info = await lstat(path, { bigint: true }).catch(() => undefined);
    if (info?.isFile()) candidates.push({ path, mtime: info.mtimeNs });
  }
  candidates.sort((a, b) => {
    if (a.mtime !== b.mtime) return a.mtime > b.mtime ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const start = cursor === undefined ? 0 : candidates.findIndex(item => item.path === cursor) + 1;
  if (cursor !== undefined && start === 0) return [];
  const sessions: DiskSessionSummary[] = [];
  for (let i = start; i < candidates.length; i++) {
    try {
      sessions.push(await readDiskSession(home, candidates[i].path, leases));
      if (sessions.length === limit) break;
    } catch (error) {
      // Exact lookup reports the error; a bad/disappearing sibling must not hide
      // the rest of the index.
      if (!isLarvaError(error) || (error.code !== "LARVA_SESSION_INVALID" && error.code !== "LARVA_SESSION_NOT_FOUND")) {
        throw error;
      }
    }
  }
  return sessions;
}

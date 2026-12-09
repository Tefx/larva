import { Buffer } from "node:buffer";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LarvaError } from "./errors.ts";
import type { LarvaHomePaths } from "./types.ts";

export function resolveLarvaHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.LARVA_HOME;
  if (home === undefined || home === "") return join(env.HOME || homedir(), ".larva");
  if (!isAbsolute(home) || home.includes("\0") || normalize(home) !== home) {
    throw new LarvaError("LARVA_CONFIG_INVALID", "LARVA_HOME must be a normalized absolute path.");
  }
  return home;
}

export const BASE_PI_AGENT_DIR_ENV = "LARVA_PI_BASE_AGENT_DIR";

export function resolveBasePiAgentDir(env: NodeJS.ProcessEnv, fallbackHome?: string, baseCwd?: string): string {
  const home = env.HOME || fallbackHome || homedir();
  const configured = env[BASE_PI_AGENT_DIR_ENV] || env.PI_CODING_AGENT_DIR || "~/.pi/agent";
  const expanded = configured.startsWith("~/") ? join(home, configured.slice(2)) : configured;
  return resolve(baseCwd ?? "", expanded);
}

export function modelMapProfilePath(home: string, profile = "default"): string {
  if (profile === "" || /[^a-z0-9-]/.test(profile)) {
    throw new LarvaError("LARVA_MODEL_MAP_INVALID", "Invalid model-map profile name.");
  }
  return join(home, profile === "default" ? "model-map.json" : `model-map.${profile}.json`);
}

export function getLarvaHomePaths(home: string): LarvaHomePaths {
  const state = join(home, "state");
  return {
    home,
    personas: join(home, "personas"),
    config: join(home, "config.json"),
    model_map: modelMapProfilePath(home),
    state,
    sessions: join(state, "sessions"),
    artifacts: join(state, "artifacts"),
    capsules: join(state, "capsules"),
  };
}

/** Check session-handle spelling only; existence, realpath and containment are separate. */
export function isCanonicalSessionPathSyntax(value: unknown, maxBytes = 4096): value is string {
  return typeof value === "string" && value.length <= maxBytes && value.endsWith(".jsonl")
    && !value.includes("\0") && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= maxBytes
    && isAbsolute(value) && normalize(value) === value;
}

/** Strict descendant, not the root itself. Neither input is interpreted against cwd. */
export function isLexicallyContained(root: string, candidate: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(candidate) || root.includes("\0") || candidate.includes("\0")) {
    return false;
  }
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Native read spellings, in probe order. Classification never consults the filesystem. */
export function classifySubagentArtifactPath(raw: string, cwd: string, userHome: string,
  canonicalLarvaHome: string, configuredLarvaHome?: string): ReadonlySet<string> | null {
  if (!raw || raw.includes("\0")) return null;
  const expand = (path: string) => {
    if (sep === "\\" && !path.includes("\\")) {
      path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i,
        (_, drive: string, rest?: string) => `${drive.toUpperCase()}:\\${(rest ?? "").replaceAll("/", "\\")}`);
    }
    if (path === "~") return userHome;
    if (path.startsWith("~/") || (sep === "\\" && path.startsWith("~\\"))) return join(userHome, path.slice(2));
    return path.startsWith("file://") ? fileURLToPath(path) : path;
  };
  let resolved: string;
  try {
    const path = expand(raw.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, ""));
    const base = expand(cwd);
    resolved = isAbsolute(path) ? resolve(path) : resolve(base, path);
  } catch { return null; } // Let Pi diagnose malformed URLs.
  if (resolved.includes("\0")) return null;
  const roots = [getLarvaHomePaths(canonicalLarvaHome).artifacts];
  if (configuredLarvaHome && configuredLarvaHome !== canonicalLarvaHome) roots.push(getLarvaHomePaths(configuredLarvaHome).artifacts);
  if (roots.some(root => relative(root, resolved) === "")) return null;
  if (!roots.some(root => isLexicallyContained(root, resolved)) &&
      !resolved.includes(`${sep}subagent-output-artifacts${sep}`)) return null;
  const nfd = resolved.normalize("NFD");
  return new Set([resolved, resolved.replace(/ (AM|PM)\./gi, "\u202f$1."), nfd,
    resolved.replaceAll("'", "\u2019"), nfd.replaceAll("'", "\u2019")]);
}

/** Check two paths already canonicalized by the caller. */
export function assertContainedRealpath(realRoot: string, realCandidate: string): void {
  if (!isLexicallyContained(realRoot, realCandidate)) {
    throw new LarvaError("LARVA_SESSION_INVALID", "The resolved path is outside the permitted directory.");
  }
}

/** Use the returned canonical path, not the unchecked input, for subsequent reads. */
export async function resolveContainedPath(
  root: string,
  candidate: string,
  realpath: (path: string) => Promise<string>,
): Promise<string> {
  if (!isLexicallyContained(root, candidate)) {
    throw new LarvaError("LARVA_SESSION_INVALID", "The path is outside the permitted directory.");
  }
  const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
  assertContainedRealpath(realRoot, realCandidate);
  return realCandidate;
}

type ExtensionSourceContext = {
  larvaHome: string;
  userHome: string;
  piAgentDir: string;
  realpath: (path: string) => Promise<string>;
  /** Reject anything other than a readable regular file or directory. */
  assertReadable: (path: string) => Promise<void>;
};

export async function resolveExtensionSources(
  sources: readonly string[],
  context: ExtensionSourceContext,
): Promise<string[]> {
  const paths: string[] = [];
  let realHome: string | undefined;
  for (const [index, source] of sources.entries()) {
    if (source === "" || source.includes("\0")) {
      throw new LarvaError("LARVA_CONFIG_INVALID", `Invalid extension_sources entry at index ${index}.`);
    }
    try {
      let realPath: string;
      if (source.startsWith("pi-agent:")) {
        const suffix = source.slice("pi-agent:".length);
        if (!suffix || isAbsolute(suffix)) throw new Error("Expected a relative path.");
        const candidate = resolve(context.piAgentDir, suffix);
        if (!isLexicallyContained(context.piAgentDir, candidate)) throw new Error("Expected a path inside the Pi agent directory.");
        // Pi agent extensions may be symlinked to files or directories outside the agent directory.
        realPath = await context.realpath(candidate);
      } else if (/^[a-z][a-z\d+.-]*:/i.test(source)) {
        if (!/^(?:builtin|npm|git):/.test(source)) {
          const url = new URL(source);
          if (!["http:", "https:", "file:"].includes(url.protocol)) throw new Error("Unsupported extension URL.");
        }
        paths.push(source);
        continue;
      } else {
        let path: string;
        if (source.startsWith("~/")) path = join(context.userHome, source.slice(2));
        else if (isAbsolute(source)) path = source;
        else {
          realHome ??= await context.realpath(context.larvaHome);
          path = resolve(realHome, source);
        }
        realPath = await context.realpath(path);
      }
      await context.assertReadable(realPath);
      paths.push(realPath);
    } catch {
      throw new LarvaError("LARVA_CONFIG_INVALID", `Invalid or unreadable extension_sources entry at index ${index}.`);
    }
  }
  return paths;
}

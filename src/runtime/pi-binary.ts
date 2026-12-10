import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { LarvaError } from "../core/errors.ts";
import { resolveBasePiAgentDir } from "../core/paths.ts";
import { isRecord } from "../core/predicates.ts";
import type { ResolvedModelRoute } from "../core/types.ts";
import { readBoundedRegularText } from "../store/bounded-read.ts";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const MAX_MANIFEST_BYTES = 1_048_576;

export type PiInstallation = {
  /** Canonical package bin.pi script, not a PATH wrapper. */
  path: string;
  nodePath: string;
  version?: string;
  registryEntry?: string;
};

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function registryEntry(directory: string, pkg: Record<string, unknown>): Promise<string | undefined> {
  const exported = isRecord(pkg.exports) ? pkg.exports["."] : pkg.exports;
  const entry = typeof exported === "string" ? exported : isRecord(exported) ? exported.import : pkg.main;
  if (typeof entry !== "string" || entry.length === 0 || isAbsolute(entry)) return undefined;
  try {
    const path = await realpath(resolve(directory, entry));
    return isWithin(directory, path) && (await stat(path)).isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}

type PiPackage = Omit<PiInstallation, "nodePath">;

async function inspectPiScript(candidate: string): Promise<PiPackage | undefined> {
  try {
    const path = await realpath(candidate);
    if (!(await stat(path)).isFile()) return undefined;
    await access(path, constants.R_OK);
    let directory = dirname(path);
    for (;;) {
      let raw: string;
      try {
        raw = await readBoundedRegularText(join(directory, "package.json"), { maxBytes: MAX_MANIFEST_BYTES });
      } catch (error) {
        if (!isRecord(error) || error.code !== "ENOENT" || dirname(directory) === directory) return undefined;
        directory = dirname(directory);
        continue;
      }
      const pkg: unknown = JSON.parse(raw);
      if (!isRecord(pkg) || pkg.name !== PI_PACKAGE || !isRecord(pkg.bin)
        || typeof pkg.bin.pi !== "string" || !pkg.bin.pi.trim() || isAbsolute(pkg.bin.pi)
        || await realpath(resolve(directory, pkg.bin.pi)) !== path) return undefined;
      const entry = await registryEntry(directory, pkg);
      return {
        path,
        ...(typeof pkg.version === "string" && pkg.version ? { version: pkg.version } : {}),
        ...(entry === undefined ? {} : { registryEntry: entry }),
      };
    }
  } catch {
    return undefined;
  }
}

async function inspectManagedLauncher(candidate: string): Promise<PiPackage | undefined> {
  try {
    const launcher = await realpath(candidate);
    if (basename(launcher) !== "pi" || basename(dirname(launcher)) !== "bin"
      || !(await stat(launcher)).isFile()) return undefined;
    const install = await realpath(join(dirname(dirname(launcher)), "install"));
    const release = (await readBoundedRegularText(join(install, "current-version"), { maxBytes: 256 })).trim();
    if (!/^[0-9A-Za-z._+-]+$/.test(release) || release === "." || release === "..") return undefined;
    const releaseRoot = join(install, "releases", release);
    const bin = join(releaseRoot, "node_modules", ".bin", "pi");
    await access(bin, constants.X_OK);
    const verified = await inspectPiScript(bin);
    return verified && isWithin(releaseRoot, verified.path) ? verified : undefined;
  } catch {
    return undefined;
  }
}

function binDirectories(env: NodeJS.ProcessEnv, beforePath: string[] = [], afterPath: string[] = []) {
  return new Set([...beforePath, ...(env.PATH ?? "").split(delimiter), ...afterPath,
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].filter(isAbsolute));
}

async function executableFile(candidate: string): Promise<string | undefined> {
  try {
    if (!(await stat(candidate)).isFile()) return;
    await access(candidate, constants.X_OK);
    return await realpath(candidate);
  } catch { /* Missing or unusable executable. */ }
}

async function discoverNode(env: NodeJS.ProcessEnv, execPath: string): Promise<string> {
  const current = await executableFile(execPath);
  if (current) return current;
  const data = env.XDG_DATA_HOME || (env.HOME && join(env.HOME, ".local", "share"));
  for (const directory of binDirectories(env, data ? [join(data, "pi-node", "current", "bin")] : [])) {
    const node = await executableFile(join(directory, "node"));
    if (node) return node;
  }
  throw new LarvaError("LARVA_CHILD_START_FAILED", "No executable Node.js found; reinstall Node.js or add its bin directory to PATH.");
}

/** Prefer explicit override, then PATH, then standard user/system bin locations. */
export async function discoverPiInstallation(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): Promise<PiInstallation> {
  const pi = await discoverPiPackage(env);
  return { ...pi, nodePath: await discoverNode(env, execPath) };
}

async function discoverPiPackage(env: NodeJS.ProcessEnv): Promise<PiPackage> {
  const override = env.LARVA_PI_CLI_SCRIPT;
  if (override !== undefined) {
    if (override.trim() && isAbsolute(override) && !override.includes("\0")) {
      const verified = await inspectPiScript(override);
      if (verified) return verified;
    }
    throw new LarvaError("LARVA_CHILD_START_FAILED", "LARVA_PI_CLI_SCRIPT must be an absolute path to a verified Pi package bin.pi script.");
  }
  const home = env.HOME || homedir();
  for (const directory of binDirectories(env, [], [join(home, ".local", "bin"), join(home, ".pi", "agent", "bin")])) {
    const candidate = join(directory, "pi");
    try {
      await access(candidate, constants.X_OK);
    } catch {
      continue;
    }
    const verified = await inspectPiScript(candidate) ?? await inspectManagedLauncher(candidate);
    if (verified) return verified;
  }
  throw new LarvaError("LARVA_CHILD_START_FAILED", "No verified Pi installation found on PATH; set LARVA_PI_CLI_SCRIPT to the package bin.pi script.");
}

/** Check exact catalog identity, not auth readiness or extension-provided models. */
export async function loadModelRegistry(
  installation: PiInstallation,
  agentDir?: string,
): Promise<(route: ResolvedModelRoute) => ResolvedModelRoute | null> {
  try {
    if (installation.registryEntry === undefined) throw new Error("No Pi registry entry.");
    const sdk: unknown = await import(pathToFileURL(installation.registryEntry).href);
    if (!isRecord(sdk) || typeof sdk.ModelRegistry !== "function"
      || typeof sdk.ModelRuntime !== "function" || !("create" in sdk.ModelRuntime)
      || typeof sdk.ModelRuntime.create !== "function") throw new Error("No Pi registry API.");
    const dir = resolveBasePiAgentDir(agentDir === undefined ? process.env : {
      HOME: process.env.HOME, PI_CODING_AGENT_DIR: agentDir || ".",
    });
    const modelsPath = join(dir, "models.json");
    const info = await stat(modelsPath).catch((error: unknown) => {
      if (!isRecord(error) || error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (info && !info.isFile()) throw new Error("Pi models.json must be a regular file.");
    // The initial catalog snapshot includes models.json. Refresh would also
    // inspect credentials and cached catalogs, taking locks on the agent dir.
    const runtime: unknown = await sdk.ModelRuntime.create({
      modelsPath,
      credentials: { async read() { return undefined; }, async list() { return []; } },
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const registry: unknown = Reflect.construct(sdk.ModelRegistry, [runtime]);
    if (!isRecord(registry) || typeof registry.find !== "function" || typeof registry.getError !== "function"
      || registry.getError() !== undefined) throw new Error("Pi registry could not be read.");
    const find = registry.find.bind(registry);
    return route => {
      try {
        const model: unknown = find(route.provider, route.model_id);
        return isRecord(model) && model.provider === route.provider && model.id === route.model_id
          ? { provider: route.provider, model_id: route.model_id } : null;
      } catch { throw registryError(); }
    };
  } catch { throw registryError(); }
}

function registryError() {
  // Pi registry failures may contain provider configuration or credentials.
  return new LarvaError("LARVA_MODEL_UNAVAILABLE", "Could not read the verified Pi installation's model registry.");
}

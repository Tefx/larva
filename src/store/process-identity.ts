import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import { isErrno } from "./bounded-read.ts";

export type ProcessIdentity = { pid: number; start_token: string };

const exec = promisify(execFile);

async function readStartToken(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") {
    // A host-mounted procfs can number processes differently from kill(2).
    if (await readlink("/proc/self") !== String(process.pid)) return undefined;
    const [system, stat] = await Promise.all([
      readFile("/proc/stat", "utf-8"),
      readFile(`/proc/${pid}/stat`, "utf-8"),
    ]);
    const boot = /^btime[ \t]+([0-9]+)$/m.exec(system)?.[1];
    const commEnd = stat.lastIndexOf(")");
    if (!stat.startsWith(`${pid} (`) || commEnd < 0 || !boot) return undefined;
    // The comm field can include spaces and parentheses. The first field
    // after its closing parenthesis is state (3); starttime (22) is index 19.
    const ticks = stat.slice(commEnd + 1).trimStart().split(/\s+/)[19];
    if (ticks !== undefined && /^[0-9]+$/.test(ticks)) return `linux:${boot}:${ticks}`;
  } else if (process.platform === "darwin") {
    const { stdout } = await exec("/bin/ps", ["-p", String(pid), "-o", "stat=,lstart="], {
      env: { TZ: "UTC", LC_ALL: "C" },
      maxBuffer: 4096,
      timeout: 2000,
    });
    const started = /^\S+[ \t]+([A-Z][a-z]{2} [A-Z][a-z]{2} [ 0-9][0-9] \d{2}:\d{2}:\d{2} \d{4})$/.exec(stdout.trim())?.[1];
    if (started !== undefined) return `darwin:${started}`;
  }
  return undefined;
}

function isProcessId(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
}

export async function captureProcessIdentity(pid = process.pid): Promise<ProcessIdentity | undefined> {
  if (!isProcessId(pid)) return undefined;
  const start_token = await readStartToken(pid).catch(() => undefined);
  return start_token === undefined ? undefined : { pid, start_token };
}

export async function probeProcessIdentity(
  pid: number, expectedToken?: string,
): Promise<"alive_same" | "exited" | "indeterminate"> {
  if (!isProcessId(pid)) return "indeterminate";
  const observed = expectedToken ? await captureProcessIdentity(pid) : undefined;
  if (observed !== undefined) return observed.start_token === expectedToken ? "alive_same" : "exited";
  // Failed identity lookup alone is not exit proof (e.g. procfs restrictions).
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (isErrno(error, "ESRCH")) return "exited";
  }
  return "indeterminate";
}

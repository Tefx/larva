import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readTextIfPresent, verifyStateRootIfPresent } from "../../src/store/bounded-read.ts";
import { captureProcessIdentity, probeProcessIdentity } from "../../src/store/process-identity.ts";

const supported = process.platform === "darwin" || process.platform === "linux";

test("live process identity distinguishes the same instance, a reused PID, and a tokenless PID", { skip: !supported }, async () => {
  const identity = await captureProcessIdentity();
  assert.ok(identity);
  assert.equal(identity.pid, process.pid);
  assert.ok(identity.start_token);
  assert.equal(await probeProcessIdentity(identity.pid, identity.start_token), "alive_same");
  assert.equal(await probeProcessIdentity(identity.pid, `${identity.start_token}-different`), "exited");
  assert.equal(await probeProcessIdentity(identity.pid), "indeterminate");
});

test("child identity survives proc comm delimiters on Linux and probes as exited after reaping", { skip: !supported }, async () => {
  const comm = "weird) x) name";
  const child = spawn(process.execPath, ["-e", `
    if (process.platform === "linux") {
      require("node:fs").writeFileSync("/proc/self/comm", ${JSON.stringify(comm)});
    }
    process.stdout.write("1");
    process.stdin.resume();
  `], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  try {
    await once(child, "spawn");
    const ready = await Promise.race([
      once(child.stdout, "data", { signal: AbortSignal.timeout(5000) }),
      closed.then(() => undefined),
    ]);
    assert.ok(ready, "child must publish readiness before exiting");
    assert.ok(child.pid);
    const identity = await captureProcessIdentity(child.pid);
    assert.ok(identity);
    assert.equal(identity.pid, child.pid);
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${child.pid}/stat`, "utf-8");
      const prefix = `${child.pid} (${comm}) `;
      assert.ok(stat.startsWith(prefix));
      const ticks = stat.slice(prefix.length).split(" ")[19];
      const boot = /\nbtime (\d+)\n/.exec(await readFile("/proc/stat", "utf-8"))?.[1];
      assert.ok(boot);
      assert.ok(ticks);
      assert.equal(identity.start_token, `linux:${boot}:${ticks}`);
    }
    assert.equal(await probeProcessIdentity(child.pid, identity.start_token), "alive_same");
    child.stdin.end();
    await once(child, "close", { signal: AbortSignal.timeout(5000) });
    assert.equal(child.exitCode, 0);
    assert.equal(await probeProcessIdentity(child.pid, identity.start_token), "exited");
    assert.equal(await probeProcessIdentity(child.pid), "exited");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

test("state root verification permits absence and an aliased home but rejects linked state", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "larva-state-"));
  try {
    const home = join(fixture, "home");
    const alias = join(fixture, "alias");
    const state = join(home, "state");
    await verifyStateRootIfPresent(home);
    await assert.rejects(lstat(home), { code: "ENOENT" });
    await mkdir(home);
    await symlink(home, alias, "dir");
    await verifyStateRootIfPresent(alias);
    await assert.rejects(lstat(state), { code: "ENOENT" });
    await mkdir(state);
    await verifyStateRootIfPresent(alias);
    await rm(state, { recursive: true });

    const target = join(fixture, "external-state");
    await mkdir(target);
    await symlink(target, state, "dir");
    await assert.rejects(verifyStateRootIfPresent(alias), /Expected a real directory/);
    await rm(target, { recursive: true });
    await assert.rejects(verifyStateRootIfPresent(home), /Expected a real directory/);
    await rm(home, { recursive: true });
    await assert.rejects(verifyStateRootIfPresent(alias), { code: "ENOENT" });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("optional text read distinguishes missing entries from rejected reads", async () => {
  const home = await mkdtemp(join(tmpdir(), "larva-read-"));
  try {
    const path = join(home, "config.json");
    assert.equal(await readTextIfPresent(path), undefined);
    await writeFile(path, "{}\n");
    assert.equal(await readTextIfPresent(path), "{}\n");
    await assert.rejects(readTextIfPresent(path, { maxBytes: 2 }), /Invalid regular file size or type/);
    await rm(path);
    await symlink(join(home, "missing"), path);
    await assert.rejects(readTextIfPresent(path), { code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

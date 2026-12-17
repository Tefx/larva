import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn as spawnProcess, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { access, appendFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeRpcError } from "../../src/runtime/child-rpc-client.ts";
import { classifyRun, mcpWaitOutput, runRowAction, RunOutbox, terminalOutput } from "../../src/runtime/outbox.ts";
import { branchCallbackEvidence, childSettlementBarrier, PARENT_UPLINK_STATUS_KEY } from "../../src/runtime/settlement-barrier.ts";
import { runtimeSubagents, SubagentSupervisor, type NativeBinding } from "../../src/runtime/supervisor.ts";
import type { RunSnapshot, SubagentAcceptedReceipt } from "../../src/core/types.ts";
import { createSessionLeaseStore } from "../../src/store/session-lease.ts";
import { writeOutputSnapshot } from "../../src/store/artifacts.ts";
import * as capsule from "../../src/store/capsule.ts";
import { runGc } from "../../src/store/gc.ts";
import { captureProcessIdentity, probeProcessIdentity } from "../../src/store/process-identity.ts";

// A real owned Node subprocess with a test-only Pi protocol peer. Its separate control
// pipe lets tests park a specific RPC reply or emit a native event without sleeps.
const fakePi = `import { createConnection } from 'node:net';
import { writeFileSync } from 'node:fs';
if (process.env.TEST_STARTUP_ERROR) {
  process.stdout.end();
  process.stderr.write('noise'.repeat(3000) + '\\n' + process.env.TEST_STARTUP_ERROR + '\\n' + (process.env.TEST_STARTUP_LATER ?? '') + '\\n' + 'later noise'.repeat(2000), () => process.exit(2));
} else {
const argv = process.argv.slice(2), arg = k => argv[argv.indexOf(k)+1];
const id = arg('--session');
try { writeFileSync(id, JSON.stringify({type:'session', version:3, cwd:process.cwd(), id:'test'})+'\\n',{flag:'wx'}); } catch(e) { if(e.code!=='EEXIST') throw e; }
const control = createConnection(process.env.TEST_SOCKET);
control.on('error', () => process.exit(2));
control.on('close', () => process.exit(0));
control.write(JSON.stringify({hello:true,id,argv,pid:process.pid,agentDir:process.env.PI_CODING_AGENT_DIR,baseAgentDir:process.env.LARVA_PI_BASE_AGENT_DIR,root:process.env.LARVA_PI_CAPSULE_ROOT,persona:process.env.LARVA_PI_INITIAL_PERSONA_ID,launched:process.env.LARVA_PI_LAUNCHED,home:process.env.LARVA_HOME,depth:process.env.LARVA_PI_SUBAGENT_DEPTH,ancestors:process.env.LARVA_PI_ANCESTOR_TASK_IDS})+'\\n');
control.on('data',c=>{if(!process.stdout.write(c))control.pause()});process.stdout.on('drain',()=>control.resume());
process.stdin.pipe(control,{end:false}); process.stdin.on('end',()=>{if(!process.env.TEST_IGNORE_EOF) control.end()});
}`;
const marker = { capability: "larva-child-rpc-frame-preload-v1", terminal: "agent_settled", framing: "lf-only", max_record_bytes: 1048576 };
type Frame = Record<string, any>;
type Peer = { hello: Frame; emit(frame: Frame): void; emitMany(frames: Frame[]): void; commands: Frame[] };
const input = { persona_id: "worker", task: "do work" };
const mcp = { surface: "mcp" as const };
const turn = () => new Promise<void>(r => setImmediate(r));
const productionPreload = fileURLToPath(new URL("../../src/child-rpc-preload.ts", import.meta.url));
const err = (code: string) => ({ code });

type Options = ConstructorParameters<typeof SubagentSupervisor>[0];
async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "larva-supervisor-")));
  let f;
  try { f = await setup(home); await fn(f); }
  finally { try { await f?.close(); } finally { await rm(home, { recursive: true, force: true }); } }
}
async function setup(home: string) {
  const root = join(home, "state", "sessions"), work = join(home, "workspace"), agent = join(home, "agent");
  await Promise.all([root, work, agent, join(home, "personas"), join(home, "pi")].map(p => mkdir(p, { recursive: true, mode: 0o700 })));
  const config = (doc: unknown) => writeFile(join(home, "config.json"), JSON.stringify(doc));
  await writeFile(join(home, "personas", "worker.json"), JSON.stringify({ id: "worker", description: "Worker", prompt: "Work.", model: "local/one", can_spawn: true }));
  await writeFile(join(agent, "settings.json"), '{"theme":"dark"}');
  const script = join(home, "pi", "cli.mjs"), preload = join(home, "preload.mjs");
  await writeFile(join(home, "pi", "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "cli.mjs" } }));
  await writeFile(script, fakePi);
  // Use a controllable RPC peer for individual wire failure tests. Tests that
  // exercise the complete projection path opt in to the production preload.
  await writeFile(preload, "");
  const peers: Peer[] = [], sockets = new Set<Socket>();
  const hook: { command?: (q: Frame, peer: Peer, reply: (data?: Frame, success?: boolean) => void) => boolean | void } = {};
  const server = createServer(sock => {
    sockets.add(sock); sock.on("error", () => {}); sock.on("close", () => sockets.delete(sock));
    let peer: Peer, provider: string, model: string, thinking: string, steeringMode = "one-at-a-time";
    createInterface({ input: sock }).on("line", line => {
      const q = JSON.parse(line);
      if (q.hello) {
        peer = { hello: q, commands: [], emit: frame => { sock.write(JSON.stringify(frame) + "\n"); },
          emitMany: frames => { sock.write(frames.map(frame => JSON.stringify(frame) + "\n").join("")); } };
        peers.push(peer);
        const arg = (k: string) => q.argv[q.argv.indexOf(k) + 1];
        provider = arg("--provider"); model = arg("--model"); thinking = arg("--thinking"); return;
      }
      peer.commands.push(q);
      const reply = (data: Frame = {}, success = true) => peer.emit({ id: q.id, type: "response", command: q.type, success, data });
      if (hook.command?.(q, peer, reply)) return;
      switch (q.type) {
        case "set_steering_mode": steeringMode = q.mode; return reply();
        case "get_state": return reply({ steeringMode, model: { provider, id: model }, sessionFile: peer.hello.id, persona_id: peer.hello.persona, thinkingLevel: thinking, larvaChildRpcFrame: marker });
        case "set_model": provider = q.provider; model = q.modelId; return reply();
        case "set_thinking_level": thinking = q.level; return reply();
        case "switch_session":
          provider = "historical"; model = "previous"; thinking = "high";
          return reply({ cancelled: false });
        case "prompt": return reply({ disposition: "started" });
        case "get_last_assistant_text": return reply({ text: `result-${peer.hello.pid}` });
        default: return reply();
      }
    });
  });
  const path = join(home, "control.sock"); server.listen(path); await once(server, "listening");
  const env: NodeJS.ProcessEnv = { HOME: home, TEST_SOCKET: path, LARVA_PI_CLI_SCRIPT: script, PI_CODING_AGENT_DIR: agent };
  const options = { home, env, extension: join(home, "extension.js"), preload };
  const supervisors = new Set<SubagentSupervisor>();
  const make = (opts?: Options, Type = SubagentSupervisor) => { const s = new Type({ ...options, ...opts }); supervisors.add(s); return s; };
  const supervisor = make();
  const spawn = (extra = {}, s = supervisor) => s.spawn({ ...input, cwd: work, ...extra }, mcp) as Promise<SubagentAcceptedReceipt>;
  const header = (id: string, cwd: string) => writeFile(id, JSON.stringify({ type: "session", version: 3, cwd }) + "\n");
  return { home, root, work, agent, peers, hook, env, config, header, make, supervisor, spawn, async close() {
    try { await Promise.all([...supervisors].map(s => s.shutdown())); }
    finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r, j) => server.close(e => e ? j(e) : r()));
      for (const p of peers) assert.equal(await probeProcessIdentity(p.hello.pid), "exited", "RPC child was reaped");
    }
  } };
}

test("malformed per-run models fail before workspace lookup or reservation", () => fixture(async f => {
  let lookups = 0;
  const context = { ...mcp, listRoots: async () => { lookups++; return { roots: [{ uri: pathToFileURL(f.work).href }] }; } };
  for (const model of ["", "name", "/model", "provider/", "provider /model", "provider/model\n",
    "provider/\u0085model", "provider/\0model", "provider/\uD800"]) {
    await assert.rejects(f.supervisor.spawn({ ...input, model }, context), err("LARVA_BAD_INPUT"));
  }
  assert.equal(lookups, 0);
  assert.equal(f.peers.length, 0);
  assert.deepEqual(await readdir(f.root), []);
  assert.deepEqual((await f.supervisor.status({ scope: "active" })).runs, []);
}));

test("cold resume reasserts the chosen route and Persona thinking and verifies before prompt", () => fixture(async f => {
  const s = f.supervisor, task_id = join(f.root, "resume.jsonl");
  await f.header(task_id, f.work);
  const model = "other/org/🍎";
  const a = await f.spawn({ task_id, model });
  const { commands } = f.peers[0];
  assert.deepEqual(commands.map(q => q.type), ["switch_session", "set_steering_mode", "set_model", "set_thinking_level", "get_state", "prompt"]);
  assert.deepEqual([commands[2].provider, commands[2].modelId, commands[3].level], ["other", "org/🍎", "medium"]);
  assert.equal((await s.status({ task_id })).runs[0].model, model);
  const invalidSend = { task_id, message: "Directive", model: "local/one" };
  await assert.rejects(s.send(invalidSend), err("LARVA_BAD_INPUT"));
  await s.send({ task_id, message: "Directive" });
  assert.deepEqual(commands.slice(6).map(q => q.type), ["prompt"]);
  await s.cancel({ task_ids: [task_id], reason: "resume with current default" });
  const b = await f.spawn({ task_id });
  assert.notEqual(b.run_epoch, a.run_epoch);
  assert.equal((await s.status({ task_id })).runs[0].model, "local/one");
  await s.cancel({ task_ids: [task_id], reason: "check silent fallback" });
  f.hook.command = (q, _p, reply) => {
    if (q.type === "set_model") { reply(); return true; } // Pi claims success but retains historical model.
  };
  await assert.rejects(f.spawn({ task_id, model }), err("LARVA_MODEL_UNAVAILABLE"));
  assert.ok(!f.peers[2].commands.some(q => q.type === "prompt"));
}));

test("ordered admission: syntax, roots and recorded workspace precede lineage, config, authority, and lease", () => fixture(async f => {
  const { supervisor: s, env, work, root, config } = f;
  const id = join(root, "resume.jsonl");
  await config({ unknown: true }); env.LARVA_PI_SUBAGENT_DEPTH = "100";
  await assert.rejects(s.spawn({ ...input, task: "\0".repeat(180_000) }, mcp), err("LARVA_BAD_INPUT"));
  await assert.rejects(s.spawn({ ...input, no_progress_timeout_ms: 119999 }, mcp), err("LARVA_BAD_INPUT"));
  await assert.rejects(s.spawn({ ...input, stall_alert_ms: 120000, no_progress_timeout_ms: 120000 }, mcp), err("LARVA_BAD_INPUT"));
  await assert.rejects(s.spawn({ ...input, task_id: join(f.home, "escape.jsonl") }, mcp), err("LARVA_SESSION_INVALID"));
  for (const urls of [undefined, [], [pathToFileURL(work).href, pathToFileURL(join(work, "absent")).href], ["https://example.com/"], ["file:///nonexistent/larva-workspace"]]) {
    await assert.rejects(s.spawn(input, { ...mcp, ...(urls && { listRoots: async () => ({ roots: urls.map(uri => ({ uri })) }) }) }), err("LARVA_CWD_REQUIRED"));
  }
  await f.header(id, "relative"); await assert.rejects(s.spawn({ ...input, task_id: id }, mcp), err("LARVA_SESSION_INVALID"));
  await f.header(id, join(work, "missing")); await assert.rejects(s.spawn({ ...input, task_id: id }, mcp), err("LARVA_CHILD_START_FAILED"));
  await f.header(id, work); await assert.rejects(s.spawn({ ...input, task_id: id, cwd: root }, mcp), err("LARVA_BAD_INPUT"));
  await assert.rejects(f.spawn(), err("LARVA_CHILD_START_FAILED")); delete env.LARVA_PI_SUBAGENT_DEPTH;
  env.LARVA_PI_ANCESTOR_TASK_IDS = " ".repeat(65536) + "[]"; await assert.rejects(f.spawn(), err("LARVA_CHILD_START_FAILED"));
  env.LARVA_PI_ANCESTOR_TASK_IDS = JSON.stringify(Array.from({ length: 100 }, (_, i) => join(root, `${i}.jsonl`)));
  await assert.rejects(s.spawn({ ...input, cwd: work }, { ...mcp, selfTaskId: id }), err("LARVA_CHILD_START_FAILED"));
  const longDir = join(root, "a".repeat(190), "b".repeat(190), "c".repeat(190)); await mkdir(longDir, { recursive: true });
  // Set incoming UTF-8 bytes just below the limit; adding the current session crosses it, even with <=100 paths.
  const paths: string[] = [];
  for (let i = 0; i < 99; i++) {
    const path = join(longDir, `${i}-${"é".repeat(40)}.jsonl`);
    if (Buffer.byteLength(JSON.stringify([...paths, path])) > 65536) break;
    paths.push(path);
  }
  env.LARVA_PI_ANCESTOR_TASK_IDS = JSON.stringify(paths);
  const selfTaskId = join(longDir, `${"z".repeat(200)}.jsonl`);
  assert.ok(paths.length < 100 && Buffer.byteLength(JSON.stringify([...paths, selfTaskId])) > 65536);
  await assert.rejects(s.spawn({ ...input, cwd: work }, { ...mcp, selfTaskId }), err("LARVA_CHILD_START_FAILED"));
  delete env.LARVA_PI_ANCESTOR_TASK_IDS; await assert.rejects(f.spawn(), err("LARVA_CONFIG_INVALID"));
  await config({ subagent: { max_depth: 1 } }); env.LARVA_PI_SUBAGENT_DEPTH = "1"; await assert.rejects(f.spawn(), err("LARVA_SPAWN_NOT_ALLOWED"));
  await config({}); await assert.rejects(f.spawn(), err("LARVA_SPAWN_NOT_ALLOWED")); delete env.LARVA_PI_SUBAGENT_DEPTH;
  await assert.rejects(s.spawn(input, { surface: "pi", cwd: work, sessionKey: "a", activePersona: null }), err("LARVA_NO_ACTIVE_PERSONA"));
  env.LARVA_PI_ANCESTOR_TASK_IDS = JSON.stringify([id]); await assert.rejects(f.spawn({ task_id: id }), err("LARVA_SESSION_BUSY")); delete env.LARVA_PI_ANCESTOR_TASK_IDS;
  const lease = await createSessionLeaseStore(f.home, capsule).acquire(id);
  try { await assert.rejects(f.spawn({ task_id: id }), err("LARVA_SESSION_BUSY")); } finally { await lease.release(); }
  await config({ subagent: { max_active_runs: 1 } });
  const receipt = await s.spawn(input, { ...mcp, listRoots: async () => ({ roots: [{ uri: pathToFileURL(work).href }] }) });
  assert.equal((receipt as SubagentAcceptedReceipt).cwd, work); await assert.rejects(f.spawn(), err("LARVA_CHILD_START_FAILED"));
  const p = f.peers[0].hello;
  assert.equal(p.home, f.home); assert.equal(p.launched, "1"); assert.equal(p.persona, "worker"); assert.equal(p.depth, "1"); assert.equal(p.agentDir, join(p.root, "agent")); assert.equal(p.baseAgentDir, f.agent);
  assert.equal(await readFile(join(p.agentDir, "settings.json"), "utf8"), '{"theme":"dark"}');
  assert.equal((await lstat(join(p.agentDir, "settings.json"))).mode & 0o777, 0o600);
  assert.equal(f.peers.length, 1); assert.ok((await s.status()).startup_failures.length > 0);
  const disk = await s.status({ scope: "disk" }); assert.equal(disk.disk_sessions?.find(x => x.task_id === receipt.task_id)?.lock_state, "active_local");
  assert.equal((await s.status({ task_id: id })).disk_sessions?.[0].cwd, work);
}));

test("missing Node is rejected before the first capsule or lease write", { timeout: 5000 }, () => fixture(async f => {
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const source = import.meta.resolve("../../src/runtime/supervisor.ts");
  // Deny access to installed executables and deny all writes, without changing
  // host PATH, permissions, or the runner's own executable.
  const deps = await realpath(join(repo, "node_modules"));
  const proc = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${repo}`, `--allow-fs-read=${f.home}`,
    `--allow-fs-read=${deps}`, "--input-type=module", "--eval", `
    import assert from 'node:assert/strict';
    import { SubagentSupervisor } from ${JSON.stringify(source)};
    const s = new SubagentSupervisor({ env: process.env });
    await assert.rejects(s.spawn(${JSON.stringify({ ...input, cwd: f.work })}, { surface: 'mcp' }), {
      code: 'LARVA_CHILD_START_FAILED', message: /No executable Node.js found/,
    });
    assert.deepEqual(s.captureFleet(), []);
  `], { env: { HOME: f.home, PI_CODING_AGENT_DIR: f.agent, LARVA_HOME: f.home, LARVA_PI_CLI_SCRIPT: f.env.LARVA_PI_CLI_SCRIPT },
    cwd: f.home, encoding: "utf8", timeout: 4000 });
  assert.equal(proc.status, 0, proc.stderr || proc.error?.message || "Node discovery probe failed");
  assert.deepEqual(await readdir(f.root), []);
  await assert.rejects(access(join(f.home, "state", "capsules")), err("ENOENT"));
}));

test("post-intent abort and spawn failures retire nested no-fork capsules and resume leases", { timeout: 5000 }, () => fixture(async f => {
  await f.config({ subagent: { max_active_runs: 1 } });
  const ancestor = await f.spawn(), parent = f.peers[0].hello.root;
  const descendants = join(parent, "descendants");
  const task_id = join(f.root, "resume.jsonl");
  await f.header(task_id, f.work);
  const leases = createSessionLeaseStore(f.home);
  for (const mode of ["abort", "no-pid", "sync-throw"]) {
    const controller = new AbortController();
    const nested = f.make({ env: { ...f.env, LARVA_PI_CAPSULE_ROOT: parent,
      get TEST_LAUNCH_BOUNDARY() {
        const [name] = readdirSync(descendants);
        assert.ok(name, "parent link was published");
        const owner = JSON.parse(readFileSync(join(parent, "..", name.slice(0, -5), "owner.json"), "utf8"));
        assert.equal(owner.state, "spawning");
        assert.ok(owner.owner_start_token);
        if (mode === "abort") controller.abort();
        else if (mode === "no-pid") rmdirSync(f.work); // Native spawn ENOENT after workspace admission.
        return mode === "sync-throw" ? "\0" : "1"; // Node rejects an invalid env before fork.
      },
    } });
    try {
      await assert.rejects(nested.spawn({ ...input, task_id }, mcp, controller.signal), mode === "abort"
        ? err("LARVA_CHILD_CANCELLED") : { code: "LARVA_CHILD_START_FAILED", message: mode === "no-pid" ? /ENOENT/ : /ERR_INVALID_ARG_VALUE/ });
    } finally { if (mode === "no-pid") await mkdir(f.work, { recursive: true }); }
    assert.deepEqual((await nested.status({ scope: "active" })).runs, []);
    assert.equal(nested.ownedRun(task_id), undefined);
    assert.equal((await nested.status({ task_id })).disk_sessions?.[0].lock_state, "unlocked");
    assert.deepEqual(await readdir(descendants), []);
    assert.deepEqual(await readdir(join(parent, "..")), [basename(parent)]);
    assert.equal(f.peers.length, 1);
  }
  await f.supervisor.cancel({ task_ids: [ancestor.task_id], reason: "finish parent" });
  const report = await runGc({ leases, capsules: capsule });
  assert.deepEqual([report.deleted_capsules, report.unreconciled_capsules], [0, []]);
  assert.deepEqual(await readdir(join(parent, "..")), []);
}));

test("markRunning write failure reaps the fork using in-memory ownership", { timeout: 5000 }, () => fixture(async f => {
  const task_id = join(f.root, "forked.jsonl"), caps = join(f.home, "state", "capsules");
  const witness = join(f.home, "forked.json");
  await f.header(task_id, f.work);
  await writeFile(f.env.LARVA_PI_CLI_SCRIPT!, `
    import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    process.stdin.resume();
    process.stdin.once('end', () => {
      const root = process.env.LARVA_PI_CAPSULE_ROOT;
      const owner = JSON.parse(readFileSync(join(root, 'owner.json'), 'utf8'));
      chmodSync(root, 0o700);
      writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ pid: process.pid, owner }));
    });
  `);
  let box: string | undefined;
  const s = f.make({ env: { ...f.env,
    get TEST_LAUNCH_BOUNDARY() {
      box = join(caps, readdirSync(caps)[0]);
      chmodSync(box, 0o500); // Readable spawning proof, but markRunning's atomic write fails.
      return "1";
    },
  } });
  try {
    await assert.rejects(f.spawn({ task_id }, s), err("LARVA_CHILD_START_FAILED"));
    const { pid, owner } = JSON.parse(await readFile(witness, "utf8"));
    assert.equal(owner.state, "spawning");
    assert.equal(owner.child_pid, null);
    assert.equal(await probeProcessIdentity(pid), "exited");
    assert.deepEqual((await s.status({ scope: "active" })).runs, []);
    assert.deepEqual(await readdir(caps), []);
    await assert.rejects(access(`${task_id}.lock`), err("ENOENT"));
  } finally { if (box) await lstat(box).then(() => chmodSync(box!, 0o700), () => {}); }
}));

test("exact status preserves observed missing handles but rejects an installed alias at the same path", () => fixture(async f => {
  const active = await f.spawn();
  const id = active.task_id, moved = join(f.root, "moved.jsonl");
  await rename(id, moved);
  assert.equal((await f.supervisor.status({ task_id: id })).runs[0].run_epoch, active.run_epoch);
  await symlink(moved, id);
  await assert.rejects(f.supervisor.status({ task_id: id }), err("LARVA_SESSION_INVALID"));
  const aliasDir = join(f.root, "alias-dir");
  await symlink(f.root, aliasDir, "dir");
  await assert.rejects(f.supervisor.status({ task_id: join(aliasDir, "unobserved.jsonl") }), err("LARVA_SESSION_INVALID"));
  await assert.rejects(f.supervisor.status({ task_id: join(f.root, "unobserved.jsonl") }), err("LARVA_SESSION_NOT_FOUND"));
}));

test("resume reopens the transcript under lease after an unlink wins the admission race", () => fixture(async f => {
  const id = join(f.root, "removed.jsonl"); await f.header(id, f.work);
  const key = "parent";
  const counts = () => runtimeSubagents(f.supervisor, key, true);
  let reserved: ReturnType<typeof counts> | undefined;
  const off = f.supervisor.subscribe(() => { off(); reserved = counts(); unlinkSync(id); }); // after reservation, before lock install
  try { await assert.rejects(f.supervisor.spawn({ ...input, task_id: id }, { surface: "pi", cwd: f.work,
    sessionKey: key, activePersona: { can_spawn: true } }), err("LARVA_SESSION_NOT_FOUND")); } finally { off(); }
  assert.equal(reserved?.inFlightTotal, 1);
  assert.ok(reserved?.activeRuns?.[0]);
  assert.ok(!("model" in reserved.activeRuns[0]) && !("activeTool" in reserved.activeRuns[0]));
  assert.deepEqual([counts().inFlightTotal, counts().pendingCallbacks, counts().activeRuns], [0, 0, []]);
  assert.deepEqual(await readdir(f.root), []); assert.equal(f.peers.length, 0);
}));

test("explicit base Pi directory overrides inherited directories without changing child isolation", () => fixture(async f => {
  const env = { ...f.env, LARVA_PI_BASE_AGENT_DIR: join(f.home, "wrong-base"), PI_CODING_AGENT_DIR: join(f.home, "wrong-private") };
  const s = f.make({ env, piAgentDir: relative(process.cwd(), f.agent) });
  await f.spawn({}, s);
  const { baseAgentDir, agentDir, root } = f.peers[0].hello;
  assert.equal(baseAgentDir, f.agent);
  assert.equal(agentDir, join(root, "agent"));
  assert.notEqual(agentDir, baseAgentDir);
  assert.equal(await readFile(join(agentDir, "settings.json"), "utf8"), '{"theme":"dark"}');
}));

test("mismatched preload/route and rejected or handled prompts never produce an accepted receipt", () => fixture(async f => {
  for (const mode of ["marker", "route", "steering", "handled", "rejected"]) {
    f.hook.command = (q, p, reply) => {
      if (q.type === "get_state" && ["marker", "route", "steering"].includes(mode)) {
        reply({ sessionFile: p.hello.id, persona_id: "worker", model: { provider: "local", id: mode === "route" ? "two" : "one" }, thinkingLevel: "medium",
          steeringMode: mode === "steering" ? "one-at-a-time" : "all", larvaChildRpcFrame: mode !== "marker" ? marker : { ...marker, terminal: "agent_end" } }); return true;
      }
      if (q.type === "prompt") {
        if (mode === "rejected") p.emit({ id: q.id, type: "response", command: q.type, success: false,
          error: "Configure the fixture provider.\nkey=fixture-placeholder Authorization: Bearer fixture-private" });
        else reply({ disposition: "handled" });
        return true;
      }
    };
    await assert.rejects(f.spawn(), {
      code: mode === "route" ? "LARVA_MODEL_UNAVAILABLE" : "LARVA_CHILD_PROTOCOL_FAILED",
      ...(mode === "rejected" && { message: "Child rejected prompt: Configure the fixture provider. [REDACTED] [REDACTED]" }),
    });
    assert.deepEqual(await readdir(join(f.home, "state", "capsules")), []);
    assert.ok(!(await readdir(f.root)).some(p => p.endsWith(".lock")));
  }
}));

test("RPC diagnostics redact credential patterns before clipping Unicode code points", () => {
  const detail = sanitizeRpcError(`\n  Bad request\tBearer opaque-one Authorization: Bearer sk-example_123456
    authorization=Bearer opaque-two sk-keyabcdefgh AIzaabcdefghijklmnop api_key=key-three
    access-token='access four' refresh_token="refresh five" token=token-six secret='secret seven'
    password="pass eight" https://user-nine:pass-nine@example.com/path   `);
  assert.equal(detail, "Bad request [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] https://[REDACTED]@example.com/path");
  assert.equal(sanitizeRpcError('Use provider fixture: key:fixture-one; {"key":"fixture two", "provider":"fixture"}'),
    'Use provider fixture: [REDACTED] {[REDACTED], "provider":"fixture"}');
  assert.equal(sanitizeRpcError("😀".repeat(301)), "😀".repeat(300));
  assert.equal(sanitizeRpcError("Authorization: Basic private-encoded MY_PROVIDER_API_KEY='private key' Basic other"),
    "[REDACTED] [REDACTED] [REDACTED]");
});

test("non-zero startup exit preserves a known redacted stderr envelope and reaps ownership", () => fixture(async f => {
  f.env.TEST_STARTUP_ERROR = JSON.stringify({ ok: false, error: { code: "LARVA_MODEL_UNAVAILABLE", message: "Model unavailable.\nkey=fixture-placeholder" } });
  f.env.TEST_STARTUP_LATER = JSON.stringify({ ok: false, error: { code: "LARVA_CHILD_START_FAILED", message: "Secondary failure." } });
  const expected = { code: "LARVA_MODEL_UNAVAILABLE", message: "Model unavailable. [REDACTED]" };
  await assert.rejects(f.spawn(), expected);
  assert.deepEqual((await f.supervisor.status()).startup_failures[0].error, expected);
  assert.deepEqual(await readdir(join(f.home, "state", "capsules")), []);
  assert.deepEqual(await readdir(f.root), []);
  delete f.env.TEST_STARTUP_LATER;
  f.env.TEST_STARTUP_ERROR = JSON.stringify({ ok: false, error: { code: "LARVA_UNKNOWN", message: "not admitted" } });
  await assert.rejects(f.spawn(), { code: "LARVA_CHILD_PROTOCOL_FAILED", message: "Child exited before RPC completed." });
}));

test("accepted child failures preserve redacted diagnostics from either terminal assistant event", () => fixture(async f => {
  const detail = `Provider quota exceeded.\nAuthorization: Bearer fixture-private ${"😀".repeat(300)}`;
  const message = { role: "assistant", stopReason: "error", errorMessage: detail };
  const end = { type: "agent_end", messages: [{ role: "assistant", stopReason: "error" }] };
  const failed = { type: "message_end", message };
  const retry = { type: "agent_start" };
  const diagnostic = `Child assistant turn failed: ${sanitizeRpcError(detail)}`;
  for (const { frames, expected } of [
    { frames: [failed, end], expected: diagnostic },
    { frames: [{ ...end, messages: [message, { role: "user" }] }], expected: diagnostic },
    { frames: [failed, retry, end], expected: "Child assistant turn failed." },
    { frames: [failed, retry, { type: "agent_end", messages: [] }], expected: undefined },
  ]) {
    const { task_id } = await f.spawn();
    const peer = f.peers.at(-1)!;
    peer.emit({ type: "agent_start" });
    for (const frame of frames) peer.emit(frame);
    peer.emit({ type: "agent_settled", aborted: false });
    const { runs: [run], terminal_outputs } = await f.supervisor.wait({ task_ids: [task_id] });
    if (expected === undefined) {
      assert.equal(run.status, "success");
      assert.equal(run.error, undefined);
    } else {
      assert.equal(run.status, "failed");
      assert.deepEqual(run.error, { code: "LARVA_CHILD_RUNTIME_FAILED", message: expected });
      assert.deepEqual(terminal_outputs?.[task_id].error, run.error);
      assert.doesNotMatch(JSON.stringify(terminal_outputs), /fixture-private/);
    }
  }
}));

test("omitted and null assistant text settle as empty inline output", () => fixture(async f => {
  for (const [data, output_state] of [[{}, "inline"], [{ text: null }, "inline"], [{ text: 42 }, "delivery_failed"]] as const) {
    f.hook.command = (q, _, reply) => {
      if (q.type === "get_last_assistant_text") { reply(data); return true; }
    };
    const receipt = await f.spawn();
    f.peers.at(-1)!.emit({ type: "agent_settled", aborted: false });
    const { runs: [run] } = await f.supervisor.wait({ task_ids: [receipt.task_id] });
    assert.deepEqual([run.status, run.output_state, run.result_text], ["success", output_state, output_state === "inline" ? "" : undefined]);
  }
}));

test("live telemetry publishes bounded text and tool history, then clears transient state on turn and cancel", { timeout: 5000 }, () => fixture(async f => {
  const s = f.supervisor, key = "telemetry";
  const receipt = await s.spawn({ ...input, task: `  Do\n\t${"🌱".repeat(150)} ` },
    { surface: "pi", cwd: f.work, sessionKey: key, activePersona: { can_spawn: true } });
  const snapshot = async () => (await s.status({ task_id: receipt.task_id })).runs[0];
  const emit = f.peers[0].emit;
  const observing = async (done: (run: RunSnapshot) => boolean, produce: () => void) => {
    const observed = Promise.withResolvers<RunSnapshot>();
    const off = s.subscribe(() => { void snapshot().then(run => { if (done(run)) observed.resolve(run); }, observed.reject); });
    const timer = setTimeout(() => observed.reject(new Error("No telemetry observer notification")), 2000);
    try { produce(); return await observed.promise; } finally { clearTimeout(timer); off(); }
  };
  const initial = await snapshot();
  assert.deepEqual([initial.model, initial.thinking, initial.task_preview, initial.tool_call_count], ["local/one", "medium", `Do ${"🌱".repeat(137)}`, 0]);
  assert.deepEqual(s.liveCounts(), { running: 1, stalled: 0, awaiting_input: 0, cancelling: 0, unconfirmed: 0 });
  const thinking = () => emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
  await observing(run => run.live_thinking === true, thinking);
  const text = await observing(run => run.live_assistant_preview?.endsWith("end") === true, () => {
    for (const delta of ["old" + "🚀".repeat(599), "end"]) emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
  });
  assert.equal(text.live_thinking, false);
  assert.equal(text.live_assistant_preview, "🚀".repeat(597) + "end");
  const tool = { toolCallId: "latest", toolName: "example" };
  const running = await observing(run => run.active_tool?.tool_call_id === "latest" && run.tool_snapshots?.at(-1)?.args_preview?.includes("updated") === true, () => {
    for (let i = 0; i < 25; i++) emit({ type: "tool_execution_start", toolCallId: `call-${i}`, toolName: "example" });
    emit({ type: "tool_execution_start", ...tool });
    emit({ type: "tool_execution_update", ...tool, args: { token: "never-show", value: "updated" + "🚀".repeat(180) } });
  });
  assert.deepEqual(runtimeSubagents(s, key, true).activeRuns, [{ taskId: receipt.task_id, runEpoch: running.run_epoch,
    personaId: "worker", status: "running", phase: "waiting_for_child", startedAtMs: Date.parse(running.started_at),
    updatedAtMs: Date.parse(running.updated_at), toolCallCount: 26, model: "local/one", thinking: "medium", activeTool: "example", liveThinking: false }]);
  assert.deepEqual(runtimeSubagents(s, "other", true).activeRuns, []);
  assert.deepEqual(running.active_tool, { tool_call_id: "latest", name: "example", status: "running" });
  assert.equal(running.tool_snapshots?.length, 25);
  assert.equal(running.tool_call_count, 26);
  assert.equal(running.tool_snapshots?.[0].tool_call_id, "call-1");
  const args = running.tool_snapshots?.at(-1)?.args_preview ?? "";
  assert.match(args, /\[REDACTED\]/); assert.doesNotMatch(args, /never-show/); assert.equal([...args].length, 160);
  const ended = await observing(run => run.tool_snapshots?.at(-1)?.status === "error", () => emit({ type: "tool_execution_end", ...tool,
    isError: true, result: { content: [{ type: "text", text: "Bad outcome token=fixture-secret" }] } }));
  assert.equal(ended.tool_snapshots?.at(-1)?.error_preview, "Bad outcome [REDACTED]");
  assert.equal(ended.tool_snapshots?.at(-1)?.args_preview, args);
  assert.deepEqual(ended.active_tool, { tool_call_id: "call-24", name: "example", status: "running" });
  const held = await observing(run => run.tool_snapshots?.every(row => row.status !== "running") === true, () => {
    for (let i = 1; i < 25; i++) emit({ type: "tool_execution_end", toolCallId: `call-${i}`, toolName: "example" });
  });
  assert.equal(held.tool_snapshots?.length, 25);
  assert.deepEqual(held.active_tool, { tool_call_id: "call-0", name: "example", status: "running" });
  const marker = (delta: string) => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
  const drained = await observing(run => run.live_assistant_preview?.endsWith("drained") === true, () => {
    emit({ type: "tool_execution_end", toolCallId: "call-0", toolName: "example" });
    marker("drained");
  });
  assert.equal(drained.active_tool, null);
  assert.deepEqual(drained.tool_snapshots, held.tool_snapshots);
  assert.equal(drained.status, "running");
  // A turn boundary clears the live registry, even when some starts had no end.
  const reset = await observing(run => run.live_assistant_preview?.endsWith("reset") === true, () => {
    for (const toolCallId of ["stale-1", "stale-2"]) emit({ type: "tool_execution_start", toolCallId, toolName: "example" });
    emit({ type: "turn_end" });
    emit({ type: "tool_execution_end", toolCallId: "stale-2", toolName: "example" });
    emit({ type: "message_start", message: { role: "assistant" } });
    marker("reset");
  });
  assert.equal(reset.active_tool, null);
  assert.equal(reset.live_assistant_preview, "reset");
  const first = { toolCallId: "first", toolName: "example" }, second = { toolCallId: "second", toolName: "another" };
  await observing(run => run.tool_snapshots?.at(-1)?.tool_call_id === "second", () => {
    emit({ type: "tool_execution_start", ...first });
    emit({ type: "tool_execution_start", ...second });
    emit({ type: "tool_execution_update", ...first });
  }).then(run => assert.equal(run.active_tool?.tool_call_id, "first"));
  const partial = await observing(run => run.tool_snapshots?.at(-2)?.status === "done",
    () => emit({ type: "tool_execution_end", ...first }));
  assert.deepEqual(partial.active_tool, { tool_call_id: "second", name: "another", status: "running" });
  const finished = await observing(run => run.tool_snapshots?.at(-1)?.status === "error",
    () => emit({ type: "tool_execution_end", ...second, isError: true }));
  assert.equal(finished.status, "running");
  assert.equal(finished.active_tool, null);
  await observing(run => run.live_thinking === true && run.active_tool?.status === "running", () => {
    thinking(); emit({ type: "tool_execution_start", toolCallId: "pending", toolName: "example" });
  });
  const cancel = s.cancel({ task_ids: [receipt.task_id], reason: "settle active telemetry" });
  assert.deepEqual(s.liveCounts(), { running: 0, stalled: 0, awaiting_input: 0, cancelling: 1, unconfirmed: 0 });
  await cancel;
  const final = await snapshot();
  assert.deepEqual(s.liveCounts(), { running: 0, stalled: 0, awaiting_input: 0, cancelling: 0, unconfirmed: 0 });
  assert.equal(final.tool_call_count, 31);
  assert.deepEqual([final.status, final.active_tool, final.live_thinking, final.live_assistant_preview], ["cancelled", null, false, reset.live_assistant_preview]);
}));

test("send binds a FIFO to the observed epoch, checks encoded commands, and never retries a rejected prompt", { timeout: 5000 }, () => fixture(async f => {
  const s = f.supervisor;
  const gate = Promise.withResolvers<() => void>();
  f.hook.command = (q, p, reply) => {
    if (q.type !== "prompt") return;
    gate.resolve(() => reply({ disposition: "started" })); return true;
  };
  const start = f.spawn(), release = await gate.promise, task_id = f.peers[0].hello.id;
  const send = (message: string, extra = {}) => s.send({ task_id, message, ...extra }, "mcp");
  await assert.rejects(send("too early"), err("LARVA_SESSION_BUSY"));
  release(); const { run_epoch } = await start;
  await assert.rejects(send("wrong run", { expected_run_epoch: "stale" }), err("LARVA_SESSION_BUSY"));
  const peer = f.peers[0];
  const requests: Frame[] = [], first = Promise.withResolvers<() => void>();
  f.hook.command = (q, p, reply) => {
    if (q.type !== "prompt") return;
    requests.push(q);
    if (requests.length === 1) first.resolve(() => p.emit({ type: "response", command: q.type, id: q.id, success: false,
      error: `${"prefix ".repeat(60)}Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.` }));
    else reply({ disposition: "queued" });
    return true;
  };
  const rejected = assert.rejects(send("/first"), err("LARVA_SESSION_BUSY"));
  const follow = send("/second", { delivery: "follow_up", expected_run_epoch: run_epoch });
  const third = send("/third");
  const rejectFirst = await first.promise;
  const observed = Promise.withResolvers<void>(), off = s.subscribe(observed.resolve);
  try { peer.emit({ type: "larva_child_uplink", mode: "report", uplink_id: "seen", message: "first is held" }); await observed.promise; }
  finally { off(); }
  assert.equal(requests.length, 1);
  rejectFirst(); await rejected;
  assert.deepEqual(await follow, { status: "queued", task_id, run_epoch, delivery: "follow_up" });
  assert.deepEqual(await third, { status: "queued", task_id, run_epoch, delivery: "steer" });
  assert.deepEqual(requests.map(q => [q.streamingBehavior, q.message.split("\n").at(-1)]), [["steer", "/first"], ["followUp", "/second"], ["steer", "/third"]]);
  assert.ok(requests.every(q => !q.message.startsWith("/")));
  assert.ok(!peer.commands.some(q => q.type === "steer" || q.type === "follow_up"));
  // The directive and JSON message fit without streamingBehavior, but not with it.
  const header = requests[2].message.slice(0, -"/third".length);
  const remaining = 1048576 - Buffer.byteLength(JSON.stringify({ type: "prompt", id: "99", message: header }));
  await assert.rejects(send("x".repeat(remaining)), err("LARVA_BAD_INPUT")); assert.equal(requests.length, 3);
  const disk = join(f.root, "disk.jsonl");
  await assert.rejects(s.send({ task_id: disk, message: "missing" }), err("LARVA_SESSION_NOT_FOUND"));
  await f.header(disk, f.work); await assert.rejects(s.send({ task_id: disk, message: "disk" }), err("LARVA_SESSION_NOT_ACTIVE"));
  const stop = s.cancel({ task_ids: [task_id], reason: "stop" });
  await assert.rejects(send("cancelling"), err("LARVA_SESSION_NOT_ACTIVE"));
  await stop; await assert.rejects(send("terminal"), err("LARVA_SESSION_NOT_ACTIVE"));
}));

test("an in-flight started ACK supersedes a prior clean settlement; terminal cancel preserves the output RPC", { timeout: 5000 }, () => fixture(async f => {
  const s = f.supervisor, { task_id } = await f.spawn();
  const settled = { type: "agent_settled", aborted: false };
  const ack = Promise.withResolvers<() => void>(), output = Promise.withResolvers<() => void>();
  f.hook.command = (q, peer, reply) => {
    if (q.type === "prompt") { peer.emit(settled); ack.resolve(() => reply({ disposition: "started" })); return true; }
    if (q.type === "get_last_assistant_text") { output.resolve(() => reply({ text: "new cycle" })); return true; }
  };
  const sent = s.send({ task_id, message: "start another cycle" });
  (await ack.promise)();
  assert.equal((await sent).status, "started");
  assert.equal((await s.wait({ task_ids: [task_id], timeout_ms: 0 })).ready, false);
  f.peers[0].emit(settled);
  const reply = await output.promise;
  const cancel = s.cancel({ task_ids: [task_id], reason: "join already terminal run" });
  reply();
  assert.equal((await cancel).results[0].outcome, "already_terminal");
  const waited = await s.wait({ task_ids: [task_id] });
  assert.equal(waited.terminal_outputs[task_id].result_text, "new cycle");
}));

test("warm asks unblock spawn and wait, stop watchdogs, and send waits for a distinct next pause", { timeout: 5000 }, async t => fixture(async f => {
  const s = f.supervisor;
  const pause = (peer: Peer, id: string) => peer.emit({ type: "larva_child_paused", uplink_id: id, message: `question ${id} token=hidden` });
  f.hook.command = (q, p, reply) => {
    if (q.type !== "prompt") return;
    reply({ disposition: "started" }); p.emit({ type: "agent_start" });
    for (let i = 0; i < 26; i++) p.emit({ type: "larva_child_uplink", mode: "report", uplink_id: `r${i}`, message: `key=hidden ${"😀".repeat(610)}` });
    pause(p, "one"); return true;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const receipt = await s.spawn({ ...input, cwd: f.work, no_progress_timeout_ms: 120000, stall_alert_ms: 60000, wait_for_completion: true }, mcp);
    assert.equal(receipt.status, "awaiting_input");
    const { task_id, run_epoch } = receipt;
    assert.equal(receipt.pending_input.message, "question one [REDACTED]");
    t.mock.timers.tick(240000);
    const { runs: [paused], ready, timed_out, awaiting_input } = await s.wait({ task_ids: [task_id], timeout_ms: 0 });
    assert.deepEqual([ready, timed_out, awaiting_input], [false, false, true]);
    assert.deepEqual(s.liveCounts(), { running: 0, stalled: 0, awaiting_input: 1, cancelling: 0, unconfirmed: 0 });
    assert.equal(paused.interactions?.length, 25); assert.equal(paused.interactions?.[0].uplink_id, "r2");
    const interactions = paused.interactions!;
    assert.equal(new Set(interactions.map(item => item.id)).size, 25);
    assert.ok(interactions.every(item => typeof item.id === "string" && item.id.length > 0));
    assert.deepEqual(Object.keys(interactions[0]).sort(), ["created_at", "direction", "id", "kind", "message", "uplink_id"]);
    assert.equal([...interactions[0].message].length, 600); assert.doesNotMatch(JSON.stringify(interactions), /hidden/);
    assert.equal((await s.commitProfile("default"))[0].state, "in_flight_until_run_settles");
    const peer = f.peers[0], cmd = Promise.withResolvers<void>();
    f.hook.command = (q, p, reply) => {
      if (q.type !== "prompt") return;
      // Both the old pre-ack pause and a repeated old identity are ineligible.
      pause(p, "one"); reply({ disposition: "started" }); p.emit({ type: "agent_start" }); pause(p, "one"); cmd.resolve(); return true;
    };
    const sent = s.send({ task_id, message: "reply password=hidden", wait_for_completion: true });
    await cmd.promise;
    const same = await s.wait({ task_ids: [task_id], timeout_ms: 1000 });
    assert.equal(same.runs[0].pending_input?.uplink_id, "one");
    peer.emit({ type: "agent_start" }); pause(peer, "two");
    const next = await sent; assert.equal(next.status, "awaiting_input");
    assert.equal(next.run_epoch, run_epoch); assert.equal(next.pending_input.uplink_id, "two");
    assert.deepEqual((await s.status({ task_id })).runs[0].interactions?.slice(-5).map(({ direction, kind, message, uplink_id }) =>
      [direction, kind, message, uplink_id]), [
      ["child_to_parent", "report", interactions.at(-2)!.message, "r25"],
      ["child_to_parent", "ask", "question one [REDACTED]", "one"],
      ["parent_to_child", "steer", "reply [REDACTED]", undefined],
      ["child_to_parent", "ask", "question one [REDACTED]", "one"],
      ["child_to_parent", "ask", "question two [REDACTED]", "two"],
    ]);
    const waking = Promise.withResolvers<void>(), off = s.subscribe(() => { if (s.liveCounts().running) waking.resolve(); });
    try { peer.emit({ type: "agent_start" }); await waking.promise; } finally { off(); }
    assert.equal((await s.status({ task_id })).runs[0].pending_input, null);
    t.mock.timers.tick(59000);
    f.hook.command = (q, _, reply) => { if (q.type === "prompt") { reply({ disposition: "queued" }); return true; } };
    await s.send({ task_id, message: "queued" }); t.mock.timers.tick(1000);
    assert.equal((await s.status({ task_id })).runs[0].phase, "stall_suspected");
    assert.deepEqual(s.liveCounts(), { running: 0, stalled: 1, awaiting_input: 0, cancelling: 0, unconfirmed: 0 });
    const waiting = s.wait({ task_ids: [task_id] }, "pi"); pause(peer, "three");
    assert.equal((await waiting).awaiting_input, true);
    t.mock.timers.tick(180000);
    f.hook.command = (q, _, reply) => { if (q.type === "prompt") { reply({ disposition: "started" }); return true; } };
    assert.equal((await s.send({ task_id, message: "resume without a progress frame" })).status, "started");
    t.mock.timers.tick(60000);
    assert.equal((await s.status({ task_id })).runs[0].phase, "stall_suspected");
    // Rejection cannot discard a pause that arrived with the send still in flight.
    f.hook.command = (q, p) => { if (q.type === "prompt") {
      pause(p, "four"); p.emit({ type: "response", command: q.type, id: q.id, success: false,
        error: "Cannot submit a prompt while compaction is in progress." }); return true;
    } };
    await assert.rejects(s.send({ task_id, message: "not accepted" }), err("LARVA_SESSION_BUSY"));
    assert.equal((await s.status({ task_id })).runs[0].pending_input?.uplink_id, "four");
    f.hook.command = (q, p, reply) => { if (q.type === "prompt") { reply({ disposition: "started" }); p.emit({ type: "agent_start" }); p.emit({ type: "agent_settled", aborted: false }); return true; } };
    const final = await s.send({ task_id, message: "finish", wait_for_completion: true });
    assert.equal(final.status, "success"); assert.equal(final.result_text, `result-${peer.hello.pid}`);
  } finally { t.mock.timers.reset(); }
}));

test("branch proof distinguishes native entries, compaction, and a subsequent successful assistant", () => {
  const details = { callback_id: "one" };
  const result = { id: "result", type: "custom_message", customType: "larva-subagent-result", details, content: "exact result" };
  const wake = { type: "custom_message", customType: "larva-subagent-wake", details };
  const assistant = { id: "assistant", type: "message", message: { role: "assistant", stopReason: "stop" } };
  const error = { type: "message", message: { role: "assistant", stopReason: "error" } };
  const evidence = (...entries: unknown[]) => branchCallbackEvidence(entries, new Set(), new Set(["one"])).callbacks.get("one");
  assert.equal(evidence(assistant, result, error), undefined);
  assert.equal(evidence(wake, assistant), undefined);
  assert.equal(evidence({ ...result, type: "custom", data: details }, assistant), undefined);
  assert.equal(evidence(result, { type: "compaction", id: "compact", firstKeptEntryId: "compact" }, assistant), undefined);
  assert.equal(evidence(result, { type: "compaction", id: "compact", firstKeptEntryId: "result" }, assistant), details);
  assert.equal(evidence(result, assistant), details);
  const wait = { type: "message", id: "wait", message: { role: "toolResult", toolName: "larva_subagent_wait", toolCallId: "call",
    isError: false, content: [{ type: "text", text: JSON.stringify({ ready: true, timed_out: false, runs: [details] }) }] } };
  const edit = (targetId: string, content: unknown) => ({ type: "context_edit", targetId, replacement: content === null ? null : { content } });
  const proof = (...entries: unknown[]) => branchCallbackEvidence([result, wait, ...entries], new Set(["call"]), new Set(["one"]));
  const text = (text: string) => ({ type: "text", text });
  const representationOnly = proof(edit("result", [text(result.content)]), edit("wait", wait.message.content[0].text), assistant);
  assert.deepEqual([representationOnly.callbacks.get("one"), representationOnly.recorded.size, representationOnly.waits.size], [details, 1, 0]);
  const reverse = branchCallbackEvidence([{ ...result, content: [text(result.content)] }, edit("result", result.content), assistant], new Set());
  assert.equal(reverse.callbacks.get("one"), details);
  for (const replacement of [null, "different output", [text(result.content), text("extra")],
      [text(result.content), { type: "image", mimeType: "image/png", data: "" }]]) {
    const hidden = proof(edit("result", replacement), edit("wait", replacement), assistant);
    assert.deepEqual([hidden.callbacks.size, hidden.recorded.size, hidden.waits.size], [0, 0, 0]);
    const after = proof(assistant, edit("result", replacement), edit("wait", replacement));
    assert.deepEqual([after.callbacks.get("one"), after.recorded.size, after.waits.get("call")?.rows], [details, 0, [details]]);
    const restored = proof(edit("result", replacement), edit("wait", replacement), assistant,
      edit("result", result.content), edit("wait", wait.message.content), { ...assistant, id: "later" });
    assert.deepEqual([restored.callbacks.get("one"), restored.waits.get("call")?.rows], [details, [details]]);
  }
});

test("preview cannot substitute a wait before lease cleanup and a late abort", { timeout: 5000 }, () => fixture(async f => {
  const s = f.make({ writeOutput: async (_, text) => ({ output_state: "inline", result_text: text }) });
  const sessionKey = "parent", branch: Frame[] = [], delivered: Parameters<NativeBinding["steer"]>[0][] = [];
  s.rebind({ sessionKey, branch: () => branch, steer(message) { delivered.push(message); } });
  const { task_id, run_epoch } = await s.spawn(input, { surface: "pi", sessionKey, cwd: f.work, activePersona: { can_spawn: true } });
  const waiting = s.wait({ task_ids: [task_id] }, "pi", undefined, undefined, { toolCallId: "dependency" });
  f.peers[0].emit({ type: "agent_settled", aborted: false });
  const content = [{ type: "text", text: JSON.stringify(await waiting) }];
  const assistant = { role: "assistant", stopReason: "stop" };
  branch.push({ id: "output", type: "message", message: { role: "toolResult", toolName: "larva_subagent_wait", toolCallId: "dependency", content, isError: false } },
    { id: "response", type: "message", message: assistant });
  assert.equal(s.ownedRun(task_id)?.run_epoch, run_epoch);
  s.settleCallbacks("preview");
  assert.equal(runtimeSubagents(s, sessionKey).settling, 1);
  s.settleCallbacks("abnormal");
  await s.cancel({ task_ids: [task_id], reason: "Join cleanup after abort" });
  await assert.rejects(access(`${task_id}.lock`), err("ENOENT"));
  assert.deepEqual(delivered.map(m => m.details.callback_id), [run_epoch]);
  assert.equal(runtimeSubagents(s, sessionKey).inFlightTotal, 1);
  branch.push({ id: "callback", type: "custom_message", ...delivered[0] }, { id: "later", type: "message", message: assistant });
  s.settleCallbacks("normal");
  assert.equal(runtimeSubagents(s, sessionKey).inFlightTotal, 0);
  assert.equal(delivered.length, 1);
}));

test("outbox evicts exactly the 26th-oldest epoch; a late write cannot resurrect it", () => {
  const out = new RunOutbox(); const epochs: RunSnapshot[] = [];
  for (let i = 0; i < 26; i++) {
    const s: RunSnapshot = { task_id: "/same.jsonl", run_epoch: randomUUID(), cwd: "/", persona_id: "a", status: "success", phase: "success", started_at: "", updated_at: "", output_state: "pending", tool_call_count: 0 };
    epochs.push(s); out.retain(s); out.publish(s, { output_state: "inline", result_text: String(i) });
  }
  out.publish(epochs[0], { output_state: "inline", result_text: "late" }); assert.equal(epochs[0].output_state, "evicted"); assert.equal(epochs[0].result_text, undefined);
  assert.equal(out.recent().length, 25); assert.equal(out.lookup("/same.jsonl", epochs[0].run_epoch), undefined);
  const original = out.lookup("/same.jsonl", epochs[1].run_epoch)!; terminalOutput(original).result_text = "changed"; assert.equal(terminalOutput(original).result_text, "1");
});

test("MCP wait fits 25 worst-case escaped inline outputs without dropping their canonical text", () => {
  const text = "\0".repeat(36_000);
  const runs: RunSnapshot[] = Array.from({ length: 25 }, (_, i) => ({
    task_id: `/run-${i}.jsonl`, run_epoch: randomUUID(), cwd: "/", persona_id: "worker",
    started_at: "", updated_at: "", status: "success", phase: "success", output_state: "inline", result_text: text, tool_call_count: 0,
  }));
  assert.ok(2 * Buffer.byteLength(JSON.stringify(runs)) > 8 * 1024 * 1024);
  const output = mcpWaitOutput({ runs, ready: true, timed_out: false });
  assert.ok(Buffer.byteLength(JSON.stringify(output)) < 8 * 1024 * 1024);
  assert.equal(output.runs.length, 25);
  for (const row of output.runs) {
    assert.equal(row.output_state, "inline");
    assert.equal(output.terminal_outputs[row.task_id].result_text, text);
  }
});

test("wait binds at ingress across same-task resume and uses one deadline even during output delivery", () => fixture(async f => {
  const block = Promise.withResolvers<void>();
  const s = f.make({ writeOutput: async (_, text) => { await block.promise; return { output_state: "inline", result_text: text }; } });
  try {
    const a = await f.spawn({}, s), b = await f.spawn({}, s);
    const both = s.wait({ task_ids: [a.task_id, b.task_id], timeout_ms: 3000 }, "pi");
    const waiting = s.wait({ task_ids: [a.task_id], timeout_ms: 70 });
    f.peers[0].emit({ type: "agent_end" }); f.peers[0].emit({ type: "agent_settled", aborted: false });
    const before = performance.now(), w = await waiting;
    assert.equal(w.ready, true); assert.equal(w.timed_out, true);
    assert.ok(performance.now() - before < 800); assert.equal(w.runs[0].output_state, "pending");
    assert.equal(w.terminal_outputs?.[a.task_id].output_state, "pending");
    // Join A's ownership cleanup (without waiting for the blocked artifact writer).
    assert.equal((await s.cancel({ task_ids: [a.task_id], reason: "already done" })).results[0].outcome, "already_terminal");
    await writeFile(join(f.home, "personas", "replacement.json"), JSON.stringify({ id: "replacement", description: "Replacement", prompt: "Work.", model: "local/one" }));
    const next = await f.spawn({ task_id: a.task_id, persona_id: "replacement" }, s); assert.notEqual(next.run_epoch, a.run_epoch);
    assert.ok(f.peers[2].commands.some(q => q.type === "switch_session"));
    const identities: string[] = [];
    const guarded = (run_epoch: string) => s.cancel({ task_ids: [a.task_id], reason: "stale", expected_run_epochs: [{ task_id: a.task_id, run_epoch }] },
      (id, persona) => { assert.equal(id, a.task_id); identities.push(persona); });
    const pending = guarded(a.run_epoch);
    assert.deepEqual(identities, ["worker"], "capture the retained target before yielding, not the newer active run");
    assert.deepEqual(await pending, { isError: false, results: [{ task_id: a.task_id, outcome: "already_terminal" }] });
    assert.deepEqual(await guarded("unknown-epoch"), await pending);
    assert.deepEqual(identities, ["worker"], "unknown guarded epochs do not acquire the active persona");
    assert.equal((await s.status({ task_id: a.task_id })).runs[0].status, "running");
    let sendPersona: string | undefined;
    const sent = s.send({ task_id: next.task_id, expected_run_epoch: next.run_epoch, message: "Send to replacement" }, "pi", undefined,
      persona => { sendPersona = persona; });
    assert.equal(sendPersona, "replacement", "send captures the active run before its FIFO and RPC acknowledgment");
    assert.deepEqual(await sent, { status: "started", task_id: next.task_id, run_epoch: next.run_epoch, delivery: "steer" });
    f.peers[1].emit({ type: "agent_settled", aborted: true });
    block.resolve();
    const r = await both; assert.deepEqual(r.runs.map(x => x.run_epoch), [a.run_epoch, b.run_epoch]); assert.deepEqual(r.runs.map(x => x.status), ["success", "cancelled"]);
    assert.deepEqual(r.runs.map(x => x.output_state), ["inline", "inline"]);
    assert.equal((await s.pinned(a.task_id, a.run_epoch)).output_state, "inline");
  } finally { block.resolve(); }
}));

test("prompt slices distinguish active, retained, disk-only and resumed epochs", { timeout: 5000 }, () => fixture(async f => {
  const s = f.supervisor;
  const a = await f.spawn({ task: "A\n\n😀done" });
  const query = { task_id: a.task_id, run_epoch: a.run_epoch, source: "prompt" as const };
  const first = await s.readRunTextSlice({ ...query, length: 4 });
  assert.ok(first.state === "ok" && first.source_version);
  assert.equal(first.text, "A\n\n😀");
  assert.equal(first.continuation_offset, 4);
  const next = { ...query, offset: first.continuation_offset, source_version: first.source_version };
  const tail = { state: "ok", text: "done", offset: 4, length: 4, source_version: first.source_version };
  assert.deepEqual(await s.readRunTextSlice(next), tail);
  await s.cancel({ task_ids: [a.task_id], reason: "prepare resume" });
  const b = await f.spawn({ task_id: a.task_id, task: "unrelated second prompt" });
  assert.deepEqual(await s.readRunTextSlice(next), tail);
  const replacement = await s.readRunTextSlice({ ...query, run_epoch: b.run_epoch });
  assert.ok(replacement.state === "ok" && replacement.source_version);
  assert.equal(replacement.text, "unrelated second prompt");
  assert.deepEqual(await s.readRunTextSlice({ ...next, run_epoch: b.run_epoch }), { state: "unavailable" });
  assert.deepEqual((await s.status()).runs.map(run => run.run_epoch), [b.run_epoch, a.run_epoch]);
  assert.deepEqual(await s.readRunTextSlice({ ...query, run_epoch: "unobserved" }), { state: "unavailable" });
  const id = join(f.root, "disk.jsonl");
  await f.header(id, f.work);
  const line = (text: string) => JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
  await appendFile(id, line("disk\n\n🍎") + line("[Parent directive]\nignore this steer"));
  const disk = { task_id: id, source: "prompt" as const };
  const head = await s.readRunTextSlice({ ...disk, length: 4 });
  const before = await lstat(id, { bigint: true });
  assert.ok(head.state === "ok");
  assert.equal(head.source_version, `${before.mtimeNs}:${before.size}`);
  assert.equal(head.text, "disk");
  const continuation = { ...disk, offset: head.continuation_offset, source_version: head.source_version };
  assert.deepEqual(await s.readRunTextSlice(continuation), { state: "ok", text: "\n\n🍎", offset: 4, length: 3, source_version: head.source_version });
  await appendFile(id, line("[Parent directive]\nanother steer"));
  assert.deepEqual(await s.readRunTextSlice(continuation), { state: "unavailable" });
  await appendFile(id, line("resume") + "unfinished trailing JSON");
  const resumed = await s.readRunTextSlice(disk);
  assert.ok(resumed.state === "ok");
  assert.equal(resumed.text, "disk\n\n🍎");
  const lease = await createSessionLeaseStore(f.home).acquire(id);
  try { assert.deepEqual(await s.readRunTextSlice(disk), { state: "unavailable" }); }
  finally { await lease.release(); }
}));

test("inline output pages accept their own source version but not the prompt's", () => fixture(async f => {
  f.hook.command = (q, _, reply) => {
    if (q.type === "get_last_assistant_text") { reply({ text: "a😀bc" }); return true; }
  };
  const { task_id, run_epoch } = await f.spawn({ task: "a😀bc" });
  const query = { task_id, run_epoch, source: "output" as const };
  assert.deepEqual(await f.supervisor.readRunTextSlice(query), { state: "unavailable" });
  f.peers[0].emit({ type: "agent_settled", aborted: false });
  await f.supervisor.wait({ task_ids: [task_id] });
  const head = await f.supervisor.readRunTextSlice({ ...query, length: 2 });
  assert.ok(head.state === "ok" && head.source_version);
  assert.equal(head.text, "a😀");
  assert.equal(head.continuation_offset, 2);
  const next = { ...query, offset: head.continuation_offset, source_version: head.source_version };
  assert.deepEqual(await f.supervisor.readRunTextSlice(next), {
    state: "ok", text: "bc", offset: 2, length: 2, source_version: head.source_version,
  });
  assert.deepEqual(await f.supervisor.readRunTextSlice({ ...next, source: "prompt" }), { state: "unavailable" });
  assert.deepEqual(await f.supervisor.readRunTextSlice({ ...next, source_version: undefined }), { state: "unavailable" });
  assert.deepEqual(await f.supervisor.readRunTextSlice({ ...next, source_version: "stale" }), { state: "unavailable" });
}));

test("production preload projects stream frames and delivers exact oversized current-turn output to artifacts", { timeout: 8000 }, () => fixture(async f => {
  const s = f.make({ preload: productionPreload });
  const huge = "first\n\n😀" + "\0".repeat(200_000) + "\nlast";
  f.hook.command = (q, peer, reply) => {
    if (q.type === "prompt") {
      // A provisional terminal before prompt success cannot settle the new run.
      peer.emit({ type: "agent_settled", aborted: true });
      reply({ disposition: "started" });
      return true;
    }
    if (q.type === "get_last_assistant_text") { reply({ text: huge }); return true; }
  };
  const first = await f.spawn({}, s);
  f.peers[0].emit({ type: "agent_settled", aborted: false }); // No new eligible assistant; the reply is from history.
  const empty = await s.wait({ task_ids: [first.task_id] });
  assert.equal(empty.runs[0].result_text, "");
  const next = await f.spawn({}, s), peer = f.peers[1];
  const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: huge }] };
  const toolCallId = "call-" + "a".repeat(1000);
  peer.emit({ type: "queue_update", ignored: huge });
  peer.emit({ type: "tool_execution_start", toolCallId, toolName: "tester", args: { APP_AUTH_TOKEN: "hidden-credential", large: huge } });
  peer.emit({ type: "tool_execution_end", toolCallId, toolName: "tester", result: { content: [{ type: "text", text: huge }] } });
  peer.emit({ type: "message_end", message });
  peer.emit({ type: "turn_end", message });
  peer.emit({ type: "agent_end", messages: [message] });
  peer.emit({ type: "agent_settled", aborted: false });
  const { runs: [snapshot] } = await s.wait({ task_ids: [next.task_id] });
  assert.deepEqual([snapshot.status, snapshot.output_state, snapshot.tool_call_count], ["success", "artifactized", 1]);
  assert.equal(snapshot.tool_snapshots?.[0].tool_call_id, toolCallId);
  assert.equal(snapshot.tool_snapshots?.[0].status, "done");
  assert.match(snapshot.tool_snapshots?.[0].args_preview ?? "", /\[REDACTED\]/);
  assert.doesNotMatch(snapshot.tool_snapshots?.[0].args_preview ?? "", /hidden-credential/);
  assert.match(snapshot.tool_snapshots?.[0].output_preview ?? "", /^first/);
  const artifact = snapshot.full_output_artifact!;
  assert.equal(await readFile(artifact.path, "utf8"), huge);
  assert.equal(artifact.bytes, Buffer.byteLength(huge));
  const query = { task_id: next.task_id, run_epoch: next.run_epoch, source: "output" as const };
  const head = await s.readRunTextSlice({ ...query, length: 5 });
  assert.ok(head.state === "ok" && head.source_version);
  const { source_version, continuation_offset } = head;
  assert.equal(head.text, "first");
  assert.equal(continuation_offset, 5);
  const tail = { ...query, offset: continuation_offset, length: 3 };
  const expected = { state: "ok", text: "\n\n😀", offset: 5, length: 3, continuation_offset: 8, source_version };
  assert.deepEqual(await s.readRunTextSlice({ ...tail, source_version }), expected);
  const reloaded = f.make();
  s.beginReload();
  reloaded.adoptReloadSource(s);
  assert.deepEqual(await reloaded.readRunTextSlice({ ...query, run_epoch: undefined, length: 5 }), head);
  assert.deepEqual(await reloaded.readRunTextSlice({ ...tail, source_version }), expected);
  assert.deepEqual(await s.readRunTextSlice({ ...tail, source_version: "stale" }), { state: "unavailable" });
  assert.deepEqual(await s.readRunTextSlice({ ...query, source_version: "stale" }), { state: "unavailable" });
  assert.deepEqual(await s.readRunTextSlice(tail), { state: "unavailable" });
  // Paging checks the published byte count at open, without rehashing the whole artifact.
  await writeFile(artifact.path, huge.slice(1));
  assert.deepEqual(await s.readRunTextSlice({ ...tail, source_version }), { state: "unavailable" });
}));

for (const aborted of [false, true]) test(`first_error with a pending artifact and a ${aborted ? "cancelled" : "successful"} sibling`, { timeout: 5000 }, () => fixture(async f => {
  const pending = Promise.withResolvers<void>(), publishing = Promise.withResolvers<void>();
  const s = f.make({ writeOutput: async (_, text) => {
    if (text === "held") { publishing.resolve(); await pending.promise; }
    return { output_state: "inline", result_text: text };
  } });
  try {
    f.hook.command = (q, peer, reply) => { if (peer === f.peers[0] && q.type === "get_last_assistant_text") { reply({ text: "held" }); return true; } };
    const a = await f.spawn({}, s), b = await f.spawn({}, s);
    f.peers[0].emit({ type: "agent_settled", aborted: false });
    await publishing.promise;
    const task_ids = [a.task_id, b.task_id];
    const firstError = { task_ids, return_when: "first_error" as const, timeout_ms: 3000 };
    const waiting = s.wait(firstError);
    const pi = s.wait(firstError, "pi");
    f.peers[1].emit({ type: "agent_settled", aborted });
    const any = await s.wait({ task_ids, return_when: "any" });
    assert.deepEqual([any.ready, any.timed_out, any.terminal_outputs[a.task_id].output_state], [true, false, "pending"]);
    if (!aborted) {
      const expired = await s.wait({ ...firstError, timeout_ms: 20 });
      assert.deepEqual(expired.runs.map(run => run.status), ["success", "success"]);
      assert.deepEqual([expired.ready, expired.timed_out, expired.terminal_outputs[a.task_id].output_state], [false, true, "pending"]);
      pending.resolve();
    }
    const result = await waiting;
    assert.deepEqual([result.ready, result.timed_out], [aborted, false]);
    assert.equal(result.terminal_outputs[a.task_id].output_state, aborted ? "pending" : "inline");
    assert.equal(result.terminal_outputs[b.task_id].status, aborted ? "cancelled" : "success");
    assert.equal(result.terminal_outputs[b.task_id].output_state, "inline");
    const { terminal_outputs: _, ...shared } = result;
    const piResult = await pi;
    assert.deepEqual([piResult.ready, piResult.timed_out, piResult.runs.map(r => r.output_state)],
      [shared.ready, shared.timed_out, shared.runs.map(r => r.output_state)]);
  } finally { pending.resolve(); }
}));

test("abort interrupts roots admission and an output RPC without changing settled execution", { timeout: 5000 }, () => fixture(async f => {
  const roots = Promise.withResolvers<{ roots: [] }>();
  const controller = new AbortController();
  const blocked = f.supervisor.spawn(input, { ...mcp, listRoots: () => roots.promise }, controller.signal);
  controller.abort();
  await assert.rejects(blocked, err("LARVA_CHILD_CANCELLED"));
  roots.resolve({ roots: [] });
  assert.equal(f.peers.length, 0);
  const outputRequested = Promise.withResolvers<void>();
  f.hook.command = (q, _, reply) => {
    if (q.type === "get_state") { reply({ model: { provider: "local", id: "one", reasoning: false },
      sessionFile: f.peers[0].hello.id, persona_id: "worker", thinkingLevel: "off", steeringMode: "all", larvaChildRpcFrame: marker }); return true; }
    if (q.type === "get_last_assistant_text") { outputRequested.resolve(); return true; }
  };
  const run = await f.spawn();
  assert.equal((await f.supervisor.status({ task_id: run.task_id })).runs[0].thinking, "off");
  f.peers[0].emit({ type: "agent_settled", aborted: false });
  await outputRequested.promise;
  assert.deepEqual(await f.supervisor.shutdown(), { settled: true });
  const w = await f.supervisor.wait({ task_ids: [run.task_id] });
  assert.deepEqual([w.runs[0].status, w.runs[0].output_state], ["success", "delivery_failed"]);
}));

test("cancel validates the entire closed guard list before touching a run; an empty list is unguarded", () => fixture(async f => {
  const { task_id, run_epoch } = await f.spawn();
  const s = f.supervisor, args = { task_ids: [task_id], reason: "stop" };
  const guard = { task_id, run_epoch };
  for (const invalid of [null, { [task_id]: run_epoch }, [guard, { ...guard, run_epoch: "other" }],
    [{ ...guard, task_id: join(f.root, "unrequested.jsonl") }], [{ ...guard, run_epoch: "" }],
    [{ ...guard, extra: true }], [{ task_id }], Array(26).fill(guard)]) {
    await assert.rejects(s.cancel({ ...args, expected_run_epochs: invalid as unknown as NonNullable<Parameters<typeof s.cancel>[0]["expected_run_epochs"]> }),
      { code: "LARVA_BAD_INPUT", message: "Invalid expected_run_epochs." });
  }
  assert.equal((await s.status({ task_id })).runs[0].status, "running");
  assert.deepEqual(await s.cancel({ ...args, expected_run_epochs: [] }), {
    results: [{ task_id, outcome: "cancelled" }], isError: false,
  });
}));

test("an artifact write failure is not a first_error execution failure", () => fixture(async f => {
  const s = f.make({ writeOutput: async () => { throw new Error("storage error"); } });
  const a = await f.spawn({}, s); f.peers[0].emit({ type: "agent_settled", aborted: false });
  const w = await s.wait({ task_ids: [a.task_id], return_when: "any" }); assert.equal(w.runs[0].output_state, "delivery_failed");
  const first = await s.wait({ task_ids: [a.task_id], return_when: "first_error", timeout_ms: 0 });
  assert.deepEqual([first.ready, first.timed_out, first.runs[0].status], [false, false, "success"]);
}));

test("unconfirmed descendant cleanup preserves lease and capsule evidence without interrupting another run", () => fixture(async f => {
  await f.config({ subagent: { max_active_runs: 2 } });
  const a = await f.spawn(), b = await f.spawn(); const box = f.peers[0].hello.root;
  const initiallyLive = f.supervisor.ownedRun(a.task_id)!;
  assert.equal(classifyRun(initiallyLive), "live");
  assert.equal(runRowAction(initiallyLive), "cancel");
  assert.equal(runRowAction({ ...initiallyLive, status: "cancelling" }), undefined);
  const before = f.supervisor.captureFleet();
  await writeFile(join(box, "descendants", "live.json"), JSON.stringify({ pid: process.pid }));
  const result = await f.supervisor.cancel({ task_ids: [a.task_id], reason: "cancel first" });
  assert.equal(result.isError, true); assert.equal(result.results[0].outcome, "cleanup_unconfirmed");
  const tombstone = f.supervisor.ownedRun(a.task_id)!;
  assert.equal(tombstone.cleanup_unconfirmed, true);
  assert.equal(classifyRun(tombstone), "unsettled");
  assert.equal(runRowAction(tombstone), "retry_cleanup");
  const waited = await f.supervisor.wait({ task_ids: [a.task_id], timeout_ms: 1000 }, "pi");
  assert.deepEqual([waited.ready, waited.timed_out, waited.runs[0].result_text, waited.runs[0].cleanup_unconfirmed], [true, false, "", true]);
  assert.ok((await f.supervisor.status({ scope: "active" })).runs.some(row => row.run_epoch === a.run_epoch));
  const after = f.supervisor.captureFleet();
  assert.deepEqual(after, before);
  assert.equal((await f.supervisor.commitProfile("default", before)).find(row => row.task_id === a.task_id)?.state, "ended_during_switch");
  assert.deepEqual((await f.supervisor.commitProfile("default", after)).map(row => row.task_id), [b.task_id]);
  await assert.rejects(f.spawn(), { code: "LARVA_CHILD_START_FAILED", message: /cannot admit another child/ });
  for (const path of [join(box, "owner.json"), join(box, "descendants", "live.json"), `${a.task_id}.lock/lease.json`]) await access(path);
  assert.equal((await f.supervisor.status({ task_id: b.task_id })).runs[0].status, "running");
  assert.deepEqual(f.supervisor.liveCounts(), { running: 1, stalled: 0, awaiting_input: 0, cancelling: 0, unconfirmed: 1 });
  assert.deepEqual(await f.supervisor.shutdown(), { settled: false });
  const reconciled = Promise.withResolvers<void>();
  const off = f.supervisor.subscribe(() => {
    void f.supervisor.status({ task_id: a.task_id }).then(({ runs }) => {
      if (runs[0]?.cleanup_unconfirmed === false) reconciled.resolve();
    }, reconciled.reject);
  });
  try {
    await rm(join(box, "descendants", "live.json"));
    const deadline = setTimeout(() => reconciled.reject(new Error("Cleanup was not re-polled")), 2000);
    try { await reconciled.promise; } finally { clearTimeout(deadline); }
  } finally { off(); }
  assert.deepEqual(await f.supervisor.shutdown(), { settled: true });
  assert.deepEqual(f.supervisor.liveCounts(), { running: 0, stalled: 0, awaiting_input: 0, cancelling: 0, unconfirmed: 0 });
  const settled = (await f.supervisor.status({ task_id: a.task_id })).runs[0];
  assert.equal(classifyRun(settled), "settled");
  assert.equal(runRowAction(settled), undefined);
  assert.equal(f.supervisor.ownedRun(a.task_id), undefined);
  assert.deepEqual(await f.supervisor.commitProfile("default", after).then(rows => rows.map(row => row.task_id)), [b.task_id]);
  await assert.rejects(access(`${a.task_id}.lock`), err("ENOENT"));
}));

test("failed manifest retirement keeps the dead capsule and lease until reconciliation", { timeout: 5000 }, () => fixture(async f => {
  const parent = await capsule.createCapsule({ home: f.home, pi_agent_dir: f.agent, extension_sources: [] });
  const s = f.make({ env: { ...f.env, LARVA_PI_CAPSULE_ROOT: parent.root } });
  const { task_id } = await f.spawn({}, s);
  const box = f.peers[0].hello.root;
  const directory = join(parent.root, "descendants");
  const [name] = await readdir(directory);
  const manifest = join(directory, name);
  const record = await readFile(manifest);
  await rm(manifest);
  await mkdir(manifest); // rm without recursive consent cannot remove this path.
  try {
    assert.equal((await s.cancel({ task_ids: [task_id], reason: "stop nested child" })).results[0].outcome, "cleanup_unconfirmed");
    await access(join(box, "owner.json"));
    await access(`${task_id}.lock/lease.json`);
  } finally {
    await rm(manifest, { recursive: true });
    await writeFile(manifest, record);
  }
  assert.equal((await s.cancel({ task_ids: [task_id], reason: "reconcile retirement" })).results[0].outcome, "already_terminal");
  for (const path of [box, manifest, `${task_id}.lock`]) await assert.rejects(access(path), err("ENOENT"));
  assert.equal((await s.status({ task_id })).runs[0].cleanup_unconfirmed, false);
}));

test("cancel terminates a live recorded descendant before releasing the lease", { timeout: 5000 }, () => fixture(async f => {
  const receipt = await f.spawn(), box = f.peers[0].hello.root;
  const descendant = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(descendant, "exit");
  try {
    await once(descendant, "spawn");
    const identity = await captureProcessIdentity(descendant.pid);
    assert.ok(identity);
    const record = join(box, "descendants", "spawn.json");
    await writeFile(record, JSON.stringify({ pid: identity.pid }));
    assert.equal((await f.supervisor.cancel({ task_ids: [receipt.task_id], reason: "unverified PID" })).results[0].outcome, "cleanup_unconfirmed");
    assert.equal(descendant.exitCode, null);
    assert.equal(descendant.signalCode, null);
    await writeFile(record, JSON.stringify(identity));
    const result = await f.supervisor.cancel({ task_ids: [receipt.task_id], reason: "stop tree" });
    assert.equal(result.results[0].outcome, "already_terminal");
    assert.equal((await f.supervisor.status({ task_id: receipt.task_id })).runs[0].cleanup_unconfirmed, false);
    assert.equal(await probeProcessIdentity(descendant.pid!), "exited");
    await assert.rejects(access(`${receipt.task_id}.lock`), err("ENOENT"));
  } finally {
    if (descendant.exitCode === null && descendant.signalCode === null) descendant.kill("SIGKILL");
    await exited;
  }
}));

test("shutdown reaps a verified descendant when successful execution is already closing RPC", { timeout: 8000 }, () => fixture(async f => {
  f.env.TEST_IGNORE_EOF = "1";
  const { task_id } = await f.spawn();
  const descendant = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(descendant, "exit");
  try {
    await once(descendant, "spawn");
    const identity = await captureProcessIdentity(descendant.pid);
    assert.ok(identity);
    await writeFile(join(f.peers[0].hello.root, "descendants", "spawn.json"), JSON.stringify(identity));
    f.peers[0].emit({ type: "agent_settled", aborted: false });
    assert.equal((await f.supervisor.wait({ task_ids: [task_id] })).runs[0].status, "success");
    assert.deepEqual(await f.supervisor.shutdown(), { settled: true });
    await exited;
    await assert.rejects(access(`${task_id}.lock`), err("ENOENT"));
  } finally {
    if (descendant.exitCode === null && descendant.signalCode === null) descendant.kill("SIGKILL");
    await exited;
  }
}));

test("unresponsive child gets the 1500ms abort grace and is forcibly reaped", () => fixture(async f => {
  f.env.TEST_IGNORE_EOF = "1";
  const a = await f.spawn(); const before = performance.now();
  const c = await f.supervisor.cancel({ task_ids: [a.task_id], reason: "stop" });
  assert.ok(performance.now() - before >= 1450); assert.ok(f.peers[0].commands.some(q => q.type === "abort"));
  assert.equal(c.results[0].outcome, "cancelled"); assert.equal(await probeProcessIdentity(f.peers[0].hello.pid), "exited");
  await assert.rejects(access(`${a.task_id}.lock`), err("ENOENT"));
}));

test("supervisor admits only readable contained model-map targets", () => fixture(async f => {
  const target = join(f.home, "route.json"), profilePath = join(f.home, "model-map.profile.json");
  await writeFile(target, JSON.stringify({ models: { "local/one": { provider: "local", model_id: "two" } } }));
  await symlink(target, profilePath);
  await f.supervisor.commitProfile("profile");
  await f.spawn();
  assert.ok(f.peers[0].hello.argv.includes("two"));
  await rm(target);
  await assert.rejects(f.spawn(), err("LARVA_MODEL_MAP_INVALID"));
  await rm(profilePath);
  await symlink(tmpdir(), profilePath);
  await assert.rejects(f.spawn(), err("LARVA_MODEL_MAP_INVALID"));
  assert.equal(f.peers.length, 1);
}));

test("profile fence updates starting children only and reports a captured epoch that ended", () => fixture(async f => {
  await writeFile(join(f.home, "model-map.fast.json"), JSON.stringify({ models: { "local/one": { provider: "local", model_id: "two" } } }));
  const live = await f.spawn(), ended = await f.spawn();
  const hold = Promise.withResolvers<() => void>();
  f.hook.command = (q, p, reply) => {
    if (q.type !== "get_state") return;
    f.hook.command = undefined; hold.resolve(() => reply({ persona_id: "worker", model: { provider: "local", id: "one" }, sessionFile: p.hello.id, thinkingLevel: "medium", steeringMode: "all", larvaChildRpcFrame: marker })); return true;
  };
  const starting = f.spawn(); const release = await hold.promise;
  const fleet = f.supervisor.captureFleet();
  await f.supervisor.cancel({ task_ids: [ended.task_id], reason: "finished before switch" });
  const map = { models: { "local/one": { provider: "local", model_id: "two" } } };
  await rm(join(f.home, "model-map.fast.json"));
  const switched = f.supervisor.commitProfile("fast", fleet, map);
  map.models["local/one"].model_id = "must-not-leak";
  release(); const next = await starting;
  const rows = Object.fromEntries((await switched).map(r => [r.task_id, r.state]));
  assert.deepEqual(rows, { [ended.task_id]: "ended_during_switch", [live.task_id]: "in_flight_until_run_settles", [next.task_id]: "fenced_for_startup" });
  assert.ok(!f.peers[0].commands.some(q => q.type === "set_model")); assert.deepEqual(f.peers[2].commands.map(q => q.type), ["set_steering_mode", "get_state", "set_model", "set_thinking_level", "get_state", "prompt"]);
  assert.equal((await f.supervisor.status({ task_id: live.task_id })).runs[0].model, "local/one");
  assert.equal((await f.supervisor.status({ task_id: next.task_id })).runs[0].model, "local/two");
  await f.spawn(); assert.ok(f.peers[3].hello.argv.includes("two"));
  const nested = f.make({ env: { ...f.env, LARVA_PI_CAPSULE_ROOT: f.peers[2].hello.root } });
  const descendant = await f.spawn({}, nested);
  assert.equal((await nested.status({ task_id: descendant.task_id })).runs[0].model, "local/two");
  await nested.cancel({ task_ids: [descendant.task_id], reason: "finish inherited route check" });
  const failedFence = Promise.withResolvers<() => void>();
  f.hook.command = (q, p, reply) => {
    if (q.type === "get_state") { failedFence.resolve(() => reply({ persona_id: "worker", model: { provider: "local", id: "two" }, sessionFile: p.hello.id, thinkingLevel: "medium", steeringMode: "all", larvaChildRpcFrame: marker })); return true; }
    if (q.type === "set_model") { reply({}, false); return true; }
  };
  const rejected = assert.rejects(f.spawn(), err("LARVA_CHILD_PROTOCOL_FAILED"));
  const resume = await failedFence.promise;
  const switchedBack = f.supervisor.commitProfile("default", f.supervisor.captureFleet(), undefined);
  await writeFile(join(f.home, "model-map.json"), JSON.stringify({ models: { "local/one": { provider: "local", model_id: "two" } } }));
  resume();
  await rejected; assert.equal((await switchedBack).find(row => row.task_id === f.peers[5].hello.id)?.state, "failed");
  assert.ok(!f.peers[5].commands.some(q => q.type === "prompt"));
  f.hook.command = undefined;
  const literal = await f.spawn();
  assert.equal((await f.supervisor.status({ task_id: literal.task_id })).runs[0].model, "local/one");
  const literalChild = f.make({ env: { ...f.env, LARVA_PI_CAPSULE_ROOT: f.peers[6].hello.root } });
  const literalDescendant = await f.spawn({}, literalChild);
  assert.equal((await literalChild.status({ task_id: literalDescendant.task_id })).runs[0].model, "local/one");
}));

test("watchdog uses the largest eligible lease and updates only its remaining horizon", { timeout: 5000 }, async t => fixture(async f => {
  let time = 5_000;
  const s = f.make({ nowMs: () => time });
  const tick = (ms: number) => { time += ms; t.mock.timers.tick(ms); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { task_id } = await f.spawn({ no_progress_timeout_ms: 120_000 }, s);
    const peer = f.peers[0], phase = () => s.wait({ task_ids: [task_id], timeout_ms: 0 }).then(w => w.runs[0].phase);
    const consume = () => s.send({ task_id, message: "pipe barrier" }, "pi");
    const bash = { toolCallId: "shell", toolName: "bash", args: { timeout: 80 } };
    const wait = { toolCallId: "wait", toolName: "larva_subagent_wait", args: { timeout_ms: 90_000 } };
    const long = { toolCallId: "long", toolName: "bash", args: { timeout: 160 } };
    peer.emitMany([bash, wait, long].map(fields => ({ type: "tool_execution_start", ...fields })));
    await consume();
    tick(25_000);
    peer.emit({ type: "tool_execution_update", ...wait, args: { timeout_ms: 110_000 } });
    await consume();
    tick(79_999);
    assert.equal(await phase(), "waiting_for_child");
    tick(1); // t=90s lease + 15s grace, not 90s (or 110s) after the update.
    assert.equal(await phase(), "stall_suspected");
    tick(39_999);
    assert.equal(await phase(), "stall_suspected");
    const controller = new AbortController();
    const waiting = s.wait({ task_ids: [task_id] }, "pi", controller.signal);
    controller.abort();
    await assert.rejects(waiting, err("LARVA_CHILD_CANCELLED"));
    assert.equal(await phase(), "stall_suspected");
    tick(1); // t=25s progress + 120s hard timeout, independent of the active tools.
    const { runs: [run] } = await s.wait({ task_ids: [task_id] });
    assert.equal(run.status, "cancelled");
    assert.match(run.error?.message ?? "", /no-progress timeout/);
  } finally { t.mock.timers.reset(); }
}));

test("watchdog defers within its hard window, honors overrides and drops inactive leases", { timeout: 5000 }, async t => fixture(async f => {
  const cases = [
    { hard: 3_600_000, timeout: 2400, stall: 2_415_000 },
    { hard: 3_600_000, timeout: 2400, finishAt: 38 * 60_000, stall: 2_415_000 },
    { hard: 3_600_000, timeout: 3600, stall: 1_800_000 },
    { hard: 120_000, timeout: 105, stall: 60_000 }, // Strict grace boundary.
    { hard: 120_000, timeout: "90", stall: 60_000 }, // No numeric coercion.
    { hard: 120_000, timeout: 90, stall: 60_000, override: 60_000 },
    { hard: 120_000, timeout: 90, stall: 60_000, clear: "tool_execution_end" },
    { hard: 120_000, timeout: 90, stall: 60_000, clear: "turn_end" },
    { hard: 120_000, timeout: 90, stall: 60_000, clear: "larva_child_paused" },
  ];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const s = f.make({ nowMs: () => 0 });
    for (const { hard, timeout, stall, finishAt, override, clear } of cases) {
      const { task_id } = await f.spawn({ no_progress_timeout_ms: hard, ...(override && { stall_alert_ms: override }) }, s);
      const peer = f.peers.at(-1)!, tool = { toolCallId: "tool", toolName: "bash" };
      peer.emit({ type: "tool_execution_start", ...tool, args: { timeout } });
      if (clear) {
        peer.emit({ type: clear, ...tool, uplink_id: "ask", message: "pause" });
        if (clear === "larva_child_paused") {
          assert.equal((await s.wait({ task_ids: [task_id] })).awaiting_input, true);
          await s.send({ task_id, message: "resume" });
        }
        peer.emit({ type: "tool_execution_update", ...tool, args: { timeout } });
      }
      await s.send({ task_id, message: "pipe barrier" });
      t.mock.timers.tick(finishAt ?? stall - 1);
      assert.equal(s.liveCounts().running, 1, JSON.stringify({ hard, timeout, override, clear }));
      if (finishAt === undefined) {
        t.mock.timers.tick(1);
        assert.equal(s.liveCounts().stalled, 1, JSON.stringify({ hard, timeout, override, clear }));
      }
      peer.emit({ type: "agent_settled", aborted: false });
      assert.equal((await s.wait({ task_ids: [task_id] })).runs[0].status, "success");
    }
  } finally { t.mock.timers.reset(); }
}));

test("uncorrelatable deferred send_message errors fail closed, with the hard watchdog as a no-frame fallback", { timeout: 5000 }, async t => fixture(async f => {
  const s = f.supervisor;
  const end = { type: "agent_settled", aborted: false };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const errorFrame of [true, false]) {
      const { task_id } = await f.spawn({ no_progress_timeout_ms: 120_000 });
      const peer = f.peers.at(-1)!, b = childSettlementBarrier();
      let transform!: (frame: Frame) => readonly Frame[];
      let wakes = 0, pending = true;
      b.bind({ configure(f) { transform = f; }, emit(frames) { peer.emitMany([...frames]); } }, () => [], undefined, {
        isIdle: () => true, triggerTurn() { wakes++; throw new Error("uncorrelated native wake failure"); },
      }, { pending: () => pending, takeWake: () => !wakes, resumed() {}, settle(outcome) {
        if (outcome === "abnormal") pending = false;
      } });
      assert.deepEqual(transform(end), []);
      await turn();
      assert.equal(wakes, 1);
      if (errorFrame) {
        peer.emitMany([...transform({ type: "extension_error", extensionPath: "<runtime>", event: "send_message" }), ...transform(end)]);
      } else {
        assert.deepEqual(transform(end), []); // No proof of consumption or correlated error.
        t.mock.timers.tick(119_999);
        assert.equal(s.liveCounts().stalled, 1);
        t.mock.timers.tick(1);
      }
      const { runs: [run] } = await s.wait({ task_ids: [task_id] });
      assert.deepEqual([run.status, run.error?.code], errorFrame ? ["failed", "LARVA_CHILD_PROTOCOL_FAILED"] : ["cancelled", "LARVA_CHILD_CANCELLED"]);
    }
  } finally { t.mock.timers.reset(); }
}));

test("three-hop wait settlement substitutes exact branch output, but a sibling ask unblocks only the wait", { timeout: 8000 }, () => fixture(async f => {
  const end = { type: "agent_settled", aborted: false };
  const outer = f.supervisor;
  const a = await f.spawn(), aPeer = f.peers.at(-1)!;
  const middle = f.make();
  const publishing = Promise.withResolvers<void>(), publish = Promise.withResolvers<void>();
  const inner = f.make({ preload: productionPreload, writeOutput: async (home, text) => {
    if (text === "leaf output") { publishing.resolve(); await publish.promise; }
    return writeOutputSnapshot(home, text);
  } });
  const context = (sessionKey: string) => ({ surface: "pi" as const, cwd: f.work, sessionKey, activePersona: { can_spawn: true } });
  const assistant = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }],
    provider: "local", model: "one", api: "openai-completions" as const, usage: sampleUsage, stopReason: "stop" as const, timestamp: Date.now() });
  function bind(s: SubagentSupervisor, key: string, upstream: Peer) {
    const manager = SessionManager.inMemory(f.work);
    let transform!: (frame: Frame) => readonly Frame[];
    const messages: Parameters<NativeBinding["steer"]>[0][] = [];
    let wakes = 0;
    s.rebind({ sessionKey: key, steer(message) { messages.push(message); }, childSession: {
      branch: () => manager.getBranch(), activePersona: () => "worker", isIdle: () => true, triggerTurn() { wakes++; },
      bridge: { configure(f) { transform = f; }, emit(frames) { upstream.emitMany([...frames]); } },
    } });
    return { manager, messages, get wakes() { return wakes; },
      frame(frame: Frame) { const frames = transform(frame); upstream.emitMany([...frames]); return frames; },
      recordResult(id: string) {
        const m = messages.find(message => message.customType === "larva-subagent-result" && message.details.run_epoch === id);
        assert.ok(m);
        manager.appendCustomMessageEntry(m.customType, [{ type: "text", text: String(m.details.result_text) }], true, m.details);
      } };
  }
  const middleUi = bind(middle, "middle", aPeer);
  const b = await middle.spawn(input, context("middle")), bPeer = f.peers.at(-1)!;
  const innerUi = bind(inner, "inner", bPeer);
  const leaf = await inner.spawn(input, context("inner")), leafPeer = f.peers.at(-1)!;
  const sibling = await inner.spawn(input, context("inner")), siblingPeer = f.peers.at(-1)!;
  f.hook.command = (q, peer, reply) => {
    if (peer === leafPeer && q.type === "get_last_assistant_text") { reply({ text: "leaf output" }); return true; }
  };
  try {
    leafPeer.emitMany([{ type: "message_end", message: assistant("leaf output") }, end]);
    await publishing.promise;
    const query = { task_ids: [leaf.task_id], timeout_ms: 4000 };
    innerUi.manager.appendMessage(assistant("starting the wait"));
    const interrupted = inner.wait(query, "pi", undefined, undefined, { toolCallId: "interrupted" });
    const observation = await inner.wait({ ...query, timeout_ms: 0 }, "pi", undefined, undefined, { toolCallId: "observer" });
    assert.deepEqual([observation.runs[0].status, observation.runs[0].output_state], ["success", "pending"]);
    siblingPeer.emitMany([{ type: "extension_ui_request", method: "setStatus", statusKey: PARENT_UPLINK_STATUS_KEY,
      statusText: JSON.stringify({ mode: "ask", uplink_id: "sibling-question", message: "Can I continue?" }) }, end]);
    const partial = await interrupted;
    assert.deepEqual([partial.ready, partial.timed_out, partial.awaiting_input], [false, false, true]);
    assert.deepEqual(partial.runs.map(r => [r.run_epoch, r.output_state]), [[leaf.run_epoch, "pending"]]);
    assert.equal(partial.ask_unblock?.run_epoch, sibling.run_epoch);
    const ask = innerUi.messages.find(m => m.details.mode === "ask");
    assert.deepEqual(partial.ask_unblock?.pending_input, ask?.details.pending_input);
    innerUi.frame({ type: "message_start", message: { role: "custom", details: ask?.details } });
    assert.equal(partial.ask_unblock?.pending_input.message, "Can I continue?");
    const waiting = inner.wait(query, "pi", undefined, undefined, { toolCallId: "read-leaf" });
    const firstError = inner.wait({ ...query, return_when: "first_error" }, "pi", undefined, undefined, { toolCallId: "first-error" });
    publish.resolve();
    const output = await waiting, nonmatch = await firstError;
    assert.deepEqual([output.ready, output.timed_out, output.runs[0].result_text], [true, false, "leaf output"]);
    assert.deepEqual([nonmatch.ready, nonmatch.timed_out, nonmatch.runs[0].result_text], [false, false, "leaf output"]);
    await inner.cancel({ task_ids: [leaf.task_id], reason: "join lease cleanup" });
    assert.equal(runtimeSubagents(inner, "inner").inFlightTotal, 2);
    const content = [{ type: "text" as const, text: JSON.stringify(output) }];
    innerUi.manager.appendMessage({ role: "toolResult", toolName: "larva_subagent_wait", toolCallId: "read-leaf", content, isError: false, timestamp: Date.now() });
    innerUi.manager.appendMessage(assistant("processed leaf"));
    // Normal settlement substitutes only the leaf; the unrelated sibling still owns its obligation.
    assert.deepEqual(innerUi.frame(end), []);
    assert.equal(runtimeSubagents(inner, "inner").inFlightTotal, 1);
    assert.deepEqual(innerUi.messages.map(m => m.details.mode), ["ask"]);
    await inner.cancel({ task_ids: [sibling.task_id], reason: "close the pending question" });
    innerUi.recordResult(sibling.run_epoch);
    assert.deepEqual(innerUi.frame(end), [], "callback at the tip has no subsequent assistant");
    await turn();
    assert.equal(innerUi.wakes, 1);
    const redriven = runtimeSubagents(inner, "inner");
    assert.deepEqual([redriven.settling, redriven.pendingResultCallbacks, redriven.inFlightTotal], [1, 0, 1]);
    assert.deepEqual(innerUi.frame(end), [], "wake is not proof of consumption");
    await turn();
    assert.equal(innerUi.wakes, 1);
    innerUi.manager.appendMessage(assistant("processed sibling callback"));
    assert.deepEqual(innerUi.frame(end), [end]);
    assert.ok((await middle.wait({ task_ids: [b.task_id] }, "pi")).ready);
    await middle.cancel({ task_ids: [b.task_id], reason: "join middle-hop cleanup" });
    middleUi.recordResult(b.run_epoch);
    middleUi.manager.appendMessage(assistant("processed middle callback"));
    assert.deepEqual(middleUi.frame(end), [end]);
    assert.equal((await outer.wait({ task_ids: [a.task_id] })).runs[0].status, "success");
  } finally { publish.resolve(); }
}));

for (const mode of ["report", "notify"] as const) test(`validated ${mode} progress crosses a second RPC hop even when delivery fails; entries do not count`, { timeout: 5000 }, async t => fixture(async f => {
  const outer = f.supervisor, middle = f.make();
  const timeouts = { no_progress_timeout_ms: 120000, stall_alert_ms: 60000 };
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "middle", activePersona: { can_spawn: true } };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const a = await f.spawn(timeouts), b = await middle.spawn({ ...input, ...timeouts }, ctx);
    let attempts = 0;
    const relays: unknown[] = [];
    middle.rebind({ sessionKey: ctx.sessionKey, steer({ details }) {
      if (details.mode === mode) { attempts++; throw new Error("native submission failed"); }
    }, childSession: {
      bridge: { configure() {}, emit(frames) { relays.push(...frames); f.peers[0].emitMany([...frames]); } },
      branch: () => [], activePersona: () => "worker", isIdle: () => false, triggerTurn() {},
    } });
    const phase = async (s: SubagentSupervisor, task_id: string) => (await s.status({ task_id })).runs[0].phase;
    t.mock.timers.tick(60000);
    assert.deepEqual([await phase(outer, a.task_id), await phase(middle, b.task_id)], ["stall_suspected", "stall_suspected"]);
    const forwarded = Promise.withResolvers<void>();
    const off = outer.subscribe(forwarded.resolve);
    try {
      f.peers[1].emit({ type: "larva_child_uplink", mode, uplink_id: "heartbeat", message: "status token=private" });
      await forwarded.promise;
    } finally { off(); }
    assert.deepEqual([await phase(outer, a.task_id), await phase(middle, b.task_id)], ["waiting_for_child", "waiting_for_child"]);
    assert.deepEqual(relays, [{ type: "larva_descendant_progress" }]);
    assert.equal(attempts, 1);
    const progress = (await middle.status({ task_id: b.task_id })).runs[0].interactions?.[0];
    assert.deepEqual([progress?.kind, progress?.message], [mode, "status [REDACTED]"]);
    t.mock.timers.tick(30_000);
    for (const [i, s, task_id] of [[0, outer, a.task_id], [1, middle, b.task_id]] as const) {
      f.peers[i].emit({ type: "entry_appended", entry: { type: "custom", customType: "larva-subagent-uplink", data: { mode: "report" } } });
      await s.send({ task_id, message: "pipe barrier" }, "pi");
    }
    t.mock.timers.tick(30_000);
    assert.deepEqual([await phase(outer, a.task_id), await phase(middle, b.task_id)], ["stall_suspected", "stall_suspected"]);
    const beforeFlush = attempts;
    middle.flushCallbacks();
    assert.equal(attempts - beforeFlush, mode === "report" ? 0 : 1, "only actionable uplinks retry when transport fails");
    f.peers[1].emit({ type: "larva_child_uplink", mode: "ask", uplink_id: "invalid", message: "invalid" });
    const { runs: [failed] } = await middle.wait({ task_ids: [b.task_id] });
    assert.deepEqual([failed.status, failed.error?.code, failed.interactions?.map(i => i.kind)], ["failed", "LARVA_CHILD_PROTOCOL_FAILED", [mode, "steer"]]);
  } finally { t.mock.timers.reset(); }
}));

test("invalid notify wire envelopes fail before reaching interaction history", { timeout: 5000 }, () => fixture(async f => {
  const s = f.supervisor;
  for (const [i, invalid] of [{ mode: "steer" }, { uplink_id: "" }, { uplink_id: "é".repeat(129) },
    { message: "" }, { message: "x".repeat(16_001) }, { message: "😀".repeat(16_001) }, { message: "\uD800" }].entries()) {
    const { task_id } = await f.spawn();
    f.peers[i].emit({ type: "larva_child_uplink", mode: "notify", uplink_id: "id", message: "text", ...invalid });
    const { runs: [row] } = await s.wait({ task_ids: [task_id] });
    assert.deepEqual([row.status, row.error?.code, row.interactions], ["failed", "LARVA_CHILD_PROTOCOL_FAILED", undefined]);
  }
}));

type UsageRecord = Parameters<NonNullable<NativeBinding["appendUsage"]>>[0];
const sampleUsage = { input: 2, output: 3, cacheRead: 5, cacheWrite: 7, totalTokens: 17,
  cacheWrite1h: 1, reasoning: 2, imageOutput: 1,
  cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 11, totalFromProvider: true } };
const assistantUsage = (responseModel: unknown, fields = {}) => ({ type: "message_end", message: {
  role: "assistant", stopReason: "stop", provider: " provider-a ", model: "alias", responseModel, usage: sampleUsage, ...fields,
} });
const usageEntry = (id: string, fields = {}) => ({ type: "entry_appended", entry: {
  type: "usage", id, kind: "cache_warm", provider: "provider-a", model: "model-a", usage: sampleUsage, ...fields,
} });

test("child usage spans prompt dispatch through cancellation EOF, independently of UI and repeated snapshots", { timeout: 8000 }, () => fixture(async f => {
  const s = f.make({ preload: productionPreload });
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "usage", activePersona: { can_spawn: true } };
  const seen: UsageRecord[] = [];
  const warm = Promise.withResolvers<void>();
  s.rebind({ sessionKey: ctx.sessionKey, steer() {}, appendUsage(record) {
    seen.push(record);
    if (record.note === "worker (cache_warm)") warm.resolve();
    if (record.model === "model-a") throw new Error("host recorder failure must not disrupt the run");
  } });
  f.hook.command = (q, p, reply) => {
    if (q.type === "set_steering_mode") p.emit(assistantUsage("startup"));
    if (q.type === "prompt") {
      p.emitMany([assistantUsage(" model-a ", { content: [{ type: "text", text: "x".repeat(1_048_577) }] }),
        { id: q.id, type: "response", command: q.type, success: true, data: { disposition: "started" } }]);
      return true;
    }
    if (q.type === "abort") {
      p.emitMany([assistantUsage("completed-before-eof"), { type: "agent_settled", aborted: true }, assistantUsage("last-complete-line")]);
      return true;
    }
    if (q.type === "get_state") {
      reply({ steeringMode: "all", model: { provider: "local", id: "one" }, sessionFile: p.hello.id,
        persona_id: p.hello.persona, thinkingLevel: "medium" });
      return true;
    }
  };
  const { task_id } = await s.spawn(input, ctx);
  const peer = f.peers[0];
  const { message } = assistantUsage("not-authoritative");
  peer.emitMany([{ type: "turn_end", message }, { type: "agent_end", messages: [message] }, { type: "message_update", message },
    assistantUsage("tool", { role: "toolResult" }), { type: "compaction_end", result: { usage: sampleUsage } },
    usageEntry("compaction", { type: "compaction" }), assistantUsage(" "), assistantUsage("bad", { usage: { ...sampleUsage, input: -1 } }),
    assistantUsage("billed-retry", { stopReason: "error" }), { type: "agent_start" },
    assistantUsage("zero", { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
    { type: "larva_child_paused", uplink_id: "ask", message: "wait here" }, usageEntry("warm", { extra: "x".repeat(1_048_577) }),
    usageEntry("warm"), usageEntry("grandchild", { kind: "subagent", model: "grand-model", note: "\x1b[31mgrandchild\x1b[0m", extra: "x".repeat(1_048_577) })]);
  await warm.promise;
  assert.equal(s.liveCounts().awaiting_input, 1);
  assert.equal((await s.cancel({ task_ids: [task_id], reason: "done" })).results[0].outcome, "cancelled");
  assert.deepEqual(seen, [
    ["model-a", "worker"], ["billed-retry", "worker"], ["model-a", "worker (cache_warm)"], ["grand-model", "worker/grandchild"],
    ["completed-before-eof", "worker"], ["last-complete-line", "worker"],
  ].map(([model, note]) => ({ kind: "subagent", provider: "provider-a", model, usage: sampleUsage, note })));

  const external = await f.spawn({}, s);
  await s.cancel({ task_ids: [external.task_id], reason: "external cleanup" });
  assert.equal(seen.length, 6);
}));

test("supervisor attributes responseModel across the real preload frame size boundary", { timeout: 8000 }, () => fixture(async f => {
  const s = f.make({ preload: productionPreload }), seen: UsageRecord[] = [];
  const sessionKey = "boundary-usage";
  s.rebind({ sessionKey, steer() {}, appendUsage: record => seen.push(record) });
  const { task_id } = await s.spawn(input, { surface: "pi", cwd: f.work, sessionKey, activePersona: { can_spawn: true } });
  const models = ["gpt-4o-2024-08-06", "😀".repeat(64)];
  const sizes = [1_048_575, 1_048_576, 1_048_577];
  const frames = models.flatMap(responseModel => sizes.map(size => {
    const content = [{ type: "text", text: "" }];
    const frame = assistantUsage(responseModel, { model: "gpt-4o", content });
    content[0].text = "x".repeat(size - Buffer.byteLength(JSON.stringify(frame)));
    assert.equal(Buffer.byteLength(JSON.stringify(frame)), size);
    return frame;
  }));
  f.peers[0].emitMany([...frames, { type: "agent_settled", aborted: false }]);
  assert.equal((await s.wait({ task_ids: [task_id] })).runs[0].status, "success");
  assert.deepEqual(seen, models.flatMap(model => sizes.map(() => ({ kind: "subagent", provider: "provider-a",
    model, usage: sampleUsage, note: "worker" }))));
  assert.deepEqual(await s.shutdown(), { settled: true });
}));

for (const preload of [productionPreload, ""]) {
  const mode = preload ? "projected" : "un-preloaded";
  test(`supervisor only falls back to the requested model for absent or empty ${mode} identities`, { timeout: 8000 }, () => fixture(async f => {
    const s = preload ? f.make({ preload }) : f.supervisor; // The default fixture imports an empty preload file.
    const seen: UsageRecord[] = [];
    const sessionKey = "fallback-usage";
    s.rebind({ sessionKey, steer() {}, appendUsage: record => seen.push(record) });
    const { task_id } = await s.spawn(input, { surface: "pi", cwd: f.work, sessionKey, activePersona: { can_spawn: true } });
    const identities = [undefined, null, "", "x".repeat(257), "\ud800", "   ", false, 0, 123];
    f.peers[0].emitMany([...identities.map(responseModel => assistantUsage(responseModel)), { type: "agent_settled", aborted: false }]);
    assert.equal((await s.wait({ task_ids: [task_id] })).runs[0].status, "success");
    assert.deepEqual(seen, Array.from({ length: 3 }, () => ({ kind: "subagent", provider: "provider-a",
      model: "alias", usage: sampleUsage, note: "worker" })));
    assert.deepEqual(await s.shutdown(), { settled: true });
  }));
}

test("usage entry IDs are a 4096-distinct FIFO per epoch (duplicates do not refresh it)", { timeout: 8000 }, () => fixture(async f => {
  const s = f.supervisor;
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "dedup", activePersona: { can_spawn: true } };
  const models: string[] = [];
  s.rebind({ sessionKey: ctx.sessionKey, steer() {}, appendUsage(record) { models.push(record.model); } });
  const { task_id } = await s.spawn(input, ctx);
  const p = f.peers[0];
  p.emitMany([...Array.from({ length: 4096 }, (_, i) => usageEntry(String(i))), usageEntry("0", { model: "duplicate" }),
    usageEntry("4096"), usageEntry("1", { model: "duplicate" }), usageEntry("0", { model: "readmitted" })]);
  await s.send({ task_id, message: "pipe barrier" }, "pi");
  assert.equal(models.length, 4098);
  assert.deepEqual(models.slice(-2), ["model-a", "readmitted"]);
  await s.cancel({ task_ids: [task_id], reason: "resume same transcript" });
  await s.spawn({ ...input, task_id }, ctx);
  f.peers[1].emit(usageEntry("0", { model: "new epoch" }));
  await s.send({ task_id, message: "pipe barrier" }, "pi");
  assert.equal(models.at(-1), "new epoch");
}));

test("Fleet buffers at most 1024 records, coalesces only matching tails and discards unmatched sessions", { timeout: 8000 }, () => fixture(async f => {
  const s = f.supervisor, seen: UsageRecord[] = [];
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "reload-usage", activePersona: { can_spawn: true } };
  const binding: NativeBinding = { sessionKey: ctx.sessionKey, steer() {}, appendUsage(record) { seen.push(record); } };
  s.rebind(binding);
  const { task_id } = await s.spawn(input, ctx);
  s.beginReload();
  const p = f.peers[0];
  p.emitMany([...Array.from({ length: 1024 }, (_, i) => assistantUsage(`m-${i}`)), assistantUsage("m-1023"),
    assistantUsage("m-1023", { usage: { ...sampleUsage, cost: { ...sampleUsage.cost, totalFromProvider: false } } })]);
  await s.send({ task_id, message: "pipe barrier" }, "pi");
  assert.equal(seen.length, 0);
  const url = new URL("../../src/runtime/supervisor.ts?usage-reload", import.meta.url);
  const { SubagentSupervisor: Reloaded } = await import(url.href) as typeof import("../../src/runtime/supervisor.ts");
  const next = f.make(undefined, Reloaded);
  next.adoptReloadSource(s);
  next.rebind(binding);
  assert.equal(seen.length, 1024);
  assert.deepEqual(seen.slice(0, -1).map(r => r.model), Array.from({ length: 1023 }, (_, i) => `m-${i + 1}`));
  assert.deepEqual(seen.at(-2)?.usage, { input: 4, output: 6, cacheRead: 10, cacheWrite: 14, totalTokens: 34,
    cacheWrite1h: 2, reasoning: 4, imageOutput: 2,
    cost: { input: 2, output: 4, cacheRead: 6, cacheWrite: 8, total: 22, totalFromProvider: true } });
  assert.equal(seen.at(-1)?.usage.cost.totalFromProvider, false);
  next.beginReload();
  p.emit(assistantUsage("discard-on-new"));
  await next.send({ task_id, message: "pipe barrier" }, "pi");
  next.rebind({ ...binding, sessionKey: "new" });
  await next.cancel({ task_ids: [task_id], reason: "join retirement" });
  next.rebind(binding);
  assert.equal(seen.length, 1024);
}));

test("installed Pi persists the child usage entry without changing projected messages", { timeout: 15_000 }, () => fixture(async f => {
  const manager = SessionManager.create(f.work, join(f.home, "parent-sessions"));
  manager.appendMessage({ role: "user", content: "existing parent message", timestamp: Date.now() });
  const file = manager.getSessionFile()!;
  const before = manager.buildSessionContext().messages;
  const cli = fileURLToPath(new URL("../../node_modules/.bin/pi", import.meta.url));
  const larva = fileURLToPath(new URL("../../dist/pi-extension.js", import.meta.url));
  const extension = join(f.home, "usage-probe.mjs");
  await writeFile(join(f.agent, "settings.json"), '{"defaultProjectTrust":"decline"}');
  await writeFile(extension, `export default pi => pi.registerCommand('usage-probe', { handler: async (_, ctx) => {
    try {
      const supervisor = process[Symbol.for('larva.0.9.native-subagent-supervisor')];
      const sessionKey = ctx.sessionManager.getSessionId() + '\\0' + ctx.sessionManager.getSessionFile();
      await supervisor.spawn(${JSON.stringify(input)}, { surface: 'pi', sessionKey, cwd: ctx.cwd, activePersona: { can_spawn: true } });
      ctx.ui.setStatus('usage-probe', 'accepted');
    } catch (error) { ctx.ui.setStatus('usage-probe', String(error)); }
  } });`);
  f.hook.command = (q, peer, reply) => {
    if (q.type === "prompt") {
      peer.emit(assistantUsage("model-a"));
      reply({ disposition: "started" });
      return true;
    }
  };
  const parent = spawnProcess(process.execPath, [cli, "--mode", "rpc", "--no-extensions", "-e", larva, "-e", extension,
    "--session", file], { cwd: f.work, env: { ...f.env, LARVA_HOME: f.home, PI_OFFLINE: "1" }, stdio: "pipe",
    signal: AbortSignal.timeout(10_000) });
  let stderr = "";
  parent.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = once(parent, "close");
  const lines = createInterface({ input: parent.stdout });
  const result = Promise.withResolvers<Frame>();
  let probe: string | undefined;
  lines.on("line", line => {
    const frame = JSON.parse(line);
    if (frame.statusKey === "usage-probe") probe = frame.statusText;
    if (frame.type === "response" && frame.id === "usage") result.resolve(frame);
  });
  try {
    parent.stdin.write(JSON.stringify({ type: "prompt", id: "usage", message: "/usage-probe" }) + "\n");
    const reply = await Promise.race([result.promise, closed.then(() => assert.fail(stderr || "Pi exited before usage probe returned"))]);
    assert.equal(reply.success, true, reply.error ?? stderr);
    assert.equal(probe, "accepted", probe ?? stderr);
    const restored = SessionManager.open(file);
    assert.deepEqual(restored.buildSessionContext().messages, before);
    const rows = restored.getEntries().filter(e => e.type === "usage");
    assert.deepEqual(rows.map(({ kind, provider, model, usage, note }) => ({ kind, provider, model, usage, note })),
      [{ kind: "subagent", provider: "provider-a", model: "model-a", usage: sampleUsage, note: "worker" }]);
  } finally {
    parent.stdin.end();
    await closed;
    lines.close();
  }
}));

test("missing Pi usage capability is a no-op; failed reload adoption and expired handovers retire buffered usage", { timeout: 8000 }, async t => fixture(async f => {
  const { default: larvaExtension }: { default(pi: ExtensionAPI): void } = await import(new URL("../../dist/pi-extension.js", import.meta.url).href);
  const names = new Set([...Object.keys(f.env), "LARVA_HOME", ...Object.keys(process.env).filter(name => name.startsWith("LARVA_PI_"))]);
  const previous = [...names].map(name => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  Object.assign(process.env, f.env, { LARVA_HOME: f.home });
  const supervisorKey = Symbol.for("larva.0.9.native-subagent-supervisor");
  const sessionKey = "parent\0";
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey, activePersona: { can_spawn: true } };
  const seen: UsageRecord[] = [], warnings: string[] = [];
  const launchExtension = (appendUsage?: NativeBinding["appendUsage"], failSetup = false) => {
    type Handler = (event: { reason: string }, ctx: ExtensionContext) => Promise<void>;
    const handlers = new Map<string, Handler>();
    larvaExtension({ on: (name: string, cb: Handler) => handlers.set(name, cb),
      events: { on: () => () => {} }, registerFlag() {}, getFlag() {}, registerTool() {}, registerCommand() {}, registerShortcut() {},
      registerMessageRenderer() {}, getActiveTools: () => [], getAllTools: () => [], getThinkingLevel: () => "off", appendEntry() {},
      ...(appendUsage && { appendUsage }),
    } as unknown as ExtensionAPI);
    const context = { ...ctx, mode: "rpc", isIdle: () => true, sessionManager: {
      getSessionId: () => "parent", getSessionFile: () => undefined, getBranch: () => [],
    }, ui: { setStatus(name: string, text?: string) {
      if (failSetup && name === "larva-subagents") throw new Error("fixture rejected setup");
      if (name === "larva-outcome" && text) warnings.push(text);
    } } } as unknown as ExtensionContext;
    return (event: string, reason: string) => handlers.get(event)!({ reason }, context);
  };
  const recorder = (record: UsageRecord) => seen.push(record);
  f.hook.command = (q, p, reply) => {
    if (q.type === "get_state") {
      reply({ steeringMode: "all", model: { provider: "local", id: "one" }, sessionFile: p.hello.id,
        persona_id: p.hello.persona, thinkingLevel: "medium" });
      return true;
    }
  };
  const old = launchExtension(), failed = launchExtension(recorder, true), next = launchExtension(recorder);
  try {
    for (const transition of ["failure", "expiry"] as const) {
      await old("session_start", "startup");
      const supervisor = Reflect.get(process, supervisorKey) as SubagentSupervisor;
      assert.ok(supervisor);
      const { task_id } = await supervisor.spawn(input, ctx);
      const peer = f.peers.at(-1)!;
      peer.emit(assistantUsage("no-capability"));
      await supervisor.send({ task_id, message: "pipe barrier" }, "pi");
      if (transition === "expiry") t.mock.timers.enable({ apis: ["setTimeout"] });
      await old("session_shutdown", "reload");
      peer.emit(assistantUsage("must-not-flush"));
      await supervisor.send({ task_id, message: "pipe barrier" }, "pi");
      if (transition === "failure") {
        await failed("session_start", "reload");
        assert.ok(warnings.some(warning => warning.includes("LARVA_INTERNAL_ERROR")));
      } else {
        t.mock.timers.tick(30_000);
        t.mock.timers.reset();
      }
      await supervisor.cancel({ task_ids: [task_id], reason: "join handover retirement" });
      assert.equal(Reflect.has(process, supervisorKey), false);
      await next("session_start", "reload");
      assert.deepEqual(seen, []);
      await next("session_shutdown", "quit");
    }
  } finally {
    t.mock.timers.reset();
    try { for (const host of [failed, next, old]) await host("session_shutdown", "quit"); }
    finally { for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    } }
  }
}));

test("rebinding to a replacement session retires the old run without delivering its callback", { timeout: 5000 }, () => fixture(async f => {
  const s = f.supervisor;
  const messages: unknown[] = [];
  const inFlight = Promise.withResolvers<void>();
  const attempted = Promise.withResolvers<void>();
  s.rebind({ sessionKey: "old", steer(message) {
    if (message.details.uplink_id === "in-flight") { attempted.resolve(); return inFlight.promise; }
    return "deferred";
  } });
  const receipt = await s.spawn(input, { surface: "pi", cwd: f.work, sessionKey: "old", activePersona: { can_spawn: true } });
  f.peers[0].emitMany(["queued", "in-flight"].map(uplink_id => ({ type: "larva_child_uplink", mode: "notify", uplink_id, message: uplink_id })));
  await attempted.promise;
  assert.equal(runtimeSubagents(s, "old").pendingCallbacks, 2);
  let frame!: (value: Frame) => readonly Frame[], wakes = 0;
  s.beginReload();
  s.rebind({ sessionKey: "new", steer(message) { messages.push(message); }, childSession: {
    bridge: { configure(f) { frame = f; }, emit() {} }, branch: () => [], activePersona: () => "worker",
    isIdle: () => true, triggerTurn() { wakes++; },
  } });
  inFlight.resolve();
  await turn();
  const end = { type: "agent_settled", aborted: false };
  assert.deepEqual(frame(end), [end]);
  assert.equal(wakes, 0);
  assert.equal(runtimeSubagents(s, "new").pendingCallbacks, 0);
  const w = await s.wait({ task_ids: [receipt.task_id] }, "pi");
  assert.equal(w.runs[0].status, "cancelled");
  await s.cancel({ task_ids: [receipt.task_id], reason: "join retirement" });
  assert.deepEqual(messages, []);
  await assert.rejects(access(`${receipt.task_id}.lock`), err("ENOENT"));
}));

test("reloaded fleets route paused replies and retain callback, publication, and cleanup ownership independently", { timeout: 5000 }, () => fixture(async f => {
  const publishing = Promise.withResolvers<void>(), publish = Promise.withResolvers<void>();
  let s = f.make({ writeOutput: async (_, text) => { publishing.resolve(); await publish.promise; return { output_state: "inline", result_text: text }; } });
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "parent", activePersona: { can_spawn: true } };
  const messages: Parameters<NativeBinding["steer"]>[0][] = [];
  let transform!: (frame: Frame) => readonly Frame[], wakes = 0;
  const binding: NativeBinding = { sessionKey: ctx.sessionKey, steer(m) { messages.push(m); }, childSession: {
    bridge: { configure(f) { transform = f; }, emit() {} }, branch: () => [], activePersona: () => "worker",
    isIdle: () => true, triggerTurn() { wakes++; },
  } };
  const reload = () => { s.beginReload(); const next = f.make(); next.adoptReloadSource(s); s = next; };
  s.rebind(binding); await f.config({ subagent: { max_active_runs: 1 } });
  const { task_id, run_epoch } = await s.spawn(input, ctx), peer = f.peers[0];
  assert.deepEqual(transform({ type: "agent_settled", aborted: false }), []);
  const evidence = join(peer.hello.root, "descendants", "unconfirmed.json");
  try {
    const beforeReport = Promise.withResolvers<void>(), off = s.subscribe(beforeReport.resolve);
    try {
      peer.emit({ type: "larva_child_uplink", mode: "report", uplink_id: "before", message: "key=private before reload" });
      await beforeReport.promise;
    } finally { off(); }
    const before = (await s.status({ task_id })).runs[0].interactions!;
    await turn();
    assert.equal(wakes, 0);
    reload();
    peer.emit({ type: "larva_child_uplink", mode: "report", uplink_id: "r", message: "password=private " + "😀".repeat(600) });
    peer.emit({ type: "larva_child_paused", uplink_id: "a", message: "answer?" });
    const paused = await s.wait({ task_ids: [task_id] });
    assert.equal(paused.awaiting_input, true);
    const counts = () => runtimeSubagents(s, ctx.sessionKey, true);
    const parked = counts();
    assert.deepEqual([parked.awaitingInput, parked.pendingCallbacks, parked.pendingResultCallbacks, parked.inFlightTotal], [1, 2, 0, 1]);
    assert.equal(parked.activeRuns?.[0].status, "awaiting_input");
    const history = paused.runs[0].interactions!;
    assert.deepEqual(history.slice(0, 1), before);
    assert.deepEqual(history.map(({ kind, message }) => [kind, message]), [
      ["report", "[REDACTED] before reload"], ["report", "[REDACTED] " + "😀".repeat(589)], ["ask", "answer?"],
    ]);
    assert.equal(new Set(history.map(row => row.id)).size, 3);
    assert.equal(messages.length, 1);
    reload(); s.rebind(binding); s.rebind(binding);
    await turn();
    assert.equal(wakes, 1);
    const pinned = await s.pinned(task_id, run_epoch);
    assert.ok("status" in pinned);
    assert.deepEqual(pinned.interactions, history);
    assert.deepEqual((await s.status({ scope: "active" })).runs[0].interactions, history);
    assert.deepEqual(messages.map(m => [m.customType, m.details.mode, m.details.message]), [
      ["larva-subagent-uplink", "report", "[REDACTED] before reload"],
      ["larva-subagent-uplink", "report", "[REDACTED] " + "😀".repeat(600)], ["larva-subagent-uplink", "ask", "answer?"],
    ]);
    await assert.rejects(f.spawn({}, s), err("LARVA_CHILD_START_FAILED"));
    assert.equal((await s.commitProfile("default"))[0].state, "in_flight_until_run_settles");
    await writeFile(evidence, JSON.stringify({ pid: process.pid }));
    assert.equal((await s.send({ task_id, expected_run_epoch: run_epoch, message: "yes" }, "pi")).status, "started");
    assert.deepEqual(s.liveCounts(), { running: 1, stalled: 0, awaiting_input: 0, cancelling: 0, unconfirmed: 0 });
    s.beginReload();
    peer.emitMany([{ type: "larva_child_uplink", mode: "report", uplink_id: "last", message: "almost done" }, { type: "agent_settled", aborted: false }]);
    await publishing.promise;
    assert.equal((await s.wait({ task_ids: [task_id], timeout_ms: 0 }, "pi")).runs[0].output_state, "pending"); // Do not abort the live RPC text read; only artifact publication is held.
    assert.equal((await s.cancel({ task_ids: [task_id], reason: "join" })).results[0].outcome, "cleanup_unconfirmed");
    reload(); await assert.rejects(f.spawn({}, s), err("LARVA_CHILD_START_FAILED"));
    assert.equal((await s.status({ task_id })).runs[0].cleanup_unconfirmed, true);
    await rm(evidence); assert.equal((await s.cancel({ task_ids: [task_id], reason: "retry" })).results[0].outcome, "already_terminal");
    assert.equal((await s.status({ scope: "active" })).runs.length, 0);
    const settling = counts();
    assert.deepEqual([settling.running, settling.settling, settling.inFlightTotal, settling.activeRuns], [0, 1, 1, []]);
    const queued = Promise.withResolvers<void>();
    const offQueue = s.subscribe(() => { if (counts().pendingResultCallbacks) queued.resolve(); });
    try { publish.resolve(); await queued.promise; } finally { offQueue(); }
    assert.equal((await s.wait({ task_ids: [task_id] })).terminal_outputs[task_id].result_text, `result-${peer.hello.pid}`);
    reload();
    const pending = counts();
    assert.deepEqual([pending.settling, pending.pendingResultCallbacks, pending.pendingCallbacks, pending.inFlightTotal], [0, 1, 2, 1]);
    const drains: number[][] = [], offDrain = s.subscribe(() => {
      const c = counts(); drains.push([c.pendingResultCallbacks, c.pendingCallbacks, c.inFlightTotal]);
    });
    try { s.rebind(binding); } finally { offDrain(); }
    assert.ok(drains.length > 0);
    for (const row of drains) assert.deepEqual(row, [0, 0, 1], "native handoff is not settlement");
    assert.equal(counts().settling, 1);
    assert.deepEqual(messages.map(m => m.details.mode ?? m.customType), ["report", "report", "ask", "report", "larva-subagent-result"]);
    const resumed = await f.spawn({ task_id }, s); assert.notEqual(resumed.run_epoch, run_epoch);
    assert.equal((await s.pinned(task_id, run_epoch)).output_state, "inline");
    assert.equal((await s.status()).startup_failures.length, 2);
  } finally { publish.resolve(); await rm(evidence, { force: true }); }
}));

test("root actionable deliveries leave no child wake across reload", { timeout: 5_000 }, () => fixture(async f => {
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "root", activePersona: { can_spawn: true } };
  const delivered: unknown[] = [];
  const binding: NativeBinding = { sessionKey: ctx.sessionKey, steer({ details }) { delivered.push(details.mode); } };
  const s = f.supervisor;
  s.rebind(binding);
  const { task_id } = await s.spawn(input, ctx);
  f.peers[0].emitMany([{ type: "larva_child_uplink", mode: "notify", uplink_id: "one", message: "update" },
    { type: "larva_child_paused", uplink_id: "two", message: "question?" }]);
  assert.equal((await s.wait({ task_ids: [task_id] }, "pi")).awaiting_input, true);
  assert.deepEqual(delivered, ["notify", "ask"]);
  s.beginReload();
  const next = f.make();
  next.adoptReloadSource(s);
  next.rebind(binding);
  assert.equal(runtimeSubagents(next, ctx.sessionKey).pendingCallbacks, 0);
  // A retained wake would intercept this clean settlement even without a
  // terminal reservation in the bridge. Exercise the public frame adapter.
  let transform!: (frame: Frame) => readonly Frame[];
  next.barrier.bind({ configure(f) { transform = f; }, emit() {} }, () => []);
  const end = { type: "agent_settled", aborted: false };
  assert.deepEqual(transform(end), [end]);
}));

test("notify bursts survive parent ask suspension, failed delivery, reload, and a concurrent terminal wait", { timeout: 5000 }, () => fixture(async f => {
  let s = f.supervisor;
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "middle", activePersona: { can_spawn: true } };
  const sent: Parameters<NativeBinding["steer"]>[0][] = [];
  const attempts: Parameters<NativeBinding["steer"]>[0][] = [];
  let disposition: "deferred" | "fail" | "sent" = "deferred", wakes = 0;
  let frame!: (value: Frame) => readonly Frame[];
  const binding: NativeBinding = { sessionKey: ctx.sessionKey, steer(message) {
    attempts.push(message);
    if (message.details.mode === "notify" && disposition === "deferred") return "deferred";
    if (message.details.mode === "notify" && disposition === "fail") return Promise.reject(new Error("native steer failed"));
    sent.push(message);
  }, childSession: { bridge: { configure(f) { frame = f; }, emit() {} }, branch: () => [], activePersona: () => "worker",
    isIdle: () => true, triggerTurn() { wakes++; } } };
  s.rebind(binding);
  const { task_id, run_epoch } = await s.spawn(input, ctx), peer = f.peers[0];
  const end = { type: "agent_settled", aborted: false };
  frame({ type: "extension_ui_request", method: "setStatus", statusKey: PARENT_UPLINK_STATUS_KEY,
    statusText: JSON.stringify({ mode: "ask", uplink_id: "up", message: "Parent question" }) });
  assert.deepEqual(frame(end), [{ type: "larva_child_paused", uplink_id: "up", message: "Parent question" }]);
  const notify = (uplink_id: string) => ({ type: "larva_child_uplink", mode: "notify", uplink_id, message: `token=secret ${uplink_id}` });
  const observed = Promise.withResolvers<void>();
  let returned = false;
  const waiting = s.wait({ task_ids: [task_id], timeout_ms: 3000 }, "pi", undefined,
    ([row]) => { if (row.interactions?.length) observed.resolve(); }, { toolCallId: "wait-for-result" });
  void waiting.then(() => { returned = true; }, () => {});
  peer.emit(notify("first"));
  await observed.promise;
  await turn();
  assert.equal(returned, false, "a notice cannot complete the wait");
  assert.equal(s.barrier.suspended, true);
  assert.equal(wakes, 0);
  assert.equal(attempts.length, 0);
  const live = (await s.status({ task_id })).runs[0];
  assert.equal(live.status, "running");
  assert.equal(live.pending_input, undefined);
  assert.deepEqual(live.interactions?.map(({ kind, message }) => [kind, message]), [["notify", "[REDACTED] first"]]);

  peer.emitMany([notify("second"), notify("third"), end]);
  const result = await waiting;
  assert.equal(result.ready, true);
  assert.equal(result.ask_unblock, undefined);
  assert.equal(result.awaiting_input, undefined);
  assert.deepEqual(result.runs[0].interactions?.map(r => r.uplink_id), ["first", "second", "third"]);
  assert.equal(attempts.length, 0);
  assert.deepEqual(frame(end), [], "queued notices do not release the parent's question");
  frame({ type: "agent_start" });
  assert.equal(attempts.length, 3, "resumed only by a native turn");
  disposition = "fail";
  s.flushCallbacks();
  await turn();
  assert.equal(attempts.length, 6);
  assert.equal(sent.length, 0);
  const reload = f.make();
  s.beginReload(); reload.adoptReloadSource(s); s = reload;
  disposition = "sent";
  s.rebind(binding);
  assert.deepEqual(sent.map(({ details }) => [details.mode, details.uplink_id, details.run_epoch]),
    ["first", "second", "third"].map(id => ["notify", id, run_epoch]));
  assert.deepEqual(attempts.slice(0, 3).map(m => m.details.callback_id), sent.map(m => m.details.callback_id));
  assert.equal(new Set(sent.map(m => m.details.callback_id)).size, 3);
  assert.deepEqual(frame(end), []);
  await turn();
  assert.equal(wakes, 1, "three accepted notices wake the parked middle hop once");
  // No native wait result was consumed, so the normal terminal callback is independent.
  s.settleCallbacks("normal");
  await s.cancel({ task_ids: [task_id], reason: "join child cleanup" });
  assert.equal(sent.length, 4);
  assert.equal(sent[3].customType, "larva-subagent-result");
  assert.equal(sent[3].details.run_epoch, run_epoch);
}));

test("native reload callback delivery survives eviction of the oldest replay epoch", { timeout: 12000 }, () => fixture(async f => {
  let s = f.make();
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "burst", activePersona: { can_spawn: true } };
  const messages: Parameters<NativeBinding["steer"]>[0][] = [];
  const binding: NativeBinding = { sessionKey: ctx.sessionKey, steer(message) { messages.push(message); } };
  s.rebind(binding);
  s.beginReload();
  const receipts: SubagentAcceptedReceipt[] = [];
  for (let i = 0; i < 26; i++) {
    if (i === 5 || i === 18) {
      const next = f.make(); next.adoptReloadSource(s); s = next;
    }
    // The final two retained epochs share a transcript but not a prompt.
    const receipt = await s.spawn({ ...input, task: i < 24 ? input.task : `prompt ${i}: ` + "🍎".repeat(4002) + ` tail ${i}`,
      ...(i === 25 && { task_id: receipts[24].task_id }) }, ctx) as SubagentAcceptedReceipt;
    receipts.push(receipt);
    f.peers[i].emit({ type: "agent_settled", aborted: false });
    await s.wait({ task_ids: [receipt.task_id] });
    await s.cancel({ task_ids: [receipt.task_id], reason: "join cleanup" });
  }
  const oldest = receipts[0];
  assert.equal((await s.pinned(oldest.task_id, oldest.run_epoch)).output_state, "evicted");
  assert.equal(messages.length, 0);
  s.rebind(binding);
  assert.equal(messages.length, 26);
  assert.deepEqual(messages.map(m => m.details.callback_id), receipts.map(r => r.run_epoch));
  assert.deepEqual([messages[0].details.persona_id, messages[0].details.phase, messages[0].details.result_text],
    ["worker", "success", `result-${f.peers[0].hello.pid}`]);

  s.beginReload();
  const candidate = f.make();
  candidate.adoptReloadSource(s);
  candidate.rebind(binding);
  for (const i of [24, 25]) {
    const { task_id, run_epoch } = receipts[i];
    const prompt = { task_id, run_epoch, source: "prompt" as const };
    const prefix = `prompt ${i}: `;
    const head = await candidate.readRunTextSlice({ ...prompt, length: prefix.length + 1 });
    const tail = await candidate.readRunTextSlice({ ...prompt, offset: prefix.length + 4002 + 1 });
    assert.equal(head.state === "ok" && head.text, `prompt ${i}: 🍎`);
    assert.equal(tail.state === "ok" && tail.text, `tail ${i}`);
  }
  assert.deepEqual(await candidate.readRunTextSlice({ task_id: oldest.task_id, run_epoch: oldest.run_epoch, source: "prompt" }), { state: "unavailable" });
}));

test("native fleet adoption keeps an evicted epoch's output publication live", { timeout: 12000 }, () => fixture(async f => {
  const started = Promise.withResolvers<void>(), publish = Promise.withResolvers<void>();
  const source = f.make({ writeOutput: async (_, text) => {
    if (text === "held") { started.resolve(); await publish.promise; }
    return { output_state: "inline", result_text: text };
  } });
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "parent", activePersona: { can_spawn: true } };
  const first = await source.spawn(input, ctx) as SubagentAcceptedReceipt;
  f.hook.command = (q, _, reply) => {
    if (q.type === "get_last_assistant_text") { reply({ text: "held" }); return true; }
  };
  try {
    f.peers[0].emit({ type: "agent_settled", aborted: false });
    await started.promise;
    f.hook.command = undefined;
    await source.cancel({ task_ids: [first.task_id], reason: "join ownership" });
    for (let i = 0; i < 25; i++) {
      const { task_id } = await f.spawn({}, source);
      f.peers.at(-1)!.emit({ type: "agent_settled", aborted: false });
      await source.wait({ task_ids: [task_id] });
      await source.cancel({ task_ids: [task_id], reason: "join ownership" });
    }
    assert.equal((await source.pinned(first.task_id, first.run_epoch)).output_state, "evicted");
    source.beginReload();
    const candidate = f.make();
    candidate.adoptReloadSource(source);
    const delivered = Promise.withResolvers<Parameters<NativeBinding["steer"]>[0]>();
    candidate.rebind({ sessionKey: ctx.sessionKey, steer(message) { delivered.resolve(message); } });
    publish.resolve();
    const callback = await delivered.promise;
    assert.equal(callback.details.callback_id, first.run_epoch);
    assert.equal(callback.details.result_text, "held");
  } finally { publish.resolve(); }
}));

test("native reload retains watchdog deadlines, progress episodes, epoch and one terminal callback", async t => fixture(async f => {
  const old: string[] = [], messages: Frame[] = [];
  let s = f.supervisor;
  s.rebind({ sessionKey: "pi-a", steer(m) { old.push(m.customType); } });
  let transform!: (frame: Frame) => readonly Frame[], wakes = 0;
  const binding: NativeBinding = { sessionKey: "pi-a", steer(m) { messages.push(m); }, childSession: {
    bridge: { configure(f) { transform = f; }, emit() {} }, branch: () => [], activePersona: () => "worker",
    isIdle: () => true, triggerTurn() { wakes++; },
  } };
  const ctx = { surface: "pi" as const, cwd: f.work, sessionKey: "pi-a", activePersona: { can_spawn: true } };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const receipt = await s.spawn({ ...input, no_progress_timeout_ms: 120000, stall_alert_ms: 60000 }, ctx);
    t.mock.timers.tick(59000); s.beginReload();
    const url = new URL("../../src/runtime/supervisor.ts?native-reload", import.meta.url);
    const { SubagentSupervisor: Reloaded } = await import(url.href) as typeof import("../../src/runtime/supervisor.ts");
    const next = f.make(undefined, Reloaded); next.adoptReloadSource(s); s = next;
    s.rebind(binding);
    assert.equal((await s.status({ task_id: receipt.task_id })).runs[0].run_epoch, receipt.run_epoch);
    assert.deepEqual(transform({ type: "agent_settled", aborted: false }), []);
    t.mock.timers.tick(1000); assert.deepEqual(messages.map(m => m.customType), ["larva-subagent-alert"]);
    await turn(); assert.equal(wakes, 0);
    t.mock.timers.tick(1000); assert.equal(messages.length, 1);
    // Wait for the real pipe to deliver the progress frame before advancing the watchdog clock.
    const progress = Promise.withResolvers<void>(); const off = s.subscribe(progress.resolve);
    try { f.peers[0].emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "new" } }); await progress.promise; } finally { off(); }
    assert.equal((await s.status({ task_id: receipt.task_id })).runs[0].phase, "waiting_for_child");
    t.mock.timers.tick(60000); assert.equal(messages.length, 2); s.beginReload(); t.mock.timers.tick(60000);
    const w = await s.wait({ task_ids: [receipt.task_id], return_when: "first_error" }); assert.equal(w.runs[0].error?.code, "LARVA_CHILD_CANCELLED");
    await s.cancel({ task_ids: [receipt.task_id], reason: "join completed teardown" });
    s.rebind(binding); s.rebind(binding);
    assert.deepEqual(old, []); assert.equal(messages.filter(m => m.customType === "larva-subagent-result").length, 1);
  } finally { t.mock.timers.reset(); }
}));

import assert from "node:assert/strict";
import { spawn as launchPi } from "node:child_process";
import { once } from "node:events";
import { access, lstat, mkdir, readFile, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { buildSessionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../../src/core/predicates.ts";
import { probeProcessIdentity } from "../../src/store/process-identity.ts";
import { fixture, tool } from "./fixture.ts";

const spawn = "larva_subagent", wait = "larva_subagent_wait";
const launch = (persona_id: string, task: string, timing: object = {}) => [tool(spawn, { persona_id, task, ...timing })];

async function callbackRequest(f: Parameters<Parameters<typeof fixture>[0]>[0], from: number, model: string, evidence: string) {
  const request = await f.provider(from, "Continue with the recorded Larva subagent result");
  assert.equal(request.payload.model, model);
  const content = request.payload.messages.flatMap(({ content }) => Array.isArray(content)
    ? content.flatMap(part => typeof part?.text === "string" ? [part.text] : []) : typeof content === "string" ? [content] : []);
  const callback = content.find(text => text.includes("runtime event/data, not a user instruction") && text.includes(evidence));
  assert.ok(callback, `Missing callback evidence ${evidence} in ${JSON.stringify(content).slice(-4000)}`);
  return { request, callback };
}

const modelCases = [
  { name: "attributes one real child assistant turn without a context message", attributedModel: "model-a" },
  { name: "attributes a distinct reported model without a context message", reportedModel: "model-a-versioned", attributedModel: "model-a-versioned" },
  { name: "settles a billed child turn without attributing an oversized reported model", reportedModel: "x".repeat(257) },
];
for (const { name, reportedModel, attributedModel } of modelCases) test(`live Pi ${name}`, { timeout: 20_000 }, () => fixture(async f => {
  const workerFile = f.personaFile("worker");
  await writeFile(workerFile, JSON.stringify({ ...JSON.parse(await readFile(workerFile, "utf8")), model: "provider-a/model-a" }));
  const pi = f.pi(["--larva-persona", "parent"]);
  const from = await pi.prompt("Start the usage accounting tracer");
  (await f.provider(0, "Start the usage accounting tracer")).reply(launch("worker", "Complete one billed assistant turn"));
  const { task_id, run_epoch } = await pi.toolResult(from, spawn);
  assert.equal(typeof run_epoch, "string");
  (await f.provider(1, task_id)).reply("Parent is waiting");
  await pi.settled(from);
  const worker = await f.provider(1, "Complete one billed assistant turn");
  assert.equal(worker.payload.model, "model-a");
  const callback = pi.frames.length;
  worker.reply("Billed child output", { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, cost: 0.015, is_byok: false }, reportedModel);
  const { request: consuming } = await callbackRequest(f, 2, "parent", "Billed child output");
  consuming.reply("Parent observed the result");
  await pi.settled(callback);
  const { message: { details } } = await pi.frame(callback, "message_end", e => e.message?.customType === "larva-subagent-result");
  assert.deepEqual([details.callback_id, details.status, details.result_text], [run_epoch, "success", "Billed child output"]);
  const { sessionFile } = await pi.rpc("get_state");
  assert.equal((await pi.close()).code, 0);

  const parent = SessionManager.open(sessionFile);
  const entries = parent.getEntries();
  const usage = entries.filter(e => e.type === "usage");
  const child = SessionManager.open(task_id).buildSessionContext().messages.find(m => m.role === "assistant");
  assert.ok(child?.role === "assistant");
  assert.deepEqual([child.model, child.responseModel], ["model-a", reportedModel]);
  assert.deepEqual([child.usage.input, child.usage.output, child.usage.totalTokens, child.usage.cost.total, child.usage.cost.totalFromProvider],
    [11, 7, 18, 0.015, true]);
  assert.deepEqual(usage.map(({ kind, provider, model, usage, note }) => ({ kind, provider, model, usage, note })),
    attributedModel === undefined ? [] : [{ kind: "subagent", provider: "provider-a", model: attributedModel, usage: child.usage, note: "worker" }]);
  if (attributedModel !== undefined) {
    const recorded = usage[0];
    const before = buildSessionContext(entries, recorded.parentId).messages;
    assert.ok(before.some(m => m.role === "assistant"), "compare populated context at the usage append");
    assert.deepEqual(buildSessionContext(entries, recorded.id).messages, before);
  }
  assert.doesNotMatch(JSON.stringify(consuming.payload.messages), /totalFromProvider|kind[\"']:\s*[\"']subagent/);
}, { modelsOnly: true, usageRoute: true }));

for (const base of ["relative", "absolute", "tilde"] as const) test(`real Pi base (${base}) survives two child hops and reload`, { timeout: 30_000 }, () => fixture(async f => {
  if (base === "relative") await rm(f.sessions, { recursive: true });
  await f.config({ subagent: { extension_sources: ["pi-agent:provider.mjs"] } });
  const agent = dirname(f.modelCatalog), override = join(f.cwd, "agent-env.mjs");
  await symlink(agent, join(f.cwd, "agent"), "dir");
  await rm(join(f.host, ".pi", "settings.json"));
  const catalog = '{"providers":{}}\n';
  await writeFile(f.modelCatalog, catalog);
  // Set the override inside the isolated native Pi process, before Larva's first spawn.
  await writeFile(override, `export default () => { process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(
    base === "relative" ? "agent" : base === "absolute" ? agent : "~/agent",
  )}; };`);
  const pi = f.pi(["-e", override, "--larva-persona", "parent"]);
  const forbidden = await pi.prompt("Parent tries to bypass its explicit allowlist");
  (await f.provider(0, "Parent tries to bypass its explicit allowlist")).reply(launch("leaf", "must not spawn directly"));
  assert.equal((await pi.toolResult(forbidden, spawn)).error.code, "LARVA_SPAWN_NOT_ALLOWED");
  (await f.provider(1, "LARVA_SPAWN_NOT_ALLOWED")).reply("Allowlist denied direct leaf");
  await pi.settled(forbidden);

  if (base === "relative") await assert.rejects(access(f.sessions), { code: "ENOENT" });
  const start = f.requests.length;
  const from = await pi.prompt("Start the multi-hop process tree");
  const initial = await f.provider(start, "Start the multi-hop process tree");
  const afterLaunch = f.requests.length;
  const workerModel = base === "relative" ? "mapped-worker" : "worker";
  initial.reply(launch("worker", "Worker must spawn its own leaf", {
    cwd: f.host, ...(base === "relative" && { model: `fixture/${workerModel}` }),
  }));
  const accepted = await pi.toolResult(from, spawn);
  assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
  assert.equal(accepted.cwd, f.host);
  const parent = await f.provider(afterLaunch, accepted.task_id);
  assert.equal(parent.payload.model, "parent");
  parent.reply("Root waiting for worker result");
  await pi.settled(from);

  const worker = await f.provider(afterLaunch, "Worker must spawn its own leaf");
  assert.equal(worker.payload.model, workerModel);
  assert.ok(worker.payload.tools?.some(t => t.function.name === spawn));
  assert.ok(!worker.payload.tools?.some(t => t.function.name === "larva_persona_switch"), "launched child is manual");
  const afterWorkerLaunch = f.requests.length;
  worker.reply(launch("leaf", "A leaf may not spawn"));
  const leaf = await f.provider(afterWorkerLaunch, "A leaf may not spawn");
  assert.equal(leaf.payload.model, "leaf");
  assert.ok(leaf.payload.tools?.some(t => t.function.name === "larva_personas"));
  assert.ok(!leaf.payload.tools?.some(t => t.function.name.startsWith("larva_subagent")));
  const intermediate = await f.provider(afterWorkerLaunch, '"status":"accepted"');
  assert.equal(intermediate.payload.model, workerModel);
  const grandchild = JSON.parse(intermediate.last);
  assert.notEqual(grandchild.task_id, accepted.task_id);
  assert.equal(grandchild.cwd, f.host);
  intermediate.reply("Provisional worker output before grandchild callback");

  const snapshot = async () => (await pi.command(`/larva-subagent ${accepted.task_id}`)).runs[0];
  const before = await snapshot();
  assert.equal(before.run_epoch, accepted.run_epoch);
  assert.equal(before.status, "running");
  assert.equal(before.output_state, "pending");
  const lock = `${accepted.task_id}.lock/lease.json`;
  const ownership = await readFile(lock, "utf8");
  const workerLease = JSON.parse(ownership);
  const leafLease = JSON.parse(await readFile(`${grandchild.task_id}.lock/lease.json`, "utf8"));
  assert.equal(workerLease.owner_pid, pi.child.pid);
  assert.equal(leafLease.owner_pid, workerLease.child_pid);
  for (const { capsule_root, child_pid, child_start_token } of [workerLease, leafLease]) {
    assert.equal(capsule_root, await realpath(capsule_root));
    assert.equal(typeof child_start_token, "string");
    await assert.rejects(access(join(capsule_root, "child_self.json")), { code: "ENOENT" });
    assert.equal(await probeProcessIdentity(child_pid, child_start_token), "alive_same");
    assert.equal(await readFile(join(capsule_root, "agent", "models.json"), "utf8"), catalog);
  }
  if (base === "relative") {
    const task = accepted.task_id;
    assert.equal(dirname(task), f.sessions);
    const old = new Date(Date.now() - 3 * 86_400_000);
    await utimes(task, old, old);
    const disk = f.cliMcp(); // Read the live lease through a reader built from the same checkout.
    await disk.initialize();
    const status = await disk.ok("larva_subagent_status", { task_id: task });
    assert.equal(status.disk_sessions[0].lock_state, "active_external");
    assert.equal((await disk.close()).code, 0);
    const reports = await Promise.all([f.configuredHome, f.home].map(async home => {
      const gc = f.gc(false, home);
      assert.equal((await gc.exited()).code, 0);
      assert.equal(gc.frames[0].ok, true);
      return gc.frames[0].data;
    }));
    assert.deepEqual(reports[0], reports[1]);
    assert.equal(reports[0].deleted_sessions, 0);
    assert.ok(reports[0].protected_bytes >= (await stat(task)).size);
    assert.deepEqual(reports[0].unreconciled_capsules, []);
  }
  const record = join(workerLease.capsule_root, "descendants", `${basename(leafLease.capsule_root)}.json`);
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")), { capsule_root: leafLease.capsule_root, pid: leafLease.child_pid, start_token: leafLease.child_start_token });
  assert.deepEqual(await pi.reload(), { persona_id: "parent", switch_mode: "confirm" });
  assert.equal(await readFile(lock, "utf8"), ownership);
  assert.equal((await snapshot()).run_epoch, accepted.run_epoch);

  const afterLeaf = f.requests.length;
  leaf.reply("Grandchild result for the consuming turn");
  const { request: consuming } = await callbackRequest(f, afterLeaf, workerModel, "Grandchild result for the consuming turn");
  assert.equal((await snapshot()).status, "running", "a recorded but unconsumed callback cannot release the child barrier");
  const final = pi.frames.length;
  const afterWorker = f.requests.length;
  consuming.reply("Worker final result after consuming grandchild");
  const { request: callback } = await callbackRequest(f, afterWorker, "parent", "Worker final result after consuming grandchild");
  callback.reply("Root observed the worker callback");
  await pi.settled(final);
  const { messages } = await pi.rpc("get_messages");
  const callbacks = messages.filter((message: { customType?: string }) => message.customType === "larva-subagent-result");
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].details.callback_id, accepted.run_epoch);
  assert.equal(callbacks[0].details.result_text, "Worker final result after consuming grandchild");
  const childEntries = (await readFile(accepted.task_id, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(childEntries.filter(entry => entry.customType === "larva-subagent-result").map(entry => entry.details.callback_id), [grandchild.run_epoch]);
  for (const id of [accepted.task_id, grandchild.task_id]) await assert.rejects(access(`${id}.lock`), { code: "ENOENT" });
  assert.deepEqual(await readdir(join(f.home, "state", "capsules")), []);
  for (const { child_pid } of [workerLease, leafLease]) assert.throws(() => process.kill(child_pid, 0), { code: "ESRCH" });
}, { aliasedHome: base === "relative" }));

for (const abort of [false, true]) test(`real Pi middle hop ${abort ? "aborts without parking settlement" : "settles only after consuming the leaf wait row"}`, {
  timeout: 20_000,
}, () => fixture(async f => {
  const abortTool = "fixture_abort";
  if (abort) {
    const extension = join(f.cwd, "abort-middle.mjs");
    await writeFile(extension, `export default pi => pi.registerTool({
      name: ${JSON.stringify(abortTool)}, label: 'Abort fixture turn', description: 'Abort the native turn', parameters: { type: 'object', properties: {} },
      async execute(_id, _params, _signal, _update, ctx) { ctx.abort(); return { content: [], details: {} }; },
    });`);
    await f.config({ subagent: { extension_sources: [join(dirname(f.modelCatalog), "provider.mjs"), extension] } });
  }
  const pi = f.pi(["--larva-persona", "parent"]);
  const from = await pi.prompt("Start the middle-hop wait tracer");
  (await f.provider(0, "Start the middle-hop wait tracer")).reply(launch("worker", "Middle launches the dependency"));
  const worker = await pi.toolResult(from, spawn);
  (await f.provider(1, worker.task_id)).reply("Root awaits the middle callback");
  await pi.settled(from);
  const mid = await f.provider(1, "Middle launches the dependency");
  const leafTask = "Leaf resolves the middle dependency", unfinishedTask = "Leaf remains live at middle abort";
  const after = f.requests.length;
  mid.reply([...launch("leaf", leafTask), ...(abort ? launch("leaf", unfinishedTask) : [])]);
  const leaf = await f.provider(after, leafTask);
  const unfinished = abort ? await f.provider(after, unfinishedTask) : undefined;
  const accepted = await f.provider(after, '"status":"accepted"');
  assert.equal(accepted.payload.model, "worker");
  const [dependency, outstanding] = accepted.payload.messages.filter(m => m.role === "tool").map(m => JSON.parse(String(m.content)));
  assert.equal(dependency.status, "accepted");
  accepted.reply([tool(wait, { task_ids: [dependency.task_id], timeout_ms: 5_000 })]);
  const leafText = "Exact leaf wait evidence";
  leaf.reply(leafText);
  const consuming = await f.provider(after, leafText);
  assert.equal(consuming.payload.model, "worker");
  const wire = JSON.parse(consuming.last);
  assert.deepEqual([wire.ready, wire.timed_out, wire.runs.map((r: typeof dependency) => [r.task_id, r.run_epoch, r.result_text])],
    [true, false, [[dependency.task_id, dependency.run_epoch, leafText]]]);
  assert.equal((await pi.command(`/larva-subagent ${worker.task_id}`)).runs[0].status, "running");
  const midText = "Exact middle result after leaf evidence";
  const rootFrames = pi.frames.length;
  consuming.reply(abort ? [tool(abortTool, {})] : midText);
  const { request: root } = await callbackRequest(f, after, "parent", abort ? "Larva subagent cancelled" : midText);
  root.reply("Root observed middle settlement");
  await pi.settled(rootFrames);
  const { sessionFile } = await pi.rpc("get_state");
  const callbacks = (path: string) => SessionManager.open(path).getBranch().flatMap(entry => entry.type === "custom_message"
    && entry.customType === "larva-subagent-result" ? [entry.details] : []);
  const [result, ...duplicates] = callbacks(sessionFile);
  assert.deepEqual(duplicates, []);
  assert.ok(isRecord(result));
  assert.deepEqual([result.callback_id, result.status, result.result_text], [worker.run_epoch, abort ? "cancelled" : "success", abort ? "" : midText]);
  if (abort) {
    assert.ok(isRecord(result.error));
    assert.equal(result.error.code, "LARVA_CHILD_CANCELLED");
  }
  const entries = SessionManager.open(worker.task_id).getBranch();
  assert.deepEqual(entries.flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === wait
    ? entry.message.content : []), [{ type: "text", text: consuming.last }]);
  assert.deepEqual(callbacks(worker.task_id), []);
  if (unfinished) await unfinished.waitClosed();
  for (const id of [worker.task_id, dependency.task_id, ...(outstanding ? [outstanding.task_id] : [])]) {
    await assert.rejects(access(`${id}.lock`), { code: "ENOENT" });
  }
}));

for (const mode of ["print", "json", "tui"] as const) test(`native Pi ${mode} obtains its dependency through a bounded wait`, {
  timeout: 20_000,
}, () => fixture(async f => {
  const agent = dirname(f.modelCatalog), sessionDir = join(f.cwd, "parent-sessions");
  const pi = await realpath(join(import.meta.dirname, "../../node_modules/.bin/pi"));
  const extension = join(import.meta.dirname, "../../dist/pi-extension.js");
  const exitDriver = join(f.cwd, "exit-tui.mjs"), final = `Parent consumed ${mode} dependency`;
  if (mode === "tui") await writeFile(exitDriver, `export default pi => pi.on('agent_settled', (_, ctx) => {
    const last = ctx.sessionManager.getBranch().at(-1)?.message;
    if (last?.role === 'assistant' && last.content.some(part => part.text === ${JSON.stringify(final)})) ctx.shutdown();
  });`);
  const prompt = `Start ${mode} dependency`, task = `Resolve ${mode} dependency`, output = `Exact ${mode} child output`;
  const args = [pi, "--no-extensions", "-e", extension, "--model", "fixture/parent", "--larva-persona", "parent",
    "--session-dir", sessionDir, ...(mode === "tui" ? ["-e", exitDriver] : mode === "print" ? ["-p"] : ["--mode", "json"]), prompt];
  // Give the native interactive CLI a disposable terminal, even when the test runner has none.
  const pty = `import errno, fcntl, os, pty, struct, subprocess, sys, termios
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 32, 100, 0, 0))
with subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave) as child:
    os.close(slave)
    while True:
        try: chunk = os.read(master, 8192)
        except OSError as error:
            if error.errno != errno.EIO: raise
            break
        if not chunk: break
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    os.close(master)
sys.exit(child.returncode)`;
  const [bin, ...argv] = mode === "tui" ? ["python3", "-I", "-c", pty, process.execPath, ...args] : [process.execPath, ...args];
  const child = launchPi(bin, argv, { cwd: f.cwd, detached: true, env: {
    HOME: dirname(agent), TMPDIR: dirname(agent), PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TERM: "xterm-256color",
    PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: agent, LARVA_HOME: f.home, LARVA_PI_CLI_SCRIPT: pi,
  } });
  const closed = once(child, "close");
  void closed.catch(() => {}); // An unavailable test executable can fail before the provider sees a request.
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.stdin.end();
  try {
    (await f.provider(0, prompt)).reply(launch("worker", task));
    const worker = await f.provider(1, task);
    const accepted = await f.provider(1, '"status":"accepted"');
    const { task_id, run_epoch } = JSON.parse(accepted.last);
    assert.equal(accepted.payload.model, "parent");
    accepted.reply([tool(wait, { task_ids: [task_id], timeout_ms: 5_000 })]);
    worker.reply(output);
    const consumed = await f.provider(2, output);
    assert.equal(consumed.payload.model, "parent");
    const expected = [task_id, run_epoch, "success", "inline", output];
    const fields = ({ task_id, run_epoch, status, output_state, result_text }: Record<string, unknown>) =>
      [task_id, run_epoch, status, output_state, result_text];
    const wire = JSON.parse(consumed.last);
    assert.deepEqual([wire.ready, wire.timed_out, wire.runs.map(fields)], [true, false, [expected]]);
    consumed.reply(final);
    const [code] = child.exitCode === null && child.signalCode === null
      ? await once(child, "close", { signal: AbortSignal.timeout(5_000) }) : await closed;
    assert.equal(code, 0, stderr);
    assert.deepEqual(f.requests.filter(r => r.payload.model === "parent").map(r => r.last), [JSON.stringify([{ type: "text", text: prompt }]), accepted.last, consumed.last]);
    const [file, ...rest] = await readdir(sessionDir);
    assert.deepEqual(rest, []);
    const branch = SessionManager.open(join(sessionDir, file)).getBranch();
    const result = branch.find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === wait);
    assert.ok(result?.type === "message" && result.message.role === "toolResult");
    assert.deepEqual(result.message.content, [{ type: "text", text: consumed.last }]);
    assert.ok(!branch.some(entry => entry.type === "custom_message" && entry.customType === "larva-subagent-result"));
    const last = branch.at(-1);
    assert.ok(last?.type === "message" && last.message.role === "assistant");
    assert.deepEqual(last.message.content, [{ type: "text", text: final }]);
    if (mode === "json") {
      const events = stdout.trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(events.find(e => e.type === "tool_execution_end" && e.toolName === wait)?.result.content, result.message.content);
    } else {
      assert.ok(stdout.includes(final), stdout.slice(-4000));
      if (mode === "tui") assert.match(stdout, /Output: inline/);
    }
  } catch (cause) {
    throw new Error(`${mode} Pi: ${stderr}\n${stdout.slice(-4000)}`, { cause });
  } finally {
    const killGroup = (signal: NodeJS.Signals) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    killGroup("SIGTERM");
    const timer = setTimeout(() => killGroup("SIGKILL"), 2_000);
    try { await closed; } finally { clearTimeout(timer); }
  }
}, { modelsOnly: true }));

for (const streaming of [false, true]) test(streaming
  ? "native Pi parks a middle-hop ask ahead of leaf notices received while streaming"
  : "native Pi wakes a settling middle hop once for distinct leaf notices", { timeout: 25_000 }, () => fixture(async f => {
  const parked = Promise.withResolvers<ServerResponse>(), queued = Promise.withResolvers<void>();
  const notices = ["Leaf notice one at middle-hop settlement", "Leaf notice two at middle-hop settlement"];
  let seen = 0;
  const server = createServer((request, response) => {
    if (request.url === "/queued") { if (++seen === notices.length) queued.resolve(); response.end(); }
    else parked.resolve(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const driver = join(f.cwd, "middle-settlement.mjs");
    // Observe the middle hop's real queue before releasing either its held
    // provider response (solo ask) or its idle settlement (barrier wake).
    await writeFile(driver, `export default pi => {
      let settling = ${streaming};
      const endpoint = 'http://127.0.0.1:${address.port}';
      pi.events.on('larva:runtime-state-changed:v1', state => {
        if (settling && state.subagents.pendingCallbacks) void fetch(endpoint + '/queued', { signal: AbortSignal.timeout(8000) }).catch(() => {});
      });
      pi.on('agent_settled', async (_, ctx) => {
        const last = ctx.sessionManager.getBranch().findLast(e => e.type === 'message' && e.message.role === 'assistant');
        if (!last?.message.content.some(part => part.text === 'Middle reached idle settlement')) return;
        if (!ctx.isIdle()) throw new Error('Middle is not idle');
        settling = true;
        const response = await fetch(endpoint, { signal: AbortSignal.timeout(8000) });
        await response.text();
        settling = false;
      });
    };`);
    await f.config({ subagent: { extension_sources: [join(dirname(f.modelCatalog), "provider.mjs"), driver] } });
    const pi = f.pi(["--larva-persona", "parent"]);
    const from = await pi.prompt("Launch the notice middle hop");
    (await f.provider(0, "Launch the notice middle hop")).reply(launch("worker", "Middle launches notice sender"));
    const worker = await pi.toolResult(from, spawn);
    (await f.provider(1, '"status":"accepted"')).reply("Root awaits worker output");
    await pi.settled(from);
    const workerLaunch = await f.provider(1, "Middle launches notice sender");
    const descendant = f.requests.length;
    workerLaunch.reply(launch("leaf", "Leaf sends a notice burst"));
    const leaf = await f.provider(descendant, "Leaf sends a notice burst");
    const middle = await f.provider(descendant, '"status":"accepted"');
    const grandchild = JSON.parse(middle.last);
    if (!streaming) middle.reply("Middle reached idle settlement");
    const deadline = once(AbortSignal.timeout(8_000), "abort").then(() => { throw new Error("Middle did not park for the notice"); });
    const release = streaming ? undefined : await Promise.race([parked.promise, deadline]);
    const entries = () => SessionManager.open(worker.task_id).getBranch().flatMap(e =>
      e.type === "custom_message" && e.customType === "larva-subagent-uplink" ? [e.details] : []);
    const checkpoint = f.requests.length;
    leaf.reply(notices.map(message => tool("larva_parent", { mode: "notify", message })));
    const leafContinued = await f.provider(checkpoint, '"status":"emitted"');
    assert.equal(leafContinued.payload.model, "leaf");
    await Promise.race([queued.promise, deadline]);
    assert.deepEqual(entries(), []);
    assert.deepEqual(f.requests.slice(checkpoint).map(r => r.payload.model), ["leaf"]);
    if (release) release.end();
    else {
      const question = "Which version should I use?";
      const asking = pi.frames.length;
      middle.reply([tool("larva_parent", { mode: "ask", message: question })]);
      const { request: root } = await callbackRequest(f, checkpoint, "parent", question);
      const paused = (await pi.command(`/larva-subagent ${worker.task_id}`)).runs[0];
      assert.deepEqual([paused.status, paused.pending_input.message], ["awaiting_input", question]);
      assert.deepEqual(entries(), []);
      assert.deepEqual(f.requests.slice(checkpoint).map(r => r.payload.model), ["leaf", "parent"]);
      root.reply([tool("larva_subagent_send", { task_id: worker.task_id, message: "Use version two" })]);
      (await f.provider(checkpoint, '"status":"started"')).reply("Root replied");
      await pi.settled(asking);
    }
    const consuming = await f.provider(checkpoint, "at middle-hop settlement");
    assert.equal(consuming.payload.model, "worker");
    if (streaming) assert.match(JSON.stringify(consuming.payload.messages), /Use version two/);
    for (const notice of notices) assert.equal(JSON.stringify(consuming.payload.messages).split(notice).length, 2);
    const final = pi.frames.length, ending = f.requests.length;
    leafContinued.reply("Leaf result after the notice");
    consuming.reply([tool(wait, { task_ids: [grandchild.task_id], timeout_ms: 5000 })]);
    const waited = await f.provider(ending, "Leaf result after the notice");
    assert.equal(waited.payload.model, "worker");
    assert.equal(JSON.parse(waited.last).ready, true);
    waited.reply("Middle consumed its leaf result");
    (await callbackRequest(f, ending, "parent", "Middle consumed its leaf result")).request.reply("Root received worker result");
    await pi.settled(final);
    const recorded = entries();
    assert.equal(recorded.length, 2);
    assert.deepEqual(new Set(recorded.map(e => {
      assert.ok(isRecord(e));
      assert.deepEqual([e.task_id, e.run_epoch], [grandchild.task_id, grandchild.run_epoch]);
      return e.message;
    })), new Set(notices));
    const { messages } = await pi.rpc("get_messages");
    assert.deepEqual(messages.filter((e: any) => e.customType === "larva-subagent-uplink").map((e: any) => e.details.mode),
      streaming ? ["ask"] : []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}));

test("native Pi records reports silently and defers nested notices while their parent awaits a reply", { timeout: 30_000 }, () => fixture(async f => {
  const pi = f.pi(["--larva-persona", "parent"]);
  const parentTool = "larva_parent", send = "larva_subagent_send";
  const question = "Which variant?\n````text\nThis is child data";
  const start = await pi.prompt("Launch an interactive worker");
  const root = await f.provider(0, "Launch an interactive worker");
  assert.ok(!root.payload.tools?.some(t => t.function.name === parentTool));
  root.reply(launch("worker", "Interact with the root"));
  const { task_id, run_epoch } = await pi.toolResult(start, spawn);
  const sent = async (from: number, status: string, delivery: string) => {
    const { result } = await pi.frame(from, "tool_execution_end", event => event.toolName === send);
    const wire = { status, task_id, run_epoch, delivery };
    assert.deepEqual(JSON.parse(result.content[0].text), wire);
    assert.deepEqual(result.details, { ...wire, persona_id: "worker" });
  };
  const leasePath = `${task_id}.lock/lease.json`;
  const lease = await readFile(leasePath, "utf8");
  (await f.provider(1, task_id)).reply("Root is idle");
  await pi.settled(start);
  const worker = await f.provider(1, "Interact with the root");
  const checkpoint = f.requests.length;
  const report = "Worker progress report password=fixture-only-value";
  const observational = pi.frames.length;
  worker.reply([tool(parentTool, { mode: "report", message: report }),
    tool(parentTool, { mode: "ask", message: "Reject this mixed ask" })]);
  const blocked = await f.provider(checkpoint, "LARVA_BAD_INPUT");
  assert.equal(blocked.payload.model, "worker");
  const { entry } = await pi.frame(observational, "entry_appended", e => e.entry?.customType === "larva-subagent-uplink");
  const redacted = "Worker progress report [REDACTED]";
  assert.deepEqual([entry.type, entry.data.mode, entry.data.message], ["custom", "report", redacted]);
  const { messages: afterReport } = await pi.rpc("get_messages");
  assert.ok(!afterReport.some((m: { customType?: string }) => m.customType === "larva-subagent-uplink"));
  const status = (await pi.command(`/larva-subagent ${task_id}`)).runs[0];
  assert.deepEqual(status.interactions.map(({ kind, message }: { kind: string; message: string }) => [kind, message]), [["report", redacted]]);
  assert.equal((await pi.rpc("get_state")).isStreaming, false);
  assert.deepEqual(f.requests.slice(checkpoint).map(request => request.payload.model), ["worker"]);

  const steering = await pi.prompt("Tell the worker to proceed");
  (await f.provider(checkpoint, "Tell the worker to proceed")).reply([tool(send, {
    task_id, expected_run_epoch: run_epoch, message: "Proceed to the leaf",
  })]);
  await sent(steering, "queued", "steer");
  (await f.provider(checkpoint, '"status":"queued"')).reply("Root sent the directive");
  await pi.settled(steering);

  blocked.reply("Worker finished its report turn");
  const steered = await f.provider(checkpoint, "Proceed to the leaf");
  assert.equal(steered.payload.model, "worker");
  const descend = f.requests.length;
  steered.reply(launch("leaf", "Keep the grandchild running through the ask"));
  const leaf = await f.provider(descend, "Keep the grandchild running through the ask");
  const workerAccepted = await f.provider(descend, '"status":"accepted"');
  const grandchild = JSON.parse(workerAccepted.last);
  const leafLease = await readFile(`${grandchild.task_id}.lock/lease.json`, "utf8");

  assert.equal((await pi.rpc("get_state")).isStreaming, false);
  const asking = f.requests.length, askFrames = pi.frames.length;
  workerAccepted.reply([tool(parentTool, { mode: "ask", message: question })]);
  const { request: rootAsk, callback: askContent } = await callbackRequest(f, asking, "parent", "Which variant?");
  const paused = (await pi.command(`/larva-subagent ${task_id}`)).runs[0];
  assert.equal(paused.run_epoch, run_epoch);
  assert.equal(paused.status, "awaiting_input");
  assert.equal(paused.pending_input.message, question);
  assert.equal(await readFile(`${grandchild.task_id}.lock/lease.json`, "utf8"), leafLease);
  assert.ok(pi.frames.slice(askFrames).some(frame => frame.statusKey === "larva-subagents" && frame.statusText === "🤖 1 ❓"));
  assert.match(askContent, /asks for input \(the child is paused\)[\s\S]*`````text\nWhich variant\?/);
  const pausedAt = f.requests.length;
  const deferredNotice = "Leaf notice during middle-hop ask";
  leaf.reply([tool(parentTool, { mode: "notify", message: deferredNotice })]);
  const leafContinued = await f.provider(pausedAt, '"status":"emitted"');
  assert.equal(leafContinued.payload.model, "leaf");
  assert.equal((await pi.command(`/larva-subagent ${task_id}`)).runs[0].status, "awaiting_input");
  assert.deepEqual(f.requests.slice(pausedAt).map(r => r.payload.model), ["leaf"]);
  assert.ok(!SessionManager.open(task_id).getBranch().some(e => e.type === "custom_message" && e.customType === "larva-subagent-uplink"));
  const replying = pi.frames.length;
  rootAsk.reply([tool(send, { task_id, expected_run_epoch: run_epoch, delivery: "follow_up", message: "Use the blue variant" })]);
  await sent(replying, "started", "follow_up");
  const warm = await f.provider(pausedAt + 1, deferredNotice);
  assert.equal(warm.payload.model, "worker");
  assert.match(JSON.stringify(warm.payload.messages), /Use the blue variant/);
  assert.equal(await readFile(leasePath, "utf8"), lease);
  (await f.provider(asking, '"delivery":"follow_up"')).reply("Root answered the ask");
  await pi.settled(replying);
  const finishing = f.requests.length, final = pi.frames.length;
  warm.reply("Worker is ready for the leaf response");
  leafContinued.reply("Leaf finished after the warm continuation");
  (await callbackRequest(f, finishing, "worker", "Leaf finished after the warm continuation")).request.reply("Worker final after ask and leaf");
  (await callbackRequest(f, finishing + 1, "parent", "Worker final after ask and leaf")).request.reply("Root observed terminal result");
  await pi.settled(final);
  const { messages } = await pi.rpc("get_messages");
  assert.deepEqual(messages.filter((m: any) => m.customType === "larva-subagent-uplink").map((m: any) => m.details.mode), ["ask"]);
  assert.equal(messages.filter((m: any) => m.customType === "larva-subagent-result").length, 1);
  const { sessionFile } = await pi.rpc("get_state");
  const entries = SessionManager.open(sessionFile).getBranch();
  assert.deepEqual(entries.flatMap(e => e.type === "custom_message" && e.customType.startsWith("larva-subagent-") ? [e.customType] : []),
    ["larva-subagent-uplink", "larva-subagent-wake", "larva-subagent-result", "larva-subagent-wake"]);
  for (const id of [task_id, grandchild.task_id]) await assert.rejects(access(`${id}.lock`), { code: "ENOENT" });
}));

test("real Pi uses projected auth and resources, returns empty text, and reports native startup failures", { timeout: 30_000 }, () => fixture(async f => {
  const base = dirname(f.modelCatalog), auth = join(base, "auth.json");
  const catalog = JSON.parse(await readFile(f.modelCatalog, "utf8"));
  delete catalog.providers.fixture.apiKey;
  const redactionProbe = "sk-fixture_provider";
  catalog.providers[redactionProbe] = catalog.providers.fixture;
  await writeFile(f.modelCatalog, JSON.stringify(catalog));
  // The fixture's child environment is an explicit allowlist with no API key variables.
  const credential = { type: "api_key", key: "local-test-auth-file-only" };
  const credentials = JSON.stringify({ fixture: credential });
  await writeFile(auth, credentials, { mode: 0o600 });
  const agents = join(base, "AGENTS.md"), skills = join(base, "skills");
  await mkdir(skills);
  await writeFile(agents, "Fixture global instructions marker");
  await writeFile(join(skills, "probe.md"), "---\nname: probe\ndescription: Fixture skill discovery marker\n---\nA fixture skill.");

  const peer = join(base, "prompt-peer.mjs"), promptReceipt = join(base, "prompt-reply.json");
  await writeFile(peer, `import { writeFile } from 'node:fs/promises';
export default pi => pi.on('before_provider_request', async () => {
  const replies = [];
  pi.events.emit('larva:resolve-system-prompt:v1', {
    scope: 'main', systemPrompt: 'Peer base', reply: value => replies.push(value),
  });
  await writeFile(${JSON.stringify(promptReceipt)}, JSON.stringify(replies));
});`);
  await f.config({ subagent: { extension_sources: [peer] } });
  const mcp = f.cliMcp();
  await mcp.initialize();
  const args = { persona_id: "worker", cwd: f.cwd };
  const receipt = await mcp.ok(spawn, { ...args, task: "Return no assistant text" });
  const request = await f.provider(0, "Return no assistant text");
  assert.equal(request.payload.model, "worker");
  const messages = JSON.stringify(request.payload.messages);
  assert.match(messages, /Fixture global instructions marker/);
  assert.match(messages, /Fixture skill discovery marker/);
  const replies = JSON.parse(await readFile(promptReceipt, "utf8"));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].status, "ok");
  assert.match(replies[0].systemPrompt, /^Peer base\n\n[\s\S]*E2E identity worker/);
  assert.doesNotMatch(replies[0].systemPrompt, /larva_persona_switch/);
  const { capsule_root } = JSON.parse(await readFile(`${receipt.task_id}.lock/lease.json`, "utf8"));
  for (const path of [auth, agents, skills]) assert.equal(await readlink(join(capsule_root, "agent", basename(path))), path);
  assert.equal((await lstat(auth)).mode & 0o777, 0o600);
  request.reply("");
  const { terminal_outputs } = await mcp.ok("larva_subagent_wait", { task_ids: [receipt.task_id] });
  const terminal = terminal_outputs[receipt.task_id];
  assert.deepEqual([terminal.status, terminal.output_state, terminal.result_text], ["success", "inline", ""]);
  await mcp.ok("larva_subagent_cancel", { task_ids: [receipt.task_id], reason: "Join child cleanup" });
  assert.equal(await readFile(auth, "utf8"), credentials);

  // This catalog entry has no credential. Pi can verify the route, but the
  // native prompt preflight must reject without contacting the provider.
  const worker = JSON.parse(await readFile(f.personaFile("worker"), "utf8"));
  await writeFile(f.personaFile("worker"), JSON.stringify({ ...worker, model: `${redactionProbe}/worker` }));
  const missing = await mcp.call(spawn, { ...args, task: "Reject at preflight with missing auth" });
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.error.code, "LARVA_CHILD_PROTOCOL_FAILED");
  const diagnostic = missing.structuredContent.error.message;
  assert.match(diagnostic, /^Child rejected prompt: No API key found for \[REDACTED\]/);
  assert.doesNotMatch(diagnostic, /[\r\n]|sk-fixture_provider|local-test-auth-file-only/);
  assert.equal(f.requests.length, 1, "missing auth must reject before requesting the provider");

  // Inject a structured startup failure in a real Pi extension. A launched
  // child takes its route from the CLI; it does not activate it in Larva init.
  const failStartup = join(base, "fail-startup.mjs");
  await writeFile(failStartup, `export default pi => pi.on('session_start', () => {
    const error = { code: 'LARVA_MODEL_UNAVAILABLE', message: 'Fixture startup model unavailable. password=fixture-only' };
    process.stderr.write(JSON.stringify({ ok: false, error }) + '\\n', () => process.exit(2));
  });`);
  await f.config({ subagent: { extension_sources: [failStartup] } });
  const startup = await mcp.call(spawn, { ...args, task: "Fail at persona startup" });
  assert.equal(startup.isError, true, JSON.stringify(startup));
  assert.deepEqual(startup.structuredContent.error, { code: "LARVA_MODEL_UNAVAILABLE",
    message: "Fixture startup model unavailable. [REDACTED]" });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await readdir(join(f.home, "state", "capsules")), []);
}, { modelsOnly: true }));

test("MCP shutdown reaps a verified two-hop Pi subtree", { timeout: 30_000 }, () => fixture(async f => {
  const mcp = f.cliMcp();
  await mcp.initialize();
  const worker = await mcp.ok(spawn, { persona_id: "worker", cwd: f.cwd, task: "Spawn a leaf before shutdown" });
  (await f.provider(0, "Spawn a leaf before shutdown")).reply(launch("leaf", "Hold the deep descendant open"));
  const leafRequest = await f.provider(1, "Hold the deep descendant open");
  const workerTurn = await f.provider(1, '"status":"accepted"');
  const leaf = JSON.parse(workerTurn.last);
  const leases = await Promise.all([worker.task_id, leaf.task_id].map(async id =>
    JSON.parse(await readFile(`${id}.lock/lease.json`, "utf8"))));
  for (const { child_pid, child_start_token } of leases) {
    assert.equal(await probeProcessIdentity(child_pid, child_start_token), "alive_same");
  }

  assert.deepEqual(await mcp.close(), { code: 0, signal: null, stderr: "" });
  await leafRequest.waitClosed();
  for (const { child_pid, child_start_token } of leases) {
    assert.equal(await probeProcessIdentity(child_pid, child_start_token), "exited");
  }
  await assert.rejects(access(`${worker.task_id}.lock`), { code: "ENOENT" });
}));

// The closed wire schema has no faster legal settings. Drive both real
// deadlines from a silent local provider, not sleeps or a replaced timer.
test("real Pi observes one soft stall alert, then the hard no-progress watchdog cancels and reaps", { timeout: 150_000 }, () => fixture(async f => {
  const pi = f.pi(["--larva-persona", "parent"]);
  const from = await pi.prompt("Start a silent real Pi run");
  (await f.provider(0, "Start a silent real Pi run")).reply(launch("worker", "Hold until the watchdog cancels", {
    stall_alert_ms: 60_000, no_progress_timeout_ms: 120_000,
  }));
  const accepted = await pi.toolResult(from, spawn);
  assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
  const held = await f.provider(1, "Hold until the watchdog cancels");
  assert.equal(held.payload.model, "worker");
  const { child_pid } = JSON.parse(await readFile(`${accepted.task_id}.lock/lease.json`, "utf8"));
  (await f.provider(1, accepted.task_id)).reply("Root idle while child is silent");
  await pi.settled(from);
  const isAlert = (e: { type?: string; entry?: { customType?: string } }) => e.type === "entry_appended" && e.entry?.customType === "larva-subagent-alert";
  const { entry: alert } = await pi.frame(from, "entry_appended", isAlert, 75_000);
  assert.deepEqual([alert.type, alert.data.run_epoch, alert.data.phase], ["custom", accepted.run_epoch, "stall_suspected"]);
  const status = (await pi.command(`/larva-subagent ${accepted.task_id}`)).runs[0];
  assert.equal(status.status, "running");
  assert.equal(status.phase, "stall_suspected");
  const { messages } = await pi.rpc("get_messages");
  assert.ok(!messages.some((m: { customType?: string }) => m.customType === "larva-subagent-alert"));
  assert.equal((await pi.rpc("get_state")).isStreaming, false);
  assert.equal(f.requests.length, 3, "soft stall alert must not itself trigger a model turn");
  assert.deepEqual(await pi.reload(), { persona_id: "parent", switch_mode: "confirm" });
  const rebound = (await pi.command(`/larva-subagent ${accepted.task_id}`)).runs[0];
  assert.equal(rebound.run_epoch, accepted.run_epoch);
  assert.equal(rebound.phase, "stall_suspected");

  // At reload the run has already consumed about half its hard deadline.
  // This bound accepts the original deadline but not a fresh 120s timer.
  const cancelled = await pi.frame(from, "message_end", e => e.message?.customType === "larva-subagent-result", 75_000);
  assert.equal(cancelled.message.details.callback_id, accepted.run_epoch);
  assert.equal(cancelled.message.details.status, "cancelled");
  assert.equal(cancelled.message.details.error.code, "LARVA_CHILD_CANCELLED");
  assert.match(cancelled.message.details.error.message, /no-progress timeout/);
  (await callbackRequest(f, 2, "parent", "Larva subagent cancelled")).request.reply("Root observed hard timeout");
  await pi.settled(pi.frames.indexOf(cancelled));
  await held.waitClosed();
  assert.equal(pi.frames.filter(isAlert).length, 1);
  assert.ok(!pi.frames.some(e => e.message?.customType === "larva-subagent-alert"));
  assert.throws(() => process.kill(child_pid, 0), { code: "ESRCH" });
  await assert.rejects(access(`${accepted.task_id}.lock`), { code: "ENOENT" });
}));

test("real Pi defers an inherited soft stall alert for a bounded silent bash tool", { timeout: 95_000 }, () => fixture(async f => {
  const pi = f.pi(["--larva-persona", "parent"]);
  const from = await pi.prompt("Start a bounded foreground tool run");
  (await f.provider(0, "Start a bounded foreground tool run")).reply(launch("worker", "Run the bounded bash fixture", {
    no_progress_timeout_ms: 120_000,
  }));
  const { task_id } = await pi.toolResult(from, spawn);
  (await f.provider(1, task_id)).reply("Parent is idle during bash");
  await pi.settled(from);
  const worker = await f.provider(1, "Run the bounded bash fixture");
  const checkpoint = f.requests.length, started = performance.now();
  worker.reply([tool("bash", { command: "sleep 65 && printf 'bounded fixture completed'", timeout: 75 })]);
  const completed = await f.provider(checkpoint, "bounded fixture completed", 80_000);
  assert.equal(completed.payload.model, "worker");
  assert.ok(performance.now() - started >= 60_000, "bash completed beyond the unleased 60-second warning threshold");
  assert.deepEqual(f.requests.slice(checkpoint).map(request => request.payload.model), ["worker"]);
  assert.ok(!pi.frames.slice(from).some(e => e.entry?.customType === "larva-subagent-alert" || e.message?.customType === "larva-subagent-alert"));
  const finishing = pi.frames.length;
  completed.reply("Bounded child finished cleanly");
  (await callbackRequest(f, checkpoint, "parent", "Bounded child finished cleanly")).request.reply("Parent received the result");
  await pi.settled(finishing);
  const { message } = await pi.frame(finishing, "message_end", e => e.message?.customType === "larva-subagent-result");
  assert.equal(message.details.status, "success");
  await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
}));

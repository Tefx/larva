import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { access, appendFile, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttp2Server, Http2ServerRequest, Http2ServerResponse, type ServerHttp2Session } from "node:http2";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Context, PiMessagesEvent, ToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { EventStreamCodec } from "@smithy/core/event-streams";
import { isRecord } from "../../src/core/predicates.ts";
import { fixture, tool } from "./fixture.ts";

const identity = (persona_id: string | null, switch_mode: string) => ({ persona_id, switch_mode });
const switchTool = (persona_id: string, continue_task = true) => tool("larva_persona_switch", {
  persona_id, reason: "Exercise the native persona transition", continue_task,
});

for (const transition of ["double reload", "switch and cold resume", "search after persisted removal", "search after pending replay expires"] as const) test(
  `installed Pi RPC tracks deferred tool ownership through ${transition}`,
  { timeout: 25_000 }, t => fixture(async f => {
  const configuredPi = process.env.LARVA_TEST_PI_BIN;
  const piBin = configuredPi ?? join(homedir(), ".pi", "agent", "bin", "pi");
  try { await access(piBin); }
  catch (error) {
    if (configuredPi || !isRecord(error) || error.code !== "ENOENT") throw error;
    t.skip("Installed Pi launcher not found; set LARVA_TEST_PI_BIN to run the native smoke test.");
    return;
  }
  const extension = fileURLToPath(new URL("../../dist/pi-extension.js", import.meta.url));
  const driver = join(f.cwd, "delayed-tools.mjs"), registration = join(f.cwd, "registration");
  const name = "mcp__fixture__lookup", excluded = "mcp__fixture__excluded";
  const search = transition === "search after persisted removal" || transition === "search after pending replay expires";
  const parent = { id: "parent", description: "Exposure tracer", prompt: "Use the fixture tool.",
    model: "fixture/parent", thinking: "off", can_spawn: false };
  await writeFile(f.personaFile("parent"), JSON.stringify({ ...parent, tools: { allow: [], deny: [], expose: ["mcp__fixture__*"] } }));
  await writeFile(driver, `import { existsSync, readFileSync } from 'node:fs';
  export default pi => {
    const namespace = { name: 'mcp__fixture' };
    const register = () => {
      for (const name of ${JSON.stringify([name, excluded])}) pi.registerTool({ name, label: name, description: 'Fixture tool',
        exposure: 'deferred', namespace, parameters: { type: 'object', properties: {} },
        async execute() { return { content: [{ type: 'text', text: 'fixture lookup result' }] }; },
      });
    };
    pi.registerCommand('reload', { handler: (_, ctx) => ctx.reload() });
    pi.registerCommand('fixture-register', { handler: (_, ctx) => {
      register();
      ctx.ui.setStatus('fixture-replayed', String(pi.getActiveTools().includes(${JSON.stringify(name)})));
    } });
    pi.registerCommand('fixture-prompt', { handler: (_, ctx) => {
      const messages = ctx.sessionManager.getBranch().flatMap(e => e.type === 'message' ? [e.message] : []);
      pi.events.emit('larva:resolve-system-prompt:v1', { scope: 'main', systemPrompt: 'Native prompt', messages,
        reply: result => ctx.ui.setStatus('fixture-prompt', JSON.stringify(result)) });
    } });
    if (existsSync(${JSON.stringify(registration)})) {
      const mode = readFileSync(${JSON.stringify(registration)}, 'utf8');
      if (mode === 'registered') register();
      if (mode === 'register-on-search') pi.on('tool_call', event => {
        if (event.toolName !== 'tool_search') return;
        const name = ${JSON.stringify(name)};
        if (pi.getAllTools().some(tool => tool.name === name)) throw Error('Fixture tool registered before search');
        register();
        if (pi.getActiveTools().includes(name)) throw Error('Registration unexpectedly replayed the fixture tool');
      });
      return;
    }
    let complete;
    pi.on('session_start', () => {
      if (typeof pi.getPendingNamespaces !== 'function' || typeof pi.registerPendingNamespace !== 'function') {
        throw Error('Installed Pi does not support pending namespaces');
      }
      const pending = Promise.withResolvers();
      complete = pending.resolve;
      pi.registerPendingNamespace(namespace, pending.promise);
    });
    pi.on('before_agent_start', () => {
      if (!complete) return;
      const ready = complete;
      complete = undefined;
      setTimeout(() => {
        register();
        ready();
      }, 30);
    });
  };`);
  const agent = dirname(f.modelCatalog), root = dirname(f.home);
  function start(sessionFile?: string) {
    // On the search run, connect after Larva's tool_call admission but before
    // native tool_search executes; no refresh sees the newly registered tool idle.
    const extensions = search && sessionFile ? [extension, driver] : [driver, extension];
    const child = spawn(piBin, ["--mode", "rpc", "--no-extensions", ...extensions.flatMap(path => ["-e", path]),
      "--exclude-tools", excluded, ...(search ? ["-e", "builtin:tool-search", "--tools", "+tool_search"] : []),
      ...(sessionFile ? ["--session", sessionFile] : ["--model", "fixture/parent", "--larva-persona", "parent"])], {
      cwd: f.cwd, env: { HOME: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: root,
        XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"), XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: agent, LARVA_HOME: f.home },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.stdin.on("error", () => {});
    const closed = once(child, "close");
    void closed.catch(() => {});
    const lines = createInterface({ input: child.stdout });
    const frames = on(lines, "line", { close: ["close"], signal: t.signal });
    const receive = async (select: (frame: ReturnType<typeof JSON.parse>) => boolean) => {
      for (;;) {
        const line = await frames.next();
        assert.equal(line.done, false, `Installed Pi stopped before RPC completed: ${stderr}`);
        const frame = JSON.parse(line.value[0]);
        assert.notEqual(frame.type, "extension_error", JSON.stringify(frame));
        if (select(frame)) return frame;
      }
    };
    let sequence = 0;
    const rpc = async (type: string, fields: object = {}, observe?: (frame: ReturnType<typeof JSON.parse>) => void) => {
      const id = `expose-${++sequence}`;
      child.stdin.write(`${JSON.stringify({ type, id, ...fields })}\n`);
      const frame = await receive(frame => { observe?.(frame); return frame.type === "response" && frame.id === id; });
      assert.equal(frame.success, true, JSON.stringify(frame));
      return frame.data;
    };
    return { rpc, async settled() { assert.equal((await receive(frame => frame.type === "agent_settled")).aborted, false); }, async close() {
      await frames.return?.();
      lines.close();
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
      try { assert.deepEqual(await closed, [0, null], stderr); } finally { clearTimeout(kill); }
    } };
  }
  let pi = start();
  const declared = (index: number) => f.requests[index].payload.tools?.map(tool => tool.function.name) ?? [];
  const command = async (message: string, statusKey?: string) => {
    let status: string | undefined;
    const reply = await pi.rpc("prompt", { message }, frame => {
      if (statusKey && frame.type === "extension_ui_request" && frame.statusKey === statusKey) status = frame.statusText;
    });
    assert.equal(reply.disposition, "handled");
    if (statusKey) assert.notEqual(status, undefined, `missing ${statusKey} for ${message}`);
    return status ?? "";
  };
  try {
    const { rpc } = pi;
    assert.equal((await rpc("prompt", { message: "Trace first declaration" })).disposition, "started");
    const first = await f.provider(0, "Trace first declaration");
    assert.ok(declared(0).includes(name), "Turn 1 outbound payload.tools declares the deferred tool");
    assert.ok(!declared(0).includes(excluded), "native --exclude-tools remains authoritative");
    first.reply([tool(name, {})]);
    const second = await f.provider(1, "fixture lookup result");
    assert.deepEqual(declared(1), declared(0), "native Turn 2 declaration set is unchanged");
    second.reply("Done tracing exposure.");
    await pi.settled();
    const system = (await rpc("get_messages")).messages.filter((message: { role: string }) => message.role === "system");
    assert.ok(system[0].toolsAdded?.some((tool: { name: string }) => tool.name === name));
    assert.deepEqual(system.slice(1).flatMap((message: { toolsAdded?: unknown[] }) => message.toolsAdded ?? []), []);

    const { sessionFile } = await rpc("get_state");
    assert.equal(typeof sessionFile, "string");
    const rails = () => {
      const entry = SessionManager.open(sessionFile).getBranch().findLast(e =>
        e.type === "custom" && e.customType === "larva-tool-baseline");
      assert.ok(entry?.type === "custom" && isRecord(entry.data));
      const { baseline, visible } = entry.data;
      assert.ok(Array.isArray(baseline) && Array.isArray(visible));
      return { baseline, visible };
    };
    assert.ok(rails().visible.includes(name));
    assert.ok(!rails().baseline.includes(name));
    if (search) {
      await command("/larva-persona worker");
      assert.ok(!rails().visible.includes(name));
      let next = 2;
      if (transition === "search after persisted removal") {
        assert.equal((await rpc("prompt", { message: "Persist the tool removal" })).disposition, "started");
        const removal = await f.provider(next++, "Persist the tool removal");
        assert.ok(!declared(next - 1).includes(name));
        removal.reply("Tool removed.");
        await pi.settled();
      }
      const recordedRemoval = () => SessionManager.open(sessionFile).getBranch().some(e =>
        e.type === "message" && e.message.role === "system" && e.message.toolsRemoved?.some(tool => tool.name === name));
      assert.equal(recordedRemoval(), transition === "search after persisted removal");
      await pi.close();
      await writeFile(registration, "register-on-search");
      pi = start(sessionFile);
      assert.equal((await pi.rpc("prompt", { message: "Search for the disconnected tool" })).disposition, "started");
      const beforeSearch = await f.provider(next, "Search for the disconnected tool");
      assert.equal(beforeSearch.payload.model, "worker");
      assert.ok(declared(next).includes("tool_search"), "native tool_search is declared");
      assert.ok(!declared(next++).includes(name));
      assert.ok(!rails().baseline.includes(name));
      beforeSearch.reply([tool("tool_search", { query: name, limit: 1 })]);
      const afterSearch = await f.provider(next, `- ${name}: Fixture tool`);
      assert.ok(rails().baseline.includes(name), "tool_search activation becomes manual baseline");
      assert.ok(rails().visible.includes(name), "tool_search activation remains visible");
      assert.ok(declared(next++).includes(name), "tool_search activation reaches the next outbound request");
      afterSearch.reply("Discovered the tool.");
      await pi.settled();

      await pi.close();
      await writeFile(registration, "registered");
      pi = start(sessionFile);
      assert.equal((await pi.rpc("prompt", { message: "Resume the searched tool" })).disposition, "started");
      const resumed = await f.provider(next, "Resume the searched tool");
      assert.ok(rails().baseline.includes(name));
      assert.ok(rails().visible.includes(name));
      assert.ok(declared(next++).includes(name), "manual activation survives cold resume");
      resumed.reply("The tool is still available.");
      await pi.settled();
      assert.equal(f.requests.length, next);
      return;
    }
    if (transition === "double reload") {
      await writeFile(registration, "disconnected");
      await writeFile(f.personaFile("parent"), JSON.stringify(parent));
      for (let i = 0; i < 2; i++) {
        assert.equal(JSON.parse(await command("/reload", "larva-outcome")).action, "reload");
        assert.ok(!rails().visible.includes(name));
      }
      assert.equal(await command("/fixture-register", "fixture-replayed"), "true", "native Pi reactivated the pending tool");
    } else {
      await command("/larva-persona worker");
      assert.ok(!rails().visible.includes(name));
      const peer = JSON.parse(await command("/fixture-prompt", "fixture-prompt"));
      assert.equal(peer.status, "ok");
      assert.match(peer.systemPrompt, /E2E identity worker/);
      assert.ok(!peer.messages.some((message: { toolsAdded?: { name: string }[] }) =>
        message.toolsAdded?.some(tool => tool.name === name)), "peer response must not carry the old declaration");
      await pi.close();
      await writeFile(registration, "registered");
      pi = start(sessionFile);
    }
    assert.equal((await pi.rpc("prompt", { message: "Trace persona without exposure" })).disposition, "started");
    const third = await f.provider(2, "Trace persona without exposure");
    assert.equal(third.payload.model, transition === "double reload" ? "parent" : "worker");
    assert.ok(!declared(2).includes(name), "withdrawn tool must not reach the actual payload");
    assert.ok(!rails().baseline.includes(name));
    third.reply("Done tracing withdrawal.");
    await pi.settled();
    assert.equal(f.requests.length, 3);
  } finally { await pi.close(); }
}, { modelsOnly: true }));

test("Pi RPC transports dismissed and closed outcomes under larva-outcome", { timeout: 15_000 }, () => fixture(async f => {
  const extension = join(f.host, "rpc-outcomes.mjs");
  const reporter = fileURLToPath(new URL("../../src/surfaces/pi-commands.ts", import.meta.url));
  // RPC commands do not open TUI overlays. Exercise the production outcome
  // reporter in a real RPC host; the interactive exits are covered in the TUI suite.
  await build({ stdin: { resolveDir: dirname(reporter), contents: `import { reportPiOutcome } from ${JSON.stringify(reporter)};
    export default pi => pi.registerCommand('fixture-exit', { handler: (status, ctx) => {
      reportPiOutcome(ctx, status === 'dismissed' ? 'larva-persona' : 'larva-subagent', { status });
    } });` }, platform: "node", bundle: true, format: "esm", external: ["@earendil-works/pi-tui"], outfile: extension });
  const pi = f.pi(["-e", extension]);
  for (const [status, action] of [["dismissed", "larva-persona"], ["closed", "larva-subagent"]]) {
    const from = await pi.prompt(`/fixture-exit ${status}`, "handled");
    const event = await pi.frame(from, "extension_ui_request", e => e.method === "setStatus" && e.statusKey === "larva-outcome"
      && JSON.parse(e.statusText).action === action);
    assert.deepEqual(JSON.parse(event.statusText), { action, data: { status } });
  }
  assert.equal(f.requests.length, 0);
}));

test("Pi RPC preserves a terminal 0ms snapshot callback and substitutes only the resumed epoch after reload", { timeout: 25_000 }, () => fixture(async f => {
  const driver = join(f.cwd, "observe-fleet.mjs");
  await writeFile(driver, `export default pi => {
    let ui;
    pi.on('session_start', (_, ctx) => { ui = ctx.ui; });
    pi.events.on('larva:runtime-state-changed:v1', state => ui?.setStatus('fixture-pending', String(state.subagents.pendingResultCallbacks)));
  };`);
  const pi = f.pi(["-e", driver, "--larva-persona", "parent"]);
  const spawn = "larva_subagent", wait = "larva_subagent_wait";
  const launch = async (task: string, task_id?: string) => {
    const req = f.requests.length;
    const from = await pi.prompt(`Parent launches ${task}`);
    (await f.provider(req, `Parent launches ${task}`)).reply([tool(spawn, { persona_id: "worker", task, ...(task_id && { task_id }) })]);
    const receipt = await pi.toolResult(from, spawn);
    assert.equal(receipt.status, "accepted");
    const worker = await f.provider(req + 1, task);
    const parent = await f.provider(req, '"status":"accepted"');
    return { from, req, receipt, worker, parent };
  };
  const first = await launch("epoch one fixture");
  const { task_id, run_epoch } = first.receipt;
  first.worker.reply("Epoch one terminal text");
  await pi.frame(first.from, "extension_ui_request", e => e.statusKey === "fixture-pending" && e.statusText === "1");
  first.parent.reply([tool(wait, { task_ids: [task_id], timeout_ms: 0 })]);
  const checkWait = async (from: number, epoch: string, text: string) => {
    const { result } = await pi.frame(from, "tool_execution_end", e => e.toolName === wait);
    const wire = JSON.parse(result.content[0].text);
    assert.deepEqual([wire.ready, wire.timed_out, wire.runs.map((r: typeof first.receipt) => [r.task_id, r.run_epoch, r.output_state, r.result_text])],
      [true, false, [[task_id, epoch, "inline", text]]]);
    return result.content[0];
  };
  const snapshot = await checkWait(first.from, run_epoch, "Epoch one terminal text");
  const push = await f.provider(first.req, "Epoch one terminal text");
  assert.equal(push.payload.model, "parent");
  const messages = push.payload.messages.map(message => JSON.stringify(message.content));
  assert.equal(messages.filter(message => message.includes("Epoch one terminal text")).length, 2, "snapshot and still-required callback");
  push.reply("Parent consumed callback and snapshot");
  await pi.settled(first.from);
  assert.deepEqual(await pi.reload(), identity("parent", "confirm"));

  const second = await launch("epoch two fixture", task_id);
  assert.equal(second.receipt.task_id, task_id);
  assert.notEqual(second.receipt.run_epoch, run_epoch);
  second.parent.reply([tool(wait, { task_ids: [task_id], timeout_ms: 5_000 })]);
  await pi.frame(second.from, "tool_execution_update", e => e.toolName === wait);
  second.worker.reply("Epoch two terminal text");
  const settled = await checkWait(second.from, second.receipt.run_epoch, "Epoch two terminal text");
  const follow = await f.provider(second.req, "Epoch two terminal text");
  assert.equal(follow.last, settled.text);
  follow.reply("Parent consumed resumed result without callback");
  await pi.settled(second.from);
  assert.equal(f.requests.filter(r => r.payload.model === "parent").length, 6);
  const { sessionFile } = await pi.rpc("get_state");
  const branch = SessionManager.open(sessionFile).getBranch();
  assert.deepEqual(branch.flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === wait
    ? entry.message.content : []), [snapshot, settled]);
  assert.deepEqual(branch.flatMap(entry => entry.type === "custom_message" && entry.customType === "larva-subagent-result"
    ? [entry.details].map(details => {
      assert.ok(isRecord(details));
      return [details.callback_id, details.task_id, details.result_text];
    }) : []), [[run_epoch, task_id, "Epoch one terminal text"]]);
}));

test("Pi RPC wakes an idle parent for a notice and retains exactly one delivery across reload", { timeout: 25_000 }, () => fixture(async f => {
  const driver = join(f.cwd, "observe-terminal.mjs");
  await writeFile(driver, `export default pi => {
    let ui;
    pi.on('session_start', (_, ctx) => { ui = ctx.ui; });
    pi.events.on('larva:runtime-state-changed:v1', state => ui?.setStatus('fixture-pending', String(state.subagents.pendingResultCallbacks)));
  };`);
  const pi = f.pi(["-e", driver, "--larva-persona", "parent"]);
  const spawn = "larva_subagent", uplink = "larva-subagent-uplink";
  const from = await pi.prompt("Launch an idle notice sender");
  (await f.provider(0, "Launch an idle notice sender")).reply([tool(spawn, { persona_id: "worker", task: "Send an idle notice" })]);
  const receipt = await pi.toolResult(from, spawn);
  (await f.provider(1, '"status":"accepted"')).reply("Parent is idle now");
  await pi.settled(from);
  const worker = await f.provider(1, "Send an idle notice");
  const start = f.requests.length, wake = pi.frames.length;
  worker.reply([tool("larva_parent", { mode: "notify", message: "Idle notice\n````text\npassword=fixture-secret" })]);
  const continued = await f.provider(start, '"status":"emitted"');
  assert.equal(continued.payload.model, "worker");
  const consuming = await f.provider(start, "Continue with the recorded Larva subagent result, question, or notice.");
  assert.equal(consuming.payload.model, "parent");
  const { message } = await pi.frame(wake, "message_end", e => e.message?.customType === uplink);
  assert.deepEqual([message.details.task_id, message.details.run_epoch, message.details.persona_id, message.details.mode],
    [receipt.task_id, receipt.run_epoch, "worker", "notify"]);
  assert.match(message.content, /Larva subagent notice \(no reply required\)[^\n]*runtime event\/data/);
  assert.ok(message.content.endsWith("\n`````text\nIdle notice\n````text\n[REDACTED]\n`````"));
  assert.equal(consuming.payload.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes("Idle notice")).length, 1);
  const terminal = f.requests.length;
  continued.reply("Notice sender completed without a reply");
  // Queue terminal settlement before the parent's notice turn ends. The same
  // boundary must retire the notice receipt and deliver the independent result.
  await pi.frame(wake, "extension_ui_request", e => e.statusKey === "fixture-pending" && e.statusText === "1");
  consuming.reply("Parent observed the notice");
  const completing = await f.provider(terminal, "Notice sender completed without a reply");
  assert.equal(JSON.stringify(completing.payload.messages).split("Idle notice").length, 2);
  completing.reply("Parent observed the terminal result");
  await pi.settled(wake);
  assert.deepEqual(await pi.reload(), identity("parent", "confirm"));
  const { sessionFile } = await pi.rpc("get_state");
  const notices = SessionManager.open(sessionFile).getBranch().flatMap(e => e.type === "custom_message" && e.customType === uplink ? [e.details] : []);
  assert.deepEqual(notices, [message.details]);
  assert.equal((await pi.rpc("get_messages")).messages.filter((e: any) => e.customType === uplink).length, 1);
}));

test("Pi RPC stages a notice burst during a positive wait and only an ask interrupts it", { timeout: 25_000 }, () => fixture(async f => {
  const pi = f.pi(["--larva-persona", "parent"]);
  const spawn = "larva_subagent", wait = "larva_subagent_wait", send = "larva_subagent_send";
  const from = await pi.prompt("Launch wait target and question sibling");
  (await f.provider(0, "Launch wait target and question sibling")).reply(["Hold target open", "Ask outside the wait"].map(task =>
    tool(spawn, { persona_id: "worker", task })));
  const target = await f.provider(1, "Hold target open"), sibling = await f.provider(1, "Ask outside the wait");
  const parent = await f.provider(1, '"status":"accepted"');
  const receipts = parent.payload.messages.filter(m => m.role === "tool").map(m => JSON.parse(String(m.content)));
  assert.equal(receipts.length, 2);
  const [a, b] = receipts;
  assert.notEqual(a.task_id, b.task_id);
  const task_ids = [a.task_id];
  parent.reply([tool(wait, { task_ids, timeout_ms: 60_000 })]);
  await pi.frame(from, "tool_execution_update", e => e.toolName === wait);
  const parentTool = "larva_parent", noticeTexts = ["Burst first\n```\npassword=fixture-secret", "Burst second"];
  const burst = f.requests.length;
  sibling.reply(noticeTexts.map(message => tool(parentTool, { mode: "notify", message })));
  const continued = await f.provider(burst, '"status":"emitted"');
  assert.equal(continued.payload.model, "worker");
  assert.ok(!pi.frames.slice(from).some(e => e.type === "tool_execution_end" && e.toolName === wait));
  assert.deepEqual(f.requests.slice(burst).map(r => r.payload.model), ["worker"]);
  const question = "Which isolated fixture should I use?";
  continued.reply([tool(parentTool, { mode: "ask", message: question })]);
  const { result } = await pi.frame(from, "tool_execution_end", e => e.toolName === wait, 5_000);
  const wire = JSON.parse(result.content[0].text);
  assert.deepEqual([wire.ready, wire.timed_out, wire.runs.map((r: typeof a) => [r.task_id, r.run_epoch, r.status])],
    [false, false, [[a.task_id, a.run_epoch, "running"]]]);
  const { ask_unblock } = wire;
  assert.deepEqual([ask_unblock.task_id, ask_unblock.run_epoch, ask_unblock.pending_input.message], [b.task_id, b.run_epoch, question]);
  const next = await f.provider(3, question);
  assert.equal(next.payload.model, "parent");
  assert.ok(next.payload.messages.some(m => m.content === result.content[0].text));
  const request = JSON.stringify(next.payload.messages);
  assert.match(request, /````text\\nBurst first\\n```\\n\[REDACTED\]\\n````/);
  for (const text of ["Burst first", "Burst second"]) assert.equal(request.split(text).length, 2);
  assert.equal(next.payload.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes(question)).length, 1);
  assert.ok(!request.includes("fixture-secret"));
  assert.deepEqual(f.requests.slice(burst).map(r => r.payload.model), ["worker", "parent"]);
  next.reply([tool(send, { task_id: b.task_id, expected_run_epoch: b.run_epoch, message: "Use the smaller fixture" })]);
  const answered = await f.provider(3, "Use the smaller fixture");
  assert.equal(answered.payload.model, "worker");
  const afterSend = await f.provider(3, '"status":"started"');
  afterSend.reply([tool(wait, { task_ids: [a.task_id, b.task_id], timeout_ms: 5_000 })]);
  await pi.frame(from, "tool_execution_update", e => e.toolName === wait && e.partialResult?.details?.runs.length === 2);
  target.reply("Target result after ask");
  answered.reply("Sibling result after answer");
  const final = await f.provider(4, "Sibling result after answer");
  assert.deepEqual(JSON.parse(final.last).runs.map((r: typeof a) => [r.task_id, r.result_text]),
    [[a.task_id, "Target result after ask"], [b.task_id, "Sibling result after answer"]]);
  final.reply("Both results consumed");
  await pi.settled(from);
  const { sessionFile } = await pi.rpc("get_state");
  const branch = SessionManager.open(sessionFile).getBranch();
  const uplinks = branch.flatMap(entry => entry.type === "custom_message" && entry.customType === "larva-subagent-uplink" && isRecord(entry.details)
    ? [entry.details] : []);
  assert.equal(uplinks.length, 3);
  assert.ok(uplinks.every(row => row.run_epoch === b.run_epoch));
  assert.deepEqual(new Set(uplinks.filter(row => row.mode === "notify").map(row => row.message)),
    new Set(["Burst first\n```\n[REDACTED]", noticeTexts[1]]));
  assert.deepEqual([uplinks[2].mode, uplinks[2].uplink_id, uplinks[2].message], ["ask", ask_unblock.pending_input.uplink_id, question]);
  assert.equal(new Set(uplinks.map(row => row.callback_id)).size, 3);
  assert.ok(!branch.some(entry => entry.type === "custom_message" && entry.customType === "larva-subagent-result"));
}));

test("Pi RPC preserves a positive wait callback when the consuming assistant turn aborts", { timeout: 20_000 }, () => fixture(async f => {
  const pi = f.pi(["--larva-persona", "parent"]);
  const spawn = "larva_subagent", wait = "larva_subagent_wait", output = "Unconsumed wait evidence";
  const from = await pi.prompt("Wait and abort the first consuming turn");
  (await f.provider(0, "Wait and abort the first consuming turn")).reply([tool(spawn, { persona_id: "worker", task: "Return the abort fixture" })]);
  const { task_id, run_epoch } = await pi.toolResult(from, spawn);
  (await f.provider(1, '"status":"accepted"')).reply([tool(wait, { task_ids: [task_id], timeout_ms: 5_000 })]);
  await pi.frame(from, "tool_execution_update", e => e.toolName === wait);
  (await f.provider(1, "Return the abort fixture")).reply(output);
  const first = await f.provider(2, output);
  assert.equal(first.payload.model, "parent");
  assert.deepEqual(JSON.parse(first.last).runs.map((r: { run_epoch: string; result_text: string }) => [r.run_epoch, r.result_text]), [[run_epoch, output]]);
  await pi.rpc("abort");
  assert.equal((await pi.frame(from, "agent_settled")).aborted, true);
  await first.waitClosed();
  const retry = await f.provider(f.requests.indexOf(first) + 1, "Continue with the recorded Larva subagent result");
  assert.equal(retry.payload.model, "parent");
  assert.ok(retry.payload.messages.some(m => JSON.stringify(m.content).includes(`\\n${output}\\n`)));
  const callback = await pi.frame(from, "message_end", e => e.message?.customType === "larva-subagent-result");
  retry.reply("Callback consumed after the aborted turn");
  await pi.settled(pi.frames.indexOf(callback));
  const { sessionFile } = await pi.rpc("get_state");
  const branch = SessionManager.open(sessionFile).getBranch();
  const waitIndex = branch.findIndex(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === wait);
  const callbackIndex = branch.findIndex(entry => entry.type === "custom_message" && entry.customType === "larva-subagent-result"
    && isRecord(entry.details) && entry.details.callback_id === run_epoch && entry.details.result_text === output);
  assert.ok(waitIndex !== -1 && callbackIndex > waitIndex);
  assert.ok(branch.slice(waitIndex + 1, callbackIndex).every(entry => entry.type !== "message" || entry.message.role !== "assistant"
    || entry.message.stopReason === "aborted"));
}));

const observeFleet = `
  let ui;
  const report = state => ui?.setStatus('fixture-fleet', JSON.stringify(state.subagents));
  pi.on('session_start', (_, ctx) => { ui = ctx.ui; });
  pi.events.on('larva:runtime-state-changed:v1', report);
  pi.on('agent_before_settle', () => pi.events.emit('larva:get-runtime-state:v1', {
    reply: state => ui.setStatus('fixture-preview', String(state.subagents.inFlightTotal)),
  }));
  pi.on('agent_settled', () => pi.events.emit('larva:get-runtime-state:v1', { reply: report }));`;

const userTexts = (messages: { role: string; content: unknown }[]) => messages.filter(m => m.role === "user")
  .flatMap(m => Array.isArray(m.content) ? m.content.flatMap(p => p.type === "text" ? [p.text] : []) : [m.content]);

test("Pi RPC settles text-block callbacks projected before Larva without replay on reload", { timeout: 25_000 }, () => fixture(async f => {
  const provider = join(dirname(f.modelCatalog), "provider.mjs"), original = join(dirname(f.modelCatalog), "original.mjs");
  await rename(provider, original);
  await f.config({ subagent: { extension_sources: [original] } });
  // The fixture loads its provider extension before the packaged Larva extension.
  await writeFile(provider, `import register from './original.mjs';
    export default pi => {
      register(pi);
      ${observeFleet}
      pi.on('context_with_system', ({ messages }) => ({ messages: messages.map(m =>
        m.role === 'custom' && ['larva-subagent-uplink', 'larva-subagent-result'].includes(m.customType) && typeof m.content === 'string'
          ? { ...m, content: [{ type: 'text', text: m.content }] } : m) }));
    };`);
  const pi = f.pi(["--larva-persona", "parent"]);
  const counts = () => {
    const { pendingCallbacks, inFlightTotal } = JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText);
    return [pendingCallbacks, inFlightTotal];
  };
  const spawn = "larva_subagent", send = "larva_subagent_send", parentTool = "larva_parent";
  const notice = "Text-block notice", question = "Text-block question?", output = "Text-block terminal result";
  const answer = "Use the smaller fixture", callbacks: string[] = [];
  const from = await pi.prompt("Launch a text-block callback sender");
  (await f.provider(0, "Launch a text-block callback sender")).reply([tool(spawn, { persona_id: "worker", task: "Exercise text-block callbacks" })]);
  const { task_id, run_epoch } = await pi.toolResult(from, spawn);
  (await f.provider(1, '"status":"accepted"')).reply("Parent is idle");
  await pi.settled(from);
  let worker = await f.provider(1, "Exercise text-block callbacks");
  const consume = async (requests: number, frames: number, customType: string, mode?: string) => {
    const wake = await f.provider(requests, "Continue with the recorded Larva subagent result");
    const { message } = await pi.frame(frames, "message_end", e => e.message?.customType === customType);
    assert.deepEqual([message.details.task_id, message.details.run_epoch, message.details.mode], [task_id, run_epoch, mode]);
    assert.deepEqual(userTexts(wake.payload.messages).filter(text => text === message.content), [message.content]);
    assert.equal(typeof message.details.callback_id, "string");
    callbacks.push(message.details.callback_id);
    wake.reply("Callback consumed");
    await pi.settled(frames);
    assert.deepEqual(counts(), [0, mode ? 1 : 0]);
  };
  let requests = f.requests.length, frames = pi.frames.length;
  worker.reply([tool(parentTool, { mode: "notify", message: notice })]);
  worker = await f.provider(requests, '"status":"emitted"');
  await consume(requests, frames, "larva-subagent-uplink", "notify");

  requests = f.requests.length; frames = pi.frames.length;
  worker.reply([tool(parentTool, { mode: "ask", message: question })]);
  await consume(requests, frames, "larva-subagent-uplink", "ask");

  requests = f.requests.length; frames = await pi.prompt("Answer the child question");
  (await f.provider(requests, "Answer the child question")).reply([tool(send, { task_id, expected_run_epoch: run_epoch, message: answer })]);
  worker = await f.provider(requests, answer);
  (await f.provider(requests, '"status":"started"')).reply("Parent is idle again");
  await pi.settled(frames);
  requests = f.requests.length; frames = pi.frames.length;
  worker.reply(output);
  await consume(requests, frames, "larva-subagent-result");

  const { sessionFile } = await pi.rpc("get_state");
  requests = f.requests.length; frames = pi.frames.length;
  assert.deepEqual(await pi.reload(), identity("parent", "confirm"));
  assert.deepEqual(await pi.rpc("get_state").then(s => [s.sessionFile, s.isStreaming]), [sessionFile, false]);
  assert.deepEqual(counts(), [0, 0]);
  assert.equal(f.requests.length, requests, "a settled callback must not trigger a request on reload");
  assert.ok(!pi.frames.slice(frames).some(e => e.type === "agent_start"));
  const branch = SessionManager.open(sessionFile).getBranch();
  assert.equal(new Set(callbacks).size, 3);
  assert.deepEqual(branch.flatMap(e => e.type === "custom_message" && isRecord(e.details) && typeof e.details.callback_id === "string"
    ? [e.details.callback_id] : []), callbacks);
  assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
}));

for (const variant of ["omitted", "text + text", "text + image"] as const) {
  test(`Pi RPC keeps a notice pending until an exact request: ${variant}`, { timeout: 20_000 }, () => fixture(async f => {
    const provider = join(dirname(f.modelCatalog), "provider.mjs"), original = join(dirname(f.modelCatalog), "original.mjs");
    await rename(provider, original);
    await f.config({ subagent: { extension_sources: [original] } });
    const notice = "Notice without an exact first carrier", wake = "Continue with the recorded Larva subagent result";
    const extra = variant === "omitted" ? undefined : variant === "text + text" ? { type: "text", text: "Another block" }
      : { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2cAAAAASUVORK5CYII=" } };
    // The fixture provider's hook runs before Larva inspects the serialized request.
    await writeFile(provider, `import register from './original.mjs';
      export default pi => {
        register(pi);
        ${observeFleet}
        pi.on('before_provider_request', ({ payload }) => {
          const has = text => m => m.role === 'user' && JSON.stringify(m.content).includes(text);
          if (payload.messages.filter(has('${wake}')).length !== 1) return;
          const extra = ${JSON.stringify(extra)};
          return { ...payload, messages: payload.messages.flatMap(m => {
            if (!has('${notice}')(m)) return [m];
            if (!extra) return [];
            const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
            return [{ ...m, content: [...parts, extra] }];
          }) };
        });
      };`);
    const pi = f.pi(["--larva-persona", "parent"]);
    const counts = () => JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText);
    const from = await pi.prompt("Launch a notice sender");
    (await f.provider(0, "Launch a notice sender")).reply([tool("larva_subagent", { persona_id: "worker", task: "Notify the idle parent" })]);
    const { run_epoch } = await pi.toolResult(from, "larva_subagent");
    (await f.provider(1, '"status":"accepted"')).reply("Root is idle");
    await pi.settled(from);
    const start = pi.frames.length;
    (await f.provider(1, "Notify the idle parent")).reply([tool("larva_parent", { mode: "notify", message: notice })]);
    const worker = await f.provider(3, '"status":"emitted"');
    const filtered = await f.provider(3, wake);
    const { message } = await pi.frame(start, "message_end", e => e.message?.customType === "larva-subagent-uplink");
    assert.deepEqual([message.details.run_epoch, message.details.message], [run_epoch, notice]);
    const carriers = filtered.payload.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes(notice));
    assert.deepEqual(carriers.map(m => m.content), extra ? [[{ type: "text", text: message.content }, extra]] : []);
    filtered.reply("Parent finished the first wake");
    await pi.settled(start);
    assert.deepEqual([counts().pendingCallbacks, counts().pendingResultCallbacks, counts().inFlightTotal], [1, 0, 1]);
    assert.equal(f.requests.length, 5, "a persistent filter must not spin the idle parent");
    const reloading = pi.frames.length;
    assert.deepEqual(await pi.reload(), identity("parent", "confirm"));
    const retry = await f.provider(5, wake);
    assert.deepEqual(userTexts(retry.payload.messages).filter(t => t.includes(notice)), [message.content]);
    retry.reply("Now I received the notice");
    await pi.settled(reloading);
    assert.deepEqual([counts().pendingCallbacks, counts().inFlightTotal], [0, 1]);
    const ending = pi.frames.length;
    worker.reply("Worker finished");
    (await f.provider(6, wake)).reply("Consumed the terminal result");
    await pi.settled(ending);
    assert.deepEqual([counts().pendingCallbacks, counts().inFlightTotal], [0, 0]);
    const branch = SessionManager.open((await pi.rpc("get_state")).sessionFile).getBranch();
    assert.deepEqual(branch.flatMap(e => e.type === "custom_message" && e.customType === "larva-subagent-uplink" ? [e.details] : []), [message.details]);
    assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
  }));
}

test("Pi RPC consumes representation-only persisted notice and result edits exactly once across reload", { timeout: 20_000 }, () => fixture(async f => {
  const driver = join(f.cwd, "edit-callbacks.mjs");
  const uplink = "larva-subagent-uplink", result = "larva-subagent-result";
  await writeFile(driver, `export default pi => {
    ${observeFleet}
    let edited = false;
    const isCallback = e => e.type === 'custom_message' && (e.customType === '${uplink}' || e.customType === '${result}');
    pi.on('turn_end', event => {
      if (!edited && event.entries.some(isCallback)) return { continue: false };
    });
    pi.on('agent_before_settle', (event, ctx) => {
      if (edited) return;
      const targets = ctx.sessionManager.getBranch().filter(isCallback);
      if (!targets.length) return;
      edited = true;
      return { entries: [...event.entries, ...targets.map(e => ({ type: 'context_edit', targetId: e.id,
        replacement: { content: [{ type: 'text', text: e.content }] } }))], continue: true };
    });
  };`);
  const pi = f.pi(["-e", driver, "--larva-persona", "parent"]);
  const counts = () => JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText);
  const spawn = "larva_subagent", notice = "Persisted exact notice", output = "Persisted exact result";
  const from = await pi.prompt("Launch a worker with two callback obligations");
  (await f.provider(0, "Launch a worker with two callback obligations")).reply([tool(spawn, { persona_id: "worker", task: "Notify and complete" })]);
  const { task_id, run_epoch } = await pi.toolResult(from, spawn);
  const parent = await f.provider(1, '"status":"accepted"');
  (await f.provider(1, "Notify and complete")).reply([tool("larva_parent", { mode: "notify", message: notice })]);
  (await f.provider(3, '"status":"emitted"')).reply(output);
  await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-fleet" && JSON.parse(e.statusText).pendingCallbacks === 2);
  parent.reply("Parent reaches the callback boundary");
  const consuming = await f.provider(4, output);
  assert.equal(consuming.payload.model, "parent");
  const { sessionFile } = await pi.rpc("get_state");
  const selected = () => SessionManager.open(sessionFile).getBranch();
  const callbacks = (branch: ReturnType<typeof selected>) => branch.flatMap(e =>
    e.type === "custom_message" && (e.customType === uplink || e.customType === result) ? [e] : []);
  const branch = selected(), rows = callbacks(branch), ids = new Set<string>();
  assert.equal(rows.length, 2);
  for (const [customType, text] of [[uplink, notice], [result, output]]) {
    const row = rows.find(e => e.customType === customType);
    assert.ok(row && isRecord(row.details) && typeof row.content === "string" && row.content.includes(text));
    assert.deepEqual([row.details.task_id, row.details.run_epoch], [task_id, run_epoch]);
    assert.ok(typeof row.details.callback_id === "string");
    ids.add(row.details.callback_id);
    assert.deepEqual(branch.flatMap(e => e.type === "context_edit" && e.targetId === row.id ? [e.replacement?.content] : []),
      [[{ type: "text", text: row.content }]]);
    assert.deepEqual(userTexts(consuming.payload.messages).filter(body => body === row.content), [row.content]);
  }
  assert.equal(ids.size, 2);
  consuming.reply("Parent consumed both exact callbacks");
  await pi.settled(from);
  assert.deepEqual([counts().pendingCallbacks, counts().inFlightTotal], [0, 0]);
  assert.equal(f.requests.length, 5, "one request consumes both edited callbacks");
  const reloadFrom = pi.frames.length;
  assert.deepEqual(await pi.reload(), identity("parent", "confirm"));
  assert.deepEqual(await pi.rpc("get_state").then(s => [s.sessionFile, s.isStreaming]), [sessionFile, false]);
  assert.deepEqual([counts().pendingCallbacks, counts().inFlightTotal], [0, 0]);
  assert.equal(f.requests.length, 5, "no callback request on reload");
  assert.ok(!pi.frames.slice(reloadFrom).some(e => e.type === "agent_start"));
  assert.deepEqual(callbacks(selected()), rows);
  assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
}));

for (const variant of ["paired", "swapped", "one collision"] as const) {
  test(`Pi RPC correlates reordered wait declarations: ${variant}`, { timeout: 20_000 }, () => fixture(async f => {
    const wait = "larva_subagent_wait", tasks = ["First dependency", "Second dependency"];
    const provider = join(dirname(f.modelCatalog), "provider.mjs"), original = join(dirname(f.modelCatalog), "original.mjs");
    await rename(provider, original);
    await f.config({ subagent: { extension_sources: [original] } });
    await writeFile(provider, `import register from './original.mjs';
      export default pi => {
        register(pi);
        ${observeFleet}
        pi.on('before_provider_request', ({ payload }) => {
          const rows = payload.messages;
          const turn = rows.find(m => m.tool_calls?.every(c => c.function.name === '${wait}') && m.tool_calls.length === 2);
          if (!turn) return;
          const results = turn.tool_calls.map(c => rows.find(m => m.role === 'tool' && m.tool_call_id === c.id));
          const calls = turn.tool_calls.toReversed().map((call, i) => ({ ...call, id: 'wire-' + i }));
          const slots = calls.map(({ id }, i) => ({ ...results[${variant === "swapped" ? "i" : "1 - i"}], tool_call_id: id }));
          if (${variant === "one collision"}) calls.push(calls[0]);
          return { ...payload, messages: rows.flatMap(m => m === turn ? [{ ...m, tool_calls: calls }, ...slots] : results.includes(m) ? [] : [m]) };
        });
      };`);
    const pi = f.pi(["--larva-persona", "parent"]);
    const total = () => JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText).inFlightTotal;
    const from = await pi.prompt("Launch two dependencies");
    (await f.provider(0, "Launch two dependencies")).reply(tasks.map(task => tool("larva_subagent", { persona_id: "worker", task })));
    const workers = await Promise.all(tasks.map(task => f.provider(1, task)));
    const parent = await f.provider(1, '"status":"accepted"');
    const runs = parent.payload.messages.filter(m => m.role === "tool").map(m => JSON.parse(String(m.content)));
    assert.equal(runs.length, 2);
    parent.reply(runs.map(r => tool(wait, { task_ids: [r.task_id], timeout_ms: 5000 })));
    for (const [i, worker] of workers.entries()) {
      await pi.frame(from, "tool_execution_update", e => e.toolName === wait && e.partialResult.details.runs[0].task_id === runs[i].task_id);
      worker.reply(`Terminal result ${i}`);
    }
    await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-fleet" && JSON.parse(e.statusText).pendingResultCallbacks === 2);
    const first = await f.provider(4, "Terminal result");
    const calls = first.payload.messages.flatMap(m => "tool_calls" in m && Array.isArray(m.tool_calls) ? m.tool_calls : [])
      .filter(c => c.function.name === wait);
    const slots = first.payload.messages.filter(m => "tool_call_id" in m && String(m.tool_call_id).startsWith("wire-"));
    assert.deepEqual(calls.map(c => [c.id, JSON.parse(c.function.arguments).task_ids]),
      (variant === "one collision" ? [1, 0, 1] : [1, 0]).map(i => [`wire-${1 - i}`, [runs[i].task_id]]));
    assert.deepEqual(slots.map(m => ["tool_call_id" in m && m.tool_call_id, JSON.parse(String(m.content)).runs[0].run_epoch]),
      (variant === "swapped" ? [0, 1] : [1, 0]).map((i, index) => [`wire-${index}`, runs[i].run_epoch]));
    assert.equal(total(), 2);
    first.reply("Consumed the two slots");
    const expected = (variant === "paired" ? [] : variant === "swapped" ? runs : runs.slice(1)).map(r => r.run_epoch).sort();
    if (expected.length) {
      const retry = await f.provider(5, "");
      const texts = userTexts(retry.payload.messages);
      assert.deepEqual(runs.filter(r => texts.some(t => t.includes(r.run_epoch))).map(r => r.run_epoch).sort(), expected);
      retry.reply("Consumed fallback callbacks");
    }
    await pi.settled(from);
    assert.equal(total(), 0);
    const branch = SessionManager.open((await pi.rpc("get_state")).sessionFile).getBranch();
    assert.deepEqual(branch.flatMap(e => e.type === "custom_message" && e.customType === "larva-subagent-result" && isRecord(e.details)
      ? [e.details.run_epoch] : []).sort(), expected);
    assert.equal(f.requests.length, expected.length ? 6 : 5);
    assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
  }));
}

test("Pi RPC settles a result on the first native cached Bedrock request", { timeout: 20_000 }, () => fixture(async f => {
  const model = "anthropic.claude-3-7-sonnet-20250219-v1:0";
  const server = createHttp2Server();
  const sessions = new Set<ServerHttp2Session>();
  server.on("session", session => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  const requests = on(server, "request", { signal: AbortSignal.timeout(15_000) });
  const codec = new EventStreamCodec(bytes => Buffer.from(bytes).toString(), text => Buffer.from(text));
  const next = async () => {
    const [req, res] = (await requests.next()).value ?? [];
    assert.ok(req instanceof Http2ServerRequest && res instanceof Http2ServerResponse);
    assert.deepEqual([req.method, decodeURIComponent(req.url)], ["POST", `/model/${model}/converse-stream`]);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages }: { messages: { role: string; content: unknown }[] } = JSON.parse(Buffer.concat(chunks).toString());
    return { messages, reply(answer: string | ReturnType<typeof tool>) {
      const send = (event: string, body: object) => res.write(codec.encode({ headers: {
        ":message-type": { type: "string", value: "event" }, ":event-type": { type: "string", value: event },
        ":content-type": { type: "string", value: "application/json" },
      }, body: Buffer.from(JSON.stringify(body)) }));
      res.writeHead(200, { "Content-Type": "application/vnd.amazon.eventstream" });
      send("messageStart", { role: "assistant" });
      if (typeof answer !== "string") send("contentBlockStart", { contentBlockIndex: 0,
        start: { toolUse: { toolUseId: "spawn", name: answer.name } } });
      send("contentBlockDelta", { contentBlockIndex: 0, delta: typeof answer === "string" ? { text: answer }
        : { toolUse: { input: JSON.stringify(answer.input) } } });
      send("contentBlockStop", { contentBlockIndex: 0 });
      send("messageStop", { stopReason: typeof answer === "string" ? "end_turn" : "tool_use" });
      send("metadata", { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, metrics: { latencyMs: 1 } });
      res.end();
    } };
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const catalog = JSON.parse(await readFile(f.modelCatalog, "utf8"));
    catalog.providers["amazon-bedrock"] = { ...catalog.providers.fixture, baseUrl: `http://127.0.0.1:${address.port}`,
      api: "bedrock-converse-stream", models: [{ ...catalog.providers.fixture.models[0], id: model, name: "Claude 3.7 Sonnet" }] };
    await writeFile(f.modelCatalog, JSON.stringify(catalog));
    const path = f.personaFile("parent");
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), model: `amazon-bedrock/${model}` }));
    const observer = join(f.cwd, "observe.mjs");
    await writeFile(observer, `export default pi => { ${observeFleet} };`);
    const pi = f.pi(["-e", observer, "--larva-persona", "parent"]);
    const task = "Produce the cached Bedrock callback", output = "Worker output for Bedrock";
    const from = await pi.prompt("Launch a worker before the cache point");
    (await next()).reply(tool("larva_subagent", { persona_id: "worker", task }));
    const { task_id, run_epoch } = await pi.toolResult(from, "larva_subagent");
    const parent = await next();
    (await f.provider(0, task)).reply(output);
    await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-fleet" && JSON.parse(e.statusText).pendingResultCallbacks === 1);
    parent.reply("Parent reaches the callback boundary");
    const consuming = await next();
    const { sessionFile } = await pi.rpc("get_state");
    const callback = SessionManager.open(sessionFile).getBranch().find(e => e.type === "custom_message" && e.customType === "larva-subagent-result");
    assert.ok(callback?.type === "custom_message" && isRecord(callback.details));
    assert.deepEqual([callback.details.task_id, callback.details.callback_id, callback.details.result_text], [task_id, run_epoch, output]);
    assert.deepEqual(consuming.messages.at(-1), { role: "user", content: [{ text: callback.content }, { cachePoint: { type: "default" } }] });
    consuming.reply("Consumed the cached callback");
    await pi.settled(from);
    const { pendingResultCallbacks, settling, inFlightTotal } = JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText);
    assert.deepEqual([pendingResultCallbacks, settling, inFlightTotal], [0, 0, 0]);
    assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
  } finally {
    await requests.return?.();
    for (const session of sessions) session.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, { modelsOnly: true }));

const longWaitId = `call_${"a".repeat(48)}`;
for (const [delivery, waitId, cross] of [["same-route wait", longWaitId, false], ["cross-API short wait", "call_abc", true],
    ["cross-API long wait", longWaitId, true], ["callback", undefined, false]] as const) {
  test(`Pi RPC pi-messages settles a single ${delivery} delivery`, { timeout: 20_000 }, () => fixture(async f => {
    let count = 0;
    const server = createServer((_, res) => { if (++count > 4) res.writeHead(400).end(); });
    const requests = on(server, "request", { signal: AbortSignal.timeout(15_000) });
    const next = async () => {
      const [req, res] = (await requests.next()).value ?? [];
      assert.ok(req instanceof IncomingMessage && res instanceof ServerResponse);
      assert.deepEqual([req.method, req.url], ["POST", "/messages"]);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { model, context }: { model: string; context: Context } = JSON.parse(Buffer.concat(chunks).toString());
      return { model, messages: context.messages, reply(answer: string | ToolCall) {
        const events: PiMessagesEvent[] = [{ type: "start" }];
        if (typeof answer === "string") events.push({ type: "text_start", contentIndex: 0 },
          { type: "text_delta", contentIndex: 0, delta: answer }, { type: "text_end", contentIndex: 0, content: answer });
        else events.push({ type: "toolcall_start", contentIndex: 0, id: answer.id, toolName: answer.name },
          { type: "toolcall_end", contentIndex: 0, toolCall: answer });
        events.push({ type: "done", reason: typeof answer === "string" ? "stop" : "toolUse", usage: {
          input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
        res.writeHead(200, { "Content-Type": "text/event-stream" }).end(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
      } };
    };
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const catalog = JSON.parse(await readFile(f.modelCatalog, "utf8"));
      if (waitId) {
        catalog.providers.openai = { ...catalog.providers.fixture };
        const path = f.personaFile("parent");
        await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), model: "router/auto" }));
      }
      Object.assign(catalog.providers.fixture, { api: "pi-messages", baseUrl: `http://127.0.0.1:${address.port}` });
      await writeFile(f.modelCatalog, JSON.stringify(catalog));
      // Route through Pi's real serializers; observe only Larva's public state bus.
      const observer = join(f.cwd, "observe.mjs");
      await writeFile(observer, `export default pi => {
        if (${!!waitId}) pi.registerVirtualModel({ provider: 'router', id: 'auto', name: 'Fixture router', thinkingLevels: ['off', 'low'],
          route({ messages }, ctx) {
            const replay = ${cross} && messages.some(m => m.role === 'toolResult' && m.toolName === 'larva_subagent_wait');
            return { model: ctx.modelRegistry.find(replay ? 'openai' : 'fixture', 'parent'), thinkingLevel: 'off' };
          } });
        pi.registerCommand('watch-fleet', { handler: (_, ctx) => {
          pi.events.on('larva:runtime-state-changed:v1', ({ subagents }) => ctx.ui.setStatus('fixture-fleet', JSON.stringify(subagents)));
        } });
      };`);
      const pi = f.pi(["-e", observer, "--larva-persona", "parent"]);
      await pi.prompt("/watch-fleet", "handled");
      const counts = () => JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText);
      const spawn = "larva_subagent", wait = "larva_subagent_wait", output = `Native ${delivery} output`;
      const from = await pi.prompt("Launch one worker");
      (await next()).reply({ type: "toolCall", id: "spawn", name: spawn, arguments: { persona_id: "worker", task: "Resolve dependency" } });
      const { task_id, run_epoch } = await pi.toolResult(from, spawn);
      const pair = [await next(), await next()];
      const parent = pair.find(r => r.model === "parent"), worker = pair.find(r => r.model === "worker");
      assert.ok(parent && worker);
      if (waitId) {
        parent.reply({ type: "toolCall", id: waitId, name: wait, arguments: { task_ids: [task_id], timeout_ms: 5000 } });
        await pi.frame(from, "tool_execution_update", e => e.toolName === wait);
      }
      worker.reply(output);
      await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-fleet" && JSON.parse(e.statusText).pendingResultCallbacks === 1);
      if (!waitId) parent.reply("Parent reaches the callback boundary");
      const follow = cross ? await f.provider(0, output) : await next();
      const { model, messages } = "payload" in follow ? follow.payload : follow;
      assert.equal(model, "parent");
      const copies = messages.filter(m => JSON.stringify(m.content).includes(output));
      assert.deepEqual(copies.map(m => m.role), [cross ? "tool" : waitId ? "toolResult" : "user"]);
      if (waitId) {
        const { result } = await pi.frame(from, "tool_execution_end", e => e.toolName === wait);
        const m = copies[0];
        if (cross) {
          const calls = messages.flatMap(m => "tool_calls" in m && Array.isArray(m.tool_calls) ? m.tool_calls : []);
          const wireId = waitId.slice(0, 40);
          assert.deepEqual(calls.filter(c => c.function.name === wait).map(c => c.id), [wireId]);
          assert.partialDeepStrictEqual(m, { tool_call_id: wireId, content: result.content[0].text });
        } else {
          assert.partialDeepStrictEqual(m, { toolCallId: waitId, toolName: wait, isError: false });
          assert.deepEqual(m.content, result.content);
        }
        const { ready, timed_out, runs } = JSON.parse(result.content[0].text);
        assert.deepEqual([ready, timed_out, runs[0].task_id, runs[0].run_epoch, runs[0].result_text], [true, false, task_id, run_epoch, output]);
      }
      assert.equal(counts().inFlightTotal, 1);
      follow.reply("Consumed the result");
      await pi.settled(from);
      assert.equal(counts().inFlightTotal, 0);
      const { sessionFile } = await pi.rpc("get_state");
      const branch = SessionManager.open(sessionFile).getBranch();
      assert.deepEqual(branch.flatMap(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === wait
        ? [e.message.toolCallId] : []), waitId ? [waitId] : []);
      const callbacks = branch.flatMap(e => {
        if (e.type !== "custom_message" || e.customType !== "larva-subagent-result") return [];
        assert.ok(isRecord(e.details));
        assert.deepEqual(userTexts(messages).filter(text => text === e.content), [e.content]);
        return [[e.details.task_id, e.details.callback_id, e.details.result_text]];
      });
      assert.deepEqual(callbacks, waitId ? [] : [[task_id, run_epoch, output]]);
      assert.equal(count + f.requests.length, 4, "one launch, one worker, one accepted receipt and one consuming request");
      assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
    } finally {
      await requests.return?.();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, { modelsOnly: true }));
}

for (const variant of ["context-edited-wait", "hook-edited-wait", "context-edited-callback", "hook-omitted-callback",
    "upstream-omitted-callback", "upstream-edited-callback", "upstream-multi-block-callback", "upstream-image-callback",
    "metadata-wait", "prediction-wait", "metadata-callback", "prediction-callback",
    "persisted-callback", "before-settle-abort", "callback-abort", "normal"] as const) {
  test(`Pi RPC verifies exact consumption at final settlement: ${variant}`, { timeout: 20_000 }, () => fixture(async f => {
    const driver = join(f.cwd, "delivery.mjs");
    const callback = variant.includes("callback"), abort = variant.includes("abort"), persisted = variant === "persisted-callback";
    const output = `Exact dependency output for ${variant}`;
    const replacement = "Provider received a replacement";
    const wait = "larva_subagent_wait", result = "larva-subagent-result";
    const field = variant.startsWith("metadata-") ? "metadata" : variant.startsWith("prediction-") ? "prediction" : undefined;
    const upstream = variant.startsWith("upstream-");
    const retainsText = variant === "upstream-multi-block-callback" || variant === "upstream-image-callback";
    if (field || upstream) {
      // The fixture loads its provider before Larva. Keep child registration
      // unchanged and install the request transform only in the parent.
      const provider = join(dirname(f.modelCatalog), "provider.mjs");
      const original = join(dirname(f.modelCatalog), "original.mjs");
      await rename(provider, original);
      await f.config({ subagent: { extension_sources: [original] } });
      const extraBlock = variant === "upstream-multi-block-callback" ? { type: "text", text: "Another block" }
        : variant === "upstream-image-callback" ? { type: "image", mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2cAAAAASUVORK5CYII=" } : undefined;
      await writeFile(provider, `import register from './original.mjs';
        export default pi => {
          register(pi);
          let masked = false;
          ${upstream ? `pi.on('context_with_system', ({ messages }) => {
            if (masked) return;
            const target = messages.find(m => m.role === 'custom' && m.customType === '${result}' && typeof m.content === 'string');
            if (!target) return;
            masked = true;
            const text = { type: 'text', text: ${retainsText ? "target.content" : JSON.stringify(replacement)} };
            const content = [text, ...${JSON.stringify(extraBlock ? [extraBlock] : [])}];
            return { messages: messages.flatMap(m => m !== target ? [m] : ${variant === "upstream-omitted-callback" ? "[]" : "[{ ...m, content }]"}) };
          });` : `pi.on('before_provider_request', ({ payload }) => {
            if (masked) return;
            const bodyOf = m => typeof m.content === 'string' ? m.content : m.content?.find(p => p.type === 'text')?.text;
            const target = payload.messages.find(m => m.role === '${callback ? "user" : "tool"}' && bodyOf(m)?.includes(${JSON.stringify(output)}));
            if (!target) return;
            // Leave the wait masked even on recovery: only the fallback callback can qualify.
            masked = ${callback};
            return { ...payload, ${field}: { ${field === "prediction" ? "type: 'content'," : ""} content: bodyOf(target) },
              messages: payload.messages.map(m => m === target ? { ...m, content: '${replacement}' } : m) };
          });`}
        };`);
    }
    await writeFile(driver, `export default pi => {
      ${observeFleet}
      let edited = false;
      const variant = ${JSON.stringify(variant)};
      if (variant === 'context-edited-wait') pi.on('turn_end', event => {
        const index = event.toolResults.findIndex(m => m.toolName === '${wait}');
        if (index >= 0) return { entries: [...event.entries, { type: 'context_edit', targetId: event.toolResultEntryIds[index],
          replacement: { content: '${replacement}' } }] };
      });
      if (variant === 'persisted-callback') {
        pi.on('turn_end', event => {
          if (!edited && event.entries.some(e => e.customType === '${result}')) return { continue: false };
        });
        pi.on('agent_before_settle', (event, ctx) => {
          const target = ctx.sessionManager.getBranch().find(e => e.customType === '${result}');
          if (!target || edited) return;
          edited = true;
          return { entries: [...event.entries, { type: 'context_edit', targetId: target.id, replacement: { content: '${replacement}' } }], continue: true };
        });
      }
      if (variant === 'context-edited-callback' || variant.startsWith('hook-')) {
        pi.on(variant === 'context-edited-callback' ? 'context' : 'context_with_system', ({ messages }) => {
          if (edited) return;
          const target = messages.find(m => ${callback ? `m.customType === '${result}'` : `m.toolName === '${wait}'`});
          if (!target) return;
          edited = true;
          return { messages: messages.flatMap(m => m !== target ? [m] : variant === 'hook-omitted-callback' ? [] :
            [{ ...m, content: [{ type: 'text', text: '${replacement}' }] }]) };
        });
      }
      if (variant.includes('abort')) pi.on('agent_before_settle', (_, ctx) => {
        if (!edited) { edited = true; ctx.abort(); }
      });
    };`);
    const pi = f.pi(["-e", driver, "--larva-persona", "parent"]);
    const from = await pi.prompt("Verify native settlement evidence");
    const counts = () => JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText);
    (await f.provider(0, "Verify native settlement evidence")).reply([tool("larva_subagent", { persona_id: "worker", task: "Resolve dependency" })]);
    const { task_id, run_epoch } = await pi.toolResult(from, "larva_subagent");
    const worker = await f.provider(1, "Resolve dependency"), parent = await f.provider(1, '"status":"accepted"');
    if (!callback) {
      parent.reply([tool(wait, { task_ids: [task_id], timeout_ms: 5_000 })]);
      await pi.frame(from, "tool_execution_update", e => e.toolName === wait);
    }
    worker.reply(output);
    await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-fleet" && JSON.parse(e.statusText).pendingResultCallbacks === 1);
    await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
    if (callback) parent.reply("Parent is busy until this boundary");
    const first = await f.provider(3, "");
    const hasOutput = (request: typeof first) => request.payload.messages.some(m => JSON.stringify(m.content).includes(output));
    assert.equal(hasOutput(first), abort || variant === "normal" || retainsText);
    if (!abort && !retainsText && variant !== "normal" && !variant.includes("omitted")) assert.ok(first.last.includes(replacement));
    assert.equal(counts().inFlightTotal, 1);
    const payload: Record<string, unknown> = first.payload;
    const relocated = field && payload[field];
    if (field) {
      assert.ok(isRecord(relocated) && typeof relocated.content === "string" && relocated.content.includes(output));
      assert.equal(first.payload.messages.at(-1)?.role, callback ? "user" : "tool");
    }
    first.reply("Finish first consuming turn");
    if ((callback && !persisted) || abort || variant === "normal") {
      assert.equal((await pi.frame(from, "agent_settled")).aborted, abort);
      assert.equal(counts().inFlightTotal, variant === "normal" ? 0 : 1);
    }
    if (variant !== "normal") {
      const recovery = callback && !persisted ? await pi.prompt("Eligible recovery turn")
        : abort ? pi.frames.findIndex(e => e.type === "agent_settled") + 1 : from;
      const retry = await f.provider(4, "");
      assert.ok(hasOutput(retry));
      assert.equal(counts().inFlightTotal, 1);
      retry.reply("Parent consumed exact callback");
      await pi.settled(recovery);
      assert.equal(counts().inFlightTotal, 0);
    }
    const { sessionFile } = await pi.rpc("get_state");
    const manager = SessionManager.open(sessionFile), branch = manager.getBranch();
    const results = branch.filter(e => e.type === "custom_message" && e.customType === result);
    assert.equal(results.length, variant === "normal" ? 0 : persisted ? 2 : 1);
    if (persisted) {
      assert.ok(branch.some(e => e.type === "context_edit" && e.targetId === results[0].id));
      const bodies = manager.buildSessionContext().messages.flatMap(m => m.role === "custom" && m.customType === result ? [m.content] : []);
      assert.deepEqual(bodies.map(body => String(body).includes(output)), [false, true]);
    }
    if (variant !== "normal") {
      const row = results[0];
      assert.ok(row.type === "custom_message" && isRecord(row.details));
      assert.deepEqual([row.details.task_id, row.details.run_epoch, row.details.callback_id, row.details.result_text], [task_id, run_epoch, run_epoch, output]);
      assert.ok(f.requests[4].payload.messages.some(m => JSON.stringify(m.content).includes(`\\n${output}\\n`)));
      if (field) {
        if (callback) assert.ok(isRecord(relocated) && relocated.content === row.content);
        assert.equal(userTexts(f.requests[4].payload.messages).filter(text => text === row.content).length, 1);
        assert.equal(pi.frames.findLast(e => e.statusKey === "fixture-preview").statusText, "1");
        assert.deepEqual(pi.frames.slice(from).filter(e => e.type === "agent_settled").map(e => e.aborted), callback ? [false, false] : [false]);
      }
    }
    if (!callback) {
      const row = branch.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === wait);
      assert.ok(row?.type === "message" && row.message.role === "toolResult" && JSON.stringify(row.message.content).includes(output));
      assert.equal(branch.some(e => e.type === "context_edit" && e.targetId === row.id), variant === "context-edited-wait");
      if (field) {
        assert.ok(isRecord(relocated));
        assert.deepEqual(row.message.content, [{ type: "text", text: relocated.content }]);
        assert.ok(f.requests[4].payload.messages.some(m => m.role === "tool" && m.content === replacement));
      }
    }
    assert.equal(f.requests.length, variant === "normal" ? 4 : 5);
    assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
  }));
}

test("Pi RPC batches two independent callbacks on the natural wait continuation", { timeout: 20_000 }, () => fixture(async f => {
  const driver = join(f.cwd, "batch.mjs");
  await writeFile(driver, `export default pi => { ${observeFleet} };`);
  const pi = f.pi(["-e", driver, "--larva-persona", "parent"]);
  const from = await pi.prompt("Batch on the wait continuation");
  const tasks = ["Wait target", "Independent A", "Independent B"];
  (await f.provider(0, "Batch on the wait continuation")).reply(tasks.map(task => tool("larva_subagent", { persona_id: "worker", task })));
  const parent = await f.provider(1, '"status":"accepted"');
  const receipts = parent.payload.messages.filter(m => m.role === "tool").map(m => JSON.parse(String(m.content)));
  assert.equal(receipts.length, 3);
  const wait = "larva_subagent_wait";
  parent.reply([tool(wait, { task_ids: [receipts[0].task_id], timeout_ms: 5000 })]);
  await pi.frame(from, "tool_execution_update", e => e.toolName === wait);
  for (const task of tasks.slice(1)) (await f.provider(1, task)).reply(`Result for ${task}`);
  await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-fleet" && JSON.parse(e.statusText).pendingResultCallbacks === 2);
  (await f.provider(1, tasks[0])).reply(`Result for ${tasks[0]}`);
  const next = await f.provider(5, "");
  await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-fleet" && JSON.parse(e.statusText).pendingResultCallbacks === 3);
  const count = () => JSON.parse(pi.frames.findLast(e => e.statusKey === "fixture-fleet").statusText).inFlightTotal;
  assert.equal(count(), 3);
  next.reply("Consume all three results");
  await pi.settled(from);
  assert.equal(pi.frames.findLast(e => e.statusKey === "fixture-preview").statusText, "3");
  assert.equal(count(), 0);
  assert.equal(f.requests.length, 6);
  const { sessionFile } = await pi.rpc("get_state");
  const branch = SessionManager.open(sessionFile).getBranch();
  const rows = branch.flatMap(e => {
    if (e.type !== "custom_message" || e.customType !== "larva-subagent-result") return [];
    assert.ok(isRecord(e.details));
    assert.equal(userTexts(next.payload.messages).filter(body => body === e.content).length, 1);
    return [[e.details.run_epoch, e.details.result_text]];
  });
  assert.deepEqual(rows.sort(), receipts.slice(1).map((r, i) => [r.run_epoch, `Result for ${tasks[i + 1]}`]).sort());
  const { result } = await pi.frame(from, "tool_execution_end", e => e.toolName === wait);
  assert.ok(next.payload.messages.some(m => m.role === "tool" && m.content === result.content[0].text));
  assert.equal(JSON.parse(result.content[0].text).runs[0].run_epoch, receipts[0].run_epoch);
  assert.deepEqual(pi.frames.filter(e => e.type === "extension_error"), []);
}));

test("Pi RPC startup: explicit flags, restored branch, config, and fail-closed identity", { timeout: 30_000 }, () => fixture(async f => {
  await f.config({ default_persona: "parent", switch_mode: "manual" });
  for (const [args, code] of [
    [["--larva-persona", "missing"], "LARVA_PERSONA_NOT_FOUND"],
    [["--larva-persona", "NOT-VALID"], "LARVA_BAD_INPUT"],
    [["--larva-mode", "not-a-mode"], "LARVA_BAD_INPUT"],
  ] as const) {
    const before = f.requests.length;
    const pi = f.pi([...args]);
    pi.send({ type: "prompt", id: "must-not-run", message: "startup must reject" });
    const exit = await pi.exited();
    assert.equal(exit.code, 2, exit.stderr);
    assert.match(exit.stderr, new RegExp(code));
    assert.ok(exit.stderr.trimEnd().split("\n").every((line: string) => Buffer.byteLength(line) + 1 <= 4096));
    assert.ok(!pi.frames.some(e => e.type === "agent_start"));
    assert.equal(f.requests.length, before);
  }

  const defaults = f.pi();
  assert.deepEqual(await defaults.outcome(0, "startup"), identity("parent", "manual"));
  assert.deepEqual(await defaults.route(), ["fixture", "parent", "low"]);
  assert.equal((await defaults.close()).code, 0);

  const seeded = f.pi(["--larva-persona", "worker", "--larva-mode", "auto"]);
  assert.deepEqual(await seeded.outcome(0, "startup"), identity("worker", "auto"));
  assert.deepEqual(await seeded.reload(), identity("worker", "auto"));
  assert.deepEqual(await seeded.command("/larva-mode free"), { mode: "free" });
  assert.deepEqual(await seeded.command("/larva-persona leaf"), { persona_id: "leaf" });
  const seed = await seeded.prompt("save the selected branch");
  (await f.provider(0, "save the selected branch")).reply("Branch saved");
  await seeded.settled(seed);
  // RPC uses the same native setters and writes the same entries as /model and thinking changes.
  await seeded.rpc("set_model", { provider: "fixture", modelId: "native" });
  await seeded.rpc("set_thinking_level", { level: "high" });
  assert.deepEqual(await seeded.route(), ["fixture", "native", "high"]);
  const { sessionFile } = await seeded.rpc("get_state");
  assert.equal((await seeded.close()).code, 0);
  const history = (await readFile(sessionFile, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const commit = history.findLastIndex(entry => entry.customType === "larva-active-persona-commit");
  assert.ok(commit > 0);
  assert.ok(history.slice(commit + 1).some(entry => entry.type === "model_change" && entry.modelId === "native"));
  assert.ok(history.slice(commit + 1).some(entry => entry.type === "thinking_level_change" && entry.thinkingLevel === "high"));

  const restored = f.pi(["--session", sessionFile]);
  assert.deepEqual(await restored.outcome(0, "startup"), identity("leaf", "free"));
  assert.deepEqual(await restored.route(), ["fixture", "native", "high"]);
  assert.equal((await restored.close()).code, 0);
  const override = f.pi(["--session", sessionFile, "--larva-persona", "worker", "--larva-mode", "confirm"]);
  assert.deepEqual(await override.outcome(0, "startup"), identity("worker", "confirm"));
  assert.deepEqual(await override.route(), ["fixture", "worker", "off"]);
  assert.equal((await override.rpc("clone")).cancelled, false);
  const { sessionFile: copied } = await override.rpc("get_state");
  assert.deepEqual(await override.command("/larva-mode"), { mode: "confirm" });
  await override.rpc("switch_session", { sessionPath: sessionFile });
  assert.deepEqual(await override.command("/larva-mode"), { mode: "free" }, "startup flags aren't recorded on the parent");
  await override.rpc("switch_session", { sessionPath: copied });
  assert.deepEqual(await override.command("/larva-mode"), { mode: "confirm" }, "the fork records inherited CLI authority");
  assert.equal((await override.close()).code, 0);

  await unlink(f.personaFile("parent"));
  const degraded = f.pi(["--thinking", "off"]);
  const { warning, ...actual } = await degraded.outcome(0, "startup");
  assert.deepEqual(actual, identity(null, "manual"));
  assert.equal(warning.code, "LARVA_PERSONA_NOT_FOUND");
  assert.deepEqual(await degraded.route(), ["fixture", "native", "off"]);
}));

test("installed Pi restores the genuine route override from a legacy 0.8.x borrow transcript", { timeout: 30_000 }, () => fixture(async f => {
  const seed = f.pi(["--larva-persona", "parent"]);
  assert.deepEqual(await seed.outcome(0, "startup"), identity("parent", "confirm"));
  const from = await seed.prompt("Persist a session before a legacy borrow");
  (await f.provider(0, "Persist a session before a legacy borrow")).reply("Persisted");
  await seed.settled(from);
  await seed.rpc("set_model", { provider: "fixture", modelId: "native" });
  await seed.rpc("set_thinking_level", { level: "high" });
  const { sessionFile } = await seed.rpc("get_state");
  assert.equal((await seed.close()).code, 0);
  const history = (await readFile(sessionFile, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const lease = { scope: "turn", borrowedPersonaId: "worker", originPersonaId: "parent", originPiModelCaptured: true };
  const timestamp = new Date().toISOString();
  let parentId = history.at(-1).id;
  const legacy = [
    { type: "model_change", provider: "fixture", modelId: "worker" },
    { type: "thinking_level_change", thinkingLevel: "off" },
    { type: "custom", customType: "larva-tool-declarations", data: {} },
    { type: "custom", customType: "larva-agent-persona-switch-audit", data: { source: "tool", committed: true, lease } },
  ].map((entry, index) => {
    const id = `1e9ac${index}01`;
    const row = { ...entry, id, timestamp, parentId };
    parentId = id;
    return JSON.stringify(row);
  });
  await appendFile(sessionFile, `${legacy.join("\n")}\n`);
  const restored = f.pi(["--session", sessionFile]);
  assert.deepEqual(await restored.outcome(0, "startup"), identity("parent", "confirm"));
  assert.deepEqual(await restored.route(), ["fixture", "native", "high"], "legacy worker/off is not a genuine user override");
}));

test("installed Pi accepts the non-reasoning medium default and preserves native tool exclusions", { timeout: 20_000 }, () => fixture(async f => {
  const catalog = JSON.parse(await readFile(f.modelCatalog, "utf8"));
  catalog.providers.fixture.models.find((model: { id: string }) => model.id === "parent").reasoning = false;
  await writeFile(f.modelCatalog, JSON.stringify(catalog));
  const parent = JSON.parse(await readFile(f.personaFile("parent"), "utf8"));
  delete parent.thinking;
  await writeFile(f.personaFile("parent"), JSON.stringify({ ...parent, tools: { deny: ["read"] } }));
  for (const [flags, names] of [[["--no-tools"], []], [["--tools", "read"], ["read"]]] as const) {
    const pi = f.pi(["--larva-persona", "parent", ...flags]);
    assert.deepEqual(await pi.outcome(0, "startup"), identity("parent", "confirm"));
    assert.deepEqual(await pi.route(), ["fixture", "parent", "off"]);
    await pi.command("/larva-persona worker");
    const requests = f.requests.length;
    const from = await pi.prompt("check native exclusions");
    const request = await f.provider(requests, "check native exclusions");
    assert.deepEqual((request.payload.tools ?? []).map((item: { function?: { name: string } }) => item.function?.name), names);
    assert.doesNotMatch(JSON.stringify(request.payload.messages), /larva_persona_switch|larva_subagent/);
    request.reply("Native exclusions retained");
    await pi.settled(from);
    assert.equal((await pi.close()).code, 0);
  }
}, { modelsOnly: true }));

for (const memory of [false, true]) test(`Pi RPC ${memory ? "in-memory" : "persisted"} forks inherit session authority, not copied history`,
  { timeout: 30_000 }, () => fixture(async f => {
    const driver = join(f.host, "fork.mjs");
    await writeFile(driver, `export default pi => {
      pi.on('session_before_fork', ({ entryId }) => ({ cancel: entryId === 'cancel' }));
      pi.on('session_before_compact', ({ preparation: { firstKeptEntryId, tokensBefore } }) =>
        ({ compaction: { firstKeptEntryId, tokensBefore, summary: 'Earlier exchange' } }));
    };`);
    const settings = join(dirname(f.modelCatalog), "settings.json");
    await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, "utf8")), compaction: { enabled: false, keepRecentTokens: 1 } }));
    await f.config({ switch_mode: "confirm" });
    const pi = f.pi(["-e", driver, "--larva-mode", "auto", ...(memory ? ["--no-session"] : [])]);
    assert.deepEqual(await pi.outcome(0, "startup"), identity(null, "auto"));
    const check = async (mode: string) => assert.deepEqual(await pi.command("/larva-mode"), { mode });
    const turn = async (text: string) => {
      const from = await pi.prompt(text);
      (await f.provider(0, text)).reply(`Saved ${text}`);
      await pi.settled(from);
      const { messages } = await pi.rpc("get_fork_messages");
      return messages.at(-1).entryId;
    };
    const early = await turn("before any mode entry");
    await pi.command("/larva-mode free");
    const stale = await turn("after free");
    await pi.command("/larva-mode manual");
    assert.equal((await pi.rpc("compact")).summary, "Earlier exchange");
    await check("manual");
    const { sessionFile: parent } = await pi.rpc("get_state");
    assert.equal(parent === undefined, memory);
    const original = memory ? undefined : await readFile(parent, "utf8");
    assert.equal((await pi.rpc("fork", { entryId: "cancel" })).cancelled, true);
    const failure = await pi.request({ type: "fork", entryId: "missing" });
    assert.equal(failure.success, false);
    await check("manual");
    assert.equal((await pi.rpc("fork", { entryId: stale })).cancelled, false);
    await check("manual");
    const { sessionFile: fork } = await pi.rpc("get_state");
    if (!memory) {
      assert.notEqual(fork, parent);
      assert.equal(await readFile(parent, "utf8"), original);
      const modes = SessionManager.open(fork).getEntries().flatMap(e =>
        e.type === "custom" && e.customType === "larva-agent-persona-switch-mode" ? [e.data] : []);
      assert.deepEqual(modes, [{ mode: "free", source: "slash-command" }, { mode: "manual", source: "fork" }]);
    }
    if (!memory) {
      await pi.rpc("new_session");
      await check("confirm");
      await pi.rpc("switch_session", { sessionPath: fork });
      await check("manual");
    }
    await pi.command("/larva-mode auto");
    assert.equal((await pi.rpc("fork", { entryId: early })).cancelled, false);
    await check("auto");
    if (!memory) {
      await pi.rpc("switch_session", { sessionPath: parent });
      await check("manual");
    }
    await pi.rpc("new_session");
    await check("confirm");
    const clean = await turn("config following");
    await f.config({ switch_mode: "free" });
    await pi.rpc("fork", { entryId: clean });
    await check("confirm");
    assert.deepEqual(await pi.reload(), identity(null, "free"));
    await pi.rpc("new_session");
    await check("free");
  }));

for (const via of ["persona", "model", "none"]) test(`Pi RPC same-persona tree preserves the live route via ${via} through resend and resume`,
  { timeout: 25_000 }, () => fixture(async f => {
    const driver = join(f.host, "resend.mjs");
    await writeFile(driver, `export default pi => pi.registerCommand('resend', { handler: async (_, ctx) => {
      const entries = ctx.sessionManager.getEntries();
      const user = entries.findLast(e => e.type === 'message' && e.message.role === 'user');
      const start = entries.length;
      const result = await ctx.navigateTree(user.id);
      ctx.ui.setStatus('resend', JSON.stringify({ ...result, atParent: ctx.sessionManager.getLeafId() === user.parentId,
        writes: ctx.sessionManager.getEntries().slice(start).map(e => e.customType ?? e.type) }));
    } });`);
    const bin = process.env.LARVA_TEST_PI_BIN;
    const persona = via === "none" ? null : "parent";
    await f.config({ default_persona: persona });
    const pi = f.pi(["-e", driver], { bin });
    assert.deepEqual(await pi.outcome(0, "startup"), identity(persona, "confirm"));
    await pi.rpc("set_model", { provider: "fixture", modelId: "worker" });
    await pi.rpc("set_thinking_level", { level: "low" });
    const text = "Retry this prompt";
    const first = await pi.prompt(text);
    const original = await f.provider(0, text);
    assert.equal(original.payload.model, "worker");
    if (via === "persona") {
      original.forbid();
      const { message } = await pi.frame(first, "message_end", e => e.message.role === "assistant");
      assert.equal(message.stopReason, "error");
      assert.match(message.errorMessage, /403/);
    } else original.reply("Original response");
    await pi.settled(first);
    if (via === "persona") await pi.command("/larva-persona parent");
    else {
      await pi.rpc("set_model", { provider: "fixture", modelId: "leaf" });
      await pi.rpc("set_thinking_level", { level: "high" });
    }
    const expected = via === "persona" ? ["fixture", "parent", "low"] : ["fixture", "leaf", "high"];
    assert.deepEqual(await pi.route(), expected);
    const from = await pi.prompt("/resend", "handled");
    const frame = await pi.frame(from, "extension_ui_request", e => e.statusKey === "resend");
    const { cancelled, writes, atParent } = JSON.parse(frame.statusText);
    assert.equal(cancelled, false);
    assert.deepEqual(await pi.outcome(from, "startup"), identity(persona, "confirm"));
    assert.deepEqual(await pi.route(), expected, `navigation wrote ${JSON.stringify(writes)}`);
    assert.equal(atParent, true);
    assert.deepEqual(writes.filter((type: string) => ["model_change", "thinking_level_change", "larva-native-route-attribution"].includes(type)), []);
    const resend = await pi.prompt(text);
    const request = await f.provider(1, text);
    assert.equal(request.payload.model, expected[1]);
    request.reply("Retried successfully");
    await pi.settled(resend);
    const { sessionFile } = await pi.rpc("get_state");
    assert.equal((await pi.close()).code, 0);
    const resumed = f.pi(["--session", sessionFile], { bin, model: null });
    assert.deepEqual(await resumed.outcome(0, "startup"), identity(persona, "confirm"));
    assert.deepEqual(await resumed.route(), expected);
  }, { modelsOnly: true }));

test("Pi RPC tree restores larva:none route overrides and retains explicit launch mode across reload", { timeout: 30_000 }, () => fixture(async f => {
  await f.config({ default_persona: null, switch_mode: "free" });
  const catalog = JSON.parse(await readFile(f.modelCatalog, "utf8"));
  const models = catalog.providers.fixture.models;
  const worker = models.find((model: { id: string }) => model.id === "worker");
  worker.reasoning = false;
  const leafModel = models.find((model: { id: string }) => model.id === "leaf");
  models.push({ ...leafModel, id: "retired", name: "retired" });
  await writeFile(f.modelCatalog, JSON.stringify(catalog));
  const settingsPath = join(dirname(f.modelCatalog), "settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  await writeFile(settingsPath, JSON.stringify({ ...settings, modelThinkingLevels: { "fixture/leaf": "minimal" } }));
  const driver = join(f.host, "tree.mjs");
  await writeFile(driver, `export default pi => {
    const report = (ctx, data) => ctx.ui.setStatus('fixture-tree', JSON.stringify({
      leaf: ctx.sessionManager.getLeafId(), switchVisible: pi.getActiveTools().includes('larva_persona_switch'),
      branch: ctx.sessionManager.getBranch().map(({ id, type, customType, modelId, thinkingLevel }) => ({ id, type, customType, modelId, thinkingLevel })), ...data,
    }));
    pi.registerCommand('fixture-mark', { handler: (_, ctx) => { pi.appendEntry('fixture-marker'); report(ctx); } });
    pi.registerCommand('fixture-tools', { handler: (_, ctx) => report(ctx) });
    pi.registerCommand('reload', { handler: (_, ctx) => ctx.reload() });
    pi.registerCommand('fixture-none', { handler: () => pi.appendEntry('larva-active-persona-commit', {
      schema_version: 1, persona_id: null, spec_digest: null, source: 'user',
    }) });
    pi.registerCommand('fixture-nav', { handler: async (id, ctx) => report(ctx, await ctx.navigateTree(id)) });
  };`);
  const bin = process.env.LARVA_TEST_PI_BIN;
  let pi = f.pi(["-e", driver, "--larva-mode", "manual", "--thinking", "off"], { bin });
  assert.deepEqual(await pi.outcome(0, "startup"), identity(null, "manual"));
  const project = async (text: string) => {
    const from = await pi.prompt(text, "handled");
    const frame = await pi.frame(from, "extension_ui_request", e => e.statusKey === "fixture-tree");
    return JSON.parse(frame.statusText);
  };
  const mark = async (): Promise<string> => {
    const { leaf } = await project("/fixture-mark");
    assert.equal(typeof leaf, "string");
    return leaf;
  };
  const navigate = async (id: string, visible = false) => {
    const { cancelled, switchVisible } = await project(`/fixture-nav ${id}`);
    assert.equal(cancelled, false);
    assert.equal(switchVisible, visible, "active tools immediately after navigation");
  };
  const root = await mark();
  await pi.prompt("/fixture-none", "handled");
  await pi.rpc("set_model", { provider: "fixture", modelId: "retired" });
  const { branch: retiredBranch } = await project("/fixture-mark");
  const retiredIndex = retiredBranch.findLastIndex((e: { modelId?: string }) => e.modelId === "retired");
  assert.equal(retiredBranch[retiredIndex - 1]?.customType, "larva-active-persona-commit");
  const retired = retiredBranch[retiredIndex].id;
  await navigate(root);
  // Add a stale persisted entry without changing the launch-mode authority of the test process.
  await pi.command("/larva-mode free");
  await pi.command("/larva-persona parent");
  const named = await mark();
  const saved = await pi.prompt("Persist the named branch and its mode entry");
  (await f.provider(0, "Persist the named branch")).reply("Named branch saved");
  await pi.settled(saved);
  const { sessionFile } = await pi.rpc("get_state");
  assert.equal((await pi.close()).code, 0);

  models.pop(); // The transcript still records a model that Pi can no longer select.
  await writeFile(f.modelCatalog, JSON.stringify(catalog));
  pi = f.pi(["-e", driver, "--session", sessionFile, "--larva-mode", "manual"], { bin });
  assert.deepEqual(await pi.outcome(0, "startup"), identity("parent", "manual"));
  for (const committed of [true, false]) {
    for (const variation of ["model", "thinking", "both"]) {
      // Enter the root from a different persona so its recorded route is restored.
      await navigate(named);
      await navigate(root);
      if (committed) await pi.prompt("/fixture-none", "handled");
      if (variation !== "thinking") {
        await pi.rpc("set_model", { provider: "fixture", modelId: "leaf" });
        assert.deepEqual(await pi.route(), ["fixture", "leaf", "minimal"], "native model selection uses the saved per-model default");
      }
      const recordedThinking = variation === "both" ? "low" : "high";
      if (variation !== "model") await pi.rpc("set_thinking_level", { level: recordedThinking });
      const { leaf, branch } = await project("/fixture-mark");
      // Native set_model can append a thinking change too; target the model
      // entry itself to exercise the branch with just the model override.
      const target = variation === "model" ? branch.findLast((e: { type: string }) => e.type === "model_change")?.id : leaf;
      assert.equal(typeof target, "string");
      const selected = branch.slice(0, branch.findIndex((e: { id: string }) => e.id === target) + 1);
      const commit = selected.findLastIndex((e: { customType?: string }) => e.customType === "larva-active-persona-commit");
      assert.equal(commit !== -1, committed);
      if (committed) {
        const routeChanges = selected.slice(commit + 1).filter((e: { type: string }) => e.type !== "custom")
          .map((e: { type: string; thinkingLevel?: string }) => e.type === "thinking_level_change" ? e.thinkingLevel : e.type);
        assert.deepEqual(routeChanges, variation === "model" ? ["model_change"]
          : variation === "thinking" ? [recordedThinking] : ["model_change", "minimal", recordedThinking]);
      }
      await navigate(named);
      await pi.rpc("set_thinking_level", { level: "high" });
      assert.deepEqual(await pi.route(), ["fixture", "parent", "high"]);
      const from = pi.frames.length;
      await navigate(target);
      assert.deepEqual(await pi.outcome(from, "startup"), identity(null, "manual"), "navigation reports no warning");
      // Without a persona commit, Pi's initial native route entries also belong to this branch.
      assert.deepEqual(await pi.route(), ["fixture", variation === "thinking" ? (committed ? "parent" : "native") : "leaf",
        variation === "model" ? (committed ? "high" : "off") : recordedThinking], `${committed ? "null commit" : "no commit"}, ${variation}`);
      assert.deepEqual(await pi.command("/larva-mode"), { mode: "manual" });
    }
  }
  await navigate(named);
  await navigate(root);
  await pi.prompt("/fixture-none", "handled");
  await pi.rpc("set_model", { provider: "fixture", modelId: "worker" });
  const { branch } = await project("/fixture-mark");
  const modelIndex = branch.findLastIndex((e: { modelId?: string }) => e.modelId === "worker");
  assert.equal(branch[modelIndex - 1]?.customType, "larva-active-persona-commit", "model is the sole native override after the null commit");
  for (const target of [branch[modelIndex].id, retired]) {
    await navigate(named);
    await pi.rpc("set_thinking_level", { level: "high" });
    const before = ["fixture", "parent", "high"];
    assert.deepEqual(await pi.route(), before);
    const from = pi.frames.length;
    await navigate(target);
    const { warning, ...actual } = await pi.outcome(from, "startup");
    assert.deepEqual(actual, identity(null, "manual"));
    if (target === retired) assert.equal(warning?.code, "LARVA_MODEL_UNAVAILABLE");
    else {
      assert.equal(warning, undefined);
      assert.deepEqual(await pi.outcome(from, "tree-route"), {
        from_persona_id: "parent", to_persona_id: null,
        from_route: { model: { provider: "fixture", model_id: "parent" }, thinking: "high" },
        to_route: { model: { provider: "fixture", model_id: "worker" }, thinking: "off" },
      });
    }
    assert.deepEqual(await pi.route(), target === retired ? before : ["fixture", "worker", "off"]);
  }

  await navigate(named);
  assert.deepEqual(await pi.reload(), identity("parent", "manual"));
  assert.equal((await project("/fixture-tools")).switchVisible, false);
  assert.deepEqual(await pi.command("/larva-mode auto"), { mode: "auto" });
  await navigate(root, true);
  await navigate(named, true);
  assert.deepEqual(await pi.reload(), identity("parent", "auto"));
  assert.equal((await project("/fixture-tools")).switchVisible, true);

  await navigate(root, true);
  await pi.prompt("/fixture-none", "handled");
  await pi.rpc("set_model", { provider: "fixture", modelId: "leaf" });
  await pi.rpc("set_thinking_level", { level: "high" });
  const native = await pi.prompt("Persist the larva:none branch");
  (await f.provider(1, "Persist the larva:none branch")).reply("Native branch saved");
  await pi.settled(native);
  assert.deepEqual(await pi.route(), ["fixture", "leaf", "high"]);
  assert.equal((await pi.close()).code, 0);
  const cli = f.pi(["--session", sessionFile, "--thinking", "minimal"], { bin, model: "fixture/leaf" });
  assert.deepEqual(await cli.outcome(0, "startup"), identity(null, "auto"), "last mode entry is off the selected branch");
  assert.deepEqual(await cli.route(), ["fixture", "leaf", "minimal"], "native startup keeps both CLI overrides");
  assert.equal((await cli.close()).code, 0);

  pi = f.pi(["-e", driver], { bin });
  assert.deepEqual(await pi.outcome(0, "startup"), identity(null, "free"));
  const initial = await mark();
  for (const choice of ["confirm", "manual"]) {
    await pi.command(`/larva-mode ${choice}`);
    await navigate(initial, choice === "confirm");
    assert.deepEqual(await pi.command("/larva-mode"), { mode: choice });
    assert.deepEqual(await pi.reload(), identity(null, choice));
  }
  await f.config({ switch_mode: "confirm" });
  await pi.rpc("new_session");
  const before = await mark();
  await pi.command("/larva-mode free");
  await navigate(before, true);
  assert.deepEqual(await pi.reload(), identity(null, "free"));
}, { modelsOnly: true }));

test("Pi RPC PersonaLease: headless confirm, mixed batch rejection, named rebase, failure latch and free commit", { timeout: 30_000 }, () => fixture(async f => {
  const pi = f.pi(["--larva-persona", "parent", "--larva-mode", "confirm"]);
  const offer = async (label: string, ...calls: ReturnType<typeof tool>[]) => {
    const requests = f.requests.length;
    const from = await pi.prompt(label);
    (await f.provider(requests, label)).reply(calls);
    return { from, requests };
  };
  const observeRejection = async (label: string, code: string, ...calls: ReturnType<typeof tool>[]) => {
    const { from, requests } = await offer(label, ...calls);
    assert.equal((await pi.toolResult(from, "larva_persona_switch")).error.code, code);
    const follow = await f.provider(requests + 1, "");
    assert.ok(JSON.stringify(follow.payload.messages).includes(code));
    follow.reply("Rejected without switching");
    await pi.settled(from);
    return follow.payload.model;
  };
  assert.equal(await observeRejection("borrow requires UI", "LARVA_CONFIRMATION_UNAVAILABLE", switchTool("worker")), "parent");
  assert.equal(await observeRejection("mixed in confirm", "LARVA_BAD_INPUT", switchTool("worker"), tool("larva_personas", {})), "parent");
  assert.deepEqual(await pi.route(), ["fixture", "parent", "low"]);
  await pi.command("/larva-mode auto");

  const rebased = await offer("borrow and rebase named origin", switchTool("worker"));
  assert.equal((await pi.toolResult(rebased.from, "larva_persona_switch")).persistent, false);
  const continuation = await f.provider(rebased.requests + 1, "worker");
  assert.equal(continuation.payload.model, "worker");
  assert.match(JSON.stringify(continuation.payload.messages[0]), /E2E identity worker/);
  assert.equal((await pi.command("/larva-model-map mapped")).status, "switched");
  assert.deepEqual(await pi.route(), ["fixture", "mapped-worker", "off"]);
  continuation.reply("Finish the borrowed turn");
  await pi.settled(rebased.from);
  assert.deepEqual(await pi.command("/larva-persona"), { persona_id: "parent" });
  assert.deepEqual(await pi.route(), ["fixture", "mapped-parent", "low"]);

  const fails = await offer("borrow while origin disappears", switchTool("worker"));
  const held = await f.provider(fails.requests + 1, "worker");
  await unlink(f.personaFile("parent"));
  held.reply("Finish with missing origin");
  await pi.settled(fails.from);
  assert.equal((await pi.outcome(fails.from, "restore_failed")).code, "LARVA_RESTORE_FAILED");
  assert.deepEqual(await pi.command("/larva-persona"), { persona_id: "worker" });
  assert.equal(await observeRejection("blocked by failure latch", "LARVA_RESTORE_FAILED", switchTool("leaf")), "mapped-worker");

  await pi.command("/larva-persona worker");
  await pi.command("/larva-mode free");
  const free = await offer("persistent switch", switchTool("leaf"));
  assert.equal((await pi.toolResult(free.from, "larva_persona_switch")).persistent, true);
  const final = await f.provider(free.requests + 1, "leaf");
  assert.equal(final.payload.model, "leaf");
  final.reply("Persistent continuation");
  await pi.settled(free.from);
  assert.deepEqual(await pi.command("/larva-persona"), { persona_id: "leaf" });
  const { sessionFile } = await pi.rpc("get_state");
  const commits = (await readFile(sessionFile, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
    .filter(entry => entry.customType === "larva-active-persona-commit").map(entry => entry.data.persona_id);
  assert.deepEqual(commits, ["parent", "worker", "leaf"], "only startup, manual recovery and free switch persist");
}));

test("Pi RPC keeps the borrowed route and tools through queued steer/follow-up, then restores the null origin", { timeout: 20_000 }, () => fixture(async f => {
  const worker = JSON.parse(await readFile(f.personaFile("worker"), "utf8"));
  await writeFile(f.personaFile("worker"), JSON.stringify({ ...worker, tools: { deny: ["read"] } }));
  const pi = f.pi(["--larva-mode", "auto", "--thinking", "high"]);
  assert.deepEqual(await pi.outcome(0, "startup"), identity(null, "auto"));
  const native = ["fixture", "native", "high"];
  assert.deepEqual(await pi.route(), native);
  const from = await pi.prompt("borrow from native route");
  (await f.provider(0, "borrow from native route")).reply([switchTool("worker")]);
  const continuation = await f.provider(1, "worker");
  assert.match(JSON.stringify(continuation.payload.messages[0]), /Switched from larva:none to worker.*hard boundary/);
  assert.deepEqual(await pi.route(), ["fixture", "worker", "off"]);
  assert.equal((await pi.command("/larva-model-map mapped")).status, "switched");
  assert.deepEqual(await pi.route(), ["fixture", "mapped-worker", "off"]);
  continuation.reply([tool("larva_personas", {})]);
  const next = await f.provider(2, "");
  assert.equal(next.payload.model, "mapped-worker");
  assert.match(JSON.stringify(next.payload.messages[0]), /E2E identity worker/);
  assert.doesNotMatch(JSON.stringify(next.payload.messages[0]), /larva:persona-switch-continuation/);
  const toolNames = (request: typeof next) => request.payload.tools?.map((item: { function?: { name: string } }) => item.function?.name) ?? [];
  assert.ok(!toolNames(next).includes("read"));
  assert.equal((await pi.rpc("prompt", { message: "queued steering", streamingBehavior: "steer" })).disposition, "queued");
  next.reply("Ready for steering");
  const steer = await f.provider(3, "queued steering");
  assert.equal(steer.payload.model, "mapped-worker");
  assert.deepEqual(toolNames(steer), toolNames(next));
  assert.equal((await pi.rpc("prompt", { message: "queued follow-up", streamingBehavior: "followUp" })).disposition, "queued");
  steer.reply("Ready for the follow-up");
  const follow = await f.provider(4, "queued follow-up");
  assert.equal(follow.payload.model, "mapped-worker");
  assert.deepEqual(toolNames(follow), toolNames(next));
  follow.reply("Done borrowing");
  await pi.settled(from);
  assert.deepEqual(await pi.command("/larva-persona"), { persona_id: null });
  assert.deepEqual(await pi.route(), native);
  const after = await pi.prompt("origin restored");
  const restored = await f.provider(5, "origin restored");
  assert.equal(restored.payload.model, "native");
  assert.ok(toolNames(restored).includes("read"));
  restored.reply("Restored");
  await pi.settled(after);
  assert.deepEqual(await pi.command("/larva-model-map"), { status: "inspect", profile: "mapped", generation: 1 });
  await pi.command("/larva-persona worker");
  assert.deepEqual(await pi.route(), ["fixture", "mapped-worker", "off"]);
}));

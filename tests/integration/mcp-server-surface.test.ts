import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import { compile } from "@earendil-works/pi-schema";
import { inspectSubagentActivity, mcpActivityResult } from "../../src/activity/inspector.ts";
import { LarvaError, toErrorEnvelope } from "../../src/core/errors.ts";
import { isRecord } from "../../src/core/predicates.ts";
import { SubagentSupervisor } from "../../src/runtime/supervisor.ts";
import { PersonaStore } from "../../src/store/persona-store.ts";
import { createMcpTools } from "../../src/surfaces/mcp-tools.ts";
import { registerPiTools } from "../../src/surfaces/pi-tools.ts";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const version: string = JSON.parse(await readFile(join(repo, "package.json"), "utf8")).version;
const widgetUri = "ui://larva-pi-subagent/widget-v4", panelUri = "ui://larva-pi-subagent/panel-v4";
const input = { persona_id: "worker", task: "work" };

// A separate OS process speaks only the Pi RPC commands used by the supervisor.
// The server, stdio transport, child preload, epoch outbox and leases are real.
const piScript = `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2), arg = key => argv[argv.indexOf(key) + 1];
const id = arg('--session'), persona_id = arg('--larva-persona');
let provider = arg('--provider'), model = arg('--model'), thinking = arg('--thinking');
try { writeFileSync(id, JSON.stringify({type:'session', version:3, cwd:process.cwd(), id:'fixture'})+'\\n',{flag:'wx'}); }
catch (e) { if (e.code !== 'EEXIST') throw e; }
writeFileSync(id+'.pid', String(process.pid));
const send = frame => process.stdout.write(JSON.stringify(frame)+'\\n');
const settled = () => {
  send({type:'message_end', message:{role:'assistant', stopReason:'stop', content:[]}});
  send({type:'agent_settled', aborted:false});
};
let task, outputRequest, outputReleased = false, steeringMode = 'one-at-a-time';
const reply = (q, data) => send({type:'response', id:q.id, command:q.type, success:true, data});
const output = q => reply(q, {text:task === 'complete-path' ? process.env.PATH : 'result: '+task});
process.on('SIGUSR2', settled);
process.on('SIGWINCH', () => { outputReleased = true; if (outputRequest) output(outputRequest); });
createInterface({input:process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  switch (q.type) {
    case 'set_steering_mode': steeringMode = q.mode; return reply(q);
    case 'get_state': return reply(q, {model:{provider,id:model}, sessionFile:id, persona_id, thinkingLevel:thinking, steeringMode});
    case 'switch_session': provider = 'historical'; model = 'previous'; thinking = 'high'; return reply(q, {cancelled:false});
    case 'set_model': provider = q.provider; model = q.modelId; return reply(q);
    case 'set_thinking_level': thinking = q.level; return reply(q);
    case 'prompt':
      if (q.streamingBehavior) return reply(q, {disposition:'queued'});
      task = q.message; reply(q, {disposition:'started'});
      if (task.startsWith('complete')) settled();
      if (task === 'uplink-burst') {
        for (let i = 0; i < 26; i++) send({type:'larva_child_uplink', mode:'report', uplink_id:'report-'+i, message:'Report '+i});
        send({type:'larva_child_uplink', mode:'notify', uplink_id:'notice', message:'x'.repeat(601)});
      }
      if (task === 'abort-task') send({type:'agent_settled', aborted:true});
      return;
    case 'get_last_assistant_text': if (task !== 'hold-output' || outputReleased) return output(q); outputRequest = q; return;
  }
}).on('close', () => process.exit(0));`;

async function fixture<T>(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<T>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "larva-mcp-")));
  try { return await fn(await setup(home)); }
  finally { await rm(home, { recursive: true, force: true }); }
}

async function setup(home: string) {
  const work = join(home, "workspace-é"), host = join(home, "server-cwd"), agent = join(home, "agent"), pi = join(home, "pi");
  const paths = [work, join(host, ".pi"), agent, pi, join(home, "personas")];
  await Promise.all(paths.map(path => mkdir(path, { recursive: true })));
  await Promise.all([
    writeFile(join(host, ".pi", "settings.json"), "not JSON"),
    writeFile(join(agent, "settings.json"), "{}"),
    writeFile(join(home, "personas", "worker.json"), JSON.stringify({ id: "worker", description: "Worker é", prompt: "Private prompt.", model: "local/one" })),
    writeFile(join(pi, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.6.1", bin: { pi: "cli.mjs" }, exports: "./registry.mjs" })),
    writeFile(join(pi, "cli.mjs"), piScript),
    writeFile(join(pi, "registry.mjs"), `export class ModelRuntime { static async create() { return {}; } }
      export class ModelRegistry { getError() {} find(provider,id) { if (provider === 'local' && id === 'one') return {provider,id}; } }`),
  ]);
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, LARVA_HOME: home, PI_CODING_AGENT_DIR: agent, LARVA_PI_CLI_SCRIPT: join(pi, "cli.mjs") };
  return { home, work, host, env, async bundle() {
    for (const name of ["mcp-server.mjs", "child-rpc-preload.mjs"]) await copyFile(join(repo, "dist", name), join(home, name));
    return join(home, "mcp-server.mjs");
  } };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
type Framing = "length" | "line";
function encode(frame: object, framing: Framing) {
  const json = JSON.stringify(frame);
  return Buffer.from(framing === "length" ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : `${json}\n`);
}

async function withServer(f: Fixture, main: string, fn: (client: ReturnType<typeof connect>) => Promise<void>, args: string[] = []) {
  const client = connect(f, main, args);
  try { await fn(client); }
  finally {
    if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGTERM");
    await client.exit;
  }
}

function connect(f: Fixture, main: string, args: string[]) {
  const child = spawn(process.execPath, [main, ...args], { env: f.env, cwd: f.host, stdio: "pipe" });
  const close = once(child, "close");
  let stderr = "", buffer = Buffer.alloc(0), nextId = 0;
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.stdin.on("error", () => {});
  type Reply = { framing: Framing; message: ReturnType<typeof JSON.parse> };
  const pending = new Map<number | string, PromiseWithResolvers<Reply>>();
  const rootsRequests: Framing[] = [];
  const replies: Reply[] = [];
  let roots: unknown = [];
  let respondToRoots = true;
  const send = (frame: object, framing: Framing) => child.stdin.write(encode({ jsonrpc: "2.0", ...frame }, framing));
  child.stdout.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      const framed = buffer.subarray(0, 15).toString() === "Content-Length:";
      const end = buffer.indexOf(framed ? "\r\n\r\n" : "\n");
      if (end < 0) break;
      const start = framed ? end + 4 : 0;
      const stop = framed ? start + Number(buffer.subarray(15, end).toString()) : end;
      if (buffer.length < stop + (framed ? 0 : 1)) break;
      const message = JSON.parse(buffer.subarray(start, stop).toString());
      buffer = buffer.subarray(stop + (framed ? 0 : 1));
      const framing = framed ? "length" : "line";
      if (message.method === "roots/list") {
        rootsRequests.push(framing);
        if (respondToRoots) send({ id: message.id, result: { roots } }, framing);
      } else {
        const reply: Reply = { framing, message };
        replies.push(reply);
        pending.get(message.id)?.resolve(reply);
      }
    }
  });
  const exit = close.then(([code, signal]) => {
    for (const reply of pending.values()) reply.reject(new Error(`MCP exited (${code}/${signal}): ${stderr}`));
    return { code, signal, stderr };
  });
  // Give cleanup a hard bound even after a failing assertion or transport regression.
  const kill = setTimeout(() => child.kill("SIGKILL"), 20_000);
  void exit.finally(() => clearTimeout(kill));
  async function request(method: string, params: object = {}, framing: Framing = "line",
    { id = ++nextId, splitUnicode = false }: { id?: number | string; splitUnicode?: boolean } = {},
  ) {
    const reply = Promise.withResolvers<Reply>();
    pending.set(id, reply);
    const timer = setTimeout(() => reply.reject(new Error(`No response to ${method}: ${stderr}`)), 7000);
    try {
      const frame = { id, method, params };
      if (splitUnicode) {
        const bytes = encode({ jsonrpc: "2.0", ...frame }, framing);
        const split = bytes.indexOf(0xc3) + 1;
        assert.ok(split > 1);
        // Split at "Cont", between CR and LF, and within a UTF-8 character.
        const boundaries = [4, ...(framing === "length" ? [bytes.indexOf(13) + 1] : []), split];
        let start = 0;
        for (const end of boundaries) {
          child.stdin.write(bytes.subarray(start, end));
          start = end;
          await delay(10);
        }
        child.stdin.write(bytes.subarray(start));
      } else send(frame, framing);
      const response = await reply.promise;
      assert.equal(response.framing, framing);
      assert.equal(response.message.jsonrpc, "2.0");
      return response.message;
    } finally { clearTimeout(timer); pending.delete(id); }
  }
  const call = async (name: string, args: object = {}, framing: Framing = "line") => {
    const { result, error } = await request("tools/call", { name, arguments: args }, framing);
    assert.equal(error, undefined);
    assert.equal(typeof result.isError, "boolean");
    return result;
  };
  return { child, exit, request, call, send, get nextRequestId() { return nextId + 1; }, rootsRequests, replies, setRoots(value: unknown) { roots = value; }, ignoreRoots() { respondToRoots = false; } };
}

const cli = join(repo, "src", "cli.ts");
const server = join(repo, "src", "mcp-server.ts");
const init = { protocolVersion: "2025-11-25", capabilities: { roots: {} }, clientInfo: { name: "tést", version: "1" } };

test("standalone MCP serves both framings, closed tool schemas, byte-exact instructions, and Codex resources", () => fixture(async f => {
  await withServer(f, server, async c => {
    const skill = await readFile(join(repo, "plugins/codex/skills/larva-subagent/SKILL.md"));
    await c.request("ping"); // Do not let child startup coalesce the initial split writes.
    const { result: initialized } = await c.request("initialize", init, "length", { splitUnicode: true });
    assert.deepEqual(Buffer.from(initialized.instructions), skill);
    assert.equal(initialized.serverInfo.version, version);
    assert.equal(initialized.protocolVersion, "2025-11-25");
    const { protocolVersion: fallback, ...client } = init;
    for (const protocolVersion of ["2025-06-18", "2025-03-26", "2024-11-05"]) {
      assert.equal((await c.request("initialize", { ...client, protocolVersion })).result.protocolVersion, protocolVersion);
    }
    for (const protocolVersion of ["2026-07-28", "2099-01-01", "unsupported", null, undefined]) {
      // JSON serialization omits the field when undefined.
      assert.equal((await c.request("initialize", { ...client, protocolVersion })).result.protocolVersion, fallback);
    }
    const discover = await c.request("server/discover");
    assert.deepEqual(discover.error, { code: -32601, message: "Method not found" });
    assert.equal(discover.result, undefined);
    assert.deepEqual(initialized.capabilities, { tools: {}, resources: {} });
    const { result: { tools } } = await c.request("tools/list");
    const model = ["larva_personas", "larva_subagent", "larva_subagent_send", "larva_subagent_wait", "larva_subagent_status", "larva_subagent_activity", "larva_subagent_cancel"];
    assert.deepEqual(tools.map((tool: { name: string }) => tool.name), [...model, "search_mentions", "larva_subagent_panel"]);
    function assertClosedObjects(schema: unknown, path: string): void {
      if (schema === null || typeof schema !== "object") return;
      if ("type" in schema && schema.type === "object") {
        assert.equal("additionalProperties" in schema && schema.additionalProperties, false, path);
      }
      for (const [key, child] of Object.entries(schema)) assertClosedObjects(child, `${path}/${key}`);
    }
    for (const tool of tools) {
      assert.deepEqual(tool._meta.ui.visibility, tool.name === "larva_subagent_send" ? ["model"]
        : model.includes(tool.name) ? ["model", "app"] : ["app"]);
      assert.equal(tool.inputSchema.type, "object");
      assertClosedObjects(tool.inputSchema, `MCP/${tool.name}`);
    }
    for (const tool of [tools[1], tools[3], tools[4]]) {
      assert.equal(tool._meta.ui.resourceUri, widgetUri);
      assert.deepEqual(tool._meta["openai/ui"], { preferredModelDisplayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] });
    }
    assert.deepEqual(tools[1].inputSchema.required, ["persona_id", "task"]);
    assert.equal(tools[1].inputSchema.properties.wait_for_completion.type, "boolean");
    assert.equal(tools[1].inputSchema.properties.parent_persona_id.type, "string");
    assert.equal(tools[1].inputSchema.properties.stall_alert_ms.anyOf[1].minimum, 60000);
    assert.equal(tools[2].inputSchema.properties.wait_for_completion.type, "boolean");
    assert.deepEqual(tools[2]._meta, { ui: { visibility: ["model"] } });
    assert.equal(tools[3].inputSchema.properties.task_ids.maxItems, 25);
    assert.equal(tools[3].inputSchema.properties.timeout_ms.maximum, 86400000);
    const piSchemas = new Map<string, ToolDefinition["parameters"]>();
    registerPiTools({ on() {}, registerTool: ({ name, parameters }: ToolDefinition) => piSchemas.set(name, parameters) } as unknown as ExtensionAPI, {
      current: () => assert.fail("registration must not need a live Pi session"), async authorize() {},
    });
    for (const [name, schema] of piSchemas) assertClosedObjects(schema, `Pi/${name}`);
    for (const tool of tools.slice(0, model.length)) {
      const schema = structuredClone(tool.inputSchema);
      if (tool.name === "larva_subagent" || tool.name === "larva_subagent_send") delete schema.properties.wait_for_completion;
      if (tool.name === "larva_subagent") delete schema.properties.parent_persona_id;
      if (tool.name === "larva_subagent_status") {
        assert.equal(schema.properties.detail, undefined);
        const validatePi = compile(piSchemas.get(tool.name)!);
        assert.equal(validatePi.check({ task_id: "/example.jsonl", detail: "full" }), true);
        assert.equal(validatePi.check({ detail: "full" }), false);
        assert.equal(validatePi.check({ task_id: "/example.jsonl", detail: "full", scope: "recent" }), false);
      } else assert.deepEqual(schema, piSchemas.get(tool.name), tool.name);
    }
    assert.deepEqual(tools[5].inputSchema.required, ["task_id"]);
    assert.equal(tools[5].inputSchema.properties.session_path, undefined);
    const cancelGuards = tools[6].inputSchema.properties.expected_run_epochs;
    assert.equal(cancelGuards.type, "array");
    assert.equal(cancelGuards.maxItems, 25);
    assert.deepEqual(cancelGuards.items.required, ["task_id", "run_epoch"]);
    assert.deepEqual(tools[7]._meta["openai/extensions"], { "mentions/search": { preload: true } });
    assert.equal(tools[8]._meta.ui.resourceUri, panelUri);
    assert.deepEqual(tools[8]._meta["openai/ui"], { entrypoints: [{ type: "thread" }], availableDisplayModes: ["fullscreen"] });
    const pins = tools[8].inputSchema.properties.run_epochs;
    assert.deepEqual(pins.items, cancelGuards.items);
    assert.equal(pins.minItems, 1);
    assert.equal(pins.maxItems, cancelGuards.maxItems);

    const uri = "larva://personas/worker";
    const { result: { resources } } = await c.request("resources/list", {}, "length");
    assert.deepEqual(resources.map((resource: { uri: string }) => resource.uri), [panelUri, widgetUri, uri]);
    const { result: { resourceTemplates } } = await c.request("resources/templates/list");
    assert.equal(resourceTemplates[0].uriTemplate, "larva://personas/{persona_id}");
    const { result: { contents: [persona] } } = await c.request("resources/read", { uri }, "length");
    assert.equal(persona.mimeType, "text/markdown");
    assert.match(persona.text, /Worker é/);
    assert.match(persona.text, /local\/one/);
    assert.doesNotMatch(persona.text, /Private prompt/);
    for (const [appUri, modes] of [[panelUri, ["fullscreen"]], [widgetUri, ["inline", "fullscreen"]]]) {
      const { result: { contents: [app] } } = await c.request("resources/read", { uri: appUri });
      assert.equal(app.mimeType, "text/html;profile=mcp-app");
      assert.deepEqual(app._meta["openai/ui"].availableDisplayModes, modes);
      assert.match(app.text, /larva_subagent_panel/);
    }
    assert.equal((await c.request("resources/read", { uri: "larva://personas/%zz" })).error.code, -32602);
    assert.equal((await c.request("resources/read", { uri: "larva://personas/absent" })).error.data.code, "LARVA_PERSONA_NOT_FOUND");
    const mention = await c.call("search_mentions", { query: "@larva:wo", preload: true });
    assert.equal(mention.content.find((item: { type: string }) => item.type === "resource_link").uri, uri);
    assert.match(mention.content[0].text, /matching Persona resources/);
    const p = (await c.call("larva_personas", { query: "local/one" })).structuredContent.personas;
    assert.equal(p[0].id, "worker"); assert.equal(p[0].prompt, undefined);
    for (const [name, args] of [
      ["larva_subagent_send", { task_id: "/unused.jsonl", message: "reply", parent_persona_id: "worker" }],
      ["larva_subagent_send", { task_id: "/unused.jsonl", message: "reply", wait_for_completion: "true" }],
      ["larva_subagent_activity", { session_path: "/unused.jsonl" }],
      ["larva_subagent_cancel", { task_ids: ["/unused.jsonl"], reason: 1 }],
    ] as const) {
      const reply = await c.call(name, args);
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent.error.code, "LARVA_BAD_INPUT");
    }
    const cancel = "larva_subagent_cancel", task_id = "/unused.jsonl", guard = { task_id, run_epoch: "first" };
    const cancelArgs = { task_ids: [task_id], reason: "not tracked" };
    const validator = compile(piSchemas.get(cancel)!);
    for (const [expected_run_epochs, shapeValid, admitted] of [
      [[], true, true], [[guard], true, true],
      [[guard, { ...guard, run_epoch: "second" }], true, false],
      [[{ ...guard, task_id: "/unrequested.jsonl" }], true, false],
      [[{ ...guard, extra: true }], false, false], [{ [task_id]: guard.run_epoch }, false, false],
    ] as const) {
      const args = { ...cancelArgs, expected_run_epochs };
      assert.equal(validator.check(args), shapeValid, JSON.stringify(args));
      const reply = await c.call(cancel, args);
      assert.equal(reply.isError, !admitted, JSON.stringify(args));
      if (!admitted) assert.equal(reply.structuredContent.error.code, "LARVA_BAD_INPUT");
    }
    const absent = await c.call(cancel, { ...cancelArgs, expected_run_epochs: [] });
    assert.equal(absent.isError, false);
    assert.equal(absent.structuredContent.results[0].outcome, "not_found");
    c.child.stdin.end();
    assert.deepEqual(await c.exit, { code: 0, signal: null, stderr: "" });
  });
}));

for (const mode of ["validation", "async ENOENT"] as const) test(`packaged MCP redacts ${mode} in both tool replies and startup history`, () => fixture(async f => {
  const secret = "opaque-mcp-launch-fixture";
  const main = join(f.home, "run-with-env.mjs");
  const bundle = pathToFileURL(await f.bundle()).href;
  // Pass the NUL in a JS object; it cannot cross the server's OS environment.
  const env = mode === "validation" ? { ANTHROPIC_API_KEY: `${secret}\0` } : { AWS_SECRET_ACCESS_KEY: secret };
  if (mode === "async ENOENT") {
    // Restrict discovery to this fixture rather than changing process.execPath.
    // Node finds an executable file, but the OS cannot start its missing interpreter.
    const bin = join(f.home, "bin"), executable = join(bin, secret);
    await mkdir(bin);
    await writeFile(executable, `#!${join(f.home, "missing-interpreter")}\n`, { mode: 0o700 });
    await symlink(executable, join(bin, "node"));
    f.env.PATH = bin;
    f.env.NODE_OPTIONS = ["--permission", `--allow-fs-read=${f.home}`, `--allow-fs-write=${f.home}`,
      ...(process.platform === "linux" ? ["--allow-fs-read=/proc"] : []),
      "--allow-child-process", "--disable-warning=ExperimentalWarning", "--disable-warning=SecurityWarning"].map(option => JSON.stringify(option)).join(" ");
  }
  await writeFile(main, `import { runMcpServer } from ${JSON.stringify(bundle)};
    process.exit(await runMcpServer({ ...process.env, ...${JSON.stringify(env)} }));`);
  await withServer(f, main, async c => {
    await c.request("initialize", init);
    const spawnReply = await c.call("larva_subagent", { ...input, cwd: f.work });
    assert.equal(spawnReply.isError, true);
    const status = await c.call("larva_subagent_status", { scope: "active" });
    assert.equal(status.isError, false);
    assert.deepEqual(status.structuredContent.runs, []);
    assert.equal(status.structuredContent.startup_failures.length, 1);
    for (const [reply, error] of [
      [spawnReply, spawnReply.structuredContent.error],
      [status, status.structuredContent.startup_failures[0].error],
    ]) {
      assert.equal(error.code, "LARVA_CHILD_START_FAILED");
      const diagnostic = mode === "validation" ? /ERR_INVALID_ARG_VALUE.*ANTHROPIC_API_KEY/ : /ENOENT spawn .*\/bin\/\[REDACTED\] ENOENT/;
      assert.match(error.message, diagnostic);
      const wire = JSON.stringify(reply);
      assert.ok(!wire.includes(secret));
      assert.doesNotMatch(wire, /Received|\\(?:x00|u0000)/);
    }
    // The fixture child writes a transcript and PID here if it starts; the
    // supervisor publishes the lease here before calling Node's spawn.
    assert.deepEqual(await readdir(join(f.home, "state", "sessions")), []);
    assert.deepEqual(await readdir(join(f.home, "state", "capsules")), []);
    c.child.stdin.end();
    assert.deepEqual(await c.exit, { code: 0, signal: null, stderr: "" });
  });
}));

test("MCP EOF drains accepted replies and rejects incomplete frames", () => fixture(async f => {
  await withServer(f, server, async c => {
    const replies = [c.request("initialize", init, "length"), c.request("resources/list"), c.request("ping")];
    c.child.stdin.end();
    const [initialized, resources, ping] = await Promise.all(replies);
    assert.equal(initialized.result.protocolVersion, "2025-11-25");
    assert.equal(resources.result.resources.length, 3);
    assert.deepEqual(ping.result, {});
    assert.equal((await c.exit).code, 0);
  });
  for (const truncated of ["{", "Content-Length: 8\r\n", "Content-Length: 8\r\n\r\n{}"]) {
    await withServer(f, server, async c => {
      c.child.stdin.end(truncated);
      assert.equal((await c.exit).code, 1);
    });
  }
  await withServer(f, server, async c => {
    await c.request("ping");
    c.child.stdin.write("Cont");
    await delay(10);
    // No LF or EOF: exceeding the header budget alone must close the server.
    c.child.stdin.write(`ent-Length: ${" ".repeat(8192)}`);
    assert.deepEqual(await once(c.child, "exit", { signal: AbortSignal.timeout(3000) }), [1, null]);
  });
}));

test("MCP drains a queued reply on EOF or fails a blocked drain by deadline or signal", () => fixture(async f => {
  await writeFile(join(f.home, "personas", "large.json"), JSON.stringify({
    id: "large", description: "x".repeat(1_000_000), prompt: "Private", model: "local/one",
  }));
  for (const how of ["resume", "timeout", "SIGTERM", "SIGINT"] as const) {
    await withServer(f, server, async c => {
      await c.request("ping");
      c.child.stdout.pause();
      const readable = once(c.child.stdout, "readable", { signal: AbortSignal.timeout(3000) });
      const request = encode({ jsonrpc: "2.0", id: "large", method: "resources/read", params: { uri: "larva://personas/large" } }, "length");
      if (how === "timeout") c.child.stdin.write(request);
      else c.child.stdin.end(request);
      try {
        await readable;
        c.child.stdout.pause();
        if (how === "timeout") c.child.stdin.end();
        assert.equal(c.replies.some(({ message }) => message.id === "large"), false);
        if (how === "resume") {
          c.child.stdout.resume();
          assert.deepEqual(await c.exit, { code: 0, signal: null, stderr: "" });
          assert.ok(c.replies.find(({ message }) => message.id === "large")?.message.result.contents[0].text.length > 1_000_000);
        } else {
          const started = performance.now();
          if (how !== "timeout") c.child.kill(how);
          assert.deepEqual(await once(c.child, "exit", { signal: AbortSignal.timeout(4000) }), [1, null]);
          assert.ok(performance.now() - started < (how === "timeout" ? 4000 : 1500), `blocked drain did not escape via ${how}`);
        }
      } finally { c.child.stdout.resume(); }
    });
  }
}));

test("MCP queues individually admissible replies under backpressure without reaping a live child", () => fixture(async f => {
  const description = "x".repeat(950_000);
  for (let i = 0; i < 5; ++i) {
    const id = `slow-reader-${i}`;
    await writeFile(join(f.home, "personas", `${id}.json`), JSON.stringify({ id, description, prompt: "Private", model: "local/one" }));
  }
  await withServer(f, server, async c => {
    const { structuredContent: { task_id, status } } = await c.call("larva_subagent", { ...input, cwd: f.work });
    assert.equal(status, "accepted");
    c.child.stdout.pause();
    const calls = Promise.all([c.call("larva_personas", { query: "slow-reader-" }), c.call("larva_personas", { query: "slow-reader-" })]);
    // Preserve the rejection while the client intentionally leaves stdout unread.
    void calls.catch(() => {});
    try { await delay(350); }
    finally { c.child.stdout.resume(); }
    const replies = await calls;
    assert.ok(replies.every(r => !r.isError && r.structuredContent.personas.length === 5));
    assert.ok(replies.reduce((size, r) => size + Buffer.byteLength(JSON.stringify(r)), 0) > 8 * 1024 * 1024);
    assert.equal((await c.call("larva_subagent_status", { task_id })).structuredContent.runs[0].status, "running");
    c.child.stdin.end();
    assert.equal((await c.exit).code, 0);
    await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
  });
}));

test("MCP paginates resources and cancels only the specified request", () => fixture(async f => {
  await Promise.all(Array.from({ length: 55 }, (_, i) => {
    const id = `worker-${String(i).padStart(2, "0")}`;
    return writeFile(join(f.home, "personas", `${id}.json`), JSON.stringify({ id, description: id, prompt: "Private", model: "local/one" }));
  }));
  await withServer(f, server, async c => {
    await c.request("initialize", init);
    const { result: first } = await c.request("resources/list");
    assert.ok(first.nextCursor);
    const { result: last } = await c.request("resources/list", { cursor: first.nextCursor });
    const uris = [...first.resources, ...last.resources].map(resource => resource.uri);
    assert.equal(last.nextCursor, undefined);
    assert.equal(uris.length, 58);
    assert.equal(new Set(uris).size, uris.length);
    assert.deepEqual(uris.slice(0, 3), [panelUri, widgetUri, "larva://personas/worker"]);
    assert.equal(uris.at(-1), "larva://personas/worker-54");
    assert.equal((await c.request("resources/list", { cursor: 3 })).error.code, -32602);

    c.ignoreRoots();
    const id = c.nextRequestId;
    const pending = c.call("larva_subagent", input);
    const exited = assert.rejects(pending, /MCP exited \(0\/null\)/);
    await c.request("ping");
    assert.equal(c.rootsRequests.length, 1, "the request must reach the roots bridge before cancellation");
    const before = c.replies.length;
    for (const invalid of [null, 1.5, Number.MAX_SAFE_INTEGER + 1, true]) c.send({ id: invalid, method: "ping" }, "length");
    c.send({ id, method: "ping", params: [] }, "length");
    assert.deepEqual((await c.request("ping", {}, "length", { id: String(id) })).result, {});
    assert.deepEqual(c.replies.slice(before, -1).map(({ framing, message }) => [framing, message.id, message.error]), [
      ...Array.from({ length: 4 }, () => ["length", null, { code: -32600, message: "Invalid Request" }]),
      ["length", null, { code: -32600, message: "Request ID is already in use" }],
    ]);
    assert.deepEqual((await c.request("ping", {}, "length", { id: Number.MIN_SAFE_INTEGER })).result, {});
    c.send({ method: "notifications/cancelled", params: { requestId: id } }, "length");
    assert.deepEqual((await c.request("ping")).result, {});
    assert.equal(c.replies.some(({ message }) => message.id === id), false);
    const live = await c.call("larva_subagent", { ...input, cwd: f.work });
    assert.equal(live.isError, false);
    c.child.stdin.end();
    assert.equal((await c.exit).code, 0);
    await exited;
  });
}));

for (const [name, count, framing] of [["larva_personas", 9, "line"], ["search_mentions", 3, "length"]] as const) {
  test(`MCP isolates oversized ${name} replies without interrupting an owned child`, () => fixture(async f => {
    const description = "é".repeat(485_000);
    // Each source is valid and under 1 MiB. The persona list sends nine
    // descriptions; mention links carry each of three descriptions four times.
    for (let i = 0; i < count; i++) {
      const id = `catalog-${i}`;
      const source = JSON.stringify({ id, description, prompt: "Private", model: "local/one" });
      assert.ok(Buffer.byteLength(source) < 1024 * 1024);
      await writeFile(join(f.home, "personas", `${id}.json`), source);
    }
    await withServer(f, framing === "length" ? await f.bundle() : server, async c => {
      const { isError, structuredContent: { task_id, status } } = await c.call("larva_subagent", { ...input, cwd: f.work });
      assert.equal(isError, false);
      assert.equal(status, "accepted");
      const pid = Number(await readFile(`${task_id}.pid`, "utf8"));
      const small = await c.call(name, { query: "catalog-0" }, framing);
      assert.equal(small.isError, false);
      const matches = name === "larva_personas" ? small.structuredContent.personas : small.structuredContent.items;
      assert.equal(matches.length, 1);
      assert.ok(matches[0].description === description, "in-budget results retain the full description");

      const id = c.nextRequestId;
      const reply = await c.request("tools/call", { name, arguments: { query: "catalog-" } }, framing);
      assert.equal(reply.id, id);
      assert.equal(reply.error, undefined);
      assert.equal(reply.result.isError, true);
      assert.match(reply.result.content[0].text, /response.*limit.*narrow the query/i);
      assert.equal(reply.result.structuredContent.error.details.matches, count);
      assert.ok(encode(reply, framing).length < 1024);
      assert.deepEqual((await c.request("ping", {}, framing)).result, {});
      assert.equal((await c.call("larva_subagent_status", { task_id })).structuredContent.runs[0].status, "running");
      process.kill(pid, "SIGUSR2");
      const settled = await c.call("larva_subagent_wait", { task_ids: [task_id] });
      assert.equal(settled.structuredContent.terminal_outputs[task_id].result_text, `result: ${input.task}`);
      c.child.stdin.end();
      assert.deepEqual(await c.exit, { code: 0, signal: null, stderr: "" });
    });
  }));
}

test("MCP admits IDs by encoded byte length and correlates reply overflow in both framings", () => fixture(async f => {
  const cap = 8 * 1024 * 1024, idCap = 1024;
  const id = 'é"'.repeat(255) + "é";
  assert.equal(Buffer.byteLength(JSON.stringify(id)), idCap);
  const overLimit = id + "x";
  assert.equal(Buffer.byteLength(JSON.stringify(overLimit)), idCap + 1);
  const ping = { jsonrpc: "2.0", id: "", method: "ping" };

  // Eight admissible files yield a catalog whose reply fits with a numeric ID
  // but runs out of room when the transport adds the maximum string ID.
  const count = 8;
  const description = "é".repeat((cap / count - 240) / 2);
  for (let i = 0; i < count; i++) {
    const id = `catalog-${i}`;
    const source = JSON.stringify({ id, description, prompt: "Private", model: "local/one" });
    assert.ok(Buffer.byteLength(source) < 1024 * 1024);
    await writeFile(join(f.home, "personas", `${id}.json`), source);
  }
  for (const framing of ["line", "length"] as const) {
    await withServer(f, framing === "line" ? server : await f.bundle(), async c => {
      const { isError, structuredContent: { task_id, status } } = await c.call("larva_subagent", { ...input, cwd: f.work }, framing);
      assert.equal(isError, false);
      assert.equal(status, "accepted");
      assert.deepEqual(await c.request("ping", {}, framing, { id }), { jsonrpc: "2.0", id, result: {} });

      const params = { name: "larva_personas", arguments: { query: "catalog-" } };
      const numeric = await c.request("tools/call", params, framing);
      assert.equal(numeric.result.isError, false);
      assert.equal(numeric.result.structuredContent.personas.length, count);
      assert.ok(encode(numeric, framing).length <= cap);
      assert.ok(encode({ ...numeric, id }, framing).length > cap);
      const overflow = await c.request("tools/call", params, framing, { id });
      assert.deepEqual(overflow, { jsonrpc: "2.0", id, error: { code: -32603, message: "Response exceeds the transport limit." } });
      assert.ok(encode(overflow, framing).length <= cap);

      const nearFrameCap = "x".repeat(cap - encode(ping, framing).length - 64);
      const before = c.replies.length;
      for (const id of [overLimit, nearFrameCap]) c.send({ id, method: ping.method }, framing);
      assert.deepEqual((await c.request("ping", {}, framing)).result, {});
      const rejected = c.replies.slice(before, -1);
      assert.equal(rejected.length, 2);
      for (const reply of rejected) {
        assert.equal(reply.framing, framing);
        assert.deepEqual(reply.message.error, { code: -32600, message: "Invalid Request" });
        assert.equal(reply.message.id, null);
        assert.equal(reply.message.result, undefined);
      }
      const small = await c.call("larva_personas", { query: "catalog-0" }, framing);
      assert.equal(small.isError, false);
      const matches = small.structuredContent.personas;
      assert.equal(matches.length, 1);
      assert.ok(matches[0].description === description, "in-budget results retain the full description");
      assert.equal((await c.call("larva_subagent_status", { task_id }, framing)).structuredContent.runs[0].status, "running");
      c.child.stdin.end();
      assert.deepEqual(await c.exit, { code: 0, signal: null, stderr: "" });
      await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
    });
  }
}));

test("MCP accepts cancellation of an activity request without disrupting other calls", () => fixture(async f => {
  await withServer(f, server, async c => {
    const { structuredContent: { task_id, status } } = await c.call("larva_subagent", { ...input, cwd: f.work });
    assert.equal(status, "accepted");
    const row = JSON.stringify({ type: "custom", data: "x".repeat(32_000) }) + "\n";
    await appendFile(task_id, row.repeat(256));
    const id = c.nextRequestId;
    const pending = c.call("larva_subagent_activity", { task_id });
    const disconnected = assert.rejects(pending, /MCP exited \(0\/null\)/);
    await c.request("ping"); // Dispatch activity before sending its cancellation.
    c.send({ method: "notifications/cancelled", params: { requestId: id } }, "line");
    assert.equal((await c.call("larva_subagent_activity", { task_id })).structuredContent.status, "success");
    assert.equal(c.replies.some(({ message }) => message.id === id), false);
    c.child.stdin.end();
    await disconnected;
    assert.equal((await c.exit).code, 0);

    // Observe the real inspector's cancellation outcome without the transport's
    // reply suppression. Once the inspector step lands, dropping the signal in
    // the MCP handler diverges from this direct read with the same signal.
    const supervisor = new SubagentSupervisor({ env: f.env });
    const tools = createMcpTools(supervisor, new PersonaStore(f.home), 8 * 1024 * 1024);
    const controller = new AbortController(), { signal } = controller;
    const reason = new LarvaError("LARVA_CHILD_CANCELLED", "Activity cancelled by test caller.");
    const direct = inspectSubagentActivity(f.home, Object.defineProperty({ task_id }, "signal", { value: signal }));
    const wrapped = tools.call("larva_subagent_activity", { task_id }, undefined, signal);
    controller.abort(reason);
    const expected = await direct.then(mcpActivityResult, error => {
      assert.equal(error, reason);
      return { isError: true, structuredContent: toErrorEnvelope(reason) };
    });
    const observed = await wrapped;
    assert.ok(isRecord(observed));
    assert.equal(observed.isError, expected.isError);
    assert.deepEqual(observed.structuredContent, expected.structuredContent);
  });
}));

test("MCP pages activity segments by UTF-16 length and marks partial inspection and cancelled completion as errors", () => fixture(async f => {
  await withServer(f, server, async c => {
    const cancelled = await c.call("larva_subagent", { ...input, task: "abort-task", cwd: f.work, wait_for_completion: true });
    assert.equal(cancelled.structuredContent.status, "cancelled");
    assert.equal(cancelled.isError, true);
    const task_id = join(f.home, "state", "sessions", "recorded.jsonl");
    const payload = { example: "界".repeat(4000) }; // Multibyte text must not shorten the page.
    const saved = JSON.stringify(payload);
    await writeFile(task_id, [
      JSON.stringify({ type: "session", id: "activity-fixture", version: 3, cwd: f.work }),
      JSON.stringify({ type: "message", id: "row", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: {
        role: "assistant", content: [{ type: "toolCall", id: "read", name: "read", arguments: payload }],
      } }),
      "malformed row", "",
    ].join("\n"));
    const read = (args: object) => c.call("larva_subagent_activity", { task_id, ...args });
    const args = { tool_call_id: "read", segment_part: "args", length: 4000 };
    const first = await read(args);
    assert.equal(first.isError, false);
    assert.equal(first.content[0].text, "Recorded tool call details.");
    const page = first.structuredContent.call.segment;
    assert.equal(page.offset_units, "UTF-16 code units");
    assert.equal(page.offset, 0);
    assert.equal(page.length, args.length);
    assert.equal(page.total_chars, saved.length);
    assert.equal(page.text, saved.slice(0, args.length));
    assert.equal(page.has_more, true);
    assert.equal(page.continuation_offset, args.length);

    const next = await read({ ...args, offset: page.continuation_offset, source_version: page.source_version });
    assert.equal(next.isError, false);
    const last = next.structuredContent.call.segment;
    assert.equal(last.offset, args.length);
    assert.equal(last.length, saved.length - args.length);
    assert.equal(last.text, saved.slice(args.length));
    assert.equal(last.has_more, false);
    assert.equal(last.continuation_offset, undefined);
    assert.equal((await read({ ...args, length: args.length + 1 })).structuredContent.error.code, "LARVA_BAD_INPUT");
    const partial = await read({ tool_call_id: "unobserved" });
    assert.equal(partial.structuredContent.status, "partial");
    assert.equal(partial.isError, true);
  });
}));

test("MCP appends existing GUI PATH fallbacks without duplicating a supplied directory", () => fixture(async f => {
  const local = join(f.home, ".local", "bin"), configured = join(f.home, ".pi", "agent", "bin");
  await Promise.all([local, configured].map(dir => mkdir(dir, { recursive: true })));
  const script = f.env.LARVA_PI_CLI_SCRIPT!;
  await chmod(script, 0o700);
  await symlink(script, join(local, "pi"));
  delete f.env.LARVA_PI_CLI_SCRIPT;
  f.env.PATH = configured;
  const expected = [configured, local];
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) {
    if ((await stat(dir).catch(() => undefined))?.isDirectory()) expected.push(dir);
  }
  await withServer(f, server, async c => {
    const { isError, structuredContent } = await c.call("larva_subagent", { ...input, task: "complete-path", cwd: f.work, wait_for_completion: true });
    assert.equal(isError, false, JSON.stringify(structuredContent));
    assert.equal(structuredContent.status, "success");
    assert.equal(structuredContent.result_text, expected.join(delimiter));
  });
}));

test("MCP roots bridge uses the initiating framing and requires one usable workspace", () => fixture(async f => {
  await withServer(f, await f.bundle(), async c => {
    await c.request("initialize", { ...init, capabilities: {} });
    const denied = async (framing: Framing = "line") => {
      const reply = await c.call("larva_subagent", input, framing);
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent.error.code, "LARVA_CWD_REQUIRED");
    };
    await denied();
    assert.deepEqual(c.rootsRequests, []);
    await c.request("initialize", init);
    const good = { uri: pathToFileURL(f.work).href };
    for (const roots of [[], [good, { uri: "file:///missing" }], [{ uri: "https://example.com/" }], [null]]) {
      c.setRoots(roots);
      await denied();
    }
    c.setRoots([good]);
    const reply = await c.call("larva_subagent", { ...input, task: "complete-é", wait_for_completion: true }, "length");
    assert.equal(reply.isError, false);
    const terminal = reply.structuredContent;
    assert.equal(terminal.result_text, "result: complete-é");
    assert.deepEqual(c.rootsRequests, ["line", "line", "line", "line", "length"]);
    const { result: { tools } } = await c.request("tools/list");
    const schema = tools.find((tool: { name: string }) => tool.name === "larva_subagent_status").inputSchema;
    const validator = compile(schema);
    const { task_id } = terminal;
    const spawnSchema = tools.find((tool: { name: string }) => tool.name === "larva_subagent").inputSchema;
    const override = { ...input, task_id, task: "complete-overridden", model: "other/org/model", wait_for_completion: true };
    assert.ok(compile(spawnSchema).check(override));
    const settle = () => c.call("larva_subagent_cancel", { task_ids: [task_id], reason: "Join child cleanup before resume" });
    await settle();
    const resumed = await c.call("larva_subagent", override);
    assert.equal(resumed.isError, false, JSON.stringify(resumed));
    assert.equal((await c.call("larva_subagent_status", { task_id })).structuredContent.runs[0].model, override.model);
    const send = await c.call("larva_subagent_send", { task_id, message: "Reject stray model", model: override.model });
    assert.equal(send.structuredContent.error.code, "LARVA_BAD_INPUT");
    const statusCases = [
      [{ task_id, scope: "recent" }, false], [{ task_id, limit: 1 }, false], [{ task_id, detail: "full" }, false],
      [{ task_id }, true], [{ scope: "recent", limit: 1 }, true],
    ] as const;
    for (const [args, valid] of statusCases) {
      assert.equal(validator.check(args), valid, JSON.stringify(args));
      const status = await c.call("larva_subagent_status", args);
      assert.equal(status.isError, !valid, JSON.stringify(args));
      if (valid) assert.equal(status.structuredContent.runs[0].cwd, f.work);
      else assert.deepEqual(status.structuredContent.error, { code: "LARVA_BAD_INPUT", message: "Invalid arguments for larva_subagent_status." });
    }
    const activity = await c.call("larva_subagent_activity", { task_id: terminal.task_id });
    assert.equal(activity.structuredContent.status, "success");
    // An unanswered roots request must not hold shutdown open for the request timeout.
    c.ignoreRoots();
    const pending = c.call("larva_subagent", input);
    const disconnected = assert.rejects(pending, /MCP exited \(0\/null\)/);
    await c.request("ping");
    c.child.stdin.end();
    assert.equal((await c.exit).code, 0);
    await disconnected;
  });
}));

test("Pi MCP client negotiates stateful stdio and spawns in its advertised root", () => fixture(async f => {
  const protocolVersion = "2024-11-05";
  const client = new McpClient({
    name: "larva-test", version: "1", protocolVersion, requestTimeoutMs: 7000,
    roots: [{ uri: pathToFileURL(f.work).href }],
  });
  const transport = new StdioTransport({
    command: process.execPath, args: [join(repo, "dist", "cli.mjs"), "mcp"], cwd: f.host,
    inheritEnv: false,
    env: Object.fromEntries(Object.entries(f.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  });
  try {
    assert.equal((await client.connect(transport)).protocolVersion, protocolVersion);
    const { isError, structuredContent } = await client.callTool("larva_subagent", {
      ...input, task: "complete-from-root", wait_for_completion: true,
    });
    assert.equal(isError, false, JSON.stringify(structuredContent));
    assert.ok(isRecord(structuredContent));
    assert.equal(structuredContent.status, "success");
    assert.equal(structuredContent.result_text, "result: complete-from-root");
    assert.ok(typeof structuredContent.task_id === "string");
    const [header] = (await readFile(structuredContent.task_id, "utf8")).split("\n", 1);
    assert.equal(JSON.parse(header).cwd, f.work);
  } finally { await client.close(); }
}));

test("MCP panel pages disk sessions and merges live epochs into active and recent replies", () => fixture(async f => {
  await withServer(f, await f.bundle(), async c => {
    const spawn = () => c.call("larva_subagent", { ...input, cwd: f.work });
    const first = (await spawn()).structuredContent;
    const second = (await spawn()).structuredContent;
    const guards = [first, second].map(({ task_id, run_epoch }) => ({ task_id, run_epoch }));
    assert.ok(guards.every(({ task_id, run_epoch }) => task_id && run_epoch));
    const panel = (args: object) => c.call("larva_subagent_panel", args);
    const exactEpochs = (runs: typeof guards) => runs.map(({ task_id, run_epoch }) => ({ task_id, run_epoch }));
    const active = await panel({ scope: "active", limit: 1 });
    assert.equal(active.isError, false);
    assert.deepEqual(exactEpochs(active.structuredContent.runs), [guards[1], guards[0]]);
    assert.deepEqual(Object.keys(active.structuredContent).sort(), ["runs", "startup_failures"]);
    const status = await c.call("larva_subagent_status", { scope: "active", limit: 1 });
    assert.deepEqual(exactEpochs(status.structuredContent.runs), [guards[1]]);

    const disk = { scope: "disk", limit: 1 };
    const entries = await panel(disk);
    assert.equal(entries.isError, false);
    const { next_cursor, disk_sessions } = entries.structuredContent;
    assert.equal(disk_sessions.length, 1);
    assert.equal(next_cursor, disk_sessions[0].task_id);
    assert.equal(next_cursor, second.task_id);
    const next = await panel({ ...disk, cursor: next_cursor });
    assert.deepEqual(next.structuredContent.disk_sessions.map(({ task_id }: { task_id: string }) => task_id), [first.task_id]);
    assert.equal(next.structuredContent.next_cursor, undefined);

    const complete = (task: string) => c.call("larva_subagent", { ...input, cwd: f.work, task, wait_for_completion: true });
    assert.equal((await complete("complete-earlier")).isError, false);
    const terminal = (await complete("complete-latest")).structuredContent;
    assert.equal(terminal.status, "success");
    const recent = await panel({ scope: "recent", limit: 1 });
    assert.equal(recent.isError, false);
    assert.deepEqual(Object.keys(recent.structuredContent).sort(), ["runs", "startup_failures"]);
    assert.deepEqual(exactEpochs(recent.structuredContent.runs), [...exactEpochs([terminal]), ...guards]);
    const exact = await panel({ task_id: first.task_id });
    assert.deepEqual(exactEpochs(exact.structuredContent.runs), [guards[0]]);

    const invalid = { task_id: "relative.jsonl", run_epoch: first.run_epoch };
    const pinned = await panel({ run_epochs: [guards[0], invalid] });
    assert.equal(pinned.isError, false);
    assert.deepEqual(pinned.structuredContent.runs.map(({ task_id }: { task_id: string }) => task_id), [first.task_id]);
    const [rowError] = pinned.structuredContent.row_errors;
    assert.deepEqual([rowError.task_id, rowError.run_epoch, rowError.ok, rowError.error.code],
      [invalid.task_id, invalid.run_epoch, false, "LARVA_BAD_INPUT"]);
    const { result: { tools } } = await c.request("tools/list");
    const schema = tools.find((tool: { name: string }) => tool.name === "larva_subagent_panel").inputSchema;
    const validator = compile(schema);
    for (const args of [{ run_epochs: guards, cursor: next_cursor }, { slice: { ...guards[0], source: "prompt" }, cursor: next_cursor },
      { scope: "active", extra: true }, { task_id: first.task_id, detail: "full" }]) {
      assert.equal(validator.check(args), false);
      assert.equal((await panel(args)).structuredContent.error.code, "LARVA_BAD_INPUT");
    }
    assert.equal((await panel({ scope: "recent", cursor: next_cursor })).structuredContent.error.code, "LARVA_BAD_INPUT");
  });
}));

test("MCP observes a notify only in the bounded live interaction history", () => fixture(async f => {
  await withServer(f, server, async c => {
    await c.request("initialize", init);
    const accepted = await c.call("larva_subagent", { ...input, cwd: f.work, task: "uplink-burst" });
    const { task_id, run_epoch } = accepted.structuredContent;
    let status;
    const deadline = performance.now() + 3_000;
    for (;;) {
      status = await c.call("larva_subagent_status", { task_id });
      if (status.structuredContent.runs[0].interactions?.at(-1)?.kind === "notify") break;
      assert.ok(performance.now() < deadline, "notify did not reach the run snapshot");
      await delay(10);
    }
    const [live] = status.structuredContent.runs;
    assert.equal(live.status, "running");
    assert.equal(live.pending_input, undefined);
    assert.deepEqual(live.interactions.map(({ uplink_id }: { uplink_id: string }) => uplink_id),
      [...Array.from({ length: 24 }, (_, i) => `report-${i + 2}`), "notice"]);
    const { kind, direction, message } = live.interactions.at(-1);
    assert.deepEqual([kind, direction, message], ["notify", "child_to_parent", "x".repeat(600)]);
    const waiting = await c.call("larva_subagent_wait", { task_ids: [task_id], timeout_ms: 50 });
    assert.deepEqual(waiting.structuredContent, { runs: [live], ready: false, timed_out: true, terminal_outputs: {} });
    const pinned = await c.call("larva_subagent_panel", { run_epochs: [{ task_id, run_epoch }] });
    assert.deepEqual(pinned.structuredContent, { runs: [live], startup_failures: [], row_errors: [] });
    assert.equal((await c.request("ping")).error, undefined);
    assert.deepEqual(c.replies.filter(({ message }) => message.method !== undefined), []);
  });
}));

test("MCP first_error returns settled outputs when the last live sibling succeeds", () => fixture(async f => {
  await withServer(f, await f.bundle(), async c => {
    const spawn = (task: string, wait_for_completion: boolean) => c.call("larva_subagent", { ...input, cwd: f.work, task, wait_for_completion });
    const first = await spawn("complete-first", true), last = await spawn("last", false);
    const task_ids = [first.structuredContent.task_id, last.structuredContent.task_id];
    const wait = (timeout_ms: number) => c.call("larva_subagent_wait", { task_ids, return_when: "first_error", timeout_ms });
    const waiting = wait(60_000);
    const expired = await wait(25);
    assert.deepEqual(expired.structuredContent.runs.map((run: { status: string }) => run.status), ["success", "running"]);
    assert.deepEqual([expired.structuredContent.ready, expired.structuredContent.timed_out], [false, true]);
    assert.equal(expired.content[0].text, "Wait not ready (timed out); 2 run snapshots.");
    process.kill(Number(await readFile(`${task_ids[1]}.pid`, "utf8")), "SIGUSR2");
    const result = await waiting;
    assert.equal(result.content[0].text, "Wait settled with no errors; 2 run snapshots.");
    const { ready, timed_out, terminal_outputs } = result.structuredContent;
    assert.deepEqual([ready, timed_out], [false, false]);
    assert.deepEqual(task_ids.map(id => [terminal_outputs[id].status, terminal_outputs[id].output_state, terminal_outputs[id].result_text]),
      [["success", "inline", "result: complete-first"], ["success", "inline", "result: last"]]);
  });
}));

test("MCP wait applies one deadline to readiness and output; panel pins and evicts by run epoch", { timeout: 18_000 }, () => fixture(async f => {
  await withServer(f, await f.bundle(), async c => {
    const call = async (name: string, args: object) => {
      const result = await c.call(name, args);
      assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    const first = await call("larva_subagent", { ...input, cwd: f.work, task: "hold-output" });
    assert.equal(first.status, "accepted");
    const { task_id, run_epoch } = first;
    const task_ids = [task_id];
    const pid = Number(await readFile(`${task_id}.pid`, "utf8"));
    assert.equal((await call("larva_subagent_wait", { task_ids, timeout_ms: 0 })).timed_out, true);
    const start = performance.now();
    const waiting = call("larva_subagent_wait", { task_ids, timeout_ms: 500 });
    await delay(250);
    process.kill(pid, "SIGUSR2");
    const snapshot = await waiting;
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 430 && elapsed < 680, `single 500ms deadline took ${elapsed}ms`);
    assert.equal(snapshot.ready, true);
    assert.equal(snapshot.terminal_outputs[task_id].output_state, "pending");
    process.kill(pid, "SIGWINCH");
    const ready = await call("larva_subagent_wait", { task_ids, return_when: "any" });
    assert.equal(ready.terminal_outputs[task_id].result_text, "result: hold-output");
    const again = await call("larva_subagent_wait", { task_ids, timeout_ms: 0 });
    assert.deepEqual(again.terminal_outputs, ready.terminal_outputs);
    const settle = async () => call("larva_subagent_cancel", { task_ids, reason: "Join completed ownership cleanup" });
    await settle();
    const guard = { task_id, run_epoch };
    const slice = { task_id, run_epoch, source: "prompt" };
    for (const args of [{ slice, task_id }, { slice, run_epochs: [guard] }, { slice, scope: "recent" }, { slice, limit: 1 },
      { slice: { ...slice, offset: -1 } }, { run_epochs: [guard], task_id }, { run_epochs: [guard], scope: "disk" },
      { run_epochs: [] }, { run_epochs: { [task_id]: run_epoch } },
      { run_epochs: [guard, { ...guard, run_epoch: "other" }] }, { run_epochs: [{ ...guard, extra: true }] },
      { task_id, run_epochs: [{ ...guard, task_id: join(dirname(task_id), "unrequested.jsonl") }] },
      { run_epochs: Array(26).fill(guard) }]) {
      const reply = await c.call("larva_subagent_panel", args);
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent.error.code, "LARVA_BAD_INPUT");
    }
    const panelSlice = await call("larva_subagent_panel", { slice });
    assert.equal(panelSlice.slice.state, "ok");
    assert.equal(panelSlice.slice.text, "hold-output");
    const pinned = (epoch: string) => call("larva_subagent_panel", { run_epochs: [{ task_id, run_epoch: epoch }] });
    const resume = (n: number) => call("larva_subagent", { ...input, task_id, task: `complete-${n}`, wait_for_completion: true });
    const newer = await resume(2);
    assert.notEqual(newer.run_epoch, run_epoch);
    const original = await pinned(run_epoch);
    assert.equal(original.runs[0].result_text, "result: hold-output");
    assert.equal(original.terminal_outputs, undefined);
    assert.equal((await call("larva_subagent_panel", { task_id })).runs[0].run_epoch, newer.run_epoch);
    await settle();
    for (let n = 3; n <= 26; n++) { await resume(n); await settle(); }
    const sessions = dirname(task_id), moved = join(sessions, "moved.jsonl"), dirAlias = join(sessions, "alias-dir");
    await rename(task_id, moved);
    await symlink(sessions, dirAlias, "dir");
    await symlink(moved, task_id);
    const corrupted = [task_id, join(dirAlias, "missing.jsonl")];
    const badRows = await call("larva_subagent_panel", { run_epochs: corrupted.map(task_id => ({ task_id, run_epoch: newer.run_epoch })) });
    assert.deepEqual(badRows.runs, []);
    assert.deepEqual(badRows.row_errors.map((row: { error: { code: string } }) => row.error.code), corrupted.map(() => "LARVA_SESSION_INVALID"));
    await rm(task_id);
    assert.deepEqual(await pinned(run_epoch), { runs: [], startup_failures: [], row_errors: [] });
    const mixed = await call("larva_subagent_panel", { run_epochs: [{ task_id, run_epoch: newer.run_epoch },
      { task_id: corrupted[1], run_epoch: newer.run_epoch }] });
    assert.equal(mixed.runs[0].result_text, "result: complete-2");
    assert.equal(mixed.row_errors[0].task_id, corrupted[1]);
    c.child.stdin.end();
    assert.equal((await c.exit).code, 0);
  });
}));

for (const how of ["EOF", "SIGTERM"] as const) {
  test(`MCP cancel preserves cleanup evidence and keeps serving; unsettled ${how} exits 1`, () => fixture(async f => {
    await withServer(f, await f.bundle(), async c => {
      const { structuredContent: first } = await c.call("larva_subagent", { ...input, cwd: f.work });
      const { structuredContent: second } = await c.call("larva_subagent", { ...input, cwd: f.work });
      assert.equal(first.status, "accepted"); assert.equal(second.status, "accepted");
      const { capsule_root } = JSON.parse(await readFile(`${first.task_id}.lock/lease.json`, "utf8"));
      // A live descendant PID is deliberately retained through shutdown. No unrelated process is signalled.
      const evidence = join(capsule_root, "descendants", "unconfirmed.json");
      await writeFile(evidence, JSON.stringify({ pid: process.pid }));
      const cancelled = await c.call("larva_subagent_cancel", { task_ids: [first.task_id], reason: "cancel", expected_run_epochs: [{ task_id: first.task_id, run_epoch: first.run_epoch }] });
      assert.equal(cancelled.isError, true);
      assert.deepEqual(cancelled.structuredContent.results, [{ task_id: first.task_id, outcome: "cleanup_unconfirmed" }]);
      const active = await c.call("larva_subagent_status", { scope: "active" });
      assert.equal(active.isError, false);
      const [tombstone, live] = [first, second].map(({ task_id }) =>
        active.structuredContent.runs.find((row: { task_id: string }) => row.task_id === task_id));
      assert.deepEqual([tombstone?.run_epoch, tombstone?.status, tombstone?.cleanup_unconfirmed],
        [first.run_epoch, "cancelled", true]);
      assert.deepEqual([live?.run_epoch, live?.status], [second.run_epoch, "running"]);
      if (how === "EOF") c.child.stdin.end(); else c.child.kill(how);
      assert.deepEqual(await c.exit, { code: 1, signal: null, stderr: "" });
      await access(evidence);
      await access(join(capsule_root, "owner.json"));
      await access(`${first.task_id}.lock/lease.json`);
      await assert.rejects(access(`${second.task_id}.lock`), { code: "ENOENT" });
    });
  }));
}

test("packaged MCP acknowledges a 72 KB follow-up and serves a concurrent ping", t => fixture(async f => {
  await withServer(f, join(repo, "plugins/codex/dist/mcp-server.mjs"), async c => {
    const { structuredContent: { task_id, run_epoch } } = await c.call("larva_subagent", { ...input, cwd: f.work });
    const message = "env=OPENAI_API_KEY=placeholder attachment=".padEnd(72_000, "a");
    const start = performance.now();
    const send = c.call("larva_subagent_send", { task_id, expected_run_epoch: run_epoch, delivery: "follow_up", message });
    const ping = c.request("ping");
    const [sendMs, pingMs] = await Promise.all([
      send.then(reply => {
        assert.deepEqual(reply.structuredContent, { task_id, run_epoch, delivery: "follow_up", status: "queued" });
        return performance.now() - start;
      }),
      ping.then(reply => { assert.deepEqual(reply.result, {}); return performance.now() - start; }),
    ]);
    t.diagnostic(`72 KB send ${sendMs.toFixed(2)} ms; concurrent ping ${pingMs.toFixed(2)} ms`);
    // Either reply can arrive first; the send receipt is downstream of redaction.
    assert.ok(Math.max(sendMs, pingMs) < 500);
    const status = await c.call("larva_subagent_status", { task_id });
    assert.match(status.structuredContent.runs[0].interactions.at(-1).message, /^env=\[REDACTED\] attachment=a/);
  });
}));

test("MCP EOF detaches a send already queued on an owned child and reaps the child", () => fixture(async f => {
  await withServer(f, await f.bundle(), async c => {
    const { structuredContent: { task_id, run_epoch } } = await c.call("larva_subagent", { ...input, cwd: f.work });
    const { child_pid } = JSON.parse(await readFile(`${task_id}.lock/lease.json`, "utf8"));
    const sendId = c.nextRequestId;
    const pending = c.call("larva_subagent_send", { task_id, expected_run_epoch: run_epoch, delivery: "follow_up",
      message: "Finish after release", wait_for_completion: true });
    const disconnected = assert.rejects(pending, /MCP exited \(0\/null\)/);
    const deadline = performance.now() + 3_000;
    for (;;) {
      const { structuredContent: { runs: [run] } } = await c.call("larva_subagent_status", { task_id });
      if (run.interactions?.some((item: { kind: string }) => item.kind === "follow_up")) break;
      assert.ok(performance.now() < deadline, "child did not acknowledge the send");
      await delay(10);
    }
    c.child.stdin.end();
    assert.deepEqual(await c.exit, { code: 0, signal: null, stderr: "" });
    await disconnected;
    assert.ok(!c.replies.some(reply => reply.message.id === sendId), "EOF must not return a terminal result for the detached send");
    assert.throws(() => process.kill(child_pid, 0), { code: "ESRCH" });
    await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
  });
}));

test("root CLI executes commands and reserves MCP stdout for JSON-RPC", () => fixture(async f => {
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args], { cwd: f.host, env: f.env, timeout: 4000 });
  assert.equal((await run("--version")).stdout, `${version}\n`);
  assert.match((await run("--help")).stdout, /larva persona validate/);
  const source = join(f.home, "sample.json");
  await writeFile(source, JSON.stringify({ id: "sample", description: "Sample persona", prompt: "Sample prompt", model: "local/one" }));
  const command = async (...args: string[]) => {
    const { stdout, stderr } = await run(...args, "--json");
    assert.equal(stderr, "");
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.ok, true);
    return envelope.data;
  };
  assert.equal((await command("persona", "validate", source))[0].id, "sample");
  assert.deepEqual((await command("persona", "put", source)).committed_ids, ["sample"]);
  assert.equal((await command("persona", "get", "sample")).prompt, "Sample prompt");
  assert.deepEqual((await command("persona", "list")).map((p: { id: string }) => p.id), ["sample", "worker"]);
  assert.deepEqual((await command("persona", "rm", "sample")).removed_ids, ["sample"]);
  assert.equal((await command("doctor")).ok, true);
  assert.equal((await command("gc", "--dry-run")).deleted_sessions, 0);
  await assert.rejects(run("mcp", "--json"), { code: 2, stdout: "", stderr: /LARVA_CLI_USAGE/ });
  await withServer(f, cli, async c => {
    const completed = await c.call("larva_subagent", { ...input, cwd: f.work, task: "complete from source", wait_for_completion: true });
    assert.equal(completed.structuredContent.status, "success");
    const live = await c.call("larva_subagent", { ...input, cwd: f.work });
    assert.equal(live.structuredContent.status, "accepted");
    const pending = c.call("larva_subagent_wait", {
      task_ids: [completed.structuredContent.task_id, live.structuredContent.task_id], return_when: "first_error", timeout_ms: 86_400_000,
    });
    const disconnected = assert.rejects(pending, /MCP exited \(0\/null\)/);
    assert.deepEqual((await c.request("ping")).result, {});
    c.child.kill("SIGINT");
    assert.deepEqual(await c.exit, { code: 0, signal: null, stderr: "" });
    await disconnected;
    await assert.rejects(access(`${live.structuredContent.task_id}.lock`), { code: "ENOENT" });
  }, ["mcp"]);
}));

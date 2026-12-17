import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { build } from "esbuild";
import { LarvaError } from "../../src/core/errors.ts";
import { ChildRpcClient, launchChild, previewToolArgs, sanitizeRpcError } from "../../src/runtime/child-rpc-client.ts";
import { discoverPiInstallation } from "../../src/runtime/pi-binary.ts";
import { childSettlementBarrier, PARENT_UPLINK_STATUS_KEY } from "../../src/runtime/settlement-barrier.ts";

const preload = fileURLToPath(new URL("../../src/child-rpc-preload.ts", import.meta.url));
const npmBin = fileURLToPath(new URL("../../node_modules/.bin", import.meta.url));
const limit = 1_048_576;
const cap = {
  capability: "larva-child-rpc-frame-preload-v1",
  max_record_bytes: limit,
  framing: "lf-only",
  terminal: "agent_settled",
};

function temporaryRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "larva-preload-")));
}

function fixture(root: string, capsule = join(root, "larva", "state", "capsules", `child-${process.pid}-0000000000000000`)) {
  const home = join(root, "larva");
  const agent = join(capsule, "agent");
  mkdirSync(agent, { recursive: true });
  const env = {
    HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", LARVA_HOME: home, LARVA_PI_CAPSULE_ROOT: capsule, LARVA_PI_LAUNCHED: "1",
  };
  const args = ["--mode", "rpc", "--larva-persona", "fixture"];
  const script = join(root, "writer.mjs");
  function run(source: string, override: NodeJS.ProcessEnv = env, argv = args) {
    writeFileSync(script, source);
    return spawnSync(process.execPath, ["--import", preload, script, ...argv], {
      cwd: root, env: override, encoding: "utf8", timeout: 10_000, maxBuffer: 3 * limit,
    });
  }
  return { home, capsule, agent, env, args, run };
}

const protocolError = {
  type: "larva_rpc_frame_error",
  error: { code: "LARVA_CHILD_PROTOCOL_FAILED", message: "Child RPC frame exceeds 1048576 bytes." },
};

test("standalone preload caps complete and fragmented UTF-8 frames, signaling loss and resuming at LF", () => {
  const root = temporaryRoot();
  try {
    const { run, capsule } = fixture(root);
    const child = run(String.raw`
      const prefix = '{"text":"';
      const exact = Buffer.from(prefix + 'é'.repeat(524282) + 'a"}');
      const split = exact.indexOf(0xc3) + 1;
      await new Promise(resolve => process.stdout.write(exact.subarray(0, split), resolve));
      process.stdout.write(exact.subarray(split));
      process.stdout.write('\n');
      process.stdout.write(exact);
      process.stdout.write('x');
      process.stdout.write('discarded-tail\n{"type":"following"}\n');
      process.stdout.write(Buffer.from([0xff, 0x0a]));
      const bridge = globalThis[Symbol.for('larva.pi.child-rpc-frame-preload.v1')];
      bridge.emit([{extra: 'z'.repeat(1048576)}]);
      process.stdout.write('{"type":"last"}\n');
    `);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "");
    const lines = child.stdout.trimEnd().split("\n");
    assert.equal(Buffer.byteLength(lines[0]!), limit);
    assert.equal(JSON.parse(lines[0]!).text, "é".repeat(524282) + "a");
    assert.deepEqual(lines.slice(1).map(line => JSON.parse(line)), [
      protocolError, { type: "following" },
      { ...protocolError, error: { ...protocolError.error, message: "Child RPC frame is not a UTF-8 JSON object." } },
      protocolError, { type: "last" },
    ]);
    assert.deepEqual(readdirSync(capsule), ["agent"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("standalone handshake and terminal synthesis preserve the definitive Pi settlement boundary", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const child = run(`
      const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
      send({ type: 'response', command: 'get_state', id: 'state', success: true, data: { model: 'sample' } });
      send({ type: 'response', command: 'get_state', id: 'failed', success: false });
      send({ type: 'agent_end', willRetry: true });
      send({ type: 'agent_end', willRetry: false });
      send({ type: 'agent_settled', aborted: true, ignored: 'redundant' });
      send({ type: 'agent_settled', aborted: false });
    `);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(child.stdout.trimEnd().split("\n").map(line => JSON.parse(line)), [
      { type: "response", command: "get_state", id: "state", success: true, data: { model: "sample", larvaChildRpcFrame: cap } },
      { type: "response", command: "get_state", id: "failed", success: false },
      { type: "agent_end", willRetry: true },
      { type: "agent_end", willRetry: false },
      { type: "agent_settled", aborted: true },
      { type: "agent_settled", aborted: false },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("orphan guard exits after stdin EOF even if active work keeps the child alive", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const child = run(`
      process.stdin.resume();
      process.stdin.on('end', () => process.stdout.write('{"type":"eof"}\\n'));
      setInterval(() => {}, 1000);
    `);
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { type: "eof" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preload leaves non-RPC invocations untouched and does not write child_self.json", () => {
  const root = temporaryRoot();
  try {
    const { run, capsule, env, args } = fixture(root);
    const nonRpc = run("process.stdout.write('ordinary output');", env, []);
    assert.equal(nonRpc.status, 0, nonRpc.stderr);
    assert.equal(nonRpc.stdout, "ordinary output");
    const unlaunched = run("process.stdout.write('plain rpc');", { ...env, LARVA_PI_LAUNCHED: undefined }, args);
    assert.equal(unlaunched.status, 0, unlaunched.stderr);
    assert.equal(unlaunched.stdout, "plain rpc");
    assert.deepEqual(readdirSync(capsule), ["agent"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preload projects oversized event frames and chunks oversized get_last_assistant_text", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const huge = "x".repeat(limit + 1024);
    const child = run(`
      const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
      const huge = ${JSON.stringify(huge)};
      send({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'bash',
        isError: false,
        durationMs: 12,
        args: { token: 'secret-token', AWS_SECRET_ACCESS_KEY: 'opaque-key', AWS_WEB_IDENTITY_TOKEN_FILE: '/fixture/token', command: 'echo ok' },
        result: { content: [{ type: 'text', text: huge }] },
      });
      send({ type: 'response', command: 'prompt', id: 'p1', success: true, data: { disposition: 'started' } });
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ready' }] } });
      send({ type: 'response', command: 'get_last_assistant_text', id: 'g1', success: true, data: { text: huge } });
    `);
    assert.equal(child.status, 0, child.stderr);
    const frames = child.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
    const toolEnd = frames.find(f => f.type === "tool_execution_end");
    assert.deepEqual(toolEnd.args, { token: "[REDACTED]", AWS_SECRET_ACCESS_KEY: "[REDACTED]",
      AWS_WEB_IDENTITY_TOKEN_FILE: "/fixture/token", command: "echo ok" });
    assert.deepEqual(JSON.parse(previewToolArgs({ args: toolEnd.args, HF_TOKEN: "opaque-hf" })!),
      { args: toolEnd.args, HF_TOKEN: "[REDACTED]" });
    assert.equal(sanitizeRpcError('Request failed: AWS_SESSION_TOKEN="opaque session" AWS_REGION=local'),
      "Request failed: [REDACTED] AWS_REGION=local");
    assert.equal(toolEnd.result.content[0].text.length, 1000);
    const chunks = frames.filter(f => f.type === "larva_assistant_text_chunk");
    assert.ok(chunks.length > 1);
    assert.equal(chunks.map(c => c.text).join(""), huge);
    const reply = frames.find(f => f.type === "response" && f.id === "g1");
    assert.deepEqual(reply.data, { chunked: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preload preserves start-frame timeout arguments beyond the compact preview window", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const child = run(String.raw`
      for (const padding of ['', 'x'.repeat(${limit})]) {
        const args = { padding, ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => ['arg' + i, 'v'])), timeout: 2400.5, timeout_ms: 2700000 };
        process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'call', args }) + '\n');
        if (padding) {
          for (const invalid of [0, -1, null, Infinity]) {
            process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'invalid',
              args: { ...args, timeout: invalid, timeout_ms: invalid } }) + '\n');
          }
        }
      }
    `);
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const frames = child.stdout.trimEnd().split("\n").map(line => {
      assert.ok(Buffer.byteLength(line) <= limit);
      return JSON.parse(line);
    });
    assert.deepEqual(frames.map(f => [f.type, f.args.timeout, f.args.timeout_ms]), [
      ...Array.from({ length: 2 }, () => ["tool_execution_start", 2400.5, 2700000]),
      ...Array.from({ length: 4 }, () => ["tool_execution_start", undefined, undefined]),
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preload retains only bounded canonical attribution on normal and oversized authoritative frames", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const child = run(`
      const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
      const huge = 'x'.repeat(${limit + 1});
      const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cacheWrite1h: 1, reasoning: 0,
        imageOutput: -1, extra: 'drop', cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 5, totalFromProvider: true, extra: 'drop' } };
      for (const text of ['short', huge]) {
        const message = { role: 'assistant', provider: 'p', model: 'alias', responseModel: '😀'.repeat(64), usage, content: [{ type: 'text', text }] };
        send({ type: 'message_end', message });
        send({ type: 'entry_appended', entry: { type: 'usage', id: 'i', kind: 'cache_warm', provider: 'p', model: 'm', usage,
          note: '\\x9d0;hidden title\\x9c\\x1b[31m' + '😀'.repeat(161) + '\\x1b[0m', text } });
        if (text === huge) {
          send({ type: 'message_end', message: { ...message, role: 'toolResult' } });
          send({ type: 'turn_end', message });
          send({ type: 'agent_end', messages: [message] });
          send({ type: 'message_update', message });
          send({ type: 'entry_appended', entry: { type: 'compaction', usage, text } });
          send({ type: 'compaction_end', result: { usage, text } });
        }
      }
      send({ type: 'message_end', message: { role: 'assistant', provider: 'é'.repeat(129), model: 'alias', responseModel: '😀'.repeat(65), usage: { ...usage, input: -1 } } });
      send({ type: 'entry_appended', entry: { type: 'usage', id: 'é'.repeat(129), kind: 'é'.repeat(129), provider: 'p', model: 'é'.repeat(129), usage } });
      send({ type: 'message_end', message: { role: 'toolResult', usage } });
      send({ type: 'turn_end', message: { usage }, toolResults: [{ usage }] });
      send({ type: 'agent_end', messages: [{ usage }] });
      send({ type: 'message_update', usage, message: { usage }, assistantMessageEvent: { type: 'text_delta', delta: 'text', partial: { usage } } });
      send({ type: 'entry_appended', entry: { type: 'compaction', usage } });
      send({ type: 'compaction_end', usage, result: { usage } });
      const telemetry = { toolName: 'read', toolCallId: 'read-1', args: { path: 'example' } };
      const result = { content: [{ type: 'text', text: 'tool output' }], usage };
      send({ ...telemetry, type: 'tool_execution_update', usage, partialResult: result });
      send({ ...telemetry, type: 'tool_execution_end', usage, result, durationMs: 55, isError: false });
    `);
    assert.equal(child.status, 0, child.stderr);
    const frames = child.stdout.trimEnd().split("\n").map(line => {
      assert.ok(Buffer.byteLength(line) <= limit);
      return JSON.parse(line);
    });
    const canonical = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cacheWrite1h: 1,
      reasoning: 0, cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 5, totalFromProvider: true } };
    for (const i of [0, 2]) {
      const { provider, model, responseModel, usage } = frames[i].message;
      assert.deepEqual({ provider, model, responseModel, usage }, { provider: "p", model: "alias", responseModel: "😀".repeat(64), usage: canonical });
      assert.deepEqual(frames[i + 1].entry, { type: "usage", id: "i", kind: "cache_warm", provider: "p", model: "m", usage: canonical, note: "😀".repeat(160) });
    }
    assert.deepEqual(frames.slice(4, 8).map(f => f.type), ["message_end", "turn_end", "agent_end", "message_update"]);
    assert.ok(frames.slice(4, 8).every(f => !Object.hasOwn(f.message ?? f.messages[0], "usage")));
    assert.deepEqual(frames.slice(8), [{ type: "message_end", message: { role: "assistant" } },
      { type: "entry_appended", entry: { type: "usage", provider: "p", usage: canonical } },
      { type: "message_end", message: { role: "toolResult" } }, { type: "turn_end", message: {}, toolResults: [{}] },
      { type: "agent_end", messages: [{}] }, { type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "text", partial: {} } },
      { type: "entry_appended", entry: { type: "compaction" } }, { type: "compaction_end", result: {} },
      { toolName: "read", toolCallId: "read-1", args: { path: "example" }, type: "tool_execution_update",
        partialResult: { content: [{ type: "text", text: "tool output" }] } },
      { toolName: "read", toolCallId: "read-1", args: { path: "example" }, type: "tool_execution_end", durationMs: 55, isError: false,
        result: { content: [{ type: "text", text: "tool output" }] } }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preload rejects invalid reported models without falling back to the requested model", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 } };
    const cases = [
      ...["x".repeat(257), "\ud800", "   ", 123, false, 0].map(responseModel => ({ model: "alias", responseModel })),
      { model: "alias" }, { model: "alias", responseModel: null }, { model: "alias", responseModel: "" },
      { model: "x".repeat(257), responseModel: "reported" },
    ];
    const child = run(String.raw`
      for (const text of ['short', 'x'.repeat(${limit + 1})]) {
        for (const identity of ${JSON.stringify(cases)}) {
          const message = { role: 'assistant', provider: 'p', usage: ${JSON.stringify(usage)}, ...identity, content: [{ type: 'text', text }] };
          process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\n');
        }
      }
    `);
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const frames = child.stdout.trimEnd().split("\n").map(line => {
      assert.ok(Buffer.byteLength(line) <= limit);
      const { type, message: { content, ...attribution } } = JSON.parse(line);
      return { type, attribution, text: content[0].text };
    });
    const expected = [...Array.from({ length: 6 }, () => ({})), { model: "alias" }, { model: "alias" },
      { model: "alias", responseModel: "" }, { responseModel: "reported" }];
    assert.deepEqual(frames, ["short", "x".repeat(1000)].flatMap(text => expected.map(identity => ({
      type: "message_end", attribution: { role: "assistant", provider: "p", usage, ...identity }, text,
    }))));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preload preserves model identities and usage at the byte limit, including expanding projections", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const usage = { input: 100000, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 100009,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 } };
    const message = { role: "assistant", provider: "openai", model: "gpt-4o", responseModel: "gpt-4o-2024-08-06", usage };
    const child = run(String.raw`
      import assert from 'node:assert/strict';
      const frame = { type: 'message_end', message: { ...${JSON.stringify(message)}, content: [{ type: 'text', text: '' }] } };
      for (const mode of ['native', 'projection', 'transform']) {
        if (mode === 'transform') {
          const bridge = globalThis[Symbol.for('larva.pi.child-rpc-frame-preload.v1')];
          bridge.configure(frame => [{ ...frame, transformed: true }]);
        }
        for (const size of [${limit - 1}, ${limit}, ${limit + 1}]) {
          // A valid equivalent JSON number grows when the native parser and
          // canonical usage projection re-encode it.
          const encode = () => mode === 'projection' ? JSON.stringify(frame).replace('"input":100000', '"input":1e5') : JSON.stringify(frame);
          frame.message.content[0].text = '';
          frame.message.content[0].text = 'x'.repeat(size - Buffer.byteLength(encode()));
          const record = encode();
          assert.equal(Buffer.byteLength(record), size);
          process.stdout.write(record + '\n');
        }
      }
    `);
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const lines = child.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 9);
    for (const [i, line] of lines.entries()) {
      assert.ok(Buffer.byteLength(line) <= limit);
      const { type, transformed, message: projected } = JSON.parse(line);
      assert.equal(type, "message_end"); // No larva_rpc_frame_error at any boundary.
      const { content, ...identityAndUsage } = projected;
      assert.deepEqual(identityAndUsage, message);
      assert.equal(transformed, i >= 6 ? true : undefined);
      if (i < 2) assert.equal(Buffer.byteLength(line), limit - 1 + i);
      else assert.deepEqual(content, [{ type: "text", text: "x".repeat(1000) }]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function packageBin(directory: string, pkg: unknown): string {
  mkdirSync(join(directory, "dist"), { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify(pkg));
  const path = join(directory, "dist", "cli.js");
  writeFileSync(path, "throw new Error('discovery must not execute a CLI');\n", { mode: 0o700 });
  return path;
}

const wrongPackage = { name: "not-pi", bin: { pi: "dist/cli.js" } };
const piPackage = { name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/cli.js" }, version: "999.1.0-beta" };
const startFailure = (error: unknown) => error instanceof LarvaError && error.code === "LARVA_CHILD_START_FAILED";

test("Pi discovery verifies authoritative overrides, then chooses the first verified PATH identity", async () => {
  const root = temporaryRoot();
  try {
    const fakePath = join(root, "bad");
    const verifiedPath = join(root, "good");
    for (const dir of [fakePath, verifiedPath]) mkdirSync(dir);
    const fake = packageBin(join(root, "bad-package"), wrongPackage);
    const verified = packageBin(join(root, "good-package"), piPackage);
    const wrongBin = join(root, "good-package", "dist", "other.js");
    writeFileSync(wrongBin, "// not bin.pi");
    symlinkSync(fake, join(fakePath, "pi"));
    symlinkSync(verified, join(verifiedPath, "pi"));
    const PATH = ["relative", "", fakePath, verifiedPath, npmBin].join(delimiter);
    assert.deepEqual(await discoverPiInstallation({ PATH }), { path: verified, nodePath: realpathSync(process.execPath), version: piPackage.version });
    assert.equal((await discoverPiInstallation({ PATH, LARVA_PI_CLI_SCRIPT: join(npmBin, "pi") })).path, realpathSync(join(npmBin, "pi")));
    for (const LARVA_PI_CLI_SCRIPT of ["", "   ", "./pi", fake, wrongBin, join(root, "missing")]) {
      await assert.rejects(discoverPiInstallation({ PATH, LARVA_PI_CLI_SCRIPT }), startFailure);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Node discovery prefers the running executable, then managed Node, then PATH", async t => {
  const root = temporaryRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const LARVA_PI_CLI_SCRIPT = packageBin(join(root, "package"), piPackage);
  const PATH = join(root, "bin"), data = join(root, "explicit-data");
  const xdgBin = join(data, "pi-node", "current", "bin");
  const homeBin = join(root, ".local", "share", "pi-node", "current", "bin");
  for (const dir of [PATH, xdgBin, homeBin]) mkdirSync(dir, { recursive: true });
  const node = (bin: string, name = "node") => {
    const path = join(bin, name);
    writeFileSync(path, "not executed", { mode: 0o700 });
    return path;
  };
  const xdgNode = node(xdgBin, "node-real"), homeNode = node(homeBin), pathNode = node(PATH);
  symlinkSync(xdgNode, join(xdgBin, "node"));
  const env = { LARVA_PI_CLI_SCRIPT, PATH, HOME: root, XDG_DATA_HOME: data };
  const execPath = join(root, "removed-node");
  symlinkSync(join(root, "missing-target"), execPath);
  assert.equal((await discoverPiInstallation(env)).nodePath, realpathSync(process.execPath));
  assert.equal((await discoverPiInstallation(env, execPath)).nodePath, xdgNode);
  assert.equal((await discoverPiInstallation({ ...env, XDG_DATA_HOME: "" }, execPath)).nodePath, homeNode);
  rmSync(join(xdgBin, "node"));
  mkdirSync(join(xdgBin, "node")); // An X_OK directory is not an executable file.
  assert.equal((await discoverPiInstallation(env, execPath)).nodePath, pathNode);
  chmodSync(homeNode, 0o600);
  assert.equal((await discoverPiInstallation({ ...env, XDG_DATA_HOME: "" }, execPath)).nodePath, pathNode);
});

test("synchronous spawn validation drops the inspected credential before reporting the failure", () => {
  const root = temporaryRoot();
  try {
    const secret = "opaque-launch-fixture";
    const piScript = join(root, "pi.mjs");
    writeFileSync(piScript, `import { writeFileSync } from 'node:fs'; writeFileSync('forked', 'unexpected child');`);
    assert.throws(() => launchChild({
      nodePath: process.execPath, piScript, extension: piScript, preload, extensionSources: [],
      env: { ANTHROPIC_API_KEY: `${secret}\0`, AWS_REGION: "a", AWS_PROFILE: "ERR" }, home: root, basePiAgentDir: root, capsule: root, agentDir: root,
      cwd: root, taskId: join(root, "session.jsonl"), depth: 1, ancestors: [], persona: "fixture",
      route: { provider: "local", model_id: "one" }, thinking: "off",
    }, () => {}, () => {}, () => {}), (error: unknown) => {
      assert.ok(error instanceof LarvaError);
      assert.equal(error.code, "LARVA_CHILD_START_FAILED");
      assert.match(error.message, /ERR_INVALID_ARG_VALUE.*ANTHROPIC_API_KEY/);
      assert.ok(!error.message.includes(secret));
      assert.doesNotMatch(error.message, /Received|\0|\\(?:x00|u0000)/);
      return true;
    });
    assert.deepEqual(readdirSync(root), ["pi.mjs"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ENOENT without a PID preserves the spawn error and stops without a drain wait", async () => {
  const root = temporaryRoot();
  try {
    const secrets = { ANTHROPIC_API_KEY: "api\x01fixture", AWS_SECRET_ACCESS_KEY: "aws. Received fixture",
      ANTHROPIC_OAUTH_TOKEN: "oauth\x01fixture", HF_TOKEN: "hf\x01fixture",
      COPILOT_GITHUB_TOKEN: "copilot\x01fixture", AWS_SESSION_TOKEN: "session\x01fixture" };
    for (const [key, value] of Object.entries(secrets)) {
      const spellings = [...new Set([value, inspect(value).slice(1, -1), JSON.stringify(value).slice(1, -1)])];
      const env = { [key]: value, AWS_REGION: "a", AWS_PROFILE: "ENO" };
      const child = spawn(join(root, `plain-${spellings.join("-")}-sk-test-do-not-disclose`), [], { stdio: "pipe", env });
      const rpc = new ChildRpcClient(child, () => {}, () => {}, () => {}, env);
      assert.equal(rpc.pid, undefined);
      assert.equal(rpc.stdoutDrained, true);
      const start = performance.now();
      assert.equal(await rpc.stop(true), true);
      assert.ok(performance.now() - start < 500);
      await assert.rejects(rpc.settled, {
        code: "LARVA_CHILD_START_FAILED",
        message: `Could not launch the Pi child: ENOENT spawn ${root}/plain-${spellings.map(() => "[REDACTED]").join("-")}-[REDACTED] ENOENT`,
      }, key);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("EMFILE with null stdio is handled without an uncaught spawn error", () => {
  const module = import.meta.resolve("../../src/runtime/child-rpc-client.ts");
  const root = temporaryRoot();
  try {
    const proc = spawnSync("/bin/sh", ["-c", 'ulimit -n 64 && exec "$@"', "sh", process.execPath, "--input-type=module", "--eval", `
      import assert from 'node:assert/strict';
      import { spawn } from 'node:child_process';
      import { openSync, closeSync } from 'node:fs';
      import { ChildRpcClient } from ${JSON.stringify(module)};
      const fds = [];
      try {
        for (;;) fds.push(openSync('/dev/null', 'r'));
      } catch (error) { assert.equal(error.code, 'EMFILE'); }
      let rpc;
      try {
        const env = { AWS_REGION: 'a', AWS_PROFILE: 'EMF' };
        const child = spawn(process.execPath, ['-e', ''], { stdio: 'pipe', env });
        rpc = new ChildRpcClient(child, () => {}, () => {}, () => {}, env);
        assert.equal(child.pid, undefined);
        assert.ok(child.stdin == null && child.stdout == null && child.stderr == null);
      } finally {
        for (const fd of fds) closeSync(fd);
      }
      assert.equal(rpc.pid, undefined);
      assert.equal(rpc.stdoutDrained, true);
      const start = performance.now();
      assert.equal(await rpc.stop(true), true);
      assert.ok(performance.now() - start < 500);
      await assert.rejects(rpc.settled, error => error.code === 'LARVA_CHILD_START_FAILED' && error.message.includes('EMFILE'));
    `], { cwd: root, env: { HOME: root, PI_CODING_AGENT_DIR: root, LARVA_HOME: root }, encoding: "utf8", timeout: 5000 });
    assert.equal(proc.status, 0, proc.stderr || proc.error?.message || "EMFILE probe failed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("managed launcher discovery verifies the selected release and refuses traversal or bin symlink escape", async () => {
  const root = temporaryRoot();
  try {
    const binDir = join(root, "agent", "bin");
    const install = join(root, "agent", "install");
    const nodeModules = join(install, "releases", "fixture", "node_modules");
    const binLink = join(nodeModules, ".bin", "pi");
    const version = join(install, "current-version");
    const verified = packageBin(join(nodeModules, "@earendil-works", "pi-coding-agent"), piPackage);
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(nodeModules, ".bin"));
    writeFileSync(join(binDir, "pi"), "#!/bin/sh\nexit 77\n", { mode: 0o700 });
    symlinkSync(verified, binLink);
    writeFileSync(version, "fixture\n");
    const env = { HOME: root, PATH: binDir };
    assert.equal((await discoverPiInstallation(env)).path, verified);
    const standard = join(root, ".pi");
    mkdirSync(standard);
    symlinkSync(join(root, "agent"), join(standard, "agent"), "dir");
    assert.equal((await discoverPiInstallation({ ...env, PATH: "/usr/bin:/bin" })).path, verified);
    chmodSync(verified, 0o600);
    await assert.rejects(discoverPiInstallation(env), startFailure);
    chmodSync(verified, 0o700);
    writeFileSync(version, "../fixture\n");
    await assert.rejects(discoverPiInstallation(env), startFailure);
    writeFileSync(version, "fixture\n");
    rmSync(binLink);
    symlinkSync(packageBin(join(root, "elsewhere"), piPackage), binLink);
    await assert.rejects(discoverPiInstallation(env), startFailure);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("registry uses the base Pi agent dir instead of the capsule and rereads private models without writes", () => {
  const root = temporaryRoot();
  try {
    const { agent: capsuleAgent, env, run } = fixture(root);
    const agent = join(root, "base-agent");
    mkdirSync(agent);
    const moduleUrl = new URL("../../src/runtime/pi-binary.ts", import.meta.url).href;
    const models = join(agent, "models.json");
    const settings = join(agent, "settings.json");
    writeFileSync(settings, "{}\n");
    const child = run(`
      import assert from 'node:assert/strict';
      import { readFileSync, writeFileSync } from 'node:fs';
      import { discoverPiInstallation, loadModelRegistry } from ${JSON.stringify(moduleUrl)};
      const pi = await discoverPiInstallation();
      const models = ${JSON.stringify(models)};
      const route = { provider: 'fixture-provider', model_id: 'org/test-model' };
      const config = JSON.stringify({ providers: { [route.provider]: {
        baseUrl: 'https://id.example.com', api: 'openai-completions', models: [{ id: route.model_id }],
      } } });
      writeFileSync(models, config);
      const check = await loadModelRegistry(pi);
      assert.deepEqual(check(route), route);
      assert.deepEqual((await loadModelRegistry(pi, '~/base-agent'))(route), route);
      assert.equal((await loadModelRegistry(pi, process.env.PI_CODING_AGENT_DIR))(route), null);
      assert.equal(check({ ...route, model_id: 'test-model' }), null);
      assert.equal(readFileSync(models, 'utf8'), config);
      writeFileSync(models, '{"providers":{}}');
      assert.deepEqual(check(route), route);
      assert.equal(check({ ...route, model_id: 'missing' }), null);
      assert.equal((await loadModelRegistry(pi))(route), null);
      writeFileSync(models, '{"private-data":');
      await assert.rejects(loadModelRegistry(pi), error =>
        error.code === 'LARVA_MODEL_UNAVAILABLE' && !error.message.includes('private-data'));
    `, { ...env, PATH: npmBin, LARVA_PI_BASE_AGENT_DIR: "~/base-agent" }, []);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(readdirSync(capsuleAgent), []);
    assert.deepEqual(readdirSync(agent).sort(), ["models.json", "settings.json"]);
    assert.equal(readFileSync(settings, "utf8"), "{}\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the real Pi RPC writer advertises preload capability with a private agent directory", async () => {
  const root = temporaryRoot();
  try {
    const { capsule, env, args } = fixture(root);
    const pi = await discoverPiInstallation({ PATH: npmBin });
    const bundledPreload = join(root, "child-rpc-preload.mjs");
    const built = await build({ entryPoints: [preload], outfile: bundledPreload, bundle: true,
      platform: "node", format: "esm", metafile: true });
    const imports = Object.values(built.metafile.outputs).flatMap(output => output.imports);
    assert.ok(imports.every(item => item.external && item.path.startsWith("node:")));
    const extension = join(root, "flag.mjs");
    writeFileSync(extension, `export default pi => {
      pi.registerFlag('larva-persona', { type: 'string' });
      pi.on('session_start', (_event, ctx) => {
        ctx.ui.setStatus('before', 'before');
        ctx.ui.setStatus(${JSON.stringify(PARENT_UPLINK_STATUS_KEY)}, JSON.stringify({mode:'report', uplink_id:'actual', message:'from Pi'}));
        ctx.ui.setStatus('after', 'after');
      });
    };\n`);
    const child = spawnSync(process.execPath, ["--import", bundledPreload, pi.path,
      "--no-extensions", "--no-session", "-e", extension, ...args], {
      cwd: root, env, encoding: "utf8", timeout: 15_000,
      input: [JSON.stringify({ id: "configure", type: "set_steering_mode", mode: "all" }), JSON.stringify({ id: "probe", type: "get_state" }), ""].join("\n"),
    });
    assert.equal(child.status, 0, child.stderr || child.error?.message || "Pi exited unsuccessfully.");
    const frames = child.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
    const state = frames.find(frame => frame.id === "probe");
    assert.equal(state?.success, true, child.stderr);
    assert.equal(frames.find(frame => frame.id === "configure")?.success, true);
    assert.equal(state.data.steeringMode, "all");
    assert.deepEqual(state.data.larvaChildRpcFrame, cap);
    const order = frames.filter(f => f.method === "setStatus" || f.type === "larva_child_uplink").map(f => f.statusKey ?? f.message);
    assert.deepEqual(order, ["before", "from Pi", "after"]);
    assert.deepEqual(readdirSync(capsule), ["agent"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preload resets assistant output eligibility only on started cycles, not queued steers", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const child = run(`
      const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
      send({ type: 'response', command: 'prompt', id: 'p1', success: true, data: { disposition: 'started' } });
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'first' }] } });
      send({ type: 'response', command: 'get_last_assistant_text', id: 'g1', success: true, data: { text: 'first' } });
      send({ type: 'response', command: 'prompt', id: 'downlink', success: true, data: { disposition: 'queued' } });
      send({ type: 'response', command: 'steer', id: 's1', success: true, data: { disposition: 'queued' } });
      send({ type: 'response', command: 'get_last_assistant_text', id: 'g2', success: true, data: { text: 'first' } });
      send({ type: 'response', command: 'follow_up', id: 'f1', success: true, data: { disposition: 'queued' } });
      send({ type: 'response', command: 'get_last_assistant_text', id: 'g3', success: true, data: { text: 'first' } });
      send({ type: 'response', command: 'steer', id: 's2', success: true, data: { disposition: 'started' } });
      send({ type: 'response', command: 'get_last_assistant_text', id: 'g4', success: true, data: { text: 'stale' } });
    `);
    assert.equal(child.status, 0, child.stderr);
    const frames = child.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
    const byId = (id: string) => frames.find(f => f.id === id);
    assert.deepEqual(byId("g1").data, { text: "first" });
    assert.deepEqual(byId("g2").data, { text: "first" });
    assert.deepEqual(byId("g3").data, { text: "first" });
    assert.deepEqual(byId("g4").data, {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preload serializes report and notify without pausing, and only pauses for a clean ask", () => {
  const root = temporaryRoot();
  try {
    const { run } = fixture(root);
    const child = run(`
      const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
      const key = ${JSON.stringify(PARENT_UPLINK_STATUS_KEY)};
      const ui = (statusKey, statusText) => ({ type: 'extension_ui_request', id: 'ui', method: 'setStatus', statusKey, statusText });
      send({ type: 'agent_start' });
      send(ui('other:key', 'keep-me'));
      send(ui(key, JSON.stringify({ mode: 'report', uplink_id: 'u-rep', message: 'progress', created_at: '2026-01-01T00:00:00Z' })));
      send(ui(key, JSON.stringify({ mode: 'ask', uplink_id: 'u-ask', message: 'confirm?', created_at: '2026-01-01T00:00:01Z' })));
      // Neither a valid notify nor a malformed envelope may replace or release the ask.
      send(ui(key, JSON.stringify({ mode: 'notify', uplink_id: 'u-note', message: 'heads up' })));
      for (const fields of [{ mode: 'steer' }, { uplink_id: 'é'.repeat(129) }, { message: 'x'.repeat(16001) }, { message: '\\ud800' }]) {
        send(ui(key, JSON.stringify({ mode: 'notify', uplink_id: 'bad', message: 'bad', ...fields })));
      }
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } });
      send({ type: 'agent_settled', aborted: false });
      // Next turn: ask followed by a consumed user directive in the same run clears the ask.
      send({ type: 'agent_start' });
      send(ui(key, JSON.stringify({ mode: 'ask', uplink_id: 'u-answered', message: 'q?', created_at: '2026-01-01T00:00:02Z' })));
      send({ type: 'message_end', message: { role: 'user' } });
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
      send({ type: 'agent_settled', aborted: false });
      // Next turn: ask followed by assistant error, with agent_end lacking stopReason, settles abnormally.
      send({ type: 'agent_start' });
      send(ui(key, JSON.stringify({ mode: 'ask', uplink_id: 'u-err', message: 'fail?', created_at: '2026-01-01T00:00:03Z' })));
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
      send({ type: 'agent_end', messages: [{ role: 'assistant' }] });
      send({ type: 'agent_settled', aborted: false });
    `);
    assert.equal(child.status, 0, child.stderr);
    const frames = child.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.equal(frames.filter(f => f.type === "extension_ui_request").length, 1);
    assert.equal(frames.find(f => f.type === "extension_ui_request").statusKey, "other:key");
    assert.deepEqual(frames.filter(f => f.type === "larva_child_uplink"), [
      { type: "larva_child_uplink", mode: "report", uplink_id: "u-rep", message: "progress" },
      { type: "larva_child_uplink", mode: "notify", uplink_id: "u-note", message: "heads up" },
    ]);
    assert.deepEqual(frames.filter(f => f.type === "larva_rpc_frame_error").map(f => f.error?.message),
      Array(4).fill("Malformed parent uplink."));
    // Only the clean unanswered ask emits larva_child_paused.
    assert.deepEqual(frames.filter(f => f.type === "larva_child_paused"), [
      { type: "larva_child_paused", uplink_id: "u-ask", message: "confirm?" },
    ]);
    assert.equal(frames.filter(f => f.type === "agent_settled").length, 2);
    assert.ok(frames.findIndex(f => f.type === "larva_child_paused") < frames.findIndex(f => f.type === "agent_settled"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("childSettlementBarrier decouples clean ask pauses, coalesces nonterminal wakes, and passes abnormal settlements", async () => {
  type Frame = Record<string, unknown>;
  const barrier = childSettlementBarrier();
  let transform!: (frame: Frame) => readonly Frame[];
  const emitted: Frame[] = [];
  let wakes = 0, pending = false, consumeOnNormal = false;
  const outcomes: string[] = [];
  barrier.bind(
    { configure(f) { transform = f; }, emit(lines) { emitted.push(...lines); } },
    () => [],
    undefined,
    { isIdle: () => true, triggerTurn() { wakes++; } },
    { pending: () => pending, takeWake: () => false, resumed() {}, settle(outcome) {
      outcomes.push(outcome);
      if (consumeOnNormal && outcome === "normal") pending = false;
    } },
  );
  const askUi = (uplink_id: string, message: string) => ({
    type: "extension_ui_request", id: "ui", method: "setStatus", statusKey: PARENT_UPLINK_STATUS_KEY,
    statusText: JSON.stringify({ mode: "ask", uplink_id, message, created_at: "2026-01-01T00:00:00Z" }),
  });

  // Non-terminal uplink & alert do not block settlement.
  const end = { type: "agent_settled", aborted: false };
  assert.deepEqual(transform(end), [end]);

  // Clean ask pauses even with a live grandchild reservation, and failed grandchild does not release ask pause.
  pending = true;
  assert.deepEqual(transform(askUi("ask-1", "need input")), []);
  assert.deepEqual(transform({ type: "agent_settled", aborted: false }), [
    { type: "larva_child_paused", uplink_id: "ask-1", message: "need input" },
  ]);
  pending = false;
  barrier.changed();
  barrier.deliveredAsk("sibling-ask");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(emitted, []);
  assert.equal(wakes, 0, "a descendant cannot redrive an unanswered outbound ask");
  assert.deepEqual(transform(end), [], "do not re-emit the pause while already parked");

  // Resuming via agent_start clears the ask pause. Only actionable deliveries can wake a parked child.
  assert.deepEqual(transform({ type: "agent_start" }), [{ type: "agent_start" }]);
  pending = true;
  assert.deepEqual(transform(end), []);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 0);
  barrier.deliveredAsk("notify-1");
  barrier.deliveredAsk("notify-2");
  barrier.deliveredAsk("ask-2");
  // Pi consumes the later callback first, while the terminal obligation clears
  // before the scheduled native drain. The earlier notice must still wake it.
  transform({ type: "message_start", message: { role: "custom", details: { callback_id: "ask-2" } } });
  pending = false;
  barrier.changed();
  assert.deepEqual(emitted, [], "the unconsumed notice keeps the parked exit closed");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 1);

  // Finishing a terminal obligation at the same boundary does not consume the ask.
  assert.deepEqual(transform({ type: "agent_start" }), [{ type: "agent_start" }]);
  transform(askUi("ask-branch", "q?"));
  consumeOnNormal = true;
  assert.deepEqual(transform(end), [{ type: "larva_child_paused", uplink_id: "ask-branch", message: "q?" }]);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(wakes, 1);
  assert.deepEqual(emitted, []);
  transform({ type: "agent_start" });

  // Abnormal stopReason=error (preserved across agent_end lacking stopReason) passes immediately despite ask and reservation.
  pending = true;
  transform(askUi("ask-2", "fail?"));
  transform({ type: "message_end", message: { role: "assistant", stopReason: "error" } });
  transform({ type: "agent_end", messages: [{ role: "assistant" }] });
  assert.deepEqual(transform(end), [end]);
  assert.equal(outcomes.at(-1), "abnormal");

  // Retirement before the scheduled drain drops the whole burst, not just one ID.
  consumeOnNormal = false;
  assert.deepEqual(transform(end), []);
  barrier.deliveredAsk("old-1");
  barrier.deliveredAsk("old-2");
  barrier.retire();
  pending = false;
  assert.deepEqual(transform(end), [end]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 1);
  assert.deepEqual(emitted, []);
});

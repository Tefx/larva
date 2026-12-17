import assert from "node:assert/strict";
import { execFile, spawn as launchBrowser } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { RunSnapshot } from "../../src/core/types.ts";
import { captureProcessIdentity } from "../../src/store/process-identity.ts";
import { fixture, tool } from "./fixture.ts";

const spawn = "larva_subagent", wait = "larva_subagent_wait", cancel = "larva_subagent_cancel",
  status = "larva_subagent_status", activity = "larva_subagent_activity", panel = "larva_subagent_panel";
const worker = { persona_id: "worker" };

test("packaged Codex resources render four panel tabs and actually grow and shrink the widget", {
  skip: !process.env.LARVA_TEST_CHROME && "Set LARVA_TEST_CHROME to a Chromium executable.", timeout: 30_000,
}, () => fixture(async f => {
  const client = f.mcp();
  await client.initialize();
  const get = async (uri: string) => (await client.request("resources/read", { uri })).contents[0].text as string;
  const [panelHtml, widgetHtml] = await Promise.all([get("ui://larva-pi-subagent/panel-v4"), get("ui://larva-pi-subagent/widget-v4")]);
  const literal = (text: string) => JSON.stringify(text).replaceAll("<", "\\u003c");
  const file = join(f.host, "browser.html");
  await writeFile(file, `<!doctype html><meta charset="utf-8"><div id="result">waiting</div><script>
const result = document.querySelector('#result');
window.addEventListener('error', event => { result.textContent = event.message; });
const run = { task_id: '/example/child.jsonl', run_epoch: 'epoch-one', persona_id: 'worker', cwd: '/example',
  status: 'success', phase: 'success', output_state: 'inline', tool_call_count: 3, task_preview: 'Browser fixture task',
  result_text: 'Real output\\n\\n' + 'Measured content\\n'.repeat(30) };
const reply = { structuredContent: { runs: [run], startup_failures: [] } };
const setup = (full, html) => {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'width:420px;height:600px';
  const heights = [];
  let pollCount = 0;
  const send = data => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...data }, '*');
  const notify = (method, params) => send({ method, params });
  window.addEventListener('message', ({source, data}) => {
    if (source !== frame.contentWindow) return;
    if (data.method === 'ui/initialize') send({ id: data.id, result: { hostContext: { displayMode: full ? 'fullscreen' : 'inline' } } });
    else if (data.method === 'ui/notifications/initialized') {
      notify('ui/notifications/tool-input', { arguments: { scope: 'recent' } });
      if (!full) notify('ui/notifications/tool-result', reply);
    } else if (data.method === 'tools/call') { pollCount++; send({ id: data.id, result: reply }); }
    else if (data.method === 'ui/notifications/size-changed') heights.push(data.params.height);
  });
  frame.srcdoc = html;
  document.body.append(frame);
  const buttons = () => [...frame.contentDocument.querySelectorAll('button')];
  return { heights, buttons, pollCount: () => pollCount, send };
};
const panel = setup(true, ${literal(panelHtml)}), widget = setup(false, ${literal(widgetHtml)});
let stage = 0, before = 0, grown = 0, stopped = 0;
const timer = setInterval(() => {
  const by = (app, text) => app.buttons().find(button => button.textContent === text);
  if (stage === 0 && !result.textContent.startsWith('Error')) result.textContent = 'waiting: panel=' + panel.buttons().map(b => b.textContent) + '; widget=' + widget.buttons().map(b => b.textContent) + '; heights=' + widget.heights;
  if (stage === 0 && widget.heights.length && by(widget, 'Details') && by(panel, 'Task & Session')) {
    const names = ['All','Timeline','Result','Task & Session'];
    if (!names.every(name => by(panel, name)?.getBoundingClientRect().width > 0)) throw Error('Missing visible panel tab');
    by(panel, 'Result').click();
    if (by(panel, 'Result').getAttribute('aria-pressed') !== 'true' || by(panel, 'Copy task_id')) throw Error('Result tab did not isolate content');
    before = widget.heights.at(-1);
    by(widget, 'Details').click(); stage++;
  } else if (stage === 1 && by(widget, 'Hide details') && widget.heights.at(-1) !== before) {
    grown = widget.heights.at(-1);
    if (grown <= before) throw Error('Widget did not grow');
    by(widget, 'Hide details').click(); stage++;
  } else if (stage === 2 && by(widget, 'Details') && widget.heights.at(-1) !== grown) {
    const shrunk = widget.heights.at(-1);
    if (shrunk !== before || shrunk >= grown) throw Error('Widget did not shrink');
    panel.send({ id: 700, method: 'ui/resource-teardown' });
    stopped = panel.pollCount(); stage++;
    setTimeout(() => {
      if (panel.pollCount() !== stopped) throw Error('Panel polled after teardown');
      clearInterval(timer); result.textContent = 'verified-browser-layout';
    }, 1600);
  }
}, 50);
</script>`);
  const browser = promisify(execFile)(process.env.LARVA_TEST_CHROME!, ["--headless", "--no-first-run", "--no-default-browser-check",
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    "--disable-gpu", "--disable-background-networking", "--disable-component-update", `--user-data-dir=${join(f.host, "browser-profile")}`,
    "--virtual-time-budget=7000", "--dump-dom", pathToFileURL(file).href], { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 });
  const { stdout } = await browser.catch((error: { code?: number; stdout?: string; stderr?: string }) => {
    if (error.code === 2 && error.stdout && error.stderr?.includes("Teardown watchdog expired")) return { stdout: error.stdout };
    throw error;
  });
  assert.equal(/<div id="result">([^<]*)<\/div>/.exec(stdout)?.[1], "verified-browser-layout");
  assert.equal((await client.close()).code, 0);
}));

test("packaged Chromium workbench pages artifact output, recorded activity and Disk prompts across a resume race", {
  skip: !process.env.LARVA_TEST_CHROME && "Set LARVA_TEST_CHROME to a Chromium executable.", timeout: 40_000,
}, () => fixture(async f => {
  const owner = f.mcp(), observer = f.mcp();
  await Promise.all([owner.initialize(), observer.initialize()]);
  const olderPrompt = "Older session\n" + "older é🙂\n".repeat(525) + "older tail";
  const task = "Newest session\n" + "newest 🙂é\n".repeat(825) + "newest tail";
  const evidence = Array.from({ length: 160 }, (_, line) => `Line ${line}: recorded é🙂 content`).join("\n");
  const output = "Artifact head\n" + "é🙂 output\n".repeat(4_000) + "Artifact tail";
  const outputPoints = [...output];
  await writeFile(join(f.cwd, "recording.txt"), evidence);
  const seed = async (task: string, read = false) => {
    const from = f.requests.length;
    const run = await owner.ok(spawn, { ...worker, task, cwd: f.cwd });
    const request = await f.provider(from, task.split("\n", 1)[0]);
    if (read) request.reply([tool("read", { path: "recording.txt" })]);
    (read ? await f.provider(from + 1, "Line 159: recorded") : request).reply(read ? output : "Seeded transcript");
    const terminal = (await owner.ok(wait, { task_ids: [run.task_id] })).terminal_outputs[run.task_id];
    assert.equal(terminal.status, "success");
    assert.equal(terminal.output_state, read ? "artifactized" : "inline");
    await owner.ok(cancel, { task_ids: [run.task_id], reason: "Join seed teardown" });
    return run;
  };
  const older = await seed(olderPrompt), newest = await seed(task, true);
  const { task_id, run_epoch } = newest;
  const { contents } = await observer.request("resources/read", { uri: "ui://larva-pi-subagent/panel-v4" });
  const literal = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
  const html = `<!doctype html><meta charset="utf-8"><script type="module">
const frame = document.createElement('iframe');
const send = data => frame.contentWindow.postMessage({jsonrpc:'2.0', ...data}, '*');
const post = async (url, data) => {
  const response = await fetch(url, {method:'POST', body:JSON.stringify(data)});
  if (!response.ok) throw Error(await response.text());
  return response.json();
};
window.addEventListener('message', async ({source, data}) => {
  if (source !== frame.contentWindow) return;
  if (data.method === 'ui/initialize') send({id:data.id, result:{hostContext:{displayMode:'fullscreen'}}});
  if (data.method === 'ui/notifications/initialized') send({method:'ui/notifications/tool-input', params:{arguments:{scope:'recent', limit:1}}});
  if (data.method === 'tools/call') {
    try { send({id:data.id, result:await post('/tool', data.params)}); }
    catch (error) { send({id:data.id, error:{code:-32603, message:error.message}}); }
  }
});
frame.srcdoc = ${literal(contents[0].text)};
document.body.append(frame);
const until = async (label, check) => {
  const deadline = performance.now() + 10000;
  do {
    const found = check(frame.contentDocument);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (performance.now() < deadline);
  throw Error(label + ': ' + frame.contentDocument.body.innerText.slice(-2000));
};
const button = (doc, label) => [...doc.querySelectorAll('button')].find(b => b.textContent === label && !b.disabled);
const click = async label => (await until(label, doc => button(doc, label))).click();
const row = id => until('only session ' + id, doc => {
  const rows = [...doc.querySelectorAll('button.run-card')];
  return rows.length === 1 && rows[0].title === id;
});
const fullPrompt = async expected => {
  await click('Load full prompt');
  await until('exact reconstructed prompt', doc => [...doc.querySelectorAll('pre')].some(pre => pre.textContent === expected));
};
const outputPage = expected => until('exact artifact output page', doc =>
  doc.querySelector('pre[data-scroll-key^="full:"]')?.textContent === expected);
try {
  await click('Result');
  await click('Read full output');
  await outputPage(${literal(outputPoints.slice(0, 4000).join(""))});
  await click('Next output page');
  await outputPage(${literal(outputPoints.slice(4000, 8000).join(""))});
  await click('Timeline');
  await click('Recorded result');
  let recording = '', pages = 0;
  for (;;) {
    const page = await until('recorded result page', doc => {
      const section = [...doc.querySelectorAll('section')].find(s => s.querySelector('h3')?.textContent.startsWith('Recorded result ·'));
      return section?.querySelector('pre') && section;
    });
    recording += page.querySelector('pre').textContent; pages++;
    const next = button(page, 'Next recorded page');
    if (!next) break;
    next.click();
  }
  if (pages <= 1 || JSON.parse(recording).content.map(part => part.text).join('') !== ${literal(evidence)}) throw Error('Recorded result was not reconstructed exactly');
  await click('Disk');
  await row(${literal(task_id)});
  await fullPrompt(${literal(task)});
  await click('Older sessions');
  await row(${literal(older.task_id)});
  await fullPrompt(${literal(olderPrompt)});
  await click('Newer sessions');
  await row(${literal(task_id)});
  await click('Load full prompt');
  await until('concurrent resume rejected the continuation', doc => [...doc.querySelectorAll('[role=alert]')].some(n => n.textContent === 'Full prompt is unavailable.'));
  if (frame.contentDocument.querySelector('.prompt-box')) throw Error('Rendered a partial prompt after the source was locked');
  await post('/done', {pages});
} catch (error) { await post('/done', {error: String(error)}); }
</script>`;
  const done = Promise.withResolvers<{ pages: number; error?: string }>();
  let attempt = 0, resumed = false, lastCall = "no tools/call";
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/") {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
        return;
      }
      if (request.url !== "/tool" && request.url !== "/done") { response.writeHead(404).end(); return; }
      const body = JSON.parse(await text(request));
      if (request.url === "/done") { done.resolve(body); response.end("{}"); return; }
      const { name, arguments: args } = body;
      assert.ok(name === panel || name === activity, name);
      lastCall = JSON.stringify({ name, args });
      const slice = args.slice;
      const newestPrompt = slice?.source === "prompt" && slice.task_id === task_id;
      if (newestPrompt && slice.offset === 0) attempt++;
      if (newestPrompt && slice.offset > 0 && attempt === 2 && !resumed) {
        assert.ok(slice.source_version, "the browser must bind the continuation to the first page");
        const from = f.requests.length, replacement = "Hold concurrent resume through the Disk read";
        const receipt = await owner.ok(spawn, { ...worker, task_id, task: replacement });
        assert.equal(receipt.task_id, task_id);
        assert.notEqual(receipt.run_epoch, run_epoch);
        await f.provider(from, replacement);
        assert.equal((await observer.ok(status, { task_id })).disk_sessions[0].lock_state, "active_external");
        resumed = true;
      }
      const result = await (args.scope === "disk" || (slice && !slice.run_epoch) ? observer : owner).call(name, args);
      response.end(JSON.stringify(result));
    } catch (error) {
      done.reject(error);
      response.writeHead(500).end(String(error));
    }
  });
  let browser: ReturnType<typeof launchBrowser> | undefined;
  let browserExited: Promise<unknown> | undefined;
  let stderr = "";
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    browser = launchBrowser(process.env.LARVA_TEST_CHROME!, ["--headless", "--no-first-run", "--no-default-browser-check",
      ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
      "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--no-proxy-server", "--use-mock-keychain",
      `--user-data-dir=${join(f.host, "seam-profile")}`, `http://127.0.0.1:${address.port}/`],
    { detached: true, stdio: ["ignore", "ignore", "pipe"] });
    browser.stderr?.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-3000); });
    // Chromium helpers can keep stderr open after the browser process exits.
    const exit = browserExited = once(browser, "exit");
    const deadline = AbortSignal.timeout(20_000);
    const finished = new AbortController();
    const result = await Promise.race([done.promise,
      exit.then(([code, signal]) => assert.fail(`Chromium exited before the journey finished: ${code}/${signal}; ${lastCall}; ${stderr}`)),
      once(deadline, "abort", { signal: finished.signal }).then(() => assert.fail(`Chromium journey did not settle: ${lastCall}; ${stderr}`)),
    ]).finally(() => finished.abort());
    assert.equal(result.error, undefined);
    assert.ok(result.pages > 1 && resumed);
    await owner.ok(cancel, { task_ids: [task_id], reason: "Release browser resume gate" });
    await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
  } finally {
    try {
      const child = browser, pid = child?.pid;
      if (child && pid !== undefined) {
        const killGroup = () => {
          try { process.kill(-pid, "SIGKILL"); }
          catch (error) {
            const code = error instanceof Error && "code" in error ? error.code : undefined;
            if (code === "ESRCH") return;
            if (process.platform === "darwin" && code === "EPERM" && (child.exitCode !== null || child.signalCode !== null)) return;
            throw error;
          }
        };
        const stopping = new AbortController();
        const delayOptions = { signal: stopping.signal };
        try {
          child.kill();
          await Promise.race([browserExited, delay(3_000, undefined, delayOptions)
            .then(killGroup).then(() => delay(2_000, undefined, delayOptions))
            .then(() => assert.fail(`Chromium did not exit after SIGKILL: ${stderr}`))]);
        } finally {
          stopping.abort();
          killGroup(); // Reap remaining group members even if the main process exited gracefully.
        }
      }
    } finally {
      browser?.stderr?.destroy();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }
}));

test("packaged MCP detaches on ask, observes report and notify, and delivers follow-up to the same live run", { timeout: 30_000 }, () => fixture(async f => {
  // Exercise the current dist-only package; the tracked Codex payload is rebuilt at consolidation.
  const client = f.cliMcp(), send = "larva_subagent_send", parent = "larva_parent";
  await client.initialize();
  const task = "Ask two questions then accept a queued follow-up";
  const spawning = client.ok(spawn, { ...worker, cwd: f.cwd, task, wait_for_completion: true }, 7_000);
  void spawning.catch(() => {});
  const first = await f.provider(0, task);
  first.reply([tool(parent, { mode: "ask", message: "First question?" })]);
  const pause = await spawning;
  const { task_id, run_epoch, pending_input } = pause;
  assert.equal(pause.status, "awaiting_input");
  assert.equal(pending_input.message, "First question?");
  const before = await lease(task_id);
  const waiting = await client.ok(wait, { task_ids: [task_id], timeout_ms: 60_000 }, 5_000);
  assert.deepEqual([waiting.ready, waiting.timed_out, waiting.awaiting_input], [false, false, true]);
  assert.deepEqual(waiting.runs[0].pending_input, pending_input);

  const reply = { task_id, expected_run_epoch: run_epoch };
  await client.error(send, { ...reply, expected_run_epoch: "stale", message: "Do not answer" }, "LARVA_SESSION_BUSY");
  const sending = client.ok(send, { ...reply, message: "First answer", wait_for_completion: true }, 7_000);
  void sending.catch(() => {});
  (await f.provider(1, "First answer")).reply([tool(parent, { mode: "ask", message: "Second question?" })]);
  const next = await sending;
  assert.deepEqual([next.task_id, next.run_epoch, next.status, next.pending_input.message], [task_id, run_epoch, "awaiting_input", "Second question?"]);
  assert.notEqual(next.pending_input.uplink_id, pending_input.uplink_id);
  assert.deepEqual(await lease(task_id), before);

  const started = await client.ok(send, { ...reply, message: "Second answer" });
  assert.deepEqual(started, { task_id, run_epoch, status: "started", delivery: "steer" });
  const live = await f.provider(2, "Second answer");
  const snapshot = (await client.ok(status, { task_id })).runs[0];
  assert.deepEqual([snapshot.status, snapshot.pending_input], ["running", null]);
  const notice = "Ready to integrate <review>";
  live.reply([tool(parent, { mode: "report", message: "I have both answers" }), tool(parent, { mode: "notify", message: notice })]);
  const reported = await f.provider(3, '"status":"emitted"');
  const observed = await client.ok(wait, { task_ids: [task_id], timeout_ms: 50 });
  assert.deepEqual([observed.ready, observed.timed_out, observed.awaiting_input], [false, true, undefined]);
  const continuing: RunSnapshot = observed.runs[0];
  assert.deepEqual([continuing.status, continuing.pending_input], ["running", null]);
  // The sibling tools may emit in either order.
  const uplinkKinds = (run: RunSnapshot) => run.interactions?.map(({ kind }) => kind) ?? [];
  const noticeEntry = continuing.interactions?.find(({ kind }) => kind === "notify");
  assert.deepEqual([noticeEntry?.direction, noticeEntry?.message], ["child_to_parent", notice]);
  assert.deepEqual(uplinkKinds(continuing).slice(-2).sort(), ["notify", "report"]);
  const queued = await client.ok(send, { ...reply, delivery: "follow_up", message: "Queued follow-up" });
  assert.deepEqual(queued, { task_id, run_epoch, status: "queued", delivery: "follow_up" });
  reported.reply("Working before follow-up");
  (await f.provider(4, "Queued follow-up")).reply("Completed after queued follow-up");
  const finished = await client.ok(wait, { task_ids: [task_id] });
  const terminal = finished.terminal_outputs[task_id];
  assert.deepEqual([terminal.run_epoch, terminal.status, terminal.output_state, terminal.result_text],
    [run_epoch, "success", "inline", "Completed after queued follow-up"]);
  const exact = (await client.ok(status, { task_id })).runs[0];
  const pinned = (await client.ok(panel, { run_epochs: [{ task_id, run_epoch }] })).runs[0];
  assert.deepEqual(pinned, exact);
  assert.deepEqual(finished.runs[0].tool_snapshots, exact.tool_snapshots);
  assert.ok(exact.tool_snapshots.length >= 3);
  assert.deepEqual(exact.interactions, finished.runs[0].interactions);
  assert.deepEqual(uplinkKinds(exact), [...uplinkKinds(continuing), "follow_up"]);
  assert.deepEqual(uplinkKinds(continuing).slice(0, -2), ["ask", "steer", "ask", "steer"]);
  for (const name of [status, panel]) await client.error(name, { task_id, detail: "full" }, "LARVA_BAD_INPUT");
  const uplinks = SessionManager.open(task_id).getBranch().flatMap(entry => {
    if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== parent) return [];
    const [content] = entry.message.content;
    assert.equal(content.type, "text");
    return [JSON.parse(content.text).status];
  });
  assert.deepEqual(uplinks, ["awaiting_parent", "awaiting_parent", "emitted", "emitted"]);
  await client.error(send, { ...reply, message: "Too late" }, "LARVA_SESSION_NOT_ACTIVE");
  await client.error(send, { task_id: join(f.sessions, "missing.jsonl"), message: "Not owned" }, "LARVA_SESSION_NOT_FOUND");
  assert.equal((await client.close()).code, 0);
  assert.deepEqual(client.frames.filter(frame => frame.method !== undefined), []);
  assert.throws(() => process.kill(before.child_pid, 0), { code: "ESRCH" });
  await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
}));

test("packaged MCP recovers real Pi oversized completion and pages its exact artifact", { timeout: 30_000 }, () => fixture(async f => {
  const client = f.mcp();
  await client.initialize();
  const marker = join(f.host, "native-events.jsonl");
  const observe = join(f.host, "observe.mjs");
  await writeFile(observe, `import { appendFileSync } from 'node:fs';
export default pi => {
  for (const name of ['agent_end', 'agent_settled']) pi.on(name, event => {
    appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ name, bytes: Buffer.byteLength(JSON.stringify(event)) }) + '\\n');
  });
};`);
  await f.config({ subagent: { extension_sources: [join(dirname(f.modelCatalog), "provider.mjs"), observe] } });
  const task = "Return a large multiline Unicode completion";
  const accepted = await client.ok(spawn, { ...worker, task, cwd: f.cwd });
  const { task_id, run_epoch } = accepted;
  const output = "Start of native output\n\n" + "é🙂 output\n".repeat(86_000) + "End of native output";
  const bytes = Buffer.byteLength(output);
  assert.ok(bytes > 1_048_576);
  (await f.provider(0, task)).reply(output);
  const settled = await client.ok(wait, { task_ids: [task_id], timeout_ms: 15_000 }, 20_000);
  const terminal = settled.terminal_outputs[task_id];
  const nativeEvents = (await readFile(marker, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.ok(terminal, `Native events: ${JSON.stringify(nativeEvents)}; MCP state: ${JSON.stringify(settled).slice(0, 900)}`);
  assert.ok(nativeEvents.some(event => event.name === "agent_end" && event.bytes > 1_048_576), JSON.stringify(nativeEvents));
  assert.ok(nativeEvents.some(event => event.name === "agent_settled"), JSON.stringify(nativeEvents));
  assert.deepEqual([terminal.run_epoch, terminal.status, terminal.output_state], [run_epoch, "success", "artifactized"]);
  const artifact = terminal.full_output_artifact;
  assert.equal(artifact.bytes, bytes);
  assert.equal(artifact.sha256, createHash("sha256").update(output).digest("hex"));
  assert.equal(createHash("sha256").update(await readFile(artifact.path)).digest("hex"), artifact.sha256);
  // The persisted assistant message proves the native source was itself oversized.
  const messages = (await readFile(task_id, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const assistant = messages.findLast(entry => entry.message?.role === "assistant");
  assert.ok(Buffer.byteLength(JSON.stringify(assistant.message)) > 1_048_576);
  const page = async (offset: number, length: number, source_version?: string) =>
    (await client.ok(panel, { slice: { task_id, run_epoch, source: "output", offset, length, source_version } })).slice;
  const first = await page(0, 37);
  assert.equal(first.state, "ok");
  assert.equal(first.continuation_offset, 37);
  assert.ok(first.source_version);
  const second = await page(first.continuation_offset, 61, first.source_version);
  assert.equal(second.source_version, first.source_version);
  assert.equal(first.text + second.text, [...output].slice(0, 98).join(""));
  assert.equal((await page([...output].length - 20, 4000, first.source_version)).text, [...output].slice(-20).join(""));
  await client.ok(cancel, { task_ids: [task_id], reason: "Join child cleanup" });
}));
test("bundled middle hop parks a projected-out leaf callback until the bounded wake consumes it", { timeout: 20_000 }, () => fixture(async f => {
  const hook = join(f.cwd, "project-leaf.mjs");
  await writeFile(hook, `export default pi => {
    let hidden = false;
    pi.on('context', ({ messages }) => {
      if (hidden) return;
      const target = messages.find(m => m.customType === 'larva-subagent-result');
      if (!target) return;
      hidden = true;
      return { messages: messages.map(m => m === target ? { ...m, content: 'Leaf hidden on first request' } : m) };
    });
  };`);
  await f.config({ subagent: { extension_sources: [join(dirname(f.modelCatalog), "provider.mjs"), hook] } });
  const client = f.mcp();
  await client.initialize();
  const task = "Middle launches a leaf", output = "Exact output from the leaf";
  const { task_id } = await client.ok(spawn, { ...worker, task, cwd: f.cwd });
  (await f.provider(0, task)).reply([tool(spawn, { persona_id: "leaf", task: "Finish the leaf" })]);
  const leaf = await f.provider(1, "Finish the leaf"), middle = await f.provider(1, '"status":"accepted"');
  const { run_epoch } = JSON.parse(middle.last);
  middle.reply("Pending dependency");
  leaf.reply(output);
  const hidden = await f.provider(3, "");
  assert.match(JSON.stringify(hidden.payload.messages), /Leaf hidden on first request/);
  assert.ok(!JSON.stringify(hidden.payload.messages).includes(output));
  hidden.reply("Cannot settle from a filtered request");
  const eligible = await f.provider(4, "Continue with the recorded Larva subagent result");
  assert.ok(JSON.stringify(eligible.payload.messages).includes(output));
  assert.equal((await client.ok(wait, { task_ids: [task_id], timeout_ms: 0 })).ready, false);
  eligible.reply("Settled with exact evidence");
  const final = await client.ok(wait, { task_ids: [task_id] });
  assert.equal(final.terminal_outputs[task_id].result_text, "Settled with exact evidence");
  const callbacks = SessionManager.open(task_id).getBranch().flatMap(e => e.type === "custom_message" && e.customType === "larva-subagent-result" ? [e.details] : []);
  assert.equal(callbacks.length, 1);
  assert.partialDeepStrictEqual(callbacks[0], { callback_id: run_epoch, run_epoch, result_text: output });
  assert.equal(f.requests.length, 5);
}));

const lease = async (id: string) => JSON.parse(await readFile(`${id}.lock/lease.json`, "utf8"));
const header = (cwd: string) => `${JSON.stringify({ type: "session", version: 3, id: "fixture", cwd })}\n`;
const age = async (path: string) => {
  const old = new Date(Date.now() - 3 * 86_400_000);
  await utimes(path, old, old);
};

test("external-cache MCP uses singleton roots, recorded resume cwd and contained real Pi activity", { timeout: 30_000 }, () => fixture(async f => {
  await rm(f.sessions, { recursive: true });
  const mcp = f.mcp();
  await mcp.initialize();
  const good = pathToFileURL(f.cwd).href, missing = pathToFileURL(join(f.host, "missing")).href;
  for (const roots of [[], [good, missing], [missing], ["https://example.com/workspace"]]) {
    mcp.setRoots(...roots);
    await mcp.error(spawn, { ...worker, task: "must never reach Pi" }, "LARVA_CWD_REQUIRED");
  }
  assert.equal(mcp.rootsCalls(), 4);
  assert.equal(f.requests.length, 0);

  mcp.setRoots(good);
  await writeFile(join(f.cwd, "probe.txt"), "authorized workspace contents\n");
  await writeFile(join(f.host, "probe.txt"), "MCP host decoy contents\n");
  const accepted = await mcp.ok(spawn, { ...worker, task: "Read the relative workspace probe" });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.cwd, f.cwd);
  assert.equal(mcp.rootsCalls(), 5);
  const request = await f.provider(0, "Read the relative workspace probe");
  assert.match(JSON.stringify(request.payload.messages[0]), /E2E identity worker/);
  request.reply([tool("read", { path: "probe.txt" })]);
  const result = await f.provider(1, "authorized workspace contents");
  assert.doesNotMatch(result.last, /MCP host decoy/);
  result.reply("Read from the rooted workspace");
  const id: string = accepted.task_id;
  const completed = await mcp.ok(wait, { task_ids: [id] });
  assert.equal(completed.terminal_outputs[id].result_text, "Read from the rooted workspace");
  assert.equal(completed.runs[0].run_epoch, accepted.run_epoch);
  await mcp.ok(cancel, { task_ids: [id], reason: "Join ownership cleanup" });
  assert.ok((await readFile(id, "utf8")).startsWith('{"type":"session"'));
  const evidence = await mcp.ok(activity, { task_id: id, tool_name: "read" });
  assert.equal(evidence.status, "success");
  assert.equal(evidence.items.length, 1);
  assert.match(evidence.items[0].result, /authorized workspace contents/);
  const readCall = completed.runs[0].tool_snapshots.find((call: { name: string }) => call.name === "read");
  assert.equal(readCall?.status, "done");
  assert.equal(readCall.tool_call_id, evidence.items[0].call_id);
  const detail = (segment_part: "args" | "result") => mcp.ok(activity, { task_id: id, tool_call_id: readCall.tool_call_id, segment_part });
  const args = (await detail("args")).call.segment;
  assert.equal(args.part, "args");
  assert.deepEqual(JSON.parse(args.text), { path: "probe.txt" });
  const recorded = (await detail("result")).call.segment;
  assert.equal(recorded.part, "result");
  assert.match(recorded.text, /authorized workspace contents/);

  const escaped = join(f.sessions, "escaped.jsonl"), outside = join(f.host, "outside.jsonl"), relative = join(f.sessions, "relative.jsonl");
  const alias = join(f.sessions, "alias.jsonl"), aliasedHomeId = join(f.configuredHome, "state", "sessions", basename(id));
  const missingId = join(f.sessions, "missing.jsonl"), directoryAlias = join(f.sessions, "alias-dir");
  await symlink(id, alias);
  await symlink(f.sessions, directoryAlias, "dir");
  const pin = (task_id: string) => ({ run_epochs: [{ task_id, run_epoch: accepted.run_epoch }] });
  for (const [task_id, code] of [[alias, "LARVA_SESSION_INVALID"], [aliasedHomeId, "LARVA_SESSION_INVALID"],
    [join(directoryAlias, "missing.jsonl"), "LARVA_SESSION_INVALID"], [missingId, "LARVA_SESSION_NOT_FOUND"]]) {
    for (const tool of [status, activity, panel]) await mcp.error(tool, { task_id }, code);
    await mcp.error(spawn, { ...worker, task_id, task: "Rejected exact handle" }, code);
    if (code === "LARVA_SESSION_INVALID") assert.equal((await mcp.ok(panel, pin(task_id))).row_errors[0].error.code, code);
    await assert.rejects(access(`${task_id}.lock`), { code: "ENOENT" });
  }
  assert.deepEqual(await mcp.ok(panel, pin(missingId)), { runs: [], startup_failures: [], row_errors: [] });
  assert.equal((await mcp.ok(status, { task_id: id })).runs[0].task_id, id);
  assert.equal((await mcp.ok(panel, { task_id: id })).runs[0].task_id, id);
  assert.equal((await mcp.ok(panel, pin(id))).runs[0].run_epoch, accepted.run_epoch);
  const moved = join(f.sessions, "moved.jsonl");
  await rename(id, moved);
  await symlink(moved, id);
  assert.equal((await mcp.ok(panel, pin(id))).row_errors[0].error.code, "LARVA_SESSION_INVALID");
  await rm(id);
  assert.equal((await mcp.ok(panel, { task_id: id })).runs[0].run_epoch, accepted.run_epoch);
  const retained = await mcp.ok(panel, pin(id));
  assert.equal(retained.runs[0].result_text, "Read from the rooted workspace");
  await rename(moved, id);
  // A byte-identical, valid transcript just outside the real containment boundary.
  await writeFile(outside, await readFile(id));
  await symlink(outside, escaped);
  await writeFile(relative, header(".")); // Resolves to a real directory if a relative path is accidentally admitted.
  await mcp.error(activity, { task_id: escaped }, "LARVA_SESSION_INVALID");
  await mcp.error(status, { task_id: escaped }, "LARVA_SESSION_INVALID");
  assert.deepEqual((await mcp.ok(status, { scope: "disk" })).disk_sessions, [
    { task_id: id, cwd: f.cwd, cwd_exists: true, lock_state: "unlocked", updated_at: (await stat(id)).mtime.toISOString() },
  ]);
  await mcp.error(spawn, { ...worker, task_id: relative, task: "must not resolve relative header" }, "LARVA_SESSION_INVALID");
  await mcp.error(spawn, { ...worker, task_id: id, cwd: f.host, task: "must not override recorded workspace" }, "LARVA_BAD_INPUT");
  assert.equal(f.requests.length, 2);

  mcp.setRoots(pathToFileURL(f.host).href);
  const resume = await mcp.ok(spawn, { ...worker, task_id: id, task: "Resume in recorded workspace" });
  assert.equal(resume.cwd, f.cwd);
  assert.equal(resume.task_id, id);
  assert.notEqual(resume.run_epoch, accepted.run_epoch);
  assert.equal(mcp.rootsCalls(), 5, "resume must not consult roots");
  (await f.provider(2, "Resume in recorded workspace")).reply([tool("read", { path: "probe.txt" })]);
  (await f.provider(3, "authorized workspace contents")).reply("Resume read the original workspace");
  assert.equal((await mcp.ok(wait, { task_ids: [id] })).terminal_outputs[id].result_text, "Resume read the original workspace");
  assert.equal((await mcp.close()).code, 0);
}, { aliasedHome: true }));

test("packaged MCP cold resume verifies a cross-provider override and then returns to the Persona route", { timeout: 30_000 }, () => fixture(async f => {
  const personaPath = f.personaFile("worker");
  await writeFile(personaPath, JSON.stringify({ ...JSON.parse(await readFile(personaPath, "utf8")), thinking: "high" }));
  const catalog = JSON.parse(await readFile(f.modelCatalog, "utf8"));
  catalog.providers["provider-a"].models[0].reasoning = false;
  await writeFile(f.modelCatalog, JSON.stringify(catalog));
  await writeFile(join(f.home, "model-map.json"), JSON.stringify({ models: {
    "fixture/worker": { provider: "fixture", model_id: "mapped-worker" },
    "explicit/alias": { provider: "provider-a", model_id: "model-a" },
  } }));
  const mcp = f.mcp();
  await mcp.initialize();
  const run = async (args: object, task: string, model: string, thinking: string, history?: string) => {
    const from = f.requests.length;
    const accepted = await mcp.ok(spawn, { ...worker, ...args, task });
    const { task_id } = accepted;
    const request = await f.provider(from, task);
    assert.equal(request.payload.model, model.split("/")[1]);
    if (history) assert.ok(JSON.stringify(request.payload.messages).includes(history), "the resumed request includes recorded history");
    const row = (await mcp.ok(status, { task_id })).runs[0];
    assert.deepEqual([row.model, row.thinking, row.persona_id], [model, thinking, "worker"]);
    request.reply(`Completed ${task}`);
    assert.equal((await mcp.ok(wait, { task_ids: [task_id] })).terminal_outputs[task_id].result_text, `Completed ${task}`);
    await mcp.ok(cancel, { task_ids: [task_id], reason: "Join child cleanup before resume" });
    return accepted;
  };
  const first = await run({ cwd: f.cwd }, "Initial run", "fixture/mapped-worker", "high");
  const { task_id } = first;
  const second = await run({ task_id, model: "explicit/alias" }, "Override run", "provider-a/model-a", "off", "Completed Initial run");
  const third = await run({ task_id }, "Default again", "fixture/mapped-worker", "high", "Completed Override run");
  assert.deepEqual([second.task_id, third.task_id], [task_id, task_id]);
  assert.equal(new Set([first.run_epoch, second.run_epoch, third.run_epoch]).size, 3);
  const unavailable = await mcp.call(spawn, { ...worker, task_id, model: "provider-a/missing", task: "Must not fall back" });
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.structuredContent.error.message, /Model not found: provider-a\/missing/);
  assert.equal(f.requests.length, 3);
  assert.equal((await mcp.close()).code, 0);
}, { modelsOnly: true, usageRoute: true }));

test("MCP status tracks a live Pi tool evicted from display history until it ends", { timeout: 30_000 }, () => fixture(async f => {
  const names = Array.from({ length: 26 }, (_, index) => `call-${index}`);
  const gates = new Map(names.map(name => [`/${name}`, Promise.withResolvers<ServerResponse>()]));
  const server = createServer((request, response) => {
    const gate = gates.get(request.url ?? "");
    if (gate) gate.resolve(response);
    else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const extension = join(f.host, "parallel.mjs"), name = "fixture_parallel";
    await writeFile(extension, `export default pi => pi.registerTool({
      name: '${name}', label: 'Parallel fixture', description: 'Wait for the test to release this call', executionMode: 'parallel',
      parameters: { type: 'object', properties: { gate: { type: 'string', enum: ${JSON.stringify(names)} } }, required: ['gate'] },
      async execute(_, { gate }, signal) {
        const reply = await fetch('http://127.0.0.1:${address.port}/' + gate, { signal });
        return { content: [{ type: 'text', text: await reply.text() }], details: {} };
      },
    });`);
    const agent = dirname(f.modelCatalog);
    await f.config({ subagent: { extension_sources: [join(agent, "provider.mjs"), extension] } });
    const mcp = f.mcp();
    await mcp.initialize();
    const task = "Execute 26 parallel fixture calls";
    const { task_id } = await mcp.ok(spawn, { ...worker, cwd: f.cwd, task });
    const { child_pid } = await lease(task_id);
    (await f.provider(0, task)).reply(names.map(gate => tool(name, { gate })));
    const deadline = AbortSignal.timeout(5_000);
    const reached = new AbortController();
    const [oldest, ...newer] = await Promise.race([
      Promise.all(names.map(gate => gates.get(`/${gate}`)!.promise)),
      once(deadline, "abort", { signal: reached.signal }).then(() => assert.fail("All 26 Pi tools must reach their gates concurrently")),
    ]).finally(() => reached.abort());
    const snapshot = async () => (await mcp.ok(status, { task_id })).runs[0];
    const observe = async (status: string) => {
      const deadline = performance.now() + 5_000;
      for (;;) {
        const run = await snapshot();
        if (run.tool_snapshots.length === 25 && run.tool_snapshots.every((call: { status: string }) => call.status === status)) return run;
        assert.ok(performance.now() < deadline, JSON.stringify(run));
        await delay(10);
      }
    };
    const running = await observe("running");
    assert.deepEqual(running.tool_snapshots.map((row: { args_preview: string }) => JSON.parse(row.args_preview).gate), names.slice(1));
    assert.equal(running.active_tool.tool_call_id, running.tool_snapshots.at(-1).tool_call_id);
    for (const response of newer) response.end("Newer tool completed");
    const partial = await observe("done");
    assert.equal(partial.status, "running");
    assert.equal(f.requests.length, 1, "the evicted tool still holds the tool batch open");
    assert.deepEqual(partial.active_tool, { tool_call_id: "e2e-0-0", name, status: "running" });
    oldest.end("Oldest tool completed");
    const continuation = await f.provider(1, "");
    const ended = await snapshot();
    assert.deepEqual(ended.tool_snapshots, partial.tool_snapshots);
    assert.equal(ended.status, "running", "the provider continuation is still held");
    assert.equal(ended.active_tool, null);
    continuation.reply("Parallel calls completed");
    assert.equal((await mcp.ok(wait, { task_ids: [task_id] })).terminal_outputs[task_id].status, "success");
    assert.equal((await mcp.close()).code, 0);
    assert.throws(() => process.kill(child_pid, 0), { code: "ESRCH" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}));

test("base models.json alone supplies doctor, native Pi, and the bundled MCP child route", { timeout: 30_000 }, () => fixture(async f => {
  const catalog = await readFile(f.modelCatalog);
  const doctor = f.doctor();
  assert.deepEqual(await doctor.exited(), { code: 0, signal: null, stderr: "" });
  assert.equal(doctor.frames[0].ok, true);
  assert.equal(doctor.frames[0].data.personas_checked, 3);
  assert.deepEqual(doctor.frames[0].data.diagnostics, []);
  const pi = f.pi(["--model", "fixture/worker", "--thinking", "off"]);
  assert.deepEqual(await pi.route(), ["fixture", "worker", "off"]);
  assert.equal((await pi.close()).code, 0);

  const mcp = f.cliMcp();
  await mcp.initialize();
  const run = await mcp.ok(spawn, { ...worker, cwd: f.cwd, task: "Use only the base model catalog" });
  assert.equal(run.status, "accepted");
  const { capsule_root } = await lease(run.task_id);
  const capsuleCatalog = join(capsule_root, "agent", "models.json");
  assert.deepEqual(await readFile(capsuleCatalog), catalog);
  assert.equal((await stat(capsuleCatalog)).mode & 0o777, 0o600);
  const request = await f.provider(0, "Use only the base model catalog");
  assert.equal(request.payload.model, "worker");
  request.reply("Model catalog route worked");
  assert.equal((await mcp.ok(wait, { task_ids: [run.task_id] })).terminal_outputs[run.task_id].result_text, "Model catalog route worked");
  assert.equal((await mcp.close()).code, 0);
  await assert.rejects(access(capsule_root), { code: "ENOENT" });
  assert.deepEqual(await readFile(f.modelCatalog), catalog);
}, { modelsOnly: true }));

test("two real MCP processes serialize resume, live leases beat GC, and dead-owner leases are reclaimed", { timeout: 30_000 }, () => fixture(async f => {
  const clients = [f.mcp(), f.mcp()];
  await Promise.all(clients.map(c => c.initialize()));
  const seed = await clients[0].ok(spawn, { ...worker, cwd: f.cwd, task: "Seed lease contention transcript" });
  const id: string = seed.task_id;
  (await f.provider(0, "Seed lease contention transcript")).reply("Lease transcript seeded");
  await clients[0].ok(wait, { task_ids: [id] });
  await clients[0].ok(cancel, { task_ids: [id], reason: "Join seed cleanup" });
  await assert.rejects(access(`${id}.lock`), { code: "ENOENT" });

  const race = await Promise.all(clients.map(c => c.call(spawn, { ...worker, task_id: id, task: "Hold sole resume owner" })));
  const owner = race.findIndex(r => !r.isError);
  assert.notEqual(owner, -1, JSON.stringify(race));
  assert.equal(race[1 - owner].isError, true);
  assert.equal(race[1 - owner].structuredContent.error.code, "LARVA_SESSION_BUSY");
  const live = await f.provider(1, "Hold sole resume owner");
  assert.equal(f.requests.length, 2, "only the winner prompts a real Pi");
  const before = await lease(id);
  assert.equal(before.owner_pid, clients[owner].child.pid);
  assert.equal(before.state, "running");
  assert.ok(Number.isInteger(before.child_pid));
  assert.equal((await clients[1 - owner].ok(status, { scope: "disk" })).disk_sessions[0].lock_state, "active_external");
  await age(id);
  const gc = f.gc();
  assert.equal((await gc.close()).code, 0);
  assert.equal(gc.frames[0].ok, true);
  assert.equal(gc.frames[0].data.deleted_sessions, 0);
  assert.equal(gc.frames[0].data.protected_bytes, (await stat(id)).size);
  assert.deepEqual(await lease(id), before);
  const result = await clients[owner].ok(cancel, { task_ids: [id], reason: "Release contention winner" });
  assert.deepEqual(result.results, [{ task_id: id, outcome: "cancelled" }]);
  await live.waitClosed();
  await assert.rejects(access(`${id}.lock`), { code: "ENOENT" });
  assert.throws(() => process.kill(before.child_pid, 0), { code: "ESRCH" });

  // Model the durable pre-spawn crash state with a positively reaped process:
  // 'reserving' guarantees no child PID or capsule ever existed.
  const dead = gc.child.pid;
  assert.ok(dead);
  assert.throws(() => process.kill(dead, 0), { code: "ESRCH" });
  await mkdir(`${id}.lock`, { mode: 0o700 });
  await writeFile(`${id}.lock/lease.json`, JSON.stringify({ lease_id: "dead-reserver", state: "reserving",
    owner_pid: dead, child_pid: null, capsule_root: null }), { mode: 0o600 });
  const resumed = await clients[1 - owner].ok(spawn, { ...worker, task_id: id, task: "Hold reclaimed session" });
  assert.equal(resumed.task_id, id);
  assert.notEqual(resumed.run_epoch, race[owner].structuredContent.run_epoch);
  const after = await lease(id);
  assert.notEqual(after.lease_id, "dead-reserver");
  assert.equal(after.owner_pid, clients[1 - owner].child.pid);
  const final = await f.provider(2, "Hold reclaimed session");
  final.reply("Reclaimed and completed");
  assert.equal((await clients[1 - owner].ok(wait, { task_ids: [id] })).terminal_outputs[id].result_text, "Reclaimed and completed");
  await clients[1 - owner].ok(cancel, { task_ids: [id], reason: "Join final cleanup" });
  await age(id);
  const unprotected = f.gc();
  assert.equal((await unprotected.close()).code, 0);
  assert.equal(unprotected.frames[0].data.deleted_sessions, 1);
  await clients[owner].error(spawn, { ...worker, task_id: id, task: "GC won before this resume" }, "LARVA_SESSION_NOT_FOUND");
  await assert.rejects(access(`${id}.lock`), { code: "ENOENT" });
  for (const c of clients) assert.equal((await c.close()).code, 0);
}));

test("MCP stale epochs cannot cancel replacements; a live deep descendant retains ownership until shutdown reaps it", { timeout: 30_000 }, () => fixture(async f => {
  const mcp = f.mcp();
  await mcp.initialize();
  const seed = await mcp.ok(spawn, { ...worker, cwd: f.cwd, task: "Seed epoch replacement" });
  const id: string = seed.task_id;
  (await f.provider(0, "Seed epoch replacement")).reply("Epoch one complete");
  await mcp.ok(wait, { task_ids: [id] });
  await mcp.ok(cancel, { task_ids: [id], reason: "Join seed teardown" });
  const next = await mcp.ok(spawn, { ...worker, task_id: id, task: "Hold replacement epoch" });
  assert.notEqual(next.run_epoch, seed.run_epoch);
  const held = await f.provider(1, "Hold replacement epoch");
  const unrelated = await mcp.ok(spawn, { ...worker, cwd: f.cwd, task: "Hold unrelated run" });
  await f.provider(2, "Hold unrelated run");
  const cancellation = { task_ids: [id], reason: "User requested cancellation" };
  const guarded = await mcp.ok(cancel, { ...cancellation, expected_run_epochs: [{ task_id: id, run_epoch: seed.run_epoch }] });
  assert.deepEqual(guarded.results, [{ task_id: id, outcome: "already_terminal" }]);
  const current = (await mcp.ok(status, { task_id: id })).runs[0];
  assert.equal(current.run_epoch, next.run_epoch);
  assert.equal(current.status, "running");

  const { capsule_root, lease_id, child_pid } = await lease(id);
  // Reconstruct the durable edges of a crashed two-hop subtree using real PIDs.
  // The intermediate has already exited; only the leaf prevents retention release.
  const intermediate = f.gc(true), leaf = f.pi();
  assert.equal((await intermediate.exited()).code, 0);
  assert.deepEqual((await leaf.route()).slice(0, 2), ["fixture", "native"]);
  const midPid = intermediate.child.pid, leafPid = leaf.child.pid;
  assert.ok(midPid && leafPid);
  assert.throws(() => process.kill(midPid, 0), { code: "ESRCH" });
  const capsules = join(f.home, "state", "capsules");
  const midRoot = join(capsules, `child-${child_pid}-aa`), leafRoot = join(capsules, `child-${midPid}-bb`);
  for (const root of [midRoot, leafRoot]) await mkdir(join(root, "descendants"), { recursive: true, mode: 0o700 });
  await writeFile(join(midRoot, "owner.json"), JSON.stringify({ owner_pid: child_pid, child_pid: midPid, state: "running" }));
  // A live PID alone is not a verified identity and cannot authorize signaling.
  const leafIdentity = await captureProcessIdentity(leafPid);
  assert.ok(leafIdentity, "The fixture must record the live leaf's start token");
  await writeFile(join(leafRoot, "owner.json"), JSON.stringify({
    owner_pid: midPid, state: "running", child_pid: leafIdentity.pid, child_start_token: leafIdentity.start_token,
  }));
  const evidence = join(capsule_root, "descendants", `child-${child_pid}-aa.json`);
  await writeFile(evidence, JSON.stringify({ pid: midPid, capsule_root: midRoot }));
  await writeFile(join(midRoot, "descendants", `child-${midPid}-bb.json`), JSON.stringify({ capsule_root: leafRoot }));
  // Settle execution naturally: cancelling a running subtree would signal its
  // discoverable leaf. Retrying terminal cleanup must preserve the live proof.
  held.reply("Leader finished while the recorded descendant was still live");
  assert.equal((await mcp.ok(wait, { task_ids: [id] })).terminal_outputs[id].status, "success");
  const declined = await mcp.call(cancel, { ...cancellation, expected_run_epochs: [{ task_id: id, run_epoch: next.run_epoch }] });
  assert.equal(declined.isError, true);
  assert.deepEqual(declined.structuredContent.results, [{ task_id: id, outcome: "cleanup_unconfirmed" }]);
  await held.waitClosed();
  assert.throws(() => process.kill(child_pid, 0), { code: "ESRCH" });
  assert.equal((await lease(id)).lease_id, lease_id);
  assert.equal((await lease(id)).state, "unreconciled");
  assert.equal((await mcp.ok(status, { task_id: unrelated.task_id })).runs[0].status, "running");
  assert.deepEqual(await mcp.request("ping"), {});
  assert.equal(mcp.child.exitCode, null);
  await access(evidence);
  await access(join(capsule_root, "owner.json"));
  await access(`${id}.lock/lease.json`);

  await age(id);
  const competitor = f.mcp();
  await competitor.initialize();
  for (const dryRun of [true, false]) {
    const gc = f.gc(dryRun);
    assert.equal((await gc.exited()).code, 0);
    assert.equal(gc.frames[0].data.deleted_sessions, 0);
    assert.equal(gc.frames[0].data.protected_bytes, (await stat(id)).size + (await stat(unrelated.task_id)).size);
    assert.ok(gc.frames[0].data.unreconciled_capsules.includes(capsule_root));
    assert.equal((await lease(id)).lease_id, lease_id);
    for (const root of [capsule_root, midRoot, leafRoot]) await access(join(root, "owner.json"));
  }
  assert.equal((await competitor.ok(status, { task_id: id })).disk_sessions[0].lock_state, "unreconciled");
  await competitor.error(spawn, { ...worker, task_id: id, task: "Do not reclaim live deep leaf" }, "LARVA_SESSION_BUSY");
  assert.equal((await lease(id)).lease_id, lease_id);
  assert.deepEqual(await mcp.close(), { code: 0, signal: null, stderr: "" });
  await leaf.exited();
  await assert.rejects(access(`${unrelated.task_id}.lock`), { code: "ENOENT" });
  assert.throws(() => process.kill(leafPid, 0), { code: "ESRCH" });
  assert.equal((await competitor.ok(status, { task_id: id })).disk_sessions[0].lock_state, "unlocked");
  for (const dryRun of [true, false]) {
    const gc = f.gc(dryRun);
    assert.equal((await gc.exited()).code, 0);
    assert.equal(gc.frames[0].data.deleted_sessions, 1);
    if (dryRun) await access(id);
  }
  for (const path of [id, `${id}.lock`, capsule_root, midRoot, leafRoot]) await assert.rejects(access(path), { code: "ENOENT" });
}));

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { initTheme, SessionManager, ToolExecutionComponent, type ExtensionContext, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings, setKittyProtocolActive, visibleWidth } from "@earendil-works/pi-tui";
import { inspectSubagentActivity, mcpActivityResult } from "../../src/activity/inspector.ts";
import type { ActivityQuery, PiSubagentWaitOutput, RunSnapshot, SubagentStatusToolInput } from "../../src/core/types.ts";
import { SubagentSupervisor } from "../../src/runtime/supervisor.ts";
import { createMcpTools } from "../../src/surfaces/mcp-tools.ts";
import { piToolRenderers } from "../../src/ui/pi-message-views.ts";
import { confirmPersonaSwitch } from "../../src/ui/pi-selector-tui.ts";
import { openSubagentConsole } from "../../src/ui/pi-subagent-console-tui.ts";
import { presentSubagentResult, terminalLines, terminalText } from "../../src/ui/pi-tui-chrome.ts";
import { PersonaStore } from "../../src/store/persona-store.ts";
import { writeOutputSnapshot } from "../../src/store/artifacts.ts";
import { CODEX_PANEL_URI, renderCodexPanelHtml } from "../../src/ui/codex-panel-html.ts";
import { CODEX_WIDGET_URI, renderCodexWidgetHtml } from "../../src/ui/codex-widget-html.ts";
import { buildSearchMentionsOutput, CODEX_INITIALIZE_INSTRUCTIONS, CODEX_PERSONA_URI_TEMPLATE, parsePersonaResourceUri,
  personaResourceUri } from "../../src/ui/codex-mentions.ts";

// Execute the shipped script with a deterministic iframe host, virtual timers,
// and a DOM tree. Drive only the public bridge, visibility, and rendered buttons.
class Element {
  #text = "";
  children: Element[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  disabled = false;
  onclick?: () => void;
  scrollTop = 0;
  scrollLeft = 0;
  value = "";
  parent?: Element;
  style = { setProperty: () => {} };
  readonly tag: string;
  readonly #focusNode: (node: Element) => void;
  constructor(tag: string, focusNode: (node: Element) => void) {
    this.tag = tag;
    this.#focusNode = focusNode;
  }
  set textContent(value: string) { this.#text = String(value); }
  get textContent(): string { return [this.#text, ...this.children.map(node => node.textContent)].filter(Boolean).join(" "); }
  append(node: Element) { node.parent = this; this.children.push(node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
  replaceChildren() { this.children = []; this.#text = ""; }
  select() { this.focus(); }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  focus() { this.#focusNode(this); }
  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap(node => {
      const matches = selector === "[data-scroll-key]" ? !!node.dataset.scrollKey
        : selector === "[data-started-at]" ? !!node.dataset.startedAt : selector === node.tag;
      return [...(matches ? [node] : []), ...node.querySelectorAll(selector)];
    });
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
  contains(node: Element): boolean { return node === this || this.children.some(child => child.contains(node)); }
}

type Rpc = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function mount(html: string, clipboard: "native" | "legacy" | "unavailable" = "unavailable") {
  const sent: Rpc[] = [];
  const copied: string[] = [];
  const winEvents = new Map<string, (event: unknown) => void>();
  const docEvents = new Map<string, () => void>();
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let sequence = 0;
  let focus: Element | undefined;
  let resizeDisconnected = false, measuredHeight = 300;
  let selected: Element | undefined, now = Date.parse("2026-01-01T00:00:05Z");
  let resize: () => void, clock: (() => void) | undefined;
  const create = (tag: string) => new Element(tag, node => { focus = node; });
  const root = Object.assign(create("div"), { getBoundingClientRect: () => ({ height: measuredHeight }) });
  const parent = { postMessage: (message: Rpc) => sent.push(JSON.parse(JSON.stringify(message))) };
  const doc = {
    getElementById: () => root, createElement: create, documentElement: create("html"),
    createElementNS: (namespaceURI: string, tag: string) => Object.assign(create(tag), { namespaceURI }),
    get activeElement() { return focus; }, visibilityState: "visible",
    getSelection: () => ({ isCollapsed: !selected, anchorNode: selected }),
    addEventListener: (name: string, fn: () => void) => docEvents.set(name, fn),
    ...(clipboard === "legacy" && { execCommand(command: string) {
      assert.equal(command, "copy");
      assert.equal(focus?.tag, "textarea");
      copied.push(focus!.value);
      return true;
    } }),
  };
  const script = /<script>([\s\S]+)<\/script>/.exec(html)?.[1];
  assert.ok(script);
  runInNewContext(script, {
    document: doc, window: { parent, addEventListener: (name: string, fn: (event: unknown) => void) => winEvents.set(name, fn) },
    ...(clipboard === "native" && { navigator: { clipboard: { async writeText(value: string) { copied.push(value); } } } }),
    ResizeObserver: class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() { resizeDisconnected = true; } },
    Date: class extends Date { static now() { return now; } },
    setInterval(callback: () => void, delay: number) { assert.equal(delay, 1000); clock = callback; return 1; },
    clearInterval() { clock = undefined; },
    setTimeout(callback: () => void, delay: number) { timers.set(++sequence, { callback, delay }); return sequence; },
    clearTimeout(id: number) { timers.delete(id); },
  }, { timeout: 1000 });
  function send(message: Rpc, source: object = parent) {
    winEvents.get("message")?.({ data: { jsonrpc: "2.0", ...message }, source });
  }
  function button(name: string) { return root.querySelectorAll("button").find(node => (node.attributes.get("aria-label") ?? node.textContent) === name); }
  const calls = (name: string) => sent.filter(message => message.method === "tools/call" && message.params?.name === name);
  function lastCall(name: string) { const request = calls(name).at(-1); assert.ok(request); return request; }
  const answered = new Set<Rpc>();
  async function reply(request: Rpc, result: unknown) {
    answered.add(request);
    send({ id: request.id, result });
    await turn();
  }
  const input = (args: object) => send({ method: "ui/notifications/tool-input", params: { arguments: args } });
  return {
    root, sent, calls, lastCall, reply, button, copied, input,
    async replySnapshot(result: unknown) {
      const pending = calls(panelTool).filter(request => !answered.has(request));
      assert.equal(pending.length, 1);
      await reply(pending[0], result);
    },
    get focus() { return focus; },
    select(node?: Element) { selected = node; docEvents.get("selectionchange")?.(); },
    resize(height: number) { measuredHeight = height; resize(); },
    tick() { now += 1000; clock?.(); },
    disconnect() { winEvents.get("messageerror")?.({ source: parent }); },
    get text() { return root.textContent; }, get timerCount() { return timers.size; },
    get mode() { return doc.documentElement.dataset.mode; }, get resizeDisconnected() { return resizeDisconnected; },
    async init(modes: string[], autoInput = true) {
      const init = sent[0];
      assert.equal(init.method, "ui/initialize");
      assert.deepEqual(init.params?.appCapabilities, { availableDisplayModes: modes });
      await reply(init, { hostContext: { displayMode: modes[0] } });
      assert.ok(sent.some(message => message.method === "ui/notifications/initialized"));
      if (autoInput && modes.length === 1) input({});
    },
    notify(method: string, params: Record<string, unknown>) { send({ method, params }); },
    foreign(message: Rpc) { send(message, {}); },
    result(data: object, isError = false) {
      send({ method: "ui/notifications/tool-result", params: { structuredContent: data, isError } });
    },
    click(name: string) { const node = button(name); assert.ok(node && !node.disabled, name); node.onclick?.(); },
    visibility(value: "visible" | "hidden") { doc.visibilityState = value; docEvents.get("visibilitychange")?.(); },
    fire(delay: number) {
      const next = Array.from(timers).find(([, timer]) => timer.delay === delay);
      assert.ok(next, `timer ${delay}`);
      timers.delete(next[0]); next[1].callback();
    },
    teardown() { send({ id: 600, method: "ui/resource-teardown" }); },
  };
}

const panelTool = "larva_subagent_panel", statusTool = "larva_subagent_status", cancelTool = "larva_subagent_cancel";
const id = "/example/sessions/a.jsonl", second = "/example/sessions/b.jsonl";
function run(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return { task_id: id, run_epoch: "old", persona_id: "reviewer", cwd: "/repo", status: "running",
    phase: "waiting_for_child", output_state: "pending", tool_call_count: 0, started_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:01Z", ...overrides };
}
function snapshot(runs: RunSnapshot[], extras = {}) {
  return { structuredContent: { runs, startup_failures: [], ...extras } };
}
function accept(app: ReturnType<typeof mount>) {
  app.input({ task: "Review", persona_id: "reviewer", task_id: id });
  app.result({ status: "accepted", task_id: id, run_epoch: "old", cwd: "/repo" });
}

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;

function overlay(rows = 30, requestRender = () => {}, colors: Pick<Theme, "fg" | "bold"> = theme) {
  let component: { render(width: number): string[]; handleInput(data: string): void };
  const ctx = { ui: { custom: (factory: Function) => new Promise(resolve => {
    component = factory({ terminal: { rows }, requestRender }, colors, {}, resolve);
  }) } } as unknown as ExtensionContext;
  return { ctx, key: (data: string) => component.handleInput(data),
    render: (width = 80) => component.render(width).map(terminalText) };
}

test("Pi strips terminal controls, keeps JSON-like results literal, and renders Markdown", () => {
  const controls = "\x1b[?25lCompiling\x1b[?25h\x1b]8;;https://example.com\x07visible\x1b]8;;\x1b\\\x1bPignored\x1b\\ done";
  assert.equal(terminalText(controls), "Compilingvisible done");
  assert.deepEqual(terminalLines("\x9b?25lOK\x9dignore\x9c!", 30), ["OK!"]);
  for (const source of ['{"n":90071992547409931234,"n":1e-99}\n\n# read **literally**', '[true, "**literal**"]']) {
    assert.deepEqual(presentSubagentResult(source).render(200).map(terminalText), source.split("\n"));
  }
  assert.deepEqual(presentSubagentResult("```text\nkept as code").render(50).map(line => terminalText(line).trimEnd()),
    ["```text", "  kept as code", "```"]);
  assert.deepEqual(presentSubagentResult("**Formatted**").render(50).map(line => terminalText(line).trimEnd()), ["Formatted"]);
  const render = piToolRenderers("larva_subagent_status", "Status").renderResult!;
  type Context = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];
  const result = render({ isError: true, details: undefined, content: [{ type: "text", text: "\x1b[?25lInvalid query\nUse an exact handle." }] },
    { expanded: false, isPartial: false }, theme, {} as Context);
  assert.deepEqual(result.render(70), ["Invalid query", "Use an exact handle."]);
});

function waitCard(details: PiSubagentWaitOutput, isPartial = false, options: { return_when?: "any" | "first_error"; timeout_ms?: number } = {}) {
  initTheme("dark");
  const name = "larva_subagent_wait";
  const args = { task_ids: details.runs.map(row => row.task_id), return_when: "any", ...options };
  const card = new ToolExecutionComponent(name, "wait-test", args, {}, piToolRenderers(name, "Wait"),
    { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5], "/repo");
  card.updateResult({ details, isError: false, content: [{ type: "text", text: "MODEL_ONLY_SENTINEL" }] }, isPartial);
  return (width: number, expanded: boolean) => {
    card.setExpanded(expanded);
    const lines = card.render(width).slice(1); // Native Pi adds a spacer before its tool Box.
    for (const line of lines) {
      assert.equal(visibleWidth(line), width);
      assert.doesNotMatch(line, /\x1b\[0?m|\x1b\[2J/);
      assert.ok(line.isWellFormed());
    }
    const text = lines.map(line => terminalText(line).trim()).join("\n");
    assert.doesNotMatch(text, /MODEL_ONLY_SENTINEL/);
    return text;
  };
}

test("Pi wait shows execution and all five output states, with expandable text and an artifact entrypoint", async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "larva-wait-view-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const priorKeys = getKeybindings();
  const keys = new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+g" } });
  setKeybindings(keys);
  t.after(() => setKeybindings(priorKeys));
  const inline = await writeOutputSnapshot(home, "界👩🏽‍💻 first\n\x1b[0msecond\n\x1b[mfinal inline line");
  const artifact = await writeOutputSnapshot(home, "Artifact excerpt\n" + "word ".repeat(7_500) + "FILE_ONLY_TAIL");
  const badOutput = await writeOutputSnapshot(home, "\uD800");
  assert.ok(artifact.full_output_artifact);
  const runs = [
    run({ status: "success", phase: "success" }),
    run({ task_id: second, status: "failed", phase: "failed", ...inline,
      error: { code: "LARVA_CHILD_RUNTIME_FAILED", message: "Child stopped\nAdditional failure context" } }),
    run({ task_id: "/example/sessions/c.jsonl", status: "success", phase: "success", ...artifact }),
    run({ task_id: "/example/sessions/d.jsonl", status: "success", phase: "success", ...badOutput, cleanup_unconfirmed: true }),
    run({ task_id: "/example/sessions/e.jsonl", status: "cancelled", phase: "cancelled", output_state: "evicted" }),
  ];
  const render = waitCard({ runs, ready: true, timed_out: true });
  const compact = render(160, false), expanded = render(160, true);
  assert.match(compact, /Ready · Timed out · 5\/5 ready \(execution\)/);
  assert.match(compact, /Execution: success[^\n]*\nOutput: pending/);
  assert.match(compact, /Execution: failed[^\n]*\nOutput: inline\nError: Child stopped\n界👩🏽‍💻 first\nsecond/);
  assert.match(compact, /Output: artifactized\nPreview — full output saved to artifact\nArtifact excerpt/);
  assert.match(compact, /Execution: success[^\n]*\nOutput: delivery failed\nCleanup unconfirmed\nOutput diagnostic: Output is not well-formed UTF-16\./);
  assert.match(compact, /Execution: cancelled[^\n]*\nOutput: evicted/);
  assert.match(compact, /ctrl\+g to expand/);
  assert.doesNotMatch(compact, /final inline line|Additional failure context|Full output artifact/);
  assert.match(expanded, /Additional failure context[\s\S]*final inline line/);
  assert.ok(expanded.includes(`Full output artifact: ${artifact.full_output_artifact.path}`));
  assert.match(expanded, /Full output: \/larva-subagent → Output/);
  assert.doesNotMatch(expanded, /FILE_ONLY_TAIL|to expand/);
  for (const width of [12, 3]) {
    render(width, false);
    render(width, true);
  }
});

test("Pi wait renders a cross-target question separately from bound paused runs", () => {
  const pending_input = { uplink_id: "ask-1", message: "Choose a fixture?\nUse the smaller one if possible.", created_at: "2026-01-01T00:00:04Z" };
  const paused = run({ status: "awaiting_input", phase: "awaiting_input", pending_input: { ...pending_input, message: "Continue current review?" } });
  const render = waitCard({ runs: [paused], ready: false, timed_out: false, awaiting_input: true,
    ask_unblock: { task_id: second, run_epoch: "other", persona_id: "tester", pending_input } });
  const compact = render(100, false);
  assert.match(compact, /Awaiting input · 0\/1 ready/);
  assert.match(compact, /Question from outside wait targets · tester #b\nPending input: Choose a fixture\?/);
  assert.match(compact, /\? reviewer #a · Execution: awaiting input[^\n]*\nOutput: pending\nPending input: Continue current review\?/);
  assert.match(compact, /… \(details(?:, .* to expand)?\)/);
  assert.doesNotMatch(compact, /Use the smaller one/);
  assert.match(render(100, true), /Use the smaller one/);
  const partial = waitCard({ runs: [run()], ready: false, timed_out: false }, true)(100, false);
  assert.match(partial, /Waiting… · 0\/1 ready[\s\S]*Execution: running[^\n]*\nOutput: pending/);
  assert.doesNotMatch(partial, /… \(details|Awaiting input/);
});

test("Pi wait distinguishes a settled first_error non-match from a non-consuming snapshot", () => {
  const runs = [run({ status: "success", phase: "success", output_state: "inline", result_text: "Completed fixture" })];
  const settled = waitCard({ runs, ready: false, timed_out: false }, false, { return_when: "first_error" })(100, false);
  assert.match(settled, /No errors · 0\/1 ready \(execution\)[\s\S]*Output: inline[\s\S]*Completed fixture/);
  const snapshot = waitCard({ runs, ready: true, timed_out: false }, false, { timeout_ms: 0 })(100, false);
  assert.match(snapshot, /Snapshot · Ready · 1\/1 ready \(execution\)[\s\S]*Completed fixture/);
  assert.doesNotMatch(snapshot, /No errors|Waiting…/);
});

const notice = {
  id: "notice-1", direction: "child_to_parent", kind: "notify", message: "Review <em>ready</em> for integration",
  created_at: "2026-01-01T00:00:02Z",
} as const;

test("Pi Timeline renders a notice without pending-input state", async () => {
  const warnings: string[] = [];
  const app = overlay(30, undefined, { bold: theme.bold, fg(color, text) {
    if (color === "warning") warnings.push(text);
    return text;
  } });
  const current = run({ interactions: [
    { ...notice, id: "report-1", kind: "report", message: "Progress report" },
    { ...notice, id: "ask-1", kind: "ask", message: "Previously answered question?" },
    notice,
  ] });
  const closing = openSubagentConsole(app.ctx, {
    status: async () => ({ runs: [current], startup_failures: [] }),
    subscribe: () => () => {},
  } as unknown as SubagentSupervisor, current.task_id);
  try {
    await turn();
    const summary = app.render(100).join("\n");
    assert.match(summary, /running · waiting_for_child/);
    assert.doesNotMatch(summary, /Pending input|awaiting.input/);
    app.key("4");
    const timeline = app.render(100).join("\n");
    assert.match(timeline, /Child → parent · report · Progress report/);
    assert.match(timeline, /Child → parent · question · Previously answered question\?/);
    assert.match(timeline, /Child → parent · notice · Review <em>ready<\/em> for integration/);
    assert.doesNotMatch(timeline, /Pending input|awaiting.input|needs input/i);
    assert.deepEqual(warnings, ["⇄ Child → parent · question"]);
  } finally {
    app.key("\x1b");
    await closing;
  }
});

test("Pi console aligns status badges and shows local start times and short run handles", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 0, 1, 12) });
  const app = overlay(24);
  const tool = { tool_call_id: "read-1", name: "read", status: "running" } as const;
  const cases: [Partial<RunSnapshot>, string, string, string?][] = [
    [{ status: "accepted", phase: "starting" }, "… acc ", " [starting]", "Cancel"],
    [{ active_tool: tool }, "▶ run ", " [read]", "Cancel"],
    [{ phase: "stall_suspected" }, "⚠ stl ", " [stall suspected]", "Cancel"],
    [{ status: "awaiting_input", phase: "awaiting_input" }, "? ask ", " [awaiting input]", "Cancel"],
    [{ status: "cancelling", phase: "cancelling" }, "■ cxl ", ""],
    [{ status: "success", phase: "success", cleanup_unconfirmed: true }, "⚠ cln ", "", "Retry cleanup"],
    [{ status: "failed", phase: "failed", cleanup_unconfirmed: true }, "⚠ cln ", "", "Retry cleanup"],
    [{ status: "cancelled", phase: "cancelled", cleanup_unconfirmed: true }, "⚠ cln ", "", "Retry cleanup"],
    [{ status: "success", phase: "success", active_tool: tool }, "✓ ok  ", ""],
    [{ status: "failed", phase: "failed" }, "✗ err ", ""],
    [{ status: "cancelled", phase: "cancelled" }, "⚠ cnc ", ""],
  ];
  const timestamps = [new Date(2026, 0, 1, 3, 4, 5), new Date(2025, 11, 31, 23, 54, 5), new Date(2025, 0, 1, 3, 4, 5)];
  const labels = ["03:04:05", "12-31 23:54", "01-01 03:04"];
  const runs = cases.map(([state], i) => run({ task_id: `/example/sessions/run-${i}.jsonl`,
    started_at: timestamps[i % timestamps.length].toISOString(), task_preview: `Inspect files ${i}`, ...state }));
  const active = runs.slice(0, 8);
  const closing = openSubagentConsole(app.ctx, {
    status: async ({ scope }: SubagentStatusToolInput) => ({ runs: scope === "active" ? active : runs, startup_failures: [] }),
    captureFleet: () => active.map(({ task_id, run_epoch }) => ({ task_id, run_epoch })),
    subscribe: () => () => {},
  } as unknown as SubagentSupervisor);
  try {
    for (const [heading, count] of [[/○ Active \(8\)   ● Recent   ○ Disk/, runs.length], [/● Active \(8\)   ○ Recent   ○ Disk/, active.length]] as const) {
      await turn();
      const lines = app.render(100), screen = lines.join("\n");
      assert.match(screen, heading);
      assert.doesNotMatch(screen, /\/example\/sessions\/|\.jsonl/);
      for (const [i, [, badge, tag, action]] of cases.slice(0, count).entries()) {
        const body = `${badge}${labels[i % labels.length]} reviewer #run-${i}${tag} · Inspect files ${i}`;
        const line = lines.find(line => line.includes(body));
        assert.ok(line, `missing status, local timestamp or progress tag: ${body}`);
        if (action) assert.ok(line.includes(`[${action}] ${body}`), line);
        else assert.doesNotMatch(line, /\[(?:Cancel|Retry cleanup)\]/);
        assert.equal(visibleWidth(badge), 6);
      }
      if (count === runs.length) app.key("[");
    }
  } finally {
    app.key("\x1b");
    await closing;
  }
});

test("Pi console honors CSI-u shortcuts, wraps tool previews, and detaches pending cancel", async () => {
  const app = overlay(32);
  const queries: SubagentStatusToolInput[] = [];
  const failures = Array.from({ length: 8 }, (_, index) => ({ persona_id: `startup-${index}`,
    updated_at: index === 7 ? "\x1b[31munknown\x1b[0m" : new Date(2000, 0, 1, 3, 4, 5).toISOString(),
    error: { message: `Startup diagnostic ${index}` } }));
  const literal = '{"n":90071992547409931234,"n":1e-99}\n# not a heading';
  let settleCancel!: () => void, unsubscribed = 0;
  const closing = openSubagentConsole(app.ctx, {
    status: async (query: SubagentStatusToolInput) => { queries.push(query); return { runs: [run({ tool_snapshots: [{ tool_call_id: "a", name: "read",
      status: "done", args_preview: "multi-line argument\nargument tail", output_preview: "A tool preview that wraps to multiple visible rows including OUTPUTTAIL" }] })], startup_failures: failures }; },
    captureFleet: () => [],
    subscribe: () => () => unsubscribed++,
    readRunTextSlice: async ({ source }: { source: string }) => ({ state: "ok", text: source + "\n" + literal }),
    cancel: () => new Promise(resolve => { settleCancel = () => resolve({ results: [{ outcome: "cancelled" }] }); }),
  } as unknown as SubagentSupervisor);
  await turn();
  setKittyProtocolActive(true);
  try {
    app.key("\x1b[91u"); // [ switches Recent → Active.
    await turn();
    assert.equal(queries.at(-1)?.scope, "active");
    for (const [key, source] of [["50", "prompt"], ["51", "output"]]) {
      app.key(`\x1b[${key}u`);
      await turn();
      const rendered = app.render().join("\n");
      assert.match(rendered, new RegExp(source));
      for (const line of literal.split("\n")) assert.ok(rendered.includes(line));
    }
    app.key("\x1b[52u");
    const timeline = app.render(35);
    assert.ok(timeline.some(line => line.includes("argument tail")));
    assert.ok(timeline.some(line => line.includes("OUTPUTTAIL")));
    assert.ok(timeline.every(line => visibleWidth(line) <= 35));
    app.key("u");
    assert.match(app.render().join("\n"), /Startup failed · startup-0 · 01-01 03:04 · Startup diagnostic 0/);
    assert.match(app.render().join("\n"), /Startup failed · startup-7 · unknown · Startup diagnostic 7/);
    app.key("u");
    app.key("c");
    assert.match(app.render().join("\n"), /CANCEL SUBAGENT[\s\S]*a\.jsonl[\s\S]*Cancelled from the Subagent Console/);
    app.key("\r");
    assert.match(app.render().join("\n"), /Cancel in progress/);
    app.key("\x1b");
    await closing;
    assert.equal(unsubscribed, 1);
  } finally { setKittyProtocolActive(false); settleCancel?.(); }
});

test("Pi console N pages a recorded Disk prompt and rejects a changed transcript", { timeout: 5_000 }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "larva-console-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const session = SessionManager.create(home, join(home, "state", "sessions"));
  const page = (marker: string) => marker + "\n" + "🙂".repeat(4_000 - marker.length - 1);
  session.appendMessage({ role: "user", content: page("First disk page") + page("Second disk page") + "Third disk page", timestamp: Date.now() });
  const updated = new Date(2000, 1, 2, 3, 4, 5);
  const taskId = session.getSessionFile()!;
  utimesSync(taskId, updated, updated);
  const name = basename(taskId, ".jsonl");

  const renders = new EventEmitter();
  const app = overlay(30, () => { renders.emit("render"); });
  const view = (width?: number) => app.render(width).join("\n");
  const see = async (pattern: RegExp) => {
    while (!pattern.test(view())) await once(renders, "render", { signal: t.signal });
  };
  const closing = openSubagentConsole(app.ctx, new SubagentSupervisor({ home }));
  try {
    app.key("]");
    await see(/unlocked/);
    assert.ok(view(160).includes(`› 02-02 03:04 #${name.slice(0, 10)}… unlocked · ${home}`));
    app.key("2");
    await see(/First disk page/);
    assert.match(view(), /N next/);
    app.key("n");
    await see(/Second disk page|Text unavailable/);
    assert.match(view(), /Second disk page/);
    assert.doesNotMatch(view(), /First disk page/);
    session.appendCustomEntry("fixture", { changed: true });
    app.key("n");
    await see(/Third disk page|Text unavailable/);
    assert.match(view(), /Text unavailable/);
    assert.doesNotMatch(view(), /N next/);
  } finally {
    app.key("\x1b");
    await closing;
  }
});

test("Pi Timeline opens saved args and results without a nested result chooser", { timeout: 5_000 }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "larva-console-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, "state", "sessions"), taskId = join(folder, "child.jsonl");
  mkdirSync(folder, { recursive: true });
  const timestamp = "2026-01-01T00:00:00Z";
  const result = (id: string, content: string) => ({ type: "message", id, parentId: "call", timestamp,
    message: { role: "toolResult", toolCallId: "saved", toolName: "read", content, isError: false } });
  const rows = [
    { type: "session", id: "child", version: 3, cwd: home },
    { type: "message", id: "call", parentId: null, timestamp,
      message: { role: "assistant", content: [{ type: "toolCall", id: "saved", name: "read", arguments: { path: "saved-args" } }] } },
    result("first", "saved-result"),
  ];
  writeFileSync(taskId, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const renders = new EventEmitter();
  const app = overlay(30, () => { renders.emit("render"); });
  const view = () => app.render(100).join("\n");
  const see = async (pattern: RegExp) => {
    const signal = AbortSignal.timeout(2_000);
    while (!pattern.test(view())) {
      await once(renders, "render", { signal }).catch(error => {
        throw new Error(`Waiting for ${pattern}:\n${view()}`, { cause: error });
      });
    }
  };
  const closing = openSubagentConsole(app.ctx, new SubagentSupervisor({ home }), taskId);
  try {
    await see(/Recorded session/);
    app.key("4"); app.key("\r");
    await see(/Recorded tools · J\/K select/);
    app.key("\r");
    await see(/Recorded args[\s\S]*saved-args/);
    app.key("\x1b"); app.key("v");
    await see(/Recorded result[\s\S]*saved-result/);
    app.key("\x1b");
    writeFileSync(taskId, JSON.stringify(result("second", "second-result")) + "\n", { flag: "a" });
    app.key("v");
    await see(/No unambiguous saved segment/);
    assert.doesNotMatch(view(), /Candidate|second-result/);
  } finally {
    app.key("\x1b"); app.key("\x1b"); app.key("\x1b");
    await closing;
  }
});

test("compact Pi persona confirmation can scroll through target and reason", async () => {
  const app = overlay(6);
  const respond = (choice: unknown) => assert.equal(choice, null);
  const confirmation = confirmPersonaSwitch(app.ctx, "source")({ persona_id: "long-target-persona", reason: "A long reason with final evidence.",
    choices: [{ id: "borrow_once", label: "Borrow once" }, { id: "deny", label: "Deny" },
      { id: "auto_borrow", label: "Auto-borrow for this session" }, { id: "switch_persistently", label: "Switch persistently" }], signal: new AbortController().signal, respond });
  const states = [app.render(28).join("\n")];
  for (let i = 0; i < 5; i++) { app.key("\x1b[6~"); states.push(app.render(28).join("\n")); }
  assert.match(states[0], /Borrow once/);
  assert.ok(states.some(view => view.includes("long-target-persona")));
  assert.ok(states.some(view => view.includes("final evidence.")));
  app.key("\x03");
  await confirmation;
});

test("spawn and wait cards do not query or show other runs before acceptance or on rejection", async () => {
  for (const input of [{ task: "resume", persona_id: "reviewer", task_id: id }, { task_ids: [id] }]) {
    const app = mount(renderCodexWidgetHtml());
    await app.init(["inline", "fullscreen"]);
    app.input(input);
    assert.match(app.text, /Waiting for this tool call/);
    app.foreign({ method: "ui/notifications/tool-result", params: { structuredContent: run({ status: "accepted" }) } });
    app.notify("ui/notifications/host-context-changed", { displayMode: "fullscreen" });
    assert.match(app.text, /Waiting for this tool call/);
    assert.equal(app.button("Cancel"), undefined);
    app.result({ status: "failed", runs: [run()], error: { message: "Access denied" } }, true);
    assert.match(app.text, /Access denied/);
    assert.doesNotMatch(app.text, /reviewer|Subagent run|Output pending/);
    assert.equal(app.button("Cancel"), undefined);
    assert.deepEqual(app.calls(panelTool), []);
  }
});

test("a wait without snapshots remains unbound after its result", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  app.input({ task_ids: [id] });
  app.result({ ready: false, timed_out: true, runs: [], terminal_outputs: {} });
  assert.match(app.text, /No run snapshot was returned for this wait/);
  assert.equal(app.button("Cancel"), undefined);
  assert.deepEqual(app.calls(panelTool), []);
});

test("first_error widget distinguishes all-success settlement from timeout", async () => {
  for (const timed_out of [true, false]) {
    const app = mount(renderCodexWidgetHtml());
    await app.init(["inline", "fullscreen"]);
    app.input({ task_ids: [id], return_when: "first_error" });
    const output_state = timed_out ? "pending" : "inline";
    app.result({ ready: false, timed_out, runs: [run({ status: "success", phase: "success", output_state })] });
    assert.match(app.text, timed_out ? /Wait not ready · Timed out/ : /Wait settled with no errors/);
    app.teardown();
  }
});

test("paused spawn and wait receipts pin their epoch and show pending input before refresh", async () => {
  const pending_input = { uplink_id: "question-2", message: "Use the <em>existing</em> fixture?", created_at: "2026-01-01T00:00:03Z" };
  const pause = { task_id: id, run_epoch: "old", cwd: "/repo", status: "awaiting_input", phase: "awaiting_input", pending_input } as const;
  const paused = run({ ...pause, interactions: [
    { id: "z-report", direction: "child_to_parent", kind: "report", message: "Initial report <b>[REDACTED]</b>", created_at: pending_input.created_at },
    notice,
    { id: "a-reply", direction: "parent_to_child", kind: "steer", message: "Previous directive", created_at: pending_input.created_at },
    { id: "m-question", direction: "child_to_parent", kind: "ask", message: "Fixture question", created_at: pending_input.created_at },
  ] });
  for (const kind of ["spawn", "wait"]) {
    const app = mount(renderCodexWidgetHtml());
    await app.init(["inline", "fullscreen"]);
    if (kind === "spawn") {
      app.input({ persona_id: "reviewer", task: "Review", wait_for_completion: true });
      app.result(pause);
    } else {
      app.input({ task_ids: [id] });
      app.result({ ready: false, timed_out: false, awaiting_input: true, runs: [paused] });
      assert.match(app.text, /Wait returned for pending input/);
    }
    assert.deepEqual(app.lastCall(panelTool).params?.arguments, { run_epochs: [{ task_id: id, run_epoch: "old" }] });
    assert.match(app.text, /Awaiting input.*Pending input.*Use the <em>existing<\/em> fixture\?/);
    assert.equal(app.root.querySelector("em"), undefined);
    assert.doesNotMatch(app.text, /Interactions|Previous directive/);
    await app.reply(app.lastCall(panelTool), snapshot([paused]));
    app.notify("ui/notifications/host-context-changed", { displayMode: "fullscreen" });
    assert.match(app.text, /Active · 1.*Pending input/);
    app.click("Timeline");
    assert.match(app.text, /Interactions.*Child → Parent · Report.*Initial report <b>\[REDACTED\]<\/b>.*Child → Parent · Notice.*Review <em>ready<\/em> for integration.*Parent → Child · Steer.*Previous directive.*Child → Parent · Question.*Fixture question/);
    assert.equal(app.root.querySelector("b"), undefined);
    assert.equal(app.root.querySelector("input"), undefined);
    assert.equal(app.root.querySelector("textarea"), undefined);
    assert.equal(app.button("Reply"), undefined);
    assert.deepEqual(app.calls("larva_subagent_send"), []);

    if (kind === "spawn") {
      app.fire(1000);
      await app.reply(app.lastCall(panelTool), snapshot([run({ interactions: paused.interactions, pending_input: null })]));
      assert.doesNotMatch(app.text, /Awaiting input|Pending input|Use the/);
      assert.match(app.text, /Working.*Previous directive/);
    }
    app.click("Cancel");
    assert.deepEqual(app.lastCall(cancelTool).params?.arguments, {
      task_ids: [id], reason: "Cancelled from Larva Subagents", expected_run_epochs: [{ task_id: id, run_epoch: "old" }],
    });
    app.teardown();
  }
});

test("send notifications cannot bind a widget to a run or issue app tool calls", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  app.input({ task_id: id, message: "Continue" });
  app.result(snapshot([run()]).structuredContent); // Even a status-shaped result cannot bind send arguments.
  assert.match(app.text, /Waiting for this tool call/);
  assert.equal(app.button("Cancel"), undefined);
  assert.equal(app.sent.some(request => request.method === "tools/call"), false);
  app.teardown();
});

test("a resumed spawn card ignores a hidden reply and expires rather than following a new epoch", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  accept(app);
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { run_epochs: [{ task_id: id, run_epoch: "old" }] });
  await app.reply(app.lastCall(panelTool), snapshot([run({ phase: "stall_suspected" })]));
  assert.match(app.text, /Stall suspected/);
  app.fire(1000);
  const retired = app.lastCall(panelTool);
  const beforeHide = app.text;
  app.visibility("hidden");
  assert.equal(app.timerCount, 0);
  await app.reply(retired, snapshot([run({ status: "success", phase: "success", output_state: "inline", result_text: "late output" })]));
  assert.equal(app.text, beforeHide);
  app.visibility("visible");
  assert.equal(app.button("Cancel")?.disabled, true);
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { run_epochs: [{ task_id: id, run_epoch: "old" }] });
  await app.reply(app.lastCall(panelTool), snapshot([run({ run_epoch: "new", persona_id: "new persona" })], {
    terminal_outputs: { [id]: run({ run_epoch: "new", status: "success", output_state: "inline", result_text: "new output" }) },
  }));
  assert.ok(app.text.includes("Run snapshot expired (inspect recorded transcript)"));
  assert.ok(app.text.includes(id));
  assert.doesNotMatch(app.text, /new persona|new output|late output|Stall suspected/);
  assert.equal(app.button("Cancel"), undefined);
  assert.deepEqual(app.calls(cancelTool), []);
});

test("wait cards pin every initiating pair and recover retained terminal output on reopen", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  app.input({ task_ids: [id, second], return_when: "any" });
  const done = run({ status: "success", phase: "success", output_state: "pending" });
  const terminalOutput = { task_id: id, run_epoch: "old", status: "success", output_state: "inline", result_text: "original output" };
  app.result({ ready: false, timed_out: true, runs: [done, run({ task_id: second, run_epoch: "second", persona_id: "tester" })],
    terminal_outputs: { [id]: terminalOutput } });
  const pins = { run_epochs: [{ task_id: id, run_epoch: "old" }, { task_id: second, run_epoch: "second" }] };
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, pins);
  app.visibility("hidden");
  app.visibility("visible");
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, pins);
  await app.reply(app.lastCall(panelTool), snapshot([run({ run_epoch: "new", persona_id: "new persona" }), { ...done, cleanup_unconfirmed: true }]));
  app.click("Details");
  assert.match(app.text, /original output/);
  assert.doesNotMatch(app.text, /new persona/);
  assert.ok(app.button("Retry cleanup"));
  app.fire(1000);
  await app.reply(app.lastCall(panelTool), snapshot([done]));
  assert.equal(app.button("Retry cleanup"), undefined);
  assert.match(app.text, /original output/);
  assert.equal(app.timerCount, 0, "terminal output does not keep polling after cleanup settles");
  app.click("b.jsonl · second · Snapshot expired");
  assert.match(app.text, /Run snapshot expired/);
  app.visibility("hidden");
  app.visibility("visible");
  await app.reply(app.lastCall(panelTool), snapshot([run({ run_epoch: "new" })]));
  app.click("reviewer · a.jsonl · old · Completed");
  assert.match(app.text, /original output/);
});

test("a terminal spawn failure with a receipt stays attached to its own epoch", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  app.input({ task: "Review", persona_id: "reviewer" });
  app.result({ task_id: id, run_epoch: "old", status: "failed", output_state: "inline", result_text: "Partial result",
    error: { code: "LARVA_CHILD_PROTOCOL_FAILED", message: "Child stopped" } }, true);
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { run_epochs: [{ task_id: id, run_epoch: "old" }] });
  await app.reply(app.lastCall(panelTool), snapshot([]));
  app.click("Details");
  assert.match(app.text, /Failed.*Child stopped.*Partial result/);
  assert.equal(app.button("Cancel"), undefined);
});

test("status cards follow the exact requested task, including a newer epoch and disk fallback", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  app.result({ runs: [run({ task_id: second, persona_id: "unrelated" }), run()], startup_failures: [] });
  assert.equal(app.calls(panelTool).length, 0); // Result before input must not widen the query.
  app.input({ task_id: id });
  assert.deepEqual(app.lastCall(statusTool).params?.arguments, { task_id: id });
  await app.reply(app.lastCall(statusTool), snapshot([run({ run_epoch: "new", persona_id: "new persona" })]));
  assert.match(app.text, /new persona/);
  assert.doesNotMatch(app.text, /unrelated/);
  app.click("Cancel");
  assert.deepEqual(app.lastCall(cancelTool).params?.arguments, {
    task_ids: [id], reason: "Cancelled from Larva Subagents", expected_run_epochs: [{ task_id: id, run_epoch: "new" }],
  });
  await app.reply(app.lastCall(cancelTool), { structuredContent: { results: [{ task_id: id, outcome: "already_terminal" }] } });
  await app.reply(app.lastCall(statusTool), snapshot([], { disk_sessions: [
    { task_id: id, cwd: "/recorded", cwd_exists: false, lock_state: "unreconciled" },
    { task_id: second, cwd: "/unrelated", cwd_exists: true, lock_state: "unlocked" },
  ] }));
  assert.match(app.text, /Recorded session.*\/recorded.*Busy.*Missing workspace/);
  assert.doesNotMatch(app.text, /unrelated/);
  assert.equal(app.button("Cancel"), undefined);
});

test("a rejected exact handle stays scoped to its error instead of following a canonical row", async () => {
  const alias = "/example/sessions/contained-link.jsonl";
  const error = { code: "LARVA_SESSION_INVALID", message: "Invalid Pi session header or transcript path." };
  const widget = mount(renderCodexWidgetHtml());
  await widget.init(["inline", "fullscreen"]);
  widget.input({ task_id: alias });
  widget.result({ error }, true);
  assert.match(widget.text, /Invalid Pi session header or transcript path/);
  assert.deepEqual(widget.calls(panelTool), []);
  assert.equal(widget.button("Cancel"), undefined);

  const panel = mount(renderCodexPanelHtml());
  await panel.init(["fullscreen"]);
  await panel.replySnapshot(snapshot([run()]));
  panel.input({ task_id: alias });
  assert.deepEqual(panel.lastCall(panelTool).params?.arguments, { task_id: alias });
  await panel.reply(panel.lastCall(panelTool), { isError: true, structuredContent: { error } });
  assert.match(panel.text, /Invalid Pi session header or transcript path/);
  assert.doesNotMatch(panel.text, /reviewer/);
  assert.equal(panel.button("Cancel"), undefined);
  panel.teardown();
  widget.teardown();
});

test("a scoped status card keeps its requested scope and limit when reopened", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  const query = { scope: "disk", limit: 3 };
  app.input(query);
  app.result({ runs: [], startup_failures: [], disk_sessions: [] });
  assert.deepEqual(app.lastCall(statusTool).params?.arguments, query);
  app.visibility("hidden");
  app.visibility("visible");
  assert.deepEqual(app.lastCall(statusTool).params?.arguments, query);
  await app.reply(app.lastCall(statusTool), snapshot([], {
    disk_sessions: [{ task_id: id, cwd: "/repo", cwd_exists: true, lock_state: "unlocked" }],
  }));
  assert.match(app.text, /Recorded session.*\/repo/);
  assert.equal(app.button("Cancel"), undefined);
  app.click("Fullscreen");
  const display = app.sent.find(message => message.method === "ui/request-display-mode")!;
  await app.reply(display, { mode: "fullscreen" });
  assert.equal(app.mode, "fullscreen");
  assert.ok(app.calls(statusTool).length >= 3);
  assert.ok(app.calls(statusTool).every(call => JSON.stringify(call.params?.arguments) === JSON.stringify(query)));
  assert.deepEqual(app.calls(panelTool), []);
  app.teardown();

  const recent = mount(renderCodexWidgetHtml());
  await recent.init(["inline", "fullscreen"]);
  recent.notify("ui/notifications/host-context-changed", { displayMode: "fullscreen" });
  recent.input({ scope: "recent", limit: 2 });
  recent.result(snapshot([run()]).structuredContent);
  assert.deepEqual(recent.lastCall(statusTool).params?.arguments, { scope: "recent", limit: 2 });
  assert.deepEqual(recent.calls(panelTool), [], "fullscreen status must not merge the active fleet");
  recent.teardown();
});

test("standalone workbench switches scopes, shows disk metadata and does not cancel non-local sessions", async () => {
  const app = mount(renderCodexPanelHtml());
  await app.init(["fullscreen"]);
  assert.equal(app.mode, "fullscreen");
  assert.equal(app.button("Inline"), undefined);
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { scope: "recent" });
  await app.replySnapshot(snapshot([run({ phase: "stall_suspected" })]));
  assert.match(app.text, /Stall suspected/);
  app.click("Active · 1");
  const previousScope = app.lastCall(panelTool);
  assert.deepEqual(previousScope.params?.arguments, { scope: "active" });
  app.click("Disk");
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { scope: "disk" });
  await app.reply(previousScope, snapshot([run({ persona_id: "old scope response" })]));
  const disk = [
    { task_id: id, cwd: "/missing", cwd_exists: false, lock_state: "active_external" },
    { task_id: second, cwd: "/busy", cwd_exists: true, lock_state: "unreconciled" },
  ];
  await app.reply(app.lastCall(panelTool), snapshot([], { disk_sessions: disk, next_cursor: "older-page" }));
  assert.match(app.text, /\/missing · Busy · Missing workspace/);
  assert.match(app.text, /\/busy · Busy/);
  assert.doesNotMatch(app.text, /old scope response|Stall suspected/);
  assert.equal(app.button("Cancel"), undefined);
  app.click(`${second} · /busy · Busy`);
  assert.equal(app.button("Cancel"), undefined);
  assert.equal(app.root.querySelector("article").textContent.includes("Missing workspace"), false);
  app.click("Older sessions");
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { scope: "disk", cursor: "older-page" });
  await app.reply(app.lastCall(panelTool), snapshot([], { disk_sessions: [{ ...disk[0], cwd: "/older" }] }));
  assert.match(app.text, /\/older/);
  assert.doesNotMatch(app.text, /\/busy|\/missing/);
  app.click("Newer sessions");
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { scope: "disk" });
});

test("Codex Active count and filtered list include all terminal cleanup tombstones", async t => {
  const home = mkdtempSync(join(tmpdir(), "larva-panel-active-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const active = [run(), ...(["success", "failed", "cancelled"] as const).map(status => run({
    task_id: `/example/sessions/${status}.jsonl`, status, phase: status, cleanup_unconfirmed: true,
  }))];
  const settled = run({ task_id: second, status: "success", phase: "success" });
  const mcp = createMcpTools({
    home,
    captureFleet: () => active.map(({ task_id, run_epoch }) => ({ task_id, run_epoch })),
    status: async ({ scope }: SubagentStatusToolInput) => ({
      runs: scope === "active" ? active : [...active, settled], startup_failures: [],
    }),
  } as unknown as SubagentSupervisor, new PersonaStore(home), 8 * 1024 * 1024);
  const app = mount(renderCodexPanelHtml());
  t.after(() => app.teardown());
  await app.init(["fullscreen"]);
  const reply = async (scope: string) => {
    const request = app.lastCall(panelTool);
    assert.deepEqual(request.params?.arguments, { scope });
    await app.reply(request, await mcp.call(panelTool, request.params?.arguments));
  };
  const cards = () => app.root.querySelectorAll("button").filter(node => node.attributes.has("aria-label"));
  await reply("recent");
  assert.equal(cards().length, 5);
  assert.ok(app.button("Done · 1"));
  app.click("Active · 4");
  await reply("active");
  assert.equal(app.button("Active · 4")?.attributes.get("aria-pressed"), "true");
  assert.equal(app.button("Done · 0")?.textContent, "Done · 0");
  assert.deepEqual(cards().map(node => node.dataset.focusKey), active.map(({ task_id, run_epoch }) => JSON.stringify([task_id, run_epoch])));
});

test("fullscreen renders one merged reply and preserves DOM, selection, and focus during polling", async () => {
  const app = mount(renderCodexPanelHtml());
  await app.init(["fullscreen"], false);
  assert.match(app.text, /Waiting for panel input/);
  assert.equal(app.calls(panelTool).length, 0);
  app.input({});
  const completed = Array.from({ length: 25 }, (_, index) => run({ task_id: `/example/sessions/done-${index}.jsonl`,
    status: "success", phase: "success", output_state: "inline", result_text: "done" }));
  const live = run({ task_preview: "Original preview", tool_call_count: 42 });
  const otherLive = Array.from({ length: 25 }, (_, index) => run({ task_id: `/example/sessions/live-${index}.jsonl` }));
  const merged = snapshot([live, ...otherLive, ...completed]);
  await app.replySnapshot(merged);
  assert.equal(app.calls(panelTool).length, 1);
  assert.match(app.text, /Active · 26.*reviewer · a\.jsonl · old · Working.*live-24.*Done.*done-24/);
  assert.match(app.text, /5s elapsed.*42 tool calls/);
  app.tick();
  assert.match(app.text, /6s elapsed/);
  app.click("Task & Session");
  assert.equal(app.button("Result")?.attributes.get("aria-pressed"), "false");
  assert.equal(app.root.querySelectorAll("h3").some(node => node.textContent === "Result"), false);
  const focused = app.button("Task & Session")!;
  focused.focus();
  app.fire(1000);
  const before = app.calls(panelTool).length;
  app.click("Refresh");
  assert.equal(app.calls(panelTool).length, before);
  await app.replySnapshot(structuredClone(merged));
  assert.equal(app.button("Task & Session"), focused, "unchanged replies must not replace DOM nodes");
  assert.equal(app.focus, focused);

  app.select(app.root.querySelector("pre"));
  app.fire(1000);
  const updated = snapshot([{ ...live, task_preview: "Updated preview" }, ...otherLive, ...completed]);
  await app.replySnapshot(updated);
  assert.match(app.text, /Original preview/);
  app.select();
  assert.match(app.text, /Updated preview/);
  assert.equal(app.focus, app.button("Task & Session"));

  const unavailable = { isError: true, structuredContent: { error: { message: "Catalog unavailable" } } };
  app.fire(1000);
  await app.replySnapshot(unavailable);
  assert.match(app.text, /Catalog unavailable/);
  assert.match(app.text, /Updated preview/);
  const refresh = app.button("Refresh");
  app.fire(1000);
  await app.replySnapshot(structuredClone(unavailable));
  assert.equal(app.button("Refresh"), refresh, "an unchanged error must not replace DOM nodes");
  app.fire(1000);
  await app.replySnapshot(updated);
  assert.doesNotMatch(app.text, /Catalog unavailable/);
  assert.equal(app.button("Cancel")?.disabled, false);
  app.teardown();
});

test("widget uses host modes and reports shrinking intrinsic height with collapsed wait telemetry", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  app.notify("ui/notifications/host-context-changed", { displayMode: "fullscreen", availableDisplayModes: ["inline", "pip"] });
  assert.equal(app.mode, "inline");
  assert.equal(app.button("Fullscreen"), undefined);
  app.result({ ready: true, timed_out: false, runs: [run()] });
  assert.equal(app.calls(panelTool).length, 0);
  app.input({ task_ids: [id] });
  const done = run({ status: "success", phase: "success", output_state: "delivery_failed", tool_call_count: 30,
    output_diagnostic: { code: "LARVA_STORE_WRITE_FAILED", message: "Disk quota exceeded" } });
  await app.reply(app.lastCall(panelTool), snapshot([done]));
  assert.match(app.text, /Wait ready.*30 tool calls.*Delivery failed.*Disk quota exceeded/);
  app.click("Details");
  app.resize(504.1);
  app.click("Hide details");
  app.resize(120);
  const heights = app.sent.filter(item => item.method === "ui/notifications/size-changed").map(item => item.params?.height);
  assert.deepEqual(heights, [300, 505, 120]);
});

test("fullscreen inspector pages epoch-bound text and disambiguates recorded segments", async () => {
  const app = mount(renderCodexPanelHtml(), "legacy");
  await app.init(["fullscreen"]);
  const finished = { ...telemetry, status: "success", phase: "success", output_state: "artifactized", cleanup_unconfirmed: true,
    result_preview: "Bounded output" } satisfies RunSnapshot;
  await app.replySnapshot(snapshot([finished]));
  app.click("Task & Session");
  app.click("Load full prompt");
  const query = { task_id: id, run_epoch: "old", source: "prompt" };
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { slice: { ...query, offset: 0 } });
  const page = (text: string, offset: number, continuation_offset?: number, source_version = "prompt-version") =>
    ({ structuredContent: { slice: { state: "ok", text, offset, length: Array.from(text).length, continuation_offset, source_version } } });
  await app.reply(app.lastCall(panelTool), page("原\n\n", 0, 3));
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { slice: { ...query, offset: 3, source_version: "prompt-version" } });
  await app.reply(app.lastCall(panelTool), page("文", 3));
  app.click("Copy full prompt");
  assert.deepEqual(app.copied, ["原\n\n文"]);
  app.click("Result");
  assert.match(app.text, /Bounded output/);
  app.click("Read full output");
  await app.reply(app.lastCall(panelTool), page("page one", 0, 8, "output-version"));
  app.click("Next output page");
  assert.deepEqual(app.lastCall(panelTool).params?.arguments, { slice: { ...query, source: "output", offset: 8, source_version: "output-version" } });
  await app.reply(app.lastCall(panelTool), page("stale output", 8, undefined, "wrong-version"));
  assert.match(app.text, /unbound text page/);
  assert.doesNotMatch(app.text, /stale output/);
  app.click("Read full output");
  await app.reply(app.lastCall(panelTool), page("page one", 0, 8, "output-version"));
  app.click("Next output page");
  await app.reply(app.lastCall(panelTool), page("page two", 8, undefined, "output-version"));
  assert.match(app.text, /page two/);
  assert.doesNotMatch(app.text, /page one/);
  app.click("Task & Session");
  assert.match(app.text, /原\n\n文/);
  app.click("Result");
  assert.match(app.text, /page two/);

  app.click("Timeline");
  app.click("Recorded args");
  await app.reply(app.lastCall(activityTool), { structuredContent: { status: "ambiguous", candidates: [{ index: 1, line_number: 12 }] } });
  app.click("Recording 2 · line 12");
  const exact = { task_id: id, tool_call_id: "read-42", segment_part: "args", disambiguation_index: 1 };
  assert.deepEqual(app.lastCall(activityTool).params?.arguments, exact);
  const segment = (text: string, offset: number, continuation_offset?: number) => ({ structuredContent: { status: "success",
    call: { call_id: "read-42", segment: { part: "args", text, source_version: "fixed", offset, continuation_offset } } } });
  await app.reply(app.lastCall(activityTool), segment("first", 0, 5));
  app.click("Next recorded page");
  assert.deepEqual(app.lastCall(activityTool).params?.arguments, { ...exact, source_version: "fixed", offset: 5 });
  await app.reply(app.lastCall(activityTool), segment("second", 5));
  assert.match(app.text, /Recorded args.*second/);
  app.click("Retry cleanup");
  assert.deepEqual((app.lastCall(cancelTool).params?.arguments as { expected_run_epochs?: unknown }).expected_run_epochs,
    [{ task_id: id, run_epoch: "old" }]);
  app.teardown();
});

test("all output states are distinct and progress clears a visible stall", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  accept(app);
  await app.reply(app.lastCall(panelTool), snapshot([run({ phase: "stall_suspected" })]));
  assert.match(app.text, /Stall suspected/);
  app.click("Details");
  assert.match(app.text, /Output pending/);
  app.fire(1000);
  await app.reply(app.lastCall(panelTool), snapshot([run()]));
  assert.doesNotMatch(app.text, /Stall suspected/);
  const path = "/example/artifacts/full.txt";
  const artifact = { path, bytes: 4000 };
  const cases: [Partial<RunSnapshot>, string[]][] = [
    [{ output_state: "inline", result_text: "<img src=x>\ninline output" }, ["<img src=x>\ninline output"]],
    [{ output_state: "artifactized", result_preview: "Bounded preview", full_output_artifact: artifact }, ["Bounded preview", path]],
    [{ output_state: "delivery_failed", output_diagnostic: { code: "LARVA_STORE_WRITE_FAILED", message: "Artifact quota exceeded" } },
      ["Execution succeeded, but output delivery failed.", "Artifact quota exceeded", id]],
    [{ output_state: "evicted", full_output_artifact: artifact }, ["Output evicted", path]],
    [{ output_state: "evicted" }, ["Output evicted", "Recorded transcript", id]],
  ];
  for (const [properties, expected] of cases) {
    app.click("Refresh");
    await app.reply(app.lastCall(panelTool), snapshot([run({ status: "success", phase: "success", ...properties })]));
    for (const text of expected) assert.ok(app.text.includes(text), text);
    assert.doesNotMatch(app.text, /No terminal output yet|Output pending/);
    assert.equal(app.button("Cancel"), undefined);
  }
  assert.equal(app.root.querySelectorAll("img").length, 0);
});

const activityTool = "larva_subagent_activity";
const telemetry = run({ model: "fixture/model", thinking: "high", task_preview: "Widget task preview", live_thinking: true,
  active_tool: { tool_call_id: "read-42", name: "read", status: "running" }, live_assistant_preview: "Working <em>safely</em>",
  tool_snapshots: [{ tool_call_id: "read-42", name: "read", status: "running", args_preview: '{"path":"example.ts"}' }],
});
function recording(part: "args" | "result", text: string) {
  return { structuredContent: { status: "success", call: { call_id: "read-42", segment: { part, text } } } };
}

test("widget keeps only compact telemetry visible until Details is opened, per run epoch", async () => {
  const app = mount(renderCodexWidgetHtml(), "legacy");
  await app.init(["inline", "fullscreen"]);
  app.input({ task_id: id });
  app.result(snapshot([telemetry]).structuredContent);
  await app.reply(app.lastCall(statusTool), snapshot([telemetry]));
  assert.match(app.text, /reviewer.*Working.*fixture\/model · thinking: high.*read \(running\).*Thinking…/);
  assert.ok(app.button("Cancel"));
  assert.equal(app.button("Details")?.attributes.get("aria-expanded"), "false");
  assert.doesNotMatch(app.text, /Widget task preview|example\.ts|Output pending/);
  assert.equal(app.button("Copy task_id"), undefined);
  app.click("Details");
  assert.equal(app.button("Hide details")?.attributes.get("aria-expanded"), "true");
  assert.match(app.text, /Widget task preview.*Working <em>safely<\/em>.*example\.ts.*Output pending/);
  assert.equal(app.root.querySelectorAll("em").length, 0);
  app.click("Copy task_id");
  app.click("Copy prompt preview");
  assert.deepEqual(app.copied, [id, telemetry.task_preview]);
  assert.equal(app.root.querySelectorAll("textarea").length, 0);
  const recordedArgs = app.button("Recorded args")!;
  recordedArgs.focus();
  const argsPreview = () => app.root.querySelectorAll("pre").find(node => node.textContent.includes("example.ts"))!;
  argsPreview().scrollTop = 19;
  argsPreview().scrollLeft = 37;

  const replaced = recordedArgs;
  app.fire(1000);
  const done = run({ ...telemetry, status: "success", phase: "success", active_tool: null, live_thinking: false,
    tool_snapshots: [{ ...telemetry.tool_snapshots![0], status: "done" }], output_state: "inline", result_text: "Completed output" });
  await app.reply(app.lastCall(statusTool), snapshot([done]));
  assert.equal(app.focus, app.button("Recorded args"));
  assert.deepEqual([argsPreview().scrollTop, argsPreview().scrollLeft], [19, 37]);
  assert.match(app.text, /Copied\./);
  assert.ok(app.button("Hide details"));
  assert.ok(app.button("read (done)"));
  assert.match(app.text, /Completed output/);
  assert.doesNotMatch(app.text, /Thinking…/);
  replaced?.onclick?.();
  assert.deepEqual(app.calls(activityTool), []);
  app.click("Copy output");
  assert.deepEqual(app.copied, [id, telemetry.task_preview, done.result_text]);
  app.click("Hide details");
  assert.match(app.text, /Completed output/);
  assert.equal(app.root.querySelector("pre"), undefined);
  app.click("Details");
  app.click("Recorded args");
  assert.deepEqual(app.lastCall(activityTool).params?.arguments, { task_id: id, tool_call_id: "read-42", segment_part: "args" });
  await app.reply(app.lastCall(activityTool), recording("args", "Exact recorded args"));
  assert.match(app.text, /Exact recorded args/);
  app.click("Recorded result");
  const late = app.lastCall(activityTool);
  assert.deepEqual(late.params?.arguments, { task_id: id, tool_call_id: "read-42", segment_part: "result" });
  app.fire(1000);
  await app.reply(app.lastCall(statusTool), snapshot([{ ...telemetry, run_epoch: "new" }]));
  assert.equal(app.button("Hide details"), undefined);
  app.click("Details");
  await app.reply(late, recording("result", "Result from superseded epoch"));
  assert.doesNotMatch(app.text, /superseded epoch|Loading recorded|Exact recorded args/);
  app.teardown();
});

test("open recording survives live preview eviction and offers the bounded candidate list", async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "larva-ui-activity-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, "state", "sessions"), task_id = join(folder, "child.jsonl");
  mkdirSync(folder, { recursive: true });
  const rows = [{ type: "session", id: "child", version: 3, cwd: home }, ...Array.from({ length: 6 }, (_, index) => ({
    type: "message", id: `call-${index}`, parentId: null, timestamp: telemetry.updated_at,
    message: { role: "assistant", content: [{ type: "toolCall", id: "read-42", name: "read", arguments: { index } }] },
  }))];
  writeFileSync(task_id, rows.map(row => JSON.stringify(row)).join("\n") + "\n{invalid\n");
  const app = mount(renderCodexPanelHtml());
  await app.init(["fullscreen"]);
  const selected = run({ ...telemetry, task_id });
  await app.replySnapshot(snapshot([selected]));
  const replyActivity = async () => {
    const request = app.lastCall(activityTool);
    await app.reply(request, mcpActivityResult(await inspectSubagentActivity(home, request.params?.arguments as ActivityQuery)));
  };
  app.click("Recorded args");
  await replyActivity();
  app.fire(1000);
  await app.replySnapshot(snapshot([{ ...selected, tool_snapshots: Array.from({ length: 25 }, (_, index) => ({
    tool_call_id: `other-${index}`, name: "new tool", status: "done",
  })) }]));
  assert.match(app.text, /Additional candidates are available in the transcript/);
  assert.equal(app.button("Next candidate"), undefined);
  app.click("Recording 5 · line 6");
  assert.equal((app.lastCall(activityTool).params?.arguments as ActivityQuery).disambiguation_index, 4);
  await replyActivity();
  assert.match(app.text, /Recorded args[\s\S]*"index":\s*4[\s\S]*Partial recording/);
  app.click("Close recording");
  assert.doesNotMatch(app.text, /Partial recording/);
  app.teardown();
});

test("panel shows recorded tool results on demand and retires inspection on teardown or disconnect", async () => {
  for (const close of ["teardown", "disconnect"] as const) {
    const app = mount(renderCodexPanelHtml(), close === "teardown" ? "native" : "unavailable");
    await app.init(["fullscreen"]);
    await app.replySnapshot(snapshot([telemetry]));
    app.click("Copy prompt preview");
    await turn();
    if (close === "teardown") assert.deepEqual(app.copied, [telemetry.task_preview]);
    else assert.match(app.text, /Copy unavailable/);
    app.click("Recorded result");
    const result = app.lastCall(activityTool);
    app.fire(1000);
    await app.reply(app.lastCall(panelTool), snapshot([telemetry]));
    assert.equal(app.calls(activityTool).length, 1, "polling must not request activity");
    assert.equal(app.button("Recorded result")?.disabled, true);
    await app.reply(result, recording("result", "Exact recorded result"));
    assert.match(app.text, /Exact recorded result/);
    app.click("Recorded args");
    const pending = app.lastCall(activityTool);
    app[close]();
    assert.equal(app.timerCount, 0);
    assert.equal(app.resizeDisconnected, true);
    await app.reply(pending, recording("args", "Late recorded args"));
    assert.doesNotMatch(app.text, /Late recorded args/);
    if (close === "disconnect") assert.equal(app.button("Recorded result")?.disabled, true);
  }
});

test("cancel sends an epoch guard and remains disabled across polling and display modes", async () => {
  const app = mount(renderCodexWidgetHtml());
  await app.init(["inline", "fullscreen"]);
  accept(app);
  await app.reply(app.lastCall(panelTool), snapshot([run()]));
  const oldButton = app.button("Cancel");
  app.click("Cancel");
  const cancel = app.lastCall(cancelTool);
  assert.deepEqual(cancel.params?.arguments, { task_ids: [id], reason: "Cancelled from Larva Subagents", expected_run_epochs: [{ task_id: id, run_epoch: "old" }] });
  assert.equal(app.button("Cancel")?.disabled, true);
  app.fire(1000);
  await app.reply(app.lastCall(panelTool), snapshot([run()]));
  app.click("Fullscreen");
  const display = app.sent.find(message => message.method === "ui/request-display-mode");
  assert.ok(display);
  await app.reply(display, { mode: "fullscreen" });
  assert.equal(app.mode, "fullscreen");
  assert.equal(app.button("Cancel")?.disabled, true);
  oldButton?.onclick?.(); // A queued callback from a replaced DOM control must be harmless.
  assert.equal(app.calls(cancelTool).length, 1);
  await app.reply(cancel, { isError: true, structuredContent: { results: [{ task_id: id, outcome: "cleanup_unconfirmed" }] } });
  assert.match(app.text, /Cancellation cleanup could not be confirmed/);
  await app.reply(app.lastCall(panelTool), snapshot([run()]));
  app.click("Cancel");
  await app.reply(app.lastCall(cancelTool), { isError: true, structuredContent: { results: [{ task_id: id, outcome: "not_found" }] } });
  assert.match(app.text, /Run not found for cancellation/);
  await app.reply(app.lastCall(panelTool), snapshot([]));
  assert.match(app.text, /Run not found for cancellation/);
  assert.equal(app.button("Cancel"), undefined);
});

test("teardown silences all polling and a disconnected bridge leaves the view read-only", async () => {
  const app = mount(renderCodexPanelHtml());
  await app.init(["fullscreen"]);
  await app.replySnapshot(snapshot([run()]));
  app.fire(1000);
  const pending = app.lastCall(panelTool), shown = app.text;
  app.teardown();
  assert.equal(app.resizeDisconnected, true);
  assert.equal(app.timerCount, 0);
  assert.deepEqual(app.sent.at(-1), { jsonrpc: "2.0", id: 600, result: {} });
  await app.reply(pending, snapshot([run({ persona_id: "late reply" })]));
  app.visibility("hidden");
  app.visibility("visible");
  assert.equal(app.text, shown);
  assert.equal(app.lastCall(panelTool), pending);
  assert.equal(app.calls(cancelTool).length, 0);

  const lost = mount(renderCodexWidgetHtml());
  await lost.init(["inline", "fullscreen"]);
  accept(lost);
  await lost.reply(lost.lastCall(panelTool), snapshot([run()]));
  lost.fire(1000);
  const unanswered = lost.lastCall(panelTool);
  lost.disconnect();
  await lost.reply(unanswered, snapshot([run({ persona_id: "late after connection loss" })]));
  assert.match(lost.text, /Connection lost. This view is read-only/);
  assert.match(lost.text, /reviewer/);
  assert.doesNotMatch(lost.text, /late after connection loss/);
  assert.equal(lost.button("Cancel"), undefined);
  assert.equal(lost.button("Refresh")?.disabled, true);
  assert.equal(lost.timerCount, 0);
  assert.equal(lost.calls(cancelTool).length, 0);
});

test("Chrome renders the ported workbench and measures widget growth and shrinkage", {
  skip: !process.env.LARVA_TEST_CHROME && "Set LARVA_TEST_CHROME to a Chromium executable.", timeout: 30_000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), "larva-codex-ui-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "browser.html");
  const literal = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
  const running = { ...telemetry, task_preview: "Preview\n".repeat(30), tool_call_count: 1, interactions: [notice] };
  const completed = (["success", "failed", "cancelled"] as const).map(status => run({
    task_id: `/example/${status}.jsonl`, persona_id: status, status, phase: status,
    output_state: status === "success" ? "artifactized" : "inline",
    result_preview: "Output\n".repeat(30), cleanup_unconfirmed: status === "success",
  }));
  const stalled = { ...running, task_id: second, persona_id: "stalled", phase: "stall_suspected" };
  const paused = run({ task_id: "/example/paused.jsonl", persona_id: "paused", status: "awaiting_input", phase: "awaiting_input",
    pending_input: { uplink_id: "question", message: "Which fixture?", created_at: "2026-01-01T00:00:02Z" } });
  const recent = [
    run({ task_preview: "Quiet run task preview", live_assistant_preview: "", active_tool: null, live_thinking: false }),
    run({ task_id: "/example/sessions/2026-11-27T14-32-18-123Z_7c7f13dd-f466-4322-9f19-afcc1c0ae196.jsonl",
      run_epoch: "completed-epoch", persona_id: "reviewer", status: "success", phase: "success", output_state: "inline",
      model: "openai-codex/gpt-5.4-mini", result_preview: "Actual completed output" }),
  ];
  writeFileSync(file, String.raw`<!doctype html><meta charset="utf-8"><div id="report">waiting</div><script>
const report = document.querySelector('#report');
const assert = (value, label) => { if (!value) throw Error(label); };
const until = async (predicate, label) => {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('Timed out: ' + label);
};
const running = ${literal(running)}, stalled = ${literal(stalled)}, paused = ${literal(paused)}, done = ${literal(completed)};
const snapshot = runs => ({ structuredContent: { runs, startup_failures: [] } });
function mount(html, displayMode, width, recent = [running, stalled, paused, ...done]) {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'height:600px;width:' + width + 'px';
  const state = { frame, ready: false, heights: [], calls: [], expire: false };
  const send = data => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...data }, '*');
  state.notify = (method, params) => send({ method, params });
  window.addEventListener('message', ({ source, data }) => {
    if (source !== frame.contentWindow) return;
    const reply = result => send({ id: data.id, result });
    if (data.method === 'ui/initialize') {
      reply({ hostContext: { displayMode, theme: 'light', availableDisplayModes: [displayMode, 'pip'] } });
    } else if (data.method === 'ui/notifications/initialized') {
      state.ready = true;
    } else if (data.method === 'ui/notifications/size-changed') {
      state.heights.push(data.params.height);
      frame.style.height = data.params.height + 'px';
    } else if (data.method === 'tools/call') {
      const { name, arguments: args } = data.params;
      state.calls.push({ name, args });
      if (name === 'larva_subagent_status') reply(snapshot(recent));
      else if (name === 'larva_subagent_panel') {
        if (args.slice) {
          const { source, offset } = args.slice;
          reply({ structuredContent: { slice: { state: 'ok', offset, source_version: source + '-version', text: source + '-' + offset, ...(offset === 0 && { continuation_offset: 8 }) } } });
        } else if (args.scope === 'disk') reply({ structuredContent: { runs: [], startup_failures: [], disk_sessions: [
          { task_id: '/example/recorded.jsonl', cwd: '/example', cwd_exists: true, lock_state: 'unlocked' },
        ] } });
        else if (args.run_epochs) reply(snapshot(state.expire ? [{ ...running, run_epoch: 'replacement' }] : [running, stalled]));
        else reply(snapshot(args.scope === 'active' ? [running, stalled, paused, ...done.filter(row => row.cleanup_unconfirmed)] : recent));
      } else if (name === 'larva_subagent_activity') {
        const { tool_call_id, segment_part, disambiguation_index, offset = 0 } = args;
        const data = disambiguation_index === undefined ? { status: 'ambiguous', candidates: [{ index: 1, line_number: 12 }] }
          : { status: 'success', call: { call_id: tool_call_id, segment: { part: segment_part, text: 'Recording page ' + offset,
            offset, source_version: 'fixed', ...(offset === 0 && { continuation_offset: 16 }) } } };
        reply({ structuredContent: data });
      } else if (name === 'larva_subagent_cancel') {
        reply({ structuredContent: { results: [{ task_id: args.task_ids[0], outcome: 'cleanup_unconfirmed' }] } });
      }
    }
  });
  frame.srcdoc = html;
  document.body.append(frame);
  state.find = selector => [...frame.contentDocument.querySelectorAll(selector)];
  state.get = selector => state.find(selector)[0];
  state.button = (text, within = '') => state.find(within ? within + ' button' : 'button').find(b => b.textContent === text);
  state.click = (text, within) => {
    const control = state.button(text, within);
    assert(control && !control.disabled, 'Missing enabled ' + text);
    control.click();
  };
  state.text = () => state.get('#app').textContent;
  return state;
}
(async () => {
  const panel = mount(${literal(renderCodexPanelHtml())}, 'fullscreen', 960);
  const widget = mount(${literal(renderCodexWidgetHtml())}, 'inline', 420);
  await until(() => panel.ready && widget.ready, 'initialization');
  assert(!panel.calls.length && !widget.calls.length, 'Poll before tool input');
  panel.notify('ui/notifications/tool-input', { arguments: {} });
  widget.notify('ui/notifications/tool-result', { structuredContent: { ready: true, timed_out: false, runs: [running, stalled] } });
  await until(() => panel.get('.workbench') && widget.heights.length, 'panel data and widget sizing');
  assert(!widget.calls.length, 'Widget polled before tool input');
  widget.notify('ui/notifications/tool-input', { arguments: { task_ids: [running.task_id, stalled.task_id] } });
  await until(() => widget.get('.compact-list') && widget.calls.length, 'pinned widget data');
  assert(widget.calls[0].args.run_epochs?.every(pair => pair.run_epoch === running.run_epoch) && widget.calls[0].args.run_epochs.length === 2, 'Widget did not poll both pinned epochs');
  assert(!widget.button('Fullscreen'), 'Host mode intersection');

  const css = node => node.ownerDocument.defaultView.getComputedStyle(node);
  const root = panel.get('html');
  const positions = () => [panel.get('.run-list'), panel.get('.inspector')].map(node => node.getBoundingClientRect());
  let [list, inspector] = positions();
  assert(list.right <= inspector.left && inspector.width > 0, 'Wide layout keeps both panes visible');
  panel.frame.style.width = '650px';
  [list, inspector] = positions();
  assert(list.bottom <= inspector.top && inspector.height > 0, 'Narrow layout stacks both panes');
  panel.frame.style.width = '960px';
  panel.get('.run-card:has([data-status=awaiting_input])').click();
  const question = panel.get('.inspector .pending-input pre');
  assert(question?.textContent === 'Which fixture?' && question.clientHeight > 0, 'Visible pending question');
  assert(panel.button('Cancel') && !panel.button('Cancel').disabled, 'Paused run is cancellable');
  assert(!panel.get('.inspector input, .inspector textarea'), 'No reply input');
  panel.get('.run-card:has([data-status=running])').click();
  const reduced = panel.frame.contentWindow.matchMedia('(prefers-reduced-motion: reduce)').matches;
  assert(css(panel.get('.status[data-status=running]')).animationName === (reduced ? 'none' : 'pulse'), 'Running animation');
  assert(css(panel.get('.status[data-status=stall_suspected]')).animationName === 'none', 'Stall should not pulse');
  panel.notify('ui/notifications/host-context-changed', { theme: 'dark' });
  await until(() => css(root).backgroundColor === 'rgb(24, 24, 24)', 'dark palette');
  panel.notify('ui/notifications/host-context-changed', { styles: { variables: { '--color-background-primary': '#233344' } } });
  await until(() => css(root).backgroundColor === 'rgb(35, 51, 68)', 'host theme override');

  const tabs = panel.find('.tabs button');
  assert(tabs.map(b => b.textContent).join('/') === 'All/Timeline/Result/Task & Session' && tabs.every(b => b.offsetWidth > 0), 'Four visible tabs');
  const collapsed = panel.get('.prompt-box').clientHeight;
  panel.click('Expand prompt');
  assert(panel.get('.prompt-box').clientHeight > collapsed, 'Expansion reveals prompt text');
  panel.click('Load full prompt');
  await until(() => panel.button('Copy full prompt'), 'full prompt copy control');
  assert(panel.text().includes('prompt-0prompt-8') && panel.calls.filter(call => call.args.slice?.source === 'prompt')
    .every(call => call.args.slice.run_epoch === running.run_epoch), 'Prompt pages combined for the selected epoch');
  panel.click('Timeline', '.tabs');
  assert(!panel.get('.prompt-box') && panel.button('Recorded args'), 'Isolated Timeline tab');
  const notice = panel.get('.interactions li'), noticeTime = notice.querySelector('time');
  assert(notice.querySelector('strong').textContent === 'Child → Parent · Notice', 'Notice label and direction');
  assert(noticeTime.dateTime === running.interactions[0].created_at && noticeTime.textContent === noticeTime.dateTime, 'Notice timestamp');
  assert(notice.querySelector('pre').textContent === running.interactions[0].message && !notice.querySelector('em'), 'Notice is literal text');
  assert(!panel.get('.inspector .pending-input') && !/needs input|awaiting input/i.test(panel.get('.inspector').textContent), 'Notice does not request a reply');
  panel.get('.tool-row').click();
  assert(panel.get('.tool-row').getAttribute('aria-expanded') === 'false' && !panel.get('.tool-content'), 'Collapsed tool row');
  panel.get('.tool-row').click();
  assert(panel.button('Recorded args') && panel.button('Recorded result'), 'Expanded tool controls');
  for (const part of ['args', 'result']) {
    panel.click('Recorded ' + part);
    await until(() => panel.button('Recording 2 · line 12'), 'duplicate call candidate');
    panel.click('Recording 2 · line 12');
    await until(() => panel.button('Next recorded page'), 'recorded page cursor');
    panel.click('Next recorded page');
    await until(() => panel.text().includes('Recording page 16'), 'recorded page rendered');
    const { args } = panel.calls.filter(call => call.name === 'larva_subagent_activity').at(-1);
    assert(args.segment_part === part && args.disambiguation_index === 1 && args.source_version === 'fixed' && args.offset === 16, 'Recording cursor/identity');
  }
  panel.click('Done · 2', '.toolbar');
  assert(panel.find('.run-card').length === 2 && !panel.get('.run-card .status[data-status=success]'), 'Done excludes unsettled rows');
  panel.click('Active · 4', '.toolbar');
  await until(() => panel.find('.run-card').length === 4 && panel.button('Active · 4', '.toolbar'), 'Active includes cleanup tombstone');
  panel.get('.run-card:has([data-status=success])').click();
  panel.click('Result', '.tabs');
  assert(panel.get('.result').clientHeight > 0 && !panel.button('Copy task_id'), 'Isolated visible Result');
  panel.click('Read full output');
  await until(() => panel.button('Next output page'), 'output page cursor');
  panel.click('Next output page');
  await until(() => panel.text().includes('output-8'), 'second output page rendered');
  assert(!panel.text().includes('output-0'), 'Output pages are displayed separately');
  panel.click('Retry cleanup');
  await until(() => panel.calls.some(call => call.name === 'larva_subagent_cancel'), 'retry cleanup');
  const retry = panel.calls.find(call => call.name === 'larva_subagent_cancel').args;
  assert(retry.expected_run_epochs[0].task_id === done[0].task_id && retry.expected_run_epochs[0].run_epoch === done[0].run_epoch, 'Cleanup epoch guard');
  panel.click('Disk');
  await until(() => panel.text().includes('Recorded session'), 'separate Disk scope');
  assert(panel.find('.run-card').length === 1 && !panel.button('Cancel'), 'Disk rows not merged with live runs');

  await until(() => widget.button('Details') && widget.get('.preview.summary'), 'collapsed widget');
  assert(widget.get('.compact-list .run-card').clientHeight > 0 && widget.get('.toolbar .model'), 'Compact cards and toolbar');
  const before = widget.heights.at(-1);
  widget.click('Details');
  await until(() => widget.heights.at(-1) > before, 'widget growth');
  assert(widget.get('.drawer').clientHeight > 0 && widget.get('.switcher'), 'Visible drawer and switcher');
  widget.click('Hide details');
  await until(() => widget.heights.at(-1) === before, 'widget shrink after host resize');
  widget.expire = true;
  widget.click('Refresh');
  await until(() => widget.text().includes('Run snapshot expired'), 'expired pinned epoch');
  assert(!widget.text().includes('replacement') && !widget.button('Cancel'), 'Expired widget followed replacement');
  for (const app of [panel, widget]) app.notify('ui/resource-teardown', {});

  const recent = ${literal(recent)};
  const status = mount(${literal(renderCodexWidgetHtml())}, 'inline', 420, recent);
  await until(() => status.ready, 'recent status initialization');
  status.notify('ui/notifications/tool-input', { arguments: { scope: 'recent' } });
  status.notify('ui/notifications/tool-result', snapshot(recent));
  await until(() => status.find('.compact-list .run-card').length === 2, 'recent status rows');
  const [quiet, finished] = status.find('.compact-list .run-card');
  const result = finished.querySelector('.preview');
  assert(result?.textContent === recent[1].result_preview && css(result).whiteSpace === 'nowrap' &&
    result.clientWidth >= result.scrollWidth && result.clientWidth > 0,
    'Completed preview must fit on one line: ' + result?.clientWidth + 'px available, ' + result?.scrollWidth + 'px needed');
  assert(quiet.querySelector('.preview')?.textContent === recent[0].task_preview, 'Missing quiet run row preview');
  assert(status.get('.preview.summary')?.textContent === recent[0].task_preview, 'Missing quiet run inspector preview');
  assert(finished.title.includes(recent[1].task_id) && finished.title.includes(recent[1].run_epoch) &&
    finished.getAttribute('aria-label').includes(recent[1].task_id.split('/').pop()), 'Missing compact run identity');
  assert(finished.querySelector('.status[data-status=success] svg path')?.getBoundingClientRect().width > 0, 'Missing compact status icon');
  finished.click();
  assert(status.get('.preview.summary')?.textContent === recent[1].result_preview &&
    status.get('article .model')?.textContent === recent[1].model, 'Missing completed run inspector metadata');
  status.notify('ui/resource-teardown', {});
  report.textContent = 'verified';
})().catch(error => { report.textContent = error.message; });
</script>`);
  const { stdout } = await promisify(execFile)(process.env.LARVA_TEST_CHROME!, ["--headless", "--no-first-run", "--no-default-browser-check",
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--use-mock-keychain", `--user-data-dir=${join(home, "profile")}`,
    "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(file).href], { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 }).catch(error => {
    if (error.code === 2 && error.stdout && error.stderr?.includes("Teardown watchdog expired")) return { stdout: String(error.stdout) };
    throw error;
  });
  assert.equal(/<div id="report">([^<]*)<\/div>/.exec(stdout)?.[1], "verified");
});

test("persona resource links share the store's ranking and do not leak prompts", async t => {
  const home = mkdtempSync(join(tmpdir(), "larva-mentions-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "personas"));
  const persona = (id: string, description = "Component owner", model = "provider/model") =>
    writeFileSync(join(home, "personas", id + ".json"), JSON.stringify({ id, description, model, prompt: "private prompt" }));
  persona("designer", "Review interfaces"); persona("ui-review"); persona("reviewer"); persona("review");
  persona("tester", "Component owner", "provider/review");
  const personas = new PersonaStore(home);
  const { items } = await buildSearchMentionsOutput(personas, { query: " @LaRVa:REVIEW " });
  assert.deepEqual(items.map(item => item.name), ["review", "reviewer", "ui-review", "designer", "tester"]);
  assert.deepEqual(items[0], { type: "resource_link", uri: "larva://personas/review", name: "review", title: "@larva:review",
    searchTerms: ["review", "@larva:review", "Component owner", "provider/model"], mimeType: "text/markdown", description: "Component owner" });
  assert.doesNotMatch(JSON.stringify(items), /prompt/i);
  assert.equal(CODEX_PERSONA_URI_TEMPLATE, "larva://personas/{persona_id}");
  assert.equal(parsePersonaResourceUri(personaResourceUri("editor-2")), "editor-2");
  for (const uri of ["larva://personas", "larva://personas/a?b", "larva://personas/a#b", "larva://personas/%2f", "larva://personas/a\n"]) {
    assert.equal(parsePersonaResourceUri(uri), undefined);
  }
  for (let index = 0; index < 205; index++) persona(`engineer-${index}`);
  assert.equal((await buildSearchMentionsOutput(personas, { query: "@Larva Subagents" })).items.length, 30);
  assert.equal((await buildSearchMentionsOutput(personas, { query: "", preload: true })).items.length, 200);
});

test("the shipped Codex stdio server negotiates only stateful revisions", t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "larva-codex-protocol-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const supported = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
  const revisions = [...supported, "2026-07-28", "2099-01-01", undefined];
  const requests = [...revisions.map((protocolVersion, id) => ({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion } })),
    { jsonrpc: "2.0", id: revisions.length, method: "server/discover" }];
  const server = fileURLToPath(new URL("../../plugins/codex/dist/mcp-server.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [server], { cwd: home, env: { HOME: home, LARVA_HOME: home, PI_CODING_AGENT_DIR: home },
    encoding: "utf8", input: requests.map(request => JSON.stringify(request) + "\n").join(""), timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trimEnd().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  assert.deepEqual(replies.map(r => [r.id, r.result?.protocolVersion ?? r.error?.code]),
    [...revisions.map((_, id) => [id, supported[id] ?? supported[0]]), [revisions.length, -32601]]);
});

test("Codex manifests target the 0.9 bundle, forward approved environments, and ship the canonical skill", () => {
  assert.equal(CODEX_PANEL_URI, "ui://larva-pi-subagent/panel-v4");
  assert.equal(CODEX_WIDGET_URI, "ui://larva-pi-subagent/widget-v4");
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const manifest = JSON.parse(read("plugins/codex/.codex-plugin/plugin.json"));
  assert.equal(manifest.version, JSON.parse(read("package.json")).version);
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.equal(manifest.skills, "./skills/");
  assert.equal(manifest.interface.logo, "./assets/larva.svg");
  assert.equal(manifest.interface.composerIcon, "./assets/larva.svg");
  assert.match(read("plugins/codex/assets/larva.svg"), /^<svg\b[\s\S]*<\/svg>\s*$/);
  const plugin = JSON.parse(read(".agents/plugins/marketplace.json")).plugins.find((item: { name: string }) => item.name === manifest.name);
  assert.deepEqual(plugin?.source, { source: "local", path: "./plugins/codex" });
  const mcp = JSON.parse(read("plugins/codex/.mcp.json")).mcpServers["larva-pi-subagent"];
  assert.equal(mcp.command, "node");
  assert.deepEqual(mcp.args, ["./dist/mcp-server.mjs"]);
  assert.equal(mcp.cwd, ".");
  assert.deepEqual(readdirSync(new URL("../../plugins/codex/dist/", import.meta.url)).sort(), [
    "child-rpc-preload.mjs", "mcp-server.mjs", "package.json", "pi-extension.js",
  ]);
  for (const file of ["child-rpc-preload.mjs", "mcp-server.mjs", "pi-extension.js"]) {
    assert.equal(read(`plugins/codex/dist/${file}`), read(`dist/${file}`), `bundle drift: ${file}`);
  }
  assert.equal(read("plugins/codex/dist/package.json"), '{"type":"module"}\n');
  const env = new Set<string>(mcp.env_vars);
  for (const name of ["LARVA_HOME", "LARVA_PI_CLI_SCRIPT", "LARVA_MCP_PARENT_PERSONA", "PI_CODING_AGENT_DIR", "PATH", "HOME", "USER",
    "LOGNAME", "SHELL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "HTTP_PROXY",
    "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "OPENAI_API_KEY", "OPENAI_BASE_URL",
    "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "CEREBRAS_API_KEY", "XAI_API_KEY",
    "OPENROUTER_API_KEY", "MISTRAL_API_KEY", "AWS_PROFILE", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
    "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "ANTHROPIC_AUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
    "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_BASE_URL", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_VERSION", "AZURE_OPENAI_DEPLOYMENT_NAME", "COPILOT_GITHUB_TOKEN", "DEEPSEEK_API_KEY", "GOOGLE_CLOUD_API_KEY", "HF_TOKEN", "KIMI_API_KEY", "ZAI_API_KEY"]) {
    assert.ok(env.has(name), name);
  }
  assert.equal(env.size, mcp.env_vars.length);
  assert.deepEqual(Array.from(env).filter(name => name.startsWith("LARVA_")).sort(), ["LARVA_HOME", "LARVA_MCP_PARENT_PERSONA", "LARVA_PI_CLI_SCRIPT"]);
  assert.deepEqual(Buffer.from(CODEX_INITIALIZE_INSTRUCTIONS, "utf8"),
    readFileSync(new URL("../../plugins/codex/skills/larva-subagent/SKILL.md", import.meta.url)));

});

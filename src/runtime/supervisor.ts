import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Usage } from "@earendil-works/pi-ai";
import { loadLarvaConfig, resolveWatchdogTimeouts } from "../core/config.ts";
import { isLarvaError, LarvaError, toErrorEnvelope, type LarvaErrorCode } from "../core/errors.ts";
import { resolveModelRoute, isValidProfileName, parseModelMapDoc } from "../core/model-map.ts";
import { getLarvaHomePaths, isLexicallyContained, modelMapProfilePath, resolveBasePiAgentDir, resolveLarvaHome } from "../core/paths.ts";
import { isRecord, isValidPersonaId } from "../core/predicates.ts";
import { redactCredentials } from "../core/redact.ts";
import { assertCanSpawnTarget, evaluateEffectiveCanSpawn } from "../core/spawn-policy.ts";
import type { LarvaConfig, LarvaRuntimeStateV1, RuntimeSubagentSummary, McpSubagentSendToolInput, McpSubagentSendToolOutput, McpSubagentToolOutput,
  SubagentInteraction, SubagentSendReceipt, McpSubagentToolInput, McpSubagentWaitOutput, ModelMapDoc, ParentUplinkMode, PersonaSpec, RunSnapshot, StartupFailureRecord,
  SubagentAcceptedReceipt, SubagentCancelOutput, SubagentCancelToolInput, SubagentStatusOutput, SubagentStatusToolInput,
  SubagentTerminalStatus, SubagentWaitToolInput, PiSubagentWaitOutput, PiWaitAskUnblock, PiWaitObservation, PiSelectedBranch, PiCallbackSettlement,
  OutputSnapshot, RunEpochGuard, RunTextSliceQuery, RunTextSliceResult, ToolSnapshot } from "../core/types.ts";
import { readArtifactSlice, readRunTextSlice, writeOutputSnapshot } from "../store/artifacts.ts";
import * as capsule from "../store/capsule.ts";
import { entryExists, readBoundedRegularText, readTextIfPresent } from "../store/bounded-read.ts";
import { loadDiskModelMap } from "../store/model-map.ts";
import { PersonaStore } from "../store/persona-store.ts";
import { captureProcessIdentity, probeProcessIdentity, type ProcessIdentity } from "../store/process-identity.ts";
import { canonicalPath, readDiskSession, readSessionHeader, resolveCanonicalSessionPath, scanDiskSessions } from "../store/session-index.ts";
import { createSessionLeaseStore } from "../store/session-lease.ts";
import { boundedUsageIdentity, canonicalUsage, fitsPrompt, GRACE_MS, launchChild, previewToolArgs, sanitizeRpcError, sanitizeUsageNote, selectAssistantModel, type ChildRpcClient } from "./child-rpc-client.ts";
import { classifyRun, completionOutput, isTerminal, mcpWaitOutput, RunOutbox, terminalOutput, terminalOutputSettled, waitReady } from "./outbox.ts";
import { discoverPiInstallation } from "./pi-binary.ts";
import { branchCallbackEvidence, childSettlementBarrier, equivalentWaitRow, type CallbackKind, type CallbackProjection, type FrameBridge } from "./settlement-barrier.ts";

type AdmissionContext = { selfTaskId?: string; signal?: AbortSignal } & (
  | { surface: "pi"; cwd: string; activePersona: Pick<PersonaSpec, "can_spawn"> | null; sessionKey: string }
  // Supply the MCP roots/list request only when the client advertised roots support.
  | { surface: "mcp"; listRoots?: () => Promise<{ roots: readonly { uri: string }[] }> }
);
type ParentUsageAttribution = { kind: "subagent"; provider: string; model: string; usage: Usage; note: string };
export type NativeBinding = {
  sessionKey: string;
  appendUsage?(record: ParentUsageAttribution): void;
  /** Root Pi supplies its selected branch and calls settleCallbacks at native boundaries. */
  branch?: PiSelectedBranch;
  projection?: CallbackProjection;
  /** Launched Pi supplies its preload bridge and actual current session/persona. */
  childSession?: { bridge: FrameBridge; branch: PiSelectedBranch; activePersona(): string | null;
    isIdle(): boolean; triggerTurn(): void | Promise<void> };
  /** "deferred" means nothing was queued natively; flushCallbacks may try at the next boundary. */
  steer(message: { customType: CallbackKind; details: Record<string, unknown> }): void | "deferred" | Promise<void | "deferred">;
};
type NativeCallback = Parameters<NativeBinding["steer"]>[0];
export function isActionableUplink(message: NativeCallback): message is {
  customType: "larva-subagent-uplink"; details: NativeCallback["details"] & { mode: "ask" | "notify" };
} {
  return message.customType === "larva-subagent-uplink" && (message.details.mode === "ask" || message.details.mode === "notify");
}

type Scope = { key: string; sessionEpoch: number };
type ScopedAsk = Scope & { request: PiWaitAskUnblock };
type WaitCandidate = PiWaitObservation & { signal?: AbortSignal; branchTip?: string };
type ResultCallback = Scope & {
  kind: "result";
  stage: "reserved" | "ready" | "sending" | "committed" | "redriven" | "substituted";
  snapshot?: RunSnapshot;
  waits?: Map<WaitCandidate, "active" | "returned">;
};
type NoticeCallback = Scope & { kind: "notice"; sending?: true; message:
  | { customType: "larva-subagent-uplink"; details: Record<string, unknown> & { mode: ParentUplinkMode } }
  | { customType: "larva-subagent-alert"; details: Record<string, unknown> }
};
// The predecessor driver only knows { key, message }. Keep that envelope
// readable until its already-running children finish on this Fleet.
type LegacyCallback = { key: string; sending?: true; message: { customType: CallbackKind; details: Record<string, unknown> } };
type QueuedCallback = ResultCallback | NoticeCallback | LegacyCallback;
type PredecessorBarrier = Pick<ReturnType<typeof childSettlementBarrier>, "bind" | "retire" | "unbind"> & {
  delivery(id: string, state: string, kind?: CallbackKind): void;
};
function isPredecessorBarrier(value: unknown): value is PredecessorBarrier {
  return isRecord(value) && !value.changed && typeof value.delivery === "function";
}
class HandoverCallbacks extends Map<string, QueuedCallback> {
  published?: (cb: LegacyCallback) => void;
  override set(id: string, cb: QueuedCallback): this {
    super.set(id, cb);
    if (!("kind" in cb)) this.published?.(cb);
    return this;
  }
  // The old driver drains with for-of; routing now belongs to the new
  // supervisor, which uses entries(). Both sets of drivers publish here.
  override [Symbol.iterator]() { return new Map<string, QueuedCallback>().entries(); }
}
const selectedBranch = (binding: NativeBinding) => binding.branch?.() ?? binding.childSession?.branch();
type Options = {
  home?: string; env?: NodeJS.ProcessEnv; piAgentDir?: string; extension?: string; preload?: string;
  nowMs?: () => number;
  writeOutput?: typeof writeOutputSnapshot;
  personas?: PersonaStore;
};
type Lease = Awaited<ReturnType<ReturnType<typeof createSessionLeaseStore>["acquire"]>>;
type Run = {
  s: RunSnapshot & { tool_call_count: number }; prompt: string; parent?: string; sessionEpoch: number;
  rpc?: ChildRpcClient; abort?: LarvaError; prompted: boolean;
  usageIds?: Set<string>;
  activeTools: Map<string, NonNullable<RunSnapshot["active_tool"]>>;
  toolDeadlines?: Map<string, number>;
  accepted: PromiseWithResolvers<SubagentAcceptedReceipt>; cleaned: PromiseWithResolvers<boolean>;
  stall?: NodeJS.Timeout; watchdog?: NodeJS.Timeout;
  reconcile?: () => Promise<boolean>;
  sendTail?: Promise<void>; inFlight?: { pause?: () => void }; progress?: () => void;
};
type FleetOutcome = "fenced_for_startup" | "in_flight_until_run_settles" | "ended_during_switch" | "failed";
const bad = (message: string): never => { throw new LarvaError("LARVA_BAD_INPUT", message); };
const cancelled = (message: string) => new LarvaError("LARVA_CHILD_CANCELLED", message);
const now = () => new Date().toISOString();
function keys(value: unknown, names: string[]) {
  if (!isRecord(value) || Object.keys(value).some(k => !names.includes(k))) bad("Invalid or unknown input fields.");
}
async function directory(path: string, code: LarvaErrorCode) {
  try { if (isAbsolute(path) && (await stat(path)).isDirectory()) return await realpath(path); } catch { /* fail below */ }
  throw new LarvaError(code, "Workspace must be an existing absolute directory.");
}
async function workspace(home: string, input: McpSubagentToolInput, ctx: AdmissionContext) {
  if (input.task_id !== undefined) {
    const h = await readSessionHeader(home, input.task_id);
    const cwd = await directory(h.cwd, "LARVA_CHILD_START_FAILED");
    if (input.cwd !== undefined && await directory(input.cwd, "LARVA_BAD_INPUT") !== cwd) bad("Workspace differs from the recorded session.");
    return { cwd, taskId: h.task_id };
  }
  if (input.cwd !== undefined) return { cwd: await directory(input.cwd, "LARVA_BAD_INPUT") };
  if (ctx.surface === "pi") return { cwd: await directory(ctx.cwd, "LARVA_CWD_REQUIRED") };
  try {
    const roots = (await ctx.listRoots?.())?.roots;
    if (Array.isArray(roots) && roots.length === 1 && typeof roots[0]?.uri === "string" && /^file:\/\//i.test(roots[0].uri)) {
      const u = new URL(roots[0].uri);
      if (u.protocol === "file:" && !u.host && !u.search && !u.hash) return { cwd: await directory(fileURLToPath(u), "LARVA_CWD_REQUIRED") };
    }
  } catch { /* Unavailable, invalid or unusable roots do not imply server cwd. */ }
  throw new LarvaError("LARVA_CWD_REQUIRED", "Provide cwd when there is not exactly one usable local workspace root.");
}
async function lineage(env: NodeJS.ProcessEnv, root: string, self?: string) {
  const invalid = (): never => { throw new LarvaError("LARVA_CHILD_START_FAILED", "Invalid or over-limit subagent lineage."); };
  const rawDepth = env.LARVA_PI_SUBAGENT_DEPTH ?? (env.LARVA_PI_LAUNCHED === "1" ? "1" : "0");
  if (!/^(0|[1-9][0-9]?)$/.test(rawDepth) || (env.LARVA_PI_LAUNCHED === "1" && rawDepth === "0")) return invalid();
  const depth = Number(rawDepth);
  const raw = env.LARVA_PI_ANCESTOR_TASK_IDS ?? "[]";
  if (Buffer.byteLength(raw) > 65536) return invalid();
  let ids: unknown;
  try { ids = JSON.parse(raw); } catch { return invalid(); }
  if (!Array.isArray(ids) || ids.length > 100) return invalid();
  const ancestors = new Set<string>();
  for (const id of [...ids, ...(self !== undefined && (depth > 0 || isLexicallyContained(root, self)) ? [self] : [])]) {
    if (typeof id !== "string" || !isLexicallyContained(root, id) || resolve(id) !== id || !id.endsWith(".jsonl")) return invalid();
    try {
      if (join(await realpath(dirname(id)), basename(id)) !== id || (await entryExists(id) && (!(await lstat(id)).isFile() || await realpath(id) !== id))) return invalid();
    } catch { return invalid(); }
    ancestors.add(id);
  }
  if (ancestors.size > 100 || Buffer.byteLength(JSON.stringify([...ancestors])) > 65536) return invalid();
  return { depth, ancestors: [...ancestors] };
}
function clearTimers(run: Run) { clearTimeout(run.stall); clearTimeout(run.watchdog); }
function clearLive(run: Run) {
  run.activeTools.clear();
  run.toolDeadlines = undefined;
  run.s.active_tool = null;
  run.s.live_thinking = false;
}

function toolText(result: unknown): string | undefined {
  if (!isRecord(result) || !Array.isArray(result.content)) return undefined;
  const text = result.content.flatMap(part => isRecord(part) && part.type === "text"
    && typeof part.text === "string" ? [part.text] : []).join("\n");
  return text ? sanitizeRpcError(text) : undefined;
}

const directivePrefix = "[Parent directive]\n";
const launchProfileFile = "launch-profile.json";
const launchProfileBytes = 2 * 1024 * 1024;

async function diskPrompt(home: string, query: RunTextSliceQuery) {
  const path = await resolveCanonicalSessionPath(home, query.task_id);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size === 0n) return;
    const source_version = `${before.mtimeNs}:${before.size}`;
    if ((query.source_version !== undefined || (query.offset ?? 0) > 0) && query.source_version !== source_version) return;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const buffer = Buffer.alloc(64 * 1024), line = Buffer.alloc(Math.min(8 * 1024 * 1024, Number(before.size)));
    let used = 0, header = false;
    let prompt: string | undefined;
    const consume = () => {
      const entry: unknown = used > 0 && JSON.parse(decoder.decode(line.subarray(0, used)));
      used = 0;
      if (!header) return header = isRecord(entry) && entry.type === "session" && (entry.version === 2 || entry.version === 3)
        && typeof entry.cwd === "string" && isAbsolute(entry.cwd) && !entry.cwd.includes("\0");
      if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "user") return true;
      const { content } = entry.message;
      prompt = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap(part => isRecord(part) && part.type === "text"
        && typeof part.text === "string" ? [part.text] : []).join("") : undefined;
      return prompt !== undefined;
    };
    for (let remaining = before.size; remaining > 0n && prompt === undefined;) {
      const { bytesRead } = await file.read(buffer, 0, remaining < buffer.length ? Number(remaining) : buffer.length, null);
      if (!bytesRead) return;
      remaining -= BigInt(bytesRead);
      const chunk = buffer.subarray(0, bytesRead);
      for (let start = 0; start < bytesRead;) {
        const lf = chunk.indexOf(10, start), end = lf < 0 ? bytesRead : lf;
        if (end - start > line.length - used) return;
        used += chunk.copy(line, used, start, end);
        if (lf < 0) break;
        if (!consume()) return;
        if (prompt !== undefined) break;
        start = lf + 1;
      }
    }
    if ((used && !consume()) || prompt === undefined) return;
    const page = readRunTextSlice(prompt, query);
    return page.state === "ok" ? { ...page, source_version } : undefined;
  } finally { await file.close(); }
}

function versionedMemorySlice(text: string, epoch: string, query: RunTextSliceQuery): RunTextSliceResult & { source_version?: string } {
  // Both the initial prompt and published inline output are immutable within an epoch.
  const source_version = `${query.source}:${epoch}`;
  if (query.source_version !== undefined && query.source_version !== source_version) return { state: "unavailable" };
  const page = readRunTextSlice(text, query);
  return page.state === "ok" ? { ...page, source_version } : page;
}

async function terminateDescendants(home: string, root: string, child: number | ProcessIdentity, stopping: Promise<boolean>): Promise<void> {
  const rootPid = typeof child === "number" ? child : child.pid;
  const census = async () => {
    const { identities, complete } = await capsule.inspectDescendantPids(home, root, child);
    return { complete, live: identities.filter(({ pid }) => pid !== rootPid && pid !== process.pid && pid !== process.ppid) };
  };
  const signal = async ({ pid, start_token }: ProcessIdentity, sig: NodeJS.Signals) => {
    if (await probeProcessIdentity(pid, start_token) !== "alive_same") return;
    try { process.kill(pid, sig); } catch { /* exit proof is separate */ }
  };
  const deadline = performance.now() + GRACE_MS;
  for (const child of (await census()).live) await signal(child, "SIGTERM");
  await stopping;
  let observed = await census(); // Include descendants published during the root's grace period.
  if (observed.live.length) {
    if (deadline > performance.now()) await delay(deadline - performance.now());
    observed = await census();
    for (const child of observed.live) await signal(child, "SIGKILL");
    const confirmation = performance.now() + GRACE_MS;
    while (observed.live.length && performance.now() < confirmation) {
      await delay(25);
      observed = await census();
    }
  }
  if (!observed.complete || observed.live.length) throw new Error("Unconfirmed descendant exit.");
}

const TOOL_STALL_GRACE_MS = 15_000;

function applyTelemetry(run: Run, frame: Record<string, unknown>, nowMs: () => number): boolean {
  const { s, activeTools } = run;
  switch (frame.type) {
    case "turn_end":
    case "agent_settled": {
      const changed = !!(s.active_tool || s.live_thinking);
      clearLive(run);
      return changed;
    }
    case "message_start":
      if (!isRecord(frame.message) || frame.message.role !== "assistant") return false;
      s.live_assistant_preview = "";
      s.live_thinking = false;
      return true;
    case "message_update": {
      const e = frame.assistantMessageEvent;
      if (!isRecord(e)) return false;
      if (e.type === "text_delta" && typeof e.delta === "string") {
        s.live_thinking = false;
        // At most two UTF-16 code units per code point. Limit the slice before spreading it.
        s.live_assistant_preview = Array.from(((s.live_assistant_preview ?? "") + e.delta.slice(-1200)).slice(-1200)).slice(-600).join("");
        return true;
      }
      if (e.type === "thinking_start" || e.type === "thinking_end") {
        s.live_thinking = e.type === "thinking_start";
        return true;
      }
      return false;
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": {
      const { toolCallId, toolName } = frame;
      if (typeof toolCallId !== "string" || typeof toolName !== "string") return false;
      const tool: NonNullable<RunSnapshot["active_tool"]> = { tool_call_id: toolCallId, name: toolName,
        status: frame.type === "tool_execution_end" ? (frame.isError === true ? "error" : "done") : "running" };
      const snapshots = [...(s.tool_snapshots ?? [])];
      const index = snapshots.findIndex(t => t.tool_call_id === toolCallId);
      const starting = frame.type === "tool_execution_start";
      if (starting) {
        s.tool_call_count++;
        if (!run.toolDeadlines?.has(toolCallId) && isRecord(frame.args)) {
          const value = toolName === "bash" ? frame.args.timeout : toolName === "larva_subagent_wait" ? frame.args.timeout_ms : undefined;
          if (typeof value === "number" && Number.isFinite(value) && value > 0) {
            const budgetMs = toolName === "bash" ? value * 1_000 : value;
            const deadlineMs = nowMs() + budgetMs;
            if (Number.isFinite(deadlineMs)) (run.toolDeadlines ??= new Map()).set(toolCallId, deadlineMs);
          }
        }
      }
      if (index !== -1 || starting) {
        const row: ToolSnapshot = { ...(starting ? undefined : snapshots[index]), ...tool };
        if (frame.args !== undefined) row.args_preview = previewToolArgs(frame.args);
        const text = toolText(frame.type === "tool_execution_update" ? frame.partialResult : frame.result);
        if (text !== undefined) row[frame.isError === true ? "error_preview" : "output_preview"] = text;
        if (starting) {
          if (index !== -1) snapshots.splice(index, 1);
          snapshots.push(row);
        } else snapshots[index] = row;
        s.tool_snapshots = snapshots.slice(-25);
      }
      // The display window can evict a tool that is still running.
      activeTools.delete(toolCallId);
      if (frame.type === "tool_execution_end") {
        run.toolDeadlines?.delete(toolCallId);
        if (s.active_tool?.tool_call_id === toolCallId) s.active_tool = [...activeTools.values()].at(-1) ?? null;
      } else {
        activeTools.set(toolCallId, tool);
        s.active_tool = tool;
      }
      return true;
    }
    default: return false;
  }
}

const USAGE_IDS = 4096;
const RELOAD_USAGE_LIMIT = 1024;

function appendUsage(binding: NativeBinding, record: ParentUsageAttribution) {
  try { binding.appendUsage?.(record); } catch { /* Accounting is not child execution authority. */ }
}

function mergedUsage(a: Usage, b: Usage): Usage | undefined {
  const optionalSum = (x?: number, y?: number) => x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const cacheWrite1h = optionalSum(a.cacheWrite1h, b.cacheWrite1h), reasoning = optionalSum(a.reasoning, b.reasoning),
    imageOutput = optionalSum(a.imageOutput, b.imageOutput);
  if ([cacheWrite1h, reasoning, imageOutput].some(n => n !== undefined && !Number.isFinite(n))) return;
  // Do not store non-finite totals even for unusually large but valid inputs.
  return canonicalUsage({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite, totalTokens: a.totalTokens + b.totalTokens, cacheWrite1h, reasoning, imageOutput,
    cost: { input: a.cost.input + b.cost.input, output: a.cost.output + b.cost.output, cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite, total: a.cost.total + b.cost.total, totalFromProvider: a.cost.totalFromProvider } });
}

// Transfer the fleet itself, never a chain of supervisor delegates. Old drivers
// retain their owners only while their asynchronous work or cleanup is live.
const reloadFleet = Symbol.for("pi-larva.reload-fleet.v1");
class Fleet {
  active = new Map<string, Run>();
  outbox = new RunOutbox();
  failures: StartupFailureRecord[] = [];
  observers = new Set<(ask?: ScopedAsk) => void>();
  callbacks = new Map<string, QueuedCallback>();
  settling = new Map<string, number>(); // Publications still owned by predecessor drivers during handover.
  predecessorBarrier?: PredecessorBarrier;
  usageQueue: { sessionKey: string; record: ParentUsageAttribution }[] = [];
  activity = new WeakMap<RunSnapshot, number>();
  sequence = 0;
  binding?: NativeBinding;
  sessionKey?: string;
  sessionEpoch = 0;
  reloading = false;
  closing = false;
  profile: string;
  // Undefined defers to disk or the inherited profile; null pins literal routing.
  map?: ModelMapDoc | null;
  generation = 0;
  telemetryTimer?: NodeJS.Timeout;
  barrier = childSettlementBarrier();
  constructor(profile: string) { this.profile = profile; }
}

function livePartition(s: RunSnapshot) {
  const lifecycle = classifyRun(s);
  if (lifecycle === "unsettled") return "unconfirmed";
  if (lifecycle === "settled") return;
  if (s.status === "running" && s.phase === "stall_suspected") return "stalled";
  if (s.status === "running" || s.status === "accepted") return "running";
  if (s.status === "awaiting_input" || s.status === "cancelling") return s.status;
}

export function runtimeSubagents(supervisor?: SubagentSupervisor, key?: string, includeActiveRuns = false): LarvaRuntimeStateV1["subagents"] {
  const fleet = supervisor?.[reloadFleet]();
  const counts = { running: 0, stalled: 0, awaitingInput: 0, cancelling: 0, unconfirmedCleanup: 0,
    settling: key === undefined ? 0 : fleet?.settling?.get(key) ?? 0, pendingCallbacks: 0, pendingResultCallbacks: 0 };
  const rows: RunSnapshot[] | undefined = includeActiveRuns ? [] : undefined;
  if (fleet && key !== undefined) {
    for (const run of fleet.active.values()) {
      if (run.parent !== key || run.sessionEpoch !== fleet.sessionEpoch) continue;
      const partition = livePartition(run.s);
      if (!partition) continue;
      if (partition === "unconfirmed") { counts.unconfirmedCleanup++; continue; }
      counts[partition === "awaiting_input" ? "awaitingInput" : partition]++;
      rows?.push(run.s);
    }
    rows?.sort((a, b) => (fleet.activity.get(b) ?? 0) - (fleet.activity.get(a) ?? 0));
    for (const cb of fleet.callbacks.values()) if (cb.key === key) {
      if (!("kind" in cb)) {
        counts.pendingCallbacks++;
        if (cb.message.customType === "larva-subagent-result") counts.pendingResultCallbacks++;
      } else if (cb.sessionEpoch === fleet.sessionEpoch) {
        if (cb.kind === "notice") counts.pendingCallbacks++;
        else if (cb.stage === "ready" || cb.stage === "sending") { counts.pendingCallbacks++; counts.pendingResultCallbacks++; }
        else if (cb.snapshot && isTerminal(cb.snapshot.status)) counts.settling++;
      }
    }
  }
  const activeRuns = rows?.map((s): RuntimeSubagentSummary => {
    if (isTerminal(s.status) || isTerminal(s.phase)) throw new Error("Expected a live run.");
    return { taskId: s.task_id, runEpoch: s.run_epoch, personaId: s.persona_id, status: s.status, phase: s.phase,
      startedAtMs: Date.parse(s.started_at), updatedAtMs: Date.parse(s.updated_at), toolCallCount: s.tool_call_count,
      ...(s.model && { model: s.model }), ...(s.thinking && { thinking: s.thinking }),
      ...(s.active_tool && { activeTool: s.active_tool.name }), liveThinking: Boolean(s.live_thinking) };
  });
  const { running, stalled, awaitingInput, cancelling, settling, pendingResultCallbacks } = counts;
  return { ...counts, inFlightTotal: running + stalled + awaitingInput + cancelling + settling + pendingResultCallbacks,
    ...(activeRuns && { activeRuns }) };
}

export class SubagentSupervisor {
  readonly home: string;
  #fleet: Fleet;
  get barrier() { return this.#fleet.barrier; }
  [reloadFleet]() { return this.#fleet; }
  adoptReloadSource(source: SubagentSupervisor) {
    const fleet = source[reloadFleet](); // Use the source's method across module/private-field epochs.
    fleet.settling ??= new Map();
    fleet.usageQueue ??= [];
    if (isPredecessorBarrier(fleet.barrier)) {
      // The previous driver can still publish old-shaped records and settle
      // its existing reservations, but can no longer drain the shared queue.
      const previous = fleet.barrier;
      const barrier = childSettlementBarrier();
      fleet.callbacks = new HandoverCallbacks(fleet.callbacks.entries());
      fleet.predecessorBarrier = previous;
      fleet.barrier = Object.assign(barrier, {
        delivery(id: string, state: string, kind: CallbackKind = "larva-subagent-result") {
          if (kind === "larva-subagent-result") previous.delivery(id, state, kind);
        },
      });
    }
    const outbox = new RunOutbox();
    for (const s of fleet.outbox.recent().reverse()) outbox.retain(s, fleet.outbox.prompt(s.run_epoch));
    fleet.outbox = outbox;
    this.#fleet = fleet;
  }
  readonly #opts: Options;
  readonly #nowMs: () => number;
  readonly #env: NodeJS.ProcessEnv;
  readonly #baseCwd = process.cwd();
  readonly #personas: PersonaStore;
  readonly #leases: ReturnType<typeof createSessionLeaseStore>;
  // Profile fencing needs the pre-switch state; other fleet consumers need only epoch guards.
  readonly #terminalFleetCaptures = new WeakSet<RunEpochGuard>();

  constructor(options: Options = {}) {
    this.#opts = options;
    this.#nowMs = options.nowMs ?? (() => performance.now());
    this.#env = options.env ?? process.env;
    this.home = options.home ?? resolveLarvaHome(this.#env);
    this.#leases = createSessionLeaseStore(this.home);
    this.#personas = options.personas ?? new PersonaStore(this.home);
    this.#fleet = new Fleet(this.#env.LARVA_PI_MODEL_MAP_PROFILE ?? "default");
  }

  beginReload() {
    const fleet = this.#fleet;
    fleet.reloading = true; fleet.binding = undefined;
    this.barrier.unbind();
    fleet.predecessorBarrier?.unbind();
  }

  rebind(binding: NativeBinding) {
    const fleet = this.#fleet;
    if (fleet.sessionKey !== undefined && fleet.sessionKey !== binding.sessionKey) {
      fleet.profile = "default"; fleet.map = undefined; ++fleet.generation; ++fleet.sessionEpoch;
      fleet.callbacks.clear();
      fleet.settling.clear();
      this.barrier.retire();
      fleet.predecessorBarrier?.retire();
      for (const run of fleet.active.values()) if (run.parent === fleet.sessionKey) {
        run.parent = undefined;
        this.#abort(run, "Parent session changed.");
      }
    }
    const epoch = fleet.sessionEpoch;
    const bound: NativeBinding = { ...binding, appendUsage: binding.appendUsage?.bind(binding), steer: message => {
      const sent = binding.steer(message);
      const id = message.details.callback_id;
      if (!isActionableUplink(message) || typeof id !== "string") return sent;
      const wake = (value: void | "deferred") => {
        if (value !== "deferred" && !fleet.closing && fleet.sessionEpoch === epoch) fleet.barrier.deliveredAsk(id);
        return value;
      };
      return sent instanceof Promise ? sent.then(wake) : wake(sent);
    } };
    fleet.sessionKey = binding.sessionKey;
    fleet.binding = bound; fleet.reloading = false;
    if (fleet.predecessorBarrier && "published" in fleet.callbacks) {
      // Also works on an already-adopted Fleet from another module epoch.
      fleet.callbacks.published = (cb: LegacyCallback) => queueMicrotask(() => {
        if (fleet.sessionEpoch !== epoch || fleet.closing) return;
        const { details } = cb.message;
        const run = typeof details.task_id === "string" ? fleet.active.get(details.task_id) : undefined;
        if (cb.message.customType === "larva-subagent-uplink" && details.mode === "ask"
            && run?.s.run_epoch === details.run_epoch && run?.s.pending_input && cb.key === fleet.sessionKey) {
          const { task_id, run_epoch, persona_id, pending_input } = run.s;
          this.#notify({ key: cb.key, sessionEpoch: epoch, request: { task_id, run_epoch, persona_id, pending_input } });
        }
        this.#deliver();
      });
    }
    const session = binding.childSession;
    if (session) {
      const { bridge } = session;
      let predecessor: Parameters<FrameBridge["configure"]>[0] = frame => [frame];
      fleet.predecessorBarrier?.bind({ configure: f => { predecessor = f; }, emit: frames => bridge.emit(frames) },
        () => session.branch().filter(e => !isRecord(e) || e.type !== "custom"), undefined,
        { isIdle: () => !this.barrier.suspended && session.isIdle(), triggerTurn: () => session.triggerTurn() });
      this.barrier.bind({ configure: f => bridge.configure(frame => f(frame).flatMap(predecessor)),
        emit: frames => bridge.emit(frames.flatMap(predecessor)) }, () => session.branch(), () => session.activePersona(), session, {
        pending: () => epoch === fleet.sessionEpoch && [...fleet.callbacks.values()].some(cb =>
          "kind" in cb ? cb.kind === "result" : cb.message.customType === "larva-subagent-result"),
        takeWake: () => {
          if (fleet.binding !== bound) return false;
          let wake = false;
          for (const cb of fleet.callbacks.values()) if ("kind" in cb && cb.kind === "result" && cb.stage === "committed") {
            cb.stage = "redriven";
            wake = true;
          }
          return wake;
        },
        // Native Pi runs the extension's agent_settled handler before emitting
        // this RPC frame. Never reconcile a second time against raw history.
        settle: (outcome, branch) => { if (fleet.binding === bound && !bound.projection) this.settleCallbacks(outcome, branch); },
        resumed: () => { if (fleet.binding === bound) this.flushCallbacks(); },
      });
    } else this.barrier.unbind();
    for (const { sessionKey, record } of fleet.usageQueue.splice(0)) {
      if (!fleet.closing && fleet.binding === bound && !fleet.reloading && sessionKey === binding.sessionKey) appendUsage(binding, record);
    }
    this.#deliver();
    this.#notify();
  }
  /** Observe lifecycle and batched live updates without resetting child deadlines. */
  subscribe(onChange: () => void) {
    const { observers } = this.#fleet;
    observers.add(onChange);
    return () => observers.delete(onChange);
  }
  #notify(ask?: ScopedAsk) {
    clearTimeout(this.#fleet.telemetryTimer);
    this.#fleet.telemetryTimer = undefined;
    for (const f of [...this.#fleet.observers]) { try { f(ask); } catch { /* observers do not own the transition */ } }
  }
  #touch(s: RunSnapshot) {
    s.updated_at = now();
    this.#fleet.activity.set(s, ++this.#fleet.sequence);
    const cached = this.#fleet.outbox.lookup(s.task_id, s.run_epoch);
    if (cached && cached !== s) {
      cached.updated_at = s.updated_at;
      if (s.cleanup_unconfirmed !== undefined) cached.cleanup_unconfirmed = s.cleanup_unconfirmed;
      this.#fleet.activity.set(cached, this.#fleet.sequence);
    }
  }
  /** A preview may release failed waits, but only final normal settlement retires results. */
  settleCallbacks(outcome: PiCallbackSettlement | "preview", branch?: PiSelectedBranch) {
    const { callbacks, binding } = this.#fleet;
    if (!binding) return;
    const ids = new Set<string>();
    for (const cb of callbacks.values()) if ("kind" in cb && cb.kind === "result") {
      for (const [call, state] of cb.waits ?? []) if (state === "returned" && !call.signal?.aborted) ids.add(call.toolCallId);
    }
    const evidence = outcome !== "abnormal" && callbacks.size ? branchCallbackEvidence(branch?.() ?? selectedBranch(binding) ?? [],
      ids, new Set(callbacks.keys()), binding.projection) : undefined;
    for (const [id, cb] of callbacks.entries()) {
      const row = evidence?.callbacks.get(id);
      if (!("kind" in cb)) {
        const { customType, details } = cb.message;
        if (outcome === "normal" && customType === "larva-subagent-result" && row && row.task_id === details.task_id && row.run_epoch === details.run_epoch) {
          callbacks.delete(id);
          this.#fleet.predecessorBarrier?.delivery(id, "delivered");
        }
        continue;
      }
      if (cb.kind !== "result" || !cb.snapshot) continue;
      const s = cb.snapshot;
      if (outcome === "normal" && row?.task_id === s.task_id && row.run_epoch === s.run_epoch) {
        callbacks.delete(id);
        continue;
      }
      if (evidence && binding.projection && (cb.stage === "committed" || cb.stage === "redriven") && !evidence.recorded.has(id)) cb.stage = "ready";
      for (const [call, state] of cb.waits ?? []) {
        if (state === "active" && outcome !== "abnormal") continue;
        const visible = evidence?.waits.get(call.toolCallId);
        const anchor = call.branchTip === undefined ? -1 : evidence?.entryIndices.get(call.branchTip);
        if (state !== "returned" || call.signal?.aborted || !visible || anchor === undefined || visible.index <= anchor
            || !visible.rows.some(row => equivalentWaitRow(s, row) && (!s.cleanup_unconfirmed || (isRecord(row) && row.cleanup_unconfirmed === true)))) {
          cb.waits?.delete(call);
          continue;
        }
        if (outcome !== "normal") continue;
        cb.waits?.clear();
        if (cb.stage === "reserved") cb.stage = "substituted"; // Cleanup still owns its independent final check.
        else callbacks.delete(id);
        break;
      }
    }
    if (outcome !== "abnormal") this.#deliver();
    this.#notify();
  }

  flushCallbacks() { this.#deliver(); }

  #deliver() {
    const fleet = this.#fleet, binding = fleet.binding;
    if (!binding || fleet.reloading || fleet.closing) return;
    let changed = false;
    for (const [id, cb] of fleet.callbacks.entries()) {
      if (fleet.binding !== binding || fleet.reloading || fleet.closing) break;
      if (cb.key !== binding.sessionKey) continue;
      if (!("kind" in cb)) {
        const actionable = isActionableUplink(cb.message), result = cb.message.customType === "larva-subagent-result";
        if (cb.sending || (this.barrier.suspended && (result || actionable))) continue;
        changed = true;
        cb.sending = true;
        const finish = (settlement: void | "deferred" | "failed") => {
          if (fleet.callbacks.get(id) !== cb) return;
          if (settlement === "deferred" || (actionable && settlement === "failed") || (result && binding.projection)) delete cb.sending;
          else {
            fleet.callbacks.delete(id);
            if (result) fleet.predecessorBarrier?.delivery(id, settlement === "failed" ? "failed" : "delivered");
          }
        };
        try {
          const sent = binding.steer({ ...cb.message, details: { ...cb.message.details, callback_id: id } });
          if (sent instanceof Promise) void sent.then(finish, () => finish("failed")).finally(() => this.#notify());
          else finish(sent);
        } catch { finish("failed"); }
        continue;
      }
      if (cb.sessionEpoch !== fleet.sessionEpoch) continue;
      if (cb.kind === "result" && (cb.stage !== "ready" || cb.waits?.size || this.barrier.suspended)) continue;
      const actionable = cb.kind === "notice" && isActionableUplink(cb.message);
      if (cb.kind === "notice" && (cb.sending || (actionable && this.barrier.suspended))) continue;
      const message = cb.kind === "notice" ? cb.message : { customType: "larva-subagent-result" as const,
        details: { ...terminalOutput(cb.snapshot!), ...(cb.snapshot!.cleanup_unconfirmed && { cleanup_unconfirmed: true }) } };
      if (cb.kind === "result") cb.stage = "sending";
      else cb.sending = true;
      changed = true;
      const finish = (sent: boolean, deferred = false) => {
        if (fleet.closing || cb.sessionEpoch !== fleet.sessionEpoch) return;
        if (cb.kind === "result" && fleet.callbacks.get(id) === cb && cb.stage === "sending") {
          // A rejected transport may already have appended a native entry.
          const recorded = !sent && fleet.binding && branchCallbackEvidence(selectedBranch(fleet.binding) ?? [],
            new Set(), new Set([id]), fleet.binding.projection).recorded.has(id);
          if (!sent && !recorded) cb.stage = "ready";
          else if (binding.childSession || binding.branch) cb.stage = "committed";
          else fleet.callbacks.delete(id);
        } else if (cb.kind === "notice" && fleet.callbacks.get(id) === cb) {
          if (deferred || (actionable && !sent)) delete cb.sending;
          else fleet.callbacks.delete(id);
        }
      };
      try {
        const sent = binding.steer({ ...message, details: { ...message.details, callback_id: id } });
        if (sent instanceof Promise) void sent.then(value => finish(value !== "deferred", value === "deferred"), () => finish(false))
          .finally(() => { this.barrier.changed(); this.#notify(); });
        else finish(sent !== "deferred", sent === "deferred");
      } catch { finish(false); }
    }
    if (changed) { this.barrier.changed(); this.#notify(); }
  }
  #taskSyntax(id: unknown) {
    if (typeof id !== "string" || !isAbsolute(id) || resolve(id) !== id || id.includes("\0") || !id.endsWith(".jsonl")) bad("Expected a canonical .jsonl task_id.");
  }
  #ids(ids: string[]) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 25 || new Set(ids).size !== ids.length) bad("Expected 1..25 distinct task_ids.");
    for (const id of ids) this.#taskSyntax(id);
  }
  async #routing(home: string) {
    const { profile, generation, map } = this.#fleet;
    if (map !== undefined) return { profile, map: map ?? undefined };
    const parent = this.#env.LARVA_PI_CAPSULE_ROOT;
    if (generation === 0 && parent && capsule.capsuleParentPid(home, parent)) {
      const path = join(parent, launchProfileFile);
      try {
        const saved: unknown = JSON.parse(await readBoundedRegularText(path, { maxBytes: launchProfileBytes, flags: constants.O_NOFOLLOW }));
        if (!isRecord(saved) || (saved.profile !== "default" && !isValidProfileName(saved.profile))) throw new Error();
        return { profile: saved.profile, map: saved.map === undefined ? undefined : parseModelMapDoc(saved.map) };
      } catch (error) {
        if (!capsule.isErrno(error, "ENOENT")) throw new LarvaError("LARVA_MODEL_MAP_INVALID", "Could not read the inherited launch profile.");
      }
    }
    return { profile, map: await loadDiskModelMap(this.home, modelMapProfilePath(this.home, profile)) };
  }

  #recordStartupFailure(epoch: string, personaId: string, failure: unknown): LarvaError {
    const error = isLarvaError(failure) ? failure : new LarvaError("LARVA_CHILD_START_FAILED", "Could not start the Pi child.");
    this.#fleet.failures.unshift({ startup_id: epoch, persona_id: isValidPersonaId(personaId) ? personaId : "", status: "failed",
      phase: "startup_failed", updated_at: now(), error: { code: error.code, message: sanitizeRpcError(error.message) } });
    this.#fleet.failures.length = Math.min(25, this.#fleet.failures.length);
    return error;
  }

  async spawn(input: McpSubagentToolInput, ctx: AdmissionContext, signal = ctx.signal): Promise<McpSubagentToolOutput> {
    // Capture callback scope at ingress, not after asynchronous admission.
    const epoch = randomUUID(), parentSession = ctx.surface === "pi" ? ctx.sessionKey : undefined;
    const fleet = this.#fleet, sessionEpoch = fleet.sessionEpoch;
    const interrupted = Promise.withResolvers<never>();
    interrupted.promise.catch(() => {});
    let owned: Run | undefined;
    let accepted = false;
    const reason = "Subagent request was aborted.";
    const abort = signal && addAbortListener(signal, () => {
      interrupted.reject(cancelled(reason));
      if (owned && fleet.active.get(owned.s.task_id) === owned) this.#abort(owned, reason);
    });
    const checkAdmission = () => {
      if (signal?.aborted) throw cancelled(reason);
      if (parentSession !== undefined && (fleet.sessionEpoch !== sessionEpoch
        || (fleet.sessionKey !== undefined && fleet.sessionKey !== parentSession))) throw cancelled("Parent session changed.");
    };
    const callback: ResultCallback | undefined = parentSession === undefined || fleet.closing ? undefined
      : { kind: "result", key: parentSession, sessionEpoch, stage: "reserved" };
    if (callback) fleet.callbacks.set(epoch, callback);
    try {
      checkAdmission();
      keys(input, ["persona_id", "task", "task_id", "model", "cwd", "no_progress_timeout_ms", "stall_alert_ms",
        ...(ctx.surface === "mcp" ? ["parent_persona_id", "wait_for_completion"] : [])]);
      if (!isValidPersonaId(input.persona_id) || typeof input.task !== "string" || !input.task.trim()
          || (input.cwd !== undefined && (typeof input.cwd !== "string" || !isAbsolute(input.cwd) || input.cwd.includes("\0")))
          || (input.parent_persona_id !== undefined && !isValidPersonaId(input.parent_persona_id))
          || (input.wait_for_completion !== undefined && typeof input.wait_for_completion !== "boolean")) bad("Invalid spawn input.");
      if (input.model !== undefined) {
        if (typeof input.model !== "string") bad("Expected a literal provider/model_id route.");
        resolveModelRoute(input.model); // Validate the literal without allowing a map entry to mask bad input.
      }
      if (!fitsPrompt(input.task)) bad("Task exceeds the child RPC prompt byte limit.");
      resolveWatchdogTimeouts(input, { stall_alert_ms: 0 });
      if (input.task_id !== undefined) this.#taskSyntax(input.task_id);
      const { cwd, taskId } = await Promise.race([workspace(this.home, input, ctx), interrupted.promise]);
      checkAdmission();
      const home = await canonicalPath(this.home);
      const root = getLarvaHomePaths(home).sessions;
      const chain = await lineage(this.#env, root, ctx.selfTaskId ?? this.#env.LARVA_PI_TASK_ID);
      const config = await loadLarvaConfig(this.home, readTextIfPresent);
      if (config.subagent.max_depth !== undefined && chain.depth + 1 > config.subagent.max_depth) throw new LarvaError("LARVA_SPAWN_NOT_ALLOWED", "Configured maximum depth exceeded.");
      const descendant = this.#env.LARVA_PI_LAUNCHED === "1" || chain.depth > 0;
      if (ctx.surface === "pi" && !descendant && !ctx.activePersona) throw new LarvaError("LARVA_NO_ACTIVE_PERSONA", "No active persona.");
      const parent = descendant ? this.#env.LARVA_PI_INITIAL_PERSONA_ID : ctx.surface === "mcp" ? input.parent_persona_id ?? this.#env.LARVA_MCP_PARENT_PERSONA?.trim() : undefined;
      const parentSpec = parent ? await this.#personas.get(parent).catch(e => { if (descendant) throw new LarvaError("LARVA_SPAWN_NOT_ALLOWED", "Launch-bound persona unavailable."); throw e; }) : undefined;
      const authority = { env: this.#env, parent_persona_id: input.parent_persona_id, resolvePersona: (id: string) => id === parent ? parentSpec : undefined };
      assertCanSpawnTarget(evaluateEffectiveCanSpawn(ctx.surface === "pi" ? { ...authority, surface: "pi", isLaunchedChild: descendant,
        activePersona: ctx.activePersona, rootSessionSpawn: config.subagent.root_session_spawn } : { ...authority, surface: "mcp", depth: chain.depth }), input.persona_id);
      const spec = await this.#personas.get(input.persona_id);
      checkAdmission();
      const id = taskId ?? join(root, `${randomUUID()}.jsonl`);
      if (chain.ancestors.includes(id) || fleet.active.has(id)) {
        throw new LarvaError("LARVA_SESSION_BUSY", "Session is already owned.");
      }
      if (fleet.closing || fleet.active.size >= (config.subagent.max_active_runs ?? Infinity)) throw new LarvaError("LARVA_CHILD_START_FAILED", "Supervisor cannot admit another child.");
      const started_at = now();
      const run: Run = { s: { task_id: id, run_epoch: epoch, cwd, started_at, updated_at: started_at, persona_id: spec.id,
        phase: "starting", status: "running", output_state: "pending", thinking: spec.thinking,
        task_preview: Array.from(input.task.replace(/\s+/g, " ").trim().slice(0, 280)).slice(0, 140).join(""),
        active_tool: null, live_thinking: false, live_assistant_preview: "", tool_snapshots: [], tool_call_count: 0 },
        activeTools: new Map(), accepted: Promise.withResolvers(), cleaned: Promise.withResolvers(),
        prompted: false, prompt: input.task, parent: parentSession, sessionEpoch };
      owned = run;
      if (callback) callback.snapshot = run.s;
      this.#touch(run.s);
      fleet.active.set(id, run); // No await between capacity check and reservation.
      // A pause and a descendant-triggered restart can share the initial prompt
      // acknowledgement's stdout chunk. Capture the first actionable state now.
      const completion = input.wait_for_completion ? this.#completion(run, undefined, signal) : undefined;
      void completion?.catch(() => {});
      void this.#drive(run, spec, input, chain, config, home);
      this.#notify();
      const receipt = await run.accepted.promise;
      accepted = true;
      return completion ? await completion : receipt;
    } catch (e) {
      if (accepted) throw e;
      if (fleet.callbacks.get(epoch) === callback) fleet.callbacks.delete(epoch);
      this.barrier.changed();
      if (owned) throw e; // #drive records reserved startup failures before notifying observers.
      const failure = this.#recordStartupFailure(epoch, typeof input?.persona_id === "string" ? input.persona_id : "", e);
      this.#notify();
      throw failure;
    } finally { abort?.[Symbol.dispose](); }
  }

  #attributeUsage(run: Run, frame: Record<string, unknown>) {
    const fleet = this.#fleet, sessionKey = run.parent;
    if (fleet.closing || sessionKey === undefined || sessionKey !== fleet.sessionKey) return;
    const persona = run.s.persona_id;
    let source: Record<string, unknown>, note = persona, id: string | undefined;
    let rawModel: unknown;
    if (frame.type === "message_end" && isRecord(frame.message) && frame.message.role === "assistant") {
      source = frame.message;
      rawModel = selectAssistantModel(source);
    } else if (frame.type === "entry_appended" && isRecord(frame.entry) && frame.entry.type === "usage") {
      source = frame.entry;
      id = boundedUsageIdentity(source.id);
      const kind = boundedUsageIdentity(source.kind);
      if (!id?.trim() || !kind?.trim() || run.usageIds?.has(id)) return;
      const childNote = typeof source.note === "string" ? sanitizeUsageNote(source.note) : "";
      note = kind === "subagent" ? (childNote ? `${persona}/${childNote}` : persona) : `${persona} (${sanitizeUsageNote(kind)})`;
      rawModel = source.model;
    } else return;
    const provider = boundedUsageIdentity(source.provider)?.trim(), model = boundedUsageIdentity(rawModel)?.trim();
    const usage = canonicalUsage(source.usage);
    if (!provider || !model || !usage || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens,
      usage.cacheWrite1h, usage.reasoning, usage.imageOutput, usage.cost.total].some(n => n !== undefined && n > 0)) return;
    if (id !== undefined) {
      const ids = run.usageIds ??= new Set();
      if (ids.size === USAGE_IDS) ids.delete(ids.values().next().value!);
      ids.add(id);
    }
    const record: ParentUsageAttribution = { kind: "subagent", provider, model, usage, note: sanitizeUsageNote(note) };
    if (!fleet.reloading) {
      if (fleet.binding?.sessionKey === sessionKey) appendUsage(fleet.binding, record);
      return;
    }
    const queue = fleet.usageQueue;
    if (queue.length === RELOAD_USAGE_LIMIT) {
      const tail = queue[queue.length - 1];
      const previous = tail.record;
      if (tail.sessionKey === sessionKey && previous.provider === provider && previous.model === model && previous.note === record.note
        && previous.usage.cost.totalFromProvider === usage.cost.totalFromProvider) {
        const combined = mergedUsage(previous.usage, usage);
        if (combined) { tail.record = { ...previous, usage: combined }; return; }
      }
      queue.shift();
    }
    queue.push({ sessionKey, record });
  }

  #interaction(s: RunSnapshot, direction: SubagentInteraction["direction"], kind: SubagentInteraction["kind"],
      redacted: string, created_at: string, uplink_id?: string) {
    const entries = s.interactions ?? [];
    s.interactions = [...entries.slice(-24), { id: randomUUID(), direction, kind,
      message: Array.from(redacted.slice(0, 1200)).slice(0, 600).join(""), created_at, ...(uplink_id && { uplink_id }) }];
  }

  #uplink(run: Run, mode: ParentUplinkMode, uplink_id: string, raw: string) {
    const { s } = run, message = redactCredentials(raw), created_at = now();
    this.#interaction(s, "child_to_parent", mode, message, created_at, uplink_id);
    if (mode === "ask") {
      clearTimers(run); clearLive(run);
      s.status = s.phase = "awaiting_input";
      s.pending_input = { uplink_id, message, created_at };
    }
    this.#touch(s);
    const fleet = this.#fleet;
    if (run.parent === undefined || run.sessionEpoch !== fleet.sessionEpoch || fleet.closing) { this.#notify(); return; }
    const scope = { key: run.parent, sessionEpoch: run.sessionEpoch };
    const { task_id, run_epoch, persona_id, pending_input } = s;
    fleet.callbacks.set(randomUUID(), { ...scope, kind: "notice", message: { customType: "larva-subagent-uplink",
      details: { task_id, run_epoch, persona_id, mode, uplink_id, message, created_at, ...(mode === "ask" && { pending_input }) } } });
    this.#notify(mode === "ask" && pending_input ? { ...scope, request: { task_id, run_epoch, persona_id, pending_input } } : undefined);
    this.#deliver();
  }

  #clearAsk(run: Run) {
    const pending = run.s.pending_input;
    if (!pending) return;
    for (const [id, cb] of this.#fleet.callbacks.entries()) {
      if ("kind" in cb && cb.kind === "notice" && cb.message.customType === "larva-subagent-uplink"
          && cb.message.details.mode === "ask" && cb.message.details.run_epoch === run.s.run_epoch
          && cb.message.details.uplink_id === pending.uplink_id) this.#fleet.callbacks.delete(id);
    }
    run.s.pending_input = null;
  }

  #resume(run: Run) {
    if (run.s.status !== "awaiting_input") return;
    this.#clearAsk(run);
    run.s.status = "running";
    run.progress?.();
  }

  async #completion(run: Run, previous?: string, signal?: AbortSignal) {
    let result: ReturnType<typeof completionOutput>;
    await this.#observe(() => (result = completionOutput(run.s, previous)) !== undefined, undefined, signal);
    return result!;
  }

  async send(input: McpSubagentSendToolInput, surface: "pi" | "mcp" = "mcp", signal?: AbortSignal,
    capturePersona?: (personaId: string) => void): Promise<McpSubagentSendToolOutput> {
    keys(input, ["task_id", "message", "expected_run_epoch", "delivery", ...(surface === "mcp" ? ["wait_for_completion"] : [])]);
    const { task_id, message, expected_run_epoch, delivery = "steer", wait_for_completion } = input;
    this.#taskSyntax(task_id);
    if (typeof message !== "string" || !message.trim() || !message.isWellFormed() || !["steer", "follow_up"].includes(delivery)
        || (expected_run_epoch !== undefined && (typeof expected_run_epoch !== "string" || !expected_run_epoch))
        || (wait_for_completion !== undefined && typeof wait_for_completion !== "boolean")) bad("Invalid send input.");
    // Bind identity and FIFO position at ingress, not after a filesystem lookup.
    const run = this.#fleet.active.get(task_id);
    if (!run) {
      const known = this.#fleet.outbox.lookup(task_id);
      if (!await this.#admitExactHandle(task_id) && !known) throw new LarvaError("LARVA_SESSION_NOT_FOUND", "Unknown child session.");
      throw new LarvaError("LARVA_SESSION_NOT_ACTIVE", "Child session is not active.");
    }
    const check = () => {
      if (signal?.aborted) throw cancelled("Subagent send was aborted.");
      if (run.s.status !== "running" && run.s.status !== "awaiting_input") throw new LarvaError("LARVA_SESSION_NOT_ACTIVE", "Child session is not active.");
      if (run.s.phase === "starting" || (expected_run_epoch !== undefined && expected_run_epoch !== run.s.run_epoch)) {
        throw new LarvaError("LARVA_SESSION_BUSY", "Child is starting or its run epoch has changed.");
      }
    };
    check();
    capturePersona?.(run.s.persona_id);
    const submit = async () => {
      check();
      const previous = run.s.pending_input?.uplink_id;
      const inFlight: NonNullable<Run["inFlight"]> = run.inFlight = {};
      let receipt!: SubagentSendReceipt;
      let completion: Promise<NonNullable<ReturnType<typeof completionOutput>>> | undefined;
      try {
        await run.rpc!.prompt(`${directivePrefix}${message}`, delivery, status => {
          // Commit at the RPC acknowledgement, before parsing the next frame in
          // the same stdout chunk (which may already be the next cycle's ask).
          run.inFlight = undefined; inFlight.pause = undefined;
          receipt = { status, task_id, run_epoch: run.s.run_epoch, delivery };
          this.#interaction(run.s, "parent_to_child", delivery, redactCredentials(message), now());
          this.#resume(run);
          if (wait_for_completion) {
            completion = this.#completion(run, previous, signal);
            void completion.catch(() => {});
          }
          this.#touch(run.s); this.#notify();
        });
        return { receipt, completion };
      } finally {
        run.inFlight = undefined;
        if (run.s.status === "running") inFlight.pause?.(); // A rejection did not answer the ask.
      }
    };
    const submitted = (run.sendTail ?? Promise.resolve()).then(submit);
    const tail = run.sendTail = submitted.then(() => {}, () => {});
    try {
      const { receipt, completion } = await submitted;
      return completion ?? receipt;
    } finally { if (run.sendTail === tail) run.sendTail = undefined; }
  }

  async #drive(run: Run, spec: PersonaSpec, input: McpSubagentToolInput, chain: Awaited<ReturnType<typeof lineage>>, config: LarvaConfig, home: string) {
    const s = run.s, id = s.task_id, fleet = this.#fleet;
    const requestedModel = input.model ?? spec.model;
    let lease: Lease | undefined, box: Awaited<ReturnType<typeof capsule.createCapsule>> | undefined, manifest: string | undefined;
    let childRef: number | ProcessIdentity | undefined;
    let accepted = false, failure: unknown;
    const check = () => { if (run.abort) throw run.abort; };
    const times = resolveWatchdogTimeouts(input, config.subagent);
    const allowLeaseDeferral = input.stall_alert_ms === undefined;
    const telemetry: Parameters<typeof launchChild>[2] = (frame, uplink) => {
      if (frame.type === "agent_start") {
        if (run.inFlight) run.inFlight.pause = undefined;
        this.#resume(run);
      }
      if (s.status !== "running") return;
      if (uplink) {
        const { mode, uplink_id, message } = uplink;
        if (mode === "ask" && run.inFlight) run.inFlight.pause = () => this.#uplink(run, mode, uplink_id, message);
        else this.#uplink(run, mode, uplink_id, message);
        return;
      }
      if (!applyTelemetry(run, frame, this.#nowMs)) return;
      this.#touch(s);
      fleet.telemetryTimer ??= setTimeout(() => this.#notify(), 50);
    };
    const progress = run.progress = () => {
      if (!accepted || s.status !== "running") return;
      const phaseChanged = s.phase !== "waiting_for_child";
      clearTimers(run); s.phase = "waiting_for_child"; this.#touch(s);
      if (run.parent !== undefined && run.parent === fleet.sessionKey) {
        try { this.barrier.relayProgress(); } catch { /* transport is an observer */ }
      }
      let stallDelay = times.stall_alert_ms;
      if (stallDelay > 0 && allowLeaseDeferral && run.toolDeadlines?.size) {
        const nowMs = this.#nowMs();
        for (const deadlineMs of run.toolDeadlines.values()) {
          const candidate = Math.max(0, deadlineMs - nowMs) + TOOL_STALL_GRACE_MS;
          if (candidate < times.no_progress_timeout_ms) stallDelay = Math.max(stallDelay, candidate);
        }
      }
      if (stallDelay > 0) run.stall = setTimeout(() => {
        s.phase = "stall_suspected"; this.#touch(s);
        if (run.parent !== undefined && fleet.binding?.sessionKey === run.parent && !fleet.reloading) {
          const { task_id, run_epoch, persona_id, phase, status, updated_at } = s;
          fleet.callbacks.set(randomUUID(), { key: run.parent, sessionEpoch: run.sessionEpoch, kind: "notice", message: { customType: "larva-subagent-alert",
            details: { task_id, run_epoch, persona_id, phase, status, updated_at } } });
          this.#deliver();
        }
        this.#notify();
      }, stallDelay);
      run.watchdog = setTimeout(() => this.#abort(run, "Child exceeded its no-progress timeout."), times.no_progress_timeout_ms);
      if (phaseChanged) this.#notify();
    };
    try {
      check();
      const installation = await discoverPiInstallation(this.#env);
      check();
      lease = await this.#leases.acquire(id);
      if (input.task_id !== undefined) {
        const h = await readSessionHeader(this.home, id);
        if (await directory(h.cwd, "LARVA_CHILD_START_FAILED") !== s.cwd) throw new LarvaError("LARVA_SESSION_INVALID", "Session changed during admission.");
      }
      check();
      let generation = fleet.generation;
      let routing = await this.#routing(home);
      let route = resolveModelRoute(requestedModel, routing.map);
      s.model = `${route.provider}/${route.model_id}`;
      this.#notify();
      const basePiAgentDir = this.#opts.piAgentDir === undefined
        ? resolveBasePiAgentDir(this.#env, undefined, this.#baseCwd)
        : resolve(this.#baseCwd, this.#opts.piAgentDir);
      box = await capsule.createCapsule({ home, pi_agent_dir: basePiAgentDir,
        user_home: this.#env.HOME, extension_sources: config.subagent.extension_sources });
      const parent = this.#env.LARVA_PI_CAPSULE_ROOT;
      if (parent !== undefined) {
        if (!capsule.capsuleParentPid(home, parent)) throw new LarvaError("LARVA_CHILD_START_FAILED", "Invalid parent capsule.");
        manifest = join(parent, "descendants", `${basename(box.root)}.json`);
        await capsule.writeMetadata(manifest, { capsule_root: box.root }); // intent before fork
      }
      await lease.markSpawning(box.root);
      check();
      const launch = { nodePath: installation.nodePath, piScript: installation.path,
        extension: this.#opts.extension ?? fileURLToPath(new URL("./pi-extension.js", import.meta.url)),
        preload: this.#opts.preload ?? fileURLToPath(new URL("./child-rpc-preload.mjs", import.meta.url)), extensionSources: box.extension_sources,
        env: { ...this.#env, LARVA_PI_TASK_ID: id, LARVA_PI_MODEL_MAP_PROFILE: routing.profile }, home, basePiAgentDir,
        capsule: box.root, agentDir: box.agent_dir, cwd: s.cwd,
        taskId: id, depth: chain.depth + 1, ancestors: chain.ancestors, persona: spec.id, route, thinking: spec.thinking };
      check();
      const rpc = run.rpc = launchChild(launch, progress, telemetry, frame => this.#attributeUsage(run, frame));
      if (rpc.pid === undefined) {
        await rpc.settled; // Wait for Node's asynchronous spawn diagnostic.
        throw new LarvaError("LARVA_CHILD_START_FAILED", "Child did not start.");
      }
      childRef = rpc.pid;
      childRef = await captureProcessIdentity(childRef) ?? childRef;
      await lease.markRunning(childRef);
      if (manifest) await capsule.writeMetadata(manifest, { capsule_root: box.root, ...(typeof childRef === "number" ? { pid: childRef } : childRef) });
      check();
      if (input.task_id !== undefined) await rpc.resume(id);
      await rpc.configureSteering();
      // Pi can restore historical model and thinking during switch_session.
      for (let applyRoute = input.task_id !== undefined;; applyRoute = false) {
        check();
        if (generation !== fleet.generation) {
          generation = fleet.generation;
          routing = await this.#routing(home);
          route = resolveModelRoute(requestedModel, routing.map);
          applyRoute = true;
        }
        if (applyRoute) await rpc.setRoute(route, spec.thinking);
        s.thinking = await rpc.verify(route, spec.thinking, id, spec.id);
        check();
        if (generation !== fleet.generation) continue;
        // The child already exists, so its original environment may name the
        // old profile. Publish the exact verified generation before prompt.
        const bytes = JSON.stringify(routing);
        if (Buffer.byteLength(bytes) > launchProfileBytes) throw new LarvaError("LARVA_MODEL_MAP_INVALID", "Launch profile exceeds the capsule limit.");
        const path = join(box.root, launchProfileFile), staged = `${path}.tmp`;
        await writeFile(staged, bytes, { mode: 0o600, flag: "wx" });
        await rename(staged, path);
        check();
        if (generation === fleet.generation) break;
      }
      s.model = `${route.provider}/${route.model_id}`;
      run.prompted = true; // Fence linearization point: prompt write precedes the next await.
      await rpc.prompt(run.prompt); check();
      accepted = true; progress();
      run.accepted.resolve({ status: "accepted", task_id: id, run_epoch: s.run_epoch, cwd: s.cwd });
      await rpc.settled; check();
      this.#finalize(run, "success");
      // Fetch text while RPC is alive, but artifact I/O is independent of process ownership.
      void this.#publish(run, await rpc.output());
    } catch (e) {
      failure = run.abort ?? e;
      if (accepted && !isTerminal(s.status)) {
        this.#finalize(run, isLarvaError(failure) && failure.code === "LARVA_CHILD_CANCELLED" ? "cancelled" : "failed", failure);
        void this.#publish(run, "");
      } else if (accepted) void this.#publish(run, undefined);
    } finally {
      clearTimers(run);
      const stopping = run.rpc?.stop(!!failure || !!run.abort);
      let exitConfirmed = false;
      const settleOwnership = async () => {
        try {
          if (!exitConfirmed) {
            const rpc = run.rpc;
            if (box && childRef !== undefined && stopping && (failure || run.abort)) {
              await terminateDescendants(home, box.root, childRef, stopping);
            }
            if (stopping && !await stopping && !rpc?.exited) throw new Error("Unconfirmed child exit.");
            if (rpc && !rpc.stdoutDrained) throw new Error("Unconfirmed child stdout drain.");
            run.usageIds = undefined;
            if (box) {
              if (childRef === undefined) await capsule.restoreUnforkedCapsule(box.root);
              if (!(await capsule.inspectCapsule(home, box.root, childRef, "live"))?.all_exited) throw new Error("Unconfirmed capsule exit.");
            }
            exitConfirmed = true;
          }
          // Retire the parent link first, and retain capsule evidence until
          // lease release commits. Resume from the last successful retirement.
          if (manifest) { await rm(manifest, { force: true }); manifest = undefined; }
          if (lease) { await lease.release(); lease = undefined; }
          if (box) { await rm(box.root, { recursive: true, force: true }); box = undefined; }
          if (run.s.cleanup_unconfirmed) run.s.cleanup_unconfirmed = false;
          fleet.active.delete(id);
          return true;
        } catch { await lease?.markUnreconciled().catch(() => {}); return false; }
      };
      const confirmed = await settleOwnership();
      if (!confirmed) {
        s.cleanup_unconfirmed = true;
        this.#touch(s);
        let checking: Promise<boolean> | undefined;
        let timer: NodeJS.Timeout | undefined;
        let interval = 250;
        const reconcile = run.reconcile = () => checking ??= settleOwnership().then(ok => {
          clearTimeout(timer);
          if (ok) { run.reconcile = undefined; this.#touch(s); this.#notify(); }
          else { interval = Math.min(interval * 2, 5000); schedule(); }
          return ok;
        }).finally(() => { checking = undefined; });
        const schedule = () => { timer = setTimeout(() => { void reconcile(); }, interval).unref(); };
        schedule();
      }
      run.cleaned.resolve(confirmed);
      if (!accepted) {
        clearLive(run);
        s.status = s.phase = run.abort ? "cancelled" : "failed";
        s.error = toErrorEnvelope(failure).error;
        Object.assign(s, { output_state: "inline", result_text: "" });
        this.#touch(s);
        if (!confirmed) fleet.outbox.retain(s, run.prompt);
        run.accepted.reject(this.#recordStartupFailure(s.run_epoch, s.persona_id,
          failure ?? new LarvaError("LARVA_CHILD_START_FAILED", "Pi startup failed.")));
      }
      this.#notify();
    }
  }

  #finalize(run: Run, status: SubagentTerminalStatus, error?: unknown) {
    clearTimers(run);
    clearLive(run);
    Object.assign(run.s, { status, phase: status }, error ? { error: toErrorEnvelope(error).error } : {});
    this.#touch(run.s);
    this.#clearAsk(run);
    const fleet = this.#fleet;
    // Cache eviction invalidates the cached row, never the live producer or
    // the callback's reference to the epoch that produced the output.
    const cached = structuredClone(run.s);
    fleet.outbox.retain(cached, run.prompt);
    fleet.activity.set(cached, fleet.activity.get(run.s) ?? fleet.sequence);
    this.#notify();
  }
  async #publish(run: Run, text: string | undefined) {
    const fleet = this.#fleet, epoch = run.s.run_epoch;
    let output: OutputSnapshot;
    try {
      if (text === undefined) throw new Error();
      output = await (this.#opts.writeOutput ?? writeOutputSnapshot)(this.home, text);
    } catch { output = { output_state: "delivery_failed", output_diagnostic: { code: "LARVA_STORE_WRITE_FAILED", message: "Could not deliver child output." } }; }
    const cached = fleet.outbox.lookup(run.s.task_id, epoch);
    Object.assign(run.s, output);
    if (cached) fleet.outbox.publish(cached, output);
    this.#notify();
    const cb = fleet.callbacks.get(epoch);
    if (!cb || !("kind" in cb) || cb.kind !== "result") return;
    await run.cleaned.promise;
    if (fleet.callbacks.get(epoch) !== cb) return; // Session replacement or shutdown retired the obligation.
    fleet.callbacks.delete(epoch);
    // If output was read before cleanup established a new warning, the wait
    // did not convey that warning. Give the parent a normal callback for it.
    if (cb.stage !== "substituted" || run.s.cleanup_unconfirmed) {
      cb.stage = "ready";
      fleet.callbacks.set(epoch, cb); // Delivery order is readiness order, not launch order.
    }
    this.barrier.changed();
    this.#notify();
    this.#deliver();
  }
  #abort(run: Run, reason: string) {
    if (run.abort) return;
    run.abort = cancelled(reason);
    void run.rpc?.stop(true);
    if (isTerminal(run.s.status)) return; // Execution settled; only interrupt output/ownership cleanup.
    clearTimers(run); clearLive(run);
    this.#clearAsk(run); run.s.status = run.s.phase = "cancelling"; this.#touch(run.s);
    this.#notify();
  }
  #lookup(id: string, epoch?: string) {
    const active = this.#fleet.active.get(id)?.s;
    return active && (epoch === undefined || active.run_epoch === epoch) ? active : this.#fleet.outbox.lookup(id, epoch);
  }
  async #admitExactHandle(id: string): Promise<boolean> {
    this.#taskSyntax(id);
    try {
      await resolveCanonicalSessionPath(this.home, id);
      return true;
    } catch (error) {
      if (isLarvaError(error) && error.code === "LARVA_SESSION_NOT_FOUND") return false;
      throw error;
    }
  }
  async pinned(taskId: string, epoch: string): Promise<RunSnapshot | { task_id: string; run_epoch: string; output_state: "evicted" }> {
    await this.#admitExactHandle(taskId);
    const row = this.#lookup(taskId, epoch);
    return row ? structuredClone(row) : { task_id: taskId, run_epoch: epoch, output_state: "evicted" };
  }
  readRunTextSlice = async (query: RunTextSliceQuery): Promise<RunTextSliceResult & { source_version?: string }> => {
    const unavailable = { state: "unavailable" } as const;
    try {
      const { task_id, run_epoch, source } = query;
      if (source === "output" && (query.offset ?? 0) > 0 && query.source_version === undefined) return unavailable;
      const exists = await this.#admitExactHandle(task_id);
      const active = this.#fleet.active.get(task_id);
      const local = active && (run_epoch === undefined || active.s.run_epoch === run_epoch) ? active : undefined;
      const snapshot = local?.s ?? this.#fleet.outbox.lookup(task_id, run_epoch);
      if (source === "prompt") {
        if (snapshot) {
          const text = local?.prompt ?? this.#fleet.outbox.prompt(snapshot.run_epoch);
          return text === undefined ? unavailable : versionedMemorySlice(text, snapshot.run_epoch, query);
        }
        if (run_epoch === undefined && exists && await this.#leases.diskLockState(task_id) === "unlocked") {
          return await diskPrompt(this.home, query) ?? unavailable;
        }
      }
      if (source === "output") {
        if (snapshot?.output_state === "inline" && snapshot.result_text !== undefined) {
          return versionedMemorySlice(snapshot.result_text, snapshot.run_epoch, query);
        }
        const artifact = snapshot?.output_state === "artifactized" ? snapshot.full_output_artifact : undefined;
        if (artifact?.sha256) {
          const source_version = `artifact:${artifact.sha256}:${artifact.bytes}`;
          if (query.source_version !== undefined && query.source_version !== source_version) return unavailable;
          const page = await readArtifactSlice(this.home, artifact.path, query, artifact);
          return page.state === "ok" ? { ...page, source_version } : page;
        }
      }
    } catch { /* Missing or unreadable inputs are not valid empty slices. */ }
    return unavailable;
  };
  async #observe(done: (ask?: ScopedAsk) => boolean, deadline?: number, signal?: AbortSignal, onProgress?: () => void) {
    if (signal?.aborted) throw cancelled("Subagent wait was aborted.");
    if ((deadline !== undefined && deadline <= performance.now()) || done()) return;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const result = Promise.withResolvers<void>();
    const finish = (error?: LarvaError) => {
      if (settled) return;
      settled = true;
      if (error) result.reject(error); else result.resolve();
    };
    const notify = (ask?: ScopedAsk) => {
      if (settled) return;
      if (deadline !== undefined && deadline <= performance.now()) { finish(); return; }
      if (done(ask)) { finish(); return; }
      try { onProgress?.(); } catch { /* observers do not own the wait */ }
    };
    const observers = this.#fleet.observers;
    observers.add(notify);
    const abort = signal && addAbortListener(signal, () => finish(cancelled("Subagent wait was aborted.")));
    if (deadline !== undefined) timer = setTimeout(finish, Math.max(0, deadline - performance.now()));
    try {
      if (onProgress) notify();
      await result.promise;
    } finally { clearTimeout(timer); observers.delete(notify); abort?.[Symbol.dispose](); }
  }
  wait(input: SubagentWaitToolInput, surface?: "mcp", signal?: AbortSignal): Promise<McpSubagentWaitOutput>;
  wait(input: SubagentWaitToolInput, surface: "pi", signal?: AbortSignal, onProgress?: (runs: RunSnapshot[]) => void,
    observation?: PiWaitObservation): Promise<PiSubagentWaitOutput>;
  async wait(input: SubagentWaitToolInput, surface: "mcp" | "pi" = "mcp", signal?: AbortSignal, onProgress?: (runs: RunSnapshot[]) => void,
    observation?: PiWaitObservation) {
    const start = performance.now();
    keys(input, ["task_ids", "return_when", "timeout_ms"]); this.#ids(input.task_ids);
    const { return_when: mode = "all", timeout_ms: timeout = 10000 } = input;
    if (!["all", "any", "first_error"].includes(mode) || !Number.isInteger(timeout) || timeout < 0 || timeout > 86400000) bad("Invalid wait condition or timeout.");
    const fleet = this.#fleet, epoch = fleet.sessionEpoch;
    const bound = input.task_ids.map(id => {
      const s = this.#lookup(id) ?? bad("No observed run for requested task_id.");
      const cb = timeout > 0 && fleet.callbacks.get(s.run_epoch);
      return cb && "kind" in cb && cb.kind === "result" ? cb.snapshot ?? s : s;
    });
    if (signal?.aborted) throw cancelled("Subagent wait was aborted.");
    const pending = (rows: readonly RunSnapshot[]) => rows.some(s => s.status === "awaiting_input");
    const settled = () => pending(bound) || waitReady(bound, mode, true) || bound.every(terminalOutputSettled);
    let candidate: WaitCandidate | undefined;
    if (surface === "pi" && timeout > 0 && observation && fleet.binding) {
      const branch = selectedBranch(fleet.binding), tip = branch?.at(-1);
      // Do not use a historical tool result that happened to reuse the call ID
      // before ingress or on a branch that diverged before this invocation.
      if (branch?.length === 0 || (isRecord(tip) && typeof tip.id === "string")) {
        candidate = { toolCallId: observation.toolCallId, signal, branchTip: isRecord(tip) && typeof tip.id === "string" ? tip.id : undefined };
      }
    }
    const obligations = candidate ? bound.flatMap(s => {
      const cb = fleet.callbacks.get(s.run_epoch);
      if (!cb || !("kind" in cb) || cb.kind !== "result" || cb.key !== fleet.sessionKey || !cb.snapshot
          || (cb.stage !== "reserved" && cb.stage !== "ready")) return [];
      (cb.waits ??= new Map()).set(candidate, "active");
      return [cb];
    }) : [];
    let captured: RunSnapshot[] | undefined, ask_unblock: PiWaitAskUnblock | undefined;
    try {
      if (timeout > 0) await this.#observe(ask => {
        if (surface === "pi" && (fleet.closing || epoch !== fleet.sessionEpoch)) return true;
        if (surface === "pi" && ask?.key === fleet.sessionKey && ask?.sessionEpoch === epoch && ask
            && !bound.some(s => s.run_epoch === ask.request.run_epoch)) ask_unblock = structuredClone(ask.request);
        if (!ask_unblock && !settled()) return false;
        captured = structuredClone(bound); return true;
      }, start + timeout, signal, surface === "pi" && onProgress ? () => onProgress(structuredClone(bound)) : undefined);
      if (signal?.aborted || (surface === "pi" && (fleet.closing || epoch !== fleet.sessionEpoch))) throw cancelled("Subagent wait was aborted.");
      const runs = captured ?? structuredClone(bound);
      const timed_out = timeout === 0 ? !(pending(runs) || waitReady(runs, mode, surface === "mcp") || runs.every(terminalOutputSettled)) : !captured;
      const result = { runs, ready: waitReady(runs, mode, timeout > 0 && !timed_out), timed_out,
        ...((pending(runs) || ask_unblock) && { awaiting_input: true }), ...(ask_unblock && { ask_unblock }) };
      if (candidate) for (const cb of obligations) {
        const s = cb.snapshot!;
        if (cb.waits?.has(candidate) && runs.some(row => terminalOutputSettled(row) && equivalentWaitRow(s, row))) cb.waits.set(candidate, "returned");
      }
      return surface === "pi" ? result : mcpWaitOutput(result);
    } finally {
      if (candidate) {
        for (const cb of obligations) if (cb.waits?.get(candidate) === "active") cb.waits.delete(candidate);
        if (!signal?.aborted && epoch === fleet.sessionEpoch) this.#deliver();
      }
    }
  }
  async cancel(input: SubagentCancelToolInput, capturePersona?: (taskId: string, personaId: string) => void): Promise<SubagentCancelOutput> {
    keys(input, ["task_ids", "reason", "expected_run_epochs"]); this.#ids(input.task_ids);
    if (typeof input.reason !== "string" || !input.reason.trim() || [...input.reason].length > 500) bad("Invalid cancel reason.");
    const guards = new Map<string, string>();
    const expected: unknown = input.expected_run_epochs;
    if (expected !== undefined) {
      if (!Array.isArray(expected) || expected.length > 25) return bad("Invalid expected_run_epochs.");
      for (const guard of expected) {
        if (!isRecord(guard) || Object.keys(guard).length !== 2
            || !Object.hasOwn(guard, "task_id") || !Object.hasOwn(guard, "run_epoch")) return bad("Invalid expected_run_epochs.");
        const { task_id, run_epoch } = guard;
        if (typeof task_id !== "string" || !input.task_ids.includes(task_id) || guards.has(task_id)
            || typeof run_epoch !== "string" || !run_epoch) return bad("Invalid expected_run_epochs.");
        guards.set(task_id, run_epoch);
      }
    }
    const results = await Promise.all(input.task_ids.map(async task_id => {
      const run = this.#fleet.active.get(task_id), s = this.#lookup(task_id);
      const epoch = guards.get(task_id);
      if (capturePersona) {
        const matched = epoch === undefined ? s : this.#lookup(task_id, epoch);
        if (matched) capturePersona(task_id, matched.persona_id);
      }
      if (!s) return { task_id, outcome: "not_found" as const };
      if (!run || (epoch !== undefined && epoch !== s.run_epoch)) return { task_id, outcome: "already_terminal" as const };
      const terminal = classifyRun(s) !== "live";
      if (!terminal) this.#abort(run, input.reason.trim());
      return { task_id, outcome: !await (run.reconcile?.() ?? run.cleaned.promise) ? "cleanup_unconfirmed" as const : terminal ? "already_terminal" as const : "cancelled" as const };
    }));
    return { results, isError: results.some(r => r.outcome === "cleanup_unconfirmed") };
  }
  async status(input: SubagentStatusToolInput = {}): Promise<SubagentStatusOutput> {
    keys(input, ["task_id", "scope", "limit"]);
    if (input.task_id !== undefined) {
      if (input.scope !== undefined || input.limit !== undefined) bad("Exact status does not take scope or limit.");
      const exists = await this.#admitExactHandle(input.task_id);
      const s = this.#lookup(input.task_id);
      if (s) return { runs: [structuredClone(s)], startup_failures: [] };
      if (!exists) throw new LarvaError("LARVA_SESSION_NOT_FOUND", "Session transcript is missing.");
      return { runs: [], startup_failures: [], disk_sessions: [await readDiskSession(this.home, input.task_id, this.#leases)] };
    }
    const { scope = "recent", limit = 10 } = input;
    if (!["recent", "active", "disk"].includes(scope) || !Number.isInteger(limit) || limit < 1 || limit > 25) bad("Invalid status scope or limit.");
    if (scope === "disk") return { runs: [], startup_failures: [], disk_sessions: (await scanDiskSessions(this.home, this.#leases)).slice(0, limit) };
    const { active: owned, activity, outbox, failures } = this.#fleet;
    const active = [...owned.values()].map(r => r.s);
    const runs = scope === "active" ? active : [...new Map([...outbox.recent(), ...active].map(s => [s.run_epoch, s])).values()];
    runs.sort((a, b) => (activity.get(b) ?? 0) - (activity.get(a) ?? 0));
    return { runs: structuredClone(runs.slice(0, limit)), startup_failures: structuredClone(failures.slice(0, limit)) };
  }

  liveCounts() {
    const counts = { running: 0, stalled: 0, awaiting_input: 0, cancelling: 0, unconfirmed: 0 };
    for (const { s } of this.#fleet.active.values()) {
      const partition = livePartition(s);
      if (partition) counts[partition]++;
    }
    return counts;
  }

  /** Capture the exact owned target for confirmation without consulting its transcript. */
  ownedRun(taskId: string) {
    const s = this.#fleet.active.get(taskId)?.s;
    if (s) {
      const { task_id, run_epoch, persona_id, status, cleanup_unconfirmed } = s;
      return { task_id, run_epoch, persona_id, status, ...(cleanup_unconfirmed !== undefined && { cleanup_unconfirmed }) };
    }
  }

  /** Capture the fleet BEFORE the parent's asynchronous route transaction, then commit only on parent success. */
  captureFleet(): RunEpochGuard[] {
    return [...this.#fleet.active.values()].map(({ s }) => {
      const guard = { task_id: s.task_id, run_epoch: s.run_epoch };
      if (classifyRun(s) !== "live") this.#terminalFleetCaptures.add(guard);
      return guard;
    });
  }
  /** Omit the map to use disk routing; explicitly pass undefined to pin its absence. */
  async commitProfile(profile: string, fleet = this.captureFleet(), ...committedMap: [map?: ModelMapDoc]): Promise<(RunEpochGuard & { state: FleetOutcome })[]> {
    if (profile !== "default" && !isValidProfileName(profile)) bad("Invalid profile name.");
    const [map] = committedMap;
    this.#fleet.map = map ? structuredClone(map) : committedMap.length ? null : undefined;
    this.#fleet.profile = profile;
    ++this.#fleet.generation;
    return Promise.all(fleet.filter(guard => !this.#terminalFleetCaptures.has(guard)).map(async ({ task_id, run_epoch }) => {
      const run = this.#fleet.active.get(task_id);
      let state: FleetOutcome;
      if (!run || run.s.run_epoch !== run_epoch || isTerminal(run.s.status)) state = "ended_during_switch";
      else {
        const fenced = !run.prompted;
        try { await run.accepted.promise; state = isTerminal(run.s.status) ? "ended_during_switch" : fenced ? "fenced_for_startup" : "in_flight_until_run_settles"; }
        catch { state = "failed"; }
      }
      return { task_id, run_epoch, state };
    }));
  }
  /** EOF/signals are handled by the transport. Never terminate the host from a tool call. */
  async shutdown(): Promise<{ settled: boolean }> {
    this.#fleet.closing = true;
    this.#fleet.callbacks.clear();
    this.#fleet.settling.clear();
    this.barrier.retire();
    this.#fleet.predecessorBarrier?.retire();
    this.#fleet.usageQueue.length = 0;
    this.#notify();
    const owned = [...this.#fleet.active.values()];
    const cleanup = owned.map(async run => {
      const wasClosingNormally = run.s.status === "success" && !run.abort;
      this.#abort(run, "Supervisor shutdown.");
      const confirmed = await (run.reconcile?.() ?? run.cleaned.promise);
      // A normal cleanup already in flight may have skipped descendant termination.
      // Join it before requesting one forced reconciliation; do not race lease retirement.
      return confirmed || (wasClosingNormally && (await run.reconcile?.() ?? false));
    });
    return { settled: (await Promise.all(cleanup)).every(Boolean) };
  }
}

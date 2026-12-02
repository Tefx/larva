import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLarvaConfig, resolveWatchdogTimeouts } from "../core/config.ts";
import { isLarvaError, LarvaError, toErrorEnvelope, type LarvaErrorCode } from "../core/errors.ts";
import { resolveModelRoute, isValidProfileName, parseModelMapDoc } from "../core/model-map.ts";
import { getLarvaHomePaths, isLexicallyContained, modelMapProfilePath, resolveBasePiAgentDir, resolveLarvaHome } from "../core/paths.ts";
import { isRecord, isValidPersonaId } from "../core/predicates.ts";
import { redactCredentials } from "../core/redact.ts";
import { assertCanSpawnTarget, evaluateEffectiveCanSpawn } from "../core/spawn-policy.ts";
import type { LarvaConfig, McpSubagentSendToolInput, McpSubagentSendToolOutput, McpSubagentToolOutput,
  SubagentInteraction, SubagentSendReceipt, McpSubagentToolInput, McpSubagentWaitOutput, ModelMapDoc, PersonaSpec, RunSnapshot, StartupFailureRecord,
  SubagentAcceptedReceipt, SubagentCancelOutput, SubagentCancelToolInput, SubagentStatusOutput, SubagentStatusToolInput,
  SubagentTerminalStatus, SubagentWaitToolInput, SubagentWaitOutput, OutputSnapshot, RunEpochGuard, RunTextSliceQuery, RunTextSliceResult, ToolSnapshot } from "../core/types.ts";
import { readArtifactSlice, readRunTextSlice, writeOutputSnapshot } from "../store/artifacts.ts";
import * as capsule from "../store/capsule.ts";
import { readBoundedRegularText as readRegularText } from "../store/bounded-read.ts";
import { entryExists, loadDiskModelMap, readBoundedRegularText } from "../store/model-map.ts";
import { PersonaStore } from "../store/persona-store.ts";
import { captureProcessIdentity, probeProcessIdentity, type ProcessIdentity } from "../store/process-identity.ts";
import { canonicalPath, readDiskSession, readSessionHeader, resolveCanonicalSessionPath, scanDiskSessions } from "../store/session-index.ts";
import { createSessionLeaseStore } from "../store/session-lease.ts";
import { fitsPrompt, GRACE_MS, launchChild, previewToolArgs, sanitizeRpcError, type ChildRpcClient } from "./child-rpc-client.ts";
import { completionOutput, isTerminal, mcpWaitOutput, RunOutbox, terminalOutput, waitStatusMatches } from "./outbox.ts";
import { discoverPiInstallation } from "./pi-binary.ts";
import { abnormalSettlement, childSettlementBarrier, type FrameBridge } from "./settlement-barrier.ts";

type AdmissionContext = { selfTaskId?: string; signal?: AbortSignal } & (
  | { surface: "pi"; cwd: string; activePersona: Pick<PersonaSpec, "can_spawn"> | null; sessionKey: string }
  // Supply the MCP roots/list request only when the client advertised roots support.
  | { surface: "mcp"; listRoots?: () => Promise<{ roots: readonly { uri: string }[] }> }
);
export type NativeBinding = {
  sessionKey: string;
  /** Launched Pi supplies its preload bridge and actual current session/persona. */
  childSession?: { bridge: FrameBridge; branch(): readonly unknown[]; activePersona(): string | null;
    isIdle(): boolean; triggerTurn(): void | Promise<void> };
  steer(message: { customType: "larva-subagent-alert" | "larva-subagent-result" | "larva-subagent-uplink"; details: Record<string, unknown> }): void | Promise<void>;
};
export type LegacySupervisor = Pick<SubagentSupervisor, "beginReload" | "rebind" | "subscribe" | "captureFleet" |
  "shutdown" | "status" | "cancel" | "wait" | "pinned" | "readRunTextSlice" | "commitProfile"> & {
  liveCounts(): { running: number; cancelling: number; awaiting_input?: number };
  hasPendingPublications?(): boolean;
};
type Options = {
  home?: string; env?: NodeJS.ProcessEnv; piAgentDir?: string; extension?: string; preload?: string;
  writeOutput?: typeof writeOutputSnapshot;
  personas?: PersonaStore;
};
type Lease = Awaited<ReturnType<ReturnType<typeof createSessionLeaseStore>["acquire"]>>;
type Run = {
  s: RunSnapshot & { tool_call_count: number }; prompt: string; parent?: string; sessionEpoch: number;
  rpc?: ChildRpcClient; abort?: LarvaError; prompted: boolean;
  activeTools: Map<string, NonNullable<RunSnapshot["active_tool"]>>;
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
    const version = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) =>
      createHash("sha256").update(`${path}\0${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`).digest("hex");
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size === 0n) return;
    const source_version = version(before);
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
      const text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap(part => isRecord(part) && part.type === "text"
        && typeof part.text === "string" ? [part.text] : []).join("") : undefined;
      if (prompt !== undefined) return text?.startsWith(directivePrefix) === true; // Other user prompts imply ambiguous epochs.
      prompt = text;
      return prompt !== undefined;
    };
    for (let remaining = before.size; remaining > 0n;) {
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
        start = lf + 1;
      }
    }
    if ((used && !consume()) || prompt === undefined) return;
    if (await resolveCanonicalSessionPath(home, path) !== path || version(await lstat(path, { bigint: true })) !== source_version) return;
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

async function terminateDescendants(home: string, root: string, rpc: ChildRpcClient, stopping: Promise<boolean>): Promise<void> {
  const census = async () => {
    const { identities, complete } = await capsule.inspectDescendantPids(home, root);
    return { complete, live: identities.filter(({ pid }) => pid !== rpc.pid && pid !== process.pid && pid !== process.ppid) };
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

function applyTelemetry(run: Run, frame: Record<string, unknown>): boolean {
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
      if (starting) s.tool_call_count++;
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

async function retainedPrompt(source: LegacySupervisor, { task_id, run_epoch }: RunSnapshot) {
  let offset = 0, source_version: string | undefined;
  const parts: string[] = [];
  for (;;) {
    const page = await source.readRunTextSlice({ task_id, run_epoch, source: "prompt", offset, source_version });
    if (page.state !== "ok") return undefined;
    if (offset && source_version !== page.source_version) return undefined;
    source_version = page.source_version;
    parts.push(page.text);
    if (page.continuation_offset === undefined) return parts.join("");
    offset = page.continuation_offset;
  }
}

// Transfer the fleet itself, never a chain of supervisor delegates. Old drivers
// retain their owners only while their asynchronous work or cleanup is live.
const reloadFleet = Symbol.for("pi-larva.reload-fleet.v1");
class Fleet {
  active = new Map<string, Run>();
  outbox = new RunOutbox();
  failures: StartupFailureRecord[] = [];
  observers = new Set<() => void>();
  callbacks = new Map<string, { key: string; message: Parameters<NativeBinding["steer"]>[0] }>();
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
  publications = new Set<string>();
  generation = 0;
  telemetryTimer?: NodeJS.Timeout;
  legacy?: { source: LegacySupervisor; unsubscribe?: () => void; pending: Set<string> };
  barrier = childSettlementBarrier();
  constructor(profile: string) { this.profile = profile; }
}

export class SubagentSupervisor {
  readonly home: string;
  #fleet: Fleet;
  get barrier() { return this.#fleet.barrier; }
  [reloadFleet]() { return this.#fleet; }
  adoptReloadSource(source: SubagentSupervisor) {
    const fleet = source[reloadFleet](); // Use the source's method across module/private-field epochs.
    const outbox = new RunOutbox();
    for (const s of fleet.outbox.recent().reverse()) outbox.retain(s, fleet.outbox.prompt(s.run_epoch));
    fleet.outbox = outbox;
    fleet.publications ??= new Set();
    this.#fleet = fleet;
  }
  readonly #opts: Options;
  readonly #env: NodeJS.ProcessEnv;
  readonly #baseCwd = process.cwd();
  readonly #personas: PersonaStore;
  readonly #leases: ReturnType<typeof createSessionLeaseStore>;

  constructor(options: Options = {}) {
    this.#opts = options;
    this.#env = options.env ?? process.env;
    this.home = options.home ?? resolveLarvaHome(this.#env);
    this.#leases = createSessionLeaseStore(this.home);
    this.#personas = options.personas ?? new PersonaStore(this.home);
    this.#fleet = new Fleet(this.#env.LARVA_PI_MODEL_MAP_PROFILE ?? "default");
  }

  drainReloadSource(source: LegacySupervisor) { this.#fleet.legacy = { source, pending: new Set() }; }

  hasPendingPublications(): boolean {
    const { publications, legacy } = this.#fleet;
    return publications.size > 0 || !!(legacy?.source.hasPendingPublications?.() || legacy?.pending?.size);
  }

  beginReload() {
    const fleet = this.#fleet;
    fleet.reloading = true; fleet.binding = undefined;
    this.barrier.unbind();
    fleet.legacy?.unsubscribe?.();
    fleet.legacy?.source.beginReload();
  }

  #bindLegacy(legacy: NonNullable<Fleet["legacy"]>, binding: NativeBinding) {
    const fleet = this.#fleet, { source } = legacy;
    legacy.pending ??= new Set(); // A transferred fleet can predate publication tracking.
    // The legacy driver notifies observers before its publication continuation
    // enqueues the terminal callback. Let that continuation finish first.
    let check: NodeJS.Immediate | undefined;
    let delivering = 0;
    const current = () => fleet.legacy === legacy && fleet.binding === binding;
    const busy = () => delivering > 0 || source.captureFleet().length > 0
      || (source.hasPendingPublications?.() ?? legacy.pending.size > 0);
    const schedule = () => {
      if (!current() || check || busy()) return;
      check = setImmediate(async () => {
        check = undefined;
        if (!current()) return;
        const { runs, startup_failures } = await source.status({ scope: "recent", limit: 25 });
        if (!current() || busy() || runs.some(run => run.output_state === "pending")) return;
        // Keep bounded terminal history, not a chain of legacy supervisors.
        const prompts = new Map<string, string | undefined>();
        for (const run of runs) {
          prompts.set(run.run_epoch, await retainedPrompt(source, run));
          if (!current()) return; // The next binding now owns the drain.
        }
        if (busy()) return;
        const retained = new RunOutbox();
        const runsByAge = [...runs.reverse(), ...fleet.outbox.recent().reverse()]
          .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
        for (const run of runsByAge) retained.retain(run, prompts.get(run.run_epoch) ?? fleet.outbox.prompt(run.run_epoch));
        fleet.outbox = retained;
        fleet.failures = [...startup_failures, ...fleet.failures].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 25);
        legacy.unsubscribe?.();
        fleet.legacy = undefined;
        source.beginReload();
        await source.shutdown();
        this.#notify();
      });
    };
    const observeLegacy = () => {
      if (!source.hasPendingPublications) {
        // An opaque 08141db6 driver exposes no publication counter. Remember
        // pending epochs before they leave its replay ring. A callback or a
        // positively observed publication discharges that obligation.
        void source.status({ scope: "recent", limit: 25 }).then(({ runs }) => {
          if (!current()) return;
          for (const run of runs) {
            if (!isTerminal(run.status)) continue;
            if (run.output_state === "pending") legacy.pending.add(run.run_epoch);
            else if (run.output_state !== "evicted") legacy.pending.delete(run.run_epoch);
          }
          schedule();
        }, () => {});
      } else schedule();
    };
    const off = source.subscribe(() => { observeLegacy(); this.#notify(); });
    legacy.unsubscribe = () => { off(); clearImmediate(check); };
    const session = binding.childSession;
    const previous: NativeBinding = { ...binding, steer: async message => {
      delivering++;
      const id = message.customType === "larva-subagent-result" && message.details.callback_id;
      if (session && typeof id === "string") this.barrier.register("larva-subagent-result", id);
      try {
        await binding.steer(message);
        if (session && typeof id === "string") this.barrier.delivery(id, "delivered");
      } catch (error) {
        if (session && typeof id === "string") this.barrier.delivery(id, "failed");
        throw error;
      } finally {
        if (typeof id === "string") legacy.pending.delete(id);
        delivering--; schedule();
      }
    } };
    if (!session) source.rebind(previous);
    else {
      // New uplinks must reach the candidate before the legacy settlement
      // filter. A parked legacy settlement can still be released by its driver.
      type Transform = Parameters<FrameBridge["configure"]>[0];
      let older: Transform = frame => [frame];
      source.rebind({ ...previous, childSession: { ...session, bridge: {
        configure: transform => { older = transform; }, emit: frames => session.bridge.emit(frames),
      } } });
      this.barrier.bind({
        configure: transform => {
          session.bridge.configure(frame => {
            const frames = transform(frame).flatMap(record => {
              if (!(abnormalSettlement in record)) return older(record);
              // The old filter only recognizes aborts as abnormal. Clear its
              // parked state without misreporting an assistant error as abort.
              older({ ...record, aborted: true });
              return [record];
            });
            if (!fleet.legacy && frames.some(record => record.type === "agent_settled")) older = next => [next];
            return frames;
          });
        },
        emit: frames => session.bridge.emit(frames.flatMap(older)),
      }, () => session.branch(), () => session.activePersona(), session);
    }
    observeLegacy();
  }
  rebind(binding: NativeBinding) {
    const fleet = this.#fleet;
    if (fleet.sessionKey !== undefined && fleet.sessionKey !== binding.sessionKey) {
      fleet.legacy?.pending?.clear(); // Old-session callbacks are no longer deliverable.
      fleet.profile = "default"; fleet.map = undefined; ++fleet.generation; ++fleet.sessionEpoch;
      this.barrier.retire();
      for (const run of fleet.active.values()) if (run.parent === fleet.sessionKey) {
        run.parent = undefined;
        this.#abort(run, "Parent session changed.");
      }
    }
    fleet.sessionKey = binding.sessionKey;
    fleet.binding = binding; fleet.reloading = false;
    const session = binding.childSession;
    if (fleet.legacy) this.#bindLegacy(fleet.legacy, binding);
    else if (session) this.barrier.bind(session.bridge, () => session.branch(), () => session.activePersona(), session);
    this.#deliver();
  }
  /** Observe lifecycle and batched live updates without resetting child deadlines. */
  subscribe(onChange: () => void) {
    const { observers } = this.#fleet;
    observers.add(onChange);
    return () => observers.delete(onChange);
  }
  #notify() {
    clearTimeout(this.#fleet.telemetryTimer);
    this.#fleet.telemetryTimer = undefined;
    for (const f of [...this.#fleet.observers]) { try { f(); } catch { /* observers do not own the transition */ } }
  }
  #touch(s: RunSnapshot) {
    s.updated_at = now();
    this.#fleet.activity.set(s, ++this.#fleet.sequence);
  }
  #deliver() {
    const fleet = this.#fleet;
    for (const [id, { key, message }] of fleet.callbacks) {
      if (fleet.reloading) return;
      fleet.callbacks.delete(id); // Commit to this binding before invoking external code.
      const epoch = fleet.sessionEpoch;
      const settle = (state: "delivered" | "failed" | "stale") => {
        this.barrier.delivery(id, epoch === fleet.sessionEpoch ? state : "stale", message.customType);
      };
      if (!fleet.binding || fleet.binding.sessionKey !== key) { settle("stale"); continue; }
      try { void Promise.resolve(fleet.binding.steer({ ...message, details: { ...message.details, callback_id: id } }))
        .then(() => settle("delivered"), () => settle("failed")); }
      catch { settle("failed"); }
    }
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
        const saved: unknown = JSON.parse(await readRegularText(path, { maxBytes: launchProfileBytes, flags: constants.O_NOFOLLOW }));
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
    if (ctx.surface === "pi" && this.#env.LARVA_PI_LAUNCHED === "1") this.barrier.register("larva-subagent-result", epoch);
    try {
      checkAdmission();
      keys(input, ["persona_id", "task", "task_id", "cwd", "no_progress_timeout_ms", "stall_alert_ms",
        ...(ctx.surface === "mcp" ? ["parent_persona_id", "wait_for_completion"] : [])]);
      if (!isValidPersonaId(input.persona_id) || typeof input.task !== "string" || !input.task.trim()
          || (input.cwd !== undefined && (typeof input.cwd !== "string" || !isAbsolute(input.cwd) || input.cwd.includes("\0")))
          || (input.parent_persona_id !== undefined && !isValidPersonaId(input.parent_persona_id))
          || (input.wait_for_completion !== undefined && typeof input.wait_for_completion !== "boolean")) bad("Invalid spawn input.");
      if (!fitsPrompt(input.task)) bad("Task exceeds the child RPC prompt byte limit.");
      resolveWatchdogTimeouts(input, { stall_alert_ms: 0 });
      if (input.task_id !== undefined) this.#taskSyntax(input.task_id);
      const { cwd, taskId } = await Promise.race([workspace(this.home, input, ctx), interrupted.promise]);
      checkAdmission();
      const home = await canonicalPath(this.home);
      const root = getLarvaHomePaths(home).sessions;
      const chain = await lineage(this.#env, root, ctx.selfTaskId ?? this.#env.LARVA_PI_TASK_ID);
      const config = await loadLarvaConfig(this.home, async p => await entryExists(p) ? readBoundedRegularText(p) : undefined);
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
      const legacyRuns = fleet.legacy?.source.captureFleet() ?? [];
      if (chain.ancestors.includes(id) || fleet.active.has(id) || legacyRuns.some(run => run.task_id === id)) {
        throw new LarvaError("LARVA_SESSION_BUSY", "Session is already owned.");
      }
      if (fleet.closing || fleet.active.size + legacyRuns.length >= (config.subagent.max_active_runs ?? Infinity)) throw new LarvaError("LARVA_CHILD_START_FAILED", "Supervisor cannot admit another child.");
      const started_at = now();
      const run: Run = { s: { task_id: id, run_epoch: epoch, cwd, started_at, updated_at: started_at, persona_id: spec.id,
        phase: "starting", status: "running", output_state: "pending", thinking: spec.thinking,
        task_preview: Array.from(input.task.replace(/\s+/g, " ").trim().slice(0, 280)).slice(0, 140).join(""),
        active_tool: null, live_thinking: false, live_assistant_preview: "", tool_snapshots: [], tool_call_count: 0 },
        activeTools: new Map(), accepted: Promise.withResolvers(), cleaned: Promise.withResolvers(),
        prompted: false, prompt: input.task, parent: parentSession, sessionEpoch };
      owned = run;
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
      this.barrier.delivery(epoch, "suppressed");
      if (owned) throw e; // #drive records reserved startup failures before notifying observers.
      const failure = this.#recordStartupFailure(epoch, typeof input?.persona_id === "string" ? input.persona_id : "", e);
      this.#notify();
      throw failure;
    } finally { abort?.[Symbol.dispose](); }
  }

  #interaction(s: RunSnapshot, direction: SubagentInteraction["direction"], kind: SubagentInteraction["kind"],
      redacted: string, created_at: string, uplink_id?: string) {
    const entries = s.interactions ?? [];
    s.interactions = [...entries.slice(-24), { id: randomUUID(), direction, kind,
      message: Array.from(redacted.slice(0, 1200)).slice(0, 600).join(""), created_at, ...(uplink_id && { uplink_id }) }];
  }

  #uplink(run: Run, mode: "ask" | "report", uplink_id: string, raw: string) {
    const { s } = run, message = redactCredentials(raw), created_at = now();
    this.#interaction(s, "child_to_parent", mode, message, created_at, uplink_id);
    if (mode === "ask") {
      clearTimers(run); clearLive(run);
      s.status = s.phase = "awaiting_input";
      s.pending_input = { uplink_id, message, created_at };
    }
    if (run.parent !== undefined) {
      const id = randomUUID();
      this.#fleet.callbacks.set(id, { key: run.parent, message: { customType: "larva-subagent-uplink",
        details: { task_id: s.task_id, run_epoch: s.run_epoch, persona_id: s.persona_id, mode, uplink_id, message, created_at } } });
      this.#deliver();
    }
    this.#touch(s); this.#notify();
  }

  #resume(run: Run) {
    if (run.s.status !== "awaiting_input") return;
    run.s.pending_input = null;
    run.s.status = "running";
    run.progress?.();
  }

  async #completion(run: Run, previous?: string, signal?: AbortSignal) {
    let result: ReturnType<typeof completionOutput>;
    await this.#observe(() => (result = completionOutput(run.s, previous)) !== undefined, undefined, signal);
    return result!;
  }

  async send(input: McpSubagentSendToolInput, surface: "pi" | "mcp" = "mcp", signal?: AbortSignal): Promise<McpSubagentSendToolOutput> {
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
      if (!known && this.#fleet.legacy) {
        const s = (await this.status({ task_id })).runs[0];
        if (s && !isTerminal(s.status)) {
          throw new LarvaError("LARVA_TOOL_DENIED", "Legacy pre-reload runs do not support larva_subagent_send.");
        }
        throw new LarvaError("LARVA_SESSION_NOT_ACTIVE", "Child session is not active.");
      }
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
    let lease: Lease | undefined, box: Awaited<ReturnType<typeof capsule.createCapsule>> | undefined, manifest: string | undefined;
    let accepted = false, failure: unknown;
    const check = () => { if (run.abort) throw run.abort; };
    const times = resolveWatchdogTimeouts(input, config.subagent);
    const telemetry = (frame: Record<string, unknown>) => {
      if (frame.type === "agent_start") {
        if (run.inFlight) run.inFlight.pause = undefined;
        this.#resume(run);
      }
      if (s.status !== "running") return;
      if (frame.type === "larva_child_paused" || frame.type === "larva_child_uplink") {
        const { uplink_id, message } = frame;
        if ((frame.type === "larva_child_uplink" && frame.mode !== "report") || typeof uplink_id !== "string" || !uplink_id || Buffer.byteLength(uplink_id) > 256 || typeof message !== "string" || !message.isWellFormed()
          || !message.length || [...message].length > 16_000) throw new LarvaError("LARVA_CHILD_PROTOCOL_FAILED", "Invalid child uplink.");
        if (frame.type === "larva_child_paused" && run.inFlight) run.inFlight.pause = () => this.#uplink(run, "ask", uplink_id, message);
        else this.#uplink(run, frame.type === "larva_child_paused" ? "ask" : "report", uplink_id, message);
        return;
      }
      if (!applyTelemetry(run, frame)) return;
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
      if (times.stall_alert_ms) run.stall = setTimeout(() => {
        s.phase = "stall_suspected"; this.#touch(s);
        if (run.parent !== undefined && fleet.binding?.sessionKey === run.parent && !fleet.reloading) {
          const { task_id, run_epoch, persona_id, phase, status, updated_at } = s;
          fleet.callbacks.set(randomUUID(), { key: run.parent, message: { customType: "larva-subagent-alert",
            details: { task_id, run_epoch, persona_id, phase, status, updated_at } } });
          this.#deliver();
        }
        this.#notify();
      }, times.stall_alert_ms);
      run.watchdog = setTimeout(() => this.#abort(run, "Child exceeded its no-progress timeout."), times.no_progress_timeout_ms);
      if (phaseChanged) this.#notify();
    };
    try {
      lease = await this.#leases.acquire(id);
      if (input.task_id !== undefined) {
        const h = await readSessionHeader(this.home, id);
        if (await directory(h.cwd, "LARVA_CHILD_START_FAILED") !== s.cwd) throw new LarvaError("LARVA_SESSION_INVALID", "Session changed during admission.");
      }
      check();
      const installation = await discoverPiInstallation(this.#env);
      let generation = fleet.generation;
      let routing = await this.#routing(home);
      let route = resolveModelRoute(spec.model, routing.map);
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
      const rpc = run.rpc = launchChild({ piScript: installation.path,
        extension: this.#opts.extension ?? fileURLToPath(new URL("./pi-extension.js", import.meta.url)),
        preload: this.#opts.preload ?? fileURLToPath(new URL("./child-rpc-preload.mjs", import.meta.url)), extensionSources: box.extension_sources,
        env: { ...this.#env, LARVA_PI_TASK_ID: id, LARVA_PI_MODEL_MAP_PROFILE: routing.profile }, home, basePiAgentDir,
        capsule: box.root, capsuleToken: box.spawn_token, agentDir: box.agent_dir, cwd: s.cwd,
        taskId: id, depth: chain.depth + 1, ancestors: chain.ancestors, persona: spec.id, route, thinking: spec.thinking }, progress, telemetry);
      if (rpc.pid === undefined) throw new LarvaError("LARVA_CHILD_START_FAILED", "Child did not start.");
      const child = await captureProcessIdentity(rpc.pid);
      await lease.markRunning(child ?? rpc.pid);
      if (manifest) await capsule.writeMetadata(manifest, { capsule_root: box.root, ...(child ?? { pid: rpc.pid }) });
      check();
      if (input.task_id !== undefined) await rpc.resume(id);
      await rpc.configureSteering();
      for (;;) {
        check();
        if (generation !== fleet.generation) {
          generation = fleet.generation;
          routing = await this.#routing(home);
          route = resolveModelRoute(spec.model, routing.map);
          await rpc.setRoute(route, spec.thinking);
        }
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
            if (box && rpc && stopping && (failure || run.abort)) await terminateDescendants(home, box.root, rpc, stopping);
            if (stopping && !await stopping && !rpc?.exited) throw new Error("Unconfirmed child exit.");
            if (box && !(await capsule.inspectCapsule(home, box.root, rpc?.pid, "live"))?.all_exited) throw new Error("Unconfirmed capsule exit.");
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
    run.s.pending_input = null;
    this.#fleet.publications.add(run.s.run_epoch);
    this.#fleet.outbox.retain(run.s, run.prompt); this.#notify();
  }
  async #publish(run: Run, text: string | undefined) {
    const fleet = this.#fleet, epoch = run.s.run_epoch;
    try {
      let output: OutputSnapshot;
      try {
        if (text === undefined) throw new Error();
        output = await (this.#opts.writeOutput ?? writeOutputSnapshot)(this.home, text);
      } catch { output = { output_state: "delivery_failed", output_diagnostic: { code: "LARVA_STORE_WRITE_FAILED", message: "Could not deliver child output." } }; }
      fleet.outbox.publish(run.s, output); this.#notify();
      if (run.parent !== undefined) {
        await run.cleaned.promise;
        if (fleet.closing || run.parent === undefined || run.sessionEpoch !== fleet.sessionEpoch) {
          this.barrier.delivery(epoch, "stale"); return;
        }
        fleet.callbacks.set(epoch, { key: run.parent, message: { customType: "larva-subagent-result",
          details: terminalOutput(run.s, output) } });
        this.#deliver();
      }
    } finally { fleet.publications.delete(epoch); this.#notify(); }
  }
  #abort(run: Run, reason: string) {
    if (run.abort) return;
    run.abort = cancelled(reason);
    void run.rpc?.stop(true);
    if (isTerminal(run.s.status)) return; // Execution settled; only interrupt output/ownership cleanup.
    clearTimers(run); run.s.pending_input = null; run.s.status = run.s.phase = "cancelling"; this.#touch(run.s);
    this.#notify();
  }
  #lookup(id: string) { return this.#fleet.active.get(id)?.s ?? this.#fleet.outbox.lookup(id); }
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
    const s = this.#fleet.active.get(taskId)?.s;
    const local = s?.run_epoch === epoch ? s : this.#fleet.outbox.lookup(taskId, epoch);
    const row = local ?? await this.#fleet.legacy?.source.pinned(taskId, epoch);
    return row && "status" in row ? structuredClone(row) : row ?? { task_id: taskId, run_epoch: epoch, output_state: "evicted" };
  }
  readRunTextSlice = async (query: RunTextSliceQuery): Promise<RunTextSliceResult & { source_version?: string }> => {
    const unavailable = { state: "unavailable" } as const;
    try {
      const { task_id, run_epoch, source } = query;
      if (source === "output" && (query.offset ?? 0) > 0 && query.source_version === undefined) return unavailable;
      const exists = await this.#admitExactHandle(task_id);
      const active = this.#fleet.active.get(task_id);
      const local = active && (run_epoch === undefined || active.s.run_epoch === run_epoch) ? active : undefined;
      let snapshot = local?.s ?? this.#fleet.outbox.lookup(task_id, run_epoch);
      const legacy = this.#fleet.legacy?.source;
      if (!snapshot && legacy) {
        if (source === "output") {
          // Page retained output through the current version checks even if its driver predates them.
          const row = run_epoch === undefined ? (await legacy.status({ task_id })).runs[0] : await legacy.pinned(task_id, run_epoch);
          if (row && "status" in row) snapshot = row;
        } else if (source === "prompt" && run_epoch !== undefined) {
          const page = await legacy.readRunTextSlice(query);
          if (page.state === "ok") return page;
        }
      }
      if (source === "prompt") {
        if (snapshot) {
          const text = local?.prompt ?? this.#fleet.outbox.prompt(snapshot.run_epoch);
          return text === undefined ? unavailable : versionedMemorySlice(text, snapshot.run_epoch, query);
        }
        if (run_epoch === undefined && exists && await this.#leases.diskLockState(task_id) === "unlocked") {
          const page = await diskPrompt(this.home, query);
          if (page && await this.#leases.diskLockState(task_id) === "unlocked") return page;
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
  async #observe(done: () => boolean, deadline?: number, signal?: AbortSignal, onProgress?: () => void) {
    if (signal?.aborted) throw cancelled("Subagent wait was aborted.");
    if (done() || (deadline !== undefined && deadline <= performance.now())) return;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const result = Promise.withResolvers<void>();
    const finish = (error?: LarvaError) => {
      if (settled) return;
      settled = true;
      if (error) result.reject(error); else result.resolve();
    };
    const notify = () => {
      if (settled) return;
      if (deadline !== undefined && deadline <= performance.now()) { finish(); return; }
      if (done()) { finish(); return; }
      try { onProgress?.(); } catch { /* observers do not own the wait */ }
    };
    const unsubscribe = this.subscribe(notify);
    const abort = signal && addAbortListener(signal, () => finish(cancelled("Subagent wait was aborted.")));
    if (deadline !== undefined) timer = setTimeout(finish, Math.max(0, deadline - performance.now()));
    try {
      if (onProgress) notify();
      await result.promise;
    } finally { clearTimeout(timer); unsubscribe(); abort?.[Symbol.dispose](); }
  }
  wait(input: SubagentWaitToolInput, surface?: "mcp", signal?: AbortSignal): Promise<McpSubagentWaitOutput>;
  wait(input: SubagentWaitToolInput, surface: "pi", signal?: AbortSignal, onProgress?: (runs: RunSnapshot[]) => void): Promise<SubagentWaitOutput>;
  async wait(input: SubagentWaitToolInput, surface: "mcp" | "pi" = "mcp", signal?: AbortSignal, onProgress?: (runs: RunSnapshot[]) => void) {
    const start = performance.now();
    keys(input, ["task_ids", "return_when", "timeout_ms"]); this.#ids(input.task_ids);
    const { return_when: mode = "all", timeout_ms: timeout = 10000 } = input;
    if (!["all", "any", "first_error"].includes(mode) || !Number.isInteger(timeout) || timeout < 0 || timeout > 86400000) bad("Invalid wait condition or timeout.");
    const local = input.task_ids.map(id => this.#lookup(id));
    const legacyIds = input.task_ids.filter((_, index) => !local[index]);
    const legacy = this.#fleet.legacy?.source;
    if (legacyIds.length && !legacy) return bad("No observed run for requested task_id.");
    const waitLegacy = legacy && (async (query: SubagentWaitToolInput, stop?: AbortSignal, update?: (rows: RunSnapshot[]) => void) => {
      try {
        const result = surface === "pi" ? await legacy.wait(query, "pi", stop, update && (rows => update(structuredClone(rows))))
          : await legacy.wait(query, "mcp", stop);
        return { ...result, runs: structuredClone(result.runs) };
      }
      catch (error) {
        // The baseline predates cross-epoch LarvaError branding. These are
        // the wait errors issued by the known, same-process legacy driver.
        if (isRecord(error) && error.code === "LARVA_BAD_INPUT") bad("No observed run for requested task_id.");
        if (stop?.aborted) throw cancelled("Subagent wait was aborted.");
        throw error;
      }
    });
    const legacyRows = new Map<string, RunSnapshot>();
    const updateLegacy = (rows: RunSnapshot[]) => { for (const row of rows) legacyRows.set(row.task_id, row); };
    const mixed = waitLegacy && legacyIds.length ? waitLegacy : undefined;
    if (mixed) updateLegacy((await mixed({ task_ids: legacyIds, timeout_ms: 0 }, signal)).runs);
    const bound = () => input.task_ids.map((id, index) => local[index] ?? legacyRows.get(id)!);
    const matches = (s: RunSnapshot) => waitStatusMatches(s.status, mode);
    let captured: RunSnapshot[] | undefined;
    const deadline = start + timeout;
    const controller = mixed && new AbortController();
    const stop = controller ? signal ? AbortSignal.any([signal, controller.signal]) : controller.signal : signal;
    const observe = this.#observe(() => {
      const runs = bound(), done = (s: RunSnapshot) => matches(s) && (surface === "pi" || s.output_state !== "pending");
      if (!runs.some(s => s.status === "awaiting_input") && !(mode === "all" ? runs.every(done) : runs.some(done))) return false;
      captured = structuredClone(runs); return true;
    }, deadline, stop, surface === "pi" && timeout !== 0 && onProgress ? () => onProgress(structuredClone(bound())) : undefined);
    try {
      const remaining = Math.floor(deadline - performance.now());
      if (mixed && !captured && remaining > 0) {
        const refreshed = (rows: RunSnapshot[]) => { updateLegacy(rows); this.#notify(); };
        const watcher = mixed({ task_ids: legacyIds, return_when: mode, timeout_ms: remaining }, stop, refreshed)
          .then(({ runs }) => { refreshed(runs); return observe; });
        await Promise.race([observe, watcher]);
      } else await observe;
    } finally { controller?.abort(); }
    const runs = captured ?? structuredClone(bound());
    const ready = mode === "all" ? runs.every(matches) : runs.some(matches);
    const paused = runs.some(s => s.status === "awaiting_input");
    const result = { runs, ready, timed_out: !captured, ...(paused && { awaiting_input: true }) };
    return surface === "pi" ? result : mcpWaitOutput(result);
  }
  async cancel(input: SubagentCancelToolInput): Promise<SubagentCancelOutput> {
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
      if (!s) {
        const legacy = this.#fleet.legacy?.source;
        if (!legacy) return { task_id, outcome: "not_found" as const };
        const { results } = await legacy.cancel({ task_ids: [task_id], reason: input.reason,
          ...(epoch !== undefined && { expected_run_epochs: [{ task_id, run_epoch: epoch }] }) });
        return results[0];
      }
      if (!run || (epoch !== undefined && epoch !== s.run_epoch)) return { task_id, outcome: "already_terminal" as const };
      const terminal = isTerminal(s.status);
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
      if (this.#fleet.legacy) {
        try {
          const result = await this.#fleet.legacy.source.status(input);
          return { ...result, runs: structuredClone(result.runs) };
        }
        catch (error) {
          if (!isRecord(error) || error.code !== "LARVA_SESSION_NOT_FOUND") throw error;
          throw new LarvaError("LARVA_SESSION_NOT_FOUND", "Session transcript is missing.");
        }
      }
      if (!exists) throw new LarvaError("LARVA_SESSION_NOT_FOUND", "Session transcript is missing.");
      return { runs: [], startup_failures: [], disk_sessions: [await readDiskSession(this.home, input.task_id, this.#leases)] };
    }
    const { scope = "recent", limit = 10 } = input;
    if (!["recent", "active", "disk"].includes(scope) || !Number.isInteger(limit) || limit < 1 || limit > 25) bad("Invalid status scope or limit.");
    if (scope === "disk") return { runs: [], startup_failures: [], disk_sessions: (await scanDiskSessions(this.home, this.#leases)).slice(0, limit) };
    const { active: owned, activity, outbox, failures } = this.#fleet;
    const active = [...owned.values()].map(r => r.s);
    const runs = scope === "active" ? active : [...new Set([...active, ...outbox.recent()])];
    const legacy = this.#fleet.legacy?.source;
    const previous = legacy && await legacy.status(input);
    const sorted = previous ? [...runs, ...previous.runs].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      : runs.sort((a, b) => (activity.get(b) ?? 0) - (activity.get(a) ?? 0));
    const startup = previous ? [...failures, ...previous.startup_failures].sort((a, b) => b.updated_at.localeCompare(a.updated_at)) : failures;
    return { runs: structuredClone(sorted.slice(0, limit)), startup_failures: structuredClone(startup.slice(0, limit)) };
  }

  liveCounts() {
    const legacy = this.#fleet.legacy?.source.liveCounts();
    const counts = { running: legacy?.running ?? 0, awaiting_input: legacy?.awaiting_input ?? 0, cancelling: legacy?.cancelling ?? 0 };
    for (const { s } of this.#fleet.active.values()) {
      if (s.status === "running" || s.status === "accepted") counts.running++;
      else if (s.status === "awaiting_input" || s.status === "cancelling") counts[s.status]++;
    }
    return counts;
  }

  /** Capture the fleet BEFORE the parent's asynchronous route transaction, then commit only on parent success. */
  captureFleet(): RunEpochGuard[] {
    return [...[...this.#fleet.active.values()].map(({ s }) => ({ task_id: s.task_id, run_epoch: s.run_epoch })),
      ...(this.#fleet.legacy?.source.captureFleet() ?? [])];
  }
  /** Omit the map to use disk routing; explicitly pass undefined to pin its absence. */
  async commitProfile(profile: string, fleet = this.captureFleet(), ...committedMap: [map?: ModelMapDoc]): Promise<(RunEpochGuard & { state: FleetOutcome })[]> {
    if (profile !== "default" && !isValidProfileName(profile)) bad("Invalid profile name.");
    const [map] = committedMap;
    this.#fleet.map = map ? structuredClone(map) : committedMap.length ? null : undefined;
    this.#fleet.profile = profile;
    ++this.#fleet.generation;
    const legacy = this.#fleet.legacy?.source;
    const priorEpochs = new Set(legacy?.captureFleet().map(run => run.run_epoch));
    const previous = legacy?.commitProfile(profile, fleet.filter(run => priorEpochs.has(run.run_epoch)), ...committedMap);
    const outcomes = Promise.all(fleet.map(async ({ task_id, run_epoch }) => {
      if (previous && priorEpochs.has(run_epoch)) return (await previous).find(run => run.run_epoch === run_epoch)!;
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
    const [, results] = await Promise.all([previous, outcomes]);
    return results;
  }
  /** EOF/signals are handled by the transport. Never terminate the host from a tool call. */
  async shutdown(): Promise<{ settled: boolean }> {
    this.#fleet.closing = true;
    const owned = [...this.#fleet.active.values()];
    const cleanup = owned.map(async run => {
      const wasClosingNormally = run.s.status === "success" && !run.abort;
      this.#abort(run, "Supervisor shutdown.");
      const confirmed = await (run.reconcile?.() ?? run.cleaned.promise);
      // A normal cleanup already in flight may have skipped descendant termination.
      // Join it before requesting one forced reconciliation; do not race lease retirement.
      return confirmed || (wasClosingNormally && (await run.reconcile?.() ?? false));
    });
    const legacy = this.#fleet.legacy;
    legacy?.unsubscribe?.();
    const settled = (await Promise.all([...cleanup, legacy?.source.shutdown().then(result => result.settled) ?? true])).every(Boolean);
    return { settled };
  }
}

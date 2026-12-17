import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../core/predicates.ts";
import type { ParentUplinkMode, PiCallbackSettlement, PiSelectedBranch, RunSnapshot } from "../core/types.ts";

export type CallbackKind = "larva-subagent-result" | "larva-subagent-alert" | "larva-subagent-uplink";
export const PARENT_UPLINK_STATUS_KEY = "larva:parent-uplink";
type Frame = Record<string, unknown>;
export type FrameBridge = {
  configure(transform: (frame: Frame) => readonly Frame[]): void;
  emit(frames: readonly Frame[]): void;
};
type UplinkBody = { uplink_id: string; message: string };

/** Shared admission at both ends of the child RPC frame. */
export function parentUplinkBody({ uplink_id, message }: Frame): UplinkBody | undefined {
  if (typeof uplink_id !== "string" || !uplink_id || uplink_id.length > 256 || !uplink_id.isWellFormed()
      || Buffer.byteLength(uplink_id) > 256 || typeof message !== "string" || !message || message.length > 32_000
      || !message.isWellFormed() || [...message].length > 16_000) return;
  return { uplink_id, message };
}
type Continuation = { isIdle(): boolean; triggerTurn(): void | Promise<void> };
type CallbackHooks = {
  pending(): boolean;
  takeWake(): boolean;
  settle(outcome: PiCallbackSettlement, branch: PiSelectedBranch): void;
  resumed(boundary?: "agent_start"): void;
};

export function isActionableUplink<T extends { customType?: unknown; details?: unknown }>(message: T): message is T & {
  customType: "larva-subagent-uplink"; details: Frame & { mode: "ask" | "notify" };
} {
  return message.customType === "larva-subagent-uplink" && isRecord(message.details)
    && (message.details.mode === "ask" || message.details.mode === "notify");
}

function parentStatus(raw: unknown): ({ mode: ParentUplinkMode } & UplinkBody) | undefined {
  if (typeof raw !== "string") return;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return; }
  if (!isRecord(parsed)) return;
  const { mode } = parsed;
  if (mode !== "report" && mode !== "notify" && mode !== "ask") return;
  const body = parentUplinkBody(parsed);
  if (body) return { mode, ...body };
}

export function equivalentWaitRow(run: RunSnapshot, row: unknown): boolean {
  if (!isRecord(row) || row.task_id !== run.task_id || row.run_epoch !== run.run_epoch || row.status !== run.status
      || row.output_state !== run.output_state || !isDeepStrictEqual(row.error, run.error)) return false;
  switch (run.output_state) {
    case "inline": return typeof run.result_text === "string" && row.result_text === run.result_text;
    case "artifactized": return run.full_output_artifact !== undefined && isDeepStrictEqual(row.full_output_artifact, run.full_output_artifact);
    case "delivery_failed": return run.output_diagnostic !== undefined && isDeepStrictEqual(row.output_diagnostic, run.output_diagnostic);
    default: return false;
  }
}

// A native callback can carry its exact text as a string or one text block.
export function callbackText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length !== 1) return;
  const [part] = content;
  if (isRecord(part) && part.type === "text" && typeof part.text === "string"
      && !("toolResult" in part || "functionResponse" in part)) return part.text;
}

function visibleWaitRows(content: unknown): unknown[] | undefined {
  // The tool emits one complete JSON result in model-facing content. Details,
  // UI updates and a clipped/invalid JSON preview cannot testify to delivery.
  if (!Array.isArray(content) || content.length !== 1 || !isRecord(content[0]) || content[0].type !== "text"
      || typeof content[0].text !== "string") return;
  let data: unknown;
  try { data = JSON.parse(content[0].text); } catch { return; }
  if (isRecord(data) && typeof data.ready === "boolean" && typeof data.timed_out === "boolean" && Array.isArray(data.runs)) return data.runs;
}

/** Native requests prove source entry -> consuming assistant within one settlement. */
export type CallbackProjection = {
  receipts: ReadonlyMap<string, string>;
  matchesResult(details: Frame, content: unknown): boolean;
};

/** Edits and compaction affect future requests, never an earlier consumption. */
export function branchCallbackEvidence(entries: readonly unknown[], waitIds: ReadonlySet<string>, callbackIds?: ReadonlySet<string>,
    projection?: CallbackProjection) {
  const callbacks = new Map<string, Frame>();
  const waits = new Map<string, { index: number; rows: unknown[] }>();
  type Source = { index: number; content: unknown; id: unknown };
  type CallbackSource = Source & { details: Frame };
  const recorded = new Map<string, CallbackSource>();
  const queuedWaits = new Map<string, Source>();
  const entryIndices = new Map<string, number>();
  const edits = new Map<number, unknown>();
  const consumers = projection && new Set(projection.receipts.values());
  const visible = (row: Source | CallbackSource) => {
    if (!edits.has(row.index)) return true;
    const replacement = edits.get(row.index);
    if (!("details" in row)) return isDeepStrictEqual(replacement, row.content);
    const text = callbackText(row.content);
    return text !== undefined && callbackText(replacement) === text;
  };
  const consumed = (row: Source | CallbackSource, assistant: unknown) => visible(row) && (!projection ||
    (typeof row.id === "string" && typeof assistant === "string" && projection.receipts.get(row.id) === assistant));
  for (const [index, entry] of entries.entries()) {
    if (!isRecord(entry)) continue;
    if (typeof entry.id === "string") entryIndices.set(entry.id, index);
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      const target = entryIndices.get(entry.targetId);
      if (target !== undefined) edits.set(target, isRecord(entry.replacement) ? entry.replacement.content : null);
    } else if (entry.type === "compaction") {
      const first = typeof entry.firstKeptEntryId === "string" ? entryIndices.get(entry.firstKeptEntryId) ?? index : index;
      for (const [id, row] of recorded) if (row.index < first) recorded.delete(id);
      for (const [id, row] of queuedWaits) if (row.index < first) queuedWaits.delete(id);
    } else if (entry.type === "custom_message" && isRecord(entry.details)
        && typeof entry.details.callback_id === "string" && (!callbackIds || callbackIds.has(entry.details.callback_id))
        && (isActionableUplink(entry) || (entry.customType === "larva-subagent-result"
          && (!projection || projection.matchesResult(entry.details, entry.content))))) {
      recorded.set(entry.details.callback_id, { index, id: entry.id, content: entry.content, details: entry.details });
    } else if (entry.type === "message" && isRecord(entry.message)) {
      const { role, stopReason, toolName, toolCallId, content, isError } = entry.message;
      if (role === "toolResult" && toolName === "larva_subagent_wait" && isError === false
          && typeof toolCallId === "string" && waitIds.has(toolCallId)) queuedWaits.set(toolCallId, { index, id: entry.id, content });
      if (role !== "assistant" || typeof stopReason !== "string" || stopReason === "error" || stopReason === "aborted") continue;
      if (consumers && (typeof entry.id !== "string" || !consumers.has(entry.id))) continue;
      for (const [id, row] of recorded) if (consumed(row, entry.id)) callbacks.set(id, row.details);
      for (const [id, row] of queuedWaits) {
        if (!consumed(row, entry.id)) continue;
        const rows = visibleWaitRows(row.content);
        if (rows) waits.set(id, { index: row.index, rows });
        queuedWaits.delete(id);
      }
    }
  }
  for (const [id, row] of recorded) if (!visible(row)) recorded.delete(id);
  return { callbacks, recorded, waits, entryIndices };
}

/** Child-side transport adapter. The Fleet owns obligations, not the transport. */
export function childSettlementBarrier() {
  let continuation: Continuation | undefined;
  let hooks: CallbackHooks | undefined;
  let scheduled = false;
  const uplinkWakes = new Set<string>();
  let parked: Frame | undefined;
  let pendingAsk: UplinkBody | undefined;
  let lastAssistantStopReason: string | undefined;
  let bridge: FrameBridge | undefined;
  let lastHeartbeat = -Infinity;

  function retire() {
    parked = undefined;
    pendingAsk = undefined;
    lastAssistantStopReason = undefined;
    uplinkWakes.clear();
  }

  // The native queue can miss its final drain. Redrive once, without resending
  // the callback. A wake does not count as a consuming assistant settlement.
  function wake() {
    if (scheduled || !continuation || !parked || pendingAsk) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (!parked || pendingAsk || !continuation?.isIdle()) return;
      const terminalWake = hooks?.takeWake();
      if (!terminalWake && !uplinkWakes.size) return;
      uplinkWakes.clear();
      try { void Promise.resolve(continuation.triggerTurn()).catch(() => {}); } catch { /* watchdog still owns an unconfirmed wake */ }
    });
  }

  return {
    get suspended() { return pendingAsk !== undefined; },
    // Keep the existing Fleet barrier method across in-process reloads.
    deliveredAsk(callbackId: string) { uplinkWakes.add(callbackId); wake(); },
    changed() {
      if (parked && !pendingAsk && !hooks?.pending() && !uplinkWakes.size) {
        const frame = parked;
        parked = undefined;
        bridge?.emit([frame]);
      } else wake();
    },
    unbind() { continuation = undefined; },
    retire,
    relayProgress() {
      const time = performance.now();
      if (!bridge || time - lastHeartbeat < 1000) return;
      lastHeartbeat = time;
      bridge.emit([{ type: "larva_descendant_progress" }]);
    },
    bind(next: FrameBridge, branch: PiSelectedBranch, getActivePersona?: () => string | null, idleContinuation?: Continuation, callbacks?: CallbackHooks) {
      bridge = next;
      continuation = idleContinuation;
      hooks = callbacks;
      this.changed();
      next.configure(frame => {
        if (getActivePersona && frame.type === "response" && frame.command === "get_state" && frame.success === true && isRecord(frame.data)) {
          return [{ ...frame, data: { ...frame.data, persona_id: getActivePersona() } }];
        }
        if (frame.type === "agent_start") {
          // Do not release the previous terminal while this new turn is active.
          retire();
          hooks?.resumed("agent_start");
          return [frame];
        }
        if (frame.type === "extension_ui_request" && frame.method === "setStatus" && frame.statusKey === PARENT_UPLINK_STATUS_KEY) {
          const parsed = parentStatus(frame.statusText);
          if (!parsed) return [{ type: "larva_rpc_frame_error", error: { message: "Malformed parent uplink." } }];
          if (parsed.mode !== "ask") return [{ type: "larva_child_uplink", ...parsed }];
          pendingAsk = { uplink_id: parsed.uplink_id, message: parsed.message };
          return [];
        }
        if (frame.type === "turn_start") {
          if (pendingAsk) { pendingAsk = undefined; hooks?.resumed(); }
          lastAssistantStopReason = undefined;
        }
        if ((frame.type === "message_start" || frame.type === "message_end") && isRecord(frame.message)) {
          const { role, details, toolName, isError, stopReason } = frame.message;
          if (role === "custom" && isRecord(details) && typeof details.callback_id === "string") uplinkWakes.delete(details.callback_id);
          if (pendingAsk && (role === "user" || (role === "toolResult" && toolName === "larva_parent" && isError === true))) {
            pendingAsk = undefined;
            hooks?.resumed();
          } else if (frame.type === "message_end" && role === "assistant" && typeof stopReason === "string") lastAssistantStopReason = stopReason;
          return [frame];
        }
        if (frame.type === "agent_end" && Array.isArray(frame.messages)) {
          const assistant = frame.messages.findLast(m => isRecord(m) && m.role === "assistant");
          if (isRecord(assistant) && typeof assistant.stopReason === "string") lastAssistantStopReason = assistant.stopReason;
          return [frame];
        }
        if (hooks?.pending() && frame.type === "extension_error" && frame.extensionPath === "<runtime>" && frame.event === "send_message") {
          retire();
          hooks.settle("abnormal", branch);
          return [{ type: "larva_rpc_frame_error", error: { code: "LARVA_CHILD_PROTOCOL_FAILED", message: "Could not correlate a child callback delivery error." } }];
        }
        if (frame.type !== "agent_settled") return [frame];
        if (frame.aborted === true || lastAssistantStopReason === "error" || lastAssistantStopReason === "aborted") {
          retire();
          hooks?.settle("abnormal", branch);
          return [frame];
        }
        const firstPause = !parked && pendingAsk;
        parked = undefined; // Reconcile without re-emitting the prior parked frame.
        hooks?.settle("normal", branch);
        if (!pendingAsk && !hooks?.pending() && !uplinkWakes.size) return [frame];
        parked = frame;
        wake();
        return firstPause ? [{ type: "larva_child_paused", ...firstPause }] : [];
      });
    },
  };
}

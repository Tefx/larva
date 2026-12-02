import { isRecord } from "../core/predicates.ts";

export type CallbackKind = "larva-subagent-result" | "larva-subagent-alert" | "larva-subagent-uplink";
export type CallbackDelivery = "pending" | "delivered" | "failed" | "suppressed" | "stale";
export const PARENT_UPLINK_STATUS_KEY = "larva:parent-uplink";
// Internal to in-process bridge composition; never added to the JSON wire.
export const abnormalSettlement = Symbol.for("pi-larva.abnormal-settlement.v1");
type Frame = Record<string, unknown>;
export type FrameBridge = {
  configure(transform: (frame: Frame) => readonly Frame[]): void;
  emit(frames: readonly Frame[]): void;
};
type PendingAsk = { uplink_id: string; message: string };

function parentStatus(raw: unknown): ({ mode: "report" | "ask" } & PendingAsk) | undefined {
  if (typeof raw !== "string") return;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return; }
  if (!isRecord(parsed)) return undefined;
  const { mode, uplink_id, message } = parsed;
  if ((mode !== "report" && mode !== "ask") || typeof uplink_id !== "string" || !uplink_id
      || typeof message !== "string" || !message) {
    return undefined;
  }
  return { mode, uplink_id, message };
}

/** Child-side adapter. Supply Pi's current branch, not the whole (possibly forked) transcript. */
export function childSettlementBarrier() {
  const pending = new Map<string, "reserved" | "queued" | "redriven">();
  let continuation: { isIdle(): boolean; triggerTurn(): void | Promise<void> } | undefined;
  let scheduled = false;
  let nonterminalWake: string | undefined;
  let parked: Frame | undefined;
  let pendingAsk: PendingAsk | undefined;
  let lastAssistantStopReason: string | undefined;
  let bridge: FrameBridge | undefined;
  let branch: () => readonly unknown[] = () => [];
  let lastHeartbeat = -Infinity;

  function clearTurnState() {
    parked = undefined;
    pendingAsk = undefined;
    lastAssistantStopReason = undefined;
    nonterminalWake = undefined;
  }

  function release() {
    if (parked === undefined || pendingAsk || pending.size) return;
    const frame = parked;
    parked = undefined;
    bridge?.emit([frame]);
  }

  // A late steer can land after Pi's last queue drain. Wake the idle agent once,
  // without resending the callback. A successful wake is not proof of consumption.
  function wake() {
    if (scheduled || !continuation || parked === undefined) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (parked === undefined || !continuation?.isIdle()) return;
      const queued = [...pending].filter(([, state]) => state === "queued");
      if (!queued.length && !nonterminalWake) return;
      for (const [id] of queued) pending.set(id, "redriven");
      nonterminalWake = undefined;
      // Failure of a wake is not evidence that delivery of the original steer failed.
      try { void Promise.resolve(continuation.triggerTurn()).catch(() => {}); } catch { /* retain obligations */ }
    });
  }

  return {
    /** Reserve before asynchronous child admission, so an intervening agent_settled cannot escape. */
    register(kind: CallbackKind, callbackId: string) {
      if (kind === "larva-subagent-result") pending.set(callbackId, "reserved");
    },
    delivery(callbackId: string, state: CallbackDelivery, kind: CallbackKind = "larva-subagent-result") {
      if (kind !== "larva-subagent-result") {
        if (state === "delivered") { nonterminalWake = callbackId; wake(); }
        return;
      }
      if (state === "delivered" && pending.get(callbackId) === "reserved") { pending.set(callbackId, "queued"); wake(); }
      if (state === "failed" || state === "suppressed" || state === "stale") {
        pending.delete(callbackId);
        release();
      }
    },
    unbind() { continuation = undefined; },
    retire() { pending.clear(); clearTurnState(); },
    relayProgress() {
      const time = performance.now();
      if (!bridge || time - lastHeartbeat < 1000) return;
      lastHeartbeat = time;
      bridge.emit([{ type: "larva_descendant_progress" }]);
    },
    bind(next: FrameBridge, getBranch: () => readonly unknown[], getActivePersona?: () => string | null, idleContinuation?: typeof continuation) {
      bridge = next;
      continuation = idleContinuation;
      wake();
      branch = getBranch;
      next.configure(frame => {
        if (getActivePersona && frame.type === "response" && frame.command === "get_state" && frame.success === true && isRecord(frame.data)) {
          return [{ ...frame, data: { ...frame.data, persona_id: getActivePersona() } }];
        }
        if (frame.type === "agent_start") {
          clearTurnState();
          return [frame];
        }
        if (frame.type === "extension_ui_request" && frame.method === "setStatus" && frame.statusKey === PARENT_UPLINK_STATUS_KEY) {
          const parsed = parentStatus(frame.statusText);
          if (!parsed) return [{ type: "larva_rpc_frame_error", error: { message: "Malformed parent uplink." } }];
          if (parsed.mode === "report") return [{ type: "larva_child_uplink", ...parsed }];
          pendingAsk = { uplink_id: parsed.uplink_id, message: parsed.message };
          return [];
        }
        if (frame.type === "turn_start") pendingAsk = undefined; // Another turn superseded the terminating tool batch.
        if ((frame.type === "message_start" || frame.type === "message_end") && isRecord(frame.message)) {
          if (frame.message.role === "custom" && isRecord(frame.message.details) && frame.message.details.callback_id === nonterminalWake) nonterminalWake = undefined;
          if (frame.message.role === "user" || (frame.message.role === "toolResult" && frame.message.toolName === "larva_parent" && frame.message.isError === true)) pendingAsk = undefined;
          else if (frame.type === "message_end" && frame.message.role === "assistant" && typeof frame.message.stopReason === "string") {
            lastAssistantStopReason = frame.message.stopReason;
          }
          return [frame];
        }
        if (frame.type === "agent_end" && Array.isArray(frame.messages)) {
          const assistant = frame.messages.findLast(m => isRecord(m) && m.role === "assistant");
          if (isRecord(assistant) && typeof assistant.stopReason === "string") {
            lastAssistantStopReason = assistant.stopReason;
          }
          return [frame];
        }
        if (pending.size && frame.type === "extension_error" && frame.extensionPath === "<runtime>" && frame.event === "send_message") {
          pending.clear();
          clearTurnState();
          return [{ type: "larva_rpc_frame_error", error: { code: "LARVA_CHILD_PROTOCOL_FAILED", message: "Could not correlate a child callback delivery error." } }];
        }
        if (frame.type !== "agent_settled") return [frame];
        if (frame.aborted === true || lastAssistantStopReason === "error" || lastAssistantStopReason === "aborted") {
          pending.clear();
          clearTurnState();
          return [Object.defineProperty({ ...frame }, abnormalSettlement, { value: true })];
        }
        if (!pendingAsk && !pending.size) { parked = undefined; return [frame]; }
        // Only serialized events may supersede an ask: Pi's live branch can
        // already include a later cycle when a buffered settlement is written.
        const entries = pending.size ? branch() : [];
        // A recorded callback at the tip is only queued evidence. Require an assistant
        // entry AFTER it on this branch, and the enclosing native settlement event.
        let assistant = false;
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i];
          if (!isRecord(e)) continue;
          if (e.type === "message" && isRecord(e.message) && e.message.role === "assistant") assistant = true;
          const details = e.type === "custom_message" ? e.details : e.type === "custom" ? e.data : undefined;
          if (assistant && e.customType === "larva-subagent-result" && isRecord(details)
              && typeof details.callback_id === "string") pending.delete(details.callback_id);
        }
        if (!pendingAsk && !pending.size) { parked = undefined; return [frame]; }
        const firstPause = !parked && pendingAsk;
        parked = frame;
        wake();
        return firstPause ? [{ type: "larva_child_paused", ...firstPause }] : [];
      });
    },
  };
}

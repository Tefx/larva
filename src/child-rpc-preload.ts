import { clipCodePoints, isRecord } from "./core/predicates.ts";
import { isCredentialKey, redactCredentials } from "./core/redact.ts";
import { boundedUsageIdentity, canonicalUsage, sanitizeUsageNote, selectAssistantModel } from "./runtime/child-rpc-client.ts";
import { childSettlementBarrier, PARENT_UPLINK_STATUS_KEY } from "./runtime/settlement-barrier.ts";

const BRIDGE = Symbol.for("larva.pi.child-rpc-frame-preload.v1");
const MAX_RECORD_BYTES = 1_048_576;
const CAPABILITY = {
  capability: "larva-child-rpc-frame-preload-v1",
  max_record_bytes: MAX_RECORD_BYTES,
  framing: "lf-only",
  terminal: "agent_settled",
} as const;

function frameError(message: string): string {
  return JSON.stringify({ type: "larva_rpc_frame_error", error: { code: "LARVA_CHILD_PROTOCOL_FAILED", message } });
}

const OVERSIZED = frameError("Child RPC frame exceeds 1048576 bytes.");
const MALFORMED = frameError("Child RPC frame is not a UTF-8 JSON object.");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Frame = Record<string, unknown>;

function excerpt(value: unknown, limit = 1000): string | undefined {
  return typeof value === "string" ? clipCodePoints(redactCredentials(value), limit).toWellFormed() : undefined;
}

function textParts(value: unknown): Frame[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: Frame[] = [];
  for (const part of value) {
    if (!isRecord(part) || part.type !== "text") continue;
    parts.push({ type: "text", text: excerpt(part.text) });
    if (parts.length === 4) break;
  }
  return parts;
}

function messageSummary(value: unknown) {
  if (!isRecord(value)) return undefined;
  return { role: excerpt(value.role), stopReason: excerpt(value.stopReason),
    errorMessage: excerpt(value.errorMessage), content: textParts(value.content) };
}

function assistantUsage(message: Frame) {
  // Dropping only an invalid responseModel would make the reader fall back to model.
  const valid = Boolean(boundedUsageIdentity(selectAssistantModel(message))?.trim());
  return { provider: boundedUsageIdentity(message.provider), model: valid ? boundedUsageIdentity(message.model) : undefined,
    responseModel: valid ? boundedUsageIdentity(message.responseModel) : undefined, usage: canonicalUsage(message.usage) };
}

function withoutUsage(value: unknown) {
  return isRecord(value) && Object.hasOwn(value, "usage") ? { ...value, usage: undefined } : value;
}

function toolArgsSummary(args: unknown, starting: boolean) {
  if (!isRecord(args)) return excerpt(args, 160);
  const summary: Frame = Object.fromEntries(Object.entries(args).slice(0, 8)
    .map(([key, value]) => [excerpt(key, 160), isCredentialKey(key) ? "[REDACTED]" : excerpt(value, 160)]));
  if (starting) for (const key of ["timeout", "timeout_ms"]) {
    const value = args[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) summary[key] = value;
  }
  return summary;
}

function project(frame: Frame, oversized: boolean): Frame | undefined {
  const { type } = frame;
  switch (type) {
    case "message_end": {
      const { message } = frame;
      if (isRecord(message) && message.role === "assistant") {
        return { ...(oversized ? { type } : frame), message: {
          ...(oversized ? messageSummary(message) : message), ...assistantUsage(message),
        } };
      }
      return oversized ? { type, message: messageSummary(message) } : { ...frame, message: withoutUsage(message) };
    }
    case "entry_appended": {
      const { entry } = frame;
      if (isRecord(entry) && entry.type === "usage") {
        return { type, entry: { type: "usage", id: boundedUsageIdentity(entry.id), kind: boundedUsageIdentity(entry.kind),
          provider: boundedUsageIdentity(entry.provider), model: boundedUsageIdentity(entry.model), usage: canonicalUsage(entry.usage),
          note: typeof entry.note === "string" ? sanitizeUsageNote(entry.note) : undefined } };
      }
      return oversized ? undefined : { ...frame, entry: withoutUsage(entry) };
    }
  }
  if (!oversized) {
    switch (type) {
      case "agent_end": return { ...frame, messages: Array.isArray(frame.messages) ? frame.messages.map(withoutUsage) : frame.messages };
      case "turn_end": return { ...frame, message: withoutUsage(frame.message),
        toolResults: Array.isArray(frame.toolResults) ? frame.toolResults.map(withoutUsage) : frame.toolResults };
      case "message_start": return { ...frame, message: withoutUsage(frame.message) };
      case "message_update": {
        const event = frame.assistantMessageEvent;
        return { ...frame, usage: undefined, message: withoutUsage(frame.message), assistantMessageEvent: isRecord(event)
          ? { ...event, partial: withoutUsage(event.partial), message: withoutUsage(event.message) } : event };
      }
      case "tool_execution_update": return { ...frame, usage: undefined, partialResult: withoutUsage(frame.partialResult) };
      case "tool_execution_end":
      case "compaction_end": return { ...frame, usage: undefined, result: withoutUsage(frame.result) };
      default: return frame;
    }
  }
  switch (type) {
    case "agent_end": {
      const assistant = messageSummary(Array.isArray(frame.messages) ? frame.messages.findLast(m => isRecord(m) && m.role === "assistant") : undefined);
      return { type, willRetry: typeof frame.willRetry === "boolean" ? frame.willRetry : undefined,
        aborted: typeof frame.aborted === "boolean" ? frame.aborted : undefined, messages: assistant ? [assistant] : [] };
    }
    case "turn_end":
      return { type, turnIndex: typeof frame.turnIndex === "number" ? frame.turnIndex : undefined,
        outcome: excerpt(frame.outcome), message: messageSummary(frame.message),
        toolResults: Array.isArray(frame.toolResults) ? frame.toolResults.slice(0, 4).map(messageSummary) : undefined };
    case "message_start":
      return { type, message: messageSummary(frame.message) };
    case "extension_error":
      return { type, extensionPath: excerpt(frame.extensionPath), event: excerpt(frame.event), error: excerpt(frame.error) };
    case "message_update": {
      const e = frame.assistantMessageEvent;
      return { type, message: messageSummary(frame.message), assistantMessageEvent: isRecord(e)
        ? { type: excerpt(e.type), delta: excerpt(e.delta), contentIndex: typeof e.contentIndex === "number" ? e.contentIndex : undefined } : undefined };
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": {
      const key = type === "tool_execution_update" ? "partialResult" : "result";
      const result = frame[key];
      return { type, toolCallId: frame.toolCallId, toolName: excerpt(frame.toolName),
        isError: typeof frame.isError === "boolean" ? frame.isError : undefined,
        durationMs: typeof frame.durationMs === "number" ? frame.durationMs : undefined,
        args: toolArgsSummary(frame.args, type === "tool_execution_start"),
        [key]: isRecord(result) ? { content: textParts(result.content) } : undefined };
    }
  }
}

function install(): void {
  const nativeWrite = process.stdout.write.bind(process.stdout);
  const pending: Buffer[] = [];
  let transform!: (frame: Frame) => readonly Frame[];
  let promptAccepted = false;
  let currentAssistant = false;
  let orphan: NodeJS.Timeout | undefined;
  const armOrphanGuard = () => { orphan ??= setTimeout(() => process.exit(1), 1500).unref(); };
  process.stdin.once("end", armOrphanGuard);
  process.stdin.once("close", armOrphanGuard);

  const exceedsLimit = (record: string) => Buffer.byteLength(record) > MAX_RECORD_BYTES;
  function writeRecord(record: string): boolean {
    return nativeWrite(`${exceedsLimit(record) ? OVERSIZED : record}\n`, "utf8");
  }
  function emit(frames: readonly Frame[]) {
    for (const frame of frames) writeRecord(JSON.stringify(frame));
  }

  childSettlementBarrier().bind({ configure(next) { transform = next; }, emit }, () => []);

  function writeFrame(rawFrame: Frame, oversized: boolean): boolean {
    let frame = rawFrame;
    // Pi's native reply owns last-assistant selection. Admit it only if this
    // prompt produced an eligible reply, rather than leaking resumed history.
    if (frame.type === "response" && frame.success === true) {
      if (frame.command === "get_state" && isRecord(frame.data)) {
        frame = { ...frame, data: { ...frame.data, larvaChildRpcFrame: CAPABILITY } };
      } else if (frame.command === "prompt" || frame.command === "steer" || frame.command === "follow_up") {
        const disposition = isRecord(frame.data) ? frame.data.disposition : undefined;
        if (disposition !== "handled") promptAccepted = true;
        if (disposition === "started") currentAssistant = false;
      } else if (frame.command === "get_last_assistant_text" && isRecord(frame.data)) {
        if (!currentAssistant) frame = { ...frame, data: {} };
        else if (oversized && typeof frame.id === "string" && typeof frame.data.text === "string") {
          const { id } = frame;
          const { text } = frame.data;
          let ready = true;
          for (let start = 0; start < text.length;) {
            // Worst-case JSON escaping is six bytes per UTF-16 unit.
            let end = Math.min(start + 160_000, text.length);
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            ready = writeRecord(JSON.stringify({ type: "larva_assistant_text_chunk", id, text: text.slice(start, end) })) && ready;
            start = end;
          }
          return writeRecord(JSON.stringify({ ...frame, data: { chunked: true } })) && ready;
        }
      }
    } else if (frame.type === "agent_settled") {
      if (typeof frame.aborted !== "boolean") return nativeWrite(`${MALFORMED}\n`, "utf8");
      frame = { type: "agent_settled", aborted: frame.aborted };
    } else {
      if (promptAccepted && frame.type === "message_end" && isRecord(frame.message) && frame.message.role === "assistant") {
        const message = frame.message;
        currentAssistant ||= message.stopReason === "stop" || (Array.isArray(message.content)
          && message.content.some(p => isRecord(p) && p.type === "text" && typeof p.text === "string" && p.text.trim()));
      }
      const summary = project(frame, oversized);
      if (!summary) {
        if (typeof frame.type === "string" && !["response", "larva_rpc_frame_error"].includes(frame.type)
          && !(frame.type === "extension_ui_request" && frame.statusKey === PARENT_UPLINK_STATUS_KEY)) return true;
        return nativeWrite(`${OVERSIZED}\n`, "utf8");
      }
      frame = summary;
    }
    let records = transform(frame).map(output => JSON.stringify(output));
    // Decide before writing any part of the batch. Retry from the native event
    // so the compact projection still has the authoritative usage fields.
    if (!oversized && records.some(exceedsLimit)) {
      const compact = project(rawFrame, true);
      if (compact) records = transform(compact).map(output => JSON.stringify(output));
    }
    let ready = true;
    for (const record of records) ready = writeRecord(record) && ready;
    return ready;
  }

  Object.defineProperty(globalThis, BRIDGE, { value: Object.freeze({
    version: 1,
    capability: CAPABILITY.capability,
    maxRecordBytes: MAX_RECORD_BYTES,
    configure(next: (frame: Frame) => readonly Frame[]) { transform = next; },
    emit,
  }) });

  process.stdout.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8";
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding)
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let ready = true;
    for (let start = 0; start < bytes.length;) {
      const lf = bytes.indexOf(0x0a, start);
      const end = lf < 0 ? bytes.length : lf;
      const part = bytes.subarray(start, end);
      if (lf < 0) { pending.push(Buffer.from(part)); break; }
      const record = pending.length === 0 ? part : Buffer.concat([...pending, part]);
      pending.length = 0;
      let frame: unknown;
      try { frame = JSON.parse(decoder.decode(record)); } catch { /* emit a framed error below */ }
      const oversized = record.length > MAX_RECORD_BYTES;
      ready = (isRecord(frame) ? writeFrame(frame, oversized) : nativeWrite(`${oversized ? OVERSIZED : MALFORMED}\n`, "utf8")) && ready;
      start = lf + 1;
    }
    // Queue the caller's callback behind the last actual write, even if the
    // transform parked the frame or this chunk only buffered a partial record.
    return done ? nativeWrite("", "utf8", done) && ready : ready;
  };
}

const argv = process.argv.slice(2);
const mode = argv.indexOf("--mode");
if (!Object.hasOwn(globalThis, BRIDGE) && process.env.LARVA_PI_LAUNCHED === "1"
  && mode !== -1 && argv[mode + 1] === "rpc" && argv.includes("--larva-persona")) {
  install();
}

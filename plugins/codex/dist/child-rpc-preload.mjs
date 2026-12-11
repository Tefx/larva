import { createRequire as larvaCreateRequire } from "node:module";
const require = larvaCreateRequire(import.meta.url);

// src/core/predicates.ts
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function clipCodePoints(text, maxCodePoints) {
  if (text.length <= maxCodePoints) return text;
  let end = 0;
  for (const point of text) {
    if (maxCodePoints-- <= 0) break;
    end += point.length;
  }
  return text.slice(0, end);
}

// src/core/redact.ts
var EXACT_KEYS = /* @__PURE__ */ new Set([
  "key",
  "token",
  "secret",
  "password",
  "authorization",
  "hf_token",
  "api_key",
  "api-key",
  "apikey",
  "access_token",
  "access-token",
  "accesstoken",
  "refresh_token",
  "refresh-token",
  "refreshtoken"
]);
function isCredentialKey(key) {
  const s = key.toLowerCase();
  if (EXACT_KEYS.has(s)) return true;
  if (!/^[a-z0-9_-]+$/.test(s)) return false;
  return /[-_]api[_-]?key$/.test(s) || !s.includes("-") && !s.endsWith("_file") && (s.includes("_bearer_token") || /_(?:secret(?:_key|_access_key)?|access_key_id|password|(?:oauth|session|github|authorization|auth|access|refresh|api)_token)$/.test(s));
}
function redactAssignments(text) {
  const tokens = /\w[\w-]*/g, separator = /\s*[:=]/y;
  const value = /\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)\s+\S+|\S+)/iy;
  const parts = [];
  let copied = 0, token;
  while ((token = tokens.exec(text)) !== null) {
    const key = token[0];
    if (key.endsWith("-")) continue;
    let start = token.index;
    const quote = text[start - 1];
    const quoted = start > copied && (quote === '"' || quote === "'") && text[tokens.lastIndex] === quote;
    separator.lastIndex = tokens.lastIndex + (quoted ? 1 : 0);
    if (!separator.test(text)) continue;
    tokens.lastIndex = separator.lastIndex;
    if (isCredentialKey(key)) {
      if (quoted) start--;
    } else {
      if (quoted) continue;
      const dash = key.lastIndexOf("-");
      if (dash < 0) continue;
      const compound = /-(access-token|refresh-token)$/i.exec(key);
      if (compound) start += compound.index + 1;
      else if (isCredentialKey(key.slice(dash + 1))) start += dash + 1;
      else continue;
    }
    value.lastIndex = tokens.lastIndex;
    if (!value.test(text)) continue;
    parts.push(text.slice(copied, start), "[REDACTED]");
    tokens.lastIndex = copied = value.lastIndex;
  }
  return parts.length ? parts.join("") + text.slice(copied) : text;
}
function redactCredentials(text) {
  const urls = text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");
  return redactAssignments(urls).replace(/\b(?:Bearer|Basic)\s+\S+|\bsk-[A-Za-z0-9_-]{8,}|\bAIza[0-9A-Za-z_-]{16,}/gi, "[REDACTED]");
}

// src/runtime/child-rpc-client.ts
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect, stripVTControlCharacters } from "node:util";

// src/core/errors.ts
import { types } from "node:util";

// src/core/paths.ts
import { Buffer as Buffer2 } from "node:buffer";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// src/runtime/child-rpc-client.ts
function selectAssistantModel(message) {
  const { responseModel } = message;
  return responseModel !== void 0 && responseModel !== null && responseModel !== "" ? responseModel : message.model;
}
function boundedUsageIdentity(value) {
  return typeof value === "string" && value.length <= 256 && value.isWellFormed() && Buffer.byteLength(value) <= 256 ? value : void 0;
}
function sanitizeUsageNote(value) {
  const text = value.replace(/\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/g, "");
  const plain = stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  return clipCodePoints(redactCredentials(plain).trim(), 160).trimEnd().toWellFormed();
}
function usageNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function canonicalUsage(value) {
  if (!isRecord(value) || !isRecord(value.cost)) return;
  const { input, output, cacheRead, cacheWrite, totalTokens, cacheWrite1h, reasoning, imageOutput, cost } = value;
  if (!usageNumber(input) || !usageNumber(output) || !usageNumber(cacheRead) || !usageNumber(cacheWrite) || !usageNumber(totalTokens) || !usageNumber(cost.input) || !usageNumber(cost.output) || !usageNumber(cost.cacheRead) || !usageNumber(cost.cacheWrite) || !usageNumber(cost.total)) return;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...usageNumber(cacheWrite1h) && { cacheWrite1h },
    ...usageNumber(reasoning) && { reasoning },
    ...usageNumber(imageOutput) && { imageOutput },
    cost: {
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      total: cost.total,
      ...typeof cost.totalFromProvider === "boolean" && { totalFromProvider: cost.totalFromProvider }
    }
  };
}

// src/runtime/settlement-barrier.ts
var PARENT_UPLINK_STATUS_KEY = "larva:parent-uplink";
function parentStatus(raw) {
  if (typeof raw !== "string") return;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(parsed)) return void 0;
  const { mode: mode2, uplink_id, message } = parsed;
  if (mode2 !== "report" && mode2 !== "ask" || typeof uplink_id !== "string" || !uplink_id || typeof message !== "string" || !message) {
    return void 0;
  }
  return { mode: mode2, uplink_id, message };
}
function childSettlementBarrier() {
  const pending = /* @__PURE__ */ new Map();
  let continuation;
  let scheduled = false;
  let nonterminalWake;
  let parked;
  let pendingAsk;
  let lastAssistantStopReason;
  let bridge;
  let branch = () => [];
  let lastHeartbeat = -Infinity;
  function clearTurnState() {
    parked = void 0;
    pendingAsk = void 0;
    lastAssistantStopReason = void 0;
    nonterminalWake = void 0;
  }
  function release() {
    if (parked === void 0 || pendingAsk || pending.size) return;
    const frame = parked;
    parked = void 0;
    bridge?.emit([frame]);
  }
  function wake() {
    if (scheduled || !continuation || parked === void 0) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (parked === void 0 || !continuation?.isIdle()) return;
      const queued = [...pending].filter(([, state]) => state === "queued");
      if (!queued.length && !nonterminalWake) return;
      for (const [id] of queued) pending.set(id, "redriven");
      nonterminalWake = void 0;
      try {
        void Promise.resolve(continuation.triggerTurn()).catch(() => {
        });
      } catch {
      }
    });
  }
  return {
    /** Reserve before asynchronous child admission, so an intervening agent_settled cannot escape. */
    register(kind, callbackId) {
      if (kind === "larva-subagent-result") pending.set(callbackId, "reserved");
    },
    delivery(callbackId, state, kind = "larva-subagent-result") {
      if (kind !== "larva-subagent-result") return;
      if (state === "delivered" && pending.get(callbackId) === "reserved") {
        pending.set(callbackId, "queued");
        wake();
      }
      if (state === "failed" || state === "suppressed" || state === "stale") {
        pending.delete(callbackId);
        release();
      }
    },
    deliveredAsk(callbackId) {
      nonterminalWake = callbackId;
      wake();
    },
    unbind() {
      continuation = void 0;
    },
    retire() {
      pending.clear();
      clearTurnState();
    },
    relayProgress() {
      const time = performance.now();
      if (!bridge || time - lastHeartbeat < 1e3) return;
      lastHeartbeat = time;
      bridge.emit([{ type: "larva_descendant_progress" }]);
    },
    bind(next, getBranch, getActivePersona, idleContinuation) {
      bridge = next;
      continuation = idleContinuation;
      wake();
      branch = getBranch;
      next.configure((frame) => {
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
        if (frame.type === "turn_start") pendingAsk = void 0;
        if ((frame.type === "message_start" || frame.type === "message_end") && isRecord(frame.message)) {
          if (frame.message.role === "custom" && isRecord(frame.message.details) && frame.message.details.callback_id === nonterminalWake) nonterminalWake = void 0;
          if (frame.message.role === "user" || frame.message.role === "toolResult" && frame.message.toolName === "larva_parent" && frame.message.isError === true) pendingAsk = void 0;
          else if (frame.type === "message_end" && frame.message.role === "assistant" && typeof frame.message.stopReason === "string") {
            lastAssistantStopReason = frame.message.stopReason;
          }
          return [frame];
        }
        if (frame.type === "agent_end" && Array.isArray(frame.messages)) {
          const assistant2 = frame.messages.findLast((m) => isRecord(m) && m.role === "assistant");
          if (isRecord(assistant2) && typeof assistant2.stopReason === "string") {
            lastAssistantStopReason = assistant2.stopReason;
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
          return [frame];
        }
        if (!pendingAsk && !pending.size) {
          parked = void 0;
          return [frame];
        }
        const entries = pending.size ? branch() : [];
        let assistant = false;
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i];
          if (!isRecord(e)) continue;
          if (e.type === "message" && isRecord(e.message) && e.message.role === "assistant") assistant = true;
          if (assistant && e.type === "custom_message" && e.customType === "larva-subagent-result" && isRecord(e.details) && typeof e.details.callback_id === "string") pending.delete(e.details.callback_id);
        }
        if (!pendingAsk && !pending.size) {
          parked = void 0;
          return [frame];
        }
        const firstPause = !parked && pendingAsk;
        parked = frame;
        wake();
        return firstPause ? [{ type: "larva_child_paused", ...firstPause }] : [];
      });
    }
  };
}

// src/child-rpc-preload.ts
var BRIDGE = /* @__PURE__ */ Symbol.for("larva.pi.child-rpc-frame-preload.v1");
var MAX_RECORD_BYTES = 1048576;
var CAPABILITY = {
  capability: "larva-child-rpc-frame-preload-v1",
  max_record_bytes: MAX_RECORD_BYTES,
  framing: "lf-only",
  terminal: "agent_settled"
};
function frameError(message) {
  return JSON.stringify({ type: "larva_rpc_frame_error", error: { code: "LARVA_CHILD_PROTOCOL_FAILED", message } });
}
var OVERSIZED = frameError("Child RPC frame exceeds 1048576 bytes.");
var MALFORMED = frameError("Child RPC frame is not a UTF-8 JSON object.");
var decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function excerpt(value, limit = 1e3) {
  return typeof value === "string" ? clipCodePoints(redactCredentials(value), limit).toWellFormed() : void 0;
}
function textParts(value) {
  if (!Array.isArray(value)) return void 0;
  const parts = [];
  for (const part of value) {
    if (!isRecord(part) || part.type !== "text") continue;
    parts.push({ type: "text", text: excerpt(part.text) });
    if (parts.length === 4) break;
  }
  return parts;
}
function messageSummary(value) {
  if (!isRecord(value)) return void 0;
  return {
    role: excerpt(value.role),
    stopReason: excerpt(value.stopReason),
    errorMessage: excerpt(value.errorMessage),
    content: textParts(value.content)
  };
}
function assistantUsage(message) {
  const valid = Boolean(boundedUsageIdentity(selectAssistantModel(message))?.trim());
  return {
    provider: boundedUsageIdentity(message.provider),
    model: valid ? boundedUsageIdentity(message.model) : void 0,
    responseModel: valid ? boundedUsageIdentity(message.responseModel) : void 0,
    usage: canonicalUsage(message.usage)
  };
}
function withoutUsage(value) {
  return isRecord(value) && Object.hasOwn(value, "usage") ? { ...value, usage: void 0 } : value;
}
function toolArgsSummary(args, starting) {
  if (!isRecord(args)) return excerpt(args, 160);
  const summary = Object.fromEntries(Object.entries(args).slice(0, 8).map(([key, value]) => [excerpt(key, 160), isCredentialKey(key) ? "[REDACTED]" : excerpt(value, 160)]));
  if (starting) for (const key of ["timeout", "timeout_ms"]) {
    const value = args[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) summary[key] = value;
  }
  return summary;
}
function project(frame, oversized) {
  const { type } = frame;
  switch (type) {
    case "message_end": {
      const { message } = frame;
      if (isRecord(message) && message.role === "assistant") {
        return { ...oversized ? { type } : frame, message: {
          ...oversized ? messageSummary(message) : message,
          ...assistantUsage(message)
        } };
      }
      return oversized ? { type, message: messageSummary(message) } : { ...frame, message: withoutUsage(message) };
    }
    case "entry_appended": {
      const { entry } = frame;
      if (isRecord(entry) && entry.type === "usage") {
        return { type, entry: {
          type: "usage",
          id: boundedUsageIdentity(entry.id),
          kind: boundedUsageIdentity(entry.kind),
          provider: boundedUsageIdentity(entry.provider),
          model: boundedUsageIdentity(entry.model),
          usage: canonicalUsage(entry.usage),
          note: typeof entry.note === "string" ? sanitizeUsageNote(entry.note) : void 0
        } };
      }
      return oversized ? void 0 : { ...frame, entry: withoutUsage(entry) };
    }
  }
  if (!oversized) {
    switch (type) {
      case "agent_end":
        return { ...frame, messages: Array.isArray(frame.messages) ? frame.messages.map(withoutUsage) : frame.messages };
      case "turn_end":
        return {
          ...frame,
          message: withoutUsage(frame.message),
          toolResults: Array.isArray(frame.toolResults) ? frame.toolResults.map(withoutUsage) : frame.toolResults
        };
      case "message_start":
        return { ...frame, message: withoutUsage(frame.message) };
      case "message_update": {
        const event = frame.assistantMessageEvent;
        return { ...frame, usage: void 0, message: withoutUsage(frame.message), assistantMessageEvent: isRecord(event) ? { ...event, partial: withoutUsage(event.partial), message: withoutUsage(event.message) } : event };
      }
      case "tool_execution_update":
        return { ...frame, usage: void 0, partialResult: withoutUsage(frame.partialResult) };
      case "tool_execution_end":
      case "compaction_end":
        return { ...frame, usage: void 0, result: withoutUsage(frame.result) };
      default:
        return frame;
    }
  }
  switch (type) {
    case "agent_end": {
      const assistant = messageSummary(Array.isArray(frame.messages) ? frame.messages.findLast((m) => isRecord(m) && m.role === "assistant") : void 0);
      return {
        type,
        willRetry: typeof frame.willRetry === "boolean" ? frame.willRetry : void 0,
        aborted: typeof frame.aborted === "boolean" ? frame.aborted : void 0,
        messages: assistant ? [assistant] : []
      };
    }
    case "turn_end":
      return {
        type,
        turnIndex: typeof frame.turnIndex === "number" ? frame.turnIndex : void 0,
        outcome: excerpt(frame.outcome),
        message: messageSummary(frame.message),
        toolResults: Array.isArray(frame.toolResults) ? frame.toolResults.slice(0, 4).map(messageSummary) : void 0
      };
    case "message_start":
      return { type, message: messageSummary(frame.message) };
    case "extension_error":
      return { type, extensionPath: excerpt(frame.extensionPath), event: excerpt(frame.event), error: excerpt(frame.error) };
    case "message_update": {
      const e = frame.assistantMessageEvent;
      return { type, message: messageSummary(frame.message), assistantMessageEvent: isRecord(e) ? { type: excerpt(e.type), delta: excerpt(e.delta), contentIndex: typeof e.contentIndex === "number" ? e.contentIndex : void 0 } : void 0 };
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": {
      const key = type === "tool_execution_update" ? "partialResult" : "result";
      const result = frame[key];
      return {
        type,
        toolCallId: frame.toolCallId,
        toolName: excerpt(frame.toolName),
        isError: typeof frame.isError === "boolean" ? frame.isError : void 0,
        durationMs: typeof frame.durationMs === "number" ? frame.durationMs : void 0,
        args: toolArgsSummary(frame.args, type === "tool_execution_start"),
        [key]: isRecord(result) ? { content: textParts(result.content) } : void 0
      };
    }
  }
}
function install() {
  const nativeWrite = process.stdout.write.bind(process.stdout);
  const pending = [];
  let transform;
  let promptAccepted = false;
  let currentAssistant = false;
  let orphan;
  const armOrphanGuard = () => {
    orphan ??= setTimeout(() => process.exit(1), 1500).unref();
  };
  process.stdin.once("end", armOrphanGuard);
  process.stdin.once("close", armOrphanGuard);
  const exceedsLimit = (record) => Buffer.byteLength(record) > MAX_RECORD_BYTES;
  function writeRecord(record) {
    return nativeWrite(`${exceedsLimit(record) ? OVERSIZED : record}
`, "utf8");
  }
  function emit(frames) {
    for (const frame of frames) writeRecord(JSON.stringify(frame));
  }
  childSettlementBarrier().bind({ configure(next) {
    transform = next;
  }, emit }, () => []);
  function writeFrame(rawFrame, oversized) {
    let frame = rawFrame;
    if (frame.type === "response" && frame.success === true) {
      if (frame.command === "get_state" && isRecord(frame.data)) {
        frame = { ...frame, data: { ...frame.data, larvaChildRpcFrame: CAPABILITY } };
      } else if (frame.command === "prompt" || frame.command === "steer" || frame.command === "follow_up") {
        const disposition = isRecord(frame.data) ? frame.data.disposition : void 0;
        if (disposition !== "handled") promptAccepted = true;
        if (disposition === "started") currentAssistant = false;
      } else if (frame.command === "get_last_assistant_text" && isRecord(frame.data)) {
        if (!currentAssistant) frame = { ...frame, data: {} };
        else if (oversized && typeof frame.id === "string" && typeof frame.data.text === "string") {
          const { id } = frame;
          const { text } = frame.data;
          let ready2 = true;
          for (let start = 0; start < text.length; ) {
            let end = Math.min(start + 16e4, text.length);
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            ready2 = writeRecord(JSON.stringify({ type: "larva_assistant_text_chunk", id, text: text.slice(start, end) })) && ready2;
            start = end;
          }
          return writeRecord(JSON.stringify({ ...frame, data: { chunked: true } })) && ready2;
        }
      }
    } else if (frame.type === "agent_settled") {
      if (typeof frame.aborted !== "boolean") return nativeWrite(`${MALFORMED}
`, "utf8");
      frame = { type: "agent_settled", aborted: frame.aborted };
    } else {
      if (promptAccepted && frame.type === "message_end" && isRecord(frame.message) && frame.message.role === "assistant") {
        const message = frame.message;
        currentAssistant ||= message.stopReason === "stop" || Array.isArray(message.content) && message.content.some((p) => isRecord(p) && p.type === "text" && typeof p.text === "string" && p.text.trim());
      }
      const summary = project(frame, oversized);
      if (!summary) {
        if (typeof frame.type === "string" && !["response", "larva_rpc_frame_error"].includes(frame.type) && !(frame.type === "extension_ui_request" && frame.statusKey === PARENT_UPLINK_STATUS_KEY)) return true;
        return nativeWrite(`${OVERSIZED}
`, "utf8");
      }
      frame = summary;
    }
    let records = transform(frame).map((output) => JSON.stringify(output));
    if (!oversized && records.some(exceedsLimit)) {
      const compact = project(rawFrame, true);
      if (compact) records = transform(compact).map((output) => JSON.stringify(output));
    }
    let ready = true;
    for (const record of records) ready = writeRecord(record) && ready;
    return ready;
  }
  Object.defineProperty(globalThis, BRIDGE, { value: Object.freeze({
    version: 1,
    capability: CAPABILITY.capability,
    maxRecordBytes: MAX_RECORD_BYTES,
    configure(next) {
      transform = next;
    },
    emit
  }) });
  process.stdout.write = (chunk, encodingOrCallback, callback) => {
    const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8";
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let ready = true;
    for (let start = 0; start < bytes.length; ) {
      const lf = bytes.indexOf(10, start);
      const end = lf < 0 ? bytes.length : lf;
      const part = bytes.subarray(start, end);
      if (lf < 0) {
        pending.push(Buffer.from(part));
        break;
      }
      const record = pending.length === 0 ? part : Buffer.concat([...pending, part]);
      pending.length = 0;
      let frame;
      try {
        frame = JSON.parse(decoder.decode(record));
      } catch {
      }
      const oversized = record.length > MAX_RECORD_BYTES;
      ready = (isRecord(frame) ? writeFrame(frame, oversized) : nativeWrite(`${oversized ? OVERSIZED : MALFORMED}
`, "utf8")) && ready;
      start = lf + 1;
    }
    return done ? nativeWrite("", "utf8", done) && ready : ready;
  };
}
var argv = process.argv.slice(2);
var mode = argv.indexOf("--mode");
if (!Object.hasOwn(globalThis, BRIDGE) && process.env.LARVA_PI_LAUNCHED === "1" && mode !== -1 && argv[mode + 1] === "rpc" && argv.includes("--larva-persona")) {
  install();
}

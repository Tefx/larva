/// <reference lib="es2024.promise" />
import { spawn, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect, stripVTControlCharacters } from "node:util";
import type { Usage } from "@earendil-works/pi-ai";
import { ALL_LARVA_ERROR_CODES, isLarvaError, LarvaError } from "../core/errors.ts";
import { BASE_PI_AGENT_DIR_ENV } from "../core/paths.ts";
import { clipCodePoints, isRecord } from "../core/predicates.ts";
import { isCredentialKey, redactCredentials } from "../core/redact.ts";
import type { ParentUplinkMode, ResolvedModelRoute, SubagentDeliveryMode, ThinkingLevel } from "../core/types.ts";

const MAX_RECORD = 1_048_576;
export const GRACE_MS = 1500;
const protocol = (message: string) => new LarvaError("LARVA_CHILD_PROTOCOL_FAILED", message);
type Frame = Record<string, unknown>;
type Uplink = { mode: ParentUplinkMode; uplink_id: string; message: string };
type Telemetry = (frame: Frame, uplink?: Uplink) => void;
const STDERR_LIMIT = 8192;

function decodeUplink(frame: Frame): Uplink | undefined {
  if (frame.type !== "larva_child_uplink" && frame.type !== "larva_child_paused") return;
  const { uplink_id, message } = frame;
  const mode = frame.type === "larva_child_paused" ? "ask" : "report";
  if ((mode === "report" && frame.mode !== mode) || typeof uplink_id !== "string" || !uplink_id || Buffer.byteLength(uplink_id) > 256
      || typeof message !== "string" || !message.length || message.length > 32_000 || !message.isWellFormed() || [...message].length > 16_000) {
    throw protocol("Invalid child uplink.");
  }
  return { mode, uplink_id, message };
}

export function sanitizeRpcError(raw: string): string {
  const clean = redactCredentials(raw.replace(/\s+/g, " ").trim());
  return clipCodePoints(clean, 300);
}

export function selectAssistantModel(message: Record<string, unknown>): unknown {
  const { responseModel } = message;
  return responseModel !== undefined && responseModel !== null && responseModel !== "" ? responseModel : message.model;
}

export function boundedUsageIdentity(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 256 && value.isWellFormed() && Buffer.byteLength(value) <= 256 ? value : undefined;
}

export function sanitizeUsageNote(value: string): string {
  // Node strips CSI and ordinary OSC. Also strip OSC in its C1 form,
  // and opaque control strings whose payload is not human-readable text.
  const text = value.replace(/\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/g, "");
  const plain = stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  return clipCodePoints(redactCredentials(plain).trim(), 160).trimEnd().toWellFormed();
}

function usageNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Closed Pi Usage projection. Never enumerate unknown producer keys. */
export function canonicalUsage(value: unknown): Usage | undefined {
  if (!isRecord(value) || !isRecord(value.cost)) return;
  const { input, output, cacheRead, cacheWrite, totalTokens, cacheWrite1h, reasoning, imageOutput, cost } = value;
  if (!usageNumber(input) || !usageNumber(output) || !usageNumber(cacheRead) || !usageNumber(cacheWrite) || !usageNumber(totalTokens)
    || !usageNumber(cost.input) || !usageNumber(cost.output) || !usageNumber(cost.cacheRead) || !usageNumber(cost.cacheWrite) || !usageNumber(cost.total)) return;
  return { input, output, cacheRead, cacheWrite, totalTokens,
    ...(usageNumber(cacheWrite1h) && { cacheWrite1h }), ...(usageNumber(reasoning) && { reasoning }), ...(usageNumber(imageOutput) && { imageOutput }),
    cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite, total: cost.total,
      ...(typeof cost.totalFromProvider === "boolean" && { totalFromProvider: cost.totalFromProvider }) } };
}

export function previewToolArgs(args: unknown): string | undefined {
  try {
    const serialized = JSON.stringify(args, (key, value: unknown) => isCredentialKey(key) ? "[REDACTED]"
      : typeof value === "string" ? redactCredentials(value) : value);
    return serialized === undefined ? undefined : clipCodePoints(serialized, 160);
  } catch { return undefined; }
}

function startupError(line: Buffer): LarvaError | undefined {
  let frame: unknown;
  try { frame = JSON.parse(line.toString("utf8")); } catch { return; }
  if (!isRecord(frame) || frame.ok !== false || !isRecord(frame.error)) return;
  const { code, message } = frame.error;
  const knownCode = ALL_LARVA_ERROR_CODES.find(value => value === code);
  if (knownCode && typeof message === "string") return new LarvaError(knownCode, sanitizeRpcError(message) || "Pi startup failed.");
}

export function fitsPrompt(message: string): boolean {
  // Reserve enough room for any request ID produced by the client's sequence.
  return message.length < MAX_RECORD && Buffer.byteLength(JSON.stringify({ type: "prompt", id: "0".repeat(24), message })) <= MAX_RECORD;
}

export type ChildLaunch = {
  nodePath: string; piScript: string; extension: string; preload: string; extensionSources: readonly string[];
  env: NodeJS.ProcessEnv; home: string; basePiAgentDir: string; capsule: string; agentDir: string; cwd: string; taskId: string;
  depth: number; ancestors: readonly string[]; persona: string; route: ResolvedModelRoute; thinking: ThinkingLevel;
};

/** Synchronous spawn: caller must already have published lease state 'spawning'. */
export function launchChild(options: ChildLaunch, progress: () => void, telemetry: Telemetry, usage: (frame: Frame) => void): ChildRpcClient {
  const { nodePath, piScript, extension, preload, extensionSources, env, home, basePiAgentDir, capsule, agentDir, cwd, taskId, depth, ancestors, persona, route, thinking } = options;
  let child: ChildProcess;
  try {
    child = spawn(nodePath, [piScript, "--mode", "rpc", "--no-extensions", "-e", extension,
      ...extensionSources.flatMap(source => ["-e", source]), "--larva-persona", persona, "--larva-mode", "manual",
      "--provider", route.provider, "--model", route.model_id, "--thinking", thinking, "--session-dir", dirname(taskId), "--session", taskId], {
      cwd, stdio: "pipe", env: { ...env, NODE_OPTIONS: [`--import=${pathToFileURL(preload).href}`, env.NODE_OPTIONS].filter(Boolean).join(" "),
        LARVA_HOME: home, LARVA_PI_LAUNCHED: "1", LARVA_PI_INITIAL_PERSONA_ID: persona, LARVA_PI_CAPSULE_ROOT: capsule,
        [BASE_PI_AGENT_DIR_ENV]: basePiAgentDir, PI_CODING_AGENT_DIR: agentDir,
        LARVA_PI_SUBAGENT_DEPTH: String(depth), LARVA_PI_ANCESTOR_TASK_IDS: JSON.stringify(ancestors) },
    });
  } catch (error) { throw spawnFailure(error, env); }
  return new ChildRpcClient(child, progress, telemetry, usage, env);
}

function spawnFailure(error: unknown, env: NodeJS.ProcessEnv = {}): LarvaError {
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  let message = error instanceof Error ? error.message : "";
  // Only strip Node's validation suffix. A native spawn path may itself contain
  // ". Received ", and truncating it could expose a partial credential.
  if (code === "ERR_INVALID_ARG_VALUE") message = message.replace(/\. Received [\s\S]*$/, ".");
  if (message) {
    const secrets = Object.entries(env).flatMap(([key, value]) => value && isCredentialKey(key)
      ? [value, inspect(value, { maxStringLength: Infinity }).slice(1, -1), JSON.stringify(value).slice(1, -1)] : []);
    // Redact only credential values, before normalization or clipping. Keep the
    // structured Node error code outside literal replacement.
    for (const secret of secrets.sort((a, b) => b.length - a.length)) message = message.replaceAll(secret, "[REDACTED]");
  }
  const detail = sanitizeRpcError(`${code} ${message}`);
  return new LarvaError("LARVA_CHILD_START_FAILED", detail ? `Could not launch the Pi child: ${detail}` : "Could not launch the Pi child.");
}

export class ChildRpcClient {
  readonly #child: ChildProcess;
  readonly #terminal = Promise.withResolvers<void>();
  readonly #exit = Promise.withResolvers<void>();
  readonly #readinessDeadline = performance.now() + 60_000;
  readonly #requests = new Map<string, { type: string; chunks?: string[]; accepted?: (status: "queued" | "started") => void; resolve(data: Frame): void; reject(error: Error): void }>();
  #error?: Error;
  #shutdown?: Promise<boolean>;
  #sequence = 0;
  #promptSent = false;
  #usageOpen = false;
  #stopError?: Error;
  readonly #drain: Promise<void>;
  #stdoutDrained = false;
  get stdoutDrained() { return this.#stdoutDrained; }
  #settlement: "open" | "parked" | "closed" = "open";
  #ready = false;
  get pid(): number | undefined { return this.#child.pid; }
  get exited() { return this.#child.exitCode !== null || this.#child.signalCode !== null; }
  get settled() { return this.#terminal.promise; }

  constructor(child: ChildProcess, progress: () => void, telemetry: Telemetry, usage: (frame: Frame) => void, env?: NodeJS.ProcessEnv) {
    this.#child = child;
    child.on("error", error => this.#fail(spawnFailure(error, env)));
    this.settled.catch(() => {}); // May fail during startup, before a collector attaches.
    let stderr = Buffer.alloc(0), discarding = false;
    let diagnostic: LarvaError | undefined, readError: Error | undefined;
    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.#ready || diagnostic) return;
      for (let start = 0; start < chunk.length;) {
        const lf = chunk.indexOf(10, start), end = lf < 0 ? chunk.length : lf;
        discarding ||= end - start > STDERR_LIMIT - stderr.length;
        if (!discarding) stderr = Buffer.concat([stderr, chunk.subarray(start, end)]);
        if (lf < 0) break;
        if (!discarding && (diagnostic = startupError(stderr))) break;
        stderr = Buffer.alloc(0); discarding = false; start = lf + 1;
      }
    });
    // Startup can close stdin/stdout before the diagnostic on stderr arrives.
    child.stdin?.on("error", () => { if (this.#ready && !this.#stopError) this.#fail(protocol("Child RPC input closed.")); });
    child.once("exit", () => this.#exit.resolve());
    const fault = (error: unknown) => {
      readError ??= isLarvaError(error) ? error : protocol("Malformed or oversized child RPC frame.");
      if (this.#ready && !this.#stopError) this.#fail(readError);
    };
    if (this.pid === undefined || !child.stdout) {
      this.#stdoutDrained = true;
      this.#drain = Promise.resolve();
    } else {
      this.#drain = this.#read(child.stdout, progress, telemetry, usage, fault).catch(fault).finally(() => {
        this.#stdoutDrained = true;
        this.#usageOpen = false;
        if (this.#ready || this.#stopError) this.#fail(this.#stopError ?? readError ?? protocol("Child RPC stream closed."));
      });
    }
    child.once("close", (code: number | null) => {
      this.#exit.resolve();
      void this.#drain.then(() => {
        if (this.pid === undefined) { this.#fail(spawnFailure(undefined)); return; }
        const startup = !this.#ready && code !== null && code !== 0
          ? diagnostic ?? (!discarding ? startupError(stderr) : undefined) : undefined;
        this.#fail(startup ?? readError ?? protocol("Child exited before RPC completed."));
      });
    });
  }

  #fail(error: Error) {
    this.#error ??= error;
    this.#terminal.reject(this.#error);
    for (const request of this.#requests.values()) request.reject(this.#error);
    this.#requests.clear();
  }

  #releaseSettlement() {
    if (this.#settlement !== "parked" || [...this.#requests.values()].some(request => request.accepted)) return;
    this.#settlement = "closed";
    this.#terminal.resolve();
  }

  async #read(stdout: AsyncIterable<Buffer>, progress: () => void, telemetry: Telemetry, usage: (frame: Frame) => void, fault: (error: unknown) => void) {
    const buffer = Buffer.allocUnsafe(MAX_RECORD);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let used = 0, discarding = false, faulted = false;
    const reportFault = (error: unknown) => { faulted = true; fault(error); };
    let assistantEnd: { stopReason: unknown; errorMessage?: string } | undefined;
    const captureAssistantEnd = (message: Frame, previous?: typeof assistantEnd) => {
      const stopReason = message.stopReason ?? previous?.stopReason;
      const errorMessage = typeof message.errorMessage === "string" ? sanitizeRpcError(message.errorMessage)
        : stopReason === previous?.stopReason ? previous?.errorMessage : undefined;
      assistantEnd = { stopReason, errorMessage };
    };
    const consume = (line: Buffer) => {
      const frame: unknown = JSON.parse(decoder.decode(line));
      if (!isRecord(frame) || typeof frame.type !== "string") throw protocol("Invalid frame.");
      // Independent of RPC ACK, UI status, and settlement/stop state.
      if (this.#usageOpen) usage(frame);
      if (this.#stopError || this.#error || faulted) return;
      if (frame.type === "larva_rpc_frame_error") {
        throw protocol(isRecord(frame.error) && typeof frame.error.message === "string" ? sanitizeRpcError(frame.error.message) : "Invalid frame.");
      }
      if (frame.type === "larva_assistant_text_chunk") {
        const request = typeof frame.id === "string" && this.#requests.get(frame.id);
        if (!request) return;
        if (!request.chunks || typeof frame.text !== "string") throw protocol("Invalid assistant text chunk.");
        request.chunks.push(frame.text);
        return;
      }
      if (frame.type === "response") {
        if (typeof frame.id !== "string") return;
        const request = this.#requests.get(frame.id);
        if (!request) return;
        if (frame.command !== request.type || typeof frame.success !== "boolean") throw protocol("Invalid response.");
        if (frame.success && frame.data != null && !isRecord(frame.data)) throw protocol("Invalid response data.");
        this.#requests.delete(frame.id);
        if (!frame.success) {
          const raw = typeof frame.error === "string" ? frame.error : "";
          const compacting = request.type === "prompt" && /while\s+compaction\s+is\s+in\s+progress/i.test(raw);
          const detail = sanitizeRpcError(raw);
          request.reject(compacting ? new LarvaError("LARVA_SESSION_BUSY", "Child is compacting.")
            : protocol(detail ? `Child rejected ${request.type}: ${detail}` : `Child rejected ${request.type}.`));
        } else {
          const data = isRecord(frame.data) ? frame.data : {};
          if (request.type === "prompt" && data.disposition !== "handled") this.#promptSent = true;
          if (data.disposition === "started" && request.accepted) {
            this.#settlement = "open";
            assistantEnd = undefined;
          }
          if (data.disposition === "started" || data.disposition === "queued") request.accepted?.(data.disposition);
          if (request.chunks && data.chunked === true && request.chunks.length) request.resolve({ text: request.chunks.join("") });
          else if (request.chunks && (data.chunked === true || request.chunks.length)) request.reject(protocol("Incomplete assistant text response."));
          else request.resolve(data);
        }
        this.#releaseSettlement();
        return;
      }
      if (!this.#promptSent || this.#settlement === "closed") return; // Session-switch events cannot settle a new prompt.
      const uplink = decodeUplink(frame);
      telemetry(frame, uplink);
      if (uplink?.mode === "report") progress();
      else if (frame.type === "agent_settled") {
        if (typeof frame.aborted !== "boolean") throw protocol("Malformed terminal frame.");
        if (frame.aborted || assistantEnd?.stopReason === "aborted") this.#fail(new LarvaError("LARVA_CHILD_CANCELLED", "Child aborted."));
        else if (assistantEnd?.stopReason === "error") {
          const detail = assistantEnd.errorMessage;
          this.#fail(new LarvaError("LARVA_CHILD_RUNTIME_FAILED", detail ? `Child assistant turn failed: ${detail}` : "Child assistant turn failed."));
        } else {
          // A directive already on the wire may have started the next cycle.
          // Its ACK, not the previous clean settlement, owns that decision.
          this.#settlement = "parked";
          this.#releaseSettlement();
        }
      } else if (frame.type === "agent_start") assistantEnd = undefined;
      else if (frame.type === "message_end" && isRecord(frame.message) && frame.message.role === "assistant") captureAssistantEnd(frame.message);
      else if (frame.type === "agent_end") {
        const message: unknown = Array.isArray(frame.messages) && frame.messages.findLast(m => isRecord(m) && m.role === "assistant");
        if (isRecord(message)) captureAssistantEnd(message, assistantEnd);
        progress();
      } else if (["tool_execution_start", "tool_execution_update", "tool_execution_end", "larva_descendant_progress"].includes(frame.type)) progress();
      else if (frame.type === "message_update" && isRecord(frame.assistantMessageEvent)) {
        const e = frame.assistantMessageEvent;
        if (e.type === "thinking_start" || e.type === "thinking_end" ||
            (["text_delta", "thinking_delta", "toolcall_delta"].includes(String(e.type)) && typeof e.delta === "string" && e.delta.trim())) progress();
      }
    };
    for await (const chunk of stdout) {
      for (let start = 0; start < chunk.length;) {
        const lf = chunk.indexOf(10, start), end = lf === -1 ? chunk.length : lf;
        if (!discarding && end - start > MAX_RECORD - used) {
          discarding = true;
          reportFault(protocol("Oversized frame."));
        }
        if (!discarding) used += chunk.copy(buffer, used, start, end);
        if (lf === -1) break;
        start = lf + 1;
        const line = buffer.subarray(0, used);
        used = 0;
        if (discarding) { discarding = false; continue; }
        try { consume(line); } catch (error) { reportFault(error); }
      }
    }
  }

  async #command(type: string, fields: Frame = {}, timeoutMs = 30_000, accepted?: (status: "queued" | "started") => void): Promise<Frame> {
    if (this.#error || this.#stopError) throw this.#error ?? this.#stopError;
    const { stdin } = this.#child;
    if (this.pid === undefined) { await this.settled; throw spawnFailure(undefined); }
    if (!stdin || !this.#child.stdout) throw protocol("Child RPC pipes are unavailable.");
    if (accepted && this.#settlement === "closed") throw new LarvaError("LARVA_SESSION_NOT_ACTIVE", "Child session is not active.");
    if (timeoutMs <= 0) throw protocol(`Child ${type} timed out.`);
    const id = String(++this.#sequence);
    const response = Promise.withResolvers<Frame>();
    const line = JSON.stringify({ type, id, ...fields });
    if (Buffer.byteLength(line) > MAX_RECORD) throw new LarvaError("LARVA_BAD_INPUT", "RPC command exceeds the record limit.");
    this.#requests.set(id, { type, accepted, ...response, ...(type === "get_last_assistant_text" && { chunks: [] }) });
    const timer = setTimeout(() => response.reject(protocol(`Child ${type} timed out.`)), timeoutMs);
    try {
      stdin.write(`${line}\n`);
      if (type === "prompt") this.#usageOpen = true;
      return await response.promise;
    } finally { clearTimeout(timer); this.#requests.delete(id); this.#releaseSettlement(); }
  }

  async resume(taskId: string) {
    const reply = await this.#command("switch_session", { sessionPath: taskId }, this.#readinessDeadline - performance.now());
    if (reply.cancelled !== false) throw protocol("Child did not confirm session switch.");
  }

  async configureSteering() {
    await this.#command("set_steering_mode", { mode: "all" }, this.#readinessDeadline - performance.now());
  }

  async verify(route: ResolvedModelRoute, thinking: ThinkingLevel, taskId: string, persona: string) {
    const s = await this.#command("get_state", {}, this.#readinessDeadline - performance.now());
    const cap = s.larvaChildRpcFrame;
    if (!isRecord(cap) || cap.capability !== "larva-child-rpc-frame-preload-v1" || cap.framing !== "lf-only"
        || cap.max_record_bytes !== MAX_RECORD || cap.terminal !== "agent_settled") throw protocol("Missing child preload capability.");
    if (s.sessionFile !== taskId || s.persona_id !== persona) throw protocol("Child session or persona mismatch.");
    if (!isRecord(s.model) || s.model.provider !== route.provider || s.model.id !== route.model_id
      || s.thinkingLevel !== (s.model.reasoning === false ? "off" : thinking)) {
      throw new LarvaError("LARVA_MODEL_UNAVAILABLE", "Child did not verify the required model and thinking level.");
    }
    if (s.steeringMode !== "all") throw protocol("Child did not verify all-message steering mode.");
    this.#ready = true;
    return s.model.reasoning === false ? "off" : thinking;
  }

  async setRoute(route: ResolvedModelRoute, thinking: ThinkingLevel) {
    await this.#command("set_model", { provider: route.provider, modelId: route.model_id }, this.#readinessDeadline - performance.now());
    await this.#command("set_thinking_level", { level: thinking }, this.#readinessDeadline - performance.now());
  }

  async prompt(message: string, delivery?: SubagentDeliveryMode, accepted?: (status: "queued" | "started") => void) {
    const streamingBehavior = delivery === "follow_up" ? "followUp" : delivery;
    const { disposition } = await this.#command("prompt", { message, ...(streamingBehavior && { streamingBehavior }) }, undefined, accepted);
    if (disposition === "handled" || (delivery && disposition !== "started" && disposition !== "queued")) {
      throw protocol("Child did not confirm prompt submission.");
    }
  }

  async output(): Promise<string> {
    const { text } = await this.#command("get_last_assistant_text");
    if (text == null) return "";
    if (typeof text !== "string") throw protocol("Child did not return assistant text.");
    return text;
  }

  stop(abort: boolean): Promise<boolean> {
    const error = this.#stopError ??= abort ? new LarvaError("LARVA_CHILD_CANCELLED", "Child is stopping.") : protocol("Child RPC is closing.");
    return this.#shutdown ??= this.#stop(abort).catch(() => false).then(drained => {
      // Only the unconfirmed-teardown fallback can reach here before reading EOF.
      if (!drained) this.#fail(error);
      return drained;
    });
  }

  async #stop(abort: boolean): Promise<boolean> {
    const child = this.#child;
    if (this.pid === undefined) return true;
    if (abort && child.stdin?.writable) child.stdin.write('{"type":"abort"}\n');
    child.stdin?.end();
    const withinGrace = async (done: Promise<void>) => {
      let timer: NodeJS.Timeout | undefined;
      try { return await Promise.race([done.then(() => true), new Promise<boolean>(r => { timer = setTimeout(() => r(false), GRACE_MS); })]); }
      finally { clearTimeout(timer); }
    };
    if (!this.exited && !await withinGrace(this.#exit.promise)) {
      child.kill("SIGKILL");
      if (!await withinGrace(this.#exit.promise)) return false;
    }
    return this.#stdoutDrained || withinGrace(this.#drain);
  }
}

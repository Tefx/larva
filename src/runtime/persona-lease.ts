import { isLarvaError, LarvaError } from "../core/errors.ts";
import { isValidPersonaId } from "../core/predicates.ts";
import type {
  PersonaLease, PersonaSwitchToolInput, PersonaSwitchToolOutput, SwitchConfirmationChoice, SwitchMode,
} from "../core/types.ts";

const SWITCH_CHAIN_LIMIT = 8;
const CHOICES = [
  { id: "borrow_once", label: "Borrow once" },
  { id: "deny", label: "Deny" },
  { id: "auto_borrow", label: "Auto-borrow for this session" },
  { id: "switch_persistently", label: "Switch persistently" },
] as const;

export const PERSONA_SWITCH_AUDIT = "larva-agent-persona-switch-audit";
export type PersonaSwitchContext = {
  mode: "tui" | "rpc" | "print";
  signal?: AbortSignal;
  toolCallId?: string;
  /** Include the complete assistant message, including calls Pi has not dispatched yet. */
  toolBatch?: () => {
    assistantCallIds: readonly string[];
    activeCallIds: readonly string[];
    observedCallIds: readonly string[];
  };
  /** Escape / Ctrl+C respond with null. AbortSignal closes a pending dialog on expiry or preemption. */
  confirm?: (request: PersonaSwitchToolInput & {
    choices: typeof CHOICES;
    signal: AbortSignal;
    respond: (choice: SwitchConfirmationChoice | null) => void;
  }) => void | Promise<void>;
};
export type Continuation = { persona_id: string; reason: string };
type PendingContinuation = Continuation & { fromPersona: string | null };
export type PersonaSwitchOutcome = PersonaSwitchToolOutput & { terminate?: true };

function badInput(message: string): LarvaError {
  return new LarvaError("LARVA_BAD_INPUT", message);
}

function parseSwitch(input: unknown): PersonaSwitchToolInput {
  const invalid = () => badInput("Expected persona_id, a non-blank reason, and optional boolean continue_task; no other fields are supported.");
  if (typeof input !== "object" || input === null || Array.isArray(input)
      || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
      || Object.keys(input).some(key => !["persona_id", "reason", "continue_task"].includes(key))
      || !("persona_id" in input) || typeof input.persona_id !== "string" || input.persona_id.length > 255
      || !("reason" in input) || typeof input.reason !== "string" || input.reason.length > 1_000
      || ("continue_task" in input && typeof input.continue_task !== "boolean")) throw invalid();
  const persona_id = input.persona_id.trim();
  const reason = input.reason.trim();
  if (!isValidPersonaId(persona_id) || !reason) throw invalid();
  return { persona_id, reason, continue_task: "continue_task" in input && input.continue_task === true };
}

export function assertSoloCall(required: boolean | undefined, ctx: PersonaSwitchContext,
  message = "continue_task requires a solo tool call in the assistant turn."): void {
  if (!required) return;
  const batch = ctx.toolBatch?.();
  const id = ctx.toolCallId;
  if (!id || !batch || batch.assistantCallIds.length !== 1 || batch.assistantCallIds[0] !== id
      || batch.activeCallIds.some(other => other !== id) || batch.observedCallIds.some(other => other !== id)) {
    throw badInput(message);
  }
}

export async function larva_persona_switch(
  input: unknown,
  ctx: PersonaSwitchContext,
  execute: (request: PersonaSwitchToolInput) => Promise<PersonaSwitchOutcome>,
): Promise<PersonaSwitchOutcome> {
  try {
    const request = parseSwitch(input);
    assertSoloCall(request.continue_task, ctx);
    return await execute(request);
  } catch (error) {
    return { ok: false, error: isLarvaError(error) ? error : new LarvaError("LARVA_INTERNAL_ERROR", "Persona switch failed.") };
  }
}

export async function confirmSwitch(
  ctx: PersonaSwitchContext, request: PersonaSwitchToolInput, timeoutMs: number, signal: AbortSignal,
): Promise<SwitchConfirmationChoice | "timeout" | "dismissed" | "cancelled"> {
  const confirm = ctx.confirm;
  if (ctx.mode !== "tui" || !confirm) {
    throw new LarvaError("LARVA_CONFIRMATION_UNAVAILABLE", "Persona switch confirmation requires a TUI dialog.");
  }
  const dialog = new AbortController();
  const deadline = timeoutMs === 0 ? Infinity : performance.now() + timeoutMs;
  return new Promise<SwitchConfirmationChoice | "timeout" | "dismissed" | "cancelled">((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value?: SwitchConfirmationChoice | "timeout" | "dismissed" | "cancelled") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      dialog.abort();
      if (value === undefined) reject(new LarvaError("LARVA_CONFIRMATION_UNAVAILABLE", "Could not present persona switch confirmation."));
      else resolve(value);
    };
    const abort = () => finish("cancelled");
    const unavailable = () => finish();
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    if (timeoutMs !== 0) timer = setTimeout(() => finish("timeout"), timeoutMs);
    try {
      const respond = (value: SwitchConfirmationChoice | null) => finish(signal.aborted ? "cancelled"
        : performance.now() < deadline ? value ?? "dismissed" : "timeout");
      void Promise.resolve(confirm({ ...request, choices: CHOICES, signal: dialog.signal, respond })).catch(unavailable);
    } catch { unavailable(); }
  });
}

/** Tracks the first borrow pre-image and one outstanding continuation dispatch. */
export class PersonaLeaseState {
  origin: PersonaLease | null;
  #count: number;
  #continuation: PendingContinuation | null = null;

  constructor(origin: PersonaLease | null = null, autonomousChain = 0) {
    this.origin = origin;
    this.#count = autonomousChain;
  }

  get autonomousChain(): number { return this.#count; }

  assertAllowed(mode: SwitchMode, changing: boolean): void {
    if (mode === "manual") throw new LarvaError("LARVA_TOOL_DENIED", "Autonomous persona switching is disabled.");
    if (!changing) return;
    if (this.#count === SWITCH_CHAIN_LIMIT) {
      throw new LarvaError("LARVA_SWITCH_CHAIN_LIMIT", "Persona switch chain limit reached for this user turn.");
    }
  }

  recordSwitch(input: PersonaSwitchToolInput, origin: PersonaLease | null, fromPersona: string | null): void {
    this.#count++;
    this.origin ??= origin;
    if (input.continue_task) this.#continuation = { persona_id: input.persona_id, reason: input.reason, fromPersona };
  }

  takeContinuation(): PendingContinuation | null {
    const next = this.#continuation;
    this.#continuation = null;
    return next;
  }

  clearLease(): void {
    this.origin = null;
    this.#continuation = null;
  }

  beginUserTurn(): void {
    this.#count = 0;
    this.#continuation = null;
  }
}

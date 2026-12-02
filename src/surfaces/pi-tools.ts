import { randomUUID } from "node:crypto";
import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { piActivityResult, inspectSubagentActivity } from "../activity/inspector.ts";
import { normalizeLegacyLarvaError, toErrorEnvelope } from "../core/errors.ts";
import { isRecord } from "../core/predicates.ts";
import type { ActivityQuery, ParentToolInput, PersonasToolInput, SubagentCancelToolInput, SubagentSendToolInput, SubagentStatusToolInput, SubagentToolInput, SubagentWaitToolInput } from "../core/types.ts";
import { assertSoloCall, type PersonaSwitchContext } from "../runtime/persona-lease.ts";
import { PARENT_UPLINK_STATUS_KEY } from "../runtime/settlement-barrier.ts";
import type { SessionContext } from "../runtime/session-context.ts";
import type { SubagentSupervisor } from "../runtime/supervisor.ts";
import type { PersonaStore } from "../store/persona-store.ts";
import { confirmPersonaSwitch } from "../ui/pi-selector-tui.ts";
import { piToolRenderers } from "../ui/pi-message-views.ts";
import { admitToolInput, commonToolSchemas, parentToolSchema, personaSwitchSchema, type Schema } from "./tool-schemas.ts";

function waitWithProgress(supervisor: SubagentSupervisor, input: SubagentWaitToolInput, signal?: AbortSignal, update?: AgentToolUpdateCallback) {
  let previous = "";
  return supervisor.wait(input, "pi", signal, update && (runs => {
    const details = { runs: runs.map(({ task_id, run_epoch, persona_id, status, phase, output_state, tool_call_count, active_tool, pending_input, started_at, updated_at }) =>
      ({ task_id, run_epoch, persona_id, status, phase, output_state, tool_call_count, active_tool, pending_input, started_at, updated_at })), ready: false, timed_out: false };
    const signature = JSON.stringify(details);
    if (signature === previous) return;
    previous = signature;
    try { update({ content: [], details: { ...details, observed_at: new Date().toISOString() } }); }
    catch { /* UI observers do not own the wait. */ }
  }));
}

export function registerPiTools(pi: ExtensionAPI, bindings: {
  current(): { session: SessionContext; supervisor: SubagentSupervisor; personas: PersonaStore; key: string };
  authorize(name: string): Promise<void>;
}, launchedChild = false) {
  const active = new Set<string>();
  const observed = new Set<string>();
  pi.on("turn_start", () => observed.clear());
  pi.on("tool_execution_start", ({ toolCallId }) => { active.add(toolCallId); observed.add(toolCallId); });
  pi.on("tool_execution_end", ({ toolCallId }) => { active.delete(toolCallId); observed.add(toolCallId); });
  pi.on("tool_call", async ({ toolName }) => {
    try { await bindings.authorize(toolName); }
    catch (error) { return { block: true, reason: JSON.stringify(toErrorEnvelope(error)) }; }
  });

  const toolBatch = (ctx: ExtensionContext) => {
    const assistant = ctx.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
    return {
      assistantCallIds: assistant?.type === "message" && assistant.message.role === "assistant"
        ? assistant.message.content.flatMap(part => part.type === "toolCall" ? [part.id] : []) : [],
      activeCallIds: [...active], observedCallIds: [...observed],
    };
  };
  type Invocation = ReturnType<typeof bindings.current>;
  type ToolName = keyof typeof commonToolSchemas | "larva_persona_switch" | "larva_parent";
  function register<Input>(name: ToolName, description: string, schema: Schema, run: (input: Input, state: Invocation,
    ctx: ExtensionContext, toolCallId: string, signal?: AbortSignal, update?: AgentToolUpdateCallback) => unknown,
    acceptedGuidance?: string) {
    const admit = (input: unknown) => admitToolInput<Input>(name, schema, input);
    pi.registerTool({ name, label: name, description, parameters: schema as ToolDefinition["parameters"],
      // Pi otherwise coerces wrong-type model inputs before calling execute().
      prepareArguments: admit,
      // The Pi views consume structured details; the content below remains model-facing.
      ...piToolRenderers(name, description),
      async execute(toolCallId, params, signal, update, ctx) {
        try {
          await bindings.authorize(name);
          // Both native and nested Pi calls execute the exact value returned by prepareArguments.
          const data = await run(params as Input, bindings.current(), ctx, toolCallId, signal, update);
          if (name === "larva_subagent_activity") return piActivityResult(data as Awaited<ReturnType<typeof inspectSubagentActivity>>);
          const flags = data as { terminate?: boolean; isError?: boolean; ok?: boolean; status?: string };
          const guidance = flags.status === "accepted" ? acceptedGuidance : undefined;
          // Keep the observation time in display details, out of the model-facing JSON.
          const details = name === "larva_subagent_wait" && isRecord(data) ? { ...data, observed_at: new Date().toISOString() } : data;
          const serialized = JSON.stringify(guidance && isRecord(data) ? { ...data, guidance } : data);
          return { content: [{ type: "text", text: serialized }], details,
            isError: flags.isError || flags.ok === false || flags.status === "failed", ...(flags.terminate && { terminate: flags.terminate }) };
        } catch (error) {
          const data = toErrorEnvelope(error);
          return { content: [{ type: "text", text: JSON.stringify(data) }], details: data, isError: true };
        }
      },
    });
  }

  register<PersonasToolInput>("larva_personas", "Search local Larva personas without exposing their prompts.",
    commonToolSchemas.larva_personas,
    ({ query, limit = 20 }, { personas }) => personas.list({ query, limit }));
  register<unknown>("larva_persona_switch", "Request a persona switch. A continuation requires this to be the only tool call in the assistant message.",
    personaSwitchSchema,
    async (input, { session }, ctx, toolCallId, signal) => {
      const request: PersonaSwitchContext = {
        mode: ctx.mode === "json" ? "print" : ctx.mode, toolCallId, signal,
        toolBatch: () => toolBatch(ctx),
        confirm: ctx.mode === "tui" && ctx.hasUI ? confirmPersonaSwitch(ctx, session.activePersona?.id ?? null) : undefined,
      };
      const outcome = await session.larva_persona_switch(input, request);
      if (outcome.ok) return outcome;
      const envelope = toErrorEnvelope(typeof session.exportReloadSnapshot === "function" ? outcome.error : normalizeLegacyLarvaError(outcome.error));
      const details = envelope.error.details;
      const confirmation = isRecord(details) ? details.denial : undefined;
      if ((confirmation === "deny" || confirmation === "dismissed" || confirmation === "timeout") && ctx.mode === "tui") {
        const message = confirmation === "deny" ? "Persona switch denied" : confirmation === "timeout" ? "Persona switch timed out" : "Persona switch dismissed";
        ctx.ui.notify(`${message}. The persona is unchanged. Do not retry without a new user request.`, "warning");
        envelope.error.message += " Do not retry without a new user request.";
      }
      return envelope;
    });
  register<SubagentToolInput>("larva_subagent", "Start or resume an isolated Pi subagent. An accepted receipt is not a result.",
    commonToolSchemas.larva_subagent, (input, { supervisor, session, key }, ctx, _id, signal) => supervisor.spawn(input, {
      surface: "pi", cwd: ctx.cwd, sessionKey: key, activePersona: session.activePersona, selfTaskId: ctx.sessionManager.getSessionFile(), signal,
    }), "Accepted, not finished. Continue independent work; Pi will push a larva-subagent-result callback. Do not sleep-poll. Reuse the exact task_id with larva_subagent_wait for bounded readiness checks, larva_subagent_status for state, or larva_subagent_activity for recorded tool activity.");
  register<SubagentSendToolInput>("larva_subagent_send", "Steer an active child, queue a follow-up, or reply to its pending question.",
    commonToolSchemas.larva_subagent_send, (input, { supervisor }, _ctx, _id, signal) => supervisor.send(input, "pi", signal));
  if (launchedChild) register<ParentToolInput>("larva_parent", "Report progress or ask your parent for input. An ask must be the only tool call in the assistant turn.",
    parentToolSchema, ({ mode, message }, _state, ctx, id, signal) => {
      assertSoloCall(mode === "ask", { mode: ctx.mode === "json" ? "print" : ctx.mode, toolCallId: id, toolBatch: () => toolBatch(ctx) },
        "larva_parent ask requires a solo tool call in the assistant turn.");
      signal?.throwIfAborted();
      const uplink_id = randomUUID();
      ctx.ui.setStatus(PARENT_UPLINK_STATUS_KEY, JSON.stringify({ mode, uplink_id, message }));
      return mode === "ask" ? { status: "awaiting_parent", uplink_id, terminate: true } : { status: "emitted", uplink_id };
    });
  register<SubagentWaitToolInput>("larva_subagent_wait", "Observe readiness of exact task IDs without changing their watchdogs.",
    commonToolSchemas.larva_subagent_wait, (input, { supervisor }, _ctx, _id, signal, update) => waitWithProgress(supervisor, input, signal, update));
  register<SubagentStatusToolInput>("larva_subagent_status", "Inspect local runs or recorded disk sessions by exact task ID or scope.",
    commonToolSchemas.larva_subagent_status, (input, { supervisor }) => supervisor.status(input));
  register<ActivityQuery>("larva_subagent_activity", "Inspect bounded recorded tool activity for an exact child task ID.",
    commonToolSchemas.larva_subagent_activity, (input, { supervisor }, _ctx, _id, signal) => inspectSubagentActivity(supervisor.home, { ...input, signal }));
  register<SubagentCancelToolInput>("larva_subagent_cancel", "Cancel active local runs by exact task_id (omit expected_run_epochs unless guarding against a concurrent resume).",
    commonToolSchemas.larva_subagent_cancel, (input, { supervisor }) => supervisor.cancel(input));
}

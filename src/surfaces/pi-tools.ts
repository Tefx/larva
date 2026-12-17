import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { classifySubagentArtifactPath, resolveLarvaHome } from "../core/paths.ts";
import { isErrno } from "../store/bounded-read.ts";
import { runtimeSubagents } from "../runtime/supervisor.ts";
import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { inspectPiSubagentActivity } from "../activity/inspector.ts";
import { toErrorEnvelope, type ErrorInfo } from "../core/errors.ts";
import { clipCodePoints, isRecord } from "../core/predicates.ts";
import type { ActivityQuery, ParentToolInput, PersonasToolInput, PiSubagentModelRow, PiSubagentStatusModelOutput,
  PiSubagentStatusToolInput, PiSubagentWaitModelOutput, RunSnapshot, SubagentCancelToolInput, SubagentSendToolInput,
  SubagentToolInput, SubagentWaitToolInput } from "../core/types.ts";
import { assertSoloCall, type PersonaSwitchContext } from "../runtime/persona-lease.ts";
import { isTerminal } from "../runtime/outbox.ts";
import { PARENT_UPLINK_STATUS_KEY } from "../runtime/settlement-barrier.ts";
import type { SessionContext } from "../runtime/session-context.ts";
import type { SubagentSupervisor } from "../runtime/supervisor.ts";
import type { PersonaStore } from "../store/persona-store.ts";
import { confirmPersonaSwitch } from "../ui/pi-selector-tui.ts";
import { piToolRenderers } from "../ui/pi-message-views.ts";
import { admitToolInput, commonToolSchemas, parentToolSchema, personaSwitchSchema, piSubagentStatusSchema, type Schema } from "./tool-schemas.ts";

function toolResult(data: object, details = data, guidance?: string) {
  const flags = data as { terminate?: boolean; isError?: boolean; ok?: boolean; status?: string };
  const serialized = JSON.stringify(guidance && flags.status === "accepted" ? { ...data, guidance } : data);
  return { content: [{ type: "text" as const, text: serialized }], details,
    isError: flags.isError || flags.ok === false || flags.status === "failed", ...(flags.terminate && { terminate: flags.terminate }) };
}

function waitDiagnostics({ error, output_diagnostic }: { error?: ErrorInfo; output_diagnostic?: ErrorInfo }) {
  const bounded = ({ code, message }: ErrorInfo) => ({ code, message: clipCodePoints(message, 600) });
  return { ...(error && { error: bounded(error) }), ...(output_diagnostic && { output_diagnostic: bounded(output_diagnostic) }) };
}

function modelRun({ tool_snapshots, interactions, ...run }: RunSnapshot): PiSubagentModelRow {
  const latest_tool_error = tool_snapshots?.findLast(tool => tool.status === "error");
  const latest_report = !isTerminal(run.status) ? interactions?.findLast(item => item.kind === "report") : undefined;
  return { ...run, ...(latest_tool_error && { latest_tool_error }), ...(latest_report && { latest_report }) };
}

async function waitWithProgress(supervisor: SubagentSupervisor, input: SubagentWaitToolInput, toolCallId: string,
  signal?: AbortSignal, update?: AgentToolUpdateCallback) {
  let previous = "";
  const data = await supervisor.wait(input, "pi", signal, update && (runs => {
    const details = { runs: runs.map(run => {
      const { task_id, run_epoch, persona_id, status, phase, output_state, tool_call_count, active_tool, pending_input, started_at, updated_at } = run;
      return { task_id, run_epoch, persona_id, status, phase, output_state, tool_call_count, active_tool, pending_input, started_at, updated_at,
        ...waitDiagnostics(run) };
    }), ready: false, timed_out: false };
    const signature = JSON.stringify(details);
    if (signature === previous) return;
    previous = signature;
    try { update({ content: [], details: { ...details, observed_at: new Date().toISOString() } }); }
    catch { /* UI observers do not own the wait. */ }
  }), { toolCallId });
  const model: PiSubagentWaitModelOutput = { ...data, runs: data.runs.map(modelRun) };
  return toolResult(model, { ...data, runs: data.runs.map(run => ({ ...run, ...waitDiagnostics(run) })),
    observed_at: new Date().toISOString() });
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
  pi.on("tool_call", async (event, ctx) => {
    try { await bindings.authorize(event.toolName); }
    catch (error) { return { block: true, reason: JSON.stringify(toErrorEnvelope(error)) }; }
    if (event.toolName !== "read" || typeof event.input?.path !== "string") return;
    const { supervisor, key } = bindings.current();
    let configuredHome: string | undefined;
    try { configuredHome = resolveLarvaHome(process.env); } catch { /* The canonical home still applies. */ }
    const candidates = classifySubagentArtifactPath(event.input.path, ctx.cwd, process.env.HOME || homedir(), supervisor.home, configuredHome);
    if (!candidates) return;
    for (const path of candidates) {
      try { await stat(path); return; }
      catch (error) { if (!isErrno(error, "ENOENT")) return; }
    }
    const guidance = runtimeSubagents(supervisor, key).inFlightTotal > 0
      ? "Do not guess or poll paths. full_output_artifact.path is written only at terminal settlement for output over 36,000 code points. Use larva_subagent_status or larva_subagent_activity for progress, or yield for the larva-subagent-result callback."
      : "No subagents are active in this session. The file was never produced or was pruned by larva gc retention (for example, 7 days / 256 MiB). Use the recorded larva-subagent-result preview or transcript instead of retrying this path.";
    return { block: true, reason: `The subagent output artifact path does not exist on disk (ENOENT). ${guidance}` };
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
    ctx: ExtensionContext, toolCallId: string, signal?: AbortSignal, update?: AgentToolUpdateCallback) =>
      ReturnType<typeof toolResult> | Promise<ReturnType<typeof toolResult>>) {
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
          return await run(params as Input, bindings.current(), ctx, toolCallId, signal, update);
        } catch (error) {
          const data = toErrorEnvelope(error);
          return { content: [{ type: "text", text: JSON.stringify(data) }], details: data, isError: true };
        }
      },
    });
  }

  register<PersonasToolInput>("larva_personas", "Search local Larva personas without exposing their prompts.",
    commonToolSchemas.larva_personas,
    async ({ query, limit = 20 }, { personas }) => toolResult(await personas.list({ query, limit })));
  register<unknown>("larva_persona_switch", "Request a persona switch. A continuation requires this to be the only tool call in the assistant message.",
    personaSwitchSchema,
    async (input, { session }, ctx, toolCallId, signal) => {
      const from_persona_id = session.activePersona?.id ?? null;
      const request: PersonaSwitchContext = {
        mode: ctx.mode === "json" ? "print" : ctx.mode, toolCallId, signal,
        toolBatch: () => toolBatch(ctx),
        confirm: ctx.mode === "tui" && ctx.hasUI ? confirmPersonaSwitch(ctx, from_persona_id) : undefined,
      };
      const outcome = await session.larva_persona_switch(input, request);
      if (outcome.ok) return toolResult(outcome, { ...outcome, from_persona_id });
      const envelope = toErrorEnvelope(outcome.error);
      const details = envelope.error.details;
      const confirmation = isRecord(details) ? details.denial : undefined;
      if ((confirmation === "deny" || confirmation === "dismissed" || confirmation === "timeout") && ctx.mode === "tui") {
        const message = confirmation === "deny" ? "Persona switch denied" : confirmation === "timeout" ? "Persona switch timed out" : "Persona switch dismissed";
        ctx.ui.notify(`${message}. The persona is unchanged. Do not retry without a new user request.`, "warning");
        envelope.error.message += " Do not retry without a new user request.";
      }
      return toolResult(envelope, { ...envelope, from_persona_id });
    });
  register<SubagentToolInput>("larva_subagent", "Start or resume an isolated Pi subagent. An accepted receipt is not a result.",
    commonToolSchemas.larva_subagent, async (input, { supervisor, session, key }, ctx, _id, signal) => {
      const data = await supervisor.spawn(input, {
        surface: "pi", cwd: ctx.cwd, sessionKey: key, activePersona: session.activePersona, selfTaskId: ctx.sessionManager.getSessionFile(), signal,
      });
      return toolResult(data, { ...data, persona_id: input.persona_id },
        "Accepted, not finished. In interactive Pi, expect a larva-subagent-result callback unless an equivalent terminal row from a positive-budget wait is visible to the model on the selected branch at normal settlement. Do not sleep-poll. Reuse the exact task_id with larva_subagent_wait when you need the result, larva_subagent_status for state, or larva_subagent_activity for recorded tool activity. In pi -p or JSON mode, obtain any result you depend on with a bounded wait before exit; there is no post-exit delivery.");
    });
  register<SubagentSendToolInput>("larva_subagent_send", "Steer an active child, queue a follow-up, or reply to its pending question.",
    commonToolSchemas.larva_subagent_send, async (input, { supervisor }, _ctx, _id, signal) => {
      let persona_id: string | undefined;
      const data = await supervisor.send(input, "pi", signal, id => { persona_id = id; });
      return toolResult(data, persona_id === undefined ? data : { ...data, persona_id });
    });
  if (launchedChild) register<ParentToolInput>("larva_parent", "Report progress silently, notify your parent without pausing, or ask for a reply. Only ask requires a solo tool call. An emitted receipt does not confirm delivery.",
    parentToolSchema, ({ mode, message }, _state, ctx, id, signal) => {
      assertSoloCall(mode === "ask", { mode: ctx.mode === "json" ? "print" : ctx.mode, toolCallId: id, toolBatch: () => toolBatch(ctx) },
        "larva_parent ask requires a solo tool call in the assistant turn.");
      signal?.throwIfAborted();
      const uplink_id = randomUUID();
      ctx.ui.setStatus(PARENT_UPLINK_STATUS_KEY, JSON.stringify({ mode, uplink_id, message }));
      return toolResult(mode === "ask" ? { status: "awaiting_parent", uplink_id, terminate: true } : { status: "emitted", uplink_id });
    });
  register<SubagentWaitToolInput>("larva_subagent_wait", "Wait within a bounded budget for exact task IDs without changing their watchdogs. Use pushed results when possible; do not busy-poll. No secondary callback is needed when an equivalent terminal row from a positive-budget wait is visible to the model on the selected branch at normal settlement. A 0ms snapshot does not replace a callback. In pi -p or JSON mode, obtain dependent results before exit.",
    commonToolSchemas.larva_subagent_wait, (input, { supervisor }, _ctx, id, signal, update) => waitWithProgress(supervisor, input, id, signal, update));
  register<PiSubagentStatusToolInput>("larva_subagent_status", "Inspect local runs or recorded disk sessions by exact task ID or scope. Use detail=full with an exact task ID for full snapshot history; use larva_subagent_activity for recorded tool calls and results.",
    piSubagentStatusSchema, async ({ detail, ...input }, { supervisor }) => {
      const data = await supervisor.status(input);
      if (detail === "full") return toolResult(data);
      const model: PiSubagentStatusModelOutput = { ...data, runs: data.runs.map(modelRun) };
      return toolResult(model, data);
    });
  register<ActivityQuery>("larva_subagent_activity", "Inspect bounded tool activity from the recorded child transcript on demand. Look up a tool_call_id for detail and arguments or result slices; disambiguate duplicate IDs using recorded selectors.",
    commonToolSchemas.larva_subagent_activity, (input, { supervisor }, _ctx, _id, signal) => inspectPiSubagentActivity(supervisor.home, { ...input, signal }));
  register<SubagentCancelToolInput>("larva_subagent_cancel", "Cancel active local runs by exact task_id (omit expected_run_epochs unless guarding against a concurrent resume).",
    commonToolSchemas.larva_subagent_cancel, async (input, { supervisor }) => {
      const personas = new Map<string, string>();
      const data = await supervisor.cancel(input, (taskId, personaId) => { personas.set(taskId, personaId); });
      return toolResult(data, { ...data, results: data.results.map(item => {
        const persona_id = personas.get(item.task_id);
        return persona_id === undefined ? item : { ...item, persona_id };
      }) });
    });
}

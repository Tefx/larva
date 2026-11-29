import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isRecord } from "../core/predicates.ts";
import { isTerminal, waitStatusMatches } from "../runtime/outbox.ts";
import { paintSurface, presentSubagentResult, shortTaskId, terminalLines, terminalText, truncatePlain } from "./pi-tui-chrome.ts";

const PREVIEW_LINES = 8;

export function registerSubagentMessageRenderers(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  for (const type of ["larva-subagent-result", "larva-subagent-alert", "larva-subagent-uplink"]) {
    pi.registerMessageRenderer(type, (message, { expanded, outputPad }, theme) => {
      const details = isRecord(message.details) ? message.details : {};
      const alert = type === "larva-subagent-alert";
      const uplink = type === "larva-subagent-uplink";
      const report = uplink && details.mode === "report";
      const status = uplink ? report ? "report" : "needs input" : alert ? "stall suspected" : String(details.status ?? "result");
      const output = uplink ? details.message : details.result_text ?? details.result_preview;
      const error = isRecord(details.error) ? details.error.message : undefined;
      const diagnostic = isRecord(details.output_diagnostic) ? details.output_diagnostic.message : undefined;
      const artifact = isRecord(details.full_output_artifact) ? details.full_output_artifact.path : undefined;
      const metadata = expanded ? [details.task_id, artifact] : [];
      const notes = [...metadata, error, diagnostic].filter((value): value is string => typeof value === "string" && !!value);
      const title = terminalText(`Larva subagent ${status}: ${details.persona_id ?? "unknown"}`);
      const failed = !uplink && (status === "failed" || !!diagnostic);
      const pending = !failed && !report && status !== "success";
      const bg = failed ? "toolErrorBg" : pending ? "toolPendingBg" : "toolSuccessBg";
      const fg = failed ? "error" : pending ? "warning" : report ? "accent" : "success";
      // Only structured display data belongs in the card, not message.content's model preamble.
      const presentation = presentSubagentResult(typeof output === "string" && output ? output : alert
        ? "No recognized progress. The run can still recover." : uplink || notes.length ? "" : "No final subagent output is available.");
      return {
        invalidate: () => presentation.invalidate(),
        render(width) {
          const padding = Math.min(outputPad ?? 0, Math.max(0, Math.floor((width - 1) / 2)));
          const inner = Math.max(1, width - padding * 2);
          const pad = " ".repeat(padding);
          const body = [...notes.flatMap(note => terminalLines(note, inner)), ...presentation.render(inner)];
          const preview = expanded || body.length <= PREVIEW_LINES ? body
            : [...body.slice(0, PREVIEW_LINES - 1), "… [truncated]"];
          return ["", theme.fg(fg, theme.bold(title)), ...preview, ""].map(line =>
            paintSurface(`${pad}${truncateToWidth(line, inner, "…", true)}${pad}`, text => theme.bg(bg, text)));
        },
      };
    });
  }
}

const displayString = (value: unknown) => typeof value === "string" ? value : "";
const countLabel = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const compactId = (value: unknown) => `…${shortTaskId(displayString(value))}`;
const targetSummary = (value: unknown) => {
  const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  const label = countLabel(ids.length, "task");
  if (!ids.length) return label;
  if (ids.length === 1) return `${label} (${compactId(ids[0])})`;
  return `${label}: ${ids.slice(0, 2).map(compactId).join(", ")}${ids.length > 2 ? `, +${ids.length - 2}` : ""}`;
};
const duration = (ms: number) => ms > 60_000 && ms % 60_000 === 0 ? `${ms / 60_000}m`
  : ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`;

function callSummary(name: string, input: Record<string, unknown>): { label: string; preview?: string; handle?: string } {
  switch (name) {
    case "larva_subagent": {
      const handle = displayString(input.task_id);
      return { label: `larva_subagent -> ${displayString(input.persona_id)} [${handle ? "resume" : "spawn"}]`,
        preview: terminalText(displayString(input.task)).replace(/\s+/g, " ").trim(), handle };
    }
    case "larva_subagent_send": return { label: `send [${input.delivery === "follow_up" ? "follow up" : "steer"}] · ${compactId(input.task_id)}`,
      preview: displayString(input.message) };
    case "larva_parent": return { label: `parent [${displayString(input.mode)}]`, preview: displayString(input.message) };
    case "larva_subagent_wait": {
      const timeout = typeof input.timeout_ms === "number" ? input.timeout_ms : 10_000;
      return { label: `wait [${input.return_when ?? "all"} · ${timeout === 0 ? "0ms snapshot" : duration(timeout)}] · ${targetSummary(input.task_ids)}` };
    }
    case "larva_subagent_status": return { label: input.task_id ? `status · ${compactId(input.task_id)}`
      : `status · ${input.scope ?? "recent"}${input.limit !== undefined && input.limit !== 10 ? ` · limit ${input.limit}` : ""}` };
    case "larva_subagent_activity": return { label: ["activity", input.task_id && compactId(input.task_id), input.tool_name,
      input.tool_call_id && `${input.tool_call_id} (${input.segment_part ?? "result"})`, input.offset && `offset ${input.offset}`].filter(Boolean).join(" · ") };
    case "larva_subagent_cancel": return { label: `cancel · ${targetSummary(input.task_ids)}`, preview: displayString(input.reason) };
    case "larva_personas": return { label: input.query === undefined ? "personas" : `personas · "${displayString(input.query)}"` };
    case "larva_persona_switch": return { label: `Switch persona: ${displayString(input.persona_id)}${input.continue_task === true ? " [continue]" : ""}`,
      preview: displayString(input.reason) };
    default: return { label: name };
  }
}

function runSummary(run: Record<string, unknown>): string {
  const { status, phase, active_tool } = run;
  const tool = status === "running" && isRecord(active_tool) ? displayString(active_tool.name) : "";
  const state = status === "awaiting_input" ? "awaiting input" : status;
  return `${displayString(run.persona_id)} (${compactId(run.task_id)}) · ${state}${tool ? ` (${tool})` : ""}`
    + `${phase && phase !== status ? `/${phase}` : ""} · ${countLabel(Number(run.tool_call_count ?? 0), "call")}`;
}

function waitRunLine(run: Record<string, unknown>, observedAt: number): string {
  const marker = run.status === "awaiting_input" ? "?" : run.status === "success" ? "✓" : run.status === "failed" ? "✗"
    : run.status === "cancelled" || run.status === "cancelling" || run.phase === "stall_suspected" ? "⚠" : "●";
  // Older receipts have no observation time; show only elapsed time known from their snapshot.
  const end = isTerminal(run.status) || !Number.isFinite(observedAt) ? Date.parse(displayString(run.updated_at)) : observedAt;
  const elapsed = end - Date.parse(displayString(run.started_at));
  return `${marker} ${runSummary(run)}${elapsed >= 0 ? ` · ${duration(Math.floor(elapsed / 1000) * 1000)}` : ""}`;
}

function resultSummary(name: string, d: Record<string, unknown>, details: unknown, runs: Record<string, unknown>[], exactStatus: boolean, description: string): string {
  if (name === "larva_subagent_send" && (d.status === "queued" || d.status === "started")) {
    const delivery = d.delivery === "follow_up" ? "Follow-up" : "Steer";
    return `${delivery} ${d.status}${d.task_id ? ` · ${compactId(d.task_id)}` : ""}`;
  }
  if (name === "larva_parent") {
    if (d.status === "emitted") return "Report sent to parent";
    if (d.status === "awaiting_parent") return "Awaiting parent reply";
  }
  if (d.status === "accepted") return `Accepted${d.task_id ? ` (${compactId(d.task_id)})` : ""} — result will arrive by callback`;
  if (Array.isArray(details)) return countLabel(details.length, "matching persona");
  if (Array.isArray(d.results)) return d.results.flatMap(row => isRecord(row) && typeof row.outcome === "string"
    ? [row.outcome.replaceAll("_", " ")] : []).join(", ") || "No cancellation outcomes";
  if (Array.isArray(d.runs)) {
    const failures = Array.isArray(d.startup_failures) ? d.startup_failures.length : 0;
    const disk = Array.isArray(d.disk_sessions) ? d.disk_sessions : undefined;
    if (exactStatus && runs.length === 1 && !disk && !failures) return runSummary(runs[0]);
    return countLabel(disk?.length ?? runs.length, "session") + (failures ? ` · ${countLabel(failures, "startup failure")}` : "");
  }
  if (d.status === "ambiguous") return `${d.total_candidates_count} matching calls — select candidate`;
  if (Array.isArray(d.items)) return countLabel(d.items.length, "recorded call") + (d.has_more ? " · more available" : "");
  if (isRecord(d.call)) {
    const call = d.call;
    return [call.action ?? call.tool_name ?? "Recorded call details", isRecord(call.segment) && call.segment.part,
      call.is_error && "error", displayString(call.result_state).replaceAll("_", " ")].filter(Boolean).join(" · ");
  }
  if (d.ok === true) return `${d.persistent ? "Switched" : "Borrowed"}: ${d.persona_id}`;
  return typeof d.status === "string" ? d.status.replaceAll("_", " ") : description;
}

export function piToolRenderers(name: string, description: string): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  return {
    renderCall(args, theme) {
      const { label, preview, handle } = callSummary(name, isRecord(args) ? args : {});
      return {
        invalidate() {},
        render(width) {
          const header = truncatePlain(label, width);
          const tail = preview && truncatePlain(preview, width - visibleWidth(header) - 1);
          const lines = [theme.fg("accent", header) + (tail ? ` ${tail}` : "")];
          if (handle) {
            const full = `task_id: ${terminalText(handle)}`;
            lines.push(theme.fg("dim", truncatePlain(visibleWidth(full) <= width ? full : `task_id: ${compactId(handle)}`, width)));
          }
          return lines;
        },
      };
    },
    renderResult({ details, isError }, { expanded, isPartial }, theme, context) {
      const d = isRecord(details) ? details : {};
      const error = isRecord(d.error) ? displayString(d.error.message) : "";
      const failed = context?.isError || isError || !!error;
      const runs = Array.isArray(d.runs) ? d.runs.filter(isRecord) : [];
      const args = isRecord(context?.args) ? context.args : undefined;
      const wait = name === "larva_subagent_wait" && (isPartial || typeof d.ready === "boolean");
      const statusCard = name === "larva_subagent_status";
      const paused = wait || statusCard ? runs.filter(run => run.status === "awaiting_input") : [];
      const awaitingInput = paused.length > 0 || (wait && d.awaiting_input === true);
      const requestedMode = args?.return_when;
      const mode = requestedMode === "any" || requestedMode === "first_error" ? requestedMode : "all";
      const ratio = `${runs.filter(run => waitStatusMatches(run.status, mode)).length}/${runs.length}`;
      const observedAt = Date.parse(displayString(d.observed_at));
      const exactStatus = args === undefined || typeof args.task_id === "string";
      const result = resultSummary(name, d, details, runs, exactStatus, description);
      const pauseNote = awaitingInput ? " · awaiting input" : "";
      const summary = error || (wait ? isPartial ? `${awaitingInput ? "Awaiting input" : "Waiting…"} (${ratio} ready)`
        : d.timed_out ? `Wait timed out (${ratio} ready)${pauseNote}` : d.ready ? `Wait ready (${ratio})${pauseNote}`
        : awaitingInput ? `Awaiting input (${ratio} ready)` : `Wait not ready (${ratio})`
        : isPartial ? "Working…" : statusCard && awaitingInput ? exactStatus && runs.length === 1 ? "Awaiting input"
          : `Awaiting input · ${result}` : result);
      const color = failed ? "error" : isPartial || d.timed_out || awaitingInput
        || d.status === "accepted" || d.status === "awaiting_parent" ? "warning" : "accent";
      const { task_id, ...receipt } = d;
      const accepted = d.status === "accepted" && typeof task_id === "string";
      const json = expanded && details !== undefined && !isPartial ? JSON.stringify(accepted ? receipt : details, null, 2) : undefined;
      // Keep coordination receipts plain so expansion also preserves the native tool background.
      const coordination = name === "larva_subagent_send" || name === "larva_parent";
      const body = json !== undefined && !coordination ? presentSubagentResult(json) : undefined;
      // Put actionable pauses inside the compact card's five-run window.
      const compactRuns = wait && !body ? [...paused, ...runs.filter(run => run.status !== "awaiting_input")] : paused;
      return {
        invalidate() { body?.invalidate(); },
        render(width) {
          const lines = [theme.fg(color, truncatePlain(summary, width))];
          if (!failed) {
            for (const run of compactRuns.slice(0, 5)) {
              const line = truncatePlain(waitRunLine(run, observedAt), width);
              if (run.status === "awaiting_input") {
                lines.push(theme.fg("warning", line));
                const question = isRecord(run.pending_input) ? displayString(run.pending_input.message) : "";
                if (question) lines.push(truncatePlain(`  Pending input: ${question}`, width));
              } else lines.push(line);
            }
            if (compactRuns.length > 5) lines.push(truncatePlain(`… +${compactRuns.length - 5} more`, width));
          }
          if (body) return [...lines, ...(accepted ? terminalLines(task_id, width) : []), ...body.render(width)];
          if (json !== undefined && coordination) lines.push(...terminalLines(json, width).map(line => truncatePlain(line, width)));
          return lines;
        },
      };
    },
  };
}

import type { EntryRenderOptions, ExtensionAPI, MessageRenderOptions, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isRecord } from "../core/predicates.ts";
import { isTerminal, waitStatusMatches } from "../runtime/outbox.ts";
import { expandNotice, paintBoxLine, paintSurface, presentSubagentResult, shortTaskId, subagentIdentities,
  subagentIdentity, terminalLines, terminalText, truncatePlain } from "./pi-tui-chrome.ts";

type Fields = Record<string, unknown>;
type Color = Parameters<Theme["fg"]>[0];
const fields = (value: unknown): Fields => isRecord(value) ? value : {};
const rows = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
const str = (value: unknown) => typeof value === "string" ? value : "";
const optionalText = (value: unknown) => str(value) || undefined;
const human = (value: unknown) => str(value).replaceAll("_", " ");
const identity = (row: Fields) => ({ task_id: optionalText(row.task_id), run_epoch: optionalText(row.run_epoch), persona_id: optionalText(row.persona_id) });
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const join = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(" · ");
const duration = (ms: number) => ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000}m` : ms >= 1_000 ? `${ms / 1_000}s` : `${ms}ms`;
const message = (value: unknown) => str(fields(value).message);
const valueLine = (label: string, value: unknown) => typeof value === "string" || typeof value === "number" ? `${label}: ${value}` : "";

export function registerSubagentMessageRenderers(pi: Pick<ExtensionAPI, "registerMessageRenderer" | "registerEntryRenderer" | "getSettings">): void {
  const telemetry = ["larva-subagent-alert", "larva-subagent-uplink"] as const;
  const card = (type: typeof telemetry[number] | "larva-subagent-result", data: unknown,
    options: EntryRenderOptions & Partial<Pick<MessageRenderOptions, "outputPad">>, theme: Theme) => {
    const d = fields(data);
    const outputPad = options.outputPad ?? pi.getSettings?.()?.outputPad ?? 1;
    const alert = type === "larva-subagent-alert", uplink = type === "larva-subagent-uplink";
    const informational = uplink && (d.mode === "report" || d.mode === "notify");
    const status = uplink ? d.mode === "notify" ? "notice" : d.mode === "report" ? "report" : "needs input"
      : alert ? "stall suspected" : str(d.status) || "result";
    const diagnostics = [message(d.error), message(d.output_diagnostic)].filter(Boolean);
    const artifact = valueLine("Artifact", fields(d.full_output_artifact).path);
    const footers = [artifact, artifact && "Full output: /larva-subagent → Output", valueLine("Session", d.task_id),
      uplink && valueLine("Run epoch", d.run_epoch)].filter((line): line is string => !!line);
    const title = join(`Larva subagent ${status}`, subagentIdentity(identity(d)));
    const failed = !uplink && (status === "failed" || !!d.output_diagnostic);
    const pending = !failed && !informational && status !== "success";
    const bg = failed ? "toolErrorBg" : pending ? "toolPendingBg" : "toolSuccessBg";
    const fg = failed ? "error" : pending ? "warning" : informational ? "accent" : "success";
    const output = str(uplink ? d.message : d.result_text ?? d.result_preview);
    const presentation = presentSubagentResult(output || (alert ? "No recognized progress. The run can still recover."
      : uplink || diagnostics.length ? "" : "No final subagent output is available."));
    return {
      invalidate: () => presentation.invalidate(),
      render(width: number) {
        const padding = Math.min(outputPad, Math.floor((width - 1) / 2));
        const inner = width - padding * 2, pad = " ".repeat(padding);
        const styled = (source: string, color: Color, bold = false) => terminalLines(source, inner)
          .map(line => paintBoxLine(line, inner, theme, color, bold));
        const body = presentation.render(inner);
        const preview = body.slice(0, 8);
        const hidden = body.length - preview.length;
        const lines = ["", ...styled(title, fg, true), ...diagnostics.flatMap(note => styled(note, fg)),
          ...(d.output_state === "artifactized" ? styled("Preview — full output saved to artifact", "warning") : []),
          ...(options.expanded ? body : preview), ...(options.expanded
            ? footers.flatMap(footer => styled(footer, "muted"))
            : hidden || footers.length ? [expandNotice(hidden ? count(hidden, "more line") : "details", inner, theme, options)] : []), ""];
        return lines.map(line => paintSurface(`${pad}${truncateToWidth(line, inner, "…", true)}${pad}`, text => theme.bg(bg, text)));
      },
    };
  };
  for (const type of ["larva-subagent-result", ...telemetry] as const) {
    pi.registerMessageRenderer(type, (entry, options, theme) => card(type, entry.details, options, theme));
  }
  if (typeof pi.registerEntryRenderer === "function") for (const type of telemetry) {
    pi.registerEntryRenderer(type, (entry, options, theme) => card(type, entry.data, options, theme));
  }
}

/** The preview and its disclosure signal come from the same width-specific projection. */
function layout(width: number, expanded: boolean) {
  const lines: { text: string; color: Color; bold?: boolean }[] = [];
  let hidden = false;
  const emit = (wrapped: readonly string[], color: Color, limit = Infinity, bold = false) => {
    if (!expanded && wrapped.length > limit) {
      hidden = true;
      for (const text of wrapped.slice(0, limit)) lines.push({ text, color, bold });
    } else for (const text of wrapped) lines.push({ text, color, bold });
  };
  const add = (text: string, color: Color = "toolOutput", limit?: number, bold?: boolean) => {
    if (text) emit(terminalLines(text, width), color, limit, bold);
  };
  const label = (head: string, id: string, rest: string, color: Color, lead = " · ", trail = " · ") => {
    const combined = [head, id].filter(Boolean).join(lead) + (rest ? (head || id ? trail : "") + rest : "");
    if (!id || visibleWidth(terminalText(combined)) <= width) return add(combined, color);
    add(head, color);
    add(id, color);
    add(rest, color);
  };
  const group = <T>(items: readonly T[], limit: number, render: (item: T, index: number) => void) => {
    if (!expanded && items.length > limit) hidden = true;
    (expanded ? items : items.slice(0, limit)).forEach(render);
  };
  return { emit, add, label, group, expanded, get hidden() { return hidden; },
    paint: (theme: Theme) => lines.map(({ text, color, bold }) => paintBoxLine(text, width, theme, color, bold)) };
}
type Layout = ReturnType<typeof layout>;

function callView(name: string, args: Fields, display: Fields, width: number, expanded: boolean) {
  const view = layout(width, expanded);
  const { add, label, group } = view;
  const head = (text: string) => add(text, "accent");
  const target = subagentIdentity({ task_id: optionalText(args.task_id),
    persona_id: optionalText(args.persona_id) ?? optionalText(display.session_persona_id ?? display.persona_id) });
  const ids = Array.isArray(args.task_ids) ? args.task_ids.filter((id): id is string => typeof id === "string") : [];
  const targetCount = count(ids.length, "task");
  switch (name) {
    case "larva_subagent":
      head(`subagent -> ${str(args.persona_id)} [${args.task_id ? `resume #${shortTaskId(str(args.task_id))}` : "spawn"}]`);
      add(str(args.task), "toolOutput", 2);
      for (const [label, key] of [["cwd", "cwd"], ["No progress timeout (ms)", "no_progress_timeout_ms"], ["Stall alert (ms)", "stall_alert_ms"]]) {
        add(valueLine(label, args[key]), "muted", 0);
      }
      break;
    case "larva_subagent_send":
      label(`send [${args.delivery === "follow_up" ? "follow-up" : "steer"}] ->`, target, "", "accent", " ");
      add(str(args.message), "toolOutput", 2);
      break;
    case "larva_subagent_wait": {
      const timeout = typeof args.timeout_ms === "number" ? args.timeout_ms : 10_000;
      head(`wait [${args.return_when ?? "all"} · ${timeout === 0 ? "Snapshot (0ms)" : duration(timeout)}] · ${targetCount}`);
      group(subagentIdentities(ids.map(task_id => ({ task_id })), width), 2, head);
      break;
    }
    case "larva_subagent_status":
      if (args.task_id) label("status", target, "", "accent");
      else head(join(`status · ${args.scope ?? "recent"}`, typeof args.limit === "number" && `limit ${args.limit}`));
      break;
    case "larva_subagent_activity":
      label("activity", target, join(valueLine("Tool", args.tool_name), valueLine("Call", args.tool_call_id),
        args.tool_call_id ? `part: ${args.segment_part ?? "result"}` : "", valueLine("offset", args.offset)), "accent");
      break;
    case "larva_subagent_cancel":
      head(`cancel · ${targetCount}`);
      add(str(args.reason), "toolOutput", 2);
      break;
    case "larva_persona_switch":
      head(`switch persona -> ${str(args.persona_id)}${args.continue_task === true ? " [continue requested]" : ""}`);
      add(str(args.reason), "toolOutput", 2);
      break;
    case "larva_personas": head(args.query === undefined ? "personas" : `personas · "${str(args.query)}"`); break;
    case "larva_parent":
      head(`parent [${str(args.mode)}]`);
      add(str(args.message), "toolOutput", 2);
      break;
    default: head(name);
  }
  return view;
}

function runView(view: Layout, run: Fields, id: string, wait: boolean, observedAt: number) {
  const paused = run.status === "awaiting_input", failed = run.status === "failed";
  const phase = run.phase !== run.status ? human(run.phase) : "";
  const tool = run.status === "running" ? str(fields(run.active_tool).name) : "";
  const state = human(run.status) + (tool ? ` (${tool})` : "") + (phase ? `/${phase}` : "");
  const end = isTerminal(run.status) || !Number.isFinite(observedAt) ? Date.parse(str(run.updated_at)) : observedAt;
  const elapsed = end - Date.parse(str(run.started_at));
  const marker = paused ? "?" : failed ? "✗" : run.status === "success" ? "✓"
    : run.status === "cancelled" || run.status === "cancelling" || run.phase === "stall_suspected" ? "⚠" : "●";
  view.label(wait ? marker : "", id, join(wait ? `Execution: ${state}` : state, count(Number(run.tool_call_count ?? 0), "call"),
    wait && elapsed >= 0 && duration(Math.floor(elapsed / 1_000) * 1_000)), paused ? "warning" : failed ? "error" : "accent", " ");
  if (wait) {
    const output = human(run.output_state);
    if (output) view.add(`Output: ${output}`, run.output_state === "delivery_failed" || run.output_state === "evicted" ? "warning" : "muted");
    if (run.cleanup_unconfirmed === true) view.add("Cleanup unconfirmed", "warning");
  }
  if (!wait && (run.model || run.thinking)) view.add(`Route: ${str(run.model) || "unknown"} (${str(run.thinking) || "unknown"})`, "muted", 0);
  const notes = [["Pending input", message(run.pending_input), "warning"],
    ["Error", message(run.error), "error"], ["Output diagnostic", message(run.output_diagnostic), "warning"]] as const;
  view.group(notes.filter(([, text]) => text), 1, ([label, text, color]) => view.add(`${label}: ${text}`, color, 1));
  if (wait && isTerminal(run.status)) {
    const artifact = valueLine("Full output artifact", fields(run.full_output_artifact).path);
    const output = str(run.result_text ?? run.result_preview);
    if (output) {
      if (run.output_state === "artifactized") view.add("Preview — full output saved to artifact", "warning");
      view.add(output, "text", 2);
    }
    if (artifact) {
      view.add(artifact, "muted", 0);
      view.add("Full output: /larva-subagent → Output", "muted", 0);
    }
  }
}

function fleetView(view: Layout, d: Fields, args: Fields, wait: boolean, partial: boolean, width: number) {
  const runs = rows(d.runs), disk = rows(d.disk_sessions), failures = rows(d.startup_failures);
  const ask = wait && isRecord(d.ask_unblock) ? d.ask_unblock : undefined;
  const labels = subagentIdentities([...runs, ...disk, ...(ask ? [ask] : [])].map(identity), width);
  const active = runs.map((run, index) => ({ run, id: labels[index] }));
  const paused = active.filter(({ run }) => run.status === "awaiting_input");
  if (wait) {
    const mode = args.return_when === "any" || args.return_when === "first_error" ? args.return_when : "all";
    const ready = runs.filter(run => waitStatusMatches(run.status, mode)).length;
    const awaitingInput = paused.length > 0 || d.awaiting_input === true || !!ask;
    const noErrors = mode === "first_error" && !partial && d.ready === false && d.timed_out === false && !awaitingInput
      && runs.length > 0 && runs.every(run => run.status === "success");
    view.add(join(partial && "Waiting…", args.timeout_ms === 0 && "Snapshot", d.ready === true && "Ready", d.timed_out === true && "Timed out",
      awaitingInput && "Awaiting input", noErrors && "No errors", `${ready}/${runs.length} ready (execution)`), "warning");
    if (ask) {
      view.label("Question from outside wait targets", labels[runs.length + disk.length], "", "warning");
      const question = message(ask.pending_input);
      if (question) view.add(`Pending input: ${question}`, "warning", 1);
    }
    const observedAt = Date.parse(str(d.observed_at));
    view.group([...paused, ...active.filter(({ run }) => run.status !== "awaiting_input")], 5,
      ({ run, id }) => runView(view, run, id, true, observedAt));
    return;
  }
  if (!args.task_id || runs.length + disk.length !== 1) {
    view.add(join(count(runs.length + disk.length, "session"), failures.length > 0 && count(failures.length, "startup failure")), "accent");
  }
  view.group([...active.map(({ run, id }) => () => runView(view, run, id, false, NaN)), ...disk.map((row, index) => () => {
    view.label("", labels[runs.length + index], str(row.lock_state), "accent");
    view.add(valueLine("Workspace", row.cwd), "muted", 0);
    if (row.cwd_exists === false) view.add("Missing workspace", "warning", 0);
    view.add(valueLine("Updated", row.updated_at), "muted", 0);
    if (args.scope === "disk" || args.task_id) view.add(valueLine("Task ID", row.task_id), "muted", 0);
  })], 5, render => render());
  view.group(failures, 0, row => view.add(join(`Startup failed: ${str(row.persona_id)}`, optionalText(row.updated_at),
    optionalText(fields(row.error).code), message(row.error)), "error"));
}

const graphemes = new Intl.Segmenter();
function sliceLines(text: string, width: number): string[] {
  // Unlike prose wrapping, a recorded slice must retain spaces at line boundaries.
  return text.split("\n").flatMap(raw => {
    const lines: string[] = [];
    let line = "", used = 0;
    for (const { segment } of graphemes.segment(terminalText(raw))) {
      const cells = visibleWidth(segment);
      const glyph = cells > width ? "…" : segment, size = cells > width ? 1 : cells;
      if (used + size > width) { lines.push(line); line = ""; used = 0; }
      line += glyph;
      used += size;
    }
    lines.push(line);
    return lines;
  });
}

function completeSegment(text: string): string {
  const format = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value, null, 2);
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return format(value);
    return Object.entries(value).map(([label, item]) => {
      if (value.role === "toolResult" && label === "content" && Array.isArray(item)) {
        return item.map(part => fields(part).type === "text" ? str(fields(part).text) : format(part)).join("\n");
      }
      return `${label}: ${format(item)}`;
    }).join("\n") || "{}";
  } catch { return text; }
}

function activityView(view: Layout, d: Fields, width: number) {
  const { add, group, emit } = view;
  const diagnostics = rows(d.diagnostics);
  const candidates = (value: unknown, timestamp: string) => group(rows(value), 0, row => add(join(
    `Index ${row.index}`, valueLine("Entry", row.entry_id), valueLine("Line", row.line_number), optionalText(row[timestamp]), row.is_error === true && "error"), "muted"));
  if (Array.isArray(d.items)) {
    const items = rows(d.items);
    add(join(count(items.length, "recorded call"), d.session_persona_id ? `session: ${d.session_persona_id}` : ""), "accent");
    if (!view.expanded) group(items, 3, item => {
      const summary = join(optionalText(item.tool_name), str(item.action), human(item.result_state) || (item.is_error === true ? "error" : ""));
      emit([truncatePlain(terminalText(summary), width)], "accent");
    });
    group(items, 0, item => {
      add(join(optionalText(item.tool_name), valueLine("Call ID", item.call_id), optionalText(item.call_timestamp),
        typeof item.duration_ms === "number" && duration(item.duration_ms)), "muted");
      add(valueLine("Action", item.action));
      add(`Result: ${join(str(item.result), human(item.result_state), item.is_error === true && "error") || "recorded"}`, item.is_error === true ? "error" : "toolOutput");
      if (item.upstream_truncated === true) add("Recording truncated upstream", "warning");
    });
    if (d.has_more === true) add("More recorded calls available", "muted", 0);
  } else if (isRecord(d.call)) {
    const call = d.call, segment = fields(call.segment);
    add(join(str(call.tool_name), optionalText(segment.part) ?? (human(call.result_state) || "recorded"), call.is_error === true && "error"), "accent");
    if (call.result_state && segment.part) add(`Result: ${human(call.result_state)}`, "warning");
    if (segment.part) {
      const paged = segment.offset !== 0 || segment.has_more === true;
      const text = str(segment.text);
      if (paged) {
        add(`[UTF-16 ${segment.offset} .. ${Number(segment.offset) + Number(segment.length)} / ${segment.total_chars}]`, "muted", 0);
        emit(sliceLines(text, width), "toolOutput", 2);
      } else add(completeSegment(text), "toolOutput", 2);
    }
    add(valueLine("Call ID", call.call_id), "muted", 0);
    for (const part of ["call", "result"]) {
      const location = fields(call[`${part}_location`]);
      if (location.line_number !== undefined) add(join(`${part === "call" ? "Call" : "Result"} line ${location.line_number}`,
        valueLine("Entry", location.entry_id), optionalText(call[`${part}_timestamp`])), "muted", 0);
    }
    candidates(call.result_candidates, "result_timestamp");
    if (call.result_state === "ambiguous") add(`${call.result_candidates_count} result candidates — select result index`, "warning", 0);
    if (call.upstream_truncated === true || segment.upstream_truncated === true) add("Recording truncated upstream", "warning", 0);
  } else if (d.status === "ambiguous") {
    add(`${d.total_candidates_count} matching calls — select index or entry_id`, "warning");
    candidates(d.candidates, "call_timestamp");
    add(str(d.selection), "muted", 0);
    if (d.candidates_truncated === true) add("Additional candidates not shown", "warning", 0);
  } else {
    add(join(message(d.error) || human(d.status), count(Number(d.total_diagnostics_count ?? diagnostics.length), "diagnostic")), "error");
  }
  if (d.inspection_complete === false) add("Inspection incomplete", "warning", 0);
  group(diagnostics, 0, row => add(join(human(row.kind), message(row)), "warning"));
}

function resultView(name: string, d: Fields, details: unknown, args: Fields, view: Layout, width: number, partial: boolean, description: string) {
  const { add, label, group, emit } = view;
  const id = subagentIdentity(identity({ ...args, ...d }));
  switch (name) {
    case "larva_subagent": label("Accepted", id, "— result pending", "warning", " · ", " "); break;
    case "larva_subagent_send": label(`${d.delivery === "follow_up" ? "Follow-up" : "Steer"} ${str(d.status)}`, id, "", "accent"); break;
    case "larva_subagent_wait":
    case "larva_subagent_status": fleetView(view, d, args, name === "larva_subagent_wait", partial, width); break;
    case "larva_subagent_activity": activityView(view, d, width); break;
    case "larva_subagent_cancel": {
      const results = rows(d.results), guards = new Map(rows(args.expected_run_epochs).map(row => [row.task_id, row.run_epoch]));
      const labels = subagentIdentities(results.map(row => identity({ run_epoch: guards.get(row.task_id), ...row })), width);
      for (const outcome of ["cancelled", "already_terminal", "cleanup_unconfirmed", "not_found"]) {
        const total = results.filter(row => row.outcome === outcome).length;
        if (total) add(`${total} ${human(outcome)}`, outcome === "cleanup_unconfirmed" ? "warning" : "accent");
      }
      group(results, 0, (row, index) => {
        label("", labels[index], human(row.outcome), row.outcome === "cleanup_unconfirmed" ? "warning" : "accent");
        add(message(row.error), "error");
      });
      break;
    }
    case "larva_persona_switch": add(d.from_persona_id === d.persona_id ? `Already active: ${d.persona_id}`
      : `${d.persistent ? "Switched" : "Borrowed"}: ${d.from_persona_id ?? "none"} -> ${d.persona_id}${d.terminate === true ? " [continuing]" : ""}`, "accent"); break;
    case "larva_personas": {
      const personas = rows(details);
      add(`${personas.length} matching personas`, "accent");
      if (!view.expanded && personas.length) emit([truncatePlain(personas.map(persona => str(persona.id)).join(", "), width)], "muted");
      group(personas, 0, persona => {
        const spawn = Array.isArray(persona.can_spawn) ? persona.can_spawn.join(", ") : String(persona.can_spawn);
        add(`${persona.id} · ${persona.model} (${persona.thinking}) · spawn: ${spawn}`, "accent");
        add(str(persona.description));
      });
      break;
    }
    case "larva_parent":
      if (d.status === "awaiting_parent") add("Awaiting parent reply", "warning");
      else add(args.mode === "notify" ? "Parent notice emitted · no reply required" : "Progress report emitted", "accent");
      break;
    default: add(partial ? "Working…" : human(d.status) || description, "accent");
  }
}

function errorText(text: string): string {
  try {
    const parsed = fields(JSON.parse(text));
    if (isRecord(parsed.error)) return message(parsed.error) || "Tool call failed.";
  } catch { /* The host may already have supplied a plain message. */ }
  return text || "Tool call failed.";
}

export function piToolRenderers(name: string, description: string): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  return {
    renderCall(args, theme, context) {
      return { invalidate() {}, render: width => callView(name, fields(args), fields(context?.state?.display), width, context?.expanded === true).paint(theme) };
    },
    renderResult({ content, details, isError }, { expanded, isPartial }, theme, context) {
      const d = fields(details), args = fields(context?.args);
      // Pi constructs the call before the result. The call reads this at render time,
      // while the result uses its own receipt immediately (including on cold replay).
      if (context?.state) context.state.display = d;
      const activityOutcome = name === "larva_subagent_activity" && ["failed", "not_found", "partial"].includes(str(d.status));
      const structured = Array.isArray(d.results) || Array.isArray(d.runs) || activityOutcome
        || (name === "larva_subagent_activity" && (Array.isArray(d.items) || isRecord(d.call) || d.status === "ambiguous"));
      const error = !structured && (isRecord(d.error) || ((isError || context?.isError) && !Object.keys(d).length && !Array.isArray(details)))
        ? message(d.error) || errorText(content?.flatMap(item => item.type === "text" ? [item.text] : []).join("\n") ?? "") : "";
      return {
        invalidate() {},
        render(width) {
          const view = layout(width, expanded);
          if (error) view.add(error, "error");
          else resultView(name, d, details, args, view, width, isPartial, description);
          const lines = view.paint(theme);
          if (!expanded && (view.hidden || callView(name, args, d, width, false).hidden)) lines.push(expandNotice("details", width, theme, context));
          return lines;
        },
      };
    },
  };
}

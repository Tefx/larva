import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { inspectSubagentActivity } from "../activity/inspector.ts";
import { toErrorEnvelope } from "../core/errors.ts";
import type { ActivityCallItem, ActivityQuery, ActivitySegment, DiskSessionSummary, RunSnapshot, SubagentStatusOutput } from "../core/types.ts";
import { classifyRun, isTerminal, runRowAction } from "../runtime/outbox.ts";
import type { SubagentSupervisor } from "../runtime/supervisor.ts";
import { scanDiskSessions } from "../store/session-index.ts";
import { createSessionLeaseStore } from "../store/session-lease.ts";
import { centeredOverlay, fieldLines, modalFrame, subagentIdentities, terminalLines, terminalText } from "./pi-tui-chrome.ts";

type Row = RunSnapshot | DiskSessionSummary;
const scopes = ["Active", "Recent", "Disk"] as const;
const tabs = ["Summary", "Prompt", "Output", "Timeline", "Metadata"] as const;
const tabKeys = ["1", "2", "3", "4", "5"] as const;
type RowAction = NonNullable<ReturnType<typeof runRowAction>>;
const actions = {
  cancel: { label: "Cancel", heading: "⚠ CANCEL SUBAGENT?", reason: "Cancelled from the Subagent Console." },
  retry_cleanup: { label: "Retry cleanup", heading: "⚠ RETRY CLEANUP?", reason: "Retry cleanup from the Subagent Console." },
} satisfies Record<RowAction, { label: string; heading: string; reason: string }>;
const terminalMarker = { success: "✓", failed: "✗", cancelled: "⚠" } as const;
const key = (row: Row) => JSON.stringify([row.task_id, "run_epoch" in row ? row.run_epoch : null]);
function time(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return terminalText(value);
  const date = new Date(parsed), today = new Date();
  const pad = (part: number) => String(part).padStart(2, "0");
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
    ? `${clock}:${pad(date.getSeconds())}` : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

function statusBadge(item: RunSnapshot): { badge: string; color: "accent" | "warning" | "success" | "error" } {
  if (classifyRun(item) === "unsettled") return { badge: "⚠ cln ", color: "warning" };
  switch (item.status) {
    case "accepted": return { badge: "… acc ", color: "accent" };
    case "running": return item.phase === "stall_suspected" ? { badge: "⚠ stl ", color: "warning" } : { badge: "▶ run ", color: "accent" };
    case "awaiting_input": return { badge: "? ask ", color: "warning" };
    case "cancelling": return { badge: "■ cxl ", color: "warning" };
    case "success": return { badge: "✓ ok  ", color: "success" };
    case "failed": return { badge: "✗ err ", color: "error" };
    case "cancelled": return { badge: "⚠ cnc ", color: "warning" };
  }
}

function progressTag(item: RunSnapshot): string {
  if (isTerminal(item.status)) return "";
  if (item.active_tool) return ` [${terminalText(item.active_tool.name)}]`;
  if (item.status === "awaiting_input") return " [awaiting input]";
  if (item.phase === "starting" || item.phase === "stall_suspected") return ` [${terminalText(item.phase.replaceAll("_", " "))}]`;
  return "";
}

const diskStatus = (row: DiskSessionSummary) => row.lock_state === "unlocked" ? "Recorded session" : `Busy (${row.lock_state})`;

async function listScope(supervisor: SubagentSupervisor, scope: typeof scopes[number]): Promise<SubagentStatusOutput> {
  if (scope === "Disk") return { runs: [], startup_failures: [], disk_sessions: await scanDiskSessions(supervisor.home, createSessionLeaseStore(supervisor.home)) };
  const fleet = supervisor.captureFleet();
  const snapshot = await supervisor.status({ scope: scope === "Active" ? "active" : "recent", limit: 25 });
  const seen = new Set(snapshot.runs.map(key));
  const extra = fleet.filter(row => !seen.has(JSON.stringify([row.task_id, row.run_epoch])));
  // Keep the public tool's page limit; fill the workbench with exact live epochs.
  for (let i = 0; i < extra.length; i += 25) {
    const page = await Promise.allSettled(extra.slice(i, i + 25).map(row => supervisor.pinned(row.task_id, row.run_epoch)));
    for (const result of page) if (result.status === "fulfilled" && "status" in result.value) snapshot.runs.push(result.value);
  }
  return snapshot;
}

export async function openSubagentConsole(ctx: ExtensionContext, supervisor: SubagentSupervisor, taskId?: string): Promise<void> {
  let cleanup: (() => void) | undefined;
  try {
    await ctx.ui.custom<void>((tui, theme, _keys, done) => {
      let scope = 1, tab = 0, exact = taskId;
      let mode: "selector" | "detail" | "failures" = taskId ? "detail" : "selector";
      const activeTab = () => tabs[tab];
      const textSource = () => activeTab() === "Prompt" ? "prompt" : activeTab() === "Output" ? "output" : undefined;
      const dim = (text: string) => theme.fg("dim", text);
      const accent = (text: string) => theme.fg("accent", theme.bold(text));
      let snapshot: SubagentStatusOutput | undefined, loadError: string | undefined;
      let closed = false, generation = 0;
      let refresh: () => Promise<void>;
      let selected: string | undefined, scroll = 0, viewport = 1;
      let action: ({ row: RunSnapshot; operation: RowAction } & ({ kind: "confirm"; offset: number } | { kind: "pending" })) | undefined;
      let actionStatus: string | undefined;
      type Hit = { row: Row; start: number; end: number; actionEnd: number };
      let pressed: { row: Row; button: boolean; x: number; y: number } | undefined;
      const hitRows = new Map<number, Hit>();
      let following = true;
      let textPage: { result?: Awaited<ReturnType<SubagentSupervisor["readRunTextSlice"]>> } | undefined;
      let recorded: { items: ActivityCallItem[]; index: number; cursor: string; more: boolean; incomplete: boolean } | undefined;
      let segment: ({ part: "args" | "result"; incomplete: boolean }
        & ({ kind: "page"; page: ActivitySegment } | { kind: "error"; message: string })) | undefined;
      let detailRequest = 0, detailLoading = false;
      const repaint = () => { if (!closed) tui.requestRender(); };
      const rows = (): Row[] => snapshot?.disk_sessions ?? snapshot?.runs ?? [];
      const row = () => rows().find(item => key(item) === selected);
      const resetDetail = () => { scroll = 0; textPage = recorded = segment = undefined; detailRequest++; detailLoading = false; };
      const select = (next: Row | undefined) => {
        const id = next && key(next);
        if (selected !== id) { selected = id; following = true; resetDetail(); }
      };
      const readPage = async (offset = 0, source_version?: string) => {
        const current = row(), source = textSource();
        if (mode !== "detail" || !current || !source) return;
        const id = ++detailRequest;
        textPage = {}; repaint();
        const result = await supervisor.readRunTextSlice({ task_id: current.task_id,
          run_epoch: "run_epoch" in current ? current.run_epoch : undefined, source, offset, source_version }).catch(() => ({ state: "unavailable" as const }));
        if (closed || detailRequest !== id) return;
        textPage = { result };
        scroll = 0; repaint();
      };
      // Coalesce notifications even during the initial load, independently for each scope.
      const loadScope = () => {
        const epoch = ++generation, task = exact, view = scopes[scope];
        snapshot = undefined; loadError = undefined; pressed = undefined;
        select(undefined); resetDetail();
        let refreshing = false, queued = false;
        const current = () => !closed && epoch === generation;
        refresh = async () => {
          queued = true;
          if (refreshing || !current()) return;
          refreshing = true;
          try {
            while (queued && current()) {
              queued = false;
              try {
                const next = await (task ? supervisor.status({ task_id: task }) : listScope(supervisor, view));
                if (!current()) return;
                const before = row();
                snapshot = next; loadError = undefined;
                // A user's selection is a run instance, not whichever run takes its list position.
                if (!selected) select(rows()[0]);
                const after = row();
                if (after && (!textPage || (activeTab() === "Output" && "run_epoch" in after && before && "run_epoch" in before && before.output_state !== after.output_state))) void readPage();
              } catch (error) {
                if (!current()) return;
                loadError = toErrorEnvelope(error).error.message;
              }
              repaint();
            }
          } finally { refreshing = false; }
        };
        void refresh();
        repaint();
      };
      const unsubscribe = supervisor.subscribe(() => {
        if (exact || scopes[scope] !== "Disk") void refresh();
        else if (mode === "selector") repaint(); // The live count changes without rescanning Disk.
      });
      cleanup = () => {
        if (closed) return;
        closed = true; unsubscribe(); done();
      };
      loadScope();
      const move = (delta: number) => {
        const list = rows(), index = list.findIndex(item => key(item) === selected);
        select(list[Math.max(0, Math.min(list.length - 1, index + delta))]);
        void readPage(); repaint();
      };
      const changeTab = (next: number) => {
        if (mode === "detail" && tab === next) return;
        mode = "detail"; tab = next; pressed = undefined;
        resetDetail(); void readPage(); repaint();
      };
      const setMode = (next: typeof mode) => {
        mode = next; pressed = undefined;
        resetDetail(); void readPage(); repaint();
      };
      const scrollBy = (delta: number) => {
        if (mode === "selector" && rows().length && !loadError) { move(delta); return; }
        if (mode === "detail" && activeTab() === "Timeline" && !recorded) following = false;
        scroll = Math.max(0, scroll + delta); repaint();
      };
      const ask = (target: Row | undefined) => {
        if (!target || !("run_epoch" in target)) return;
        const operation = runRowAction(target);
        if (!operation) return;
        action = { kind: "confirm", row: target, operation, offset: 0 }; actionStatus = undefined; repaint();
      };
      const cancel = async (target: RunSnapshot, operation: RowAction) => {
        action = { kind: "pending", row: target, operation }; repaint();
        try {
          const { task_id, run_epoch } = target;
          const { label, reason } = actions[operation];
          const { results } = await supervisor.cancel({ task_ids: [task_id], expected_run_epochs: [{ task_id, run_epoch }], reason });
          actionStatus = `${label}: ${results[0].outcome.replaceAll("_", " ")}`;
        } catch (error) { actionStatus = toErrorEnvelope(error).error.message; }
        finally { action = undefined; if (!closed) { void refresh(); repaint(); } }
      };
      const inspectRecorded = async (part?: "args" | "result", page?: ActivitySegment) => {
        const current = row();
        if (!current || detailLoading) return;
        const id = ++detailRequest;
        detailLoading = true; repaint();
        const item = recorded?.items[recorded.index];
        const args: ActivityQuery = { task_id: current.task_id, ...(part && item ? {
          tool_call_id: item.call_id, disambiguation_index: item.disambiguation_index, segment_part: part,
          ...(page?.continuation_offset !== undefined && { offset: page.continuation_offset, source_version: page.source_version }),
        } : { limit: 20, cursor: recorded?.cursor }) };
        try {
          const result = await inspectSubagentActivity(supervisor.home, args);
          if (closed || detailRequest !== id) return;
          if (result.status === "success" && "items" in result) {
            recorded = { items: result.items, index: 0, cursor: result.cursor, more: result.has_more, incomplete: result.inspection_complete === false }; segment = undefined;
          } else if (part) {
            const base = { part, incomplete: result.inspection_complete === false };
            if (result.status === "success" && "call" in result && result.call.segment) segment = { ...base, kind: "page", page: result.call.segment };
            else segment = { ...base, kind: "error", message: "error" in result ? result.error.message : "No unambiguous saved segment. Inspect the transcript for details." };
          } else actionStatus = "error" in result ? result.error.message : "No recorded activity.";
          scroll = 0;
        } catch (error) {
          if (!closed && detailRequest === id) actionStatus = toErrorEnvelope(error).error.message;
        } finally { if (detailRequest === id) { detailLoading = false; repaint(); } }
      };
      const unavailable = () => loadError ?? (!snapshot ? "Loading…" : selected
        ? "Selected run no longer in this scope. Press s to select another." : "No subagent sessions in this scope.");
      const detailLines = (current: Row, identity: string, inner: number, compact: boolean) => {
        const rule = (title: string) => compact ? [] : [accent(`─ ${title} ${"─".repeat(Math.max(0, inner - visibleWidth(title) - 3))}`)];
        const fields = (...pairs: [string, string | undefined][]) => pairs.flatMap(([label, value]) => fieldLines(label, value ?? "—", inner, accent, 16));
        const run = "run_epoch" in current ? current : undefined;
        const location = () => fields(["Task ID", current.task_id], ["Workspace", current.cwd]);
        switch (activeTab()) {
          case "Summary": return [
            ...(run?.pending_input ? fieldLines("Pending input", run.pending_input.message, inner, text => theme.fg("warning", theme.bold(text)), 16) : []),
            ...rule("Run"), ...("run_epoch" in current ? fields(["Status", `${current.status} · ${current.phase}`], ["Persona", identity],
              ["Route", `${current.model ?? "unknown"} · thinking: ${current.thinking ?? "unknown"}`])
              : fields(["Status", diskStatus(current)], ["Session", identity])),
            ...rule("Prompt"), ...fields(["Task", run?.task_preview ?? "Open the Prompt tab"]),
            ...rule("Result"), ...fields(["Output", run?.output_state.replaceAll("_", " ")], ["Tool calls", run && String(run.tool_call_count)]),
            ...(run?.active_tool ? fields(["Live tool", `${run.active_tool.name} (${run.active_tool.status})`]) : []),
            ...(run?.error ? fields(["Error", run.error.message]) : []),
          ];
          case "Metadata": return [...rule("Metadata"), ...location(), ...("run_epoch" in current
            ? fields(["Epoch", current.run_epoch], ["Started", current.started_at])
            : fields(["Path status", current.cwd_exists ? "Present" : "Missing workspace"])),
            ...fields(["Updated", current.updated_at]), ...(run?.full_output_artifact
              ? fields(["Artifact", `${run.full_output_artifact.path} (${run.full_output_artifact.bytes} bytes)`]) : [])];
          case "Timeline": {
            if (segment) {
              const page = segment.kind === "page" ? segment.page : undefined;
              return [accent(`Recorded ${segment.part} · Esc back${page?.has_more ? " · N next page" : ""}`),
                ...(segment.incomplete ? [dim("Inspection incomplete")] : []),
                ...(page?.upstream_truncated ? [dim("Recording truncated upstream")] : []),
                ...terminalLines(segment.kind === "error" ? segment.message : segment.page.text, inner)];
            }
            if (recorded) return [accent("Recorded tools · J/K select · Enter args · V result · Esc live"),
              ...(recorded.incomplete ? [dim("Inspection incomplete")] : []), ...recorded.items.map((item, i) => {
              const text = terminalText(`${i === recorded?.index ? "›" : " "} ↳ ${item.action} · ${item.is_error ? "error" : item.result_state ?? "recorded"}`);
              return theme.fg(i === recorded?.index ? "accent" : item.is_error ? "error" : "muted", text);
            }), ...(recorded.items.length ? [] : ["No recorded tool calls."])];
            const terminal = run && isTerminal(run.status) ? run.status : undefined;
            const items = [
              ...(run?.live_assistant_preview ? wrapTextWithAnsi(`${accent("• assistant")} ${terminalText(run.live_assistant_preview)}`, inner) : []),
              ...(run?.live_thinking ? [dim("~ thinking hidden")] : []),
              ...(run?.tool_snapshots ?? []).flatMap(item => [
                ...terminalLines(`  ↳ ${item.name} (${item.status})${item.args_preview ? ` · ${item.args_preview}` : ""}`, inner)
                  .map(line => theme.fg(item.status === "error" ? "error" : "muted", line)),
                ...[item.output_preview, item.error_preview].filter((preview): preview is string => !!preview)
                  .flatMap(preview => terminalLines(`    ${preview}`, inner).map(dim)),
              ]),
              ...(run?.interactions ?? []).flatMap(item => {
                const direction = item.direction === "child_to_parent" ? "Child → parent" : "Parent → child";
                const kind = item.kind === "notify" ? "notice" : item.kind === "ask" ? "question" : item.kind.replaceAll("_", "-");
                const label = `⇄ ${direction} · ${kind}`;
                return wrapTextWithAnsi(`${theme.fg(item.kind === "ask" ? "warning" : "accent", label)} · ${terminalText(item.message)}`, inner);
              }),
              ...(terminal ? [theme.fg(terminal === "failed" ? "error" : terminal === "success" ? "success" : "warning",
                theme.bold(`${terminalMarker[terminal]} ${terminal}`))] : []),
            ];
            return [...rule("Timeline"), ...(items.length ? items : [dim("No live timeline observed. Enter opens recorded tools.")])];
          }
          case "Prompt":
          case "Output": {
            const page = textPage?.result;
            const content = page?.state === "ok" ? terminalLines(page.text, inner)
              : terminalLines(!page ? "Loading text…" : run && activeTab() === "Output" ? run.output_diagnostic?.message
                ?? (run.output_state === "pending" ? "Output pending" : `Output ${run.output_state.replaceAll("_", " ")} (text unavailable)`)
                : "Text unavailable for this run.", inner);
            return [...rule(activeTab() === "Output" ? "Result" : "Prompt"), ...content];
          }
        }
      };
      const changeScope = (delta: number) => {
        if (!exact) scope = (scope + delta + scopes.length) % scopes.length;
        exact = undefined; mode = "selector"; actionStatus = undefined; loadScope();
      };
      return {
        invalidate() {}, dispose: cleanup,
        render(width) {
          const frame = modalFrame(width, tui.terminal.rows, 90);
          const { inner, room } = frame;
          const list = rows(), index = list.findIndex(item => key(item) === selected), active = list[index];
          const tail = mode === "detail" && activeTab() === "Timeline" && !recorded ? following ? "Following tail" : "Tail paused" : "";
          const scopeName = exact ? "Task" : scopes[scope];
          const title = `Larva subagent log · ${scopeName}${room < 4 && mode === "detail" ? ` · ${tail || activeTab()}` : ""}`;
          const lines: string[] = [];
          hitRows.clear();
          if (action?.kind === "confirm") {
            const { heading, label, reason } = actions[action.operation];
            const details = terminalLines(`${label}: ${action.row.persona_id} · ${action.row.task_id}\nReason: ${reason}\nEnter/y confirm · Esc/n back`, inner);
            action.offset = Math.min(action.offset, Math.max(0, details.length - room));
            return frame.render(`${heading} · ↑↓ details`, details.slice(action.offset, action.offset + room));
          }
          if (room >= 3) {
            if (mode === "failures") lines.push(accent("Startup failures · U back"));
            else if (mode === "selector") {
              const count = supervisor.captureFleet().length;
              const labels = scopes.map(name => `${name === scopeName ? "●" : "○"} ${name === "Active" ? `Active (${count})` : name}`);
              lines.push(accent(`Select subagent · [ / ] scope · ${labels.join("   ")}${exact ? "   ● Task" : ""}`));
            }
            else {
              const labels = tabs.map((label, i) => i === tab ? accent(`● ${i + 1} ${label}`) : dim(`○ ${i + 1} ${label}`));
              const bar = wrapTextWithAnsi(labels.join(inner >= 64 ? "   " : " "), inner);
              lines.push(...(bar.length <= (room >= 7 ? 2 : 1) ? bar : [labels[tab] + dim(" · 1–5/←→")]));
              if (room >= 5 && tail) lines.push(dim(`${tail} · F toggle · Enter recorded tools`));
            }
          }
          const divider = room >= 7 ? lines.length : -1;
          if (divider >= 0) lines.push("");
          const failures = snapshot?.startup_failures ?? [];
          const failureLines = () => failures.flatMap(f => terminalLines(`Startup failed · ${f.persona_id} · ${time(f.updated_at)} · ${f.error.message}`, inner)
            .map(line => theme.fg("warning", line)));
          const status = action ? `${actions[action.operation].label} in progress…` : actionStatus ?? (detailLoading ? "Loading recorded activity…" : undefined);
          if (status && room > lines.length) lines.push(accent(terminalText(status)));
          const footer = room >= 5;
          viewport = Math.max(0, room - lines.length - Number(footer));
          if (mode !== "failures" && viewport > 1 && failures.length && list.length) {
            lines.push(theme.fg("warning", `${failures.length} startup failures · U inspect`));
            viewport--;
          }
          let range = "";
          if (mode === "selector" && list.length && !loadError) {
            const first = Math.max(0, Math.min(index - Math.floor(viewport / 2), list.length - viewport));
            const labels = subagentIdentities(list);
            // Use the whole batch for collision suffixes, even when only one row is visible.
            let compactLabels: string[] | undefined;
            for (const [i, item] of list.slice(first, first + viewport).entries()) {
              const isRun = "run_epoch" in item;
              const operation = isRun ? runRowAction(item) : undefined;
              const button = operation && actions[operation].label;
              const clock = `${time(isRun ? item.started_at : item.updated_at)} `;
              const tail = isRun ? `${progressTag(item)} · ${terminalText(item.task_preview || item.phase)}`
                : ` ${terminalText(item.lock_state)} · ${terminalText(item.cwd)}`;
              const selectedRow = item === active;
              const cursor = selectedRow ? "› " : "  ";
              const head = cursor + (button ? `[${button}] ` : "");
              const badge = isRun ? statusBadge(item) : undefined;
              const handle = labels[first + i];
              const normal = visibleWidth(head + (badge?.badge ?? "") + clock + handle) <= inner;
              const text = normal ? clock + handle + tail : (compactLabels ??= subagentIdentities(list, Math.max(1, inner - 2)))[first + i];
              const prefix = normal ? head : inner > 2 ? cursor : "";
              const label = (selectedRow ? accent(prefix) : prefix)
                + (normal && badge ? theme.fg(badge.color, selectedRow ? theme.bold(badge.badge) : badge.badge) : "")
                + (selectedRow ? accent(text) : text);
              const headWidth = visibleWidth(head);
              hitRows.set(frame.top + lines.length, { row: item, start: frame.inset,
                end: frame.inset + Math.min(visibleWidth(label), inner),
                actionEnd: normal && button ? frame.inset + headWidth - 1 : 0 });
              lines.push(label);
            }
            if (list.length > viewport) range = ` · ${Math.max(0, index + 1)}/${list.length}`;
          } else {
            const content = mode === "failures" ? failures.length ? failureLines() : ["No startup failures."]
              : mode === "detail" && active && !loadError ? detailLines(active, subagentIdentities(list)[index], inner, room < 3)
              : [...terminalLines(unavailable(), inner), ...failureLines()];
            const max = Math.max(0, content.length - viewport);
            const follow = mode === "detail" && active && activeTab() === "Timeline" && following && !recorded && !loadError;
            scroll = follow ? max : Math.min(scroll, max);
            lines.push(...content.slice(scroll, scroll + viewport));
            if (max > 0 && viewport > 0) range = ` · ${scroll + 1}–${Math.min(content.length, scroll + viewport)}/${content.length}`;
          }
          const more = (segment?.kind === "page" && segment.page.has_more) || (!segment && recorded?.more) || (textPage?.result?.state === "ok" && textPage.result.continuation_offset !== undefined);
          if (footer) {
            while (lines.length < room - 1) lines.push("");
            const controls = mode === "failures" ? "↑↓/PgUp/PgDn scroll · U back · Esc close"
              : mode === "selector" ? "Enter detail · S toggle · [/] scope · C action · Esc close"
              : "1–5/←→/Tab tabs · S selector · [/] scope · C action · Esc";
            lines.push(dim((more ? "N next · " : "") + controls + range));
          }
          return frame.render(title, lines, divider);
        },
        handleInput(data) {
          if (closed) return;
          pressed = undefined;
          if (action) {
            if (action.kind === "confirm") {
              if (matchesKey(data, "y") || matchesKey(data, "enter")) void cancel(action.row, action.operation);
              else if ((["n", "escape", "ctrl+c"] as const).some(k => matchesKey(data, k))) { action = undefined; repaint(); }
              else if (matchesKey(data, "up") || matchesKey(data, "down")) {
                action.offset = Math.max(0, action.offset + (matchesKey(data, "up") ? -1 : 1)); repaint();
              }
            } else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) cleanup?.();
            return;
          }
          const nextTab = tabKeys.findIndex(k => matchesKey(data, k));
          if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
            if (segment) { segment = undefined; detailRequest++; detailLoading = false; scroll = 0; repaint(); }
            else if (recorded) { resetDetail(); repaint(); }
            else cleanup?.();
          } else if (matchesKey(data, "s")) setMode(mode === "selector" ? "detail" : "selector");
          else if (matchesKey(data, "u")) setMode(mode === "failures" ? "selector" : "failures");
          else if (matchesKey(data, "[") || matchesKey(data, "]")) changeScope(matchesKey(data, "[") ? -1 : 1);
          else if (nextTab >= 0) changeTab(nextTab);
          else if (matchesKey(data, "tab") || matchesKey(data, "right")) changeTab((tab + 1) % tabs.length);
          else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) changeTab((tab + tabs.length - 1) % tabs.length);
          else if (matchesKey(data, "r")) { actionStatus = undefined; resetDetail(); void refresh(); }
          else if (matchesKey(data, "c")) ask(row());
          else if (matchesKey(data, "up")) scrollBy(-1);
          else if (matchesKey(data, "down")) scrollBy(1);
          else if (matchesKey(data, "pageUp")) scrollBy(-Math.max(1, viewport));
          else if (matchesKey(data, "pageDown")) scrollBy(Math.max(1, viewport));
          else if (matchesKey(data, "enter") && mode === "selector") { if (row()) setMode("detail"); }
          else if (matchesKey(data, "n")) {
            if (segment?.kind === "page" && segment.page.has_more) void inspectRecorded(segment.part, segment.page);
            else if (!segment && recorded?.more) void inspectRecorded();
            else if (textPage?.result?.state === "ok" && textPage.result.continuation_offset !== undefined) {
              void readPage(textPage.result.continuation_offset, textPage.result.source_version);
            }
          } else if (mode === "detail" && activeTab() === "Timeline" && !segment) {
            if (matchesKey(data, "f")) { following = !following; repaint(); }
            else if (matchesKey(data, "enter")) void inspectRecorded(recorded?.items.length ? "args" : undefined);
            else if (recorded?.items.length && matchesKey(data, "v")) void inspectRecorded("result");
            else if (recorded && !detailLoading && (matchesKey(data, "j") || matchesKey(data, "k"))) {
              recorded.index = Math.max(0, Math.min(recorded.items.length - 1, recorded.index + (matchesKey(data, "j") ? 1 : -1)));
              scroll = Math.max(0, recorded.index - viewport + 2 + Number(recorded.incomplete)); repaint();
            }
          }
        },
        handleMouse(event) {
          if (action || closed) { pressed = undefined; return { handled: true }; }
          if (event.type === "wheel" && event.wheelDelta && Number.isFinite(event.wheelDelta)) {
            pressed = undefined; scrollBy(Math.trunc(event.wheelDelta));
          }
          if (event.type === "press" && event.button === "left") {
            const hit = hitRows.get(event.y);
            pressed = hit && event.x >= hit.start && event.x < hit.end ? { row: hit.row,
              button: event.x >= hit.start + 2 && event.x < hit.actionEnd, x: event.x, y: event.y } : undefined;
          }
          if (event.type === "click" && event.button === "left") {
            const hit = pressed; pressed = undefined;
            if (hit && event.x === hit.x && event.y === hit.y) {
              if (hit.button) ask(hit.row);
              else if (rows().some(item => key(item) === key(hit.row))) { select(hit.row); repaint(); }
            }
          }
          return { handled: true };
        },
      };
    }, centeredOverlay);
  } finally { cleanup?.(); }
}

import type { McpSubagentWaitOutput, OutputSnapshot, RunSnapshot, SubagentAwaitingInputReceipt, SubagentTerminalOutput, SubagentTerminalStatus, SubagentWaitCondition, SubagentWaitOutput } from "../core/types.ts";

export function isTerminal(status: unknown): status is SubagentTerminalStatus {
  return status === "success" || status === "failed" || status === "cancelled";
}

type RunLifecycleRow = Pick<RunSnapshot, "status" | "cleanup_unconfirmed">;

export function classifyRun(row: RunLifecycleRow): "live" | "unsettled" | "settled" {
  if (!isTerminal(row.status)) return "live";
  return row.cleanup_unconfirmed === true ? "unsettled" : "settled";
}

export function runRowAction(row: RunLifecycleRow): "retry_cleanup" | "cancel" | undefined {
  const lifecycle = classifyRun(row);
  if (lifecycle === "unsettled") return "retry_cleanup";
  if (lifecycle === "live" && row.status !== "cancelling") return "cancel";
}

export function waitStatusMatches(status: unknown, mode: SubagentWaitCondition): boolean {
  return mode === "first_error" ? status === "failed" || status === "cancelled" : isTerminal(status);
}

export function terminalOutputSettled(row: RunSnapshot): boolean {
  return isTerminal(row.status) && row.output_state !== "pending";
}

export function waitReady(rows: readonly RunSnapshot[], mode: SubagentWaitCondition, requireOutput: boolean): boolean {
  const matches = (row: RunSnapshot) => waitStatusMatches(row.status, mode) && (!requireOutput || terminalOutputSettled(row));
  return mode === "all" ? rows.every(matches) : rows.some(matches);
}

/** A wait holds the snapshot object it observed at ingress, never a latest-by-task lookup. */
export class RunOutbox {
  #completed = new Map<string, { snapshot: RunSnapshot; prompt?: string }>();

  retain(snapshot: RunSnapshot, prompt?: string): void {
    this.#completed.set(snapshot.run_epoch, { snapshot, prompt });
    if (this.#completed.size <= 25) return;
    const { snapshot: oldest } = this.#completed.values().next().value!;
    this.#completed.delete(oldest.run_epoch);
    delete oldest.result_text;
    delete oldest.result_preview;
    delete oldest.full_output_artifact;
    delete oldest.output_diagnostic;
    oldest.output_state = "evicted";
  }

  publish(snapshot: RunSnapshot, output: OutputSnapshot): void {
    if (this.#completed.get(snapshot.run_epoch)?.snapshot === snapshot) Object.assign(snapshot, output);
  }

  prompt(epoch: string): string | undefined { return this.#completed.get(epoch)?.prompt; }
  recent(): RunSnapshot[] { return [...this.#completed.values()].reverse().map(entry => entry.snapshot); }

  lookup(taskId: string, epoch?: string): RunSnapshot | undefined {
    if (epoch === undefined) return this.recent().find(s => s.task_id === taskId);
    const s = this.#completed.get(epoch)?.snapshot;
    return s?.task_id === taskId ? s : undefined;
  }
}

export function mcpWaitOutput(snapshot: SubagentWaitOutput): McpSubagentWaitOutput {
  const result = { ...snapshot, terminal_outputs: Object.fromEntries(snapshot.runs.filter(s => isTerminal(s.status)).map(s => [s.task_id, terminalOutput(s)])) };
  // Leave space for the MCP envelope. Preserve exact output in the canonical
  // terminal_outputs table and discard only optional display telemetry/copies.
  const fits = () => Buffer.byteLength(JSON.stringify(result)) <= 8 * 1024 * 1024 - 4096;
  if (!fits()) {
    for (const run of result.runs) {
      delete run.tool_snapshots;
      delete run.active_tool;
      delete run.interactions;
      delete run.live_assistant_preview;
      delete run.model;
    }
    if (!fits()) for (const run of result.runs) delete run.result_text;
  }
  return result;
}

export function completionOutput(s: RunSnapshot, previousPause?: string): SubagentAwaitingInputReceipt | SubagentTerminalOutput | undefined {
  if (s.status === "awaiting_input" && s.pending_input && s.pending_input.uplink_id !== previousPause) {
    return { status: "awaiting_input", phase: "awaiting_input", task_id: s.task_id, run_epoch: s.run_epoch,
      cwd: s.cwd, pending_input: { ...s.pending_input } };
  }
  if (terminalOutputSettled(s)) return terminalOutput(s);
}

export function terminalOutput(snapshot: RunSnapshot, output: OutputSnapshot = snapshot): SubagentTerminalOutput & Pick<RunSnapshot, "persona_id" | "phase"> {
  const { task_id, run_epoch, persona_id, phase, status, error } = snapshot;
  const { output_state, result_text, result_preview, full_output_artifact, output_diagnostic } = output;
  if (!isTerminal(status)) throw new Error("Expected terminal execution status.");
  return structuredClone({ task_id, run_epoch, persona_id, phase, status, output_state, ...(error && { error }),
    ...(result_text !== undefined && { result_text }), ...(result_preview !== undefined && { result_preview }),
    ...(full_output_artifact && { full_output_artifact }), ...(output_diagnostic && { output_diagnostic }) });
}

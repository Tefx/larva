# Asynchronous Pi subagents

Native Pi and external MCP share one process supervisor. A child runs in an isolated Pi agent configuration capsule and retains its transcript in `LARVA_HOME/state/sessions/`. The sole public session handle, `task_id`, is the canonical path of that contained `.jsonl` file. Each run has a new opaque `run_epoch`; this distinguishes successive runs of the same transcript and guards send, cancellation, and pinned UI views. See [Interfaces](INTERFACES.md#model-tools-nine-in-native-pi-seven-in-external-mcp) for tool signatures.

## Authority and tool visibility

- **Native Pi at depth zero:** No active persona means no spawn authority. Under `root_session_spawn: "persona"`, the active persona's `can_spawn` governs. Under `"allow"`, `false` becomes `true`, but an explicit target allowlist still governs.
- **External MCP at depth zero:** The per-call `parent_persona_id` wins over a nonblank `LARVA_MCP_PARENT_PERSONA`. The resolved persona's `can_spawn` governs; absent both, the host grants spawn authority. `root_session_spawn` does not apply.
- **Descendants:** The launch-bound `LARVA_PI_INITIAL_PERSONA_ID` governs. A missing launch identity or conflicting parent override fails closed.

Native Pi first applies the persona's allow patterns to its baseline tools (an empty list keeps the baseline); `larva_parent` in launched children bypasses the allowlist. Deny matches are then removed, including any against `larva_parent`. Root sessions do not register `larva_parent`. Structural policy narrows this result: children and `manual` mode hide the switch tool, and `effectiveCanSpawn === false` hides all six subagent tools, including send. The same [admission checks](PI_AGENT_PERSONA_SWITCH_POLICY.md#tool-admission) apply to stale direct calls and nested `ctx.executeTool()` calls.

## Admission and acceptance

1. Validate the persona and task, timeouts, workspace syntax, and lexical containment of any `task_id`.
2. Resolve the workspace. A fresh spawn takes an explicit existing absolute directory, or the native Pi session's `cwd`. External MCP without `cwd` requires exactly one reported root and that root must be an existing local `file://` directory; every other case returns `LARVA_CWD_REQUIRED`. Resume reads the Pi version 2 or 3 transcript header and requires an absolute, existing workspace. If supplied, `cwd` must match the resolved workspace.
3. Validate incoming and outgoing lineage (depth and ancestor count at most 100; serialized lineage at most 65,536 UTF-8 bytes).
4. Load and validate runtime configuration.
5. Enforce spawn authority and configured depth.
6. Reject ancestor self-resume, enforce the per-parent active-run limit, reserve the run slot, and acquire the atomic session lease. Resume rechecks transcript existence under the lease before starting Pi.

A lease is installed only after staging `lease.json`; it progresses through `reserving`, `spawning`, and `running`. The supervisor preserves ambiguous spawn evidence as unreconciled rather than assuming a grace period proves exit. Stale lease reclamation requires positive evidence that the relevant owner and child process tree have exited; it rechecks the observed lease ID under a serialized guard. A live run's lease is released only after teardown is confirmed.

An accepted receipt requires a verified preload capability (`max_record_bytes: 1048576`, terminal marker `agent_settled`), a verified route via `get_state`, a locked task ID, and successful RPC `prompt` admission that was not dispatched as a handled command. Acceptance is not completion.

## Steering and pending input

- A launched child calls `larva_parent` with `mode: "report"` for a non-blocking update or `mode: "ask"` in a solo tool call to park its turn cleanly. Uplinks go only to the immediate parent and do not block descendant settlement. In native Pi, `ask` and terminal `larva-subagent-result` callbacks are `custom_message` steers (`triggerTurn: true`), with child text fenced as untrusted data. Reports are `custom` session entries (`pi.appendEntry`): they appear on the selected transcript branch, do not wake an idle parent or interrupt a turn, and do not enter model context. Use `larva_subagent_status` to inspect redacted recent reports in `interactions`.
- A clean, unanswered question parks the existing child with status and phase `awaiting_input` and `pending_input: { uplink_id, message, created_at }`. Silence timers pause. The run retains its slot, transcript lease, and epoch. If a descendant callback starts a new turn, the child returns to `running` and re-arms the timers.
- Use `larva_subagent_send` with `task_id`, `message`, and optionally `expected_run_epoch` to reply to a parked child. This clears `pending_input`, starts a new turn on the same run, and re-arms silence timers. On a running child, `delivery: "steer"` (default) or `"follow_up"` queues a directive without resetting those timers. Per-run submissions are serialized in arrival order.
- Send is limited to a run owned by the local supervisor. A missing handle is `LARVA_SESSION_NOT_FOUND`; a known inactive handle is `LARVA_SESSION_NOT_ACTIVE`. Starting runs, expected-epoch mismatches on active runs, and active child compaction conflicts return `LARVA_SESSION_BUSY`.
- Both consoles show pending input and interaction previews and can cancel paused runs with epoch guards. Replies go through the model tool, not a console input. Snapshots keep the 25 most recent interaction entries with redacted message previews. The Pi `larva-subagents` badge shows nonzero counters under `🤖 ` in order: running, stalled (`⚠`), awaiting input (`❓`), cancelling (`🛑`), and unconfirmed cleanup (`❗`). Each run counts once: unconfirmed cleanup takes precedence, then `cancelling > awaiting_input > stalled > running`. The badge clears when all five are zero.

## Progress and settlement

- The hard silence deadline `no_progress_timeout_ms` accepts 120,000–86,400,000 ms; default 3,600,000 ms (60 minutes). `stall_alert_ms` is `0` to disable or 60,000–86,400,000 ms. An explicit positive per-run alert must be less than the hard deadline. If omitted, the base soft threshold is half the hard deadline (rounded down, 30 minutes by default), capped by `subagent.stall_alert_ms` if configured.
- For inherited positive thresholds, active `bash(timeout)` (seconds) and `larva_subagent_wait(timeout_ms)` (milliseconds) calls can defer the soft alert to their remaining timeout plus 15 seconds, but only if that delay is strictly below the hard silence deadline. Use the largest eligible delay or the base threshold, whichever is larger. Tool progress does not renew a tool's lease; neither a lease nor an alert changes the hard timer.
- Timers start at acceptance. An alert marks the run `stall_suspected`; a bound native parent receives at most one `larva-subagent-alert` `custom` entry per silence episode, with a warning toast if the TUI is busy. Like a report, it is neither a model message nor a turn wake. Recognized progress restores `waiting_for_child`. The hard deadline cancels the run, with a 1,500 ms grace period before `SIGKILL`.
- In multi-hop runs, a terminal callback obligation settles when the callback is recorded and its consuming turn settles, or when delivery fails, is suppressed, or becomes stale. Alerts and uplinks do not create such obligations. `/reload` retains ownership, epoch, original deadlines, and at-most-once terminal callback delivery. After a live 0.9.0 → 0.9.1 reload, the new Pi binding appends arriving reports and alerts as entries even for retained runs; those runs retain their original watchdog rules.
- Execution `status` (`accepted`, `running`, `awaiting_input`, `cancelling`, `success`, `failed`, `cancelled`) is separate from `output_state` (`pending`, `inline`, `artifactized`, `delivery_failed`, `evicted`). Results longer than 36,000 code points are written as artifacts. A failed artifact write after successful execution reports `delivery_failed` without turning the run into a failure or replaying it.

The five-counter badge is not an idle test. The [runtime-state protocol](INTERFACES.md#runtime-state-events) includes `settling` and `pendingResultCallbacks` in `inFlightTotal` through the host `sendMessage` handoff, but excludes post-delivery cleanup retries and does not count uplinks twice.

For a parent model, use the terminal `full_output_artifact.path` with authorized host `read` or `grep`; see [paging limits and disk retention](INTERFACES.md#reading-terminal-output-artifacts). The `/larva-subagent` **Output** tab is the human inspection surface, not a model tool.

## Usage attribution

When `pi.appendUsage` is available, the parent records `kind: "subagent"` usage from each child's completed assistant-message events and authoritative usage entries, including `cache_warm` and nested grandchild rollups. Accounting starts at prompt dispatch and drains through child stdout EOF, including warm pauses, retries, and cancellation. Records use the provider and model reported for that operation; unidentified tool and compaction usage is not attributed. The supervisor deduplicates usage-entry IDs in a 4,096-entry per-run window. Usage changes session totals, not model context.

During same-session `/reload`, a fleet-wide FIFO buffers up to 1,024 records. At capacity it coalesces into the tail when provider, model, note, and `cost.totalFromProvider` match and the sums remain finite; otherwise it evicts the oldest record. Rebinding the same session flushes in FIFO order. `/new`, `/resume`, or `/fork` into another session, failed adoption, unclaimed handover expiry, and shutdown discard buffered records. External MCP has no parent Pi session to attribute to, and earlier Pi hosts without `appendUsage` skip recording.

## Native Pi cards and workbench

Report and alert entries use the same cards as legacy 0.9.0 transcript messages. Pi owns selected-branch replay and `/tree` filtering. This release does not rewrite historical messages.

**L0** collapsed tool cards lead with human outcomes and up to two lines of prose; async result, uplink, and alert cards use the run label `<persona_id> #<short>` and up to eight body lines. An expansion hint appears only if **L1** reveals more, using the configured expand shortcut when bound. **L1** shows wrapped prose and structured details, with artifact and session pointers after the async body. An `artifactized` card labels the inline body as a preview at both levels; expanding does not load the full artifact. Use the **L2** `/larva-subagent` console's **Output** tab for paged full text and **Metadata** for full handles, epochs, workspace, timestamps, and artifact information; **Timeline** shows live and recorded activity.

## Observation and cancellation

Use `larva_subagent_wait` to synchronize, `larva_subagent_status` for point-in-time state, and `larva_subagent_activity` for bounded single-pass read-only recorded tool activity. Activity describes the transcript, not process acceptance or liveness. Native Pi receives results through terminal callbacks; MCP can enrich a wait with terminal output. Wait binds all targets to their epochs at ingress, including when a transcript is resumed while waiting. Wait also unblocks on a paused run with `awaiting_input: true` before the deadline, even if the requested terminal condition is not ready. MCP `wait_for_completion: true` on spawn or send returns either terminal output or a non-error `awaiting_input` receipt for a post-call pause. The wait deadline covers output enrichment: ready execution may return with output still `pending`. `first_error` means execution failed or was cancelled, not that output delivery failed. The supervisor retains terminal snapshots and output metadata for the 25 most recent completed epochs.

Cancel explicitly with `larva_subagent_cancel` and use `expected_run_epochs` when acting on a previously observed run. If exit or cleanup cannot be confirmed, Larva keeps the capsule and lease evidence, reports `cleanup_unconfirmed`, and does not terminate the host or affect unrelated runs. Bounded background checks continue until confirmed cleanup releases the slot and lease. Both consoles offer **Retry cleanup** for these rows. On host shutdown (EOF, `SIGTERM`, or `SIGINT`), standalone MCP exits `1` if owned runs or cleanup are still unsettled. View teardown, status reads, and wait timeouts do not cancel runs.

`larva gc` only reclaims capsules and stale locks with confirmed exit evidence; unresolved spawning capsules are retained and reported. See [operator retention guidance](../guides/USAGE.md#inspect-and-retain-state).

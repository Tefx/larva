# Larva operator guide

## Configure an isolated home

An unset or empty `LARVA_HOME` selects `$HOME/.larva`. For a separate workspace or test run, use an existing normalized absolute path such as the result of `mktemp -d`:

```sh
export LARVA_HOME="$(mktemp -d)"
larva persona put reviewer.md
larva doctor --json
```

The CLI prints human-readable summaries by default; use `--json` for scripts. Every subcommand supports `--help` (`-h`). `larva mcp --help` prints help without starting MCP; normal `larva mcp` traffic reserves stdout for the protocol.

`larva doctor` is read-only. It checks the home, runtime config, persona definitions (including `.md`/`.json` conflicts), and model maps. It checks that existing state directories are real directories with `0700` permissions, that Pi can be discovered, and that the base Pi `models.json` is safe to copy into child capsules. It validates all model maps, then resolves persona routes against the Pi registry using `--profile <name>` if supplied, the default map otherwise, or literal routes when the selected map is absent. Use the diagnostic `code`, `path`, or `persona_id` in `--json` output to locate the problem; a nonempty diagnostic list produces exit status `1`.

If doctor finds no valid personas in the selected home and detects `$HOME/.larva/registry` or `$HOME/.pi/larva`, it reports a legacy-store diagnostic. Larva 0.9 does not read those stores as a fallback or migrate them automatically. Export or prepare the definitions in the current [persona format](../../contracts/persona_spec.schema.json), run `larva persona validate <file-or-dir>`, and import them with `larva persona put <file-or-dir>` under the intended `LARVA_HOME`. Rerun doctor before cutover.

### Runtime configuration

`$LARVA_HOME/config.json` is optional. It accepts only the following keys, with closed nested objects. Invalid or unreadable configuration fails closed.

| Key | Values and defaults |
| --- | --- |
| `default_persona` | A persona ID or `null` (default). |
| `switch_mode` | Session default: `manual`, `confirm` (default), `auto`, or `free`. |
| `confirm_timeout_ms` | `0` disables the timeout; otherwise 1,000–86,400,000 ms. Default 900,000 ms. |
| `subagent.extension_sources` | Unique nonempty strings, default `[]`. Relative local paths resolve against `realpath(LARVA_HOME)`; `~/` expands and `pi-agent:` resolves against the base Pi agent directory. `builtin:`, `npm:`, `git:`, and URL sources are passed to Pi. |
| `subagent.root_session_spawn` | `persona` (default) or `allow`. Applies only to native Pi at depth zero with an active persona. An explicit target allowlist still applies. |
| `subagent.max_depth` | Optional integer 1–100; unset leaves only the hard ceiling of 100. |
| `subagent.max_active_runs` | Optional integer 1–100, limiting unsettled runs per parent process. |
| `subagent.stall_alert_ms` | Optional cap on the inherited soft alert; `0` disables it, otherwise 60,000–86,400,000 ms. Unset means half the run's hard silence deadline (30 minutes at the default 60-minute deadline). |
| `gc.max_age_days` | Integer 1–3,650; default 30. |
| `gc.max_bytes` | Optional combined session and artifact byte target, at least 1,048,576 bytes. |

`--larva-mode` overrides any recorded session choice at launch. Use `/larva-mode <mode>` to record a choice across branches and resumes. `/reload` reads the new default only if there is no explicit choice. `/new` uses the default; `/fork` inherits the current mode. See [Pi persona switching](../reference/PI_AGENT_PERSONA_SWITCH_POLICY.md#startup-precedence) for handover recovery.

For an inherited soft threshold, a bounded active `bash(timeout)` or `larva_subagent_wait(timeout_ms)` can defer the warning to its remaining budget plus 15 seconds, only if that delay is below the hard silence deadline. An explicit per-run `stall_alert_ms` overrides inheritance and tool deferral. In native Pi, `report` and soft stall warnings appear on the transcript without waking the parent model. An actionable `notify` notice can wake it without pausing the child or requiring a reply. Questions (`ask`) and terminal results can also wake it. Prefer push in interactive Pi, with a bounded `larva_subagent_wait` for dependencies rather than repeated snapshots. For `pi -p` or JSON automation, collect dependent results before exit and handle timeouts or pending input explicitly. Use `larva_subagent_activity` when you need recorded diagnostics, not periodic status polling. See [Progress and settlement](../reference/PI_EXTENSION_ASYNC_SUBAGENTS.md#progress-and-settlement).

### Model maps

Store the default map in `model-map.json` and a named map such as `work` in `model-map.work.json`. Both are optional; named profiles use lowercase letters, digits, and hyphens, and `default` is reserved for the default map. A map contains only optional `models` and `prefix_rules` keys:

```json
{
  "models": {
    "provider/model-id": { "provider": "local", "model_id": "review" }
  },
  "prefix_rules": [
    { "from_prefix": "provider/", "to_provider": "local", "to_model_id_prefix": "mirror/" }
  ]
}
```

Entries are closed. Keys and values are nonempty and whitespace-free, except `to_model_id_prefix` may be empty. Duplicate `from_prefix` values are invalid. An exact route wins over the longest matching prefix; if neither matches, Larva uses the literal route. Run `larva doctor --profile work` to check the named profile and `/larva-model-map work` in Pi to select it. Use `/larva-model-map --status` to inspect the active profile and generation; `/larva-model-map status` selects `model-map.status.json` if it exists.

For either Pi or MCP, omit `model` on `larva_subagent` unless there is a compelling reason to override the Persona's declared model. An explicit `provider/model_id` goes through the same model map and applies only to that spawn or cold resume. Persona permissions and thinking policy still apply. On resume, a different provider can receive the recorded conversation history; the caller assumes compatibility, quality, cost, and data exposure risks. Later runs without an override use the current Persona default.

## Configure an external MCP host

Register `larva mcp` as a stdio server and pass the same `LARVA_HOME` and Pi provider environment to it. For Codex, the `plugins/codex/` marketplace plugin supplies its own server. Set `LARVA_MCP_PARENT_PERSONA` when you want a default parent identity to restrict root-level delegation; an explicit per-call `parent_persona_id` takes precedence. With neither set, the external host grants root-level spawn authority.

For a fresh spawn, supply an authorized, existing absolute `cwd` unless the host exposes exactly one usable local workspace root. Do not assume the server's own working directory is the workspace. For a resume, supply the exact `task_id` and omit `cwd` to use the recorded workspace.

Use a positive-budget `larva_subagent_wait` with `return_when: "any"` to observe the next settled result in a batch. On timeout, check `output_state`: execution may be ready while output is still pending. Use `larva_subagent_status` to inspect current ownership. A child can pause with `awaiting_input`; answer through `larva_subagent_send` using its exact `task_id` and preferably `expected_run_epoch`. `larva_subagent_activity` reads recorded tool traces, not live state, and caps the final serialized `ToolResult` at 8,192 UTF-8 bytes. When continuing an exact recording, pass the preceding segment's `continuation_offset` as `offset` and reuse its `source_version`. To cancel, pass `task_ids` and `reason` to `larva_subagent_cancel`; include `expected_run_epochs` when acting on an earlier snapshot. `cleanup_unconfirmed` means Larva kept the ownership evidence and will recheck cleanup in the background; the consoles also offer **Retry cleanup**.

### Codex cards and workbench

Spawn and wait open inline cards tied to the run epochs they returned. **Details** expands a card; resuming the same `task_id` does not retarget it to the replacement run. A status card follows its original query instead. A disconnected card or expired snapshot is read-only. Closing a card or the workbench stops its polling, not the run. The views show pending questions, but do not send replies themselves. Child `notify` notices appear in **Timeline** as **Notice** entries; they do not wake Codex or set pending input.

Open the standalone fullscreen workbench from the thread to browse the fleet. **Active** includes paused runs and is not limited to the first status page. **Done** filters the recent view; **Disk** lists recorded sessions newest first. Use **Older sessions** and **Newer sessions** to page through Disk. A recorded row can show a busy lease or missing workspace; a disk-only row does not offer cancellation. Use the exact `task_id` to resume through the spawn tool when the session is available.

The inspector has **All**, **Timeline**, **Result**, and **Task & Session** tabs. Open recorded tool arguments or results in **Timeline** and use **Next recorded page** when offered. **Result** distinguishes inline output from artifactized output, eviction, and delivery failure. **Load full prompt** on a Disk row reads the transcript on demand; if a resume or another write changes that source between pages, the view reports it unavailable instead of showing a partial prompt. A disk-only transcript with multiple distinct task prompts may not have an unambiguous prompt to show.

## Inspect and retain state

```sh
larva gc --dry-run --json
larva gc --max-age 30 --max-bytes 104857600 --json
```

GC reaps only confirmed-dead capsules and stale leases and keeps evidence when teardown is unconfirmed. It protects locked or unreconciled sessions and files younger than 60 seconds. When a byte target is set, it also protects files within 24 hours. GC removes age-expired eligible files first, then removes remaining eligible sessions and artifacts oldest first until the byte target is met or no eligible files remain. Protected bytes still count toward the budget. Removing a session acquires its lease and rechecks eligibility so GC and resume cannot unlink and open the same session concurrently.

Dry-run and live reports include `deleted_sessions`, `deleted_artifacts`, `deleted_capsules`, `freed_bytes`, `remaining_bytes`, `protected_bytes`, `budget_met`, and `unreconciled_capsules`. Dry-run counts what would be deleted without removing it. Byte totals cover sessions and artifacts, not capsules. `budget_met: false` can therefore be a successful GC result. Do not delete leases or terminate processes based solely on timestamps; inspect ownership and recorded evidence first.

See [Interfaces](../reference/INTERFACES.md) for command and tool signatures and [Asynchronous subagents](../reference/PI_EXTENSION_ASYNC_SUBAGENTS.md) for lifecycle details.

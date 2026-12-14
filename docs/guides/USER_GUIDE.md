# Larva user guide

## Create and install personas

Follow the [installation instructions](../../README.md#install-and-start). Larva keeps definitions under `LARVA_HOME/personas/` and defaults to `$HOME/.larva` when `LARVA_HOME` is unset or empty.

Save this as `reviewer.md`, replacing `provider/model-id` with a route available in Pi:

```markdown
---
description: Reviews a proposed change.
model: provider/model-id
thinking: medium
---

Inspect the proposed change. Return prioritized findings with file references.
```

The same definition can be authored in JSON as `reviewer.json`:

```json
{
  "id": "reviewer",
  "description": "Reviews a proposed change.",
  "model": "provider/model-id",
  "thinking": "medium",
  "prompt": "Inspect the proposed change. Return prioritized findings with file references."
}
```

Choose one format per ID. The Markdown filename supplies an omitted `id`; JSON requires it. Both definitions produce the same canonical spec and `spec_digest`. When reading from stdin, either format requires an explicit `id`.

```sh
larva persona validate reviewer.md
larva persona put reviewer.md
larva persona list --query review
larva persona get reviewer --json
larva doctor
```

To replace Markdown with JSON, run `larva persona put reviewer.json`; it installs the validated replacement, then removes the other format. `larva persona rm reviewer` removes the definition regardless of format. `larva persona put <dir> --prune` also removes personas not in the import, so use it only for a directory intended to define the full store.

## Use personas in Pi

Start with `pi --larva-persona reviewer`, or use `/larva-persona reviewer` in an open session. In an idle TUI, run `/larva-persona`, `/larva-mode`, or `/larva-model-map` without an argument to open a selector. `Ctrl+Alt+P` also opens the persona selector. Escape leaves the selection unchanged. Add `--status` to any of the three commands to inspect current state without opening a selector. Outside the TUI, no argument also means inspection.

The `🎭` badge shows the active persona, a temporary borrow and its origin, or a warning. The `🤖` badge shows running and cancelling subagent counts and is hidden when both are zero. Switch mode controls what the agent can do: `manual` leaves selection to the human, `confirm` asks in the TUI, `auto` allows a turn-scoped borrow, and `free` allows persistent switching.

Switching changes the active role; delegation sends a bounded task to a separate agent. `/tree` can change the active persona without changing your switch permissions. `/fork` inherits the current mode, while `/new` uses the configured default. Explicit choices survive `/reload`. If Pi reports a lost handover, switching stays `manual` until you choose a mode with `/larva-mode`.

To delegate, create a second persona with an explicit spawn allowlist. For example, save this as `coordinator.md`, update the route, and run `larva persona put coordinator.md`:

```markdown
---
description: Coordinates reviews.
model: provider/model-id
can_spawn: [reviewer]
---

Delegate change reviews to the reviewer persona. Summarize its findings and
state any remaining uncertainty.
```

Activate `coordinator` and ask it to delegate a review to `reviewer`. The child has its own Pi process, config capsule, and recorded transcript. Open `/larva-subagent` to monitor runs in **Summary**, **Output**, **Prompt**, **Timeline**, and **Metadata**. Use **Cancel** to stop a run or **Retry cleanup** when Larva could not confirm teardown. Leaving the console does not cancel a run.

In interactive Pi, let results arrive without polling. If the parent needs a result before taking its next step, ask it to use a bounded `larva_subagent_wait`. A terminal row delivered by wait may replace the callback, so there may be no separate result card. Expand the wait card with Pi's tool-expansion shortcut to read the result or find its artifact. Use the console's **Output** tab for full artifact text.

In `pi -p` or JSON mode, instruct the parent to obtain dependent results before it exits and report any timeout or pending question. Do not rely on a later callback after exit.

## Delegate from Codex

Enable Larva Subagents from the local marketplace entry for `plugins/codex/`. The plugin ships its own MCP server but needs Pi available to launch children. Use the same `LARVA_HOME` as in the persona setup.

Mention `@larva:reviewer` to delegate directly, or use `@larva` without an ID to search. On fresh runs give Codex an authorized absolute workspace path if the host cannot supply exactly one usable local root. To resume, use the exact `task_id`; Larva reuses the workspace recorded in the transcript. Spawn and wait cards stay pinned to the original run, even if the transcript is later resumed in a different run. The fullscreen inspector has four tabs: **All**, **Timeline**, **Result**, and **Task & Session**.

For configuration and troubleshooting, see the [operator guide](USAGE.md). For the full launcher and tool surface, see [Interfaces](../reference/INTERFACES.md).

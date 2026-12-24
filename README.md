# Larva 0.13.0

Larva stores reusable agent personas and runs isolated [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) processes. A persona describes the agent's instructions, model, thinking level, tool policy, and authority to launch subagents. Use Larva inside Pi to select a persona or delegate work, or connect an external MCP host such as Codex to launch and supervise Pi children.

## Install and start

Install Pi and the Larva CLI with npm, then install the Larva package in Pi to enable its native extension:

```sh
npm install -g @earendil-works/pi-coding-agent pi-larva@0.13.0
pi install npm:pi-larva@0.13.0
```

Larva uses one `LARVA_HOME` for persona definitions, configuration, and managed session state. It defaults to `$HOME/.larva`. Save this example as `reviewer.md`, replacing `provider/model-id` with a route configured in Pi:

```markdown
---
description: Reviews a proposed change for correctness.
model: provider/model-id
---

Review the change. Report concrete findings with file references and explain
what evidence would resolve any uncertainty.
```

```sh
larva persona validate reviewer.md
larva persona put reviewer.md
larva doctor
pi --larva-persona reviewer
```

For a named file, its stem is the persona ID. Equivalent Markdown (`.md`) and JSON (`.json`) definitions produce the same canonical spec and digest. Keep only one file per ID in the store.

## Surfaces

- **CLI:** `larva persona validate`, `put`, `get`, `list`, and `rm` manage definitions; `larva doctor` checks setup; `larva gc` cleans up inactive state. These commands print human-readable summaries by default or JSON with `--json`. Use `--help` on any subcommand, including `larva mcp --help` without starting the server.
- **Native Pi:** `🎭` shows persona state and `🤖` shows nonzero counts for running, stalled (`⚠`), awaiting input (`❓`), cancelling (`🛑`), and unconfirmed cleanup (`❗`). In an idle TUI, `/larva-persona`, `/larva-mode`, and `/larva-model-map` open selectors; add `--status` to inspect without changing anything. `/larva-subagent` opens the five-tab console. The extension defines nine model-facing tools across session types, subject to persona policy and session mode. In launched children, `larva_parent` bypasses the allowlist, but deny rules still win.
- **External MCP:** `larva mcp` serves seven model-facing tools over stdio. The Codex marketplace plugin in `plugins/codex/` bundles its own server and a four-tab fullscreen console. Pi is still required to run children.

In Pi and MCP, use `larva_subagent_send` to steer an active child or reply to a child paused in `awaiting_input`. A known but inactive session returns `LARVA_SESSION_NOT_ACTIVE`. Both consoles let you inspect pending input and cancel the paused run; neither provides a reply input.

A launched child uses `larva_parent` with `report` for silent progress, `notify` when its immediate parent should act but the child can keep working, or `ask` when it needs a reply before continuing. Only `ask` must be a solo call and can park the child in `awaiting_input`. In native Pi, notices, questions, and terminal results can wake the parent model. Progress reports and soft stall warnings appear as transcript cards without entering model context or interrupting a turn. A bounded `larva_subagent_wait` can deliver the terminal result instead of a separate callback. Prefer push to polling in interactive Pi; in `pi -p` or JSON mode, collect dependent results before exit.

The Pi and Codex Timeline tabs show notices separately from pending questions. External MCP does not push notices or wake Codex: observe them in the run's bounded `interactions` via status, wait, or the panel, not as pending input. See [Pi delivery rules](docs/reference/PI_EXTENSION_ASYNC_SUBAGENTS.md#steering-and-pending-input) for reload, suspension, and bursts.

By default the soft watchdog fires after half the hard silence deadline (30 minutes of 60); bounded child tools can defer only the inherited soft warning, not cancellation.

Start with the [user guide](docs/guides/USER_GUIDE.md) or the [operator guide](docs/guides/USAGE.md). See the [documentation index](docs/README.md) for all guides and reference documents. The [0.9 architecture specification](design/larva-0.9-architecture.md) is the binding contract.

Larva is licensed under [AGPL-3.0-or-later](LICENSE).

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, SelectList, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import type { PersonaSummary, SwitchConfirmationChoice } from "../core/types.ts";
import type { PersonaSwitchContext } from "../runtime/persona-lease.ts";
import { centeredOverlay, fieldLines, modalFrame, terminalLines, terminalText, truncatePlain } from "./pi-tui-chrome.ts";

type Option<T> = { value: T; label: string; preview?: string; current?: boolean; details?: readonly (readonly [string, string])[] };
const CURRENT = " (current)";

export function selectOption<T>(ctx: ExtensionContext, title: string, options: readonly Option<T>[], search = false) {
  return ctx.ui.custom<T | undefined>((tui, theme, _keys, done) => {
    const input = search ? new Input({ prompt: "Filter: " }) : undefined;
    let rows = options, index = 0, settled = false;
    let detailOffset = 0, detailRoom = 0, detailMax = 0;
    const finish = (result?: T) => { if (!settled) { settled = true; done(result); } };
    const dim = (line: string) => theme.fg("dim", line);
    const accent = (line: string) => theme.fg("accent", theme.bold(line));
    const listTheme = {
      // Native description/scroll clipping appends a reset before styling.
      selectedPrefix: accent, selectedText: (text: string) => accent(text.replace(/\x1b\[0?m$/, "")),
      description: (text: string) => theme.fg("muted", terminalText(text)),
      scrollInfo: (text: string) => dim(terminalText(text)), noMatch: () => theme.fg("warning", "No matches"),
    };
    let list: SelectList | undefined, maxVisible = 0;
    const filter = (value: string) => {
      const query = value.trim().toLocaleLowerCase();
      rows = options.filter(row => `${row.label} ${row.preview ?? ""}`.toLocaleLowerCase().includes(query));
      // Prefer ID prefix matches while keeping the original order within each rank.
      if (query) {
        const rank = (row: Option<T>) => {
          const id = row.label.toLocaleLowerCase();
          return id.startsWith(query) ? 0 : id.includes(query) ? 1 : 2;
        };
        rows = [...rows].sort((left, right) => rank(left) - rank(right));
      }
      index = detailOffset = 0; list = undefined;
    };
    return {
      get focused() { return input?.focused ?? true; },
      set focused(value: boolean) { if (input) input.focused = value; },
      invalidate() { input?.invalidate(); list?.invalidate(); }, dispose: () => finish(),
      render(width) {
        const frame = modalFrame(width, tui.terminal.rows, 36);
        const { inner, room } = frame;
        const row = rows[index];
        const details = row ? (row.details ?? (row.preview ? [["Description", row.preview]] as const : []))
          .flatMap(([label, value]) => fieldLines(label, value, inner, accent, 13)) : [];
        const header = input && room >= 2 ? input.render(inner) : [];
        if (input && room >= 12) header.push(dim("Type to filter persona IDs/descriptions."));
        const footer = room >= 7 ? [dim("↑↓ navigate · Enter confirm · Esc cancel · PgUp/PgDn detail")] : [];
        const usable = room - header.length - footer.length;
        const showDetail = usable >= 5;
        // Reserve native list indicator space only when the list is scrollable.
        const listRoom = showDetail ? Math.min(Math.max(2, rows.length + 1), Math.max(2, Math.floor(usable / 2))) : usable;
        const capacity = Math.max(1, listRoom - Number(listRoom > 1 && rows.length > listRoom));
        if (!list || capacity !== maxVisible) {
          maxVisible = capacity;
          list = new SelectList(rows.map(({ label, preview, current }, i) => ({ value: String(i),
            label: terminalText(`${label}${current ? CURRENT : ""}`), description: preview ? terminalText(preview) : undefined,
          })), capacity, listTheme, {
            minPrimaryColumnWidth: 18, maxPrimaryColumnWidth: 34,
            truncatePrimary: ({ item, text, maxWidth }) => rows[Number(item.value)]?.current && maxWidth > CURRENT.length && visibleWidth(text) > maxWidth
              ? truncatePlain(text.slice(0, -CURRENT.length), maxWidth - CURRENT.length) + CURRENT
              : truncatePlain(text, maxWidth),
          });
        }
        list.setSelectedIndex(index);
        const body = [...header, ...list.render(inner).slice(0, listRoom)];
        const divider = showDetail ? body.length : -1;
        detailRoom = showDetail ? usable - (body.length - header.length) - 2 : 0;
        detailMax = Math.max(0, details.length - detailRoom);
        detailOffset = Math.min(detailMax, detailOffset);
        if (showDetail) body.push("", accent(`Detail${detailMax ? ` · ${detailOffset + 1}–${Math.min(details.length, detailOffset + detailRoom)}/${details.length}` : ""}`),
          ...(row ? details.slice(detailOffset, detailOffset + detailRoom) : [dim("No matching option.")]));
        return frame.render(title, [...body, ...footer], divider);
      },
      handleInput(data) {
        if (settled) return;
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return finish();
        if (matchesKey(data, "enter")) { if (rows[index]) finish(rows[index].value); return; }
        if (matchesKey(data, "up") || matchesKey(data, "down")) {
          index = Math.max(0, Math.min(rows.length - 1, index + (matchesKey(data, "up") ? -1 : 1)));
          detailOffset = 0;
        } else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
          detailOffset = Math.max(0, Math.min(detailMax, detailOffset + Math.max(1, detailRoom) * (matchesKey(data, "pageUp") ? -1 : 1)));
        } else if (input) {
          const before = input.getValue();
          // Pi delivers bracketed paste as one frame; Input cleans whitespace but
          // otherwise stores its payload verbatim, including terminal controls.
          const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
          input.handleInput(paste ? `\x1b[200~${terminalText(paste[1])}\x1b[201~` : data);
          if (input.getValue() !== before) filter(input.getValue());
        }
        tui.requestRender();
      },
    };
  }, centeredOverlay);
}

export function selectPersona(ctx: ExtensionContext, personas: readonly PersonaSummary[], current: string | null) {
  return selectOption<string | null>(ctx, "Select Larva persona", [
    { value: null, label: "None", current: current === null, preview: "Clear the active persona.",
      details: [["ID", "None"], ["Status", current === null ? "Current" : "Inactive"], ["Description", "Clear the active persona."]] },
    ...personas.map(({ id, description, model, thinking, can_spawn, spec_digest }) => ({
      value: id, label: id, current: current === id, preview: `${model} | ${description}`,
      details: [["ID", id], ["Status", current === id ? "Current" : "Available"], ["Model", model], ["Thinking", thinking],
        ["Spawn", Array.isArray(can_spawn) ? can_spawn.join(", ") || "disabled" : can_spawn ? "allowed" : "disabled"],
        ["Description", description], ["Digest", spec_digest]] as const,
    })),
  ], true);
}

export function confirmPersonaSwitch(ctx: ExtensionContext, from: string | null): NonNullable<PersonaSwitchContext["confirm"]> {
  return async ({ persona_id, reason, choices, signal, respond }) => {
    if (signal.aborted) { respond(null); return; }
    const selected = await ctx.ui.custom<SwitchConfirmationChoice | null>((tui, theme, _keys, done) => {
      let index = 0, offset = 0, reasonHeight = 0, maxOffset = 0, settled = false;
      let detailOnly = false, choiceVisible = false;
      const finish = (choice: SwitchConfirmationChoice | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", abort);
        done(choice);
      };
      const abort = () => finish(null);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      return {
        invalidate() {}, dispose: abort,
        render(width) {
          const frame = modalFrame(width, tui.terminal.rows, 22);
          const { inner, room } = frame;
          const parts = terminalLines(`${from ?? "None"} → ${persona_id}\nReason: ${reason}`, inner);
          const choiceHeight = Math.min(choices.length, Math.max(1, room - Math.ceil(room / 2)));
          const start = Math.max(0, index - choiceHeight + 1);
          const options = choices.slice(start, start + choiceHeight).map(({ label }, i) =>
            i + start === index ? theme.fg("accent", theme.bold(`› ${label}`)) : `  ${label}`);
          const title = "⚠ Borrow persona? · PgUp/PgDn details";
          detailOnly = room < 3;
          if (detailOnly) {
            reasonHeight = room;
            maxOffset = parts.length;
            offset = Math.min(maxOffset, offset);
            choiceVisible = offset === 0;
            return frame.render(title, offset ? parts.slice(offset - 1, offset - 1 + room) : [...options, ...parts.slice(0, room - options.length)]);
          }
          reasonHeight = room - choiceHeight;
          maxOffset = Math.max(0, parts.length - reasonHeight);
          offset = Math.min(maxOffset, offset);
          choiceVisible = true;
          return frame.render(title, [...parts.slice(offset, offset + reasonHeight), ...options]);
        },
        handleInput(data) {
          if (settled) return;
          if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return abort();
          const up = matchesKey(data, "up"), down = matchesKey(data, "down");
          const pageUp = matchesKey(data, "pageUp"), pageDown = matchesKey(data, "pageDown");
          const shortcutIndex = (["1", "2", "3", "4"] as const).findIndex(key => matchesKey(data, key));
          const shortcut = choices[shortcutIndex];
          if (shortcut) return finish(shortcut.id);
          const hidden = !choiceVisible || (detailOnly && offset > 0);
          if (matchesKey(data, "enter")) {
            if (!hidden) return finish(choices[index].id);
            offset = 0;
          } else if (pageUp || pageDown || (hidden && (up || down))) {
            const step = pageUp || pageDown ? Math.max(1, reasonHeight) : 1;
            offset = Math.max(0, Math.min(maxOffset, offset + (pageUp || up ? -step : step)));
          } else if (!hidden && (up || down || matchesKey(data, "left") || matchesKey(data, "right"))) {
            index = (index + choices.length + (up || matchesKey(data, "left") ? -1 : 1)) % choices.length;
          }
          tui.requestRender();
        },
      };
    }, { ...centeredOverlay, blocked: { kind: "permission", message: terminalText(`Approve persona switch: ${from ?? "none"} -> ${persona_id}`) } });
    respond(selected);
  };
}

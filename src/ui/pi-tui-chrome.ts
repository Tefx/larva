import { basename } from "node:path";
import type { KeybindingHints, Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { MarkdownTheme, OverlayHandle, OverlayOptions } from "@earendil-works/pi-tui";

const RESET = "\x1b[0m";
const FULL_RESET = /\x1b\[(?:0)?m/g;
const CONTROLS = /[\x00-\x1f\x7f-\x9f]/g;
const SURFACE_BG = "\x1b[48;5;235m";
const BORDER_FG = "\x1b[38;5;116m";
const SHADOW_FG = "\x1b[38;5;232m";

export const centeredOverlay = {
  overlay: true,
  overlayOptions: { anchor: "center", width: "90%", maxHeight: "90%", margin: 1 } satisfies OverlayOptions,
  onHandle: (handle: OverlayHandle) => handle.focus?.(),
};

export function paintSurface(line: string, paint?: (text: string) => string): string;
export function paintSurface(line: string, width: number, paint?: (text: string) => string): string;
export function paintSurface(line: string, widthOrPaint?: number | ((text: string) => string),
  paint = (text: string) => SURFACE_BG + text): string {
  if (typeof widthOrPaint === "function") paint = widthOrPaint;
  if (typeof widthOrPaint === "number") line = truncateToWidth(line, widthOrPaint, "…", true);
  // Restore background after either full reset, including before row padding.
  return line.split(FULL_RESET).map(paint).join(RESET) + RESET;
}

type BoxTheme = Pick<Theme, "fg" | "bold">;
export function paintBoxLine(line: string, width: number, theme: BoxTheme, color: Parameters<Theme["fg"]>[0], bold = false): string {
  const text = truncatePlain(line, width);
  return theme.fg(color, bold ? theme.bold(text) : text);
}

/** Render only when the caller's actual L0/L1 projection hides content. */
export function expandNotice(hidden: string, width: number, theme: BoxTheme, hints?: Partial<Pick<KeybindingHints, "keyText">>): string {
  const chord = hints?.keyText?.("app.tools.expand") ?? "ctrl+o";
  const full = `… (${hidden}${chord ? `, ${chord} to expand` : ""})`;
  const text = chord ? [full, `… (${chord})`, `… ${chord}`].find(line => visibleWidth(line) <= width) ?? chord : full;
  return paintBoxLine(text, width, theme, "muted");
}

export function terminalText(value: string): string {
  // Legacy inline prose needs a space where a newline separated words.
  return replaceControlCharacters(stripSourceSequences(value));
}

function plainText(value: string): string {
  return stripSourceSequences(value).replace(CONTROLS, "");
}

export function truncatePlain(text: string, maxWidth: number, ellipsis = "…"): string {
  // Pi measures grapheme cells, but adds full resets when it clips even plain text.
  return stripTerminalSequences(truncateToWidth(plainText(text), maxWidth, plainText(ellipsis)));
}

export function shortTaskId(taskId: string): string {
  const stem = basename(plainText(taskId)).replace(/\.jsonl$/, "");
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(stem)) return stem.slice(0, 8).toLowerCase();
  const maxStemWidth = 11;
  return visibleWidth(stem) <= maxStemWidth ? stem : truncatePlain(stem, maxStemWidth).replace(/…{2,}$/, "…");
}

type IdentityRow = { task_id?: string; run_epoch?: string; persona_id?: string };
const baseIdentity = ({ task_id, persona_id }: IdentityRow) =>
  [plainText(persona_id ?? ""), task_id ? `#${shortTaskId(task_id)}` : ""].filter(Boolean).join(" ");

export function subagentIdentity(row: IdentityRow, width = Infinity): string {
  return truncatePlain(baseIdentity(row), width);
}

export function subagentIdentities(rows: readonly IdentityRow[], width = Infinity): string[] {
  type Identity = { suffix: string; rendered?: string };
  type Group = Map<string, Map<string, Identity>>;
  const groups = new Map<string, Group>();
  const labels = rows.map(row => {
    const label = baseIdentity(row), task = row.task_id ?? "", epoch = row.run_epoch ?? "";
    let group = groups.get(label);
    if (!group) groups.set(label, group = new Map());
    let epochs = group.get(task);
    if (!epochs) group.set(task, epochs = new Map());
    let identity = epochs.get(epoch);
    if (!identity) epochs.set(epoch, identity = { suffix: "" });
    return { label, identity };
  });
  for (const group of groups.values()) {
    let ordinal = 0;
    const usedEpochs = new Map<string, number>();
    for (const epochs of group.values()) {
      ordinal++;
      for (const [epoch, identity] of epochs) {
        if (epochs.size > 1) {
          const prefix = `@${[...plainText(epoch)].slice(0, 4).join("")}`;
          const index = (usedEpochs.get(prefix) ?? 0) + 1;
          usedEpochs.set(prefix, index);
          identity.suffix = prefix + (index > 1 ? `·${index}` : "");
        } else if (group.size > 1) identity.suffix = `·${ordinal}`;
      }
    }
  }
  const render = (label: string, suffix: string) => {
    const suffixWidth = visibleWidth(suffix);
    if (suffixWidth <= width) return truncatePlain(label, width - suffixWidth) + suffix;
    // When even the suffix cannot fit, retain its rightmost discriminating cells.
    let tail = "";
    for (const { segment } of Array.from(graphemes.segment(suffix)).reverse()) {
      if (visibleWidth(segment + tail) > width) break;
      tail = segment + tail;
    }
    return tail || "…";
  };
  // Reserve all candidates before adding a suffix: a literal stem can already
  // contain a generated suffix, and clipping can introduce collisions too.
  const candidates = labels.map(({ label, identity }) => ({ label, identity, full: label + identity.suffix,
    text: render(label, identity.suffix) }));
  const owners = new Map<string, Identity>();
  for (const { full, text, identity } of candidates) {
    if (!owners.has(full)) owners.set(full, identity);
    if (!owners.has(text)) owners.set(text, identity);
  }
  let collision = 0;
  return candidates.map(({ label, identity, full, text }) => {
    if (identity.rendered !== undefined) return identity.rendered;
    if (owners.get(full) !== identity || owners.get(text) !== identity) {
      while (true) {
        const suffix = `${identity.suffix}·${++collision}`;
        if (visibleWidth(suffix) > width) break;
        const candidate = render(label, suffix);
        if (owners.has(candidate) || owners.has(label + suffix)) continue;
        text = candidate;
        owners.set(text, identity).set(label + suffix, identity);
        break;
      }
    }
    return identity.rendered = text;
  });
}

const graphemes = new Intl.Segmenter();

// Pi's width helpers need only their supported styling codes. Untrusted source
// can also contain private CSI, OSC, and DCS/SOS/PM/APC control strings.
function stripSourceSequences(value: string): string {
  return value.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)|\x1b[ -/]*[0-~]/g, "");
}

function safeSource(value: string): string {
  return stripSourceSequences(value).replace(/\r\n?/g, "\n").replaceAll("\t", "   ")
    .split("\n").map(line => line.replace(CONTROLS, "")).join("\n");
}

function plainLines(safe: string, width: number): string[] {
  return safe.split("\n").flatMap(line => {
    // Pi wraps long words by grapheme but leaves a too-wide grapheme on its own row.
    if (width === 1) line = Array.from(graphemes.segment(line), ({ segment }) => visibleWidth(segment) > 1 ? "…" : segment).join("");
    return wrapTextWithAnsi(line, width).map(text => visibleWidth(text) > width ? truncatePlain(text, width) : text);
  });
}

export function terminalLines(value: string, width: number): string[] {
  return plainLines(safeSource(value), Math.max(1, width));
}

// Same row budget as Pi's overlay compositor, so it doesn't lop off the frame.
export function modalFrame(width: number, rows: number, maxRows = Infinity) {
  const height = Math.max(1, Math.min(maxRows, Math.floor(rows * 0.9), rows - 2));
  const shadow = width >= 8 && height >= 4;
  const box = width - Number(shadow);
  const bordered = box >= 3 && height >= 3;
  const inset = bordered ? box >= 5 ? 2 : 1 : 0;
  const inner = Math.max(1, box - inset * 2);
  const room = height - 2 * Number(bordered) - Number(shadow);
  const color = (text: string) => `${BORDER_FG}${text}\x1b[39m`;
  const edge = (left: string, middle: string, right: string) => {
    const clipped = truncatePlain(middle, box - 2, "");
    return color(left + clipped + "─".repeat(box - 2 - visibleWidth(clipped)) + right);
  };
  const shade = (text: string) => SHADOW_FG + text + RESET;
  return { inner, room, inset, top: Number(bordered), render(title: string, lines: readonly string[], divider = -1) {
    const body = lines.slice(0, room).map((line, i) => {
      if (bordered && i === divider) return edge("├", "", "┤");
      const text = truncateToWidth(line, inner, "…", bordered);
      const pad = inset === 2 ? " " : "";
      return bordered ? `${color("│")}${pad}${text}${pad}${color("│")}` : text;
    });
    const frame = bordered ? [edge("╭", `─ ${title} `, "╮"), ...body, edge("╰", "", "╯")]
      : body.length ? body : [terminalText(title)];
    return [...frame.map(line => paintSurface(line, box) + (shadow ? shade("█") : "")),
      ...(shadow ? [shade(" " + "▀".repeat(box))] : [])];
  } };
}

export function fieldLines(label: string, value: string, width: number, style: (text: string) => string, columns: number): string[] {
  const prefix = `${label}:`.padEnd(columns - 1) + " ";
  const indent = visibleWidth(prefix);
  if (width - indent < 6) return terminalLines(`${label}: ${value || "—"}`, width);
  return terminalLines(value || "—", width - indent).map((line, i) => (i === 0 ? style(prefix) : " ".repeat(indent)) + line);
}

const sgr = (start: number, end: number) => (text: string) => `\x1b[${start}m${text}\x1b[${end}m`;
export const DEFAULT_MARKDOWN_THEME: MarkdownTheme = {
  heading: sgr(96, 39), link: sgr(94, 39), linkUrl: sgr(90, 39), code: sgr(93, 39),
  codeBlock: sgr(92, 39), codeBlockBorder: sgr(90, 39), codeBlockIndent: "  ",
  quote: sgr(36, 39), quoteBorder: sgr(96, 39), hr: sgr(90, 39),
  listBullet: text => sgr(96, 39)(text === "- " ? "• " : text),
  bold: sgr(1, 22), italic: sgr(3, 23), strikethrough: sgr(9, 29), underline: sgr(4, 24),
};

export function presentSubagentResult(source: string) {
  const safe = safeSource(source);
  const jsonLike = /^\s*(?:\{|\[\s*(?:["{\[\d-]|true\b|false\b|null\b|$))/.test(safe);
  const markdown = jsonLike ? undefined : new Markdown(safe, 0, 0, DEFAULT_MARKDOWN_THEME);
  return {
    invalidate: () => markdown?.invalidate(),
    render(width: number): string[] {
      width = Math.max(1, width);
      // Plain rendering preserves JSON structure and serves as a Markdown fallback.
      let lines: readonly string[] | undefined;
      try { lines = markdown?.render(width); } catch { /* A renderer failure must not hide the saved text. */ }
      return (lines?.length ? lines : plainLines(safe, width)).map(line => truncateToWidth(line, width, "…"));
    },
  };
}

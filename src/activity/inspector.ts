import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { LarvaError, toErrorEnvelope } from "../core/errors.ts";
import { getLarvaHomePaths, isCanonicalSessionPathSyntax } from "../core/paths.ts";
import { isRecord } from "../core/predicates.ts";
import type { ActivityCallDetail, ActivityCallItem, ActivityLocation, ActivityReadQuery, ActivityResponse } from "../core/types.ts";
import { personaCommit } from "../runtime/session-context.ts";
import { canonicalPath, isErrno, requireStateDirectory } from "../store/bounded-read.ts";
import { MAX_SESSION_NAME_BYTES } from "../store/session-index.ts";

const READ_BYTES = 64 * 1024;
const HEADER_BYTES = 1024 * 1024;
const RECORD_BYTES = 8 * 1024 * 1024;
const ACTION_CHARS = 200;
const RESULT_CHARS = 500;
const decoder = new TextDecoder("utf-8", { fatal: true });
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const uint = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function badInput(message: string): never { throw new LarvaError("LARVA_BAD_INPUT", message); }
function invalidSession(message: string): never { throw new LarvaError("LARVA_SESSION_INVALID", message); }
function stale(): never { return invalidSession("The recorded session snapshot changed."); }

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 128
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return time;
}

const queryKeys = {
  task_id: true, limit: true, cursor: true, tool_name: true, since_timestamp: true, until_timestamp: true,
  tool_call_id: true, disambiguation_index: true, entry_id: true, result_index: true, segment_part: true,
  offset: true, length: true, source_version: true, signal: true,
} satisfies Record<keyof ActivityReadQuery, true>;

type Position = [callOffset: number, contentIndex: number];
const compare = (a: Position, b: Position) => a[0] - b[0] || a[1] - b[1];
type Source = { file: string; end: number };
type Cursor = Source & { filter: string; base: number; after?: Position };
type Version = Source & { selection: string };
const encode = (value: Cursor | Version) => Buffer.from(JSON.stringify(value)).toString("base64url");

function token(value: unknown, extraKeys: string[]): Record<string, unknown> & Source {
  if (typeof value !== "string" || value.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    badInput("Invalid activity continuation token.");
  }
  let data: unknown;
  try { data = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); }
  catch { badInput("Invalid activity continuation token."); }
  const keys = ["file", "end", ...extraKeys];
  if (!isRecord(data) || Object.keys(data).some(key => !keys.includes(key)) || !uint(data.end)
      || typeof data.file !== "string" || !/^[a-f0-9]{64}$/.test(data.file)) {
    badInput("Invalid activity continuation fields.");
  }
  return { ...data, file: data.file, end: data.end };
}

function parse(input: unknown) {
  if (!isRecord(input) || Object.keys(input).some(key => !Object.hasOwn(queryKeys, key))) {
    badInput("Unknown activity parameter; supply task_id, not session_path.");
  }
  const { task_id, limit = 5, cursor, tool_name, since_timestamp, until_timestamp, tool_call_id,
    disambiguation_index, entry_id, result_index, segment_part, offset = 0, length = 2000, source_version, signal } = input;
  if (!isCanonicalSessionPathSyntax(task_id)) badInput("task_id must be a canonical absolute .jsonl path.");
  if (signal !== undefined && !(signal instanceof AbortSignal)) badInput("Invalid activity cancellation signal.");
  const identifier = (value: unknown): string | undefined => {
    if (value === undefined) return;
    if (!nonempty(value) || Buffer.byteLength(value) > 8192) badInput("Invalid activity identifier.");
    return value;
  };
  const tool = identifier(tool_name), callId = identifier(tool_call_id), entryId = identifier(entry_id);
  if (!uint(limit) || limit < 1 || limit > 20 || !uint(length) || length < 1 || length > 4000 || !uint(offset)
      || (disambiguation_index !== undefined && !uint(disambiguation_index))
      || (result_index !== undefined && !uint(result_index))) badInput("Invalid activity limit, offset, length or index.");
  if (entry_id !== undefined && disambiguation_index !== undefined) badInput("Use only one call selector.");
  if (segment_part !== undefined && segment_part !== "args" && segment_part !== "result") badInput("Invalid segment_part.");
  const since = timestamp(since_timestamp), until = timestamp(until_timestamp);
  if ((since_timestamp !== undefined && since === undefined) || (until_timestamp !== undefined && until === undefined)
      || (since !== undefined && until !== undefined && since > until)) badInput("Expected an ordered range of timezone-qualified ISO timestamps.");
  if (tool_call_id === undefined) {
    if ([entry_id, disambiguation_index, result_index, segment_part, input.offset, input.length, source_version]
      .some(value => value !== undefined)) badInput("Detail parameters require tool_call_id.");
  } else if ([cursor, tool_name, since, until].some(value => value !== undefined)) {
    badInput("Exact lookup does not take listing parameters.");
  }
  const filter = hash(JSON.stringify([tool ?? null, since ?? null, until ?? null]));
  let page: Cursor | undefined;
  if (cursor !== undefined) {
    const data = token(cursor, ["filter", "base", "after"]);
    const { base, after } = data;
    if (data.filter !== filter || !uint(base) || base > data.end
        || (after !== undefined && (!Array.isArray(after) || after.length !== 2 || !after.every(uint)
          || after[0] < base || after[0] >= data.end)) || (after === undefined && base !== data.end)) {
      badInput("Cursor does not match this activity query or position.");
    }
    page = { file: data.file, end: data.end, filter, base, after: after && [after[0], after[1]] };
  }
  let version: Version | undefined;
  if (source_version !== undefined) {
    const data = token(source_version, ["selection"]);
    if (typeof data.selection !== "string" || !/^[a-f0-9]{64}$/.test(data.selection)) badInput("Invalid source_version selection.");
    version = { file: data.file, end: data.end, selection: data.selection };
  }
  if (offset > 0 && !version) badInput("Continued segments require source_version.");
  const part: "args" | "result" = segment_part ?? "result";
  return { path: task_id, limit, page, version, tool, since, until, filter, callId,
    callIndex: disambiguation_index, entryId, resultIndex: result_index, part, offset, length, signal };
}
type Query = ReturnType<typeof parse>;

type Provenance = { location: ActivityLocation; timestamp?: string; inRange: boolean; messageTime?: number };
type Action = Pick<ActivityCallItem, "action" | "action_truncated">;
type Call = Provenance & Action & { location: ActivityLocation & { content_index: number }; id: string; name: string;
  index: number; results: Result[]; matches: Matches; unresolvedStart: number };
type Result = Provenance & { preview: Omit<ActivityCallItem, "call_id" | "action"> };
type Matches = { only?: Call | null; byEntry: Map<string, Call | null>; unresolved: Result[]; lastInRange: number };
type Diagnostics = NonNullable<ActivityResponse["diagnostics"]>;
type ListingMetadata = { tool_name: string; call_timestamp?: string; duration_ms?: number };
type ActivityDisplay = { session_persona_id?: string; items?: ListingMetadata[] };

function record(bytes: Buffer): { value: unknown } | { kind: string; message: string } {
  let text: string;
  try { text = decoder.decode(bytes); }
  catch { return { kind: "invalid_utf8", message: "Invalid UTF-8 record." }; }
  try { return { value: JSON.parse(text) }; }
  catch { return { kind: "malformed_json", message: "Malformed JSON record." }; }
}

function serialize(value: unknown): string {
  try { return JSON.stringify(value); }
  catch { return invalidSession("Recorded payload exceeds the supported JSON nesting depth."); }
}

function splitsPair(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1), after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function previewPrefix(text: string, length: number): string {
  return text.slice(0, splitsPair(text, length) ? length - 1 : length);
}

function actionPreview(name: string, args: unknown): Action {
  const remaining = ACTION_CHARS - name.length - 1;
  if (remaining < 0) return { action: previewPrefix(name, ACTION_CHARS), action_truncated: true };
  const text = serialize(args);
  return { action: `${name} ${previewPrefix(text, remaining)}`, action_truncated: text.length > remaining || undefined };
}

function substantialDetails(details: unknown): boolean {
  if (isRecord(details)) return Object.entries(details).some(([key, value]) =>
    key !== "truncated" && key !== "fullOutputPath" && value != null
      && (key !== "truncation" || !isRecord(value) || Object.keys(value).some(key => key !== "truncated")));
  if (typeof details === "string" || Array.isArray(details)) return details.length > 0;
  return typeof details === "number" || typeof details === "boolean";
}

function resultPreview(content: string | unknown[], details: unknown, isError: boolean | undefined): Result["preview"] {
  let text = "", chars = 0, pieces = 0;
  let hasImage = false, nonText = false;
  for (const part of typeof content === "string" ? [content] : content) {
    const value = typeof part === "string" ? part : isRecord(part) && part.type === "text" ? part.text : undefined;
    if (typeof value === "string") {
      if (pieces++ > 0) {
        if (chars < RESULT_CHARS) text += "\n";
        chars++;
      }
      if (chars < RESULT_CHARS) text += previewPrefix(value, RESULT_CHARS - chars);
      chars += value.length;
    } else if (isRecord(part) && part.type === "image") hasImage = true;
    else if (part != null) nonText = true;
  }
  const top = isRecord(details) ? details.truncated : undefined;
  const nested = isRecord(details) && isRecord(details.truncation) ? details.truncation.truncated : undefined;
  const upstream = top === true || nested === true ? true : top === false || nested === false ? false : undefined;
  const hasDetails = substantialDetails(details);
  return { result: text, is_error: isError, result_truncated: chars > RESULT_CHARS || hasImage || nonText || hasDetails || undefined,
    has_image: hasImage || undefined, non_text: nonText || undefined, has_details: hasDetails || undefined, upstream_truncated: upstream };
}

function callMatches(call: Call, q: Query): boolean {
  return (q.callIndex === undefined || q.callIndex === call.index) && (q.entryId === undefined || q.entryId === call.location.entry_id);
}

// Keep projections and at most one saved payload, all from the same sequential scan.
async function readSnapshot(file: FileHandle, size: number, q: Query, prior?: Source, display?: ActivityDisplay, displayEnd = size) {
  const base = q.page?.base ?? 0;
  const byId = new Map<string, { count: number; calls: Call[]; byName: Map<string, Matches> }>();
  const diagnostics: Diagnostics = [];
  let diagnosticCount = 0;
  const diagnose = (kind: string, message: string, location: ActivityLocation) => {
    diagnosticCount++;
    if (diagnostics.length < 5) diagnostics.push({ kind, message, byte_offset: location.byte_offset,
      line_byte_length: location.line_byte_length, line_number: location.line_number, content_index: location.content_index });
  };
  const inRange = (time: number | undefined) => (q.since === undefined && q.until === undefined)
    || (time !== undefined && (q.since === undefined || time >= q.since) && (q.until === undefined || time <= q.until));
  let sessionId: string | undefined, selectedCall: Call | undefined, argsValue: unknown;
  let selectedResult: { result: Result; message?: Record<string, unknown> } | undefined;
  const capturePersona = (row: unknown) => {
    if (display && isRecord(row) && row.type === "custom") {
      const commit = personaCommit(row);
      if (commit) display.session_persona_id = typeof commit.persona_id === "string" ? commit.persona_id : undefined;
    }
  };
  const accept = (bytes: Buffer | undefined, location: ActivityLocation) => {
    const parsed = bytes ? record(bytes) : { kind: "oversized_record", message: "Record exceeds the inspection byte limit." };
    if (!("value" in parsed)) {
      if (location.line_number === 1) invalidSession("Invalid Pi session header.");
      diagnose(parsed.kind, parsed.message, location);
      return;
    }
    const row = parsed.value;
    if (location.line_number === 1) {
      if (!isRecord(row) || row.type !== "session" || !nonempty(row.id) || (row.version !== 2 && row.version !== 3)
          || typeof row.cwd !== "string" || !isAbsolute(row.cwd) || row.cwd.includes("\0")) invalidSession("Invalid Pi session header.");
      sessionId = row.id;
      return;
    }
    if (!isRecord(row)) { diagnose("malformed_record", "Record must be an object.", location); return; }
    if (row.type !== "message") {
      capturePersona(row);
      return;
    }
    const m = row.message;
    if (!isRecord(m)) { diagnose("malformed_record", "Missing message payload.", location); return; }
    if (m.role !== "assistant" && m.role !== "toolResult") return;
    if (nonempty(row.id)) location.entry_id = row.id;
    if (typeof row.parentId === "string" || row.parentId === null) location.parent_id = row.parentId;
    const time = timestamp(row.timestamp);
    if (!location.entry_id || time === undefined || (row.parentId !== undefined && location.parent_id === undefined)) {
      diagnose("malformed_provenance", "Missing or invalid recorded provenance.", location);
    }
    const provenance = { location, inRange: inRange(time), timestamp: time === undefined ? undefined : String(row.timestamp),
      messageTime: typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : undefined };
    if (m.role === "assistant") {
      if (!Array.isArray(m.content)) { diagnose("malformed_record", "Assistant content must be an array.", location); return; }
      for (const [contentIndex, block] of m.content.entries()) {
        if (!isRecord(block) || block.type !== "toolCall") continue;
        const callLocation = { ...location, content_index: contentIndex };
        if (!nonempty(block.id) || !nonempty(block.name) || !Object.hasOwn(block, "arguments")) {
          diagnose("malformed_record", "Tool call requires an ID, name and recorded arguments.", callLocation);
          continue;
        }
        if (q.callId !== undefined && q.callId !== block.id) continue;
        let group = byId.get(block.id);
        if (!group) byId.set(block.id, group = { count: 0, calls: [], byName: new Map() });
        // Listing filters must not renumber exact-lookup indexes.
        const index = group.count++;
        if (q.tool !== undefined && q.tool !== block.name) continue;
        let matches = group.byName.get(block.name);
        if (!matches) group.byName.set(block.name, matches = { byEntry: new Map(), unresolved: [], lastInRange: -1 });
        const action = q.callId === undefined && location.byte_offset >= base
          ? actionPreview(block.name, block.arguments) : { action: "" };
        const call: Call = { ...provenance, ...action, location: callLocation, id: block.id, name: block.name, index,
          results: [], matches, unresolvedStart: matches.unresolved.length };
        group.calls.push(call);
        matches.only = matches.only === undefined ? call : null;
        const id = location.entry_id;
        if (id !== undefined) matches.byEntry.set(id, matches.byEntry.has(id) ? null : call);
        if (q.callId !== undefined && !selectedCall && callMatches(call, q)) {
          selectedCall = call;
          if (q.part === "args") argsValue = block.arguments;
        }
      }
    } else if (nonempty(m.toolCallId) && nonempty(m.toolName) && (typeof m.content === "string" || Array.isArray(m.content))
        && (m.isError === undefined || typeof m.isError === "boolean")) {
      const matches = byId.get(m.toolCallId)?.byName.get(m.toolName);
      if (!matches) return;
      // A direct parent can distinguish duplicate IDs. Otherwise keep the
      // unresolved result once, available for explicit selection, not as proof.
      const parent = location.parent_id;
      const call = matches.only ?? (typeof parent === "string" ? matches.byEntry.get(parent) : undefined);
      const result: Result = { ...provenance, preview: resultPreview(m.content, m.details, m.isError) };
      if (selectedCall?.matches === matches && (!call || call === selectedCall)
          && resultCount(selectedCall) === (q.resultIndex ?? 0)) {
        selectedResult = { result, message: q.part === "result" ? m : undefined };
      }
      if (call) call.results.push(result);
      else {
        if (result.inRange) matches.lastInRange = matches.unresolved.length;
        matches.unresolved.push(result);
      }
    } else diagnose("malformed_record", "Tool result requires an ID, name, content and an optional boolean error marker.", location);
  };
  let end = 0, line = 0, sawPrior = !prior, sawBase = base === 0;
  const scan = async (start: number, limit: number, displayOnly: boolean) => {
    let pending = 0;
    let parts: Buffer[] = [];
    q.signal?.throwIfAborted();
    for (let pos = start; pos < limit;) {
      const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, limit - pos));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, pos).catch(error => {
        if (!displayOnly) throw error;
        return { bytesRead: 0 };
      });
      q.signal?.throwIfAborted();
      if (bytesRead === 0) {
        if (displayOnly) break;
        stale();
      }
      const chunk = buffer.subarray(0, bytesRead);
      for (let from = 0; from < bytesRead;) {
        const nl = chunk.indexOf(10, from);
        const next = nl === -1 ? bytesRead : nl + 1;
        const piece = chunk.subarray(from, next);
        pending += piece.length;
        if (pending <= (line === 0 ? HEADER_BYTES + 1 : RECORD_BYTES)) parts.push(piece);
        else parts = [];
        if (nl !== -1) {
          const bytes = parts.length === 1 ? parts[0] : parts.length > 1 ? Buffer.concat(parts, pending) : undefined;
          if (displayOnly) {
            if (bytes) {
              const parsed = record(bytes);
              if ("value" in parsed) capturePersona(parsed.value);
            }
          } else {
            const location = { byte_offset: end, line_number: ++line, line_byte_length: pending };
            end = pos + next;
            if (end === base) sawBase = true;
            if (end === prior?.end) sawPrior = true;
            accept(bytes, location);
          }
          pending = 0;
          parts = [];
        }
        from = next;
      }
      pos += bytesRead;
    }
    return pending;
  };
  const pending = await scan(0, size, false);
  if (!sawPrior) stale();
  if (!sawBase) badInput("Cursor base is not a recorded line boundary.");
  if (!sessionId) invalidSession("No complete Pi session header.");
  if (pending) diagnose("unterminated_tail", "Pending tail has no terminating newline.",
    { byte_offset: end, line_number: line + 1, line_byte_length: pending });
  // Frozen pages keep the original evidence boundary; only the display follows later commits.
  if (display && size < displayEnd) await scan(size, displayEnd, true);
  return { sessionId, end, byId, argsValue, selectedResult, diagnosticCount, diagnostics };
}
type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;

function diagnosticsFor(snapshot: Snapshot) {
  const { diagnosticCount, diagnostics } = snapshot;
  return diagnosticCount ? { inspection_complete: false as const, diagnostics, total_diagnostics_count: diagnosticCount,
    diagnostics_truncated: diagnosticCount > diagnostics.length } : {};
}

function missingResult(snapshot: Snapshot) { return snapshot.diagnosticCount ? "incomplete" : "not_observed"; }
export function piActivityResult(response: ActivityResponse, display?: ActivityDisplay) {
  const session = display?.session_persona_id;
  const items = display?.items;
  const details = {
    ...response, ...(session !== undefined && { session_persona_id: session }),
    ...("items" in response && items && { items: response.items.map((item, index) => ({ ...item, ...items[index] })) }),
  };
  return { content: [{ type: "text" as const, text: JSON.stringify(response) }], details, isError: "error" in response };
}

export async function inspectPiSubagentActivity(larvaHome: string, input: unknown) {
  const display: ActivityDisplay = {};
  const response = await inspectActivity(larvaHome, input, display);
  return piActivityResult(response, "error" in response && response.status === "failed" ? undefined : display);
}

export function mcpActivityResult(response: ActivityResponse) {
  const isError = "error" in response;
  const text = isError ? response.error.message
    : response.status === "ambiguous" ? `${response.total_candidates_count} matching recorded calls; select a candidate.`
    : "items" in response ? `${response.items.length} recorded tool calls.` : "Recorded tool call details.";
  const content = [{ type: "text" as const, text }];
  return { content, structuredContent: response, isError };
}

function resultCount(call: Call): number {
  return call.results.length + call.matches.unresolved.length - call.unresolvedStart;
}

function detail(snapshot: Snapshot, source: Source, q: Query): ActivityResponse {
  const group = q.callId === undefined ? [] : snapshot.byId.get(q.callId)?.calls ?? [];
  const diagnostics = diagnosticsFor(snapshot);
  if (!group.length) {
    if (q.version) badInput("source_version does not match the selected call.");
    return { status: snapshot.diagnosticCount ? "partial" : "not_found", ...diagnostics,
      error: snapshot.diagnosticCount ? { code: "LARVA_SESSION_INVALID", message: "Call ID not observed; inspection was incomplete." }
        : { code: "LARVA_SESSION_NOT_FOUND", message: "Call ID not found in recorded session." } };
  }
  const matching = q.callIndex !== undefined ? group.slice(q.callIndex, q.callIndex + 1)
    : q.entryId !== undefined ? group.filter(call => callMatches(call, q)) : group;
  if (!matching.length) badInput("Call selector is out of range or does not match.");
  if (matching.length > 1) {
    if (q.version) badInput("source_version requires an exact call selection.");
    return { status: "ambiguous", candidates: matching.slice(0, 5).map(c => ({ index: c.index, ...c.location,
      call_timestamp: c.timestamp })), total_candidates_count: matching.length, candidates_truncated: matching.length > 5,
      selection: "Use the zero-based disambiguation_index or an entry_id that selects one call.", ...diagnostics };
  }
  const call = matching[0], count = resultCount(call);
  const ambiguous = count > 1 || count > call.results.length;
  if (q.resultIndex !== undefined && q.resultIndex >= count) badInput("result_index is out of range for recorded candidates.");
  const candidates: NonNullable<ActivityCallDetail["result_candidates"]> = [];
  const result = !ambiguous || q.resultIndex !== undefined ? snapshot.selectedResult?.result : undefined;
  // The requested result was captured in file order during the scan. Merge
  // only the first few candidates needed for the chooser.
  if (ambiguous) {
    let attached = 0, unresolved = call.unresolvedStart;
    for (let index = 0; index < Math.min(count, 5); index++) {
      const direct = call.results[attached], shared = call.matches.unresolved[unresolved];
      const next = direct && (!shared || direct.location.byte_offset < shared.location.byte_offset)
        ? call.results[attached++] : call.matches.unresolved[unresolved++];
      candidates.push({ ...next.location, index, result_timestamp: next.timestamp, is_error: next.preview.is_error });
    }
  }
  const response: ActivityResponse & { call: ActivityCallDetail } = { status: "success", session_id: snapshot.sessionId,
    ...diagnostics, call: {
      call_id: call.id, tool_name: call.name, call_location: call.location, call_timestamp: call.timestamp,
      call_message_timestamp: call.messageTime, result_state: result ? undefined : ambiguous ? "ambiguous" : missingResult(snapshot),
      result_location: result?.location, result_timestamp: result?.timestamp, result_message_timestamp: result?.messageTime,
      is_error: result?.preview.is_error, upstream_truncated: result?.preview.upstream_truncated,
      result_candidates_count: ambiguous ? count : undefined, result_candidates: ambiguous ? candidates : undefined,
      selected_result_index: q.resultIndex,
    } };
  if (q.part === "result" && !result) {
    if (q.version) badInput("source_version does not match an available segment.");
    return response;
  }
  const selection = hash(JSON.stringify([call.location.byte_offset, call.location.content_index, q.part,
    q.part === "result" ? result?.location.byte_offset : null]));
  if (q.version && q.version.selection !== selection) badInput("source_version belongs to a different call, result or segment part.");
  const text = serialize(q.part === "args" ? snapshot.argsValue : snapshot.selectedResult?.message);
  if (q.offset > text.length) badInput("Offset exceeds saved data length.");
  if (splitsPair(text, q.offset)) badInput("Offset splits a UTF-16 surrogate pair.");
  let next = Math.min(q.offset + q.length, text.length);
  // A length of one at a non-BMP character must still advance by the whole pair.
  if (splitsPair(text, next)) next += next === q.offset + 1 ? 1 : -1;
  const more = next < text.length;
  response.call.segment = { part: q.part, encoding: "json", offset_units: "UTF-16 code units",
    text: text.slice(q.offset, next), offset: q.offset, length: next - q.offset, total_chars: text.length, has_more: more,
    continuation_offset: more ? next : undefined, source_version: encode({ ...source, selection }),
    upstream_truncated: q.part === "result" ? result?.preview.upstream_truncated : undefined };
  return response;
}

function listing(snapshot: Snapshot, source: Source, q: Query, display?: ActivityDisplay): ActivityResponse {
  const base = q.page?.base ?? 0, after = q.page?.after;
  let eligible = 0, sawAfter = !after;
  const selected: { position: Position; call: Call; count: number }[] = [];
  for (const { calls, count } of snapshot.byId.values()) {
    for (const call of calls) {
      const start = call.location.byte_offset;
      if (start < base || !(call.inRange || call.matches.lastInRange >= call.unresolvedStart || call.results.some(r => r.inRange))) continue;
      const position: Position = [start, call.location.content_index];
      if (after && compare(position, after) === 0) sawAfter = true;
      if (after && compare(position, after) <= 0) continue;
      eligible++;
      selected.push({ position, call, count });
      selected.sort((a, b) => compare(a.position, b.position));
      if (selected.length > q.limit) q.page ? selected.pop() : selected.shift();
    }
  }
  if (!sawAfter) badInput("Cursor position does not identify a matching recorded call.");
  const more = q.page !== undefined && eligible > selected.length;
  if (display) display.items = [];
  const items = selected.map(({ call, count }): ActivityCallItem => {
    const item: ActivityCallItem = { call_id: call.id, action: call.action, action_truncated: call.action_truncated,
      disambiguation_index: count > 1 ? call.index : undefined };
    const resultCandidates = resultCount(call);
    if (resultCandidates > 1 || resultCandidates > call.results.length) {
      item.result_state = "ambiguous";
      item.result_candidates_count = resultCandidates;
      item.result_selection = "Use exact call lookup with result_index.";
    } else if (resultCandidates === 0) item.result_state = missingResult(snapshot);
    else Object.assign(item, call.results[0].preview);
    if (display?.items) {
      const callTime = call.messageTime;
      const resultTime = resultCandidates === 1 ? call.results[0]?.messageTime : undefined;
      const elapsed = callTime !== undefined && resultTime !== undefined ? resultTime - callTime : NaN;
      display.items.push({ tool_name: call.name,
        ...(call.timestamp !== undefined && { call_timestamp: call.timestamp }),
        ...(Number.isFinite(elapsed) && elapsed >= 0 && { duration_ms: elapsed }) });
    }
    return item;
  });
  return { status: "success", items, has_more: more, cursor: encode({ ...source, filter: q.filter,
    base: more ? base : source.end, after: more ? selected.at(-1)?.position : undefined }), ...diagnosticsFor(snapshot) };
}

/** Read-only recorded evidence. The internal signal rejects with its abort reason. */
export function inspectSubagentActivity(larvaHome: string, input: unknown): Promise<ActivityResponse> {
  return inspectActivity(larvaHome, input);
}

async function inspectActivity(larvaHome: string, input: unknown, display?: ActivityDisplay): Promise<ActivityResponse> {
  let signal: AbortSignal | undefined;
  try {
    const q = parse(input);
    signal = q.signal;
    signal?.throwIfAborted();
    const target = q.path, root = getLarvaHomePaths(await canonicalPath(larvaHome)).sessions;
    if (dirname(target) !== root || Buffer.byteLength(basename(target)) > MAX_SESSION_NAME_BYTES) {
      invalidSession("Invalid Pi session transcript path.");
    }
    await requireStateDirectory(root).catch(error => {
      if (isErrno(error, "ENOENT")) throw error;
      invalidSession("Invalid Pi session transcript directory.");
    });
    // Bind the descriptor to the entry checked for containment before reading any bytes.
    const entry = await lstat(target, { bigint: true });
    if (!entry.isFile() || await realpath(target) !== target) invalidSession("Invalid Pi session transcript path.");
    const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    let response: ActivityResponse;
    try {
      const initial = await file.stat({ bigint: true });
      if (!initial.isFile() || entry.dev !== initial.dev || entry.ino !== initial.ino) stale();
      const identity = hash(JSON.stringify([target, String(initial.dev), String(initial.ino)]));
      const prior = q.version ?? q.page;
      if (prior && (prior.file !== identity || BigInt(prior.end) > initial.size)) stale();
      const displayEnd = Number(initial.size);
      const size = q.version?.end ?? (q.page?.after ? q.page.end : displayEnd);
      if (!uint(size)) invalidSession("Session size exceeds the supported byte offset range.");
      const snapshot = await readSnapshot(file, size, q, prior, display, uint(displayEnd) ? displayEnd : size);
      const source = { file: identity, end: snapshot.end };
      signal?.throwIfAborted();
      response = q.callId !== undefined ? detail(snapshot, source, q) : listing(snapshot, source, q, display);
    } finally { await file.close(); }
    signal?.throwIfAborted();
    return response;
  } catch (error) {
    signal?.throwIfAborted();
    if (isErrno(error, "ENOENT")) {
      return { status: "failed", error: { code: "LARVA_SESSION_NOT_FOUND", message: "Session file not found." } };
    }
    if (isErrno(error, "ELOOP")) {
      return { status: "failed", error: { code: "LARVA_SESSION_INVALID", message: "Session path changed before opening." } };
    }
    return { status: "failed", error: toErrorEnvelope(error).error };
  }
}

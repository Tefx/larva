import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ACTIVITY_WIRE_MAX_BYTES, fitsActivityWire, inspectSubagentActivity, mcpActivityResult, piActivityResult } from "../../src/activity/inspector.ts";
import type { ActivityReadQuery, ActivityResponse, ActivitySegment } from "../../src/core/types.ts";

const day = "2026-08-21";
const stamp = `${day}T10:00:00Z`;
const later = `${day}T11:00:00Z`;
const latest = `${day}T12:00:00Z`;
const line = (value: unknown) => JSON.stringify(value) + "\n";
const headerRow = { type: "session", id: "child", version: 3, cwd: tmpdir() };
const header = line(headerRow);
const call = (id: string, ids: string[], args: unknown = {}, timestamp = stamp, name = "tool") =>
  line({ type: "message", id, parentId: null, timestamp, message: { role: "assistant",
    content: ids.map(id => ({ type: "toolCall", id, name, arguments: args })) } });
const result = (toolCallId: string, content: string, parentId: string, timestamp = later) =>
  line({ type: "message", id: `result-${toolCallId}-${parentId}`, parentId, timestamp, message: {
    role: "toolResult", toolCallId, toolName: "tool", content, isError: false,
  } });

async function fixture(run: (home: string, path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "larva-activity-"));
  try {
    const home = await realpath(dir);
    const sessions = join(home, "state", "sessions");
    await mkdir(sessions, { recursive: true });
    await run(home, join(sessions, "child.jsonl"));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

function wireSizes(response: ActivityResponse) {
  return [piActivityResult(response), mcpActivityResult(response)].map(envelope => Buffer.byteLength(JSON.stringify(envelope), "utf8"));
}

async function inspect(home: string, path: string, query: Omit<ActivityReadQuery, "task_id"> = {}) {
  const response = await inspectSubagentActivity(home, { task_id: path, ...query });
  assert.ok(wireSizes(response).every(size => size <= ACTIVITY_WIRE_MAX_BYTES));
  return response;
}

function listing(value: Awaited<ReturnType<typeof inspectSubagentActivity>>) {
  assert.equal(value.status, "success", JSON.stringify(value));
  assert.ok("items" in value);
  return value;
}
function detail(value: ActivityResponse) {
  assert.equal(value.status, "success", JSON.stringify(value));
  assert.ok("call" in value);
  return value.call;
}
function failed(value: ActivityResponse, code: string) {
  assert.equal(value.status, "failed");
  assert.equal(value.error.code, code);
  return value.error;
}

test("activity admits only canonical contained task IDs and rejects retired or malformed input", () => fixture(async (home, path) => {
  const outside = join(home, "outside.jsonl");
  const nestedEscape = join(home, "state", "sessions", "nested");
  await writeFile(outside, header + call("secret", ["outside"]));
  await symlink(outside, path);
  await symlink(home, nestedEscape, "dir");
  failed(await inspect(home, path), "LARVA_SESSION_INVALID");
  failed(await inspect(home, join(nestedEscape, "outside.jsonl")), "LARVA_SESSION_INVALID");
  failed(await inspect(home, outside), "LARVA_SESSION_INVALID");
  failed(await inspectSubagentActivity(home, { session_path: outside }), "LARVA_BAD_INPUT");
  failed(await inspectSubagentActivity(home, { task_id: path, session_path: path }), "LARVA_BAD_INPUT");
  failed(await inspectSubagentActivity(home, { task_id: path, limit: null }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { since_timestamp: "2026-02-30T00:00:00Z" }), "LARVA_BAD_INPUT");
  failed(await inspect(home, join(home, "\ud800.jsonl")), "LARVA_BAD_INPUT");
  await rm(path);
  await writeFile(path, header + call("recorded", ["inside"]));
  const alias = join(home, "alias");
  await symlink(home, alias, "dir");
  assert.deepEqual(listing(await inspect(alias, path)).items.map(x => x.call_id), ["inside"]);
  const linked = join(home, "state", "sessions", "linked.jsonl");
  await symlink(path, linked);
  failed(await inspect(alias, linked), "LARVA_SESSION_INVALID");
  await rm(path);
  failed(await inspect(alias, linked), "LARVA_SESSION_INVALID"); // dangling entry is not absence
  failed(await inspect(alias, path), "LARVA_SESSION_NOT_FOUND");
}));

test("byte-limited cursor drains the frozen window exactly once, then includes newly appended events", () => fixture(async (home, path) => {
  const ids = Array.from({ length: 20 }, (_, index) => `id-${index}`);
  const text = '漢😀"\\\n'.repeat(140);
  await writeFile(path, header + call("entry", ids, { text }) + ids.map(id => result(id, text, "entry")).join(""));
  let page = listing(await inspect(home, path, { limit: 20 }));
  assert.ok(page.has_more && page.items.length > 0 && page.items.length < 20);
  const seen = page.items.map(x => x.call_id);
  await appendFile(path, call("arrived", ["arrival"]));
  for (let i = 0; page.has_more; i++) {
    assert.ok(i < 20);
    page = listing(await inspect(home, path, { cursor: page.cursor, limit: 20 }));
    assert.ok(page.items.length);
    seen.push(...page.items.map(x => x.call_id));
  }
  assert.deepEqual(seen, ids);
  assert.deepEqual(listing(await inspect(home, path, { cursor: page.cursor })).items.map(x => x.call_id), ["arrival"]);
  await writeFile(path, header + call("metadata", ["漢".repeat(4000)]));
  const unpageable = await inspect(home, path);
  failed(unpageable, "LARVA_SESSION_INVALID");
  assert.ok(!("cursor" in unpageable));
}));

test("wire budget includes structured data and JSON-string escaping at the byte boundary", () => {
  const response: ActivityResponse = { status: "success", cursor: "cursor", has_more: false,
    items: [{ call_id: "tool-id", action: '😀漢\\"\n\ud800'.repeat(20) }] };
  if (wireSizes(response)[0] % 2) response.items[0].action += "\n"; // Five escaped wire bytes in Pi.
  const [initial] = wireSizes(response);
  response.items[0].action += "a".repeat((ACTIVITY_WIRE_MAX_BYTES - initial) / 2);
  assert.equal(wireSizes(response)[0], ACTIVITY_WIRE_MAX_BYTES);
  assert.equal(fitsActivityWire(response), true);
  assert.deepEqual(JSON.parse(piActivityResult(response).content[0].text), response);
  assert.deepEqual(mcpActivityResult(response).structuredContent, response);
  response.items[0].action += "a";
  const [pi, mcp] = wireSizes(response);
  assert.ok(pi > ACTIVITY_WIRE_MAX_BYTES && mcp <= ACTIVITY_WIRE_MAX_BYTES);
  assert.equal(fitsActivityWire(response), false);
});

test("incremental pages include old-call results and filter inclusively on either endpoint", () => fixture(async (home, path) => {
  await writeFile(path, header + call("old", ["late"]) + call("inside", ["matches-call"], {}, later)
    + call("excluded", ["other"], {}, later, "different"));
  const filter = { tool_name: "tool", since_timestamp: later, until_timestamp: later };
  let page = listing(await inspect(home, path, { ...filter, limit: 1 }));
  assert.deepEqual(page.items.map(x => [x.call_id, x.matched_by, x.update_type]), [["matches-call", "call_timestamp", undefined]]);
  await appendFile(path, call("new", ["new"], {}, later) + result("late", "at-boundary", "old")
    + result("matches-call", "match retained", "inside", latest));
  const cursor = page.cursor;
  failed(await inspect(home, path, { cursor }), "LARVA_BAD_INPUT");
  const updates: unknown[] = [];
  do {
    assert.ok(updates.length < 3);
    page = listing(await inspect(home, path, { ...filter, cursor: page.cursor, limit: 1 }));
    updates.push(...page.items.map(item => [item.call_id, item.result, item.update_type, item.matched_by]));
  } while (page.has_more);
  assert.deepEqual(updates, [["new", undefined, undefined, "call_timestamp"],
    ["late", "at-boundary", "late_result", "result_timestamp"],
    ["matches-call", "match retained", "late_result", "call_timestamp"]]);
  assert.deepEqual(listing(await inspect(home, path, { ...filter, cursor: page.cursor })).items, []);
}));

test("timestamp ranges and cursors distinguish sub-millisecond instants without rejecting equivalent spellings", () => fixture(async (home, path) => {
  const at = (digit: number) => `${day}T10:00:00.123000000000000000${digit}Z`;
  const filter = { since_timestamp: at(2), until_timestamp: at(2) };
  await writeFile(path, header + call("before", ["result-hit"], {}, at(1)) + call("hit", ["call-hit"], {}, at(2))
    + call("after", ["outside"], {}, at(3)) + result("result-hit", "included", "before", at(2)));
  const page = listing(await inspect(home, path, filter));
  assert.deepEqual(page.items.map(item => [item.call_id, item.matched_by]),
    [["result-hit", "result_timestamp"], ["call-hit", "call_timestamp"]]);
  failed(await inspect(home, path, { since_timestamp: at(3), until_timestamp: at(2) }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { ...filter, since_timestamp: at(1), cursor: page.cursor }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { ...filter, until_timestamp: at(3), cursor: page.cursor }), "LARVA_BAD_INPUT");
  await appendFile(path, call("next", ["next"], {}, at(2)));
  const sameInstant = `${day}T11:00:00.12300000000000000020+01:00`;
  assert.deepEqual(listing(await inspect(home, path, { since_timestamp: sameInstant, until_timestamp: sameInstant,
    cursor: page.cursor })).items.map(item => item.call_id), ["next"]);
}));

test("cancellation stops at the current chunk during scan, selected-record read, and prefix rehash", () => fixture(async (home, path) => {
  await writeFile(path, header + call("entry", ["target"], { text: "x".repeat(256 * 1024) }));
  for (const phase of ["readSnapshot", "savedSegment", "prefixDigest"]) {
    const controller = new AbortController();
    const reason = new Error(`Cancelled during ${phase}`);
    let requests = 0;
    // Observe real filesystem submissions: abort with the first chunk in flight.
    const hook = createHook({ init(_id, type) {
      if (type === "FSREQPROMISE" && new Error().stack?.includes(`at ${phase} (`)) {
        if (++requests === 1) controller.abort(reason);
      }
    } }).enable();
    try {
      await assert.rejects(inspect(home, path, { tool_call_id: "target", segment_part: "args", signal: controller.signal }),
        error => error === reason);
      assert.equal(requests, 1, `${phase} must not submit another chunk after cancellation`);
    } finally { hook.disable(); }
  }
}));

test("timestamp filtering preserves result ambiguity when only one endpoint is in range", () => fixture(async (home, path) => {
  await writeFile(path, header + call("early", ["match"])
    + result("match", "outside", "early", stamp) + result("match", "inside", "early", later));
  const [item] = listing(await inspect(home, path, { since_timestamp: later, until_timestamp: later })).items;
  assert.equal(item.matched_by, "result_timestamp");
  assert.equal(item.result_state, "ambiguous");
  assert.equal(item.result_candidates_count, 2);
  assert.equal(item.result, undefined);
}));

test("duplicate call selectors and zero-based result indexes follow recorded ancestry", () => fixture(async (home, path) => {
  await writeFile(path, header + call("branch-a", ["same", "unique"]) + call("branch-b", ["same"])
    + result("same", "first-a", "branch-a") + result("same", "only-b", "branch-b") + result("same", "second-a", "branch-a"));
  const exact = { tool_call_id: "same" };
  const ambiguous = await inspect(home, path, exact);
  assert.equal(ambiguous.status, "ambiguous");
  assert.deepEqual(ambiguous.candidates.map(c => [c.index, c.entry_id]), [[0, "branch-a"], [1, "branch-b"]]);
  const first = detail(await inspect(home, path, { ...exact, entry_id: "branch-a" }));
  assert.equal(first.result_state, "ambiguous");
  assert.equal(first.result_candidates_count, 2);
  assert.equal(first.segment, undefined);
  const selected = detail(await inspect(home, path, { ...exact, disambiguation_index: 0, result_index: 1 }));
  assert.equal(JSON.parse(selected.segment?.text ?? "").content, "second-a");
  assert.equal(selected.selected_result_index, 1);
  const second = detail(await inspect(home, path, { ...exact, disambiguation_index: 1 }));
  assert.equal(second.call_location.entry_id, "branch-b");
  assert.equal(JSON.parse(second.segment?.text ?? "").content, "only-b");
  failed(await inspect(home, path, { ...exact, entry_id: "branch-b", result_index: 1 }), "LARVA_BAD_INPUT");
  await appendFile(path, result("same", "unresolved", "missing-parent"));
  const unresolved = detail(await inspect(home, path, { ...exact, disambiguation_index: 1 }));
  assert.equal(unresolved.result_association, "ambiguous");
  assert.equal(unresolved.unassociated_results_count, 1);
  assert.equal(unresolved.segment, undefined);
}));

test("oversized records in sessions larger than 128 MiB do not abort a filtered one-item scan", () => fixture(async (home, path) => {
  await writeFile(path, header + call("first", ["same"], {}, stamp, "other") + call("before-gap", ["old"]));
  await truncate(path, 129 * 1024 * 1024); // Sparse oversized record, terminated below.
  await appendFile(path, "\n" + result("old", "unproven across gap", "omitted-parent")
    + call("target", ["same"], { text: "x".repeat(250) })
    + line({ type: "custom", id: "intermediate", parentId: "target" })
    + result("same", "verified", "intermediate") + call("too-late", ["out-of-range"], {}, latest)
    + call("wrong-tool", ["wrong-tool"], {}, later, "other"));
  const page = listing(await inspect(home, path, { limit: 1, since_timestamp: later, until_timestamp: later, tool_name: "tool" }));
  assert.equal(page.inspection_complete, false);
  assert.equal(page.diagnostics?.[0].kind, "oversized_record");
  const [item] = page.items;
  assert.equal(page.items.length, 1);
  assert.equal(item.call_id, "same");
  assert.equal(item.disambiguation_index, 1); // Full exact-lookup index, even under a tool filter.
  assert.equal(item.action.length, 200);
  assert.equal(item.action_truncated, true);
  assert.equal(item.matched_by, "result_timestamp");
  assert.equal(item.result, "verified");
  assert.equal(item.update_type, undefined);
  const old = detail(await inspect(home, path, { tool_call_id: "old" }));
  assert.equal(old.result_association, "ambiguous");
  assert.equal(old.unassociated_results_count, 1);
  assert.equal(old.segment, undefined);
}));

test("a single matching call still requires a unique, earlier parent chain", () => fixture(async (home, path) => {
  await writeFile(path, header + call("target", ["unique"]) + call("other-branch", ["different"])
    + result("unique", "wrong branch", "other-branch")
    + line({ type: "custom", id: "link", parentId: "target" })
    + result("unique", "proved", "link")
    + line({ type: "custom", id: "link", parentId: "target" })
    + result("unique", "duplicate link", "link", latest));
  const exact = { tool_call_id: "unique" };
  const callDetail = detail(await inspect(home, path, exact));
  assert.equal(callDetail.unassociated_results_count, 2);
  assert.equal(callDetail.result_candidates_count, 3);
  assert.equal(callDetail.segment, undefined);
  const verified = detail(await inspect(home, path, { ...exact, result_index: 1 }));
  assert.equal(JSON.parse(verified.segment?.text ?? "").content, "proved");
}));

test("activity uses the shared Pi header admission and requires a complete session ID", () => fixture(async (home, path) => {
  for (const invalid of [{ cwd: "relative" }, { cwd: "/bad\0cwd" }, { cwd: undefined }, { version: 1 }, { id: undefined }]) {
    await writeFile(path, line({ ...headerRow, ...invalid }) + call("entry", ["id"]));
    failed(await inspect(home, path), "LARVA_SESSION_INVALID");
  }
  await writeFile(path, header.trimEnd());
  failed(await inspect(home, path), "LARVA_SESSION_INVALID");
  await writeFile(path, line({ ...headerRow, version: 2 }) + call("entry", ["id"]));
  assert.equal(listing(await inspect(home, path)).items[0].call_id, "id");
}));

test("UTF-16 segments bind exact selections and validate the consumed prefix across append and rewrite", () => fixture(async (home, path) => {
  const content = { value: "😀漢" + '\\"漢😀'.repeat(2000) };
  await writeFile(path, header + call("entry", ["a", "b"], content) + result("a", "result", "entry"));
  const query = { tool_call_id: "a", segment_part: "args" as const };
  const expected = JSON.stringify(content);
  const split = expected.indexOf("😀") + 1;
  const first = detail(await inspect(home, path, { ...query, length: split })).segment;
  assert.ok(first);
  assert.equal(first.offset_units, "UTF-16 code units");
  const pairStart = split - 1;
  assert.equal(first.continuation_offset, pairStart);
  assert.equal(first.text, expected.slice(0, pairStart));
  failed(await inspect(home, path, { ...query, offset: pairStart }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { ...query, offset: split, source_version: first.source_version }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { ...query, tool_call_id: "b", offset: pairStart, source_version: first.source_version }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { ...query, segment_part: "result", offset: pairStart, source_version: first.source_version }), "LARVA_BAD_INPUT");
  const pair = detail(await inspect(home, path, { ...query, offset: pairStart, length: 1, source_version: first.source_version })).segment;
  assert.ok(pair);
  assert.equal(pair.text, "😀");
  assert.equal(pair.continuation_offset, pairStart + 2);
  await appendFile(path, call("new-entry", ["a"]));
  let text = first.text + pair.text, offset = pair.continuation_offset;
  while (offset < expected.length) {
    const segment: ActivitySegment | undefined = detail(await inspect(home, path, {
      ...query, offset, length: 4000, source_version: first.source_version,
    })).segment;
    assert.ok(segment && segment.length > 0);
    assert.equal(segment.offset, offset);
    assert.equal(segment.source_version, first.source_version);
    assert.equal(segment.total_chars, expected.length);
    assert.ok(segment.text.isWellFormed());
    offset += segment.length;
    text += segment.text;
    assert.equal(segment.continuation_offset, segment.has_more ? offset : undefined);
  }
  assert.equal(text, expected);
  const copy = `${path}.replacement`;
  await writeFile(copy, header + call("entry", ["a", "b"], content) + result("a", "result", "entry") + call("new-entry", ["a"]));
  await rename(copy, path);
  failed(await inspect(home, path, { ...query, offset: pairStart, source_version: first.source_version }), "LARVA_SESSION_INVALID");
  const replaced = detail(await inspect(home, path, { ...query, disambiguation_index: 0, length: split })).segment;
  assert.ok(replaced);
  await writeFile(path, header + call("entry", ["a", "b"], { value: content.value.replace("漢", "字") }) + result("a", "result", "entry") + call("new-entry", ["a"]));
  failed(await inspect(home, path, { ...query, disambiguation_index: 0, offset: pairStart, source_version: replaced.source_version }), "LARVA_SESSION_INVALID");
}));

test("exact lookup preserves identities when they fit and fails within the wire cap when they do not", () => fixture(async (home, path) => {
  const id = '漢"'.repeat(220), name = '😀\\'.repeat(220);
  await writeFile(path, header + call("entry", [id], { text: "漢".repeat(4000) }, stamp, name));
  const expanded = detail(await inspect(home, path, { tool_call_id: id, segment_part: "args", length: 4000 }));
  assert.equal(expanded.call_id, id);
  assert.equal(expanded.tool_name, name);
  assert.ok(expanded.segment?.has_more);
  for (const [oversizedId, oversizedName] of [["漢".repeat(2500), "tool"], ["id", '😀\\'.repeat(1800)]]) {
    await writeFile(path, header + call("entry", [oversizedId], {}, stamp, oversizedName));
    for (const segment_part of ["args", "result"] as const) {
      const response = await inspect(home, path, { tool_call_id: oversizedId, segment_part });
      assert.match(failed(response, "LARVA_SESSION_INVALID").message, /metadata exceeds the wire byte limit/);
    }
  }
}));

test("compact projection preserves result flags while detail returns the saved result message", () => fixture(async (home, path) => {
  const saved = { role: "toolResult", toolCallId: "mixed", toolName: "tool",
    content: [{ type: "text", text: "first" }, { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
      { type: "text", text: "second" }], details: { count: 2, fullOutputPath: join(home, "not-a-file"), truncation: { truncated: false } },
    isError: false, timestamp: 13 };
  await writeFile(path, header + call("entry", ["mixed"]) + line({ type: "message", id: "saved", parentId: "entry",
    timestamp: later, message: saved }));
  const [summary] = listing(await inspect(home, path)).items;
  assert.equal(summary.result, "first\nsecond");
  assert.equal(summary.result_truncated, true);
  assert.equal(summary.has_image, true);
  assert.equal(summary.has_details, true);
  assert.equal(summary.is_error, false);
  assert.equal(summary.upstream_truncated, false);
  const expanded = detail(await inspect(home, path, { tool_call_id: "mixed" }));
  assert.equal(expanded.result_message_timestamp, 13);
  assert.deepEqual(JSON.parse(expanded.segment?.text ?? ""), saved);
}));

test("an unterminated tail is incomplete until its newline is visible", () => fixture(async (home, path) => {
  await writeFile(path, header + call("visible", ["prior"]) + call("tail", ["pending"]).trimEnd());
  const first = listing(await inspect(home, path));
  assert.equal(first.inspection_complete, false);
  assert.equal(first.items[0].result_state, "incomplete");
  assert.equal((await inspect(home, path, { tool_call_id: "pending" })).status, "partial");
  await appendFile(path, "\n");
  const next = listing(await inspect(home, path, { cursor: first.cursor }));
  assert.deepEqual(next.items.map(x => x.call_id), ["pending"]);
  assert.equal(next.inspection_complete, undefined);
}));

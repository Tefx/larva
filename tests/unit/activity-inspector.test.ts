import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFile, link, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectPiSubagentActivity, inspectSubagentActivity, mcpActivityResult, piActivityResult } from "../../src/activity/inspector.ts";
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
const result = (toolCallId: string, content: unknown, parentId: string, timestamp = later, toolName = "tool") =>
  line({ type: "message", id: `result-${toolCallId}-${parentId}`, parentId, timestamp, message: {
    role: "toolResult", toolCallId, toolName, content, isError: false,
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

function inspect(home: string, path: string, query: Omit<ActivityReadQuery, "task_id"> = {}) {
  return inspectSubagentActivity(home, { task_id: path, ...query });
}

function listing(value: ActivityResponse) {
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
  failed(await inspect(home, path, { since_timestamp: "2026-08-21T10:00:00" }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { since_timestamp: "2026-13-21T10:00:00Z" }), "LARVA_BAD_INPUT");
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
  await rename(join(home, "state", "sessions"), join(home, "relocated"));
  await writeFile(join(home, "relocated", "child.jsonl"), header + call("secret", ["relocated"]));
  await symlink(join(home, "relocated"), join(home, "state", "sessions"), "dir");
  failed(await inspect(home, path), "LARVA_SESSION_INVALID");
}));

test("entry and preview bounds do not depend on envelope bytes or cut surrogate pairs", () => fixture(async (home, path) => {
  const ids = Array.from({ length: 21 }, (_, index) => `id-${index}`);
  const name = "漢".repeat(199) + "😀";
  const text = "漢".repeat(499) + "😀" + "more";
  await writeFile(path, header + call("entry", ids, {}, stamp, name)
    + ids.map(id => result(id, [{ type: "text", text }, { type: "text", text: "later" }], "entry", later, name)).join(""));
  failed(await inspect(home, path, { limit: 21 }), "LARVA_BAD_INPUT");
  const response = listing(await inspect(home, path, { limit: 20 }));
  assert.deepEqual(response.items.map(x => x.call_id), ids.slice(1));
  assert.equal(response.has_more, false);
  for (const item of response.items) {
    assert.equal(item.action, name.slice(0, 199));
    assert.equal(item.action_truncated, true);
    assert.equal(item.result, text.slice(0, 499));
    assert.equal(item.result_truncated, true);
  }
  const pi = piActivityResult(response);
  assert.ok(Buffer.byteLength(pi.content[0].text) > 8192);
  assert.deepEqual(JSON.parse(pi.content[0].text), JSON.parse(JSON.stringify(response)));
  const mcp = mcpActivityResult(response);
  assert.ok(Buffer.byteLength(JSON.stringify(mcp)) > 8192);
  assert.deepEqual(mcp.structuredContent, response);
  await appendFile(path, call("args-boundary", ["args"], "a".repeat(193) + "😀")
    + call("exact-fit", ["fit"], "a".repeat(193)) + result("fit", "a".repeat(498) + "😀", "exact-fit"));
  const [args, fit] = listing(await inspect(home, path, { cursor: response.cursor })).items;
  assert.equal(args.action, `tool "${"a".repeat(193)}`);
  assert.equal(args.action_truncated, true);
  assert.equal(fit.action.length, 200);
  assert.equal(fit.action_truncated, undefined);
  assert.equal(fit.result, "a".repeat(498) + "😀");
  assert.equal(fit.result_truncated, undefined);
}));

const commit = (persona_id: string | null, spec_digest = persona_id === null ? null : `sha256:${"a".repeat(64)}`) =>
  line({ type: "custom", customType: "larva-active-persona-commit", data: { schema_version: 1, source: "startup", persona_id, spec_digest } });

test("Pi activity joins display metadata in the canonical scan without changing model or MCP bytes", () => fixture(async (home, path) => {
  const rows = [
    ["elapsed", "10", "33", stamp, 23], ["same", "4", "4", stamp, 0], ["reverse", "4", "3", stamp, undefined],
    ["wrong-type", '"4"', "10", stamp, undefined], ["nonfinite", "1e400", "10", stamp, undefined],
    ["overflow", "-1.7e308", "1.7e308", stamp, undefined], ["no-provenance", "5", "6", "invalid", 1],
  ] as const;
  // Insert each numeric token as recorded JSON, including valid JSON numbers that overflow JS.
  const timed = (row: string, token: string) => row.replace('"message":{', `"message":{"timestamp":${token},`);
  await writeFile(path, header + commit("earlier") + rows.map(([id, start, end, at]) =>
    timed(call(`call-${id}`, [id], {}, at, `tool-${id}`), start) + timed(result(id, "ok", `call-${id}`, later, `tool-${id}`), end)).join("")
    + commit("recorded") + commit("not-valid", "bad-digest"));
  const query = { task_id: path, limit: 20 };
  const observe = async <T>(run: () => Promise<T>) => {
    let openRequests = 0, readRequests = 0;
    const hook = createHook({ init(_id, type) {
      if (type !== "FSREQPROMISE") return;
      const stack = new Error().stack ?? "";
      if (stack.includes("at open (")) openRequests++;
      if (stack.includes("at readSnapshot (")) readRequests++;
    } }).enable();
    try { return { value: await run(), openRequests, readRequests }; } finally { hook.disable(); }
  };
  const canonical = await observe(() => inspectSubagentActivity(home, query));
  const pi = await observe(() => inspectPiSubagentActivity(home, query));
  assert.equal(canonical.openRequests, 1);
  assert.equal(pi.openRequests, canonical.openRequests);
  assert.equal(pi.readRequests, canonical.readRequests);
  assert.equal(pi.value.content[0].text, JSON.stringify(canonical.value));
  assert.deepEqual(mcpActivityResult(canonical.value).structuredContent, canonical.value);
  assert.equal(pi.value.details.session_persona_id, "recorded");
  const items = pi.value.details.items;
  assert.ok(items);
  for (const [index, [id, , , at, duration_ms]] of rows.entries()) {
    assert.deepEqual(items[index], { ...listing(canonical.value).items[index], tool_name: `tool-${id}`,
      ...(at === stamp && { call_timestamp: at }), ...(duration_ms !== undefined && { duration_ms }) });
  }
  await appendFile(path, commit(null));
  assert.ok(!Object.hasOwn((await inspectPiSubagentActivity(home, query)).details, "session_persona_id"));
}));

test("cursor drains a frozen call window exactly once before seeing new appends", () => fixture(async (home, path) => {
  await writeFile(path, header + commit("earlier") + call("entry", ["initial"]));
  const initial = listing(await inspect(home, path));
  await appendFile(path, call("batch", ["a", "b", "c"], { message: "paged text" }));
  const first = listing(await inspect(home, path, { cursor: initial.cursor, limit: 1 }));
  assert.equal(first.has_more, true);
  assert.deepEqual(first.items.map(x => x.call_id), ["a"]);
  const head = detail(await inspect(home, path, { tool_call_id: "b", segment_part: "args", length: 1 })).segment!;
  const queries = [{ cursor: first.cursor, limit: 2 }, { tool_call_id: "b", segment_part: "args" as const,
    source_version: head.source_version, offset: head.continuation_offset }];
  const frozen = await Promise.all(queries.map(query => inspect(home, path, query)));
  await appendFile(path, call("arrived", ["arrival"]) + "{malformed\n" + commit("current") + commit("bad", "invalid"));
  for (const [index, query] of queries.entries()) {
    const pi = await inspectPiSubagentActivity(home, { task_id: path, ...query });
    assert.equal(pi.details.session_persona_id, "current");
    assert.equal(pi.content[0].text, JSON.stringify(frozen[index]));
    assert.deepEqual(await inspect(home, path, query), frozen[index]);
  }
  await appendFile(path, commit(null));
  assert.ok(!Object.hasOwn((await inspectPiSubagentActivity(home, { task_id: path, ...queries[0] })).details, "session_persona_id"));
  const rest = listing(frozen[0]);
  assert.equal(rest.has_more, false);
  assert.deepEqual(rest.items.map(x => x.call_id), ["b", "c"]);
  assert.deepEqual(listing(await inspect(home, path, { cursor: rest.cursor })).items.map(x => x.call_id), ["arrival"]);
}));

test("incremental pages do not replay old calls and filter new calls on either endpoint", () => fixture(async (home, path) => {
  await writeFile(path, header + call("old", ["late"]) + call("inside", ["matches-call"], {}, later)
    + call("excluded", ["other"], {}, later, "different"));
  const filter = { tool_name: "tool", since_timestamp: later, until_timestamp: later };
  const initial = listing(await inspect(home, path, filter));
  assert.deepEqual(initial.items.map(x => x.call_id), ["matches-call"]);
  await appendFile(path, call("new", ["new"], {}, later) + result("late", "at-boundary", "old")
    + result("matches-call", "match retained", "inside", latest)
    + call("new-result", ["result-hit"]) + result("result-hit", "new result", "new-result", later));
  failed(await inspect(home, path, { cursor: initial.cursor }), "LARVA_BAD_INPUT");
  const page = listing(await inspect(home, path, { ...filter, cursor: initial.cursor }));
  assert.deepEqual(page.items.map(item => [item.call_id, item.result]), [["new", undefined], ["result-hit", "new result"]]);
  assert.deepEqual(listing(await inspect(home, path, { ...filter, cursor: page.cursor })).items, []);
  assert.equal(JSON.parse(detail(await inspect(home, path, { tool_call_id: "late" })).segment?.text ?? "").content, "at-boundary");
}));

test("timestamp ranges use native millisecond precision and bind equivalent instants to the same cursor", () => fixture(async (home, path) => {
  const at = (millis: number) => `${day}T10:00:00.${millis}Z`;
  const filter = { since_timestamp: at(123), until_timestamp: at(123) };
  await writeFile(path, header + call("before", ["result-hit"], {}, at(122))
    + call("hit", ["call-hit"], {}, `${day}T10:00:00.1239Z`) + call("after", ["outside"], {}, at(124))
    + result("result-hit", "included", "before", at(123)));
  const page = listing(await inspect(home, path, filter));
  assert.deepEqual(page.items.map(item => item.call_id), ["result-hit", "call-hit"]);
  failed(await inspect(home, path, { since_timestamp: at(124), until_timestamp: at(123) }), "LARVA_BAD_INPUT");
  failed(await inspect(home, path, { ...filter, since_timestamp: at(122), cursor: page.cursor }), "LARVA_BAD_INPUT");
  await appendFile(path, call("next", ["next"], {}, at(123)));
  const sameInstant = `${day}T11:00:00.123+01:00`;
  assert.deepEqual(listing(await inspect(home, path, { since_timestamp: sameInstant, until_timestamp: sameInstant,
    cursor: page.cursor })).items.map(item => item.call_id), ["next"]);
  const epoch = "1970-01-01T00:00:00Z";
  await appendFile(path, call("epoch", ["epoch"], {}, epoch));
  assert.deepEqual(listing(await inspect(home, path, { since_timestamp: epoch, until_timestamp: epoch })).items.map(item => item.call_id), ["epoch"]);
}));

test("cancellation stops the sequential scan while a chunk is in flight", () => fixture(async (home, path) => {
  await writeFile(path, header + call("entry", ["target"], { text: "x".repeat(256 * 1024) }));
  const controller = new AbortController();
  const reason = new Error("Cancelled during transcript read");
  let requests = 0;
  const hook = createHook({ init(_id, type) {
    if (type === "FSREQPROMISE" && new Error().stack?.includes("at readSnapshot (")) {
      if (++requests === 1) controller.abort(reason);
    }
  } }).enable();
  try {
    await assert.rejects(inspect(home, path, { tool_call_id: "target", segment_part: "args", signal: controller.signal }),
      error => error === reason);
    assert.equal(requests, 1);
  } finally { hook.disable(); }
}));

test("timestamp filtering preserves result ambiguity when only one endpoint is in range", () => fixture(async (home, path) => {
  await writeFile(path, header + call("early", ["match"])
    + result("match", "outside", "early", stamp) + result("match", "inside", "early", later));
  const [item] = listing(await inspect(home, path, { since_timestamp: later, until_timestamp: later })).items;
  assert.equal(item.call_id, "match");
  assert.equal(item.result_state, "ambiguous");
  assert.equal(item.result_candidates_count, 2);
  assert.equal(item.result, undefined);
}));

test("duplicate call selectors and result indexes use file order with direct-parent disambiguation", () => fixture(async (home, path) => {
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
  await appendFile(path, result("same", "unresolved", "missing-parent") + result("same", "next-b", "branch-b") + call("later-branch", ["same"]));
  const unresolved = detail(await inspect(home, path, { ...exact, disambiguation_index: 1 }));
  assert.equal(unresolved.result_state, "ambiguous");
  assert.equal(unresolved.segment, undefined);
  assert.deepEqual(unresolved.result_candidates?.map(c => [c.index, c.parent_id]), [[0, "branch-b"], [1, "missing-parent"], [2, "branch-b"]]);
  for (const [result_index, content] of [[1, "unresolved"], [2, "next-b"]] as const) {
    const explicit = detail(await inspect(home, path, { ...exact, entry_id: "branch-b", result_index }));
    assert.equal(JSON.parse(explicit.segment?.text ?? "").content, content);
  }
  assert.equal(detail(await inspect(home, path, { ...exact, entry_id: "later-branch" })).result_state, "not_observed");
  await appendFile(path, [3, 4, 5, 6].map(index => result("same", `candidate ${index}`, "branch-b")).join(""));
  const highIndex = detail(await inspect(home, path, { ...exact, entry_id: "branch-b", result_index: 6 }));
  assert.equal(highIndex.result_candidates?.length, 5);
  assert.equal(highIndex.result_candidates_count, 7);
  assert.ok(highIndex.segment);
  assert.equal(JSON.parse(highIndex.segment.text).content, "candidate 6");
  failed(await inspect(home, path, { ...exact, entry_id: "branch-b", result_index: 5,
    source_version: highIndex.segment.source_version }), "LARVA_BAD_INPUT");
}));

test("entry_id does not choose between duplicate call blocks in one entry", () => fixture(async (home, path) => {
  await writeFile(path, header + call("target", ["same", "same"]) + result("same", "not uniquely attributable", "target"));
  const ambiguous = await inspect(home, path, { tool_call_id: "same", entry_id: "target" });
  assert.equal(ambiguous.status, "ambiguous");
  assert.deepEqual(ambiguous.candidates.map(c => [c.index, c.content_index]), [[0, 0], [1, 1]]);
  const candidate = detail(await inspect(home, path, { tool_call_id: "same", disambiguation_index: 1 }));
  assert.equal(candidate.result_state, "ambiguous");
  assert.equal(candidate.result_candidates_count, 1);
  assert.equal(candidate.segment, undefined);
}));

test("oversized records in sessions larger than 128 MiB do not abort a filtered one-item scan", () => fixture(async (home, path) => {
  await writeFile(path, header + call("first", ["same"], {}, stamp, "other") + call("before-gap", ["old"]));
  await truncate(path, 129 * 1024 * 1024); // Sparse oversized record, terminated below.
  await appendFile(path, "\n" + result("old", "matched by ID across gap", "omitted-parent")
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
  assert.equal(item.result, "verified");
  const old = detail(await inspect(home, path, { tool_call_id: "old" }));
  assert.equal(JSON.parse(old.segment?.text ?? "").content, "matched by ID across gap");
}));

test("activity checks Pi header admission and requires a complete session ID", () => fixture(async (home, path) => {
  for (const invalid of [{ cwd: "relative" }, { cwd: "/bad\0cwd" }, { cwd: undefined }, { version: 1 }, { id: undefined }]) {
    await writeFile(path, line({ ...headerRow, ...invalid }) + call("entry", ["id"]));
    failed(await inspect(home, path), "LARVA_SESSION_INVALID");
  }
  await writeFile(path, header.trimEnd());
  failed(await inspect(home, path), "LARVA_SESSION_INVALID");
  await writeFile(path, line({ ...headerRow, version: 2 }) + call("entry", ["id"]));
  assert.equal(listing(await inspect(home, path)).items[0].call_id, "id");
}));

test("UTF-16 segments bind exact selections and remain pinned across append", () => fixture(async (home, path) => {
  const content = { value: "😀漢" + '\\"漢😀'.repeat(2000) };
  await writeFile(path, header + call("entry", ["a", "b"], content) + result("a", "result", "entry"));
  const query = { tool_call_id: "a", segment_part: "args" as const };
  const expected = JSON.stringify(content);
  failed(await inspect(home, path, { ...query, length: 4001 }), "LARVA_BAD_INPUT");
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
    assert.ok(segment && segment.length > 0 && segment.length <= 4000);
    if (expected.length - offset >= 4000) assert.ok(segment.length >= 3999);
    assert.equal(segment.offset, offset);
    assert.equal(segment.source_version, first.source_version);
    assert.equal(segment.total_chars, expected.length);
    assert.ok(segment.text.isWellFormed());
    offset += segment.length;
    text += segment.text;
    assert.equal(segment.continuation_offset, segment.has_more ? offset : undefined);
  }
  assert.equal(text, expected);
}));

test("cursor and source version bind the path, device, inode and last complete byte offset", () => fixture(async (home, path) => {
  const original = header + call("entry", ["id"], { text: "original" });
  await writeFile(path, original);
  const query = { tool_call_id: "id", segment_part: "args" as const };
  const { cursor } = listing(await inspect(home, path));
  const segment = detail(await inspect(home, path, { ...query, length: 1 })).segment;
  assert.ok(segment);
  const { dev, ino } = await stat(path, { bigint: true });
  const checkStale = async (target = path, transform = (token: string) => token) => {
    for (const response of [await inspect(home, target, { cursor: transform(cursor) }),
      await inspect(home, target, { ...query, offset: 1, source_version: transform(segment.source_version) })]) {
      assert.match(failed(response, "LARVA_SESSION_INVALID").message, /snapshot changed/);
    }
  };
  // Change only the device in the identity represented by a real token; no test mounts needed.
  await checkStale(path, token => {
    const data = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    const fingerprint = (device: bigint) => createHash("sha256").update(JSON.stringify([path, String(device), String(ino)])).digest("hex");
    assert.equal(data.file, fingerprint(dev));
    data.file = fingerprint(dev + 1n);
    return Buffer.from(JSON.stringify(data)).toString("base64url");
  });
  const alias = join(home, "state", "sessions", "hardlink.jsonl");
  await link(path, alias);
  await checkStale(alias);
  // Same-size edits on the same inode are not content-digest checked.
  await writeFile(path, original.replace("original", "modified"));
  assert.equal((await stat(path, { bigint: true })).ino, ino);
  assert.deepEqual(listing(await inspect(home, path, { cursor })).items, []);
  const continued = detail(await inspect(home, path, { ...query, offset: 1, source_version: segment.source_version })).segment;
  assert.ok(continued);
  assert.deepEqual(JSON.parse(segment.text + continued.text), { text: "modified" });
  await truncate(path, Buffer.byteLength(original) - 1);
  await checkStale();
  const replacement = `${path}.replacement`;
  await writeFile(replacement, original);
  await rename(replacement, path);
  assert.notEqual((await stat(path, { bigint: true })).ino, ino);
  await checkStale();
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
  const piPartial = await inspectPiSubagentActivity(home, { task_id: path, tool_call_id: "pending" });
  assert.equal(piPartial.isError, true);
  assert.equal(piPartial.content[0].text, JSON.stringify(await inspect(home, path, { tool_call_id: "pending" })));
  assert.equal(piPartial.details.status, "partial");
  await appendFile(path, "\n");
  const next = listing(await inspect(home, path, { cursor: first.cursor }));
  assert.deepEqual(next.items.map(x => x.call_id), ["pending"]);
  assert.equal(next.inspection_complete, undefined);
  const piPending = await inspectPiSubagentActivity(home, { task_id: path, tool_call_id: "pending" });
  assert.equal(piPending.isError, false);
  assert.equal(JSON.parse(piPending.content[0].text).call.result_state, "not_observed");
}));

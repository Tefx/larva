import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { LarvaError } from "../../src/core/errors.ts";
import { getLarvaHomePaths, modelMapProfilePath, resolveLarvaHome } from "../../src/core/paths.ts";
import { readArtifactSlice, readRunTextSlice, writeOutputSnapshot } from "../../src/store/artifacts.ts";
import { loadDiskModelMap } from "../../src/store/model-map.ts";
import { PersonaStore } from "../../src/store/persona-store.ts";
import { captureProcessIdentity } from "../../src/store/process-identity.ts";
import { resolveCanonicalSessionPath, scanDiskSessions } from "../../src/store/session-index.ts";

function json(id: string, prompt = "Private instructions", description = `Persona ${id}`): string {
  return JSON.stringify({ id, description, model: "example/model", prompt });
}

function markdown(prompt = "Private instructions", explicitId?: string): string {
  return `---\n${explicitId === undefined ? "" : `id: ${explicitId}\n`}description: Example Persona\nmodel: example/model\n---\n${prompt}\n`;
}

async function fixture(run: (home: string, store: PersonaStore, personas: string, sources: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "larva-personas-artifacts-"));
  try {
    const home = resolveLarvaHome({ LARVA_HOME: join(root, "home") });
    const { personas } = getLarvaHomePaths(home);
    const sources = join(root, "sources");
    await mkdir(personas, { recursive: true });
    await mkdir(sources);
    await run(home, new PersonaStore(home), personas, sources);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function assertPartial(committed_ids: string[], pruned_ids: string[], failed_id: string) {
  return (error: unknown) => {
    assert.ok(error instanceof LarvaError);
    assert.equal(error.code, "LARVA_STORE_WRITE_FAILED");
    assert.deepEqual(error.details, { committed_ids, pruned_ids, failed_id });
    return true;
  };
}

test("get isolates broken siblings; list diagnoses conflicts and only returns valid personas", () => fixture(async (_, store, personas) => {
  await writeFile(join(personas, "zulu.json"), json("zulu", "secret"));
  await writeFile(join(personas, "alpha.md"), markdown());
  await writeFile(join(personas, "both.md"), markdown());
  await writeFile(join(personas, "both.json"), "malformed");
  await writeFile(join(personas, "broken.json"), "malformed");
  await writeFile(join(personas, ".hidden.json"), "malformed");
  await mkdir(join(personas, "unreadable.md"));

  assert.equal((await store.get("alpha")).id, "alpha");
  await assert.rejects(store.get("both"), { code: "LARVA_PERSONA_CONFLICT" });
  await assert.rejects(store.get("missing"), { code: "LARVA_PERSONA_NOT_FOUND" });
  await assert.rejects(store.get("broken"), { code: "LARVA_PERSONA_INVALID" });
  await assert.rejects(store.get("unreadable"), { code: "LARVA_PERSONA_INVALID" });
  await assert.rejects(store.get("../alpha"), { code: "LARVA_BAD_INPUT" });
  const summaries = await store.list();
  assert.deepEqual(summaries.map(item => item.id), ["alpha", "zulu"]);
  assert.ok(summaries.every(item => !("prompt" in item) && !("tools" in item)));
  assert.deepEqual(store.diagnostics.map(({ persona_id, code }) => [persona_id, code]), [
    ["both", "LARVA_PERSONA_CONFLICT"], ["broken", "LARVA_PERSONA_INVALID"], ["unreadable", "LARVA_PERSONA_INVALID"],
  ]);
  assert.deepEqual((await store.list({ query: " EXAMPLE ", limit: 1, full: true })).map(item => item.prompt), ["Private instructions"]);
  assert.equal(store.diagnostics.length, 3);
  assert.deepEqual(await store.list({ query: "secret" }), []);
}));

test("list ranks ID matches before metadata matches and caps diagnostics independently of limits", () => fixture(async (_, store, personas) => {
  await writeFile(join(personas, "aaa.json"), json("aaa", "private", "Worker metadata match"));
  await writeFile(join(personas, "worker-z.json"), json("worker-z"));
  await writeFile(join(personas, "worker.json"), json("worker"));
  for (let i = 0; i < 101; i++) await writeFile(join(personas, `bad-${i}.json`), '{"private field":"secret"}');
  assert.deepEqual((await store.list({ query: "worker", limit: 2 })).map(item => item.id), ["worker", "worker-z"]);
  assert.equal(store.diagnostics.length, 100);
  assert.ok(store.diagnostics.every(item => item.message === 'Unexpected persona field: "private field".'));
  assert.ok(store.diagnostics.every(item => !item.message.includes("secret")));
}));

test("put and rm repair dual-format conflicts independently of the read validator", () => fixture(async (_, store, personas) => {
  const md = join(personas, "repair.md");
  const js = join(personas, "repair.json");
  await writeFile(md, markdown("before"));
  assert.equal((await store.get("repair")).prompt, "before");
  await writeFile(js, "malformed");
  await assert.rejects(store.get("repair"), { code: "LARVA_PERSONA_CONFLICT" });

  const text = json("repair", "after");
  assert.deepEqual(await store.put("-", { stdinText: text }), { committed_ids: ["repair"], pruned_ids: [] });
  assert.deepEqual(await readdir(personas), ["repair.json"]);
  assert.equal(await readFile(js, "utf8"), text);
  assert.equal((await store.get("repair")).prompt, "after");

  await writeFile(md, "malformed");
  await assert.rejects(store.rm(["repair", "missing"]), { code: "LARVA_PERSONA_NOT_FOUND" });
  await assert.rejects(store.get("repair"), { code: "LARVA_PERSONA_CONFLICT" });
  await store.rm(["repair", "repair"]);
  assert.deepEqual(await readdir(personas), []);
  await assert.rejects(store.get("repair"), { code: "LARVA_PERSONA_NOT_FOUND" });
}));

test("validate and put admit the whole batch before writing anything", () => fixture(async (_, store, personas, sources) => {
  const existing = join(personas, "alpha.md");
  await writeFile(existing, markdown("existing"));
  await writeFile(join(personas, "unlisted.json"), json("unlisted"));
  await writeFile(join(sources, "alpha.md"), markdown("replacement"));
  await writeFile(join(sources, "zulu.json"), json("mismatched-id"));
  await writeFile(join(sources, ".hidden.json"), "malformed");
  await assert.rejects(store.validate(sources), { code: "LARVA_PERSONA_INVALID" });
  await assert.rejects(store.put(sources, { prune: true }), { code: "LARVA_PERSONA_INVALID" });
  assert.equal(await readFile(existing, "utf8"), markdown("existing"));
  assert.deepEqual((await readdir(personas)).sort(), ["alpha.md", "unlisted.json"]);

  await writeFile(join(sources, "zulu.json"), json("zulu"));
  assert.deepEqual((await store.validate(sources)).map(item => item.id), ["alpha", "zulu"]);
  await writeFile(join(sources, "alpha.json"), json("alpha"));
  await assert.rejects(store.validate(sources), { code: "LARVA_PERSONA_CONFLICT" });
  await assert.rejects(store.put(sources), { code: "LARVA_PERSONA_CONFLICT" });
  assert.equal(await readFile(existing, "utf8"), markdown("existing"));
  assert.deepEqual((await readdir(personas)).sort(), ["alpha.md", "unlisted.json"]);

  const md = markdown("from stdin", "stdin");
  assert.equal((await store.validate("-", md))[0].id, "stdin");
  await assert.rejects(store.validate("-", markdown()), { code: "LARVA_PERSONA_INVALID" });
  await store.put("-", { stdinText: md });
  assert.equal(await readFile(join(personas, "stdin.md"), "utf8"), md);
}));

test("prune requires a directory and removes unlisted definitions after upserts", () => fixture(async (_, store, personas, sources) => {
  const source = join(sources, "keep.md");
  await writeFile(source, markdown("replacement"));
  await writeFile(join(personas, "keep.json"), json("keep"));
  await writeFile(join(personas, "old.json"), "malformed");
  await writeFile(join(personas, "old.md"), "malformed");
  await writeFile(join(personas, "Bad_Name.json"), "malformed");
  await writeFile(join(personas, ".scratch.md"), "keep");
  await writeFile(join(personas, "notes.txt"), "keep");
  await assert.rejects(store.put(source, { prune: true }), { code: "LARVA_BAD_INPUT" });
  await assert.rejects(store.put("-", { prune: true, stdinText: json("x") }), { code: "LARVA_BAD_INPUT" });
  assert.equal((await store.get("keep")).prompt, "Private instructions");
  assert.deepEqual(await store.put(sources, { prune: true }), { committed_ids: ["keep"], pruned_ids: ["Bad_Name", "old"] });
  assert.deepEqual((await readdir(personas)).sort(), [".scratch.md", "keep.md", "notes.txt"]);
  assert.equal((await store.get("keep")).prompt, "replacement");
}));

test("partial put reports the rename commit boundary and does not begin prune on failure", () => fixture(async (_, store, personas, sources) => {
  await writeFile(join(sources, "alpha.md"), markdown());
  await writeFile(join(sources, "zulu.json"), json("zulu"));
  await writeFile(join(personas, "old.json"), json("old"));
  await mkdir(join(personas, "zulu.json"));
  await assert.rejects(store.put(sources, { prune: true }), assertPartial(["alpha"], [], "zulu"));
  assert.deepEqual((await readdir(personas)).sort(), ["alpha.md", "old.json", "zulu.json"]);
  assert.equal((await store.get("alpha")).id, "alpha");

  await rm(join(personas, "zulu.json"), { recursive: true });
  await mkdir(join(personas, "zulu.md"));
  await assert.rejects(store.put(sources, { prune: true }), assertPartial(["alpha", "zulu"], [], "zulu"));
  assert.equal(await readFile(join(personas, "zulu.json"), "utf8"), json("zulu"));
  await assert.rejects(store.get("zulu"), { code: "LARVA_PERSONA_CONFLICT" });
  assert.equal((await store.get("old")).id, "old");
}));

test("partial prune identifies completed writes, unlinks and the failing entry", () => fixture(async (_, store, personas, sources) => {
  await writeFile(join(sources, "keep.md"), markdown());
  await writeFile(join(personas, "old.json"), json("old"));
  await mkdir(join(personas, "problem.json"));
  await writeFile(join(personas, "zulu.json"), json("zulu"));
  await assert.rejects(store.put(sources, { prune: true }), assertPartial(["keep"], ["old"], "problem"));
  await assert.rejects(store.get("old"), { code: "LARVA_PERSONA_NOT_FOUND" });
  assert.equal((await store.get("zulu")).id, "zulu");
  assert.equal((await store.get("keep")).id, "keep");
}));

test("cached parses observe ctime changes, inode replacement and format changes", () => fixture(async (_, store, personas) => {
  const path = join(personas, "cache.json");
  const timestamp = 1_700_000_000;
  await writeFile(path, json("cache", "red"));
  await utimes(path, timestamp, timestamp);
  const before = await stat(path, { bigint: true });
  const first = await store.get("cache");
  first.tools.allow.push("wrong");
  assert.deepEqual((await store.get("cache")).tools.allow, []);

  await writeFile(path, json("cache", "tan"));
  await utimes(path, timestamp, timestamp);
  const edited = await stat(path, { bigint: true });
  assert.deepEqual([edited.ino, edited.size, edited.mtimeNs], [before.ino, before.size, before.mtimeNs]);
  assert.equal((await store.get("cache")).prompt, "tan");

  const replacement = join(personas, ".replacement");
  await writeFile(replacement, json("cache", "sky"));
  await utimes(replacement, timestamp, timestamp);
  await rename(replacement, path);
  assert.notEqual((await stat(path, { bigint: true })).ino, before.ino);
  assert.equal((await store.get("cache")).prompt, "sky");

  await writeFile(join(personas, "cache.md"), markdown("markdown"));
  await assert.rejects(store.get("cache"), { code: "LARVA_PERSONA_CONFLICT" });
  await unlink(path);
  assert.equal((await store.get("cache")).prompt, "markdown");
  await unlink(join(personas, "cache.md"));
  await assert.rejects(store.get("cache"), { code: "LARVA_PERSONA_NOT_FOUND" });
}));

test("output threshold counts Unicode code points and artifacts have private mode and exact UTF-8 bytes", () => fixture(async (home) => {
  const { artifacts } = getLarvaHomePaths(home);
  const inline = "😀é".repeat(18_000);
  assert.deepEqual(await writeOutputSnapshot(home, inline), { output_state: "inline", result_text: inline });
  await assert.rejects(stat(artifacts), { code: "ENOENT" });

  await mkdir(artifacts, { recursive: true });
  await chmod(artifacts, 0o755);
  const full = `${inline}\nlast line\n`;
  const output = await writeOutputSnapshot(home, full);
  assert.equal(output.output_state, "artifactized");
  assert.equal(output.result_preview, "😀é".repeat(1_000));
  assert.equal(output.result_text, undefined);
  const ref = output.full_output_artifact;
  assert.ok(ref);
  assert.equal(dirname(ref.path), await realpath(artifacts));
  assert.match(ref.path, /\.txt$/);
  assert.deepEqual(await readFile(ref.path), Buffer.from(full));
  assert.deepEqual(ref, {
    path: ref.path, bytes: Buffer.byteLength(full), sha256: createHash("sha256").update(full).digest("hex"), lines: 2,
  });
  assert.equal((await stat(artifacts)).mode & 0o777, 0o700);
  assert.equal((await stat(ref.path)).mode & 0o777, 0o600);
  assert.equal((await readdir(artifacts)).length, 1);

  assert.equal((await writeOutputSnapshot(home, `${inline}😀`)).output_state, "artifactized");
}));

test("artifact and inline pages count code points across UTF-8 read boundaries", () => fixture(async (home) => {
  const full = `\ufeff${"a".repeat(16_379)}😀é\n${"b".repeat(20_000)}\nend`;
  const output = await writeOutputSnapshot(home, full);
  const ref = output.full_output_artifact;
  assert.ok(ref);
  const { path } = ref;
  const query = { offset: 16_379, length: 4 };
  const expected = { state: "ok", text: "a😀é\n", offset: 16_379, length: 4, continuation_offset: 16_383 };
  assert.deepEqual(readRunTextSlice(full, query), expected);
  assert.deepEqual(await readArtifactSlice(home, path, query), expected);
  assert.deepEqual(await readArtifactSlice(home, path, query, ref), expected);
  assert.deepEqual(await readArtifactSlice(home, path, { length: 1 }, { ...ref, bytes: ref.bytes + 1 }), { state: "unavailable" });
  assert.deepEqual(await readArtifactSlice(home, path, { length: 1 }, { bytes: ref.bytes }), readRunTextSlice(full, { length: 1 }));
  assert.deepEqual(await readArtifactSlice(home, path, query, { bytes: Number.MAX_SAFE_INTEGER + 1 }), { state: "unavailable" });
  const tail = { offset: 36_384, length: 3 };
  assert.deepEqual(await readArtifactSlice(home, path, tail, ref), { state: "ok", text: "end", offset: 36_384, length: 3 });
  assert.deepEqual(await readArtifactSlice(home, path, { length: 4_001 }), { state: "unavailable" });
  // Mutate a byte beyond the first page's read buffer without changing the file size.
  await writeFile(path, `${full.slice(0, -1)}x`);
  assert.equal((await stat(path)).size, ref.bytes);
  assert.deepEqual(await readArtifactSlice(home, path, query, ref), expected);
  assert.deepEqual(await readArtifactSlice(home, path, tail, ref), { state: "ok", text: "enx", offset: 36_384, length: 3 });
  // A malformed final byte fails a tail read, but is beyond the early page's lookahead.
  const invalidTail = Buffer.from(full);
  invalidTail[invalidTail.length - 1] = 0xff;
  await writeFile(path, invalidTail);
  assert.deepEqual(await readArtifactSlice(home, path, query, ref), expected);
  assert.deepEqual(await readArtifactSlice(home, path, tail, ref), { state: "unavailable" });
  const alias = join(dirname(path), "alias.txt");
  await symlink(path, alias);
  assert.deepEqual(await readArtifactSlice(home, alias, query), { state: "unavailable" });
  await unlink(path);
  assert.deepEqual(await readArtifactSlice(home, path, query), { state: "unavailable" });
}));

test("managed directories do not redirect persona mutations or artifact I/O through symlinks", () => fixture(async (home, store, personas, sources) => {
  const outside = join(sources, "outside");
  await mkdir(outside);
  await mkdir(join(outside, "artifacts"));
  await writeFile(join(outside, "artifacts", "secret.txt"), "outside");
  await writeFile(join(outside, "alpha.json"), json("alpha"));
  const { state, artifacts } = getLarvaHomePaths(home);
  await symlink(outside, state);
  await rm(personas, { recursive: true });
  await symlink(outside, personas);
  assert.equal((await writeOutputSnapshot(home, "z".repeat(36_001))).output_state, "delivery_failed");
  assert.deepEqual(await readArtifactSlice(home, join(artifacts, "secret.txt"), {}), { state: "unavailable" });
  await assert.rejects(store.get("alpha"), { code: "LARVA_PERSONA_INVALID" });
  await assert.rejects(store.put("-", { stdinText: json("alpha", "replacement") }), assertPartial([], [], "alpha"));
  await assert.rejects(store.rm(["alpha"]), { code: "LARVA_STORE_WRITE_FAILED" });
  assert.deepEqual(await readdir(join(outside, "artifacts")), ["secret.txt"]);
  assert.equal(await readFile(join(outside, "alpha.json"), "utf8"), json("alpha"));
}));

test("independent writers reclaim a recycled-PID lock, sweep orphan stages, and preserve live stages", () => fixture(async (home, store, personas) => {
  const id = "a".repeat(128);
  const lock = join(personas, ".write.lock");
  const exec = promisify(execFile);
  const node = (script: string, args: string[]) => exec(process.execPath, ["--input-type=module", "--eval", script, ...args], { timeout: 10_000 });
  // A current numeric PID carrying a departed process's start token is not a live owner.
  const identity = await captureProcessIdentity();
  assert.ok(identity);
  const recycled = { ...identity, id: randomUUID(), start_token: `${identity.start_token}-departed` };
  await mkdir(lock);
  await writeFile(join(lock, "owner.json"), JSON.stringify(recycled));

  const stage = `.write.${identity.pid}.${recycled.id}.tmp`;
  const liveStage = `.write.${identity.pid}.${randomUUID()}.tmp`;
  const retired = `.write.${identity.pid}.${randomUUID()}.retired`;
  for (const name of [stage, liveStage, retired]) await mkdir(join(personas, name));
  await writeFile(join(personas, stage, "owner.json"), JSON.stringify(recycled));
  await writeFile(join(personas, liveStage, "owner.json"), JSON.stringify({ ...identity, id: randomUUID() }));
  await writeFile(join(personas, `.${randomUUID()}.tmp`), "unpublished persona");
  await node(`
    import { writeFile } from "node:fs/promises";
    const directory = process.argv[1];
    const filename = ".guard.tmp." + process.pid + "." + "0".repeat(32);
    await writeFile(directory + "/" + filename, JSON.stringify({ pid: process.pid }));
    await writeFile(directory + "/" + filename + ".tmp." + process.pid + "." + "1".repeat(32), "unfinished guard");
  `, [personas]);
  await writeFile(join(personas, `${id}.md`), markdown());
  await writeFile(join(personas, `${id}.json`), json(id));
  const script = `
    import { PersonaStore } from ${JSON.stringify(import.meta.resolve("../../src/store/persona-store.ts"))};
    const [home, stdinText] = process.argv.slice(1);
    await new PersonaStore(home).put("-", { stdinText });
  `;
  const runs = await Promise.allSettled([node(script, [home, json(id, "json replacement")]), node(script, [home, markdown("md replacement", id)])]);
  for (const run of runs) if (run.status === "rejected") throw run.reason;
  const names = (await readdir(personas)).sort();
  assert.equal(names.length, 2);
  assert.equal(names[0], liveStage);
  const name = names[1];
  assert.ok(name === `${id}.md` || name === `${id}.json`);
  assert.equal((await store.get(id)).prompt, name.endsWith(".md") ? "md replacement" : "json replacement");
}));

test("concurrent reads survive atomic put migration in both directions", () => fixture(async (home, store) => {
  await store.put("-", { stdinText: json("alpha", "json version") });
  const reader = new PersonaStore(home);
  for (let i = 0; i < 32; i++) {
    const text = i % 2 === 0 ? markdown("md version", "alpha") : json("alpha", "json version");
    let settled = false;
    const write = store.put("-", { stdinText: text }).finally(() => { settled = true; });
    const read = (async () => {
      do {
        try {
          assert.match((await reader.get("alpha")).prompt, /^(json|md) version$/);
        } catch (error) {
          // Rename-before-unlink intentionally exposes a brief dual-format conflict.
          if (!(error instanceof LarvaError && error.code === "LARVA_PERSONA_CONFLICT")) throw error;
        }
      } while (!settled);
    })();
    for (const run of await Promise.allSettled([write, read])) if (run.status === "rejected") throw run.reason;
    assert.equal((await reader.get("alpha")).prompt, i % 2 === 0 ? "md version" : "json version");
  }
}));

test("case aliases cannot be read, overwritten, or unlinked as canonical persona filenames", () => fixture(async (_, store, personas) => {
  await writeFile(join(personas, "ALPHA.json"), json("alpha"));
  const alias = join(personas, "alpha.json");
  const foldsCase = await stat(alias).then(() => true, () => false);
  await assert.rejects(store.get("alpha"), foldsCase
    ? { code: "LARVA_PERSONA_INVALID", message: /match alpha\.json exactly/ }
    : { code: "LARVA_PERSONA_NOT_FOUND" });
  // A directly supplied input follows the filesystem lookup; installed names are exact.
  if (foldsCase) assert.equal((await store.validate(alias))[0].id, "alpha");
  else await assert.rejects(store.validate(alias), { code: "LARVA_PERSONA_INVALID", message: /Cannot read persona input/ });
  assert.deepEqual(await store.list(), []);
  assert.equal(store.diagnostics[0]?.message, "Invalid persona filename stem.");
  await assert.rejects(store.rm(["alpha"]), { code: "LARVA_PERSONA_NOT_FOUND" });
  if (foldsCase) {
    await assert.rejects(store.put("-", { stdinText: json("alpha", "replacement") }), assertPartial([], [], "alpha"));
  } else {
    await store.put("-", { stdinText: json("alpha", "replacement") });
    assert.equal((await store.get("alpha")).prompt, "replacement");
    await store.rm(["alpha"]);
  }
  await store.put("-", { stdinText: markdown("md version", "alpha") });
  assert.equal((await store.get("alpha")).prompt, "md version");
  assert.deepEqual((await store.list()).map(item => item.id), ["alpha"]);
  await store.rm(["alpha"]);
  assert.deepEqual(await readdir(personas), ["ALPHA.json"]);
  assert.equal(await readFile(join(personas, "ALPHA.json"), "utf8"), json("alpha"));
}));

test("disk model maps require the exact selected directory entry", () => fixture(async (home) => {
  const selected = modelMapProfilePath(home, "team");
  const alias = join(home, "model-map.TEAM.json");
  await writeFile(alias, "{}");
  await assert.rejects(loadDiskModelMap(home, selected), { code: "LARVA_MODEL_MAP_INVALID" });
  await unlink(alias);
  await writeFile(selected, "{}");
  assert.deepEqual(await loadDiskModelMap(home, selected), {});
}));

for (const [profile, filename] of [["default", "MODEL-MAP.JSON"], ["dev", "MODEL-MAP.Dev.JSON"]]) {
  test(`disk model map symlinks require exact entry case for the ${profile} profile`, () => fixture(async (home) => {
    const target = join(home, "target.json");
    const map = { models: { "provider/model": { provider: "example", model_id: "mapped" } } };
    await writeFile(target, JSON.stringify(map));
    const selected = modelMapProfilePath(home, profile);
    const alias = join(home, filename);
    await symlink(target, alias);
    const lookup = await lstat(selected).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!lookup && profile === "default") {
      assert.equal(await loadDiskModelMap(home, selected), undefined);
    } else {
      if (lookup) assert.ok(lookup.isSymbolicLink());
      await assert.rejects(loadDiskModelMap(home, selected), { code: "LARVA_MODEL_MAP_INVALID" });
    }
    await unlink(alias);
    await symlink(target, selected);
    assert.deepEqual(await loadDiskModelMap(home, selected), map);
  }));
}

test("session index pages newest first and stops after enough valid transcripts", () => fixture(async (home) => {
  const { sessions } = getLarvaHomePaths(await realpath(home));
  await mkdir(sessions, { recursive: true });
  const newest = join(sessions, "z-newest.jsonl"), next = join(sessions, "a-next.jsonl");
  const tied = join(sessions, "b-tied.jsonl"), old = join(sessions, "m-old.jsonl");
  const invalid = join(sessions, "invalid.jsonl");
  const header = JSON.stringify({ type: "session", version: 3, cwd: home });
  for (const [path, time] of [[old, 100], [tied, 200], [next, 200], [newest, 300], [invalid, 400]] as const) {
    await writeFile(path, path === invalid ? "malformed" : header);
    await utimes(path, time, time);
  }
  await assert.rejects(resolveCanonicalSessionPath(home, join(sessions, "bad\uD800.jsonl")), { code: "LARVA_SESSION_INVALID" });
  const observed: string[] = [];
  const leases = { async diskLockState(path: string) { observed.push(path); return "unlocked" as const; } };
  assert.deepEqual((await scanDiskSessions(home, leases, { limit: 1 })).map(row => row.task_id), [newest]);
  assert.deepEqual(observed.splice(0), [newest]);
  assert.deepEqual((await scanDiskSessions(home, leases, { limit: 2, cursor: newest })).map(row => row.task_id), [next, tied]);
  assert.deepEqual(observed.splice(0), [next, tied]);
  assert.deepEqual((await scanDiskSessions(home, leases, { cursor: tied })).map(row => row.task_id), [old]);
  assert.deepEqual(observed.splice(0), [old]);
  assert.deepEqual(await scanDiskSessions(home, leases, { cursor: old }), []);
  assert.deepEqual(await scanDiskSessions(home, leases, { cursor: join(sessions, "missing.jsonl") }), []);
  assert.deepEqual(await scanDiskSessions(home, leases, { limit: 0 }), []);
  assert.deepEqual(observed, []);
}));

test("output delivery rejects lone surrogates without publishing replay data", () => fixture(async (home) => {
  for (const text of ["\uD800", `${"a".repeat(36_001)}\uDC00`]) {
    assert.deepEqual(await writeOutputSnapshot(home, text), {
      output_state: "delivery_failed",
      output_diagnostic: { code: "LARVA_STORE_WRITE_FAILED", message: "Output is not well-formed UTF-16." },
    });
  }
  await assert.rejects(stat(getLarvaHomePaths(home).artifacts), { code: "ENOENT" });
}));

test("failed output delivery contains no replay and does not mask run success", () => fixture(async (home) => {
  const { state, artifacts } = getLarvaHomePaths(home);
  await mkdir(state);
  await writeFile(artifacts, "blocked");
  const run = { status: "success", ...await writeOutputSnapshot(home, "private 😀".repeat(5_000)) };
  assert.deepEqual(run, {
    status: "success", output_state: "delivery_failed",
    output_diagnostic: { code: "LARVA_STORE_WRITE_FAILED", message: "Could not persist full output artifact." },
  });
  assert.equal(await readFile(artifacts, "utf8"), "blocked");
}));

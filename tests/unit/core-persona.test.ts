import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { LarvaError, toErrorEnvelope } from "../../src/core/errors.ts";
import { parsePersonaFile, parsePersonaInput, toPersonaSummary } from "../../src/core/persona.ts";
import { isValidPersonaId } from "../../src/core/predicates.ts";
import { parseYamlFrontmatter } from "../../src/core/yaml-frontmatter.ts";

const schema: object = JSON.parse(readFileSync(new URL("../../contracts/persona_spec.schema.json", import.meta.url), "utf8"));
const validate = new Ajv2020({ strict: true }).compile(schema);

const minimal = { id: "review-2", description: "Inspect entries.", model: "provider/model", prompt: "Check the rubric." };
const json = (fields: Record<string, unknown> = {}) => JSON.stringify({ ...minimal, ...fields });
const md = (header: string, prompt = minimal.prompt) => `---\n${header}\n---\n${prompt}\n`;
const basicHeader = `description: ${minimal.description}\nmodel: ${minimal.model}`;
const invalid = (action: () => unknown, context?: string) => assert.throws(action,
  error => error instanceof LarvaError && error.code === "LARVA_PERSONA_INVALID", context);

test("canonical Markdown and JSON round-trip through the same normalized spec and digest", () => {
  const markdown = md([
    'description: "  Inspect café\\r\\nReview entries.  "',
    "model: provider/group/model",
    "can_spawn:",
    "  - zebra # ignored",
    "  - alpha",
    "tools:",
    "  allow: ['search*', read]",
    "  deny:",
    "  - write*",
    "  - delete",
  ].join("\n"), "  # Instructions\nUse the rubric.  ");
  const input = {
    ...minimal, model: "provider/group/model", description: "  Inspect café\rReview entries. \t",
    prompt: "\n # Instructions\r\nUse the rubric.\r ", can_spawn: ["zebra", "alpha"],
    tools: { deny: ["write*", "delete"], allow: ["search*", "read"] },
  };
  const spec = parsePersonaFile(markdown.replaceAll("\n", "\r\n"), "/tmp/review-2.md");
  assert.deepEqual(spec, parsePersonaFile(JSON.stringify(input), "/tmp/review-2.json"));
  assert.deepEqual(spec, {
    id: "review-2", description: "Inspect café\nReview entries.", model: "provider/group/model",
    prompt: "# Instructions\nUse the rubric.", thinking: "medium", can_spawn: ["alpha", "zebra"],
    tools: { allow: ["read", "search*"], deny: ["delete", "write*"] },
    spec_digest: "sha256:47c5c54e700f9ac38e8c6e15505671528037d996b8cfe5c8da2fd02886a2435f",
  });
  assert.equal(validate(spec), true, JSON.stringify(validate.errors));
  assert.deepEqual(parsePersonaInput(JSON.stringify(spec)), spec);
  assert.deepEqual(toPersonaSummary(spec), {
    id: spec.id, description: spec.description, model: spec.model, thinking: "medium",
    can_spawn: ["alpha", "zebra"], spec_digest: spec.spec_digest,
  });
  assert.deepEqual(input.can_spawn, ["zebra", "alpha"]);
  assert.deepEqual(input.tools, { deny: ["write*", "delete"], allow: ["search*", "read"] });
});

test("exposure round-trips with lexical tool keys and UTF-16 pattern ordering", () => {
  const tools = { expose: ["\uE000", "🔎*", "read*", "read"], deny: ["read"], allow: ["read*"] };
  const spec = parsePersonaInput(json({ tools }));
  const markdown = md([`id: ${minimal.id}`, basicHeader, `tools: ${JSON.stringify(tools)}`].join("\n"));
  assert.deepEqual(parsePersonaInput(markdown), spec);
  assert.deepEqual(parsePersonaInput(JSON.stringify(spec)), spec);
  assert.equal(validate(spec), true, JSON.stringify(validate.errors));
  assert.deepEqual(Object.keys(spec.tools), ["allow", "deny", "expose"]);
  assert.deepEqual(spec.tools.expose, ["read", "read*", "🔎*", "\uE000"]);
  const { spec_digest, ...canonical } = spec;
  assert.equal(spec_digest, `sha256:${createHash("sha256").update(JSON.stringify(canonical)).digest("hex")}`);
  assert.notEqual(spec_digest, parsePersonaInput(json({ tools: { allow: tools.allow, deny: tools.deny } })).spec_digest);
});

test("digest defaults match their explicit forms and supplied digests are verified", () => {
  const defaults = parsePersonaInput(json());
  assert.equal(defaults.thinking, "medium");
  assert.equal(defaults.can_spawn, false);
  assert.deepEqual(defaults.tools, { allow: [], deny: [] });
  assert.equal(defaults.spec_digest, "sha256:7bcb3d4cbe26f48664df32090d9a54fd3021d3cc8e11dc1652df12ef2c145501");
  const { spec_digest } = defaults;
  assert.equal(JSON.stringify(parsePersonaInput(json({ tools: { expose: [] }, spec_digest }))), JSON.stringify(defaults));
  assert.equal(JSON.stringify(parsePersonaInput(md(`id: ${minimal.id}\n${basicHeader}\ntools: { expose: [] }`))),
    JSON.stringify(defaults));
  assert.equal(validate(defaults), true, JSON.stringify(validate.errors));
  assert.deepEqual(parsePersonaInput(json({ thinking: "medium", can_spawn: false, tools: {} })), defaults);
  assert.deepEqual(parsePersonaInput(json({ spec_digest: defaults.spec_digest })), defaults);
  invalid(() => parsePersonaInput(json({ spec_digest: `sha256:${"0".repeat(64)}` })));
  invalid(() => parsePersonaInput(json({ spec_digest: null })));
  assert.notEqual(parsePersonaInput(json({ thinking: "max" })).spec_digest, defaults.spec_digest);
});

test("file stems bind explicit ids and only named Markdown can infer an omitted id", () => {
  assert.equal(parsePersonaInput(md(basicHeader), "/outside/review-2.md").id, "review-2");
  assert.equal(parsePersonaFile(md(`id: review-2\n${basicHeader}`), "/outside/review-2.md").id, "review-2");
  for (const path of ["/outside/Review.md", "/outside/review--2.md", "/outside/review-2.yaml", "/outside/.md"]) {
    invalid(() => parsePersonaFile(md(basicHeader), path), path);
  }
  invalid(() => parsePersonaFile(md(`id: another\n${basicHeader}`), "/outside/review-2.md"));
  invalid(() => parsePersonaFile(md(`id: null\n${basicHeader}`), "/outside/review-2.md"));
  invalid(() => parsePersonaFile(json(), "/outside/another.json"));
  invalid(() => parsePersonaFile(json(), "/outside/Review-2.json"));
  invalid(() => parsePersonaFile(json({ id: undefined }), "/outside/review-2.json"));
  invalid(() => parsePersonaFile(json(), "/outside/review-2.md"));
  invalid(() => parsePersonaFile(md(basicHeader), "/outside/review-2.json"));
  for (const id of ["a", "review-2", "123", "a-0-z"]) assert.equal(isValidPersonaId(id), true);
  for (const id of ["", "-a", "a-", "a--b", "A", "a_b", "café", "a\n", null]) assert.equal(isValidPersonaId(id), false);
});

test("stdin auto-detects either format and requires an explicit id", () => {
  const expected = parsePersonaInput(json());
  assert.deepEqual(parsePersonaInput(` \r\n\t${json()}`, "-"), expected);
  assert.deepEqual(parsePersonaInput(md(`id: review-2\n${basicHeader}`).replaceAll("\n", "\r"), "-"), expected);
  invalid(() => parsePersonaInput(md(basicHeader), "-"));
  invalid(() => parsePersonaInput(json({ id: undefined }), "-"));
  invalid(() => parsePersonaInput("{ broken", "-"));
});

test("YAML subset reads block and flow collections, JSON/Core scalars, and quoted or folded strings", () => {
  const header = [
    "block:",
    "- - nested",
    "  - 0x10",
    "- {octal: 0o17, real: -2.5e2, bool: TRUE, none: ~}",
    "- key: 'don''t'",
    '  text: "a\\u0020b\\nline"',
    "flow: [",
    "  [false, null, 1, 'true'], # comment",
    "  {keep: value#fragment},",
    "  two",
    "    words,",
    "]",
    "literal: |-",
    "  first",
    "  second",
    "folded: >-",
    "  first",
    "  second",
    "",
    "  paragraph",
    "plain: two",
    "  words",
    "empty: |+",
    "",
    "continued: {key",
    "  : value}",
  ].join("\n");
  const { fields, body } = parseYamlFrontmatter(md(header, "# Body\n---\nBody's own marker"));
  assert.deepEqual(fields, {
    block: [["nested", 16], { octal: 15, real: -250, bool: true, none: null }, { key: "don't", text: "a b\nline" }],
    flow: [[false, null, 1, "true"], { keep: "value#fragment" }, "two words"],
    literal: "first\nsecond", folded: "first second\nparagraph", plain: "two words",
    empty: "\n", continued: { key: "value" },
  });
  assert.equal(body, "# Body\n---\nBody's own marker\n");
});

test("YAML explicit block and flow keys produce the same canonical PersonaSpec as JSON", () => {
  const header = [
    "? description",
    `: ${minimal.description}`,
    '? "model"',
    `: ${minimal.model}`,
    "? >-",
    "  can_spawn",
    ":",
    "- zebra",
    "- alpha",
    "?",
    "  tools",
    ":",
    "  { ? allow: [read],",
    "    ? 'deny'",
    "    : [write*] }",
  ].join("\n");
  const spec = parsePersonaFile(md(header), "/tmp/review-2.md");
  assert.deepEqual(spec, parsePersonaFile(json({
    can_spawn: ["zebra", "alpha"], tools: { allow: ["read"], deny: ["write*"] },
  }), "/tmp/review-2.json"));
  assert.deepEqual(parseYamlFrontmatter(md([
    "? sequences",
    ": - ? key",
    "    : value",
    "  - [? folded",
    "       key: value, ? optional]",
    "? compact",
    ": nested: yes",
    "? optional",
  ].join("\n"))).fields, {
    sequences: [{ key: "value" }, [{ "folded key": "value" }, { optional: null }]],
    compact: { nested: "yes" }, optional: null,
  });
});

test("explicit YAML Core tags preserve canonical PersonaSpec and digest parity", () => {
  const expected = parsePersonaInput(json({ description: "123", can_spawn: true, tools: { allow: ["read"] } }));
  assert.deepEqual(parsePersonaFile(md([
    'description: "123"', "model: provider/model", "can_spawn: true", "tools: { allow: [read] }",
  ].join("\n")), "/tmp/review-2.md"), expected);
  assert.deepEqual(parsePersonaFile(md([
    "!!map", "!!str description: !!str 123", "model: provider/model",
    "can_spawn: !!bool TRUE", "tools: !!map { allow: !!seq [read] }",
  ].join("\n")), "/tmp/review-2.md"), expected);
  assert.deepEqual(parseYamlFrontmatter(md("values: [!!int 0x10, !!float -2.5e2, !!null null]")).fields,
    { values: [16, -250, null] });
  for (const description of ["123", "!!int 123", "!!float 123.0", "!!null null"]) {
    invalid(() => parsePersonaFile(md(`model: provider/model\ndescription: ${description}`), "/tmp/review-2.md"), description);
  }
});

test("YAML rejects forbidden constructs and malformed document boundaries", () => {
  for (const header of [
    "description: &anchor hi", "description: &anchor !!str hi", "description: *alias",
    "description: !custom hi", "description: !!binary aGk=", "description: ! 123",
    "description: !!set {hi: null}", "description: !!str [hi]", "description: !!float .inf", "!!str <<: hi",
    "%YAML 1.2\n--- # extra document boundary\ndescription: hi",
    "%TAG !! tag:yaml.org,2002:\n--- # explicit default tag handle\ndescription: hi",
    "%UNKNOWN warning\n--- # extra document boundary\ndescription: hi", "description: hi\n...",
    "description: [&anchor hi]", "description: [{key: *alias}]", "description: {key: !tag hi}",
    "description: {<<: x}", "description:\n  '<<': x", "description: one\ndescription: two",
    'description: one\n"descrip\\u0074ion": two', "tools: {allow: [], 'allow': []}",
    "tools:\n\tallow: []", "tools: {allow: [read}", "tools: [read,,write]", "tools: [\nread\n]",
    'description: "one\ntwo"', "description: |oops\n  text", "description: .inf", "description: 1e500",
    "can_spawn: - worker", "description: >\n    \n  text", "tools: [foo\n  : bar]",
    "? true\n: value", "? [key]\n: value", "? key : value", "?\n: value",
    "? &name key\n: value", "? key\n: *alias", "{? !tag key: value}", "[? 42: value]",
    "? '<<'\n: value", "? key\n: one\nkey: two", "{key: one, ? 'key': two}",
    `? key\n: ${"[".repeat(65)}null${"]".repeat(65)}`,
  ]) invalid(() => parseYamlFrontmatter(md(header)), header);
  for (const bad of [" ---\n", "--- \n", "\n---\n", "----\n", "---\nno closing\n", "---\nkey: val\n--- # not a delimiter\nBody", "---\nkey: val\u2028---\nBody"]) {
    invalid(() => parseYamlFrontmatter(bad), JSON.stringify(bad));
  }
  assert.deepEqual(parseYamlFrontmatter(md("value: '&a *x !tag <<' # &comment")).fields, { value: "&a *x !tag <<" });
});

test("both representations normalize only description and prompt and preserve special strings", () => {
  for (const field of ["description", "prompt"]) {
    invalid(() => parsePersonaInput(json({ [field]: " \t\r\n\r " })));
    invalid(() => parsePersonaInput(json({ [field]: false })));
  }
  invalid(() => parsePersonaInput(md(`id: review-2\nmodel: provider/model\ndescription: '   '`)));
  invalid(() => parsePersonaInput(md(`id: review-2\n${basicHeader}`, " \t\n\n")));
  const spec = parsePersonaInput(json({ description: "true\u2028---\n!tag *alias\u0001\u007f\u0084\uffff", prompt: "---\ntext" }));
  assert.deepEqual(parsePersonaInput(md([
    "id: review-2", "model: provider/model", 'description: "true\\u2028---\\n!tag *alias\\u0001\\u007f\\u0084\\uffff"',
  ].join("\n"), "---\ntext")), spec);
  for (const value of [" provider/model", "provider/model ", "provider/mod el", "provider/", "/model", "provider", 1]) {
    invalid(() => parsePersonaInput(json({ model: value })), String(value));
  }
});

test("persona admission reserves Larva comment markers in both text fields and formats", () => {
  for (const marker of ["<!--larva:", "<!--\t \r\nlarva:"]) {
    const text = `Before ${marker}example --> after`;
    for (const field of ["description", "prompt"]) {
      const input = { ...minimal, [field]: text };
      assert.equal(validate(input), false, field);
      invalid(() => parsePersonaInput(JSON.stringify(input)), field);
    }
    invalid(() => parsePersonaFile(md(basicHeader, text), "/tmp/review-2.md"));
    const header = `description: ${JSON.stringify(text)}\nmodel: provider/model`;
    invalid(() => parsePersonaFile(md(header), "/tmp/review-2.md"));
  }
  const ordinary = "<!-- ordinary comment --> larva:";
  for (const field of ["description", "prompt"] as const) {
    const input = { ...minimal, [field]: ordinary };
    assert.equal(validate(input), true, JSON.stringify(validate.errors));
    assert.equal(parsePersonaInput(JSON.stringify(input))[field], ordinary);
  }
  assert.equal(parsePersonaFile(md(basicHeader, ordinary), "/tmp/review-2.md").prompt, ordinary);
});

test("Persona admission rejects lone UTF-16 surrogates without rejecting supplementary characters", () => {
  for (const surrogate of ["\uD800", "\uDFFF"]) {
    for (const fields of [
      { description: `inspect${surrogate}` }, { prompt: `check${surrogate}` }, { model: `provider/model${surrogate}` },
      { tools: { allow: [`read${surrogate}*`] } }, { tools: { deny: [`write${surrogate}`] } },
      { id: `review${surrogate}` }, { can_spawn: [`agent${surrogate}`] }, { thinking: `high${surrogate}` },
      { spec_digest: `sha256:${"a".repeat(63)}${surrogate}` },
    ]) invalid(() => parsePersonaInput(json(fields)), JSON.stringify(fields));
    invalid(() => parsePersonaFile(md(basicHeader, `body${surrogate}`), "/tmp/review-2.md"));
    const escaped = JSON.stringify(`inspect${surrogate}`);
    invalid(() => parsePersonaFile(md(`description: ${escaped}\nmodel: provider/model`), "/tmp/review-2.md"));
    invalid(() => parsePersonaFile(md(`${basicHeader}\ntools: { allow: [${escaped}] }`), "/tmp/review-2.md"));
  }
  const fields = { description: "Inspect 🔎", prompt: "Search 🔎", model: "provider/🔎", tools: { allow: ["🔎*"] } };
  const fromJson = parsePersonaInput(json(fields));
  const fromMarkdown = parsePersonaFile(md([
    "description: Inspect 🔎", "model: provider/🔎", 'tools: { allow: ["🔎*"] }',
  ].join("\n"), "Search 🔎"), "/tmp/review-2.md");
  assert.deepEqual(fromMarkdown, fromJson);
  assert.deepEqual(fromJson, {
    ...minimal, ...fields, tools: { allow: ["🔎*"], deny: [] }, thinking: "medium", can_spawn: false,
    spec_digest: fromJson.spec_digest,
  });
  for (const spec of [fromJson, fromMarkdown]) {
    assert.equal(validate(spec), true, JSON.stringify(validate.errors));
    assert.deepEqual(parsePersonaInput(JSON.stringify(spec)), spec);
  }
});

test("can_spawn, tool patterns, and thinking enforce strict domains and cardinality", () => {
  const spawnIds = Array.from({ length: 100 }, (_, i) => `worker-${i}`).reverse();
  for (const can_spawn of [true, false, ["worker"], spawnIds]) {
    assert.deepEqual(parsePersonaInput(json({ can_spawn })).can_spawn, Array.isArray(can_spawn) ? [...can_spawn].sort() : can_spawn);
  }
  for (const can_spawn of [[], [...spawnIds, "extra"], ["a", "a"], ["Uppercase"], [1], "true", null]) {
    invalid(() => parsePersonaInput(json({ can_spawn })), JSON.stringify(can_spawn));
  }
  assert.deepEqual(parsePersonaInput(json({ tools: { allow: ["read*", "read"], deny: ["read"] } })).tools,
    { allow: ["read", "read*"], deny: ["read"] });
  for (const key of ["allow", "deny", "expose"]) {
    for (const patterns of [["a", "a"], [""], ["*"], ["**"], ["a**"], ["a*b"], ["read\nx"], ["a "],
      ["a\uD800"], [1], "read", null]) {
      const tools = { [key]: patterns };
      const context = JSON.stringify(tools);
      invalid(() => parsePersonaInput(json({ tools })), context);
      invalid(() => parsePersonaInput(md(`id: ${minimal.id}\n${basicHeader}\ntools: ${context}`)), context);
    }
  }
  for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(parsePersonaInput(json({ thinking })).thinking, thinking);
  }
  for (const thinking of ["HIGH", "", "high ", "ultra", null, 1]) invalid(() => parsePersonaInput(json({ thinking })));
  for (const tools of [null, [], true, { extra: [] }]) invalid(() => parsePersonaInput(json({ tools })));
});

test("closed schemas reject retired, unknown, and representation-specific fields", () => {
  for (const key of ["capabilities", "model_params", "compaction_prompt", "spec_version", "unexpected", "__proto__"]) {
    invalid(() => parsePersonaInput(json({ [key]: false })), key);
    invalid(() => parsePersonaInput(md(`id: review-2\n${basicHeader}\n${key}: false`)), key);
  }
  invalid(() => parsePersonaInput(md(`id: review-2\n${basicHeader}\nprompt: hidden`)));
  const { spec_digest } = parsePersonaInput(json());
  invalid(() => parsePersonaInput(md(`id: review-2\n${basicHeader}\nspec_digest: ${spec_digest}`)));
  invalid(() => parsePersonaInput(md(`id: review-2\n${basicHeader}\ntools: {extra: []}`)));
  invalid(() => parsePersonaInput(md(`id: review-2\n${basicHeader}\n? unexpected\n: false`)));
});

test("unknown keys echo a bounded Unicode prefix in the startup error envelope", () => {
  for (const prefix of ["a".repeat(127) + "🔎", "\0".repeat(128)]) {
    const key = prefix + "🔎".repeat(2000);
    const quoted = JSON.stringify(key);
    const header = `id: review-2\n${basicHeader}`;
    const cases = [
      ["persona", json({ [key]: false })],
      ["frontmatter", md(`${header}\n? ${quoted}\n: false`)],
      ["tools", json({ tools: { [key]: [] } })],
      ["tools", md(`${header}\ntools:\n  ? ${quoted}\n  : []`)],
    ];
    for (const [label, input] of cases) {
      assert.throws(() => parsePersonaInput(input), error => {
        const envelope = toErrorEnvelope(error);
        assert.deepEqual(envelope.error, {
          code: "LARVA_PERSONA_INVALID", message: `Unexpected ${label} field: ${JSON.stringify(prefix)}.`,
        });
        assert.ok(Buffer.byteLength(`${JSON.stringify(envelope)}\n`, "utf8") <= 4096);
        return true;
      });
    }
  }
});

const { test } = require("node:test");
const assert = require("node:assert");
const modes = require("./meeting_modes");

test("listModes returns the builtin IRIS modes", () => {
  const list = modes.listModes();
  const builtinIds = list.filter((m) => m.builtin).map((m) => m.id).sort();
  assert.deepStrictEqual(builtinIds, ["conversation", "interview", "interviewer", "live_product_case"]);
  assert.deepStrictEqual(list.map((m) => m.assistanceStrategy), [
    "general_hints", "candidate_answer", "interviewer_question", "live_product_case",
  ]);
});

test("custom modes: save, load, merge into listModes, remove", () => {
  const os = require("os");
  const fs = require("fs");
  const path = require("path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "g2-modes-"));
  fs.mkdirSync(path.join(root, "99_Config"), { recursive: true });

  const saved = modes.saveCustomMode({
    label: "Vendas",
    persona: "Ajude a fechar negócios com objeções.",
    chattiness: "high",
    allowedCues: ["answer", "advice", "not_real"],
  }, root);
  assert.strictEqual(saved.id, "vendas");
  assert.strictEqual(saved.builtin, false);
  assert.ok(!saved.allowedCues.includes("not_real"));

  const loaded = modes.loadCustomModes(root);
  assert.strictEqual(loaded.length, 1);
  assert.strictEqual(loaded[0].id, "vendas");

  assert.strictEqual(modes.removeCustomMode("vendas", root), true);
  assert.strictEqual(modes.removeCustomMode("vendas", root), false);
  assert.strictEqual(modes.loadCustomModes(root).length, 0);
});

test("saveCustomMode rejects a current builtin id collision by suffixing", () => {
  const os = require("os");
  const fs = require("fs");
  const path = require("path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "g2-modes2-"));
  fs.mkdirSync(path.join(root, "99_Config"), { recursive: true });
  const saved = modes.saveCustomMode({ id: "interviewer", label: "Interviewer X", persona: "p", allowedCues: ["answer"] }, root);
  assert.strictEqual(saved.id, "interviewer-custom");
});

test("parseGeneratedMode accepts fenced JSON and rejects garbage", () => {
  const ok = modes.parseGeneratedMode('```json\n{"label":"X","persona":"p","chattiness":"low","allowedCues":["thought"]}\n```');
  assert.strictEqual(ok.label, "X");
  assert.deepStrictEqual(ok.allowedCues, ["thought"]);
  assert.strictEqual(modes.parseGeneratedMode("not json"), null);
  assert.strictEqual(modes.parseGeneratedMode('{"label":"X"}'), null); // no persona/cues
});

test("buildModeGenPrompt lists cue types and asks for JSON", () => {
  const p = modes.buildModeGenPrompt();
  assert.match(p, /allowedCues/);
  assert.match(p, /follow_up/);
  assert.match(p, /JSON/);
});

test("getMode falls back to conversation on unknown id", () => {
  assert.strictEqual(modes.getMode("does-not-exist").id, "conversation");
  assert.strictEqual(modes.getMode("").id, "conversation");
  assert.strictEqual(modes.getMode(null).id, "conversation");
});

test("getMode resolves current builtin ids and retires removed modes", () => {
  assert.strictEqual(modes.getMode("INTERVIEWER").id, "interviewer");
  assert.strictEqual(modes.getMode(" Interview ").id, "interview");
  assert.strictEqual(modes.getMode("study").id, "conversation");
  assert.strictEqual(modes.getMode("listening").id, "conversation");
  assert.strictEqual(modes.getMode("everyday").id, "conversation");
});

test("interview modes are quieter than normal conversation", () => {
  const interview = modes.cueIntervalMs("interview");
  const conversation = modes.cueIntervalMs("conversation");
  assert.ok(interview > conversation, `expected interview(${interview}) > conversation(${conversation})`);
});

test("buildCuePrompt restricts to the mode's allowed cue types", () => {
  const prompt = modes.buildCuePrompt("interviewer");
  assert.match(prompt, /follow_up/);
  assert.doesNotMatch(prompt, /advice/);
  assert.match(prompt, /"type":"none"/);
});

test("cuePriority maps types to expected priority buckets", () => {
  assert.strictEqual(modes.cuePriority("answer"), "high");
  assert.strictEqual(modes.cuePriority("fact_check"), "high");
  assert.strictEqual(modes.cuePriority("follow_up"), "medium");
  assert.strictEqual(modes.cuePriority("thought"), "low");
});

test("custom mode object is accepted and sanitized", () => {
  const custom = modes.getMode({
    id: "sales",
    label: "Sales",
    chattiness: "high",
    allowedCues: ["answer", "advice", "not_a_real_type"],
    persona: "Ajude a fechar a venda.",
  });
  assert.strictEqual(custom.id, "sales");
  assert.ok(!custom.allowedCues.includes("not_a_real_type"));
  assert.deepStrictEqual(custom.allowedCues, ["answer", "advice"]);
});

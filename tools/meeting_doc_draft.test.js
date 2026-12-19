const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const docs = require("./meeting_doc_draft");

function vault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-docs-"));
  fs.mkdirSync(path.join(root, "20_Trabalho", "Reunioes"), { recursive: true });
  return root;
}

function note({ type = "refinamento", processed = true, extra = "" } = {}) {
  return [
    "---",
    "title: Refinamento do endpoint de reembolso",
    `even_brain_processed: ${processed}`,
    "calendar_event_title: Atlas - Refinement",
    "---",
    "",
    "# Refinamento do endpoint de reembolso",
    "",
    "<!-- even-brain:postprocess:start -->",
    "## Even Brain",
    "",
    "Processado em: 2026-10-22T10:00:00Z",
    "",
    "### Resumo",
    "",
    "A equipe definiu o endpoint de reembolso parcial para o ABC-77. O valor não pode passar do capturado. O endpoint será interno.",
    "",
    `**Tipo:** ${type}`,
    "",
    "### Acoes Extraidas",
    "",
    "- [[80_Acoes/2026-10-22-escrever-swagger|Escrever o swagger]] - Escrever o swagger. Todoist: 123.",
    "",
    "### Requirements",
    "",
    "**Business:**",
    "- Reembolso parcial limitado ao valor capturado.",
    extra,
    "",
    "### Follow-up Email (draft)",
    "",
    "```",
    "Hi team, SECRET-FOLLOWUP",
    "```",
    "<!-- even-brain:postprocess:end -->",
    "",
    "## Transcrição original",
    "",
    "**[00:01]** RAW-TRANSCRIPT-LINE",
    "",
  ].join("\n");
}

const MODEL_ANSWER = JSON.stringify({
  worth_documenting: true,
  kind: "story",
  title: "Reembolso parcial",
  story: { as_a: "operador de pagamentos", i_want: "reembolsar parte de uma captura", so_that: "o cliente receba só o valor devido" },
  context: "Hoje só existe reembolso total.",
  business_rules: ["O reembolso não passa do valor capturado."],
  acceptance_criteria: ["Dado uma captura de 100, quando peço 40, então 40 são reembolsados"],
  api_notes: ["POST /refunds interno"],
  open_questions: [],
  out_of_scope: [],
});

test("the model sees the summary block, never the raw transcript, the follow-up email or wiki links", async () => {
  const root = vault();
  const file = path.join(root, "20_Trabalho", "Reunioes", "2026-10-22-10-00-reembolso.md");
  fs.writeFileSync(file, note(), "utf8");
  let seen = "";
  const result = await docs.draftForNote(file, { root, generate: async (_system, user) => { seen = user; return MODEL_ANSWER; } });
  assert.equal(result.written, true);
  assert.match(seen, /Reunião: Refinamento do endpoint de reembolso \(agenda: Atlas - Refinement\)/);
  assert.match(seen, /reembolso parcial para o ABC-77/);
  assert.match(seen, /- Escrever o swagger - Escrever o swagger\./);
  assert.doesNotMatch(seen, /RAW-TRANSCRIPT-LINE|SECRET-FOLLOWUP|\[\[|Todoist|Processado em/);

  const md = fs.readFileSync(result.file, "utf8");
  assert.equal(path.basename(result.file), "2026-10-22-10-00-reembolso-doc.md");
  assert.match(md, /source_meeting: "20_Trabalho\/Reunioes\/2026-10-22-10-00-reembolso\.md"/);
  assert.match(md, /tickets: \[ABC-77\]/);
  assert.match(md, /\*\*Como\*\* operador de pagamentos, \*\*quero\*\* reembolsar parte de uma captura, \*\*para\*\* o cliente receba só o valor devido\./);
  assert.match(md, /## Critérios de aceite\n\n- \[ \] Dado uma captura de 100/);
  assert.match(md, /## Notas técnicas \/ API\n\n- POST \/refunds interno/);
  assert.doesNotMatch(md, /## Fora de escopo/);
});

test("a draft is never overwritten, and the automatic path only drafts refinement and planning", async () => {
  const root = vault();
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  fs.writeFileSync(path.join(dir, "2026-10-22-10-00-reembolso.md"), note(), "utf8");
  fs.writeFileSync(path.join(dir, "2026-10-22-09-45-daily.md"), note({ type: "daily" }), "utf8");
  fs.writeFileSync(path.join(dir, "2026-10-22-11-00-pendente.md"), note({ processed: false }), "utf8");
  let calls = 0;
  const generate = async () => { calls += 1; return MODEL_ANSWER; };
  const today = new Date().toISOString().slice(0, 10);
  // Dates in the names are fixed; scan looks back from today, so give it room.
  const days = Math.ceil((Date.parse(today) - Date.parse("2026-10-21")) / 86400000) + 1;
  const first = await docs.scan({ root, days, generate });
  assert.deepEqual(first.filter((r) => r.written).map((r) => path.basename(r.file)), ["2026-10-22-10-00-reembolso-doc.md"]);
  assert.equal(first.find((r) => r.note.includes("daily")).skipped, "not_refinement");
  assert.equal(first.find((r) => r.note.includes("pendente")).skipped, "not_processed");
  const draft = docs.draftFile(root, path.join(dir, "2026-10-22-10-00-reembolso.md"));
  fs.writeFileSync(draft, "editado pelo usuário", "utf8");
  const second = await docs.scan({ root, days, generate });
  assert.equal(second.find((r) => r.note.includes("reembolso")).skipped, "exists");
  assert.equal(fs.readFileSync(draft, "utf8"), "editado pelo usuário");
  assert.equal(calls, 1, "no model call for a note that already has a draft");
});

test("a draft the user creates while the model is still answering is kept", async () => {
  const root = vault();
  const file = path.join(root, "20_Trabalho", "Reunioes", "2026-10-22-10-00-reembolso.md");
  fs.writeFileSync(file, note(), "utf8");
  const draft = docs.draftFile(root, file);
  const result = await docs.draftForNote(file, {
    root,
    generate: async () => {
      fs.mkdirSync(path.dirname(draft), { recursive: true });
      fs.writeFileSync(draft, "escrito à mão", "utf8");
      return MODEL_ANSWER;
    },
  });
  assert.equal(result.skipped, "exists");
  assert.equal(fs.readFileSync(draft, "utf8"), "escrito à mão");
});

test("a status meeting the model finds nothing to document writes nothing", async () => {
  const root = vault();
  const file = path.join(root, "20_Trabalho", "Reunioes", "2026-10-22-10-00-reembolso.md");
  fs.writeFileSync(file, note(), "utf8");
  const result = await docs.draftForNote(file, { root, generate: async () => '```json\n{"worth_documenting": false}\n```' });
  assert.equal(result.skipped, "nothing_to_document");
  assert.equal(fs.existsSync(docs.draftFile(root, file)), false);
});

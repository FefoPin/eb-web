/**
 * meeting_doc_draft.js — a documentation draft from a refinement meeting.
 *
 * After a refinement (or planning) meeting the analyst writes a story or a
 * Confluence page from what was agreed. This drafts it: user story, context,
 * business rules, acceptance criteria (Given/When/Then), API notes, open
 * questions and what is out of scope, into 20_Trabalho/Documentacao, linked to
 * the meeting note.
 *
 * The input is the note's Even Brain block (summary, decisions, topics,
 * requirements and open questions already written by meeting_postprocess),
 * not the raw transcript: less text leaves the machine, and the draft rests on
 * what the summary already established. A draft is never overwritten: once it
 * exists it is the user's to edit.
 *
 * Usage:
 *   node tools/meeting_doc_draft.js <meeting-note.md> [--force]   one note, any meeting type
 *   node tools/meeting_doc_draft.js scan [--days 3]               refinement/planning notes without a draft
 */

const fs = require("fs");
const path = require("path");
const { parseFrontmatter, vaultPath } = require("./actions_manager");

const MEETINGS_DIR = path.join("20_Trabalho", "Reunioes");
const DOCS_DIR = path.join("20_Trabalho", "Documentacao");
const DRAFT_TYPES = new Set(["refinamento", "planejamento"]);
const START = "<!-- even-brain:postprocess:start -->";
const END = "<!-- even-brain:postprocess:end -->";
// Sections of the block that say nothing about the thing being documented.
const SKIPPED_SECTIONS = /^(follow-up email|evento|qualidade da transcricao)/i;
const TICKET_RE = /\b([A-Z][A-Z0-9]{1,9})-(\d{1,6})\b/g;

function meetingType(text) {
  return (String(text || "").match(/\*\*Tipo:\*\*\s*([^·\r\n]+)/)?.[1] || "").trim().toLowerCase();
}

/** The Even Brain block as plain text for the model: no wiki links, no noise sections. */
function meetingBlock(text) {
  const raw = String(text || "");
  const start = raw.indexOf(START);
  const end = raw.indexOf(END);
  const block = start >= 0 && end > start ? raw.slice(start + START.length, end) : "";
  const kept = [];
  let skipping = false;
  for (const line of block.split(/\r?\n/)) {
    const heading = line.match(/^###\s+(.+)$/);
    if (heading) skipping = SKIPPED_SECTIONS.test(heading[1].trim());
    if (skipping || /^Processado em:/.test(line)) continue;
    kept.push(line
      .replace(/\[\[[^\]|]*\|([^\]]+)\]\]/g, "$1")
      .replace(/\[\[([^\]]+)\]\]/g, (_, target) => path.basename(target))
      .replace(/\s*Todoist: [^.]*\./g, ""));
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function draftFile(root, noteFile) {
  return path.join(root, DOCS_DIR, `${path.basename(noteFile, ".md")}-doc.md`);
}

function buildPrompt() {
  return [
    "Você ajuda um analista de sistemas a documentar o que foi combinado numa reunião de refinamento.",
    "Recebe o resumo estruturado da reunião (não a transcrição) e escreve o rascunho de uma user story",
    "ou de uma página de documentação (Confluence). Responda APENAS com um objeto JSON válido, sem markdown, no formato:",
    '{"worth_documenting":<true se houver algo concreto a documentar: funcionalidade, regra, API, fluxo; false para status, conversa ou alinhamento genérico>,',
    '"kind":"<story para uma funcionalidade entregável; page para API, fluxo, regra ou decisão técnica>",',
    '"title":"<título curto do que está sendo documentado, não da reunião>",',
    '"story":{"as_a":"<papel>","i_want":"<o que>","so_that":"<benefício>"},',
    '"context":"<2 a 4 frases: o problema e o que foi decidido>",',
    '"business_rules":["<regra de negócio>"],',
    '"acceptance_criteria":["Dado <contexto>, quando <ação>, então <resultado>"],',
    '"api_notes":["<endpoint, campo, contrato, permissão ou comportamento técnico citado>"],',
    '"open_questions":["<o que ainda precisa ser confirmado, e com quem se foi dito>"],',
    '"out_of_scope":["<o que foi explicitamente deixado de fora>"]}.',
    "Use o idioma do resumo. Deixe story com campos vazios quando kind for page.",
    "Não invente: cada item precisa estar apoiado no resumo. Prefira uma lista vazia a um item genérico.",
    "Critérios de aceite só para o que foi efetivamente combinado; dúvidas vão para open_questions.",
  ].join(" ");
}

function asList(value, max = 15) {
  return Array.isArray(value) ? value.map((item) => String(item || "").trim()).filter(Boolean).slice(0, max) : [];
}

function parseDraft(raw) {
  const stripped = String(raw || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const parsed = JSON.parse(stripped);
  const story = parsed.story && typeof parsed.story === "object" ? parsed.story : {};
  return {
    worth: parsed.worth_documenting !== false,
    kind: parsed.kind === "story" ? "story" : "page",
    title: String(parsed.title || "").trim(),
    story: {
      asA: String(story.as_a || "").trim(),
      iWant: String(story.i_want || "").trim(),
      soThat: String(story.so_that || "").trim(),
    },
    context: String(parsed.context || "").trim(),
    businessRules: asList(parsed.business_rules),
    acceptance: asList(parsed.acceptance_criteria, 20),
    apiNotes: asList(parsed.api_notes, 20),
    openQuestions: asList(parsed.open_questions),
    outOfScope: asList(parsed.out_of_scope),
  };
}

function frontmatter(fields) {
  const lines = Object.entries(fields).map(([key, value]) => `${key}: ${Array.isArray(value) ? `[${value.join(", ")}]` : JSON.stringify(value)}`);
  return ["---", ...lines, "---", ""].join("\n");
}

/** Pure: the draft as markdown. */
function renderDraft({ draft, noteRel, noteTitle, date, tickets = [] }) {
  const section = (title, items, empty) => [`## ${title}`, "", ...(items.length ? items : [empty]), ""];
  const bullets = (items) => items.map((item) => `- ${item}`);
  const hasStory = draft.kind === "story" && draft.story.iWant;
  return [
    frontmatter({
      title: draft.title || noteTitle,
      type: "doc-draft",
      kind: draft.kind,
      status: "rascunho",
      source_meeting: noteRel,
      date,
      tickets,
      generated_at: new Date().toISOString(),
      tags: ["documentacao", "rascunho", "even-brain"],
    }),
    `# ${draft.title || noteTitle}`,
    "",
    `> Rascunho gerado a partir da reunião [[${noteRel.replace(/\.md$/, "")}|${noteTitle}]]. Revise antes de publicar no Jira ou no Confluence.`,
    "",
    ...(hasStory ? [
      "## História",
      "",
      `**Como** ${draft.story.asA || "…"}, **quero** ${draft.story.iWant}, **para** ${draft.story.soThat || "…"}.`,
      "",
    ] : []),
    ...section("Contexto", draft.context ? [draft.context] : [], "_A completar._"),
    ...section("Regras de negócio", bullets(draft.businessRules), "- Nenhuma regra registrada."),
    ...section("Critérios de aceite", draft.acceptance.map((item) => `- [ ] ${item}`), "- [ ] _A definir._"),
    ...(draft.apiNotes.length ? section("Notas técnicas / API", bullets(draft.apiNotes), "") : []),
    ...section("Perguntas em aberto", bullets(draft.openQuestions), "- Nenhuma."),
    ...(draft.outOfScope.length ? section("Fora de escopo", bullets(draft.outOfScope), "") : []),
  ].join("\n");
}

const GENERATE_TIMEOUT_MS = 90_000;

async function defaultGenerate(system, user) {
  const { generateText } = require("./knowledge_vault");
  // generateText can walk the whole provider chain for minutes; a draft is
  // not worth waiting longer than this for.
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("doc draft timed out")), GENERATE_TIMEOUT_MS); });
  try {
    return await Promise.race([generateText(system, user, { maxTokens: 2000, temperature: 0.2, skipGlm: true, retries: 1 }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function parisDate(value = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: require("./user_timezone").userTimezone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
}

/**
 * Writes the draft for one meeting note. Returns { written, file } or
 * { skipped: reason }. `onlyTypes` limits it to refinement/planning meetings
 * (the automatic path); the CLI on a named note drafts any type.
 */
async function draftForNote(noteFile, options = {}) {
  const root = options.root || vaultPath();
  const generate = options.generate || defaultGenerate;
  const absolute = path.resolve(noteFile);
  const text = fs.readFileSync(absolute, "utf8").replace(/^﻿/, "");
  const { metadata } = parseFrontmatter(text);
  const out = draftFile(root, absolute);
  if (fs.existsSync(out) && !options.force) return { skipped: "exists", file: out };
  if (!(metadata.even_brain_processed === true || metadata.even_brain_processed === "true")) return { skipped: "not_processed" };
  if (options.onlyTypes && !DRAFT_TYPES.has(meetingType(text))) return { skipped: "not_refinement" };
  const block = meetingBlock(text);
  if (block.length < 200) return { skipped: "too_little_content" };

  const noteTitle = String(metadata.title || path.basename(absolute, ".md")).trim();
  const event = String(metadata.calendar_event_title || "").trim();
  const user = [`Reunião: ${noteTitle}${event ? ` (agenda: ${event})` : ""}`, "", block].join("\n");
  const draft = parseDraft(await generate(buildPrompt(), user));
  if (!draft.worth) return { skipped: "nothing_to_document" };

  const noteRel = path.relative(root, absolute).replace(/\\/g, "/");
  const date = path.basename(absolute).slice(0, 10);
  const tickets = [...new Set([...block.matchAll(TICKET_RE)].map((m) => `${m[1]}-${m[2]}`))];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // The model call takes seconds: the user (or a second run) may have created
  // the draft meanwhile, and only an explicit --force may replace it.
  try {
    fs.writeFileSync(out, renderDraft({ draft, noteRel, noteTitle, date, tickets }), { encoding: "utf8", flag: options.force ? "w" : "wx" });
  } catch (error) {
    if (error.code === "EEXIST") return { skipped: "exists", file: out };
    throw error;
  }
  return { written: true, file: out };
}

/** Refinement/planning notes of the last `days` days that have no draft yet. */
async function scan(options = {}) {
  const root = options.root || vaultPath();
  const days = Number(options.days || 3);
  // Note names carry the Paris date they were recorded on.
  const since = parisDate(Date.now() - days * 86400000);
  const dir = path.join(root, MEETINGS_DIR);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}-.+\.md$/.test(name) && name.slice(0, 10) >= since); } catch { /* no meetings yet */ }
  const results = [];
  for (const name of names.sort()) {
    try {
      results.push({ note: name, ...(await draftForNote(path.join(dir, name), { ...options, root, onlyTypes: true })) });
    } catch (error) {
      results.push({ note: name, error: error.message });
    }
  }
  return results;
}

async function runCli(argv) {
  const target = argv[2];
  if (!target) {
    console.error("Usage: meeting_doc_draft.js <meeting-note.md> [--force] | scan [--days N]");
    process.exitCode = 2;
    return;
  }
  if (target === "scan") {
    const at = argv.indexOf("--days");
    const results = await scan({ days: at > 0 ? Number(argv[at + 1]) : 3 });
    console.log(JSON.stringify({ written: results.filter((r) => r.written).map((r) => r.file), errors: results.filter((r) => r.error) }, null, 2));
    return;
  }
  console.log(JSON.stringify(await draftForNote(target, { force: argv.includes("--force") }), null, 2));
}

if (require.main === module) {
  runCli(process.argv).catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

module.exports = { DRAFT_TYPES, draftFile, draftForNote, meetingBlock, meetingType, parseDraft, renderDraft, scan };

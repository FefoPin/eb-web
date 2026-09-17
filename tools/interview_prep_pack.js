"use strict";

// Interview Prep Pack — turns a free-form prep note into a searchable
// interview knowledge pack for Interview Mode.
//
// Design constraints (see 99_Config/Docs/even-brain-interview-mode.md):
// - The original prep note is never modified; every pack entry keeps
//   provenance (section heading + line range) back to the note.
// - Retrieval is lexical (token overlap + phrase/heading boosts). This vault
//   deliberately has no vector database (see even-brain-qa-copilot.md), and a
//   prep note is a small dataset where lexical scoring is fast (<10ms) and
//   predictable.
// - Everything here must work fully offline. The optional LLM enrichment
//   (likely-question extraction) runs at setup time only and its failure
//   leaves a still-searchable deterministic pack.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function normalize(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

// Function words carry no topic, so they must not decide a match.
//
// The interrogatives were missing, and in an interview EVERY question is built
// from them — which made retrieval match on "what", "how", "would" and "have"
// rather than on the subject. Measured before this was fixed: "What did you
// have for breakfast?" scored 0.533 against "We have many ideas. How would you
// decide what to build first?" and served that prepared answer, and "What is
// your favourite programming language?" scored 0.462 against "What are the
// weaknesses of RAG?". Both cleared the fast-path threshold, so the candidate
// got a confident, completely unrelated answer.
const STOP_WORDS = new Set((
  "the a an and or but of to in on for with from at as is are was were be been being i you we they he she it my your our " +
  "what how why when where which who whom whose would could should shall will can may might must do does did done " +
  "have has had am not so then that this these those there here about into than very just also only more most " +
  "que de da do em um uma para com por como isso essa esse minha meu nosso e ou mas o os as na no nas nos " +
  "qual quais quando onde quem porque seria poderia deveria posso pode fazer faz fez tem tenho temos foi era ser estar " +
  "le la les un une des du et ou mais je tu il elle nous vous ils dans pour avec sur mon ma mes votre notre " +
  "quoi comment quand qui quel quelle pourquoi serait pourrait devrait peut faire fait ete etre"
).split(" "));

function tokens(value) {
  return normalize(value).split(" ").filter((word) => word.length > 2 && !STOP_WORDS.has(word));
}

function tokenSet(value) { return new Set(tokens(value)); }

// Section kinds detected deterministically from headings/content so the live
// engine can prioritize (prepared answers and STAR stories first).
const SECTION_KINDS = Object.freeze([
  "prepared_answer", "star_story", "questions_to_ask", "company", "role",
  "experience", "skills", "salary", "avoid", "vocabulary", "general",
]);

const KIND_PATTERNS = [
  { kind: "star_story", re: /\b(star|situation|situacao|situação|behavioral|comportamental|exemplo de conflito|stakeholder dificil|stakeholder difícil)\b/i },
  { kind: "prepared_answer", re: /\b(prepared answer|resposta pronta|resposta preparada|answer:|why (?:do you want|this role|this company)|por que (?:essa vaga|a empresa|voce quer|você quer)|tell me about yourself|fale sobre voce|fale sobre você|pitch|apresentacao pessoal|apresentação pessoal)\b/i },
  { kind: "questions_to_ask", re: /\b(questions? (?:to|for) (?:ask|the interviewer)|perguntas? (?:para|pro|ao)(?: [oa])? (?:fazer|entrevistador(?:a)?)|minhas perguntas)\b/i },
  { kind: "salary", re: /\b(salary|salario|salário|pretensao|pretensão|remuneracao|remuneração|compensation|tjm|daily rate)\b/i },
  { kind: "avoid", re: /\b(avoid|evitar|nao mencionar|não mencionar|topics? to avoid|nao falar|não falar|sensivel|sensível)\b/i },
  { kind: "company", re: /\b(company|empresa|about (?:the )?company|sobre a empresa|culture|cultura|produto da empresa)\b/i },
  { kind: "role", re: /\b(job description|role|vaga|descricao da vaga|descrição da vaga|responsibilities|responsabilidades|requirements|requisitos)\b/i },
  { kind: "skills", re: /\b(skills?|competencias|competências|technical|tecnico|técnico|stack|tools|ferramentas)\b/i },
  { kind: "vocabulary", re: /\b(vocabulary|vocabulario|vocabulário|glossary|glossario|glossário|frases em (?:frances|francês|ingles|inglês))\b/i },
  { kind: "experience", re: /\b(experience|experiencia|experiência|cv|curriculum|curriculo|currículo|projects?|projetos?|career|carreira)\b/i },
];

function classifySection(heading, body) {
  // Heading wins: a "Perguntas para o entrevistador" section stays
  // questions_to_ask even when its body happens to contain e.g. a "why do you
  // want" phrase that would match prepared_answer.
  for (const { kind, re } of KIND_PATTERNS) if (re.test(String(heading || ""))) return kind;
  const probe = `${heading}\n${body.slice(0, 400)}`;
  for (const { kind, re } of KIND_PATTERNS) if (re.test(probe)) return kind;
  return "general";
}

// Split free-form markdown/plain text into sections. Headings (#, ##, **Bold
// line**, UPPERCASE LINE:) start a new section; long blank-line-separated
// paragraphs inside an unheaded note become their own sections so a "wall of
// text" prep note still yields useful retrieval units.
function splitSections(noteText) {
  const lines = String(noteText || "").replace(/\r/g, "").split("\n");
  const sections = [];
  let current = null;
  const isHeading = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/^#{1,6}\s+/.test(trimmed)) return true;
    if (/^\*\*[^*]{2,80}\*\*:?\s*$/.test(trimmed)) return true;
    if (/^[A-ZÀ-Ü][A-ZÀ-Ü0-9 /&'-]{3,60}:?\s*$/.test(trimmed) && trimmed === trimmed.toUpperCase()) return true;
    if (/^={3,}\s*$/.test(trimmed) || /^-{3,}\s*$/.test(trimmed)) return false;
    return false;
  };
  const push = () => {
    if (!current) return;
    const body = current.bodyLines.join("\n").trim();
    if (body || current.heading) {
      sections.push({
        id: `sec-${sections.length + 1}`,
        heading: current.heading || "(sem título)",
        level: current.level ?? 7,
        body,
        startLine: current.startLine,
        endLine: current.endLine,
      });
    }
    current = null;
  };
  // Markdown depth of a heading, used to rebuild the parent/child structure the
  // flat section list throws away. Bold and ALL-CAPS pseudo-headings are
  // treated as the deepest level so they always read as children.
  const headingLevel = (line) => {
    const trimmed = line.trim();
    const hashes = trimmed.match(/^(#{1,6})\s+/);
    return hashes ? hashes[1].length : 7;
  };
  lines.forEach((line, index) => {
    if (isHeading(line)) {
      push();
      current = {
        heading: line.replace(/^#{1,6}\s+/, "").replace(/^\*\*|\*\*:?\s*$/g, "").replace(/:\s*$/, "").trim(),
        level: headingLevel(line),
        bodyLines: [], startLine: index + 1, endLine: index + 1,
      };
    } else {
      if (!current) current = { heading: "", level: 7, bodyLines: [], startLine: index + 1, endLine: index + 1 };
      current.bodyLines.push(line);
      current.endLine = index + 1;
    }
  });
  push();
  // Split very long unheaded sections on blank-line paragraph boundaries.
  const result = [];
  for (const section of sections) {
    if (section.heading !== "(sem título)" || section.body.length <= 900) { result.push(section); continue; }
    const paragraphs = section.body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    let offset = section.startLine;
    for (const paragraph of paragraphs) {
      const lineCount = paragraph.split("\n").length;
      result.push({
        id: `sec-${result.length + 1}`, heading: "(sem título)", body: paragraph,
        startLine: offset, endLine: offset + lineCount - 1,
      });
      offset += lineCount + 1;
    }
  }
  return result.map((section, index) => ({ ...section, id: `sec-${index + 1}` }));
}

// Deterministic extraction of question→answer pairs from a section: a line
// ending in "?" followed by non-question content is treated as a likely
// interviewer question with the following text as the prepared answer.
function extractQaPairs(section) {
  const pairs = [];
  const lines = section.body.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim().replace(/^[-*]\s*/, "");
    if (!/[?？]\s*$/.test(line) || line.length < 12) continue;
    const answerLines = [];
    for (let next = index + 1; next < lines.length; next += 1) {
      const candidate = lines[next].trim();
      if (/[?？]\s*$/.test(candidate) && candidate.length >= 12) break;
      if (candidate) answerLines.push(candidate.replace(/^[-*]\s*/, ""));
      if (answerLines.join(" ").length > 700) break;
    }
    if (answerLines.length) {
      pairs.push({ question: line, answer: answerLines.join(" ").slice(0, 800), sectionId: section.id });
    }
  }
  return pairs;
}

// Deterministic STAR extraction: sections classified star_story, or bodies
// containing at least two explicit STAR markers.
function extractStar(section) {
  const grab = (label) => {
    const re = new RegExp(`(?:^|\\n)\\s*(?:[-*]\\s*)?(?:\\*\\*)?(?:${label})(?:\\*\\*)?\\s*[:\\-]\\s*([^\\n]+)`, "i");
    return (section.body.match(re) || [])[1]?.trim() || "";
  };
  const star = {
    situation: grab("situation|situacao|situação|contexto"),
    task: grab("task|tarefa|responsabilidade"),
    action: grab("action|acao|ação|o que fiz"),
    result: grab("result|resultado|impacto"),
  };
  const filled = Object.values(star).filter(Boolean).length;
  if (filled < 2) return null;
  return { ...star, title: section.heading, sectionId: section.id, complete: filled === 4 };
}

function packFile(root) {
  return path.join(root, "99_Config", "interview-pack.json");
}

function contentHash(text) {
  return crypto.createHash("sha1").update(String(text || "")).digest("hex").slice(0, 16);
}

// Build (or rebuild) the pack from the raw prep note text. Pure and fast —
// the optional LLM enrichment is layered on top by the caller (provider) and
// merged via `mergeEnrichment`, never required.
// Strip the presentation a written prep note carries but a spoken answer must
// not: blockquote markers, bullets and bold.
function spokenText(value) {
  return String(value || "")
    .split("\n")
    .map((line) => line.trim().replace(/^>\s?/, "").replace(/^[-*+]\s+/, "").replace(/\*\*/g, ""))
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

const SPOKEN_ANSWER_HEADING = /^(spoken answer|spoken interview answer|resposta falada|resposta|réponse|answer)\b/i;
const KEY_POINTS_HEADING = /^(\d+\s+)?key points?|pontos[- ]chave|points cl[ée]s/i;
// Anything that is a label rather than content, once markdown is gone.
const EVIDENCE_HEADING = /^(evidence|evid[êe]ncia|exemplo|example|preuve)\b/i;

/** Drop markdown decoration so a line can be compared as plain text. */
function bareLine(line) {
  return String(line || "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*/g, "")
    .trim();
}

/**
 * Extract question → prepared answer from the note as a whole, using the
 * LABELS rather than the markdown.
 *
 * This is the primary extractor because markdown does not survive the round
 * trip: Prep Notes are stored as a .txt and edited in a textarea, so the file
 * that actually reaches this parser has every "#", ">" and "*" stripped. A
 * heading-based reader then sees ~170 untitled paragraph sections, and the
 * per-section scanner it falls back to swallows the label lines into the answer
 * and truncates it at the first blank line — which is exactly what shipped:
 * "3 key points Classify by legal relevance... Spoken answer I would classify..."
 * cut off after one sentence.
 *
 * Working on the whole document and keying on "3 key points" / "Spoken answer"
 * makes the result identical whether or not the markdown survived.
 */
function extractLabelledPairs(noteText) {
  const lines = String(noteText || "").replace(/\r/g, "").split("\n");
  const pairs = [];
  let current = null;
  let bucket = null; // "keyPoints" | "answer" | "evidence" | null

  const flush = () => {
    if (!current) return;
    const answer = current.answer.join(" ").replace(/\s+/g, " ").trim();
    if (answer.length >= 40) {
      pairs.push({
        question: current.question,
        answer: answer.slice(0, 1200),
        keyPoints: current.keyPoints.slice(0, 4),
      });
    }
    current = null;
    bucket = null;
  };

  for (const raw of lines) {
    const line = bareLine(raw);
    if (!line) continue;
    if (/^-{3,}$|^={3,}$/.test(line)) continue; // horizontal rules

    const isQuestion = /[?？]\s*$/.test(line) && line.length >= 12;
    const isNumberedTopic = /^\d+[.)]\s+\S/.test(line) && line.length >= 10;
    if (isQuestion || isNumberedTopic) {
      flush();
      current = {
        question: line.replace(/^\d+[.)]\s*/, "").trim(),
        keyPoints: [],
        answer: [],
      };
      bucket = null;
      continue;
    }
    if (!current) continue;

    if (KEY_POINTS_HEADING.test(line)) { bucket = "keyPoints"; continue; }
    if (SPOKEN_ANSWER_HEADING.test(line)) { bucket = "answer"; continue; }
    if (EVIDENCE_HEADING.test(line)) { bucket = "evidence"; continue; }

    if (bucket === "keyPoints") current.keyPoints.push(line);
    else if (bucket === "answer") current.answer.push(line);
    // Content before any label still counts as the answer, so a question
    // written without the "Spoken answer" label is not lost.
    else if (bucket === null) current.answer.push(line);
    // "evidence" is deliberately dropped from the spoken answer.
  }
  flush();
  return pairs;
}

/**
 * Rebuild question → prepared answer across a heading hierarchy.
 *
 * Real prep notes are written as an outline:
 *
 *   # 3. How would you define a sprint goal?
 *   ### 3 key points
 *   * One meaningful outcome
 *   ### Spoken answer
 *   > I would define the sprint goal around...
 *
 * The question heading therefore has an EMPTY body — its content lives in child
 * sections — so the "heading ends in ?" rule produced nothing and the prepared
 * answer was orphaned. Measured on the candidate's real notes: 0 QA pairs from
 * roughly 30 prepared answers, which killed the entire no-LLM fast path and
 * pushed every question onto a model that fails most of the time.
 *
 * A heading with a thin body now absorbs the children beneath it, preferring
 * the "Spoken answer" child because that is the text meant to be said out loud.
 */
function collectHierarchicalPairs(sections) {
  const pairs = [];
  for (let index = 0; index < sections.length; index += 1) {
    const parent = sections[index];
    const heading = String(parent.heading || "").trim();
    // A question, or a numbered topic like "6. RAG vs large context window"
    // which is a prepared answer without a question mark.
    const isQuestion = /[?？]\s*$/.test(heading);
    const isNumberedTopic = /^\d+[.)]\s+\S/.test(heading);
    if ((!isQuestion && !isNumberedTopic) || heading.length < 8) continue;
    if (parent.body.trim().length >= 120) continue; // already self-contained

    const children = [];
    for (let next = index + 1; next < sections.length; next += 1) {
      if ((sections[next].level ?? 7) <= (parent.level ?? 7)) break;
      children.push(sections[next]);
    }
    if (!children.length) continue;

    const spoken = children.find((child) => SPOKEN_ANSWER_HEADING.test(String(child.heading || "").trim()));
    const keyPointsSection = children.find((child) => KEY_POINTS_HEADING.test(String(child.heading || "").trim()));
    // The spoken answer is what the candidate wants read back. Without one,
    // fall back to everything under the heading so a topic section still has
    // something usable.
    const answerSource = spoken ? spoken.body : children.map((child) => child.body).join("\n");
    const answer = spokenText(`${parent.body}\n${answerSource}`);
    if (answer.length < 40) continue;

    pairs.push({
      question: heading.replace(/^\d+[.)]\s*/, "").trim(),
      answer: answer.slice(0, 1200),
      // One bullet per point. Splitting on sentence punctuation would fuse them,
      // since bullets rarely end in a full stop.
      keyPoints: keyPointsSection
        ? keyPointsSection.body.split("\n")
          .map((line) => spokenText(line))
          .filter((line) => line.length > 2)
          .slice(0, 4)
        : [],
      sectionId: parent.id,
    });
  }
  return pairs;
}

function buildPack(noteText, meta = {}) {
  const sections = splitSections(noteText);
  // Ordered best-first; the first extractor to claim a question wins.
  //
  // The label-aware whole-document pass leads because it is the only one that
  // survives the note being stored as plain .txt — which is what actually
  // happens, since Prep Notes round-trip through a textarea and lose every
  // markdown marker. The per-section scanner is LAST because it is the one
  // that produced "3 key points ... Spoken answer I would classify..." as the
  // answer text: it cannot see labels and stops at the first blank line.
  const qaPairs = [];
  const claim = (pair) => {
    if (!pair || !pair.question) return;
    const key = pair.question.trim().toLowerCase();
    if (qaPairs.some((existing) => existing.question.trim().toLowerCase() === key)) return;
    qaPairs.push(pair);
  };

  for (const pair of extractLabelledPairs(noteText)) claim(pair);
  // "## Why do you want this role?" followed by the prepared answer as the
  // body is the most natural prep-note format — heading is the question.
  for (const section of sections) {
    if (/[?？]\s*$/.test(section.heading) && section.heading.length >= 12 && section.body.trim()) {
      claim({ question: section.heading, answer: section.body.replace(/\n+/g, " ").slice(0, 800), sectionId: section.id });
    }
  }
  // ...and the outline form, where the answer lives one level down.
  for (const pair of collectHierarchicalPairs(sections)) claim(pair);
  for (const pair of sections.flatMap(extractQaPairs)) claim(pair);
  const starStories = sections.map(extractStar).filter(Boolean);
  const questionsToAsk = sections
    .filter((section) => classifySection(section.heading, section.body) === "questions_to_ask")
    .flatMap((section) => section.body.split("\n").map((line) => line.trim().replace(/^[-*]\s*/, "")).filter((line) => line.length > 8));
  return {
    version: 1,
    builtAt: new Date().toISOString(),
    sourceHash: contentHash(noteText),
    perspective: meta.perspective || "candidate",
    role: meta.role || "",
    company: meta.company || "",
    language: meta.language || "auto",
    sections: sections.map((section) => ({
      ...section,
      kind: classifySection(section.heading, section.body),
      tokens: tokens(`${section.heading} ${section.body}`),
    })),
    qaPairs,
    starStories,
    questionsToAsk,
    likelyQuestions: [], // filled by optional LLM enrichment
  };
}

// Merge LLM-extracted likely questions (setup-time enrichment). Entries must
// reference an existing sectionId to keep provenance; anything else is dropped.
function mergeEnrichment(pack, enrichment) {
  const valid = new Set((pack.sections || []).map((section) => section.id));
  const likely = Array.isArray(enrichment?.likelyQuestions) ? enrichment.likelyQuestions : [];
  return {
    ...pack,
    likelyQuestions: likely
      .filter((item) => item && item.question && valid.has(item.sectionId))
      .map((item) => ({
        question: String(item.question).slice(0, 300),
        sectionId: item.sectionId,
        answerHint: String(item.answerHint || "").slice(0, 500),
      }))
      .slice(0, 60),
  };
}

function savePack(pack, root) {
  const file = packFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(pack, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return file;
}

function loadPack(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(packFile(root), "utf8").replace(/^﻿/, ""));
    return parsed && Array.isArray(parsed.sections) ? parsed : null;
  } catch { return null; }
}

// Lexical search over the pack. Returns scored matches with provenance.
// Priorities: explicit QA pair question match > likely-question match >
// section token overlap (prepared_answer/star sections boosted).
const KIND_BOOST = { prepared_answer: 1.35, star_story: 1.3, experience: 1.1, salary: 1.2, questions_to_ask: 1.0, company: 1.05, role: 1.05, skills: 1.05, vocabulary: 0.9, avoid: 0.6, general: 1.0 };

function overlapScore(queryTokens, targetTokens) {
  if (!queryTokens.size || !targetTokens.length) return 0;
  const target = new Set(targetTokens);
  let common = 0;
  for (const token of queryTokens) if (target.has(token)) common += 1;
  return common / Math.sqrt(queryTokens.size * Math.min(target.size, 40));
}

function searchPack(pack, query, { limit = 4, contextTopic = "" } = {}) {
  const startedAt = Date.now();
  if (!pack || !Array.isArray(pack.sections)) return { matches: [], latencyMs: 0 };
  const queryTokens = tokenSet(`${query} ${contextTopic}`);
  const matches = [];

  for (const pair of pack.qaPairs || []) {
    const score = overlapScore(queryTokens, tokens(pair.question)) * 1.6;
    // keyPoints ride along when the note supplied its own: the candidate's
    // rehearsed cues beat anything derived from the answer text.
    if (score > 0.15) matches.push({ type: "qa_pair", score, question: pair.question, answer: pair.answer, keyPoints: pair.keyPoints || [], sectionId: pair.sectionId });
  }
  for (const likely of pack.likelyQuestions || []) {
    const score = overlapScore(queryTokens, tokens(likely.question)) * 1.4;
    if (score > 0.15) matches.push({ type: "likely_question", score, question: likely.question, answer: likely.answerHint, sectionId: likely.sectionId });
  }
  for (const story of pack.starStories || []) {
    const score = overlapScore(queryTokens, tokens(`${story.title} ${story.situation} ${story.action}`)) * 1.25;
    if (score > 0.12) matches.push({ type: "star", score, star: story, sectionId: story.sectionId });
  }
  for (const section of pack.sections) {
    const score = overlapScore(queryTokens, section.tokens || []) * (KIND_BOOST[section.kind] || 1);
    if (score > 0.12) {
      matches.push({
        type: "section", score, sectionId: section.id, kind: section.kind,
        heading: section.heading, excerpt: section.body.slice(0, 600),
        provenance: { startLine: section.startLine, endLine: section.endLine },
      });
    }
  }
  matches.sort((a, b) => b.score - a.score);
  return { matches: matches.slice(0, limit), latencyMs: Date.now() - startedAt };
}

function sectionById(pack, id) {
  return (pack?.sections || []).find((section) => section.id === id) || null;
}

// Prompt for the optional setup-time enrichment call (run by the provider,
// never on the live question path).
function buildEnrichmentPrompt(pack) {
  const sectionList = (pack.sections || [])
    .map((section) => `${section.id} [${section.kind}] ${section.heading}: ${section.body.slice(0, 200)}`)
    .join("\n");
  return {
    system: "You prepare a candidate's interview notes. From the numbered sections, list likely interviewer questions each section can answer. Return STRICT JSON only: {\"likelyQuestions\":[{\"question\":\"...\",\"sectionId\":\"sec-N\",\"answerHint\":\"one short natural spoken sentence grounded ONLY in that section\"}]}. Never invent facts not present in the sections. Maximum 25 entries.",
    user: sectionList.slice(0, 9000),
  };
}

module.exports = {
  buildPack, splitSections, classifySection, extractQaPairs, extractStar,
  mergeEnrichment, savePack, loadPack, searchPack, sectionById,
  buildEnrichmentPrompt, contentHash, tokens,
};

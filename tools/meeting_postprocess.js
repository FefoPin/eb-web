const fs = require("fs");
const path = require("path");
const { createAction, parseFrontmatter, serializeAction, updateAction } = require("./actions_manager");
const { syncActionFileToTodoist } = require("./todoist_manager");
const { loadDefaultMeetings } = require("./calendar_manager");
const { generateText, getApiKey } = require("./knowledge_vault");
const transcriptHygiene = require("./transcript_hygiene");
const userPersona = require("./user_persona");

const PROCESSING_PLACEHOLDER = "⏳ Resumo sendo processado pela IA... reabra a nota em alguns segundos.";

// The AI summary runs in the background after a meeting stops. generateText can
// retry across the whole provider chain for minutes; cap it so a slow/hung LLM
// never leaves the note grinding. On timeout the caller falls back to the
// deterministic first-sentences summary.
function withSummaryTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`summary timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Produce the final semantic title, summary and decisions in one cheap LLM
// request. Reusing one response avoids paying for a separate title call.
// Haiku is the primary model, with the existing low-cost OpenAI/Gemini models
// as fallbacks. Returns null when no LLM key is configured or the call fails.
async function generateAiSummary(sourceText) {
  const clean = usefulMeetingText(sourceText);
  if (!clean) return null;
  if (!getApiKey("glm") && !getApiKey("anthropic") && !getApiKey("openai") && !getApiKey("gemini")) {
    return null; // no engine available; caller uses the regex fallback
  }
  // The persona comes from the user's own settings (profile.role); a fresh
  // install has none and gets a neutral note-taker. See user_persona.js.
  const persona = userPersona.readProfile();
  const system =
    `Você é um assistente que resume reuniões${userPersona.roleSuffixPt(persona)}.${userPersona.contextSentencePt(persona)} A partir da transcrição de uma reunião, ` +
    "responda APENAS com um objeto JSON válido (sem markdown, sem cercas de código) no formato: " +
    // Reasoning before writing. Asking for eleven fields cold produces a
    // shallow recap of whatever was said first; making the model state the
    // shape of the meeting FIRST is what lets the summary and the title
    // describe the meeting instead of its opening minutes. This field is
    // working scratch space and is dropped before anything is written to disk.
    '{"_reasoning":"<PREENCHA ESTE CAMPO PRIMEIRO, antes de escrever os demais: em 2 a 4 frases, identifique (a) qual era o objetivo ou assunto central, (b) o que efetivamente mudou ou foi decidido, (c) o que ficou em aberto. Se a transcrição estiver incompleta ou for pouco conclusiva, diga isso aqui>",' +
    '"title":"<frase curta e informativa em português, entre 8 e 16 palavras, nomeando o ASSUNTO e o RESULTADO; não use nomes de participantes nem títulos genéricos como Reunião, Sync ou Busy>",' +
    '"summary":"<resumo fiel de 3 a 6 frases em português. Comece pelo assunto e pelo resultado, não pela ordem cronológica da fala. Cubra a reunião INTEIRA, incluindo o final. Seja concreto: prefira o que foi decidido, medido ou combinado a descrever que houve uma discussão. Não repita o título>",' +
    '"decisions":["<cada decisão concreta tomada; [] se não houver>"],' +
    '"action_items":[{"title":"<ação>","owner":"<responsável ou vazio>","due":"<prazo mencionado ou vazio>"}],' +
    '"risks":["<riscos, blockers ou dependências mencionados; [] se não houver>"],' +
    '"open_questions":["<perguntas que ficaram sem resposta; [] se não houver>"],' +
    '"business_requirements":["<requisitos de negócio mencionados; [] se não houver>"],' +
    '"technical_requirements":["<requisitos técnicos mencionados; [] se não houver>"],' +
    '"next_steps":["<próximos passos combinados; [] se não houver>"],' +
    '"scope_changes":["<mudanças de escopo ou impacto em processos/stakeholders; [] se não houver>"],' +
    '"followup_email":"<curto rascunho de follow-up em inglês corporativo claro (saudação, bullets de decisões/ações, fechamento); vazio se a reunião não render follow-up>"}. ' +
    "Não invente nada que não esteja na transcrição. Se a transcrição for muito curta ou " +
    "vazia de conteúdo, resuma o que houver honestamente e use listas vazias.";
  const user = `Transcrição da reunião:\n${transcriptForSummary(clean)}`;
  let raw;
  try {
    raw = await withSummaryTimeout(
      generateText(system, user, {
        // Raised alongside the _reasoning field so working out the arc of the
        // meeting does not eat the budget the actual output needs.
        maxTokens: 1800,
        temperature: 0.3,
        // A meeting title does not need an expensive reasoning model. Keep the
        // established cheap path: Haiku -> OpenAI mini -> Gemini Flash.
        skipGlm: true,
        skipAnthropic: true,
        retries: 1,
      }),
      Number(process.env.G2_MEETING_SUMMARY_TIMEOUT_MS || 60000),
    );
  } catch (error) {
    console.error("[postprocess] AI summary failed:", error.message);
    return null;
  }
  if (!raw) return null;
  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const list = (value, max = 12) => Array.isArray(value)
    ? value.map((d) => String(typeof d === "object" ? (d.title || JSON.stringify(d)) : d).trim()).filter(Boolean).slice(0, max)
    : [];
  try {
    const parsed = JSON.parse(stripped);
    const summary = String(parsed.summary || "").trim();
    if (!summary) return null;
    const actionItems = Array.isArray(parsed.action_items)
      ? parsed.action_items
          .map((item) => ({
            title: String(item?.title || "").trim(),
            owner: String(item?.owner || "").trim(),
            due: String(item?.due || "").trim(),
          }))
          .filter((item) => item.title)
          .slice(0, 15)
      : [];
    const title = normalizeGeneratedMeetingTitle(parsed.title)
      || await generateAiMeetingTitle(clean);
    return {
      title,
      summary,
      decisions: list(parsed.decisions),
      actionItems,
      risks: list(parsed.risks),
      openQuestions: list(parsed.open_questions),
      businessRequirements: list(parsed.business_requirements),
      technicalRequirements: list(parsed.technical_requirements),
      nextSteps: list(parsed.next_steps),
      scopeChanges: list(parsed.scope_changes),
      followupEmail: String(parsed.followup_email || "").trim(),
    };
  } catch {
    // Model didn't return clean JSON — treat the whole response as the summary.
    return {
      title: await generateAiMeetingTitle(clean),
      summary: stripped.slice(0, 1500),
      decisions: [],
    };
  }
}

async function generateAiMeetingTitle(sourceText) {
  const clean = usefulMeetingText(sourceText) || String(sourceText || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (!getApiKey("openai") && !getApiKey("gemini") && !getApiKey("anthropic")) return "";
  const system = [
    "Crie um título em português para uma reunião a partir do conteúdo fornecido.",
    "Responda somente com uma frase curta de 8 a 16 palavras, sem aspas e sem pontuação final.",
    "Explique o principal assunto discutido e, quando houver, a decisão ou resultado.",
    "Não use nomes de participantes. Não comece com Reunião, Meeting, Sync, Busy ou Tentative.",
    "Se o conteúdo for insuficiente, diga honestamente que a gravação não contém conteúdo suficiente para identificar o assunto.",
  ].join(" ");
  try {
    const raw = await withSummaryTimeout(generateText(system, `Conteúdo:\n${transcriptForSummary(clean, 8000)}`, {
      maxTokens: 100,
      temperature: 0.2,
      skipGlm: true,
      skipAnthropic: true,
      retries: 1,
    }), Number(process.env.G2_MEETING_TITLE_TIMEOUT_MS || 20000));
    return normalizeGeneratedMeetingTitle(raw);
  } catch (error) {
    console.error("[postprocess] AI title failed:", error.message);
    return "";
  }
}

function normalizeGeneratedMeetingTitle(value) {
  const firstLine = String(value || "")
    .replace(/^```(?:text)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || "";
  const clean = firstLine
    .replace(/^\s*(?:title|titulo|título)\s*:\s*/i, "")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(/\s+(?=(?:O principal assunto|Foi discutid[oa]|O conteúdo|A reunião)\b)/i)[0]
    .replace(/[.!?]+$/g, "")
    .trim();
  const words = clean.split(/\s+/).filter(Boolean).slice(0, 16);
  if (words.length < 4) return "";
  const bounded = words.join(" ").slice(0, 140).trim();
  if (/^(?:reuni[aã]o|meeting|sync|busy|tentative|sem t[ií]tulo|untitled)$/i.test(bounded)) return "";
  return bounded;
}

// Words that carry no subject. A meeting title is mostly scaffolding — the file
// name should keep the part that identifies WHICH meeting this was.
const SLUG_FUNCTION_WORDS = new Set([
  // pt
  "a", "o", "as", "os", "de", "da", "do", "das", "dos", "em", "no", "na", "nos", "nas",
  "para", "por", "com", "sem", "sobre", "e", "ou", "um", "uma", "uns", "umas", "ao", "aos",
  "que", "se", "seu", "sua", "entre", "durante", "apos", "ate",
  // en
  "the", "of", "for", "with", "and", "or", "to", "on", "in", "at", "about", "from", "by",
  "a", "an", "into", "during", "after", "until", "its",
  // fr
  "le", "la", "les", "des", "du", "un", "une", "pour", "avec", "sans", "sur", "et", "ou",
  "au", "aux", "dans", "chez", "entre", "pendant",
]);

// Generic meeting nouns. Dropped only from the FRONT of a title, and only while
// something distinctive survives — "Discussão sobre gramática francesa" should
// become "gramatica-francesa", but a title that is nothing but scaffolding must
// keep its words rather than slug to an empty string.
const SLUG_GENERIC_OPENERS = new Set([
  "discussao", "discussion", "discussoes", "reuniao", "reunion", "meeting", "sessao",
  "session", "call", "sync", "alinhamento", "apresentacao", "presentation",
  "implementacao", "implementation", "produto", "product", "projeto", "project",
  "atualizacao", "update", "revisao", "review", "analise", "analysis", "resumo",
  "summary", "ponto", "sobre", "acompanhamento", "follow", "followup",
  // Cadence words say WHEN, never WHAT — every weekly sync would otherwise be
  // named "weekly-sync-<something>" and sort together uselessly.
  "weekly", "daily", "monthly", "quarterly", "semanal", "diario", "mensal",
  "hebdomadaire", "quotidien", "standup", "catchup", "checkin", "kickoff", "kick",
]);

function foldAccents(value) {
  // Combining diacritics, written as escapes so an editor cannot mangle them.
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * A short, recognisable file-name slug for a meeting.
 *
 * The note used to be named from the first words of the TRANSCRIPT, so a
 * hallucinated opening line named the file — one real meeting was filed as
 * `die-britten-zeigt-aus-der-prasidentschaft-…` while the title inside it was
 * correct. This builds the name from the meeting's actual subject instead.
 *
 * Deliberately short: four content words. The full title stays in the
 * frontmatter, the gist stays in `description`, and the file name only has to be
 * recognisable in a list of a hundred of them.
 */
function meetingFilenameSlug(title, { maxWords = 3, maxChars = 42 } = {}) {
  const words = foldAccents(title)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);
  if (!words.length) return "";

  const content = words.filter((w) => !SLUG_FUNCTION_WORDS.has(w) && w.length > 1);
  if (!content.length) return "";

  // Strip generic openers while at least two distinctive words remain, so a
  // title that is only scaffolding does not slug away to nothing.
  let start = 0;
  while (start < content.length - 2 && SLUG_GENERIC_OPENERS.has(content[start])) start += 1;

  const kept = content.slice(start, start + maxWords);
  let slug = kept.join("-");
  if (slug.length > maxChars) {
    // Trim on a word boundary rather than mid-word.
    const trimmed = [];
    let used = 0;
    for (const w of kept) {
      if (used + w.length + (trimmed.length ? 1 : 0) > maxChars) break;
      used += w.length + (trimmed.length ? 1 : 0);
      trimmed.push(w);
    }
    slug = (trimmed.length ? trimmed : [kept[0].slice(0, maxChars)]).join("-");
  }
  return slug.replace(/^-+|-+$/g, "");
}

/**
 * One line saying what the meeting was about, for the note's `description`.
 *
 * Obsidian shows this in previews and search results, so it is worth having even
 * though the full summary is in the note body. Bounded to a sentence or two.
 */
function meetingDescription(summary, { maxChars = 160 } = {}) {
  const text = String(summary || "")
    .replace(/\s+/g, " ")
    .replace(/^[-*\s]+/, "")
    .trim();
  if (!text) return "";
  if (/^SUMMARY QUALITY/i.test(text)) return "";
  if (text.length <= maxChars) return text;
  // Prefer a sentence boundary; fall back to a word boundary.
  const head = text.slice(0, maxChars + 1);
  const sentenceEnd = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentenceEnd > maxChars * 0.5) return head.slice(0, sentenceEnd + 1).trim();
  const wordEnd = head.lastIndexOf(" ");
  return `${head.slice(0, wordEnd > 0 ? wordEnd : maxChars).trim()}…`;
}

/**
 * Rename a just-saved meeting note (and its diagnostics sidecar) to match the
 * subject the AI found, before anything else records the path.
 *
 * Only ever called for a meeting that has just finished — `/v1/meeting/reprocess`
 * does not pass `allowRename`, because renaming an older note would break the
 * `[[wikilink]]` and the three `*_meeting*` fields that its action notes in
 * 80_Acoes already carry.
 *
 * Returns the path to use from here on: the new one, or the original unchanged
 * if anything at all was in the way. Never throws — a save must not fail
 * because a nicer name was unavailable.
 */
function renameMeetingNoteToTitle(absolute, title, options = {}) {
  try {
    const dir = path.dirname(absolute);
    const current = path.basename(absolute, ".md");
    // Keep the timestamp prefix; only the subject half is rebuilt.
    const stamp = (current.match(/^(\d{4}-\d{2}-\d{2}-\d{2}-\d{2})/) || [])[1];
    if (!stamp) return absolute;
    const slug = meetingFilenameSlug(title);
    if (!slug) return absolute;
    const target = path.join(dir, `${stamp}-${slug}.md`);
    if (target === absolute) return absolute;
    if (fs.existsSync(target)) return absolute;

    fs.renameSync(absolute, target);
    const sidecarFrom = `${absolute.replace(/\.md$/i, "")}.diagnostics.json`;
    const sidecarTo = `${target.replace(/\.md$/i, "")}.diagnostics.json`;
    if (fs.existsSync(sidecarFrom) && !fs.existsSync(sidecarTo)) fs.renameSync(sidecarFrom, sidecarTo);

    // The session index was written by the stop path a moment ago, pointing at
    // the old name. Repoint it, or meeting history links to a file that no
    // longer exists and the next save re-discovers the note as a stranger.
    repointMeetingHistoryFile(absolute, target, options.root || vaultRoot());
    return target;
  } catch (error) {
    console.error("[postprocess] could not rename meeting note:", error.message);
    return absolute;
  }
}

/** Move a meeting's row in _sessions.json from one path to another. */
function repointMeetingHistoryFile(fromAbsolute, toAbsolute, root) {
  const historyFile = path.join(root, "20_Trabalho", "Reunioes", "_sessions.json");
  if (!fs.existsSync(historyFile)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    const sessions = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.sessions) ? parsed.sessions : []);
    const from = path.relative(root, fromAbsolute).replace(/\\/g, "/");
    const to = path.relative(root, toAbsolute).replace(/\\/g, "/");
    let changed = false;
    for (const session of sessions) {
      if (String(session?.file || "").replace(/\\/g, "/") !== from) continue;
      session.file = to;
      changed = true;
    }
    if (!changed) return false;
    const payload = Array.isArray(parsed) ? sessions : { ...parsed, sessions };
    fs.writeFileSync(historyFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return true;
  } catch (error) {
    console.error("[postprocess] could not repoint meeting history file:", error.message);
    return false;
  }
}

const START = "<!-- even-brain:postprocess:start -->";
const END = "<!-- even-brain:postprocess:end -->";

function vaultRoot() {
  return require("./runtime_paths").vaultRoot();
}

function section(text, heading) {
  const content = String(text || "");
  const headings = [...content.matchAll(/^##\s+(.+?)\s*$/gm)];
  for (let index = 0; index < headings.length; index += 1) {
    const current = headings[index];
    if (!headingMatches(current[1], heading)) continue;
    const start = current.index + current[0].length;
    const end = headings[index + 1]?.index ?? content.length;
    return content.slice(start, end).trim();
  }
  return "";
}

function normalizeHeading(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function headingMatches(actual, expected) {
  const a = normalizeHeading(actual);
  const e = normalizeHeading(expected);
  const actualLower = String(actual || "").toLowerCase();
  if (e.includes("transcricao")) {
    return a === e || (actualLower.includes("transcri") && actualLower.includes("original"));
  }
  if (e.includes("traducao")) {
    return a === e || (actualLower.includes("tradu") && actualLower.includes("pt"));
  }
  return a === e;
}

function firstSentences(text, max = 3) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean || /^\((vazio|empty|sem texto)/i.test(clean)) return "";
  const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [clean];
  return sentences.slice(0, max).join(" ").trim().slice(0, 900);
}

// How much transcript the summariser may read. Comfortably inside the models'
// context; the cap exists to bound cost and latency, not because of a limit.
const SUMMARY_INPUT_BUDGET = Number(process.env.G2_MEETING_SUMMARY_INPUT_CHARS || 24000);

/**
 * Fit a transcript into the summary budget without losing the end of it.
 *
 * A plain `slice(0, budget)` throws away everything after the cut, and in a
 * meeting the decisions, owners and next steps are precisely what happens LAST
 * — so a long meeting was summarised from its opening small talk while its
 * conclusions were invisible.
 *
 * Long transcripts now keep both ends: the opening establishes what the meeting
 * was about, the closing carries what came out of it, and the omission is
 * marked so the model knows the middle is missing rather than assuming the
 * meeting simply jumped.
 */
function transcriptForSummary(text, budget = SUMMARY_INPUT_BUDGET) {
  const clean = String(text || "");
  if (clean.length <= budget) return clean;
  // Weighted to the end, where the conclusions are.
  const headChars = Math.floor(budget * 0.45);
  const tailChars = budget - headChars;
  const head = clean.slice(0, headChars);
  const tail = clean.slice(-tailChars);
  const omitted = clean.length - headChars - tailChars;
  return `${head}\n\n[... ${omitted} caracteres omitidos do meio da reunião ...]\n\n${tail}`;
}

function usefulMeetingText(value) {
  const clean = String(value || "").replace(/\s+/g, " ").trim();
  if (!clean || /^\((vazio|empty|sem texto)/i.test(clean)) return "";
  const normalized = normalizeHeading(clean);
  if (
    normalized.includes("traducao desativada nesta reuniao")
    || normalized.includes("vazio ou reuniao ja no idioma alvo")
    || normalized.includes("translation disabled")
    || normalized.includes("translation off")
  ) return "";
  return clean;
}

function countWords(value) {
  return String(value || "").split(/\s+/).filter(Boolean).length;
}

/**
 * Which text should the summary be built from?
 *
 * This used to return the translation whenever it was non-empty, on the
 * assumption that a Portuguese summary should come from Portuguese text. But
 * translation is opt-in and runs behind the transcript, so it is routinely
 * PARTIAL — on the 2026-08-12 14:36 meeting it held 150 words against 1026 in
 * the original, and the summary was written from 15% of what was said.
 *
 * Preferring the translation is deliberate — the vault is Portuguese, so
 * decisions and actions read better when they are extracted from Portuguese
 * text. That intent is kept. What changes is that the translation must actually
 * BE the meeting: if it covers materially less than the transcript, it is a
 * partial copy and the canonical transcript wins.
 */
const TRANSLATION_COVERAGE_FLOOR = 0.8;

function chooseMeetingSource(transcript, translation) {
  const translated = usefulMeetingText(translation);
  const original = usefulMeetingText(transcript);
  if (!original) return translated ? { text: translated, source: "translation" } : { text: "", source: "empty" };
  if (!translated) return { text: original, source: "transcript" };
  return countWords(translated) >= countWords(original) * TRANSLATION_COVERAGE_FLOOR
    ? { text: translated, source: "translation" }
    : { text: original, source: "transcript" };
}

function meetingDurationSec(metadata) {
  const started = new Date(metadata.started_at || metadata.startedAt || 0).getTime();
  const ended = new Date(metadata.exported_at || metadata.ended_at || metadata.updated_at || 0).getTime();
  if (!Number.isFinite(started) || !Number.isFinite(ended) || started <= 0 || ended <= started) return 0;
  return Math.round((ended - started) / 1000);
}

function qualityMarkdown(quality, sourceKind) {
  const label = { good: "boa", degraded: "degradada", poor: "ruim" }[quality.quality] || quality.quality || "desconhecida";
  const warnings = quality.warnings && quality.warnings.length
    ? quality.warnings.map((warning) => `- ${warning}`).join("\n")
    : "- Nenhum alerta mensuravel.";
  return [
    `Status: ${label}`,
    `Fonte usada no resumo: ${sourceKind}`,
    `Cobertura estimada: ${quality.wordCoverageRatio === null ? "n/a" : Math.round(quality.wordCoverageRatio * 100) + "%"} (${quality.words} palavras em ${quality.durationMinutes}min)`,
    "",
    warnings,
  ].join("\n");
}

function extractExplicitActions(text) {
  const lines = String(text || "").split(/\r?\n|(?<=[.!?])\s+/);
  const actions = [];
  for (const raw of lines) {
    const line = raw.trim().replace(/^[-*]\s+/, "");
    if (!line) continue;
    const explicit = line.match(/^(?:action|acao|ação|todo|tarefa|next step|follow[- ]?up)\s*[:\-]\s*(.+)$/i);
    const assigned = line.match(/^(?:owner|responsavel|responsável)\s+([^:]+)\s*[:\-]\s*(.+)$/i);
    const mustDo = line.match(/^(.{2,40}?)\s+(?:will|vai|deve|precisa)\s+(.{8,180})$/i);
    let title = null;
    let owner = "";
    if (explicit) {
      title = explicit[1].trim();
    } else if (assigned) {
      owner = assigned[1].trim();
      title = assigned[2].trim();
    } else if (mustDo && /(?:enviar|send|prepare|preparar|check|verificar|create|criar|update|atualizar|review|revisar)/i.test(mustDo[2])) {
      owner = mustDo[1].trim();
      title = mustDo[2].trim();
    }
    if (!title) continue;
    title = title.replace(/^["']|["']$/g, "").replace(/\s+/g, " ").slice(0, 180);
    if (title.split(/\s+/).length < 2) continue;
    actions.push({ title, owner });
  }
  const seen = new Set();
  return actions.filter((action) => {
    const key = action.title.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractDecisions(text) {
  const lines = String(text || "").split(/\r?\n|(?<=[.!?])\s+/);
  return lines
    .map((line) => line.trim().replace(/^[-*]\s+/, ""))
    .filter((line) => /^(?:decision|decisao|decisão)\s*[:\-]/i.test(line) || /\b(?:decidimos|decided|agreed|alinhado|ficou decidido)\b/i.test(line))
    .map((line) => line.replace(/^(?:decision|decisao|decisão)\s*[:\-]\s*/i, "").trim())
    .filter(Boolean)
    .slice(0, 10);
}

function timeToMinutes(value) {
  const match = String(value || "").match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function meetingDateTime(metadata, timezone = "Europe/Paris") {
  const raw = metadata.started_at || metadata.exported_at || "";
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  return {
    date: `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`,
    minutes: Number(parts.find((p) => p.type === "hour").value) * 60 + Number(parts.find((p) => p.type === "minute").value),
  };
}

function normalizedTitle(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titleScore(a, b) {
  const left = normalizedTitle(a);
  const right = normalizedTitle(b);
  if (!left || !right || left.includes("sem titulo")) return 0;
  if (left === right) return 10;
  if (left.includes(right) || right.includes(left)) return 6;
  const words = new Set(left.split(" ").filter((word) => word.length > 2));
  return right.split(" ").filter((word) => words.has(word)).length;
}

function matchCalendarEventForMeeting(metadata, options = {}) {
  if (metadata.google_calendar_event_id) return null;
  const data = loadDefaultMeetings(options.calendarFiles);
  if (!data) return null;
  const dt = meetingDateTime(metadata, data.timezone || options.timezone);
  if (!dt) return null;
  const tolerance = options.calendarToleranceMinutes == null ? 20 : Number(options.calendarToleranceMinutes);
  const candidates = (data.meetings || [])
    .filter((meeting) => meeting.date === dt.date)
    .map((meeting) => {
      const start = timeToMinutes(meeting.start_time);
      if (start == null) return null;
      return {
        meeting,
        delta: Math.abs(start - dt.minutes),
        score: titleScore(metadata.title, meeting.title),
      };
    })
    .filter(Boolean)
    .filter((item) => item.delta <= tolerance)
    .sort((a, b) => a.delta - b.delta || b.score - a.score);
  return candidates[0]?.meeting || null;
}

function replacePostprocessBlock(content, block) {
  const wrapped = `${START}\n${block.trim()}\n${END}`;
  const re = new RegExp(`${START}[\\s\\S]*?${END}`);
  if (re.test(content)) return content.replace(re, wrapped);
  return `${content.trimEnd()}\n\n${wrapped}\n`;
}

function updateMeetingFrontmatter(file, patch) {
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const { metadata, body } = parseFrontmatter(raw);
  const updated = {
    ...metadata,
    ...patch,
    updated_at: new Date().toISOString(),
  };
  const content = serializeAction(updated, body);
  fs.writeFileSync(file, content, "utf8");
}

function updateMeetingHistoryTitle(file, title, options = {}) {
  const root = options.root || vaultRoot();
  const historyFile = path.join(root, "20_Trabalho", "Reunioes", "_sessions.json");
  if (!fs.existsSync(historyFile)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    const sessions = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.sessions) ? parsed.sessions : []);
    const relative = path.relative(root, file).replace(/\\/g, "/");
    let changed = false;
    for (const session of sessions) {
      if (String(session?.file || "").replace(/\\/g, "/") !== relative) continue;
      if (session.title !== title) {
        session.title = title;
        session.titleEngine = "ai";
        changed = true;
      }
    }
    if (!changed) return false;
    const payload = Array.isArray(parsed) ? sessions : { ...parsed, sessions };
    const temp = `${historyFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    try {
      fs.renameSync(temp, historyFile);
    } catch {
      fs.writeFileSync(historyFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      try { fs.unlinkSync(temp); } catch {}
    }
    return true;
  } catch (error) {
    console.error("[postprocess] could not update meeting history title:", error.message);
    return false;
  }
}

function applyGeneratedMeetingTitle(file, value, options = {}) {
  const title = normalizeGeneratedMeetingTitle(value);
  if (!title) return "";
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const { metadata, body } = parseFrontmatter(raw);
  const nextBody = /^#(?!#)\s+.+$/m.test(body)
    ? body.replace(/^#(?!#)\s+.+$/m, `# ${title}`)
    : `# ${title}\n\n${body.trimStart()}`;
  const updated = serializeAction({
    ...metadata,
    title,
    even_brain_title_engine: "ai",
    even_brain_title_generated_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }, nextBody);
  fs.writeFileSync(file, updated, "utf8");
  updateMeetingHistoryTitle(file, title, options);
  return title;
}

// Guards against two concurrent post-process runs on the SAME note (e.g. a stop
// that fires-and-forgets plus a manual /v1/meeting/reprocess). Without this,
// both runs would create duplicate vault actions and Todoist tasks, since action
// creation is not idempotent. Keyed by the resolved absolute path.
const inFlight = new Set();

async function processMeetingFile(file, options = {}) {
  const root = options.root || vaultRoot();
  // `absolute` can move: once the AI names the meeting, the note is renamed to
  // match. `inFlightKey` is pinned to the path we were CALLED with, so the
  // concurrency guard still releases the right entry afterwards.
  let absolute = path.isAbsolute(file) ? file : path.join(root, file);
  const inFlightKey = absolute;
  if (inFlight.has(inFlightKey)) {
    return { processed: false, reason: "in_flight", file: absolute, actions: [] };
  }
  inFlight.add(inFlightKey);
  let placeholderWritten = false;
  let sourceTextRef = "";
  try {
  const raw = fs.readFileSync(absolute, "utf8").replace(/^\uFEFF/, "");
  const { metadata, body } = parseFrontmatter(raw);
  if (metadata.even_brain_processed === true && !options.force) {
    return { processed: false, reason: "already_processed", file: absolute, actions: [] };
  }

  const transcript = section(body, "Transcrição original") || section(body, "Transcricao original");
  const translation = section(body, "Tradução (PT-BR)") || section(body, "Traducao (PT-BR)");
  const source = chooseMeetingSource(transcript, translation);
  const sourceText = source.text;
  sourceTextRef = sourceText;
  const quality = transcriptHygiene.assessTranscriptQuality(sourceText, {
    durationSec: meetingDurationSec(metadata),
  });

  // Immediately mark the note as "processing" and drop a placeholder summary so a
  // viewer opening the note right after save sees that the AI is still working,
  // instead of a stale/empty section. Only when there is text worth summarizing.
  if (sourceText && !options.skipPlaceholder) {
    try {
      const placeholder = replacePostprocessBlock(raw, [
        "## Even Brain", "", "### Resumo", "", PROCESSING_PLACEHOLDER, "",
      ].join("\n"));
      fs.writeFileSync(absolute, placeholder, "utf8");
      updateMeetingFrontmatter(absolute, { even_brain_processing: true });
      placeholderWritten = true;
    } catch (error) {
      console.error("[postprocess] could not write processing placeholder:", error.message);
    }
  }

  // Real AI summary + decisions (GLM primary → fallbacks); fall back to the
  // deterministic first-sentences summary + regex decisions when unavailable.
  // options.skipAi forces the deterministic path (used by unit tests so they
  // never hit the network).
  const ai = options.aiResult !== undefined
    ? options.aiResult
    : (options.skipAi ? null : await generateAiSummary(sourceText));
  const generatedTitle = normalizeGeneratedMeetingTitle(ai?.title);

  // Name the file after the meeting, before anything records its path.
  //
  // The note is created at export time, when the only thing available is the
  // first words of the transcript — so a hallucinated opening line named the
  // file while the correct title sat in the frontmatter beside it. The subject
  // is only knowable once the whole transcript exists, which is here.
  //
  // Gated on `allowRename`, passed only by the stop path for a meeting that has
  // just finished. A reprocess of an OLDER note must never rename it: its action
  // notes in 80_Acoes already carry the old name in a [[wikilink]] and in three
  // *_meeting* fields, and moving the file would break all of them.
  if (options.allowRename && generatedTitle) {
    absolute = renameMeetingNoteToTitle(absolute, generatedTitle, { root });
  }
  const summary = (ai && ai.summary)
    || firstSentences(sourceText, 4)
    || "Resumo indisponivel: nenhum texto transcrito foi salvo. Verifique o diagnostico da captura nesta nota.";
  const decisions = (ai && ai.decisions && ai.decisions.length)
    ? ai.decisions
    : extractDecisions(sourceText);
  // Merge AI-extracted action items (title/owner/due) with the regex pass,
  // deduplicated by normalized title. AI items come first (richer metadata).
  const actionCandidates = [];
  const seenActionTitles = new Set();
  for (const item of [...(ai?.actionItems || []), ...extractExplicitActions(sourceText)]) {
    const key = normalizedTitle(item.title);
    if (!key || seenActionTitles.has(key)) continue;
    seenActionTitles.add(key);
    actionCandidates.push(item);
  }
  const calendarEvent = matchCalendarEventForMeeting(metadata, options);
  const googleCalendarEventId = metadata.google_calendar_event_id || calendarEvent?.google_calendar_event_id || "";
  const meetingRel = path.relative(root, absolute).replace(/\\/g, "/");
  const createdActions = [];

  for (const candidate of actionCandidates) {
    const action = createAction({
      title: candidate.title,
      owner: candidate.owner,
      due: candidate.due || "",
      project: metadata.project || "",
      source: "meeting",
      source_meeting: meetingRel,
      google_calendar_event_id: googleCalendarEventId,
      tags: ["meeting", "todoist"],
      notes: [
        `Origem: [[${path.basename(absolute, ".md")}]]`,
        candidate.owner ? `Responsavel inferido: ${candidate.owner}` : "",
        "",
        candidate.title,
      ].filter(Boolean).join("\n"),
    }, { root });
    const todoist = await syncActionFileToTodoist(action.file, { ...options, root }).catch((error) => ({
      synced: false,
      reason: error.code || "error",
      error: error.message,
    }));
    createdActions.push({ ...action, todoist });
  }

  const block = [
    "## Even Brain",
    "",
    `Processado em: ${new Date().toISOString()}`,
    "",
    "### Resumo",
    "",
    quality.quality !== "good"
      ? [
        "SUMMARY QUALITY: DEGRADED",
        "",
        "A transcricao parece incompleta ou fraca. O resumo abaixo usa apenas o que foi capturado.",
        "",
        summary,
      ].join("\n")
      : summary,
    "",
    "### Qualidade da Transcricao",
    "",
    qualityMarkdown(quality, source.source),
    "",
    "### Evento",
    "",
    calendarEvent
      ? `- ${calendarEvent.start_time} - ${calendarEvent.end_time}: ${calendarEvent.title}${calendarEvent.html_link ? ` (${calendarEvent.html_link})` : ""}`
      : "- Nenhum evento de calendario vinculado automaticamente.",
    "",
    "### Decisoes",
    "",
    decisions.length ? decisions.map((item) => `- ${item}`).join("\n") : "- Nenhuma decisao explicita detectada.",
    "",
    "### Acoes Extraidas",
    "",
    createdActions.length
      ? createdActions.map((action) => {
        const rel = action.relativePath || path.relative(root, action.file).replace(/\\/g, "/");
        const todoist = action.todoist?.synced ? ` Todoist: ${action.todoist.task?.id || action.metadata.todoist_task_id}.` : " Todoist: pendente.";
        const ownerDue = [action.metadata.owner, action.metadata.due].filter(Boolean).join(", ");
        return `- [[${rel.replace(/\.md$/, "")}]] - ${action.metadata.title}${ownerDue ? ` (${ownerDue})` : ""}.${todoist}`;
      }).join("\n")
      : "- Nenhuma acao explicita detectada.",
    "",
    "### Riscos, Blockers e Dependencias",
    "",
    (ai?.risks?.length) ? ai.risks.map((item) => `- ${item}`).join("\n") : "- Nenhum risco ou blocker detectado.",
    "",
    "### Open Questions",
    "",
    (ai?.openQuestions?.length) ? ai.openQuestions.map((item) => `- ${item}`).join("\n") : "- Nenhuma pergunta em aberto detectada.",
    "",
    "### Requirements",
    "",
    "**Business:**",
    (ai?.businessRequirements?.length) ? ai.businessRequirements.map((item) => `- ${item}`).join("\n") : "- Nenhum requisito de negocio detectado.",
    "",
    "**Technical:**",
    (ai?.technicalRequirements?.length) ? ai.technicalRequirements.map((item) => `- ${item}`).join("\n") : "- Nenhum requisito tecnico detectado.",
    "",
    "### Next Steps",
    "",
    (ai?.nextSteps?.length) ? ai.nextSteps.map((item) => `- ${item}`).join("\n") : "- Nenhum proximo passo combinado detectado.",
    "",
    "### Mudancas de Escopo / Impacto",
    "",
    (ai?.scopeChanges?.length) ? ai.scopeChanges.map((item) => `- ${item}`).join("\n") : "- Nenhuma mudanca de escopo detectada.",
    "",
    "### Follow-up Email (draft)",
    "",
    ai?.followupEmail ? ["```", ai.followupEmail, "```"].join("\n") : "- Sem follow-up sugerido para esta reuniao.",
    "",
  ].join("\n");

  // Re-read fresh (the placeholder pass above may have rewritten the block) so
  // the final replace operates on current content, not the pre-placeholder copy.
  const current = fs.readFileSync(absolute, "utf8").replace(/^﻿/, "");
  const merged = replacePostprocessBlock(current, block);
  fs.writeFileSync(absolute, merged, "utf8");
  updateMeetingFrontmatter(absolute, {
    even_brain_processed: true,
    even_brain_processing: false,
    even_brain_processed_at: new Date().toISOString(),
    even_brain_action_count: createdActions.length,
    even_brain_summary_engine: ai && ai.summary ? "ai" : "fallback",
    even_brain_title_engine: generatedTitle ? "ai" : "fallback",
    // One line saying what the meeting was about. The file name is deliberately
    // short, so this is what makes a note recognisable in an Obsidian preview or
    // a search result without opening it.
    //
    // Only from a real AI summary. The deterministic fallback is the transcript's
    // own first sentences, which on 2026-09-17 — with all three LLM providers out
    // of credit — produced the description
    //   "[00:04]** AI. **[00:06]** We should. By the way. It was."
    // A description that is raw transcript noise is worse than no description,
    // because it occupies the one line a reader scans.
    description: (ai && ai.summary) ? meetingDescription(summary) : "",
    even_brain_summary_source: source.source,
    even_brain_transcript_quality: quality.quality,
    google_calendar_event_id: googleCalendarEventId,
    google_calendar_link: metadata.google_calendar_link || calendarEvent?.html_link || "",
    google_meet_link: metadata.google_meet_link || calendarEvent?.conference_link || "",
  });
  if (generatedTitle) applyGeneratedMeetingTitle(absolute, generatedTitle, { root });

  return {
    processed: true,
    file: absolute,
    title: generatedTitle || String(metadata.title || "").trim(),
    summary,
    decisions,
    ba: ai ? {
      risks: ai.risks || [],
      openQuestions: ai.openQuestions || [],
      businessRequirements: ai.businessRequirements || [],
      technicalRequirements: ai.technicalRequirements || [],
      nextSteps: ai.nextSteps || [],
      scopeChanges: ai.scopeChanges || [],
      followupEmail: ai.followupEmail || "",
    } : null,
    quality,
    source: source.source,
    calendarEvent,
    actions: createdActions,
  };
  } catch (error) {
    // If we failed AFTER writing the "processing" placeholder, the note would be
    // stuck showing "⏳ processando" with even_brain_processing:true forever.
    // Best-effort: clear the flag and leave the deterministic fallback summary.
    if (placeholderWritten) {
      try {
        const cur = fs.readFileSync(absolute, "utf8").replace(/^﻿/, "");
        const fb = replacePostprocessBlock(cur, [
          "## Even Brain", "", "### Resumo", "",
          firstSentences(sourceTextRef, 4) || "Resumo indisponivel: falha no processamento. Reprocess a nota.", "",
        ].join("\n"));
        fs.writeFileSync(absolute, fb, "utf8");
        updateMeetingFrontmatter(absolute, {
          even_brain_processing: false,
          even_brain_processed: true,
          even_brain_summary_engine: "fallback",
        });
      } catch (cleanupError) {
        console.error("[postprocess] cleanup after failure also failed:", cleanupError.message);
      }
    }
    throw error;
  } finally {
    inFlight.delete(inFlightKey);
  }
}

function findUnprocessedMeetingFiles(options = {}) {
  const root = options.root || vaultRoot();
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".md"))
    .map((name) => path.join(dir, name))
    .filter((file) => {
      const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const { metadata } = parseFrontmatter(raw);
      return options.force || metadata.even_brain_processed !== true;
    });
}

async function processPendingMeetings(options = {}) {
  const files = findUnprocessedMeetingFiles(options);
  const results = [];
  for (const file of files) {
    results.push(await processMeetingFile(file, options).catch((error) => ({
      processed: false,
      file,
      reason: "error",
      error: error.message,
      actions: [],
    })));
  }
  return results;
}

async function runCli(argv) {
  const [command, target] = argv.slice(2);
  if (command === "process" && target) {
    console.log(JSON.stringify(await processMeetingFile(target), null, 2));
    return;
  }
  if (command === "pending") {
    console.log(JSON.stringify(await processPendingMeetings(), null, 2));
    return;
  }
  console.error("Usage: meeting_postprocess.js process <meeting-file>|pending");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv).catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = {
  applyGeneratedMeetingTitle,
  chooseMeetingSource,
  transcriptForSummary,
  generateAiMeetingTitle,
  generateAiSummary,
  extractDecisions,
  extractExplicitActions,
  findUnprocessedMeetingFiles,
  matchCalendarEventForMeeting,
  normalizeGeneratedMeetingTitle,
  // The file name and the one-line description are what make a meeting findable
  // a month later, so both are exported for their regression suite.
  meetingFilenameSlug,
  meetingDescription,
  renameMeetingNoteToTitle,
  processMeetingFile,
  processPendingMeetings,
  section,
};

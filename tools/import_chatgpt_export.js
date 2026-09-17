const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const VAULT_ROOT = require("./runtime_paths").vaultRoot();
const DEFAULT_SOURCE_DIR = path.join(VAULT_ROOT, "raw", "chat gpt export 2026");
const OUT_ROOT = path.join(VAULT_ROOT, "90_Imports", "ChatGPT");
const PROCESSED_DIR = path.join(OUT_ROOT, "processed");
const STATE_FILE = path.join(OUT_ROOT, "chatgpt-import-state.json");
const MANIFEST_FILE = path.join(OUT_ROOT, "chatgpt-import-manifest.md");
const MAX_TRANSCRIPT_CHARS = 12000;

function argValue(args, name, fallback = null) {
  const index = args.indexOf(name);
  return index >= 0 && index < args.length - 1 ? args[index + 1] : fallback;
}

function slugify(value, max = 92) {
  return String(value || "chatgpt-conversation")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max) || "chatgpt-conversation";
}

function yamlString(value) {
  return `"${String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    return { version: 1, generated_at: null, source_dir: null, conversations: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!parsed.conversations) parsed.conversations = {};
    return parsed;
  } catch {
    return { version: 1, generated_at: null, source_dir: null, conversations: {} };
  }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, "utf8");
  fs.renameSync(temp, file);
}

function textFromContent(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textFromContent).filter(Boolean).join("\n");
  if (content.parts) return content.parts.map(textFromContent).filter(Boolean).join("\n");
  if (content.text) return String(content.text);
  if (content.result) return textFromContent(content.result);
  return "";
}

function parseConversation(conversation, index) {
  const mapping = conversation.mapping || {};
  const messages = Object.values(mapping)
    .map((node) => node && node.message)
    .filter(Boolean)
    .map((message) => ({
      id: message.id || "",
      role: message.author?.role || "unknown",
      text: textFromContent(message.content).trim(),
      created_at: message.create_time || 0,
      status: message.status || "",
      model: message.metadata?.model_slug || message.metadata?.default_model_slug || "",
    }))
    .filter((message) => message.text)
    .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));

  return {
    id: conversation.id || conversation.conversation_id || `chatgpt-${index}`,
    title: conversation.title || `ChatGPT conversation ${index + 1}`,
    create_time: conversation.create_time || "",
    update_time: conversation.update_time || "",
    messages,
    raw: conversation,
  };
}

const TOPIC_RULES = [
  ["Checkout", "trabalho", ["checkout", "3ds", "payment", "pay by link", "wallet", "pci", "cybersource", "adyen", "stripe", "ingenico", "examplerisk", "card-on-file", "mop"]],
  ["Atlas", "trabalho", ["atlas", "fx box", "atlas", "forex", "dcc", "mcp offer", "merchant rate", "trading model"]],
  ["Even G2", "projetos", ["even g2", "hey even", "notebooklm", "obsidian", "vault", "segundo cerebro", "segundo cérebro", "knowledge vault"]],
  ["Carreira", "pessoal", ["cv", "resume", "linkedin", "vaga", "entrevista", "job", "career", "business analyst", "product owner", "product manager", "candidatura"]],
  ["YouTube", "projetos", ["youtube", "roteiro", "script", "shorts", "canal", "narrativa", "historia francesa", "milliardaire", "example claire"]],
  ["Treinos", "pessoal", ["treino", "workout", "academia", "musculacao", "musculação", "nutricao", "nutrição", "corrida"]],
  ["Administrativo", "pessoal", ["urssaf", "impot", "impôt", "imposto", "caf", "klanik", "pennylane", "siret", "siren", "tva", "aluguel", "loyer", "creche"]],
  ["Familia", "pessoal", ["primary", "primary user", "secondary", "secondary", "family", "family", "familia", "família", "baby", "bebe", "bebê"]],
];

function inferTopic(conversation) {
  const sample = [conversation.title, ...conversation.messages.slice(0, 8).map((m) => m.text.slice(0, 1200))]
    .join("\n")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  for (const [topic, domain, terms] of TOPIC_RULES) {
    if (terms.some((term) => sample.includes(term.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()))) {
      return { topic_project: topic, domain };
    }
  }
  return { topic_project: "ChatGPT Import", domain: "pessoal" };
}

function guessLanguage(conversation) {
  const text = [conversation.title, ...conversation.messages.slice(0, 4).map((m) => m.text.slice(0, 800))].join(" ");
  if (/[ãõçéáíóúâêôà]/i.test(text)) return "pt";
  if (/\b(the|and|with|from|for|meeting|job|payment|please)\b/i.test(text)) return "en";
  if (/\b(le|la|les|avec|pour|bonjour|merci|france)\b/i.test(text)) return "fr";
  return "unknown";
}

function candidateLines(messages, expression, max = 8) {
  const found = [];
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const sentences = messages[messageIndex].text.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      expression.lastIndex = 0;
      if (expression.test(sentence) && sentence.length >= 16) {
        found.push(`[msg ${messageIndex + 1}] ${sentence.slice(0, 500)}`);
        if (found.length >= max) return found;
      }
    }
  }
  return found;
}

function buildTranscript(messages, limit = MAX_TRANSCRIPT_CHARS) {
  const roleLabel = { user: "Usuario", assistant: "ChatGPT", system: "Sistema", tool: "Tool" };
  const lines = [];
  let total = 0;
  for (const message of messages) {
    const text = message.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const line = `**${roleLabel[message.role] || message.role}:** ${text}`;
    if (total + line.length > limit) {
      const remaining = Math.max(0, limit - total);
      if (remaining > 80) lines.push(`${line.slice(0, remaining)}...`);
      lines.push("");
      lines.push("> _Transcricao truncada. A fonte completa permanece preservada no export bruto._");
      break;
    }
    lines.push(line);
    lines.push("");
    total += line.length;
  }
  return lines.join("\n").trim();
}

function draftNote(conversation, sourceDir, sourceFile, sourceHash) {
  const inferred = inferTopic(conversation);
  const language = guessLanguage(conversation);
  const decisions = candidateLines(conversation.messages, /\b(decidi|decidido|decisao|decisão|ficou definido|vamos usar|escolh|decision|decided)\b/i);
  const actions = candidateLines(conversation.messages, /\b(todo|acao|ação|proximo|próximo|follow[- ]?up|fazer|implementar|enviar|marcar|comprar|resolver)\b/i);
  const commitments = candidateLines(conversation.messages, /\b(prometi|compromisso|vou|preciso|devo|by tomorrow|ate amanha|até amanhã|deadline)\b/i);
  const preferences = candidateLines(conversation.messages, /\b(prefiro|preferencia|preferência|gosto|nao gosto|não gosto|quero que|estilo|tom|formato)\b/i);
  const model = conversation.messages.map((m) => m.model).find(Boolean) || "";
  const sourceRelative = path.relative(VAULT_ROOT, path.join(sourceDir, sourceFile)).replace(/\\/g, "/");

  const section = (title, values) => [
    `## ${title}`,
    "",
    ...(values.length ? values.map((value) => `- ${value}`) : ["- Nenhum candidato detectado automaticamente."]),
    "",
  ];

  return [
    "---",
    `title: ${yamlString(conversation.title)}`,
    `original_title: ${yamlString(conversation.title)}`,
    `domain: ${inferred.domain}`,
    "type: conversa_processada",
    `project: "ChatGPT_Processed"`,
    `topic_project: ${yamlString(inferred.topic_project)}`,
    `source: "ChatGPT export"`,
    `source_id: ${yamlString(conversation.id)}`,
    `source_hash: ${yamlString(sourceHash)}`,
    `source_file: ${yamlString(sourceRelative)}`,
    `created_at: ${yamlString(conversation.create_time)}`,
    `updated_at: ${yamlString(conversation.update_time)}`,
    `imported_at: ${new Date().toISOString()}`,
    `language: ${language}`,
    `model: ${yamlString(model)}`,
    `message_count: ${conversation.messages.length}`,
    "reviewed: false",
    "status: rascunho",
    `tags: [import, chatgpt, auto-import, ${slugify(inferred.topic_project, 32).toLowerCase()}]`,
    "related: []",
    "---",
    "",
    `# ${conversation.title}`,
    "",
    "> Conversa normalizada a partir do export do ChatGPT. Material de staging: preservar, revisar e promover apenas o que for confiavel.",
    "",
    "## Contexto de importacao",
    "",
    `- Topico inferido: ${inferred.topic_project}`,
    `- Arquivo fonte: ${sourceRelative}`,
    `- Mensagens com texto: ${conversation.messages.length}`,
    `- Idioma detectado: ${language}`,
    "",
    ...section("Decisoes candidatas", decisions),
    ...section("Compromissos candidatos", commitments),
    ...section("Preferencias candidatas", preferences),
    ...section("Acoes candidatas", actions),
    "## Transcricao normalizada",
    "",
    buildTranscript(conversation.messages) || "_Conversa sem texto utilizavel._",
    "",
    "## Revisao",
    "",
    "- [ ] Confirmar se ha conhecimento reutilizavel.",
    "- [ ] Extrair fatos atomicos para a pasta correta.",
    "- [ ] Remover/ignorar ficcao, teste, ruido ou conteudo sensivel.",
    "- [ ] Promover apenas depois de revisar fonte e contexto.",
    "",
  ].join("\n");
}

function discoverSourceFiles(sourceDir) {
  return fs.readdirSync(sourceDir)
    .filter((file) => /^conversations-\d+\.json$/i.test(file))
    .sort();
}

function writeManifest(report, errors) {
  const lines = [
    "# ChatGPT Import Manifest",
    "",
    `- Import date: ${new Date().toISOString()}`,
    `- Source folder: ${report.source_dir}`,
    `- Raw export preserved: yes`,
    `- Conversation shards: ${report.source_files.length}`,
    `- Conversations detected: ${report.total_conversations}`,
    `- Imported or updated in last run: ${report.imported}`,
    `- Skipped duplicates in last run: ${report.skipped}`,
    `- Empty/skipped conversations: ${report.empty}`,
    `- Processed folder: ${path.relative(VAULT_ROOT, PROCESSED_DIR).replace(/\\/g, "/")}`,
    "",
    "## Source Files",
    "",
    ...report.source_files.map((item) => `- ${item.file}: ${item.conversations} conversations, ${item.size_bytes} bytes`),
    "",
    "## Detected Languages",
    "",
    ...Object.entries(report.languages).sort((a, b) => b[1] - a[1]).map(([name, count]) => `- ${name}: ${count}`),
    "",
    "## Detected Main Themes",
    "",
    ...Object.entries(report.topics).sort((a, b) => b[1] - a[1]).map(([name, count]) => `- ${name}: ${count}`),
    "",
    "## Parsing Status",
    "",
  ];
  if (!errors.length) lines.push("- OK: all JSON shards parsed.");
  if (errors.length) {
    lines.push(...errors.map((error) => `- ERROR: ${error.file}: ${error.message}`));
  }
  lines.push("", "## Safety Notes", "", "- Raw ChatGPT export is not modified.", "- Processed notes are drafts (`reviewed:false`, `status:rascunho`).", "- NotebookLM should sync this project only after dry-run review.", "");
  atomicWrite(MANIFEST_FILE, lines.join("\n"));
}

function aggregateState(state) {
  const topics = {};
  const languages = {};
  for (const entry of Object.values(state.conversations || {})) {
    if (entry.topic_project) topics[entry.topic_project] = (topics[entry.topic_project] || 0) + 1;
    if (entry.language) languages[entry.language] = (languages[entry.language] || 0) + 1;
  }
  return { topics, languages };
}

function main() {
  const args = process.argv.slice(2);
  const sourceDir = path.resolve(argValue(args, "--source", DEFAULT_SOURCE_DIR));
  const apply = args.includes("--apply");
  const limit = Number(argValue(args, "--limit", "0")) || 0;

  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Source folder not found: ${sourceDir}`);
  }

  const sourceFiles = discoverSourceFiles(sourceDir);
  const state = loadState();
  const report = {
    mode: apply ? "apply" : "dry-run",
    source_dir: sourceDir,
    source_files: [],
    total_conversations: 0,
    imported: 0,
    skipped: 0,
    empty: 0,
    topics: {},
    languages: {},
    output_dir: PROCESSED_DIR,
    sample_outputs: [],
  };
  const errors = [];
  let globalIndex = 0;

  for (const sourceFile of sourceFiles) {
    const filePath = path.join(sourceDir, sourceFile);
    let conversations;
    try {
      const data = readJson(filePath);
      conversations = Array.isArray(data) ? data : data.conversations || [];
    } catch (error) {
      errors.push({ file: sourceFile, message: error.message });
      continue;
    }
    report.source_files.push({ file: sourceFile, conversations: conversations.length, size_bytes: fs.statSync(filePath).size });

    for (const rawConversation of conversations) {
      if (limit && report.total_conversations >= limit) break;
      const conversation = parseConversation(rawConversation, globalIndex);
      globalIndex += 1;
      report.total_conversations += 1;
      if (!conversation.messages.length) {
        report.empty += 1;
        continue;
      }
      const serialized = JSON.stringify(rawConversation);
      const hash = sha256(serialized);
      const existing = state.conversations[conversation.id];
      if (existing && existing.hash === hash && existing.output_file && fs.existsSync(path.join(VAULT_ROOT, existing.output_file))) {
        report.skipped += 1;
        continue;
      }
      const inferred = inferTopic(conversation);
      const language = guessLanguage(conversation);
      report.topics[inferred.topic_project] = (report.topics[inferred.topic_project] || 0) + 1;
      report.languages[language] = (report.languages[language] || 0) + 1;
      const outputName = `${slugify(inferred.topic_project, 28)}-${slugify(conversation.title, 72)}-${conversation.id.slice(0, 8)}.md`;
      const outputPath = path.join(PROCESSED_DIR, outputName);
      const outputRelative = path.relative(VAULT_ROOT, outputPath).replace(/\\/g, "/");
      report.imported += 1;
      if (report.sample_outputs.length < 12) report.sample_outputs.push(outputRelative);
      if (apply) {
        fs.mkdirSync(PROCESSED_DIR, { recursive: true });
        atomicWrite(outputPath, draftNote(conversation, sourceDir, sourceFile, hash));
        state.conversations[conversation.id] = {
          hash,
          title: conversation.title,
          source_file: sourceFile,
          output_file: outputRelative,
          topic_project: inferred.topic_project,
          language,
          imported_at: new Date().toISOString(),
          message_count: conversation.messages.length,
        };
      }
    }
  }

  if (apply) {
    state.generated_at = new Date().toISOString();
    state.source_dir = sourceDir;
    atomicWrite(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
    const aggregate = aggregateState(state);
    if (!Object.keys(report.topics).length) report.topics = aggregate.topics;
    if (!Object.keys(report.languages).length) report.languages = aggregate.languages;
    writeManifest(report, errors);
  }

  console.log(JSON.stringify(report, null, 2));
  if (errors.length) {
    console.error(JSON.stringify({ errors }, null, 2));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { parseConversation, inferTopic, guessLanguage, buildTranscript };

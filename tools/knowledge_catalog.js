const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

function vaultPath() {
  return require("./runtime_paths").vaultRoot();
}

function catalogPath() {
  return process.env.G2_KNOWLEDGE_CATALOG?.trim() || path.join(vaultPath(), "99_Config", "knowledge-catalog.sqlite");
}

function normalize(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

const expansions = new Map([
  ["pagamento", "payment"], ["cartao", "card"], ["carteira", "wallet"],
  ["cliente", "customer"], ["teste", "test"], ["producao", "production"],
  ["implantacao", "deployment"], ["erro", "error"], ["falha", "failure"],
  ["arquitetura", "architecture"], ["integracao", "integration"], ["cambio", "currency exchange"],
  ["margem", "margin"], ["incorreta", "incorrect"], ["incorreto", "incorrect"],
  ["investigar", "investigate investigation"], ["ativacao", "activation"], ["implantacao", "deployment"],
]);

function ftsQuery(query) {
  const words = normalize(query).match(/[\p{L}\p{N}_-]{2,}/gu) || [];
  const ignored = new Set([
    "buscar", "procure", "vault", "sobre", "quero", "saber", "qual", "quais", "como", "meu", "minha", "meus", "minhas",
    "nas", "nos", "das", "dos", "para", "pra", "pro", "projeto", "quanto", "quanta", "quantos", "quantas", "vez",
    "vezes", "vou", "vai", "vamos", "ja", "já", "ainda", "tambem", "também", "dia", "dias", "semana", "semanas",
    "mes", "mês", "ano", "anos", "tem", "tenho", "ter", "eu", "voce", "você",
  ]);
  const terms = [];
  for (const word of words) {
    if (ignored.has(word)) continue;
    terms.push(word);
    if (expansions.has(word)) terms.push(...expansions.get(word).split(" "));
  }
  return [...new Set(terms)].slice(0, 12).map((term) => `"${term.replace(/"/g, "")}"*`).join(" OR ");
}

function inferProject(query) {
  const text = normalize(query);
  if (text.includes("atlas") || text.includes("fx box") || text.includes("atlas")) return "Atlas";
  if (text.includes("checkout") || text.includes("check out")) return "Checkout";
  return null;
}

function searchCatalog(query, options = {}) {
  const file = options.db || catalogPath();
  if (!fs.existsSync(file)) return [];
  const expression = ftsQuery(query);
  if (!expression) return [];
  const project = options.project || inferProject(query);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const sql = `
      SELECT d.project, d.title, d.source_path, d.source_type, c.page, c.heading,
             snippet(chunks_fts, 4, '', '', ' … ', 28) AS snippet,
             bm25(chunks_fts, 8.0, 5.0, 2.0, 1.0) AS rank
      FROM chunks_fts
      JOIN chunks c ON c.id = CAST(chunks_fts.chunk_id AS INTEGER)
      JOIN documents d ON d.id = c.document_id
      WHERE chunks_fts MATCH ? ${project ? "AND d.project = ?" : ""}
      ORDER BY rank
      LIMIT ?`;
    const wanted = options.limit || 5;
    const candidateLimit = Math.max(30, wanted * 10);
    const params = project ? [expression, project, candidateLimit] : [expression, candidateLimit];
    const queryTerms = (normalize(query).match(/[\p{L}\p{N}_-]{3,}/gu) || [])
      .filter((term) => !["checkout", "atlas", "atlas", "projeto", "como", "sobre"].includes(term));
    const candidates = db.prepare(sql).all(...params).map((row) => {
      const title = normalize(row.title);
      const heading = normalize(row.heading);
      const snippet = normalize(row.snippet);
      let relevance = -Number(row.rank);
      for (const term of queryTerms) {
        const expanded = [term, ...(expansions.get(term)?.split(" ") || [])];
        if (expanded.some((item) => title.includes(item))) relevance += 20;
        if (expanded.some((item) => heading.includes(item))) relevance += 6;
        if (expanded.some((item) => snippet.includes(item))) relevance += 3;
      }
      if ((String(row.snippet).match(/•/g) || []).length >= 2) relevance -= 12;
      if (String(row.snippet).includes("........")) relevance -= 12;
      if (/\b(home|summary|table of contents)\b/i.test(row.title)) relevance -= 6;
      return { ...row, rank: Number(row.rank), relevance };
    }).sort((a, b) => b.relevance - a.relevance || a.rank - b.rank);
    const selected = [];
    const htmlSources = new Set();
    for (const candidate of candidates) {
      if (candidate.source_type === "confluence-html" && htmlSources.has(candidate.source_path)) continue;
      if (candidate.source_type === "confluence-html") htmlSources.add(candidate.source_path);
      selected.push(candidate);
      if (selected.length >= wanted) break;
    }
    return selected;
  } finally {
    db.close();
  }
}

function answerCatalogQuestion(query, options = {}) {
  const detailed = options.detailed === true || /\b(detalhad\w*|complet\w*|todas? as fontes|mais fontes)\b/i.test(normalize(query));
  const results = searchCatalog(query, { ...options, limit: options.limit || (detailed ? 5 : 1) });
  if (!results.length) return null;
  return ["Fontes encontradas:", ...results.map((result, index) => {
    const page = result.page ? `, p. ${result.page}` : "";
    const snippet = detailed ? result.snippet : String(result.snippet).slice(0, 260).trim();
    return `${index + 1}. [${result.project}] ${result.title}${page}\n${snippet}\nFonte: ${result.source_path}`;
  })].join("\n");
}

module.exports = { answerCatalogQuestion, catalogPath, ftsQuery, inferProject, searchCatalog };

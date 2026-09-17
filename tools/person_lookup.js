const fs = require("fs");
const path = require("path");

const PEOPLE_DIR = require("./runtime_paths").vaultPath("40_Pessoas");

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function frontmatterValue(frontmatter, key) {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "mi"));
  return match ? match[1].trim().replace(/^['"]|['"]$/g, "") : "";
}

function parseList(value) {
  const raw = String(value || "").trim();
  if (!raw.startsWith("[") || !raw.endsWith("]")) return [];
  return raw.slice(1, -1).split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
}

function cleanWikiLinks(value) {
  return String(value || "")
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function firstParagraph(body) {
  const paragraphs = String(body || "").split(/\r?\n\s*\r?\n/);
  return cleanWikiLinks(paragraphs.find((part) => {
    const text = part.trim();
    return text && !text.startsWith("#") && !text.startsWith("-") && !text.startsWith("|");
  }) || "");
}

function loadCanonicalPeople(peopleDir = PEOPLE_DIR) {
  if (!fs.existsSync(peopleDir)) return [];
  return fs.readdirSync(peopleDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => {
      const fullPath = path.join(peopleDir, entry.name);
      const content = fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "");
      const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n([\s\S]*)$/);
      if (!match) return null;
      const frontmatter = match[1];
      if (normalize(frontmatterValue(frontmatter, "reviewed")) !== "true") return null;
      if (normalize(frontmatterValue(frontmatter, "status")) !== "canonico") return null;
      if (normalize(frontmatterValue(frontmatter, "type")) !== "entidade") return null;
      const title = frontmatterValue(frontmatter, "title") || entry.name.replace(/\.md$/i, "");
      const aliases = [title, ...parseList(frontmatterValue(frontmatter, "aliases"))];
      return {
        title,
        aliases: [...new Set(aliases.filter(Boolean))],
        summary: cleanWikiLinks(frontmatterValue(frontmatter, "summary")) || firstParagraph(match[2]),
        ref: `40_Pessoas/${entry.name}`,
      };
    })
    .filter(Boolean);
}

function includesAlias(question, alias) {
  const q = ` ${normalize(question)} `;
  const a = normalize(alias);
  return a.length >= 3 && q.includes(` ${a} `);
}

function answerPersonQuestion(question, options = {}) {
  const normalizedQuestion = normalize(question);
  if (!/(^|\b)(quem( que)? (e|eh|sao)|who (is|are)|fale sobre|me fale sobre)\b/.test(normalizedQuestion)) return null;

  const people = loadCanonicalPeople(options.peopleDir);
  const matches = people.filter((person) => person.aliases.some((alias) => includesAlias(question, alias)));
  if (!matches.length) return null;

  const answerLines = matches.map((person) => `${person.title}: ${person.summary}`);
  const sourceLines = matches.map((person) => `- ${person.ref}`);
  return {
    answer: `${answerLines.join("\n")}\n\nFontes:\n${sourceLines.join("\n")}`,
    shortAnswer: answerLines.join("\n"),
    sources: matches.map((person) => ({ title: person.title, ref: person.ref, origin: "vault", canonical: true })),
  };
}

module.exports = { answerPersonQuestion, loadCanonicalPeople, normalize };

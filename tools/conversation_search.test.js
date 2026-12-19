const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const search = require("./conversation_search");

// Hermetic: temp provider folders, never the real 90_Imports.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "conv-search-"));
const PROVIDERS = {
  chatgpt: { label: "ChatGPT", base_dir: path.join(ROOT, "ChatGPT") },
  antigravity: { label: "Antigravity", base_dir: path.join(ROOT, "Antigravity") },
  claude_code: { label: "Claude Code", base_dir: path.join(ROOT, "ClaudeCode") },
};

function note(dir, name, fm, turns) {
  fs.mkdirSync(dir, { recursive: true });
  const head = Object.entries(fm).map(([k, v]) => `${k}: "${v}"`).join("\n");
  const body = turns.map(([who, text]) => `**${who}:** ${text}`).join("\n\n");
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\n${head}\n---\n\n# ${fm.title}\n\n## Transcricao normalizada\n\n${body}\n`);
}

note(path.join(PROVIDERS.chatgpt.base_dir, "MX Box"), "qtz", { title: "ABC-51 - QTZ Access Control", conversation_id: "c1", topic_project: "MX Box", updated_at: "2026-11-19T10:00:00Z", source_url: "https://chatgpt.com/c/c1" },
  [["Usuario", "Preciso validar o acesso do MX Box com o time QTZ."], ["ChatGPT", "Aqui vai a agenda para a reunião com a QTZ."]]);
note(path.join(PROVIDERS.chatgpt.base_dir, "processed"), "old", { title: "Rest API QTZ Authentication", source_id: "c2", updated_at: "1714123917.2" },
  [["Usuario", "Como autenticar na API QTZ?"], ["ChatGPT", "Use OAuth."]]);
note(path.join(PROVIDERS.antigravity.base_dir, "Even G2"), "agy", { title: "Documentar APIs", conversation_id: "a1", topic_project: "Even G2", updated_at: "2026-11-30T10:00:00Z" },
  [["Usuario", "documente as APIs privadas do MXBox para o QTZ"], ["Antigravity", "Feito."]]);
note(path.join(PROVIDERS.claude_code.base_dir, "x"), "cc", { title: "Treino de perna", conversation_id: "k1", updated_at: "2026-11-01T10:00:00Z" },
  [["Usuario", "monte um treino de pernas"], ["Claude", "Agachamento, leg press."]]);
note(path.join(PROVIDERS.chatgpt.base_dir, "notebooklm_packs"), "pack", { title: "Pack MXBox QTZ" }, [["Usuario", "mxbox qtz mxbox qtz"]]);

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test("finds a topic across sources, tolerating 'MX Box' for 'mxbox' and accents/case", async () => {
  const r = await search.search("mxbox qtz", { providers: PROVIDERS });
  assert.equal(r.ok, true);
  assert.equal(r.partial, false);
  const where = Object.fromEntries(r.providers.map((g) => [g.provider, g.count]));
  assert.deepEqual(where, { chatgpt: 1, antigravity: 1 }); // the old export has QTZ but not MXBox; packs are skipped
  const hit = r.providers.find((g) => g.provider === "chatgpt").conversations[0];
  assert.equal(hit.title, "ABC-51 - QTZ Access Control");
  assert.equal(hit.source_url, "https://chatgpt.com/c/c1");
  assert.equal(hit.snippets[0].role, "user"); // what the person wrote comes first
  const [at, len] = hit.snippets[0].match;
  assert.match(hit.snippets[0].text.slice(at, at + len), /MX Box|QTZ/);
  assert.deepEqual(r.providers.find((g) => g.provider === "chatgpt").projects, [{ name: "MX Box", count: 1 }]);
});

test("accent-insensitive, old export epoch dates parsed", async () => {
  const r = await search.search("autenticação QTZ", { providers: PROVIDERS, });
  // "autenticar" ≠ "autenticacao": AND fails, partial results come back.
  assert.equal(r.partial, true);
  const r2 = await search.search("REUNIAO", { providers: PROVIDERS });
  assert.equal(r2.total, 1);
  const r3 = await search.search("api qtz", { providers: PROVIDERS });
  const old = r3.providers.flatMap((g) => g.conversations).find((c) => c.title === "Rest API QTZ Authentication");
  assert.equal(old.updated_at.slice(0, 4), "2024");
});

test("nothing found and empty query", async () => {
  assert.equal((await search.search("kubernetes", { providers: PROVIDERS })).total, 0);
  assert.equal((await search.search("  ", { providers: PROVIDERS })).ok, false);
  assert.deepEqual(search.terms("Mx-Box, QTZ!"), ["mx", "box", "qtz"]);
});

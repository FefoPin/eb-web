const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const agy = require("./antigravity_capture");

// Builds a minimal copy of Antigravity's index in a temp dir. Hermetic: no
// vault, no real ~/.gemini.
function fixture(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-"));
  const db = new DatabaseSync(path.join(dir, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, last_modified_time datetime,
    last_user_input_time datetime, workspace_uris text, killed numeric);
    CREATE TABLE conversations_fts_content (id INTEGER PRIMARY KEY, c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14);`);
  const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,0)");
  const chunk = db.prepare("INSERT INTO conversations_fts_content (c0,c1,c8,c9,c13,c14) VALUES (?,?,?,?,?,?)");
  for (const r of rows) {
    ins.run(r.id, r.title, r.modified, r.modified, JSON.stringify(r.workspaces || []));
    chunk.run(r.id, -1, "", "", "", "");
    for (const [i, c] of (r.chunks || []).entries()) chunk.run(r.id, i, JSON.stringify(c.uo), JSON.stringify(c.ao), c.user, c.agent);
  }
  db.close();
  return dir;
}

test("steps from both bodies interleave in step order, same-role steps merge", () => {
  const user = "olá primeiro" + "segunda pergunta";
  const agent = "resposta A" + "passo B" + "resposta final";
  const uo = [[0, 0], [3, Buffer.byteLength("olá primeiro")]];
  const ao = [[1, 0], [2, 10], [4, 17]];
  const messages = agy.buildMessages([{ chunk_index: -1 }, { chunk_index: 0, user_offsets: JSON.stringify(uo), agent_offsets: JSON.stringify(ao), user_body: user, agent_body: agent }]);
  assert.deepEqual(messages.map((m) => [m.role, m.text]), [
    ["user", "olá primeiro"],
    ["assistant", "resposta A\n\npasso B"],
    ["user", "segunda pergunta"],
    ["assistant", "resposta final"],
  ]);
});

test("byte offsets keep multibyte characters intact", () => {
  const body = "ação" + "coração";
  const steps = agy.splitSteps(body, [[0, 0], [1, Buffer.byteLength("ação")]]);
  assert.deepEqual(steps.map((s) => s.text), ["ação", "coração"]);
});

test("collect builds capture payloads filed by workspace, skipping empty and old ones", () => {
  const dir = fixture([
    {
      id: "conv-1", title: "Generic", modified: "2026-12-01 20:25:55.7568791+00:00",
      workspaces: ["file:///c%3A/Users/me/Linkedin%20Primary"],
      chunks: [{ uo: [[0, 0]], ao: [[1, 0]], user: "Como melhorar meu CV?\nmais", agent: "Assim." }],
    },
    { id: "conv-empty", title: "Nada", modified: "2026-12-01 10:00:00+00:00", chunks: [] },
    { id: "conv-old", title: "Velha", modified: "2026-01-01 10:00:00+00:00", chunks: [{ uo: [[0, 0]], ao: [], user: "x", agent: "" }] },
  ]);
  try {
    const out = agy.collect({ dir, sinceMs: Date.parse("2026-06-01T00:00:00Z") });
    assert.equal(out.ok, true);
    assert.equal(out.scanned, 2);
    assert.equal(out.payloads.length, 1);
    const p = out.payloads[0];
    assert.equal(p.provider, "antigravity");
    assert.equal(p.title, "Como melhorar meu CV?", "a 'Generic' title falls back to the first question");
    assert.equal(p.project_name, "Linkedin Primary");
    assert.equal(p.updated_at, "2026-12-01T20:25:55.756Z");
    assert.equal(p.messages.at(-1).ts, Date.parse("2026-12-01T20:25:55.756Z"));
    // The writer accepts it as a known provider.
    assert.equal(require("./conversation_capture_writer").normalizePayload(p).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing Antigravity install is reported, not thrown", () => {
  const out = agy.collect({ dir: path.join(os.tmpdir(), "no-such-agy-dir-xyz") });
  assert.equal(out.ok, false);
  assert.equal(out.error, "antigravity_db_not_found");
});

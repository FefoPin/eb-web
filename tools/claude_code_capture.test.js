const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const cc = require("./claude_code_capture");

// Hermetic: a temp ~/.claude/projects, never the real one or the vault.
function fixture(sessions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-test-"));
  for (const s of sessions) {
    const folder = path.join(dir, s.project || "C--work-demo");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${s.id}.jsonl`), s.lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    if (s.subagent) {
      fs.mkdirSync(path.join(folder, s.id, "subagents"), { recursive: true });
      fs.writeFileSync(path.join(folder, s.id, "subagents", "agent-1.jsonl"), JSON.stringify(s.subagent) + "\n");
    }
  }
  return dir;
}

const T = (min) => `2026-12-02T10:${String(min).padStart(2, "0")}:00.000Z`;
const user = (text, extra = {}) => ({ type: "user", timestamp: T(extra.min || 0), cwd: "C:\\work\\Demo Project", origin: { kind: "human" }, message: { role: "user", content: text }, ...extra });
const asst = (blocks, min = 1) => ({ type: "assistant", timestamp: T(min), message: { role: "assistant", content: blocks } });

test("keeps what the person typed and what Claude said; drops tools, thinking, reminders", () => {
  const parsed = cc.parseSession([
    user("<system-reminder>ignore me</system-reminder>Como corrijo o bug?"),
    asst([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Vou ver o arquivo." }, { type: "tool_use", name: "Read", input: {} }], 1),
    { type: "user", timestamp: T(2), message: { role: "user", content: [{ type: "tool_result", content: "file body" }] } },
    asst([{ type: "text", text: "Achei: falta um await." }], 3),
    user("valeu", { min: 4, origin: { kind: "task-notification" } }),
    user("meta", { min: 5, isMeta: true }),
    user("side", { min: 6, isSidechain: true }),
    "not json",
  ].map((l) => (typeof l === "string" ? l : JSON.stringify(l))));
  assert.deepEqual(parsed.messages.map((m) => [m.role, m.text]), [
    ["user", "Como corrijo o bug?"],
    ["assistant", "Vou ver o arquivo.\n\nAchei: falta um await."],
  ]);
  assert.equal(parsed.cwd, "C:\\work\\Demo Project");
  assert.equal(parsed.updatedMs, Date.parse(T(3)));
});

test("slash-command wrappers are removed and an empty human turn is skipped", () => {
  const parsed = cc.parseSession([
    JSON.stringify(user("<command-name>/clear</command-name><command-message>clear</command-message><command-args></command-args>")),
    JSON.stringify(user("pergunta real", { min: 1 })),
    JSON.stringify(asst([{ type: "text", text: "resposta" }], 2)),
  ]);
  assert.deepEqual(parsed.messages.map((m) => m.text), ["pergunta real", "resposta"]);
});

test("title: custom title, then agent name, then first question", () => {
  assert.equal(cc.titleFrom({ customTitle: "Meu título", agentName: "x", messages: [] }), "Meu título");
  assert.equal(cc.titleFrom({ customTitle: "", agentName: "Agente", messages: [] }), "Agente");
  assert.equal(cc.titleFrom({ messages: [{ role: "user", text: "\nPrimeira linha\nsegunda" }] }), "Primeira linha");
});

test("long sessions keep the newest turns and say how many were dropped", () => {
  const many = Array.from({ length: 450 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}`, ts: i }));
  const out = cc.fitMessages(many);
  assert.equal(out.length, 401);
  assert.match(out[0].text, /50 earlier message/);
  assert.equal(out.at(-1).text, "m449");
  const huge = cc.fitMessages([{ role: "user", text: "x".repeat(20000), ts: 1 }]);
  assert.ok(huge[0].text.length < 12100 && huge[0].text.endsWith("[…truncated]"));
});

test("collect builds payloads filed by folder; skips sub-agents, empty and old sessions", () => {
  const dir = fixture([
    { id: "s-1", lines: [{ type: "custom-title", customTitle: "Bug do login" }, user("Como corrijo o bug?"), asst([{ type: "text", text: "Assim." }])], subagent: user("sub") },
    { id: "s-empty", lines: [user("só pergunta")] },
  ]);
  const old = path.join(dir, "C--work-demo", "s-old.jsonl");
  fs.writeFileSync(old, [user("velha"), asst([{ type: "text", text: "resp" }])].map((l) => JSON.stringify(l)).join("\n"));
  const past = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(old, past, past);
  try {
    const out = cc.collect({ dir, sinceMs: Date.parse("2026-06-01T00:00:00Z") });
    assert.equal(out.ok, true);
    assert.equal(out.scanned, 2);
    assert.equal(out.payloads.length, 1);
    const p = out.payloads[0];
    assert.equal(p.provider, "claude_code");
    assert.equal(p.conversation_id, "s-1");
    assert.equal(p.title, "Bug do login");
    assert.equal(p.project_name, "Demo Project");
    assert.equal(p.updated_at, T(1));
    // The writer accepts it as a known provider.
    const { _file, _fingerprint, _updated_ms, ...payload } = p;
    assert.equal(require("./conversation_capture_writer").normalizePayload(payload).ok, true);
    // A skip callback (unchanged fingerprint) is honoured.
    assert.equal(cc.collect({ dir, sinceMs: Date.parse("2026-06-01T00:00:00Z"), skip: () => true }).payloads.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing Claude Code folder is reported, not thrown", () => {
  const out = cc.collect({ dir: path.join(os.tmpdir(), "no-such-claude-dir-xyz") });
  assert.equal(out.ok, false);
  assert.equal(out.error, "claude_code_dir_not_found");
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const lib = require("./meeting_auto_prep");

// Hermetic: a temp vault root, a fake search and a fake model.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "auto-prep-"));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-04T09:00:00Z");
const conv = (title, updated_at, score, extra = {}) => ({ title, updated_at, score, note: `90_Imports/x/${title}.md`, snippets: [{ role: "user", text: `sobre ${title}` }], ...extra });

function fakeSearch(calls) {
  return async (q) => {
    calls.push(q);
    if (q === "QTZ Robin") return { ok: true, partial: true, providers: [] };
    if (q === "QTZ") {
      return {
        ok: true, partial: false,
        providers: [
          { provider: "chatgpt", label: "ChatGPT", conversations: [conv("QTZ antigo", "2025-01-10T00:00:00Z", 40), conv("QTZ recente", "2026-11-20T00:00:00Z", 20)] },
          { provider: "antigravity", label: "Antigravity", conversations: [conv("APIs MXBox QTZ", "2026-11-30T00:00:00Z", 15)] },
        ],
      };
    }
    return { ok: true, partial: false, providers: [] };
  };
}

test("subject terms drop the kind of meeting and keep the subject", () => {
  assert.deepEqual(lib.subjectTerms("QTZ walkthrough with Robin"), ["QTZ", "Robin"]);
  assert.deepEqual(lib.subjectTerms("[Liquidity] Iteration Reviews"), ["Liquidity"]);
  assert.deepEqual(lib.subjectTerms("Gecko - Daily"), ["Gecko"]);
});

test("recent conversations rank above older ones; a name nobody wrote about does not hide the subject", async () => {
  const calls = [];
  const out = await lib.gatherConversations(["QTZ", "Robin"], { search: fakeSearch(calls), now: NOW });
  assert.deepEqual(calls, ["QTZ Robin", "QTZ", "Robin"]);
  assert.equal(out[0].title, "QTZ recente"); // 20 × 3 (recent) beats 40 × 1 (old)
  assert.equal(out.find((c) => c.title === "QTZ antigo").recent, false);
});

test("build caches per event, uses the model, and falls back to a plain list", async () => {
  const prompts = [];
  const prep = lib.createAutoPrep({
    root: ROOT, now: () => NOW, search: fakeSearch([]), recapFor: () => ({ lines: ["Última vez (27/11): revisão QTZ"] }),
    generateText: async (sys, user) => { prompts.push(user); return "Objetivo: alinhar o QTZ."; },
  });
  const event = { title: "QTZ walkthrough with Robin", date: "2026-12-04", start_time: "14:30", end_time: "15:30" };
  const built = await prep.ensure(event);
  assert.equal(built.method, "llm");
  assert.match(built.text, /Objetivo: alinhar o QTZ\./);
  assert.match(built.text, /Fontes \(3\)/);
  assert.match(prompts[0], /Última vez \(27\/11\)/);
  assert.match(prompts[0], /QTZ antigo.*ANTIGO/);
  assert.equal(prep.get(event).event_key, "2026-12-04|14:30|QTZ walkthrough with Robin");
  await prep.ensure(event);
  assert.equal(prompts.length, 1, "cached, not rebuilt");

  const plain = lib.createAutoPrep({ root: ROOT, now: () => NOW, search: fakeSearch([]), recapFor: () => null, generateText: async () => { throw new Error("no credit"); } });
  const p2 = await plain.ensure({ ...event, start_time: "16:00" });
  assert.equal(p2.method, "plain");
  assert.match(p2.text, /Onde você já falou sobre QTZ, Robin/);
  assert.equal(await plain.ensure({ title: "Busy", date: "2026-12-04", start_time: "12:00" }), null);
});

test("auto block is included once, replaced for another meeting, and removable", () => {
  const a = { title: "QTZ walkthrough", date: "2026-12-04", start_time: "14:30", text: "prep A" };
  const b = { title: "Gecko", date: "2026-12-05", start_time: "09:45", text: "prep B" };
  const withA = lib.withAutoBlock("minhas notas", a);
  assert.match(withA, /^minhas notas\n\n<<< PREP AUTOMÁTICO — QTZ walkthrough/);
  const withB = lib.withAutoBlock(withA, b);
  assert.doesNotMatch(withB, /prep A/);
  assert.match(withB, /prep B/);
  assert.equal(lib.stripAutoBlock(withB), "minhas notas");
  assert.equal(lib.hasAutoBlock("minhas notas"), false);
});

test("archive keeps the history and lists it newest first", () => {
  const prep = lib.createAutoPrep({ root: ROOT, now: () => NOW, search: fakeSearch([]) });
  assert.equal(prep.archivePrep({ texts: { candidate: "  " } }), null);
  const f1 = prep.archivePrep({ texts: { candidate: "notas entrevista" }, meeting: { title: "Acme interview", date: "2026-12-03", start_time: "12:00" } });
  const f2 = prep.archivePrep({ texts: { candidate: "notas QTZ", interviewer: "cv" }, meeting: { title: "QTZ walkthrough", date: "2026-12-04", start_time: "14:30", note: "20_Trabalho/Reunioes/x.md" } });
  assert.ok(fs.existsSync(f1) && fs.existsSync(f2));
  const h = prep.history();
  assert.deepEqual(h.map((i) => i.title), ["QTZ walkthrough", "Acme interview"]);
  assert.equal(h[0].meeting_note, "20_Trabalho/Reunioes/x.md");
  assert.equal(prep.readHistory(h[1].id).text, "notas entrevista");
  assert.equal(prep.readHistory("../../etc/passwd"), null);
  // Same meeting archived twice keeps both.
  const f3 = prep.archivePrep({ texts: { candidate: "de novo" }, meeting: { title: "Acme interview", date: "2026-12-03", start_time: "12:00" } });
  assert.notEqual(f3, f1);
});

test("prepareUpcoming builds only the next meetings, skipping Busy and past ones", async () => {
  const prep = lib.createAutoPrep({ root: path.join(ROOT, "up"), now: () => Date.parse("2026-12-04T10:00:00"), search: fakeSearch([]), recapFor: () => null });
  const built = await prep.prepareUpcoming([
    { title: "Old", date: "2026-12-03", start_time: "10:00" },
    { title: "Busy", date: "2026-12-04", start_time: "12:00" },
    { title: "QTZ walkthrough with Robin", date: "2026-12-04", start_time: "14:30" },
    { title: "Far away", date: "2026-12-10", start_time: "10:00" },
  ]);
  assert.deepEqual(built.map((p) => p.title), ["QTZ walkthrough with Robin"]);
});

/**
 * A meeting note must be named after the meeting.
 *
 * The note is created at export time, when the only thing available is the first
 * words of the transcript — so a hallucinated opening line named the file while
 * the correct title sat in the frontmatter beside it. One real meeting was filed
 * as `2026-09-09-15-01-ist-die-targyak-kozul-butorok.md` ("Hier ist die. A
 * tárgyak közül a bútorok," — German and Hungarian, in a session nobody spoke
 * either in) with `title: Reunião sobre itens de móveis` inside it.
 *
 * The subject is only knowable once the whole transcript exists, so the rename
 * happens in post-processing, and ONLY for a meeting that has just finished.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const post = require("./meeting_postprocess.js");

test("the slug names the subject, not the scaffolding", () => {
  const cases = [
    ["Implementação do produto NGP para Philippine Airlines com lançamento em 12 de outubro", "ngp-philippine-airlines"],
    ["Discussão sobre gramática francesa e exercícios práticos", "gramatica-francesa-exercicios"],
    ["Discussão sobre critérios de decisão para vouchers no Checkout", "criterios-decisao-vouchers"],
    ["Reunião sobre itens de móveis", "itens-moveis"],
  ];
  for (const [title, expected] of cases) {
    assert.equal(post.meetingFilenameSlug(title), expected, `slug for: ${title}`);
  }
});

test("cadence words say WHEN, not WHAT, and are dropped", () => {
  // Otherwise every recurring meeting is named "weekly-sync-…" and they all
  // sort together, which is the opposite of findable.
  assert.equal(post.meetingFilenameSlug("Weekly sync on the NGP rollout and UAT testing"), "ngp-rollout-uat");
  assert.equal(post.meetingFilenameSlug("Daily standup sobre o backlog de vouchers"), "backlog-vouchers");
});

test("accents are folded and the slug stays filesystem-safe", () => {
  const slug = post.meetingFilenameSlug("Implementação à côté da ação — ñandu");
  assert.match(slug, /^[a-z0-9-]+$/, `slug must be plain ascii-safe, got ${slug}`);
  assert.ok(!slug.startsWith("-") && !slug.endsWith("-"));
});

test("a title that is nothing but scaffolding still produces a name", () => {
  // Stripping generic openers must never slug away to an empty string, or the
  // note would be renamed to just its timestamp.
  const slug = post.meetingFilenameSlug("Reunião de discussão");
  assert.ok(slug.length > 0, "a scaffolding-only title must keep its words");
  assert.equal(post.meetingFilenameSlug(""), "");
  assert.equal(post.meetingFilenameSlug(null), "");
});

test("the slug is bounded so a long title cannot produce an unusable filename", () => {
  const slug = post.meetingFilenameSlug(
    "Planejamento estratégico detalhado da migração completa da infraestrutura corporativa internacional",
  );
  assert.ok(slug.length <= 42, `slug should stay short, got ${slug.length}: ${slug}`);
  assert.ok(!slug.endsWith("-"), "must not trim mid-word leaving a dangling separator");
});

test("the description is one readable line, and empty when there is nothing to say", () => {
  const long = "A reunião abordou a implementação do produto NGP para a Philippine Airlines, com lançamento previsto para 12 de outubro. A equipe discutiu a necessidade de testes em PDT e UAT antes do go-live, e alinhou responsabilidades.";
  const d = post.meetingDescription(long);
  assert.ok(d.length <= 161, `description should be bounded, got ${d.length}`);
  assert.ok(!d.includes("\n"), "description must be a single line");
  assert.ok(d.startsWith("A reunião abordou"), "description should lead with the subject");
  // A quality warning is not a description of anything.
  assert.equal(post.meetingDescription("SUMMARY QUALITY: DEGRADED"), "");
  assert.equal(post.meetingDescription(""), "");
});

test("renaming moves the note, its sidecar, and the history row together", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-rename-"));
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  fs.mkdirSync(dir, { recursive: true });

  const from = path.join(dir, "2026-09-09-15-01-ist-die-targyak-kozul-butorok.md");
  fs.writeFileSync(from, "---\ntitle: x\n---\n\n# x\n");
  fs.writeFileSync(from.replace(/\.md$/, ".diagnostics.json"), JSON.stringify({ verdict: "good" }));
  fs.writeFileSync(
    path.join(dir, "_sessions.json"),
    JSON.stringify([{ file: "20_Trabalho/Reunioes/2026-09-09-15-01-ist-die-targyak-kozul-butorok.md", title: "x" }], null, 2),
  );

  const to = post.renameMeetingNoteToTitle(from, "Reunião sobre itens de móveis", { root });

  assert.equal(path.basename(to), "2026-09-09-15-01-itens-moveis.md", "the timestamp is kept, the subject is rebuilt");
  assert.ok(fs.existsSync(to), "the note must exist at its new path");
  assert.ok(!fs.existsSync(from), "the old path must be gone");
  assert.ok(fs.existsSync(to.replace(/\.md$/, ".diagnostics.json")), "the sidecar must follow the note");

  const index = JSON.parse(fs.readFileSync(path.join(dir, "_sessions.json"), "utf8"));
  assert.equal(
    index[0].file,
    "20_Trabalho/Reunioes/2026-09-09-15-01-itens-moveis.md",
    "history must point at the new path, or the link is dead",
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("a rename never destroys an existing note, and never throws at its caller", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-rename-"));
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  fs.mkdirSync(dir, { recursive: true });

  const from = path.join(dir, "2026-09-09-15-01-something-raw.md");
  const occupied = path.join(dir, "2026-09-09-15-01-itens-moveis.md");
  fs.writeFileSync(from, "from");
  fs.writeFileSync(occupied, "DO NOT OVERWRITE ME");

  const result = post.renameMeetingNoteToTitle(from, "Reunião sobre itens de móveis", { root });
  assert.equal(result, from, "a taken name must leave the note where it is");
  assert.equal(fs.readFileSync(occupied, "utf8"), "DO NOT OVERWRITE ME", "an existing note must never be clobbered");

  // A path with no timestamp prefix is not a meeting note; leave it alone.
  const odd = path.join(dir, "notes.md");
  fs.writeFileSync(odd, "x");
  assert.equal(post.renameMeetingNoteToTitle(odd, "Alguma coisa importante", { root }), odd);

  // A missing file must be reported back, not thrown.
  const gone = path.join(dir, "2026-01-01-00-00-missing.md");
  assert.equal(post.renameMeetingNoteToTitle(gone, "Assunto qualquer relevante", { root }), gone);

  fs.rmSync(root, { recursive: true, force: true });
});

test("end to end: finishing a meeting names the note after its subject", async () => {
  // The whole path, with only the LLM stubbed: export writes a note named from
  // the transcript, post-processing renames it to the subject and fills in the
  // description. `aiResult` is the documented seam for running this offline.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-e2e-"));
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  fs.mkdirSync(dir, { recursive: true });

  const original = path.join(dir, "2026-09-15-09-30-hier-ist-die-a-targyak-kozul.md");
  fs.writeFileSync(original, [
    "---",
    'title: "Hier ist die. A tárgyak közül"',
    "type: nota",
    "---",
    "",
    "# Hier ist die. A tárgyak közül",
    "",
    "## Transcrição original",
    "",
    "**[00:12]** We need to ship the NGP integration for Philippine Airlines before October.",
    "**[00:40]** Testing in PDT and UAT has to finish first.",
    "",
  ].join("\n"));
  fs.writeFileSync(original.replace(/\.md$/, ".diagnostics.json"), JSON.stringify({ verdict: "good" }));

  const result = await post.processMeetingFile(original, {
    root,
    force: true,
    allowRename: true,
    aiResult: {
      title: "Implementação do produto NGP para Philippine Airlines com lançamento em outubro",
      summary: "A reunião tratou da integração do NGP para a Philippine Airlines. Ficou definido que os testes em PDT e UAT precisam terminar antes do lançamento de outubro.",
      decisions: [],
      actionItems: [],
    },
  });

  assert.equal(
    path.basename(result.file),
    "2026-09-15-09-30-ngp-philippine-airlines.md",
    "the note must be renamed after the subject, not the hallucinated first line",
  );
  assert.ok(!fs.existsSync(original), "the transcript-derived name must be gone");

  const body = fs.readFileSync(result.file, "utf8");
  assert.match(body, /^title: .*NGP.*Philippine Airlines/m, "the full title stays in the frontmatter");
  assert.match(body, /^description: .*Philippine Airlines/m, "the one-line description must be written");
  assert.ok(
    fs.existsSync(result.file.replace(/\.md$/, ".diagnostics.json")),
    "the diagnostics sidecar must follow the note",
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("a reprocess of an older note never renames it", async () => {
  // Action notes in 80_Acoes carry the meeting's name in a [[wikilink]] and in
  // three *_meeting* fields. Renaming after those exist breaks every one.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-noren-"));
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  fs.mkdirSync(dir, { recursive: true });
  const original = path.join(dir, "2026-08-01-10-00-whatever-was-said-first.md");
  fs.writeFileSync(original, "---\ntitle: x\n---\n\n## Transcrição original\n\nWe shipped the vouchers change today.\n");

  const result = await post.processMeetingFile(original, {
    root,
    force: true,
    // allowRename deliberately absent — this is the /v1/meeting/reprocess path.
    aiResult: { title: "Discussão sobre critérios de decisão para vouchers no Checkout", summary: "s", decisions: [], actionItems: [] },
  });

  assert.equal(result.file, original, "a reprocess must leave the filename alone");
  assert.ok(fs.existsSync(original), "the note must still be where its links point");
  fs.rmSync(root, { recursive: true, force: true });
});

test("no AI summary means no description, rather than transcript noise", async () => {
  // With every LLM provider failing, the summary falls back to the transcript's
  // own first sentences. Writing those into `description` fills the one line a
  // reader scans with "[00:04]** AI. **[00:06]** We should." — worse than blank.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-nodesc-"));
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  fs.mkdirSync(dir, { recursive: true });
  const note = path.join(dir, "2026-09-17-10-07-for-the-team-management-you-want.md");
  fs.writeFileSync(note, [
    "---", "title: x", "---", "",
    "## Transcrição original", "",
    "**[00:04]** AI. **[00:06]** We should. By the way. It was.", "",
  ].join("\n"));

  const result = await post.processMeetingFile(note, {
    root,
    force: true,
    allowRename: true,
    aiResult: null, // every provider failed
  });

  const body = fs.readFileSync(result.file, "utf8");
  const description = (body.match(/^description:\s*(.*)$/m) || [])[1] || "";
  assert.match(description.trim(), /^["']?["']?$/, `description must stay empty, got: ${description}`);
  assert.ok(!description.includes("[00:04]"), "raw transcript must never become the description");
  // And with no AI title there is nothing to rename to, so the note stays put.
  assert.equal(result.file, note, "no AI title means no rename");
  fs.rmSync(root, { recursive: true, force: true });
});

const assert = require("node:assert/strict");
const test = require("node:test");
const reader = require("./reader_text.cjs");

test("glyphs the G2 cannot draw are mapped or removed and counted", () => {
  const stats = {};
  const out = reader.cleanGlyphs("“Olá” – ﬁm • ok 🚀 ação", stats);
  assert.equal(out, "\"Olá\" - fim - ok  ação");
  assert.equal(stats.removed, 1);
});

test("pasted workout table keeps one exercise per line and sections per TREINO", () => {
  const doc = reader.normalizePlainText([
    "PLANO DE TREINO",
    "5 DIAS",
    "TREINO 1",
    "Quadriceps + panturrilha",
    "Cadeira extensora unilateral 4 x 10-12 60-90 s Quadriceps",
    "Agachamento no Smith 4 x 8-10 90-120 s",
    "TREINO 2",
    "Costas + triceps",
    "Pulley aberto 4 x 8-12 90 s Costas e biceps",
  ].join("\n"), { title: "Treino" });
  assert.deepEqual(doc.sections.map((s) => s.heading), ["PLANO DE TREINO · 5 DIAS · TREINO 1", "TREINO 2"]);
  assert.match(doc.sections[0].text, /Cadeira extensora unilateral 4 x 10-12 60-90 s Quadriceps\n\nAgachamento/);
});

test("hard-wrapped prose is rejoined into paragraphs, hyphenation removed", () => {
  const line = "This is a long line of prose that was wrapped by an email client at about seventy";
  const text = [line, "two characters so that it fits, and the next line con-", "tinues the very same sentence until it finally ends here.", "", line, line, line, "end."].join("\n");
  const doc = reader.normalizePlainText(text);
  assert.equal(doc.sections.length, 1);
  assert.match(doc.sections[0].text, /continues the very same sentence/);
  assert.equal(doc.sections[0].text.split("\n\n").length, 2);
});

test("markdown headings become sections and inline markup disappears", () => {
  const doc = reader.normalizePlainText("# Intro\nSome **bold** and [a link](http://x.y).\n\n## Next\n- item one\n* item two");
  assert.deepEqual(doc.sections.map((s) => s.heading), ["Intro", "Next"]);
  assert.equal(doc.sections[0].text, "Some bold and a link.");
  assert.equal(doc.sections[1].text, "- item one\n\n- item two");
});

function pdfLine(text, y, extra = {}) {
  return { text, x: 50, right: 50 + text.length * 5, y, size: 10, bold: false, ...extra };
}

test("PDF: running footers with page numbers are removed, section titles are not", () => {
  const pages = [1, 2, 3, 4].map((n) => [
    pdfLine(`TREINO ${n}`, 770, { size: 20, bold: true }),
    pdfLine(`Uma linha de texto do corpo, exercicio numero ${n * 7} aqui.`, 740),
    pdfLine(`Plano de treino | Pagina ${n}`, 20, { size: 7 }),
  ]);
  const doc = reader.normalizePdfPages(pages);
  assert.deepEqual(doc.sections.map((s) => s.heading), ["TREINO 1", "TREINO 2", "TREINO 3", "TREINO 4"]);
  assert.doesNotMatch(reader.sectionsToText(doc.sections), /Pagina/);
  assert.equal(doc.stats.furnitureRemoved, 4);
});

test("PDF: lines reaching the margin join, a short line ends the paragraph", () => {
  const full = (text, y) => ({ text, x: 50, right: 500, y, size: 10, bold: false });
  const doc = reader.normalizePdfPages([[
    full("The first line of a paragraph runs all the way to the", 700),
    { text: "right margin and stops here.", x: 50, right: 200, y: 688, size: 10, bold: false },
    full("A second paragraph also runs all the way to the margin", 676),
    { text: "and ends.", x: 50, right: 100, y: 664, size: 10, bold: false },
  ]]);
  assert.equal(doc.sections[0].text, "The first line of a paragraph runs all the way to the right margin and stops here.\n\nA second paragraph also runs all the way to the margin and ends.");
});

test("PDF: a table emitted cell by cell becomes one labelled row per line", () => {
  const cell = (text, x, bold = false) => ({ text, x, right: x + text.length * 4.5, bold });
  const line = (y, cells, size = 9) => ({ text: cells.map((c) => c.text).join(" "), x: cells[0].x, right: cells[cells.length - 1].right, y, size, bold: cells.every((c) => c.bold), cells });
  const doc = reader.normalizePdfPages([[
    line(723, [cell("EXERCICIO", 112, true), cell("SERIES / REPS", 267, true), cell("DESCANSO", 386, true), cell("FOCO", 485, true)]),
    line(693, [cell("Cadeira extensora", 55, true), cell("4 x 10-12", 233), cell("60-90 s", 381), cell("Quadriceps", 457)]),
    line(651, [cell("Agachamento no Smith", 55, true), cell("4 x 8-10", 233), cell("90-120 s", 381)]),
    line(663, [cell("Quadriceps,", 457)]),
    line(651, [cell("gluteos e", 457)]),
    line(639, [cell("posteriores", 457)]),
  ]]);
  assert.equal(doc.sections[0].text, [
    "Cadeira extensora\nSeries / reps: 4 x 10-12 · Descanso: 60-90 s · Foco: Quadriceps",
    "Agachamento no Smith\nSeries / reps: 4 x 8-10 · Descanso: 90-120 s · Foco: Quadriceps, gluteos e posteriores",
  ].join("\n\n"));
});

test("conversation: one section per question, code summarised, labels kept", () => {
  const result = reader.conversationSections([
    { role: "user", text: "How do I sort?" },
    { role: "assistant", label: "ChatGPT", text: "Use **sort**:\n\n```js\na.sort()\nb.sort()\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |" },
    { role: "user", text: "Thanks" },
    { role: "assistant", label: "ChatGPT", text: "You are welcome." },
  ], { title: "Sorting" });
  assert.deepEqual(result.sections.map((s) => s.heading), ["QUESTION 1/2", "QUESTION 2/2"]);
  assert.equal(result.sections[0].text, "YOU: How do I sort?\n\nCHATGPT: Use sort:\n\n[código js: 2 linhas]\n\na · b\n\n1 · 2");
  assert.equal(result.stats.questions, 2);
});

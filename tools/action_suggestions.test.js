"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const sug = require("./action_suggestions");
const { createAction, listActions } = require("./actions_manager");

const NOW = Date.parse("2026-12-19T10:00:00Z");
const DAY = 86400000;

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-sug-"));
  fs.mkdirSync(path.join(root, "80_Acoes"), { recursive: true });
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const openActions = (root) => listActions({ root, includeInlineTasks: false }).filter((a) => a.metadata.status === "open");

test("a suggestion is not a task until it is accepted, and accepting twice makes one task", () => withRoot((root) => {
  const [item] = sug.addSuggestions([{ title: "Ligar para a seguradora", date: "2026-12-22", kind: "reminder", evidence: "amanhã ligo para a seguradora" }], { root, now: NOW });
  assert.equal(openActions(root).length, 0);
  const first = sug.decide(item.id, "accept", { root, now: NOW, date: "2026-12-23" });
  const second = sug.decide(item.id, "accept", { root, now: NOW });
  assert.equal(second.unchanged, true);
  const open = openActions(root);
  assert.equal(open.length, 1);
  assert.equal(open[0].metadata.id, first.action.metadata.id);
  assert.equal(String(open[0].metadata.due_date).slice(0, 10), "2026-12-23");
  assert.equal(sug.isReminder(open[0]), true);
}));

test("repeats and refused suggestions do not come back; a finished one may, later", () => withRoot((root) => {
  const add = (title, now = NOW) => sug.addSuggestions([{ title }], { root, now });
  const [a] = add("Marcar consulta no dentista");
  assert.equal(add("Marcar a consulta no dentista").length, 0);
  sug.decide(a.id, "ignore", { root, now: NOW });
  assert.equal(add("Marcar consulta no dentista", NOW + 30 * DAY).length, 0);
  const [b] = add("Renovar o seguro do carro");
  sug.decide(b.id, "done", { root, now: NOW });
  assert.equal(add("Renovar o seguro do carro", NOW + 2 * DAY).length, 0);
  assert.equal(add("Renovar o seguro do carro", NOW + 20 * DAY).length, 1);
  createAction({ title: "Enviar o contrato para assinatura" }, { root });
  assert.equal(add("Enviar contrato para assinatura").length, 0, "already an open action");
}));

test("an unanswered suggestion expires, but not before a future reminder's date", () => withRoot((root) => {
  sug.addSuggestions([{ title: "Comprar tinta branca" }, { title: "Rever o orçamento anual", kind: "reminder", date: "2027-01-20" }], { root, now: NOW });
  sug.addSuggestions([{ title: "Outra coisa qualquer" }], { root, now: NOW + 20 * DAY });
  const status = Object.fromEntries(sug.readStore(root).items.map((i) => [i.title, i.status]));
  assert.equal(status["Comprar tinta branca"], "expired");
  assert.equal(status["Rever o orçamento anual"], "suggested");
}));

test("closing from a conversation keeps its proof and can be undone", () => withRoot((root) => {
  const action = createAction({ title: "Enviar a carta ao banco" }, { root });
  const id = action.metadata.id;
  assert.equal(sug.closeAction(id, { evidence: "já enviei a carta" }, { root, now: NOW }).ok, true);
  assert.equal(openActions(root).length, 0);
  const board = sug.board({ root, now: NOW });
  assert.equal(board.autoClosed[0].evidence, "já enviei a carta");
  assert.equal(sug.closeAction(id, {}, { root, now: NOW }).ok, false);
  assert.equal(sug.undo(id, { root, now: NOW }).ok, true);
  assert.equal(openActions(root).length, 1);
  assert.equal(sug.board({ root, now: NOW }).autoClosed.length, 0);
}));

test("the board sorts by date and counts what is due", () => withRoot((root) => {
  createAction({ title: "Atrasada", due: "2026-12-10" }, { root });
  createAction({ title: "De hoje", due: "2026-12-19" }, { root });
  createAction({ title: "Sem data" }, { root });
  const board = sug.board({ root, now: NOW });
  assert.deepEqual(board.actions.map((a) => a.when), ["overdue", "today", "someday"]);
  assert.equal(board.counts.due, 2);
}));

test("a damaged store stops instead of being replaced by an empty one", () => withRoot((root) => {
  fs.mkdirSync(path.join(root, "99_Config"), { recursive: true });
  fs.writeFileSync(sug.storeFile(root), "{ broken", "utf8");
  assert.throws(() => sug.addSuggestions([{ title: "x y z" }], { root, now: NOW }));
  assert.equal(fs.readFileSync(sug.storeFile(root), "utf8"), "{ broken");
}));

test("every suggestion has a date: the one that was said, or a proposed working day", () => withRoot((root) => {
  // NOW is a Saturday.
  const dated = (input) => { const [item] = sug.addSuggestions([input], { root, now: NOW }); return [item.date, item.date_proposed]; };
  assert.deepEqual(dated({ title: "Enviar o relatório ao cliente", date: "2026-12-30" }), ["2026-12-30", false]);
  assert.deepEqual(dated({ title: "Rever contrato do aluguel", date: "até sexta" }), ["2026-12-25", false]);
  assert.deepEqual(dated({ title: "Comprar passagem de trem", date: "15/01" }), ["2027-01-15", false]);
  assert.deepEqual(dated({ title: "Responder o formulário médico", priority: "P1" }), ["2026-12-21", true]);
  assert.deepEqual(dated({ title: "Organizar fotos antigas" }), ["2026-12-28", true]);
  assert.deepEqual(dated({ title: "Trocar pneus da bicicleta", date: "2026-12-24", date_proposed: true }), ["2026-12-24", true]);
  assert.deepEqual(dated({ title: "Estudar receita de pão", date: "2020-01-01", date_proposed: true }), ["2026-12-28", true]);
  assert.ok(sug.board({ root, now: NOW }).suggestions.every((s) => s.date && typeof s.dateProposed === "boolean"));
}));

test("a proposed date does not keep an unanswered suggestion alive, and picking one is no longer proposed", () => withRoot((root) => {
  const [item] = sug.addSuggestions([{ title: "Organizar fotos antigas" }], { root, now: NOW });
  sug.edit(item.id, { date: "2027-01-08" }, { root, now: NOW });
  const [shown] = sug.board({ root, now: NOW }).suggestions;
  assert.deepEqual([shown.date, shown.dateProposed], ["2027-01-08", false]);
  sug.addSuggestions([{ title: "Podar as plantas da varanda" }], { root, now: NOW });
  const later = sug.board({ root, now: NOW + (sug.EXPIRE_DAYS + 2) * DAY }).suggestions.map((s) => s.title);
  assert.ok(!later.includes("Podar as plantas da varanda"));
}));

test("suggestions and tasks saved without a date get one proposed, never set behind the user's back", () => withRoot((root) => {
  const [item] = sug.addSuggestions([{ title: "Ligar para o contador" }], { root, now: NOW });
  sug.mutate(root, (store) => { const old = store.items.find((entry) => entry.id === item.id); old.date = ""; delete old.date_proposed; }, NOW);
  createAction({ title: "Escolher escola de idiomas", priority: "P2" }, { root });
  const board = sug.board({ root, now: NOW });
  assert.deepEqual([board.suggestions[0].date, board.suggestions[0].dateProposed], ["2026-12-28", true]);
  const [task] = board.actions;
  assert.deepEqual([task.date, task.proposedDate], ["", "2026-12-22"]);
  assert.equal(sug.decide(item.id, "accept", { root, now: NOW }).suggestion.date, "2026-12-28");
  assert.deepEqual(board.proposedDates, { P1: "2026-12-21", P2: "2026-12-22", P3: "2026-12-28", P4: "2027-01-04" });
}));

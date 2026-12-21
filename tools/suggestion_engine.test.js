"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const engine = require("./suggestion_engine");
const sug = require("./action_suggestions");
const { createAction, listActions } = require("./actions_manager");

const NOW = Date.parse("2026-12-19T10:00:00Z");
const user = (text, ts = NOW) => ({ role: "user", text, ts });
const item = (quote, extra = {}) => ({ title: "Ligar para a seguradora", quote, speech: "commitment", ...extra });
const fresh = (quote, messages, extra, context) => engine.validate({ new: [item(quote, extra)] }, { messages, open: [], ...context }).fresh;

test("a new item needs the user's own words, said as a commitment", () => {
  const said = [user("amanhã ligo para a seguradora"), { role: "assistant", text: "você devia pagar a conta da luz", ts: NOW }];
  assert.equal(fresh("amanhã ligo para a seguradora", said).length, 1);
  assert.equal(fresh("vou pagar a conta da luz", said).length, 0, "invented quote");
  assert.equal(fresh("você devia pagar a conta da luz", said).length, 0, "the AI said it");
  assert.equal(fresh("amanhã ligo para a seguradora", said, { speech: "idea" }).length, 0);
});

test("requests to the AI, questions and pasted text are refused", () => {
  for (const text of ["me envie uma mensagem para a seguradora", "traduz: preciso de ajuda", "can you write to the insurance", "como ligo para a seguradora?"]) {
    assert.equal(fresh(text, [user(text)]).length, 0, text);
  }
  const pasted = `${"Texto de um email qualquer. ".repeat(30)}I will call the insurance tomorrow. ${"Mais texto do email colado. ".repeat(30)}`;
  assert.equal(fresh("I will call the insurance tomorrow", [user(pasted)]).length, 0);
  const own = `${"Texto colado de outra pessoa. ".repeat(60)} enfim, amanhã ligo para a seguradora`;
  assert.equal(fresh("amanhã ligo para a seguradora", [user(own)]).length, 1, "own words after the paste");
});

test("in a chat with a coding agent only something with a date counts", () => {
  const said = [user("preciso ligar para a seguradora")];
  assert.equal(fresh("preciso ligar para a seguradora", said, {}, { provider: "claude-code" }).length, 0);
  assert.equal(fresh("preciso ligar para a seguradora", said, { date: "2026-12-20" }, { provider: "claude-code" }).length, 1);
});

test("done needs proof about the same thing, not a plan", () => {
  assert.equal(engine.provesDone("já enviei a carta ao banco", "Enviar a carta ao banco"), true);
  assert.equal(engine.provesDone("vou enviar a carta amanhã", "Enviar a carta ao banco"), false);
  assert.equal(engine.provesDone("já enviei a carta?", "Enviar a carta ao banco"), false);
  assert.equal(engine.provesDone("já comprei o café", "Enviar a carta ao banco"), false);
  assert.equal(engine.provesDone("não preciso mais da carta, resolvido", "Enviar a carta ao banco"), true);
  assert.equal(engine.provesDone("já atualizei o relatório", "Atualizar o servidor de produção"), false, "a shared verb is not a shared subject");
  const two = [{ id: "a", title: "Rever o contrato da casa" }, { id: "b", title: "Assinar contrato do trabalho" }];
  const wrong = engine.validate({ done: [{ ref: "A1", quote: "já assinei o contrato do trabalho" }] }, { messages: [user("já assinei o contrato do trabalho")], open: two });
  assert.equal(wrong.done.length, 0, "another item fits the words better");
  const open = [{ id: "a", title: "Enviar a carta ao banco", createdAt: "2026-12-19T09:00:00Z" }];
  const before = engine.validate({ done: [{ ref: "A1", quote: "já enviei a carta" }] }, { messages: [user("já enviei a carta", NOW - 86400000)], open });
  assert.equal(before.done.length, 0, "said before the item existed");
});

async function withVault(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-engine-"));
  fs.mkdirSync(path.join(root, "80_Acoes"), { recursive: true });
  try { await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test("a run suggests, closes and remembers where it stopped; a failed model keeps its place", () => withVault(async (root) => {
  const action = createAction({ title: "Enviar a carta ao banco", created_at: "2026-12-01T09:00:00Z" }, { root });
  const notes = [{ provider: "chatgpt", conversation_id: "c1", updated_at: new Date(NOW - 3600000).toISOString(), title: "Casa", output_file: "c1.md" }];
  const text = ["# Casa", "", "## Transcricao normalizada", "", "**Usuario:** já enviei a carta ao banco. amanhã ligo para a seguradora", "", "**Assistente:** Ótimo.", ""].join("\n");
  let calls = 0;
  const base = { root, now: NOW, notes, readNote: () => text, closeTodoistTask: async () => {} };
  const down = await engine.run({ ...base, generateText: async () => { calls += 1; throw new Error("down"); } });
  assert.equal(down.failed, 1);
  const answer = JSON.stringify({ done: [{ ref: "A1", quote: "já enviei a carta ao banco" }], new: [item("amanhã ligo para a seguradora", { date: "2026-12-20" })] });
  const ok = await engine.run({ ...base, generateText: async () => { calls += 1; return answer; } });
  assert.deepEqual([ok.suggested, ok.closed, ok.failed], [1, 1, 0]);
  assert.equal(listActions({ root, includeInlineTasks: false }).find((a) => a.metadata.id === action.metadata.id).metadata.status, "done");
  assert.equal(sug.board({ root, now: NOW }).suggestions.length, 1);
  await engine.run({ ...base, generateText: async () => { calls += 1; return answer; } });
  assert.equal(calls, 2, "nothing new, no model call");
}));

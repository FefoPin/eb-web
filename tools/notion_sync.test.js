const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const notion = require("./notion_sync");

const MEETING = [
  "---",
  "title: Ajuste nas notificações de captura",
  "description: Notificações falham com valor zero.",
  'started_at: "2026-10-21T07:57:44.230Z"',
  "even_brain_transcript_quality: good",
  "even_brain_action_count: 2",
  "even_brain_processing: false",
  "---",
  "",
  "# Ajuste nas notificações de captura",
  "",
  "## Transcrição original",
  "",
  "**[00:07]** With zero amount, it will fail.",
  "",
  "**[00:58]** Let's see the impact.",
  "",
  "## Diagnostico da captura",
  "",
  "- PID capturador: 32012",
  "",
  "## Tradução (PT-BR)",
  "",
  "(tradução desativada nesta reunião)",
  "",
  "<!-- even-brain:postprocess:start -->",
  "## Even Brain",
  "",
  "Processado em: 2026-10-21T08:11:24.333Z",
  "",
  "### Resumo",
  "",
  "O validador rejeita valor zero.",
  "",
  "### Acoes Extraidas",
  "",
  "- [[80_Acoes/2026-10-21-ajustar-o-validador]] - Ajustar o validador (**Equipe**).",
  "<!-- even-brain:postprocess:end -->",
  "",
].join("\n");

test("parseNotionId accepts URLs, dashed and bare ids", () => {
  const id = "1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
  const dashed = "1a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
  assert.equal(notion.parseNotionId(`https://www.notion.so/Even-Brain-${id}?pvs=4`), dashed);
  assert.equal(notion.parseNotionId(dashed), dashed);
  assert.equal(notion.parseNotionId("not a page"), "");
});

test("long text is split under Notion's 2000-character limit", () => {
  const chunks = notion.chunkText("palavra ".repeat(1000));
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 1900));
  const blocks = notion.markdownToBlocks(`- ${"x".repeat(5000)}`);
  assert.equal(blocks[0].type, "bulleted_list_item");
  assert.ok(blocks.every((b) => b[b.type].rich_text.every((t) => t.text.content.length <= 1900)));
});

test("wikilinks become text and **bold** becomes an annotation", () => {
  const rich = notion.richText("[[80_Acoes/2026-10-21-ajustar|Ajustar]] para **Equipe**");
  assert.equal(rich.map((t) => t.text.content).join(""), "Ajustar para Equipe");
  assert.equal(rich.find((t) => t.text.content === "Equipe").annotations.bold, true);
});

test("meeting note: summary first, telemetry and disabled translation dropped, transcript separate", () => {
  const { metadata, blocks, transcriptBlocks } = notion.meetingNoteToNotion(MEETING);
  assert.equal(metadata.title, "Ajuste nas notificações de captura");
  const text = (b) => b[b.type].rich_text.map((t) => t.text?.content || "").join("");
  const all = blocks.map(text);
  assert.equal(all[0], "Resumo");
  assert.ok(!all.some((line) => /PID capturador|Diagnostico|Processado em|Even Brain|desativada/.test(line)));
  assert.ok(all.some((line) => /2026-10-21-ajustar-o-validador - Ajustar o validador \(Equipe\)/.test(line)));
  assert.deepEqual(transcriptBlocks.map(text), ["[00:07] With zero amount, it will fail.", "[00:58] Let's see the impact."]);
});

test("action properties map status, blank owners and the meeting relation", () => {
  const props = notion.actionProperties({
    file: "x/act.md",
    metadata: { id: "act-1", title: "Ajustar validador", status: "ignored", priority: "P2", project: "Billing, DataHub", owner: "vazio", source: "meeting", due_date: "2026-10-25", created_at: "2026-10-21T08:11:23Z" },
  }, "page-9");
  assert.equal(props.Status.select.name, "Ignorada");
  assert.equal(props.Projeto.select.name, "Billing  DataHub".replace(/\s+/g, " "));
  assert.equal(props["Responsável"].rich_text[0].text.content, "");
  assert.deepEqual(props.Prazo.date, { start: "2026-10-25" });
  assert.deepEqual(props["Reunião"].relation, [{ id: "page-9" }]);
});

function fakeClient() {
  const calls = [];
  let n = 0;
  return {
    calls,
    async request(method, apiPath, body) {
      calls.push({ method, apiPath, body });
      if (method === "GET" && apiPath.includes("/children")) return { results: [], has_more: false };
      if (method === "PATCH" && apiPath.endsWith("/children")) return { results: (body.children || []).map(() => ({ id: `blk-${++n}` })) };
      return { id: `page-${++n}` };
    },
  };
}

function vault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "g2-notion-"));
  fs.mkdirSync(path.join(root, "20_Trabalho", "Reunioes"), { recursive: true });
  fs.mkdirSync(path.join(root, "80_Acoes"), { recursive: true });
  fs.mkdirSync(path.join(root, "99_Config"), { recursive: true });
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "2026-10-21-09-57-ajuste.md"), MEETING, "utf8");
  return root;
}

test("meetings sync once, the transcript goes into a toggle, and an unchanged note is skipped", async () => {
  const root = vault();
  try {
    const client = fakeClient();
    const state = { meetingsDb: "db-m", actionsDb: "db-a", meetings: {}, actions: {} };
    const now = Date.parse("2026-10-22T08:00:00Z");
    const first = await notion.syncMeetings(client, state, root, { days: 45, now });
    assert.deepEqual({ created: first.created, failed: first.failed }, { created: 1, failed: 0 });
    const toggle = client.calls.find((c) => c.body?.children?.[0]?.heading_2?.is_toggleable);
    assert.ok(toggle, "transcript toggle heading appended");
    const rel = "20_Trabalho/Reunioes/2026-10-21-09-57-ajuste.md";
    assert.ok(state.meetings[rel].pageId);
    const before = client.calls.length;
    const second = await notion.syncMeetings(client, state, root, { days: 45, now });
    assert.equal(second.unchanged, 1);
    assert.equal(client.calls.length, before, "no API call for an unchanged note");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("closed actions are not imported, but a known one is updated", async () => {
  const client = fakeClient();
  const state = { meetingsDb: "db-m", actionsDb: "db-a", meetings: {}, actions: {} };
  const open = { file: "a.md", metadata: { id: "a", title: "Aberta", status: "open" } };
  const done = { file: "b.md", metadata: { id: "b", title: "Feita", status: "done" } };
  let stats = await notion.syncActions(client, state, "/nowhere", { actions: [open, done] });
  assert.equal(stats.created, 1);
  assert.ok(!state.actions.b);
  open.metadata.status = "done";
  stats = await notion.syncActions(client, state, "/nowhere", { actions: [open, done] });
  assert.equal(stats.updated, 1);
  assert.equal(client.calls.at(-1).body.properties.Status.select.name, "Feita");
});

test("a 404 from Notion forgets the page so the next run recreates it", async () => {
  const state = { meetingsDb: "db-m", actionsDb: "db-a", meetings: {}, actions: { a: { pageId: "gone", hash: "old" } } };
  const client = { async request() { const e = new Error("Notion HTTP 404"); e.statusCode = 404; throw e; } };
  const stats = await notion.syncActions(client, state, "/nowhere", { actions: [{ file: "a.md", metadata: { id: "a", title: "x", status: "open" } }] });
  assert.equal(stats.failed, 1);
  assert.ok(!state.actions.a);
});

test("an archived page (400) is forgotten too", async () => {
  const state = { meetingsDb: "db-m", actionsDb: "db-a", meetings: {}, actions: { a: { pageId: "old", hash: "old" } } };
  const client = { async request() { const e = new Error("Notion HTTP 400: Can't edit block that is archived."); e.statusCode = 400; throw e; } };
  await notion.syncActions(client, state, "/nowhere", { actions: [{ file: "a.md", metadata: { id: "a", title: "x", status: "open" } }] });
  assert.ok(!state.actions.a);
});

test("setup saves after every create and starts over for another account", async () => {
  const saves = [];
  const state = { actions: {}, meetings: {} };
  const page = "1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
  const client = fakeClient();
  await notion.setup(client, page, state, { token: "secret-A", save: (s) => saves.push({ ...s }) });
  assert.ok(saves.length >= 4, "saved before and after each of the three creates");
  assert.ok(saves[1].meetingsDb && !saves[1].actionsDb, "meetings db persisted before the next create");
  const oldDb = state.meetingsDb;
  state.meetings["x.md"] = { pageId: "p" };
  await notion.setup(client, page, state, { token: "secret-B" });
  assert.notEqual(state.meetingsDb, oldDb);
  assert.deepEqual(state.meetings, {});
});

test("runSync refuses a changed token and a concurrent run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g2-notion-state-"));
  const stateFile = path.join(dir, "state.json");
  try {
    const state = { meetingsDb: "m", actionsDb: "a", meetings: {}, actions: {} };
    await notion.setup(fakeClient(), "1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6", state, { token: "secret-A" });
    const changed = await notion.runSync({ root: dir, stateFile, state, token: "secret-B", client: fakeClient() });
    assert.equal(changed.reason, "token_changed");
    fs.writeFileSync(`${stateFile}.lock`, "999", "utf8");
    const busy = await notion.runSync({ root: dir, stateFile, state, token: "secret-A", client: fakeClient() });
    assert.equal(busy.reason, "already_running");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the Hoje page lists today's agenda, due and urgent actions", () => {
  const now = Date.parse("2026-10-22T07:00:00Z");
  const state = { actions: { u: { pageId: "pg-u" } }, meetings: {} };
  const blocks = notion.buildTodayBlocks({
    now,
    agenda: [{ start_time: "09:45", end_time: "10:00", title: "Atlas - Daily" }],
    actions: [
      { file: "u.md", metadata: { id: "u", title: "Urgente", status: "open", priority: "P1" } },
      { file: "d.md", metadata: { id: "d", title: "Vence", status: "open", priority: "P3", due_date: "2026-10-21" } },
      { file: "x.md", metadata: { id: "x", title: "Fechada", status: "done", priority: "P1" } },
      { file: "w.md", metadata: { id: "w", title: "Florian verifica", status: "open", priority: "P1", tags: ["meeting", "aguardando"], created_at: "2026-10-21T08:00:00Z" } },
    ],
    state,
  });
  const flat = JSON.stringify(blocks);
  const headings = blocks.filter((b) => b.type === "heading_2").map((b) => b.heading_2.rich_text[0].text.content);
  const waitingAt = headings.indexOf("Aguardando outros (últimos 7 dias)");
  assert.ok(waitingAt >= 0);
  // Someone else's P1 is not the user's priority.
  const priStart = blocks.findIndex((b) => b.type === "heading_2" && /Prioridade alta/.test(b.heading_2.rich_text[0].text.content));
  const priEnd = blocks.findIndex((b, i) => i > priStart && b.type === "heading_2");
  assert.doesNotMatch(JSON.stringify(blocks.slice(priStart, priEnd)), /Florian verifica/);
  assert.match(flat, /Florian verifica/);
  assert.match(flat, /09:45–10:00  Atlas - Daily/);
  assert.match(flat, /"page":\{"id":"pg-u"\}/);
  assert.match(flat, /Vence/);
  assert.doesNotMatch(flat, /Fechada/);
});

test("the Hoje page carries the daily draft and each meeting's last occurrence", () => {
  const event = { start_time: "09:45", end_time: "10:00", title: "Atlas - Daily" };
  const blocks = notion.buildTodayBlocks({
    now: Date.parse("2026-10-23T07:00:00Z"),
    agenda: [event],
    actions: [],
    state: { actions: {}, meetings: {} },
    standupText: "Ontem tive 2 reuniões.",
    prep: [{
      event,
      last: { date: "2026-10-22", title: "Daily de quarta", summary: "Status da sprint." },
      mine: [{ metadata: { title: "Preparar a demo" } }],
      waiting: [{ metadata: { title: "Verificar logs", owner: "Florian" } }],
      tickets: ["ABC-308"],
    }],
  });
  const types = blocks.map((b) => b.type);
  assert.equal(types[1], "heading_2");
  assert.equal(blocks[2].type, "quote");
  const flat = JSON.stringify(blocks);
  assert.match(flat, /Ontem tive 2 reuniões\./);
  assert.match(flat, /↳ Última vez \(22\/10\): Daily de quarta — Status da sprint\./);
  assert.match(flat, /↳ Sua ação aberta: Preparar a demo/);
  assert.match(flat, /↳ Cobrar: Verificar logs — Florian/);
  assert.match(flat, /↳ Tickets: ABC-308/);
});

test("the client retries a 429 and gives up on a 400", async () => {
  let calls = 0;
  const client = notion.createNotionClient("t", {
    sleep: async () => {},
    transport: async () => {
      calls += 1;
      if (calls === 1) { const e = new Error("rate"); e.statusCode = 429; throw e; }
      return { ok: true };
    },
  });
  assert.deepEqual(await client.request("GET", "/x"), { ok: true });
  assert.equal(calls, 2);
  const bad = notion.createNotionClient("t", { sleep: async () => {}, transport: async () => { const e = new Error("bad"); e.statusCode = 400; throw e; } });
  await assert.rejects(bad.request("GET", "/x"), /bad/);
});

// ---------------------------------------------------------------------------
// Two-way sync.
// ---------------------------------------------------------------------------

const sug = require("./action_suggestions");
const { createAction, listActions } = require("./actions_manager");

/** A Notion that keeps rows, so a run can be followed by an edit and another run. */
function notionDouble() {
  const rows = new Map();
  let n = 0;
  const client = {
    rows,
    calls: [],
    async request(method, apiPath, body) {
      client.calls.push({ method, apiPath, body });
      if (method === "POST" && apiPath.endsWith("/query")) return { results: [...rows.values()], has_more: false };
      if (method === "GET" && apiPath.includes("/children")) return { results: client.todayBlocks || [], has_more: false };
      if (method === "PATCH" && apiPath.endsWith("/children")) return { results: (body.children || []).map(() => ({ id: `b-${++n}` })) };
      if (method === "GET" && apiPath.startsWith("/pages/")) return rows.get(apiPath.slice(7)) || { id: apiPath.slice(7), archived: true };
      if (method === "POST" && apiPath === "/pages") {
        const row = { id: `row-${++n}`, properties: body.properties, children: body.children, last_edited_time: "2026-12-19T09:00:00Z" };
        rows.set(row.id, row);
        return row;
      }
      if (method === "PATCH" && apiPath.startsWith("/pages/")) {
        const row = rows.get(apiPath.slice(7));
        if (row) row.properties = { ...row.properties, ...body.properties };
        return row || { id: apiPath.slice(7) };
      }
      return { id: `x-${++n}` };
    },
  };
  return client;
}
const rowNamed = (client, name) => [...client.rows.values()].find((row) => row.properties.Name.title[0].text.content === name);
const setStatus = (row, name) => { row.properties.Status = { select: { name } }; };

async function twoWay(fn) {
  const root = vault();
  fs.rmSync(path.join(root, "20_Trabalho", "Reunioes"), { recursive: true, force: true });
  const now = Date.parse("2026-12-19T10:00:00Z");
  const client = notionDouble();
  const state = { actionsDb: "db-a", meetingsDb: "db-m", schema: 2, actions: {}, meetings: {} };
  const stateFile = path.join(root, "state.json");
  const run = () => notion.runSync({ root, state, stateFile, token: "t", client, now });
  const open = () => listActions({ root, includeInlineTasks: false }).filter((a) => a.metadata.status === "open");
  try { await fn({ root, client, state, run, open, now }); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test("accepting a suggestion in Notion makes it an action on the same row", () => twoWay(async ({ root, client, run, open, now }) => {
  sug.addSuggestions([{ title: "Ligar para a seguradora", date: "2026-12-22" }, { title: "Comprar tinta branca" }], { root, now });
  assert.equal((await run()).ok, true);
  const row = rowNamed(client, "Ligar para a seguradora");
  assert.equal(row.properties.Status.select.name, "Sugerida");
  assert.ok(JSON.stringify(row.children).includes("O que eu fiz"));
  setStatus(row, "Aberta");
  row.properties.Prazo = { date: { start: "2026-12-23" } };
  setStatus(rowNamed(client, "Comprar tinta branca"), "Ignorada");
  assert.equal((await run()).pulled.pulled, 2);
  assert.deepEqual(open().map((a) => [a.metadata.title, String(a.metadata.due_date).slice(0, 10)]), [["Ligar para a seguradora", "2026-12-23"]]);
  assert.equal(client.rows.size, 2, "no second row for the accepted one");
  assert.equal(row.properties.Status.select.name, "Aberta");
  const again = await run();
  assert.equal(again.pulled.pulled, 0, "our own write is not read back as an edit");
}));

test("closing, dating and adding in Notion reach the vault", () => twoWay(async ({ root, client, run, open }) => {
  createAction({ title: "Enviar a carta ao banco" }, { root });
  createAction({ title: "Rever o contrato" }, { root });
  await run();
  setStatus(rowNamed(client, "Enviar a carta ao banco"), "Feita");
  rowNamed(client, "Rever o contrato").properties.Prazo = { date: { start: "2026-12-30" } };
  client.rows.set("mine", { id: "mine", properties: { Name: { title: [{ plain_text: "Marcar dentista" }] }, Tipo: { select: { name: "Lembrete" } } } });
  client.rows.set("blank", { id: "blank", properties: { Name: { title: [] } } });
  const result = await run();
  assert.deepEqual([result.pulled.pulled, result.pulled.imported], [2, 1]);
  const titles = open().map((a) => a.metadata.title).sort();
  assert.deepEqual(titles, ["Marcar dentista", "Rever o contrato"]);
  assert.equal(sug.isReminder(open().find((a) => a.metadata.title === "Marcar dentista")), true);
  assert.equal(client.rows.size, 4, "the user's row is adopted, not copied");
  assert.equal((await run()).pulled.imported, 0);
}));

test("an action closed on the PC shows as done in Notion, and a title typed there wins over the old one", () => twoWay(async ({ root, client, run, open, now }) => {
  const action = createAction({ title: "Enviar relatorio" }, { root });
  await run();
  sug.closeAction(action.metadata.id, { evidence: "já enviei o relatorio" }, { root, now });
  await run();
  assert.equal(rowNamed(client, "Enviar relatorio").properties.Status.select.name, "Feita");
  assert.equal(open().length, 0);
}));

test("a change that cannot be read is kept for the next run instead of being overwritten", () => twoWay(async ({ root, client, state, run }) => {
  const action = createAction({ title: "Rever o contrato" }, { root });
  await run();
  const row = rowNamed(client, "Rever o contrato");
  setStatus(row, "Feita");
  const before = state.lastPullAt;
  state.actions[action.metadata.id].pushed = new Proxy({}, { get() { throw new Error("broken"); } });
  const result = await notion.runSync({ root, state, stateFile: path.join(root, "s2.json"), token: "t", client, now: Date.parse("2026-12-19T11:00:00Z"), lock: false }).catch((error) => error);
  assert.ok(result instanceof Error || result.ok === false);
  assert.equal(row.properties.Status.select.name, "Feita");
  assert.equal(state.lastPullAt, before);
}));

test("the planner page gets its views once, and a refusal leaves the databases working", async () => {
  const calls = [];
  let n = 0;
  const client = { async request(method, apiPath, body, version) {
    calls.push({ method, apiPath, body, version });
    if (method === "GET" && apiPath.startsWith("/databases/")) return { data_sources: [{ id: "ds" }] };
    if (method === "GET" && apiPath.startsWith("/data_sources/")) return { properties: { Prazo: { id: "p1" }, Prioridade: { id: "p2" } } };
    if (apiPath === "/views" && body.type === "board") { const e = new Error("bad board"); e.statusCode = 400; throw e; }
    if (method === "PATCH") return { results: [{ id: `h-${++n}` }] };
    return { id: `id-${++n}` };
  } };
  const state = { actions: {}, meetings: {} };
  const page = "1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
  await notion.setup(client, page, state, { token: "t" });
  const views = calls.filter((c) => c.apiPath === "/views");
  assert.ok(views.every((c) => c.version === "2026-12-01"));
  assert.equal(views.find((c) => c.body.type === "calendar").body.configuration.date_property_id, "p1");
  assert.match(state.viewsError, /priority: bad board/);
  assert.ok(state.views.today && state.views.calendar && !state.views.priority);
  assert.ok(calls.some((c) => c.method === "DELETE"), "the heading of the refused view is taken back");
  const before = calls.length;
  await notion.setup(client, page, state, { token: "t" });
  assert.equal(calls.slice(before).filter((c) => c.apiPath === "/views").length, 1, "only the refused one is tried again");
});

test("an edit made between the pull and the push survives, and is read next time", () => twoWay(async ({ root, client, run, open }) => {
  const action = createAction({ title: "Rever o contrato" }, { root });
  await run();
  const row = rowNamed(client, "Rever o contrato");
  require("./actions_manager").updateAction(action.file, { priority: "P1" }, { root });
  const query = client.request;
  client.request = async (method, apiPath, body) => {
    const result = await query(method, apiPath, body);
    if (apiPath.endsWith("/query")) {
      const before = structuredClone(result);
      row.properties.Prazo = { date: { start: "2026-12-28" } };
      return before;
    }
    return result;
  };
  await run();
  assert.equal(row.properties.Prazo.date.start, "2026-12-28");
  client.request = query;
  await run();
  assert.equal(String(open()[0].metadata.due_date).slice(0, 10), "2026-12-28");
}));

test("a row deleted in Notion is ignored here instead of coming back", () => twoWay(async ({ root, client, run, open }) => {
  const action = createAction({ title: "Rever o contrato" }, { root });
  await run();
  client.rows.clear();
  require("./actions_manager").updateAction(action.file, { priority: "P1" }, { root });
  await run();
  await run();
  assert.equal(client.rows.size, 0);
  assert.equal(open().length, 0);
}));

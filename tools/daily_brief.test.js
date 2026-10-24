const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const brief = require("./daily_brief");
const cleanup = require("./backlog_cleanup");
const { reconcileCompletedFromTodoist } = require("./todoist_manager");

function note({ title, agenda = "", resumo = "Resumo curto. Segunda frase. Terceira.", decisions = [], risks = [], extra = [] }) {
  return [
    "---",
    `title: ${title}`,
    "even_brain_processed: true",
    ...extra,
    "---",
    "",
    `# ${title}`,
    "",
    "<!-- even-brain:postprocess:start -->",
    "## Even Brain",
    "",
    "### Resumo",
    "",
    resumo,
    "",
    agenda ? `**Tipo:** status · **Agenda:** ${agenda}` : "**Tipo:** status",
    "",
    "### Decisoes",
    "",
    ...(decisions.length ? decisions.map((d) => `- ${d}`) : ["- Nenhuma decisao detectada."]),
    "",
    "### Riscos, Blockers e Dependencias",
    "",
    ...(risks.length ? risks.map((r) => `- ${r}`) : ["- Nenhum risco detectado."]),
    "<!-- even-brain:postprocess:end -->",
    "",
    "## Transcrição original",
    "",
    "**[00:01]** texto",
    "",
  ].join("\n");
}

function vault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-brief-"));
  fs.mkdirSync(path.join(root, "20_Trabalho", "Reunioes"), { recursive: true });
  fs.mkdirSync(path.join(root, "80_Acoes"), { recursive: true });
  const write = (rel, text) => fs.writeFileSync(path.join(root, rel), text, "utf8");
  return { root, write };
}

function action(id, fields) {
  return { file: `/v/80_Acoes/${id}.md`, metadata: { id, status: "open", priority: "P3", ...fields } };
}

test("seriesKey ignores dash style, session suffixes and dates", () => {
  assert.equal(brief.seriesKey("Atlas - Daily"), brief.seriesKey("Atlas – Daily (Morning session)"));
  assert.equal(brief.seriesKey("Sprint review 21/10"), brief.seriesKey("Sprint Review"));
  assert.notEqual(brief.seriesKey("Atlas - Daily"), brief.seriesKey("Ops weekly meetings"));
});

test("a note without a recorded event gets the closest named event, not the long webinar around it", () => {
  const { root, write } = vault();
  write("20_Trabalho/Reunioes/2026-10-22-09-46-tarefas.md", note({ title: "Tarefas" }));
  const calendar = new Map([["2026-10-22", [
    { date: "2026-10-22", start_time: "09:00", end_time: "10:30", title: "Product Learning Thursdays" },
    { date: "2026-10-22", start_time: "09:45", end_time: "10:00", title: "Atlas - Daily" },
  ]]]);
  const [parsed] = brief.listMeetingNotes(root, { calendar });
  assert.equal(parsed.eventTitle, "Atlas - Daily");
  assert.equal(parsed.time, "09:46");
  assert.equal(parsed.summary, "Resumo curto. Segunda frase.");
});

test("the morning brief links each meeting to the last of its series and its open actions", () => {
  const { root, write } = vault();
  write("20_Trabalho/Reunioes/2026-10-21-09-50-a.md", note({ title: "Daily de terça", agenda: "09:45–10:00 Atlas - Daily", decisions: ["Fechar a sprint."] }));
  write("20_Trabalho/Reunioes/2026-10-22-09-50-b.md", note({ title: "Daily de quarta", extra: ["calendar_event_title: Atlas - Daily"] }));
  write("20_Trabalho/Reunioes/2026-10-22-11-00-c.md", note({ title: "Outra coisa", agenda: "11:00–11:30 Ops weekly" }));
  const notes = brief.listMeetingNotes(root, { calendar: new Map() });
  const actions = [
    action("mine", { title: "Atualizar ABC-308", source: "meeting", source_meeting_id: "20_Trabalho/Reunioes/2026-10-22-09-50-b.md", created_at: "2026-10-22T08:00:00Z" }),
    action("theirs", { title: "Florian verifica logs", source: "meeting", owner: "Florian", tags: ["meeting", "aguardando"], source_meeting_id: "20_Trabalho/Reunioes/2026-10-22-09-50-b.md", created_at: "2026-10-22T08:00:00Z" }),
    action("old", { title: "Pedir acesso", source: "meeting", owner: "Sandi", tags: ["aguardando"], created_at: "2026-10-15T08:00:00Z" }),
    action("due", { title: "Entregar spec", due_date: "2026-10-22", created_at: "2026-10-01T08:00:00Z" }),
    action("ticket", { title: "Revisar ABC-308 no staging", jira_key: "ABC-308", created_at: "2026-10-10T08:00:00Z" }),
  ];
  const agenda = [
    { date: "2026-10-23", start_time: "09:45", end_time: "10:00", title: "Atlas - Daily" },
    { date: "2026-10-23", start_time: "10:30", end_time: "11:00", title: "Busy" },
  ];
  const md = brief.buildMorningBrief({ date: "2026-10-23", agenda, notes, actions, root: "/v" });
  assert.match(md, /### 09:45–10:00 Atlas - Daily/);
  // Wednesday's is the latest occurrence, not Tuesday's.
  assert.match(md, /Última vez \(22\/10\):\*\* \[\[20_Trabalho\/Reunioes\/2026-10-22-09-50-b\|Daily de quarta\]\]/);
  assert.match(md, /Sua ação aberta: \[\[80_Acoes\/mine\|Atualizar ABC-308\]\]/);
  assert.match(md, /Cobrar: \[\[80_Acoes\/theirs\|Florian verifica logs\]\] — Florian/);
  assert.doesNotMatch(md, /### 10:30/);
  assert.match(md, /Blocos ocupados: 10:30–11:00/);
  assert.match(md, /## Vence hoje ou atrasada\n\n- \[ \] \[\[80_Acoes\/due\|Entregar spec\]\] \(prazo 22\/10\)/);
  // Waiting for 8 days: chase it.
  assert.match(md, /## Cobrar[^\n]*\n\n- \[\[80_Acoes\/old\|Pedir acesso\]\] — Sandi/);
  assert.match(md, /## Desde 22\/10\n\n- \[\[20_Trabalho\/Reunioes\/2026-10-22-09-50-b/);
});

test("the standup draft reports the day and what comes next, without other people's actions as mine", () => {
  const notes = [{ rel: "20_Trabalho/Reunioes/2026-10-22-09-50-b.md", date: "2026-10-22", title: "Daily de quarta", eventTitle: "Atlas - Daily", summary: "Status da sprint.", decisions: [], risks: ["Timeout no staging."], type: "status" }];
  const actions = [
    action("done", { title: "Enviar relatório", status: "done", completed_at: "2026-10-22T15:00:00Z" }),
    action("new", { title: "Preparar a demo", source: "meeting", created_at: "2026-10-22T08:00:00Z" }),
    action("theirs", { title: "Florian verifica", source: "meeting", tags: ["aguardando"], created_at: "2026-10-22T08:00:00Z" }),
  ];
  const md = brief.buildStandupDraft({ date: "2026-10-22", notes, actions, root: "/v" });
  assert.match(md, /# Rascunho da daily — sexta, 23\/10/);
  assert.match(md, /Ontem tive 1 reunião \(Atlas - Daily\)\. Concluí Enviar relatório\. Hoje vou preparar a demo\. Ponto de atenção: Timeout no staging\./);
  assert.match(md, /## O que vou fazer\n\n- \[\[80_Acoes\/new\|Preparar a demo\]\]\n/);
  assert.match(md, /Aguardando: \[\[80_Acoes\/theirs/);
});

test("the standup run late (next morning or on the weekend) is still about the last workday", () => {
  // Thursday 18:30 Paris: about Thursday.
  assert.equal(brief.defaultDate("standup", Date.parse("2026-10-22T16:30:00Z")), "2026-10-22");
  // Friday 08:00 Paris (PC was off at 18:00): still Thursday.
  assert.equal(brief.defaultDate("standup", Date.parse("2026-10-23T06:00:00Z")), "2026-10-22");
  // Saturday afternoon: Friday, so Monday's draft is not overwritten by an empty day.
  assert.equal(brief.defaultDate("standup", Date.parse("2026-10-24T14:00:00Z")), "2026-10-23");
  assert.equal(brief.nextWorkday("2026-10-23"), "2026-10-26");
  assert.equal(brief.defaultDate("morning", Date.parse("2026-10-23T06:00:00Z")), "2026-10-23");
});

test("the weekly status covers Monday to Friday only", () => {
  const notes = [
    { rel: "r/2026-10-19.md", date: "2026-10-19", title: "Segunda", summary: "S1.", decisions: ["Decisão da semana."], risks: [], type: "refinamento" },
    { rel: "r/2026-10-16.md", date: "2026-10-16", title: "Semana passada", summary: "S0.", decisions: ["Decisão antiga."], risks: [], type: "status" },
  ];
  const actions = [action("d", { title: "Feita na quarta", status: "done", completed_at: "2026-10-21T10:00:00Z" })];
  const md = brief.buildWeeklyStatus({ date: "2026-10-23", notes, actions, root: "/v" });
  assert.match(md, /semana 43 \(19\/10 a 23\/10\)/);
  assert.match(md, /Decisão da semana/);
  assert.doesNotMatch(md, /Decisão antiga/);
  assert.match(md, /1 reuniões gravadas · 1 ações concluídas/);
  assert.match(md, /\*\*refinamento\*\* \(1\)/);
});

test("backlog cleanup archives old captures and stale meeting actions, never priorities, deadlines or waiting items", () => {
  const now = Date.parse("2026-10-22T12:00:00Z");
  const days = (n) => new Date(now - n * 86400000).toISOString();
  const actions = [
    action("cap-old", { source: "capture", created_at: days(20) }),
    action("cap-new", { source: "capture", created_at: days(5) }),
    action("meet-old", { source: "meeting", created_at: days(70) }),
    action("meet-mid", { source: "meeting", created_at: days(40) }),
    action("p1", { source: "capture", priority: "P1", created_at: days(90) }),
    action("due", { source: "meeting", due_date: "2026-08-01", created_at: days(90) }),
    action("wait", { source: "meeting", tags: ["aguardando"], created_at: days(90) }),
    action("doing", { source: "meeting", status: "in_progress", created_at: days(90) }),
    action("nodate", { source: "capture" }),
  ];
  const plan = cleanup.planCleanup(actions, now);
  assert.deepEqual(plan.map((p) => p.action.metadata.id), ["cap-old", "meet-old"]);
});

test("backlog cleanup keeps an action open when closing its Todoist task fails", async () => {
  const { root, write } = vault();
  const file = path.join(root, "80_Acoes", "a.md");
  write("80_Acoes/a.md", "---\nid: a\ntitle: A\ntype: action\nstatus: open\nsource: capture\ntodoist_task_id: \"123\"\n---\n");
  const failing = async () => { const e = new Error("boom"); e.statusCode = 500; throw e; };
  const plan = [{ action: { file, metadata: { id: "a", todoist_task_id: "123" } }, reason: "x" }];
  const [result] = await cleanup.applyCleanup(plan, { root, closeTodoist: true, closeTask: failing });
  assert.equal(result.archived, false);
  assert.match(fs.readFileSync(file, "utf8"), /status: open/);
  const gone = async () => { const e = new Error("gone"); e.statusCode = 404; throw e; };
  const [second] = await cleanup.applyCleanup(plan, { root, closeTodoist: true, closeTask: gone });
  assert.equal(second.todoist, "already_gone");
  assert.match(fs.readFileSync(file, "utf8"), /status: ignored/);
  assert.match(fs.readFileSync(file, "utf8"), /archived_reason: backlog_cleanup/);
});

test("an action closed in Todoist becomes done in the vault, but not one linked after the last read", () => {
  const { root, write } = vault();
  write("80_Acoes/closed.md", "---\nid: closed\ntitle: Fechada no Todoist\ntype: action\nstatus: open\ntodoist_task_id: \"111\"\ntodoist_last_sync_at: \"2026-10-20T08:00:00Z\"\n---\n");
  write("80_Acoes/active.md", "---\nid: active\ntitle: Ainda ativa\ntype: action\nstatus: open\ntodoist_task_id: \"222\"\ntodoist_last_sync_at: \"2026-10-20T08:00:00Z\"\n---\n");
  write("80_Acoes/fresh.md", "---\nid: fresh\ntitle: Criada depois\ntype: action\nstatus: open\ntodoist_task_id: \"333\"\ntodoist_last_sync_at: \"2026-10-22T10:30:00Z\"\n---\n");
  const cache = { ok: true, stale: false, last_successful_sync_at: "2026-10-22T10:00:00Z", tasks: [{ id: "222" }] };
  const { reconciled } = reconcileCompletedFromTodoist({ root, cache });
  assert.deepEqual(reconciled.map((r) => r.title), ["Fechada no Todoist"]);
  assert.match(fs.readFileSync(path.join(root, "80_Acoes", "closed.md"), "utf8"), /status: done/);
  assert.match(fs.readFileSync(path.join(root, "80_Acoes", "fresh.md"), "utf8"), /status: open/);
  // A failed or stale read proves nothing.
  assert.equal(reconcileCompletedFromTodoist({ root, cache: { ...cache, ok: false } }).skipped, "cache_not_fresh");
});

test("the day's conversations: the user's own messages of that day, split into work and personal", () => {
  const { root, write } = vault();
  const conv = (folder, name, domain, lines) => {
    fs.mkdirSync(path.join(root, "90_Imports", "ChatGPT", folder), { recursive: true });
    write(`90_Imports/ChatGPT/${folder}/${name}.md`, [
      "---", `title: "${name}"`, `domain: ${domain}`, `ai_project: "${folder}"`, `conversation_id: "${name}"`, "---", "", `# ${name}`, "", "## Transcricao normalizada", "",
      ...lines, "",
    ].join("\n"));
  };
  conv("Data Hub", "ABC-51 access", "trabalho", [
    "**Usuario:** <!--t:2026-10-21T09:00:00Z--> ontem: revisar a spec",
    "",
    "**Usuario:** <!--t:2026-10-22T08:00:00Z--> terminei a spec do ABC-51 e mandei para a Ana",
    "",
    "**ChatGPT:** <!--t:2026-10-22T08:00:05Z--> Ótimo, eu terminei também.",
    "",
    "**Usuario:** <!--t:2026-10-22T09:00:00Z--> agora me ajude com o swagger",
  ]);
  // Most of this project is personal, so one chat mislabelled as work stays personal.
  for (const n of ["a", "b", "c"]) conv("Familia", `casa-${n}`, "pessoal", ["**Usuario:** <!--t:2026-09-01T10:00:00Z--> oi"]);
  conv("Familia", "doce de leite", "trabalho", ["**Usuario:** <!--t:2026-10-22T19:00:00Z--> reclamar do doce de leite"]);
  const convs = brief.conversationActivity(root, { from: "2026-10-22", to: "2026-10-22" });
  const olm = convs.find((c) => c.title === "ABC-51 access");
  assert.equal(olm.messages.length, 2, "only the user's messages of that day");
  assert.deepEqual(olm.selfReports.map((m) => m.text), ["terminei a spec do ABC-51 e mandei para a Ana"]);
  assert.ok(!convs.some((c) => c.title.startsWith("casa-")), "no message that day");

  const md = brief.buildStandupDraft({ date: "2026-10-22", notes: [], actions: [], conversations: convs, root });
  assert.match(md, /Pelo que registrei: terminei a spec do ABC-51 e mandei para a Ana\./);
  assert.match(md, /### Nas conversas com IA \(trabalho\)\n\n- \[\[90_Imports\/ChatGPT\/Data Hub\/ABC-51 access\|ABC-51 access\]\] · Data Hub\n  - Você disse: “terminei a spec/);
  assert.match(md, /## Fora do trabalho \(não entra na fala\)\n\n- \[\[90_Imports\/ChatGPT\/Familia\/doce de leite/);
});

test("the first Todoist reconcile does not date old closures as today; later ones do", () => {
  const { root, write } = vault();
  fs.mkdirSync(path.join(root, "99_Config"), { recursive: true });
  write("80_Acoes/old.md", "---\nid: old\ntitle: Fechada em julho\ntype: action\nstatus: open\ntodoist_task_id: \"1\"\ntodoist_last_sync_at: \"2026-07-01T08:00:00Z\"\n---\n");
  const cache = { ok: true, stale: false, last_successful_sync_at: "2026-10-22T10:00:00Z", tasks: [] };
  assert.equal(reconcileCompletedFromTodoist({ root, cache }).firstPass, true);
  assert.match(fs.readFileSync(path.join(root, "80_Acoes", "old.md"), "utf8"), /completed_at: ""/);
  write("80_Acoes/new.md", "---\nid: new\ntitle: Fechada hoje\ntype: action\nstatus: open\ntodoist_task_id: \"2\"\ntodoist_last_sync_at: \"2026-10-22T09:00:00Z\"\n---\n");
  const later = { ...cache, last_successful_sync_at: "2026-10-22T11:00:00Z" };
  assert.equal(reconcileCompletedFromTodoist({ root, cache: later }).firstPass, false);
  assert.match(fs.readFileSync(path.join(root, "80_Acoes", "new.md"), "utf8"), /completed_at: "?2026-10-22T11:00:00Z/);
});

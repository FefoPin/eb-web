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

test("unreviewed decision candidates older than 14 days move to 00_Inbox/Arquivo, body untouched", async () => {
  const { root, write } = vault();
  fs.mkdirSync(path.join(root, "00_Inbox"), { recursive: true });
  const candidate = (created, extra = "") => [
    "---", 'title: "vamos usar o endpoint novo"', "type: decision-candidate", "reviewed: false", "status: rascunho",
    `created_at: "${created}"`, extra, "---", "", "# Decisão candidata", "", "status: este texto do corpo não muda", "",
  ].filter((line) => line !== null).join("\n");
  write("00_Inbox/old.md", candidate("2026-09-01T10:00:00Z"));
  write("00_Inbox/new.md", candidate("2026-10-20T10:00:00Z"));
  write("00_Inbox/reviewed.md", candidate("2026-09-01T10:00:00Z").replace("reviewed: false", "reviewed: true"));
  write("00_Inbox/note.md", "---\ntitle: Nota do usuário\n---\ntexto\n");
  const now = Date.parse("2026-10-22T12:00:00Z");
  const plan = cleanup.planDecisionCleanup(root, now);
  assert.deepEqual(plan.map((p) => path.basename(p.file)), ["old.md"]);
  const [result] = await cleanup.applyDecisionCleanup(plan, { root, now });
  assert.equal(result.archived, true);
  assert.equal(fs.existsSync(path.join(root, "00_Inbox", "old.md")), false);
  const moved = fs.readFileSync(path.join(root, "00_Inbox", "Arquivo", "old.md"), "utf8");
  assert.match(moved, /^---\n[\s\S]*status: arquivada\narchived_reason: backlog_cleanup\narchived_note: "decisão candidata não revisada há 51 dias"/);
  assert.match(moved, /\nstatus: este texto do corpo não muda\n/);
  assert.equal((moved.match(/^status:/gm) || []).length, 2, "one status in the frontmatter, the body line untouched");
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

test("the pre-meeting recap: last occurrence, decisions, my actions and who to chase, as plain lines", () => {
  const notes = [{ rel: "20_Trabalho/Reunioes/2026-10-22-09-50-b.md", date: "2026-10-22", title: "Daily de quarta", eventTitle: "Atlas - Daily", summary: "Status da sprint.", decisions: ["Fechar a sprint.", "Adiar a demo.", "Terceira."], risks: [], type: "status" }];
  const meeting = "20_Trabalho/Reunioes/2026-10-22-09-50-b.md";
  const actions = [
    action("mine", { title: "Atualizar ABC-308.", source: "meeting", source_meeting_id: meeting }),
    action("theirs", { title: "Verificar logs", source: "meeting", owner: "Florian", tags: ["aguardando"], source_meeting_id: meeting }),
    action("nobody", { title: "Pedir acesso", source: "meeting", owner: "Responsável não mencionado", tags: ["aguardando"], source_meeting_id: meeting }),
  ];
  const recap = brief.meetingRecap({ event: { date: "2026-10-23", start_time: "09:45", title: "Atlas – Daily" }, notes, actions });
  assert.deepEqual(recap.lines, [
    "Última vez (22/10): Status da sprint.",
    "Decidido: Fechar a sprint.",
    "Decidido: Adiar a demo.",
    "Sua ação: Atualizar ABC-308",
    "Cobrar: Verificar logs — Florian",
    "Cobrar: Pedir acesso",
  ]);
  assert.equal(recap.lastRel, meeting);
  assert.equal(brief.meetingRecap({ event: { date: "2026-10-23", title: "Busy" }, notes, actions }), null);
  assert.deepEqual(brief.meetingRecap({ event: { date: "2026-10-23", title: "Kickoff novo" }, notes, actions }).lines, ["Primeira vez desta série no vault."]);
});

test("history without an event title: a daily is found by its slot, a weekly only on its weekday", () => {
  const untitled = (date, time, title) => ({ rel: `r/${date}-${time}.md`, date, time, title, eventTitle: "", summary: `${title}.`, decisions: [], risks: [], nextSteps: [] });
  const notes = [
    untitled("2026-10-16", "10:31", "Ops: semana passada, sexta"),
    untitled("2026-10-16", "14:05", "Demo de vouchers"),
    untitled("2026-10-20", "09:49", "Daily de terça"),
    untitled("2026-10-20", "10:24", "Outra de terça"),
    untitled("2026-10-22", "09:46", "Daily de quinta"),
    untitled("2026-10-22", "11:31", "Sem relação"),
  ];
  const daily = brief.lastOfSeries("Atlas - Daily", notes, "2026-10-26", "09:45");
  assert.equal(daily.title, "Daily de quinta");
  assert.equal(daily.bySlot, true);
  // A Friday weekly at 10:30 skips Tuesday's 10:24 and finds last Friday's.
  assert.equal(brief.lastOfSeries("Ops weekly", notes, "2026-10-23", "10:30").title, "Ops: semana passada, sexta");
  // Same weekday and hour, but the note never names the event: a one-off, not the series.
  assert.equal(brief.lastOfSeries("Sync - QTZ Permission", notes, "2026-10-23", "14:15"), null);
  // Nothing within 15 minutes: no guess.
  assert.equal(brief.lastOfSeries("Atlas - Daily", notes, "2026-10-26", "08:00"), null);
  // A titled note of the series always wins over a slot guess.
  const titled = [...notes, { ...untitled("2026-10-19", "14:00", "Com título"), eventTitle: "Atlas - Daily" }];
  assert.equal(brief.lastOfSeries("Atlas - Daily", titled, "2026-10-26", "09:45").title, "Com título");
  const recap = brief.meetingRecap({ event: { date: "2026-10-26", start_time: "09:45", title: "Atlas - Daily" }, notes, actions: [] });
  assert.equal(recap.lines[0], "Última vez (22/10, provável): Daily de quinta.");
});

test("the personal weekly covers Monday to Sunday, outside work, grouped by subject", () => {
  const conversations = [
    { rel: "90_Imports/ChatGPT/Familia/escola.md", title: "Escola", project: "Familia", domain: "pessoal", projectDomain: "pessoal", summary: "Matrícula feita. Outra frase.", messages: [{ text: "x" }], selfReports: [{ text: "mandei os documentos da escola" }] },
    { rel: "90_Imports/ChatGPT/Familia/ferias.md", title: "Férias", project: "Familia", domain: "pessoal", projectDomain: "pessoal", summary: "", messages: [{ text: "y" }], selfReports: [] },
    { rel: "90_Imports/Claude/Sem projeto/receita.md", title: "Receita", project: "", domain: "pessoal", projectDomain: "", summary: "", messages: [{ text: "z" }], selfReports: [] },
    { rel: "90_Imports/ChatGPT/Data Hub/ABC-9.md", title: "ABC-9 spec", project: "Data Hub", domain: "trabalho", projectDomain: "trabalho", summary: "", messages: [{ text: "w" }], selfReports: [] },
  ];
  const actions = [
    action("done", { title: "Renovar seguro", project: "Administrativo", status: "done", completed_at: "2026-10-25T10:00:00Z" }),
    action("due", { title: "Pagar imposto", project: "Finance / Taxes", due_date: "2026-10-30" }),
    action("later", { title: "Trocar pneus", project: "Personal", due_date: "2026-11-20", created_at: "2026-10-21T10:00:00Z" }),
    action("work", { title: "Revisar ABC-9", project: "Personal", due_date: "2026-10-28" }),
    action("meeting", { title: "Preparar demo", project: "Personal", source: "meeting", due_date: "2026-10-28" }),
    action("import", { title: "Algo capturado", project: "ChatGPT Import", due_date: "2026-10-28" }),
  ];
  const workouts = [
    { status: "finished", routineTitle: "Treino A", startedAt: "2026-10-21T17:00:00Z", endedAt: "2026-10-21T18:00:00Z", summary: { durationMinutes: 55, sets: 18 } },
    { status: "finished", routineTitle: "Treino B", endedAt: "2026-10-18T18:00:00Z", summary: {} },
  ];
  const md = brief.buildPersonalWeekly({ date: "2026-10-25", conversations, actions, workouts, root: "/v" });
  assert.match(md, /semana 43 \(19\/10 a 25\/10\)/);
  assert.match(md, /3 conversas pessoais · 1 treino · 1 pendência resolvida · 1 com prazo até 01\/11/);
  assert.match(md, /### Familia \(2\)\n\n- \[\[90_Imports\/ChatGPT\/Familia\/escola\|Escola\]\] — Matrícula feita\.\n  - Você disse: “mandei os documentos da escola”/);
  // "Sem projeto" comes last, and work never appears.
  assert.ok(md.indexOf("### Sem projeto") > md.indexOf("### Familia"));
  assert.doesNotMatch(md, /ABC-9|Preparar demo|Algo capturado/);
  assert.match(md, /## Treinos\n\n- 21\/10 Treino A · 55 min · 18 séries\n\n/);
  assert.match(md, /## Prazos até a próxima semana\n\n- \[ \] \[\[80_Acoes\/due\|Pagar imposto\]\] \(prazo 30\/10\)\n\n/);
  assert.match(md, /## Novas pendências\n\n- \[\[80_Acoes\/later\|Trocar pneus\]\]/);
  // Run on Monday, it is about the week that just ended; on Sunday, about this one.
  assert.equal(brief.defaultDate("personal", Date.parse("2026-10-26T06:45:00Z")), "2026-10-25");
  assert.equal(brief.defaultDate("personal", Date.parse("2026-10-25T18:00:00Z")), "2026-10-25");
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

test("what others took on is read from the meeting note, and older linked lines are left to their action files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eb-brief-waiting-"));
  try {
    const dir = path.join(root, "20_Trabalho", "Reunioes");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "2026-12-18-10-00-sync.md"), [
      "---", "title: Sync", "---", "", "### Acoes Extraidas", "", "**Minhas:**", "- Enviar o resumo (amanha).", "",
      "**Aguardando outros:**", "- Verificar os logs (Florian, sexta). [ABC-1](https://jira.example.test/browse/ABC-1)",
      "- [[80_Acoes/2026-12-01-antiga]] - Antiga (Ana).", "", "### Riscos", "", "- Nenhum.", "",
    ].join("\n"), "utf8");
    const notes = brief.listMeetingNotes(root, { calendar: new Map() });
    const waiting = brief.waitingFromNotes(notes);
    assert.deepEqual(waiting.map((a) => [a.metadata.title, a.metadata.owner]), [["Verificar os logs", "Florian"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

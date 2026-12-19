"use strict";

// The November 2026 improvement plan: "Go to" menu, sets marked on the G2,
// Cockpit body row and battery, Reader auto-scroll, capture-noise cleanup,
// health answers in Search and the set log on the PC.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("./mobile_g2_display_core.cjs");
const { stripCaptureNoise, conversationSections } = require("./reader_text.cjs");
const healthAnswer = require("./health_answer");
const { createSetLog, nameKey } = require("./workout/set_log");

const PLAN = {
  workouts: [
    {
      code: "T1",
      focus: "Quadríceps + panturrilha",
      exercises: [
        { id: "t1-agach", name: "Agachamento livre", sets: 3, reps: "8-10", rest_seconds: 120, notes: "Descanso 90-120s." },
        { id: "t1-leg", name: "Leg press", sets: 3, reps: "10-12", rest_seconds: 90 },
      ],
    },
  ],
};

function detailState(exerciseId = "t1-agach") {
  return core.normalizeState({
    route: "exercise_detail",
    activePage: core.PAGE_INDEX.workout,
    workoutCode: "T1",
    exerciseId,
    history: [{ route: "workout", activePage: 2 }, { route: "workout_list", activePage: 2 }, { route: "exercises", activePage: 2, workoutCode: "T1" }],
  });
}

// --- Go to menu ----------------------------------------------------------------

test("every screen's menu fits the SDK: ≤10 items, ≤32 bytes, unique ids", () => {
  const routes = ["cockpit", "search", "workout", "exercise_detail", "health", "health_pages", "system", "mobile_meetings", "reader", "reader_library", "reader_page"];
  for (const route of routes) {
    const state = core.normalizeState({ route, activePage: core.PAGE_INDEX[route] ?? 0, workoutCode: "T1", exerciseId: "t1-agach" });
    const { items } = core.contextualMenu(state, { workoutPlan: PLAN });
    assert.ok(items.length <= 10, `${route}: ${items.length} items`);
    assert.equal(new Set(items.map((item) => item.id)).size, items.length, `${route}: duplicate id`);
    for (const item of items) assert.ok(Buffer.byteLength(item.name, "utf8") <= 32, `${route}: "${item.name}" too long`);
  }
});

test("the menu offers all seven products and is identical on the carousel roots", () => {
  const state = core.normalizeState({ route: "workout", activePage: core.PAGE_INDEX.workout });
  const names = core.contextualMenu(state, {}).items.map((item) => item.name);
  for (const title of ["Overview", "Search", "Workout", "Health", "System", "Meetings", "Reader"]) assert.ok(names.includes(`Go to ${title}`), title);
  // A menu that differs between products forces a page rebuild after every
  // swipe, and that rebuild swallowed the next swipe. Search keeps its one
  // pre-existing extra ("Ask Even Brain").
  const ids = (route) => core.contextualMenu(core.normalizeState({ route, activePage: core.PAGE_INDEX[route] }), {}).items.map((item) => item.id).join(",");
  const roots = ["cockpit", "workout", "health", "system", "mobile_meetings", "reader"].map(ids);
  assert.equal(new Set(roots).size, 1, roots.join("\n"));
});

test("Go to lands on the product root with a clean history", () => {
  const state = detailState();
  const result = core.reduceMenuSelection(state, core.MENU_ACTIONS.GOTO_READER, { workoutPlan: PLAN });
  assert.equal(result.handled, true);
  assert.equal(result.state.route, "reader");
  assert.equal(result.state.activePage, core.PAGE_INDEX.reader);
  assert.deepEqual(result.state.history, []);
  assert.deepEqual(result.effect, { type: "reader_refresh" });
  const health = core.reduceMenuSelection(state, core.MENU_ACTIONS.GOTO_HEALTH, {});
  assert.equal(health.state.route, "health");
  assert.deepEqual(health.effect, { type: "health_refresh" });
  // Deep inside a product, "Go to" that same product returns to its root.
  assert.ok(core.contextualMenu(state, { workoutPlan: PLAN }).items.some((item) => item.name === "Go to Workout"));
});

test("a live meeting still owns the menu", () => {
  const names = core.contextualMenu(core.normalizeState({ route: "reader", activePage: 6 }), { mobileMeeting: { id: "m1", phase: "LISTENING" } }).items.map((item) => item.name);
  assert.ok(names.includes("Finish conversation"));
  assert.ok(!names.some((name) => name.startsWith("Go to")));
});

// --- Sets on the G2 -------------------------------------------------------------

test("Press on an exercise marks a set with its prescribed rest", () => {
  const { effect } = core.reduceGesture(detailState(), "tap", { workoutPlan: PLAN });
  assert.deepEqual(effect, { type: "workout_set_done", workoutCode: "T1", exerciseId: "t1-agach", exerciseName: "Agachamento livre", sets: 3, restSeconds: 120 });
});

test("the detail shows sets done, the rest countdown and the last weight", () => {
  const now = Date.parse("2026-11-17T18:00:00Z");
  const context = {
    workoutPlan: PLAN,
    nowMs: now,
    workoutLog: {
      date: "2026-11-17",
      exercises: { "t1-agach": { sets: [{ n: 1 }, { n: 2 }] } },
      restEndsAt: now + 72000,
      last: { [nameKey("Agachamento livre")]: { label: "60 kg × 8" } },
    },
  };
  const { body, footer } = core.renderG2Display(detailState(), context);
  const rows = body.split("\n");
  assert.equal(rows[0], "3 × 8-10");
  assert.equal(rows[1], "SETS 2/3 DONE · REST 1:12");
  assert.ok(rows.includes("Last: 60 kg × 8"), body);
  assert.ok(rows.length <= 6);
  assert.match(footer, /Press set done/);

  const over = core.renderG2Display(detailState(), { ...context, nowMs: now + 80000 }).body.split("\n")[1];
  assert.equal(over, "SETS 2/3 DONE · REST OVER, GO");
  const gone = core.renderG2Display(detailState(), { ...context, nowMs: now + 72000 + 61000 }).body.split("\n")[1];
  assert.equal(gone, "SETS 2/3 DONE");
  const all = core.renderG2Display(detailState(), { ...context, nowMs: now + 200000, workoutLog: { ...context.workoutLog, exercises: { "t1-agach": { sets: [{}, {}, {}] } } } }).body.split("\n")[1];
  assert.equal(all, "ALL 3 SETS DONE · SWIPE NEXT");
});

test("the rest follows the wearer to the next exercise", () => {
  const now = 1_000_000;
  const context = { workoutPlan: PLAN, nowMs: now, workoutLog: { exercises: { "t1-agach": { sets: [{}] } }, restEndsAt: now + 30000 } };
  const body = core.renderG2Display(detailState("t1-leg"), context).body.split("\n");
  assert.equal(body[1], "SETS 0/3 DONE · REST 0:30");
});

test("without a log the detail is unchanged", () => {
  const body = core.renderG2Display(detailState(), { workoutPlan: PLAN }).body;
  assert.ok(!/SETS|REST OVER/.test(body), body);
});

test("menu set actions are expressed as effects, and only on the detail", () => {
  const state = detailState();
  assert.equal(core.reduceMenuSelection(state, core.MENU_ACTIONS.WORKOUT_SET_DONE, { workoutPlan: PLAN }).effect.type, "workout_set_done");
  assert.deepEqual(core.reduceMenuSelection(state, core.MENU_ACTIONS.WORKOUT_UNDO_SET, { workoutPlan: PLAN }).effect, { type: "workout_set_undo", workoutCode: "T1", exerciseId: "t1-agach", exerciseName: "Agachamento livre" });
  assert.deepEqual(core.reduceMenuSelection(state, core.MENU_ACTIONS.WORKOUT_SKIP_REST, { workoutPlan: PLAN }).effect, { type: "workout_rest_skip" });
  const elsewhere = core.reduceMenuSelection(core.normalizeState({ route: "cockpit" }), core.MENU_ACTIONS.WORKOUT_SET_DONE, { workoutPlan: PLAN });
  assert.equal(elsewhere.effect, null);
});

// --- Cockpit ----------------------------------------------------------------------

test("Cockpit adds one body row from health and today's sets, and the G2 battery", () => {
  const context = {
    glassesBattery: 82,
    health: {
      today: "2026-11-17",
      coverage: { days: 400 },
      last_night: { date: "2026-11-17", asleep_min: 432 },
      today_activity: { date: "2026-11-17", steps: 8400 },
      workouts: { recent: [] },
    },
    workoutLog: { exercises: { a: { sets: [{}, {}] }, b: { sets: [{}] } } },
  };
  const { header: status, body } = core.renderG2Display(core.normalizeState({ route: "cockpit" }), context);
  assert.match(status, /COCKPIT 1\/7 · G2 82%/);
  assert.equal(body.split("\n").pop(), "SLEEP 7h12 · 8.4k steps · 3 sets today");
  const plain = core.renderG2Display(core.normalizeState({ route: "cockpit" }), {});
  assert.ok(!/SLEEP|G2 \d/.test(`${plain.header}\n${plain.body}`), "no health, no battery: Cockpit as before");
});

// --- Reader auto-scroll ----------------------------------------------------------

function readerContext(extra = {}) {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
  return {
    reader: {
      open: { id: "d1", kind: "document", title: "Doc", status: "ready", sections: [{ heading: "One", text: `${words}\n\n${words}\n\n${words}` }, { heading: "Two", text: words }] },
    },
    ...extra,
  };
}
const readerState = core.normalizeState({ route: "reader_page", activePage: core.PAGE_INDEX.reader, readerItemId: "d1", readerKind: "document" });

test("auto-scroll paces each page by its words and stops on the last page", () => {
  assert.equal(core.readerAutoAdvanceMs(readerState, readerContext()), 0, "off unless enabled");
  const ms = core.readerAutoAdvanceMs(readerState, readerContext({ readerAutoScroll: true }));
  assert.ok(ms >= 4000 && ms <= 40000, String(ms));
  const faster = core.readerAutoAdvanceMs(readerState, readerContext({ readerAutoScroll: true, readerWpm: 400 }));
  assert.ok(faster < ms);
  const pages = core.readerPages(readerContext().reader.open);
  const lastPage = core.normalizeState({ ...readerState, semanticPageIndex: pages.length - 1 });
  assert.equal(core.readerAutoAdvanceMs(lastPage, readerContext({ readerAutoScroll: true })), 0);
  assert.match(core.renderG2Display(readerState, readerContext({ readerAutoScroll: true })).footer, /^AUTO \d+s · /);
});

test("the Reader menu toggles auto-scroll", () => {
  const off = core.contextualMenu(readerState, readerContext()).items.map((item) => item.name);
  assert.ok(off.includes("Auto-scroll pages"));
  const on = core.contextualMenu(readerState, readerContext({ readerAutoScroll: true })).items.map((item) => item.name);
  assert.ok(on.includes("Stop auto-scroll"));
  assert.deepEqual(core.reduceMenuSelection(readerState, core.MENU_ACTIONS.READER_AUTOSCROLL, readerContext()).effect, { type: "reader_autoscroll", on: true });
  const library = core.reduceMenuSelection(readerState, core.MENU_ACTIONS.READER_LIBRARY, readerContext({ readerAutoScroll: true }));
  assert.equal(library.state.route, "reader_library");
  assert.equal(library.state.history[0].route, "reader");
  assert.deepEqual(library.effect, { type: "reader_autoscroll", on: false });
});

// --- Capture noise -----------------------------------------------------------------

test("bare svg icon tokens are removed from captured web pages", () => {
  assert.equal(stripCaptureNoise("Le Cannet svg ## Accessibilité svg Rez-de-chaussée"), "Le Cannet ## Accessibilité Rez-de-chaussée");
  assert.equal(stripCaptureNoise("RD Tag Manager svg svgPrimary User"), "RD Tag Manager Primary User");
  assert.equal(stripCaptureNoise("até 100 recursos) svg svg 10 tarefas"), "até 100 recursos) 10 tarefas");
});

test("svg as a real word is kept", () => {
  for (const text of ["salve como um arquivo svg para o logo", "export as svg.", "use svgs and svg-icons", "<svg viewBox>"]) assert.equal(stripCaptureNoise(text), text);
});

test("conversation sections come out clean", () => {
  const { sections } = conversationSections([{ role: "user", text: "Endereço?" }, { role: "assistant", text: "Le Cannet svg ## Accessibilité" }], { assistantLabel: "ChatGPT" });
  assert.ok(!/\bsvg\b/.test(sections.map((s) => s.text).join("\n")));
});

// --- Health answers ----------------------------------------------------------------

const SUMMARY = {
  today: "2026-11-17",
  coverage: { days: 700, last_day: "2026-11-17" },
  last_night: { date: "2026-11-17", asleep_min: 400, deep_min: 60, rem_min: 90, core_min: 250, start: "23:10", end: "06:00" },
  nights: [{ date: "2026-11-17", asleep_min: 400 }, { date: "2026-11-16", asleep_min: 350 }, { date: "2026-11-15", asleep_min: 470 }],
  today_activity: { date: "2026-11-17", steps: 9100, exercise_min: 25 },
  averages: { sleep_7: 407, sleep_90: 395, steps_7: 8800, resting_hr_7: 55, resting_hr_90: 57, bedtime_14: "23:05" },
  body: { weight_kg: 78.4, weight_date: "2026-11-10", weight_change_90: -1.6 },
  workouts: { recent: [{ date: "2026-11-16", type: "Strength", duration_min: 55 }], week_count: 2, weekly_avg_12: 3.4 },
  trend: [{ month: "2026-10", sleep_min: 390, steps: 8000 }, { month: "2026-11", sleep_min: 405, steps: 8700 }],
};

test("health questions are recognised; workout prescriptions are not", () => {
  for (const q of ["como dormi esta semana?", "Quantos passos dei hoje", "minha frequência cardíaca", "quanto eu peso agora", "treinei quantas vezes?", "How did I sleep?"]) assert.ok(healthAnswer.isHealthQuery(q), q);
  for (const q of ["qual o peso do supino no treino 2", "qual meu treino hoje", "quem é a Neide"]) assert.ok(!healthAnswer.isHealthQuery(q), q);
});

test("the sleep answer reads like a person, with the week's best and worst", () => {
  const week = healthAnswer.answerHealthQuestion("como dormi esta semana?", SUMMARY);
  assert.match(week.answer, /^Sono na semana: média 6h47 \(90 dias: 6h35\)\./);
  assert.match(week.answer, /Melhor noite dom 15\/11 7h50; pior seg 16\/11 5h50\./);
  assert.match(week.answer, /Fonte: Apple Health/);
  const night = healthAnswer.answerHealthQuestion("como dormi", SUMMARY);
  assert.match(night.shortAnswer, /^Última noite \(ter 17\/11\): 6h40 dormindo, das 23:10 às 06:00\./);
  const weight = healthAnswer.answerHealthQuestion("quanto eu peso", SUMMARY);
  assert.match(weight.answer, /78\.4 kg .*−1\.6 kg em 90 dias/);
});

test("with no data the answer says how to import, without inventing numbers", () => {
  const empty = healthAnswer.answerHealthQuestion("como dormi", {});
  assert.match(empty.answer, /sincronização automática/);
  assert.match(empty.answer, /Exportar Todos os Dados de Saúde/);
  assert.ok(!/\d+h\d\d/.test(empty.answer));
});

test("the provider routes health questions before workout and never logs them", () => {
  const src = fs.readFileSync(path.join(__dirname, "g2_static_provider.js"), "utf8");
  const healthAt = src.indexOf("if (healthAnswer.isHealthQuery(cleanQuestion))");
  const workoutAt = src.indexOf("if (isWorkoutQuery(cleanQuestion))");
  assert.ok(healthAt > 0 && healthAt < workoutAt, "health route must run before the workout route");
  const block = src.slice(healthAt, workoutAt);
  assert.ok(!block.includes("appendBrainInteraction"), "health answers must not be written to the vault interaction log");
});

// --- Set log --------------------------------------------------------------------

test("the set log records once per client id, undoes, and remembers the last weight", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eb-setlog-"));
  try {
    const log = createSetLog({ dir });
    const base = { profile: "primary", workoutCode: "T1", exerciseId: "t1-agach", exerciseName: "Agachamento livre" };
    log.add({ ...base, date: "2026-11-10", id: "a", weightKg: 60, reps: 8 });
    log.add({ ...base, date: "2026-11-10", id: "a", weightKg: 60, reps: 8 });
    log.add({ ...base, date: "2026-11-10", id: "b", weightKg: 62.5, reps: 8 });
    assert.equal(log.day({ profile: "primary", date: "2026-11-10" }).exercises["t1-agach"].sets.length, 2, "a retried id is one set");

    const today = log.add({ ...base, date: "2026-11-17", id: "c" });
    assert.equal(today.exercises["t1-agach"].sets.length, 1);
    assert.deepEqual(log.last({ profile: "primary", before: "2026-11-17" }), { [nameKey("Agachamento livre")]: { label: "62,5 kg × 8", date: "2026-11-10" } });

    const weighed = log.setWeight({ ...base, date: "2026-11-17", weightKg: 65 });
    assert.equal(weighed.exercises["t1-agach"].sets[0].weightKg, 65);
    assert.equal(log.undo({ ...base, date: "2026-11-17" }).exercises["t1-agach"], undefined);
    assert.throws(() => log.add({ ...base, date: "17/11" }), /invalid_date/);
    assert.throws(() => log.day({ profile: "../x", date: "2026-11-17" }), /invalid_profile/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

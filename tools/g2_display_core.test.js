const assert = require("node:assert/strict");
const test = require("node:test");
const g2 = require("./g2_display_core.cjs");

function context(overrides = {}) {
  const workouts = ["PULL1", "PUSH1", "LEGS1", "PULL2", "PUSH2", "LEGS2"].map((code, index) => ({
    id: code.toLowerCase(), code, name: code.replace(/(\d)/, " $1"), focus: index % 2 ? "Push" : "Pull",
    exercises: [
      { id: `${code}-lat`, name: "Lat Pulldown", sets: 4, reps: "8-10", rir: 2, rest_seconds: 120 },
      { id: `${code}-row`, name: "Chest Supported Row", sets: 3, reps: 10, rir: 2, rest_seconds: 90 },
    ],
  }));
  return {
    today: {
      dateKey: "2026-08-12",
      nextMeeting: { id: "m2", date: "2026-08-12", startTime: "10:30", title: "Checkout Weekly Sync" },
    },
    dateKey: "2026-08-12",
    calendarEvents: [
      { id: "m1", date: "2026-08-12", start_time: "09:00", title: "Daily" },
      { id: "m2", date: "2026-08-12", start_time: "10:30", title: "Checkout Weekly Sync", participants_count: 6, prep_available: true },
    ],
    conversationsSummary: {
      day: { total: 2, projects: [{ project: "Treinos", count: 1, conversations: [{ id: "t1", title: "Heart rate during sleep", firstQuestion: "What is a good sleeping heart rate?", provider: "chatgpt" }] }, { project: "No project", count: 1, conversations: [] }] },
      week: { total: 15, projects: [{ project: "No project", count: 6, conversations: [] }, { project: "Treinos", count: 3, conversations: [] }] },
    },
    workoutPlan: { workouts },
    systemHealth: {
      status: "degraded", attentionCount: 1,
      services: [
        { id: "g2", label: "G2 glasses", state: "connected", freshness: "Connected" },
        { id: "obsidian", label: "Obsidian Vault", state: "connected", freshness: "Updated 12m ago" },
        { id: "notebooklm", label: "NotebookLM", state: "attention", detail: "Connection expired", action: "reconnect" },
      ],
    },
    ...overrides,
  };
}

test("contract exposes exactly four direct product screens and the stable 576x288 layout", () => {
  assert.deepEqual(g2.PAGE_IDS, ["cockpit", "search", "workout", "system"]);
  assert.deepEqual(g2.G2_CANVAS, { width: 576, height: 288, aspectRatio: 2 });
  assert.equal(Object.values(g2.G2_CONTAINERS).filter((item) => item.inputCapture).length, 1);
  assert.equal(g2.G2_CONTRACT.version, 7);
  assert.equal(g2.G2_CONTRACT.navigationRevision, "direct-carousel-details-v2");
});

test("cold launch is a useful Cockpit 1/4 preview with no hidden root menu", () => {
  const state = g2.defaultState();
  const display = g2.renderG2Display(state, context());
  assert.equal(state.route, "cockpit");
  assert.deepEqual(state.history, []);
  assert.equal(display.header, "COCKPIT 1/4");
  assert.match(display.body, /10:30 Checkout Weekly Sync/);
  assert.match(display.body, /TODAY 2 conversations/);
  assert.match(display.body, /WEEK 15 · 2 groups/);
  assert.match(display.footer, /Swipe apps/);
});

test("after today's agenda ends Cockpit shows the first meeting of the next day", () => {
  const display = g2.renderG2Display(g2.defaultState(), context({
    today: { dateKey: "2026-08-12", nextMeeting: { id: "tomorrow-1", date: "2026-08-13", startTime: "10:00", title: "Tomorrow Sync" } },
    dateKey: "2026-08-12",
    calendarEvents: [{ id: "tomorrow-1", date: "2026-08-13", startTime: "10:00", title: "Tomorrow Sync" }],
  }));
  assert.match(display.body, /NEXT · TOMORROW · 13 AUG/);
  assert.match(display.body, /10:00 Tomorrow Sync/);
});

test("one swipe always advances the four product screens and the carousel wraps", () => {
  let state = g2.defaultState();
  const expected = [
    ["search", /SEARCH 2\/4/],
    ["workout", /WORKOUT 3\/4/],
    ["system", /SYSTEM 4\/4/],
    ["cockpit", /COCKPIT 1\/4/],
  ];
  for (const [route, header] of expected) {
    state = g2.reduceGesture(state, "scroll_down", context()).state;
    assert.equal(state.route, route);
    assert.match(g2.renderG2Display(state, context()).header, header);
  }
  state = g2.reduceGesture(state, "scroll_up", context()).state;
  assert.equal(state.route, "system");
});

test("Cockpit subsections exist only after Press and keep local list scrolling", () => {
  let state = g2.defaultState();
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "cockpit_menu");
  assert.match(g2.renderG2Display(state, context()).body, /Upcoming[\s\S]*Daily summary · 2[\s\S]*Weekly summary · 15/);
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  assert.equal(state.route, "cockpit_menu");
  assert.equal(state.selectedItemIndex, 1);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "summary_projects");
  assert.equal(state.summaryPeriod, "day");
  assert.match(g2.renderG2Display(state, context()).body, /TREINOS 1/);
});

test("Upcoming opens agenda and compact meeting detail", () => {
  let state = g2.reduceGesture(g2.defaultState(), "tap", context()).state;
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "meetings");
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "meeting_detail");
  assert.match(g2.renderG2Display(state, context()).body, /Checkout Weekly Sync/);
});

test("Search starts/stops locally and swipe while active cancels audio then escapes", () => {
  let state = g2.defaultState({ route: "search", activePage: 1 });
  let reduced = g2.reduceGesture(state, "tap", context());
  assert.equal(reduced.effect.type, "voice_start");
  state = { ...reduced.state, searchStatus: "listening", voiceSearchListening: true };
  reduced = g2.reduceGesture(state, "scroll_down", context());
  assert.equal(reduced.effect.type, "voice_cancel");
  assert.equal(reduced.state.route, "workout");
  assert.equal(reduced.state.activePage, 2);

  reduced = g2.reduceGesture(g2.defaultState({ route: "search", activePage: 1 }), "tap", context());
  reduced = g2.reduceGesture({ ...reduced.state, searchStatus: "listening" }, "tap", context());
  assert.equal(reduced.effect.type, "voice_send");
  assert.equal(reduced.state.searchStatus, "stopping");
});

test("Search response stays a product preview; Press opens paginated details", () => {
  let state = g2.applySearchResult(g2.defaultState({ route: "search", activePage: 1, searchRequestId: 4 }), {
    question: "What did I say?", answer: "A direct answer with enough words to make a stable semantic response page.", sourceType: "vault", sources: [{ title: "Decision note" }],
  }, 4);
  const preview = g2.renderG2Display(state, context());
  assert.match(preview.header, /SEARCH 2\/4 · ANSWER/);
  assert.match(preview.body, /HEARD\nWhat did I say\?/);
  assert.match(preview.body, /SOURCE · OBSIDIAN\/VAULT/);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "search_detail");
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  assert.equal(state.route, "search_detail");
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  assert.match(g2.renderG2Display(state, context()).body, /SEARCH ORDER/);
});

test("Workout preview exposes all six canonical routines before its selectable list", () => {
  let state = g2.defaultState({ route: "workout", activePage: 2 });
  let display = g2.renderG2Display(state, context());
  assert.match(display.body, /6 WORKOUTS/);
  assert.match(display.body, /PULL 1 · PUSH 1 · LEGS 1/);
  assert.match(display.body, /PULL 2 · PUSH 2 · LEGS 2/);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "workout_list");
  assert.match(g2.renderG2Display(state, context()).header, /1\/6/);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "exercises");
  assert.match(g2.renderG2Display(state, context()).body, /Lat Pulldown/);
});

test("System preview opens services only after Press", () => {
  let state = g2.defaultState({ route: "system", activePage: 3 });
  assert.match(g2.renderG2Display(state, context()).body, /1 SERVICES NEED ATTENTION/);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "system_list");
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "service_detail");
  assert.match(g2.renderG2Display(state, context()).body, /Updated 12m ago/);
});

test("Double returns one detail level and exits natively from any product screen", () => {
  let state = g2.defaultState({ route: "workout", activePage: 2 });
  state = g2.reduceGesture(state, "tap", context()).state;
  state = g2.reduceGesture(state, "tap", context()).state;
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "exercise_detail");
  state = g2.reduceGesture(state, "double", context()).state;
  assert.equal(state.route, "exercises");
  state = g2.reduceGesture(state, "double", context()).state;
  assert.equal(state.route, "workout_list");
  state = g2.reduceGesture(state, "double", context()).state;
  assert.equal(state.route, "workout");
  const exit = g2.reduceGesture(state, "double", context());
  assert.deepEqual(exit.effect, { type: "exit_app", mode: 1 });
});

test("legacy root state migrates to the focused direct product without a fifth screen", () => {
  const state = g2.normalizeState({ route: "root", activePage: 2, history: [] });
  assert.equal(state.route, "workout");
  assert.equal(state.activePage, 2);
});

test("recording remains visible on every product screen", () => {
  const display = g2.renderG2Display(g2.defaultState({ route: "system", activePage: 3 }), context({ recording: true }));
  assert.match(display.header, /^REC/);
});

test("every container is bounded and footer is one compact line", () => {
  const display = g2.renderG2Display(g2.defaultState(), context({ calendarEvents: [{ start_time: "10:00", title: "X".repeat(900) }] }));
  assert.ok(display.header.length <= g2.G2_CONTRACT.limits.status);
  assert.ok(display.body.length <= g2.G2_CONTRACT.limits.body);
  assert.ok(display.footer.length <= g2.G2_CONTRACT.limits.footer);
  assert.equal(display.footer.includes("\n"), false);
});

test("gesture aliases normalize to the central four-action vocabulary", () => {
  assert.equal(g2.normalizeGesture("swipe_up"), "scroll_up");
  assert.equal(g2.normalizeGesture("swipe-down"), "scroll_down");
  assert.equal(g2.normalizeGesture("press"), "tap");
  assert.equal(g2.normalizeGesture("double_press"), "double");
  assert.equal(g2.normalizeGesture("unknown"), "other");
});

test("interview helpers remain available to the independent meeting pipeline", () => {
  assert.match(g2.renderInterviewHintBody({ keyPoints: ["One", "Two"], shortAnswer: "Opening" }, "narrow").body, /1\. One/);
  assert.match(g2.renderInterviewerHintBody({ primaryQuestion: "Why this role?", optionalFollowUp: "Why now?" }, "medium").body, /Why this role/);
});

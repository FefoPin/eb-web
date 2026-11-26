const assert = require("node:assert/strict");
const test = require("node:test");
const g2 = require("./mobile_g2_display_core.cjs");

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


// Menu entries are selected by their stable id, never by position. These lists
// are ordered by how often the wearer needs each item, so the order is expected
// to change; a test that hardcodes an index is asserting on the wrong thing.
function menuAt(context, id) {
  const index = g2.meetingMenuItems(context).findIndex((item) => item.id === id);
  assert.ok(index >= 0, `no menu entry with id ${id}`);
  return index;
}
function moreAt(context, id) {
  const index = g2.meetingMoreItems(context).findIndex((item) => item.id === id);
  assert.ok(index >= 0, `no settings entry with id ${id}`);
  return index;
}

test("contract exposes exactly seven direct product screens and the stable 576x288 layout", () => {
  assert.deepEqual(g2.PAGE_IDS, ["cockpit", "search", "workout", "health", "system", "mobile_meetings", "reader"]);
  assert.deepEqual(g2.G2_CANVAS, { width: 576, height: 288, aspectRatio: 2 });
  assert.equal(Object.values(g2.G2_CONTAINERS).filter((item) => item.inputCapture).length, 1);
  assert.equal(g2.G2_CONTRACT.version, 9);
  assert.equal(g2.G2_CONTRACT.navigationRevision, "direct-carousel-details-v4");
  // Focus used to be a second text container drawn inside the body rectangle.
  // Two overlapping containers with no zOrderIndex is how Copilot text ended up
  // on top of itself, and blanking the capture container for Focus is how the
  // touchpad went dead mid-meeting. There is exactly one body region now.
  assert.equal(g2.G2_CONTAINERS.focusBody, undefined);
  assert.deepEqual(Object.keys(g2.G2_CONTAINERS), ["status", "body", "footer"]);
  assert.equal(g2.G2_CONTAINERS.body.inputCapture, true);
});

test("cold launch is a useful Cockpit 1/7 preview with no hidden root menu", () => {
  const state = g2.defaultState();
  const display = g2.renderG2Display(state, context());
  assert.equal(state.route, "cockpit");
  assert.deepEqual(state.history, []);
  assert.equal(display.header, "COCKPIT 1/7");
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

test("one swipe always advances the seven product screens and the carousel wraps", () => {
  let state = g2.defaultState();
  const expected = [
    ["search", /SEARCH 2\/7/],
    ["workout", /WORKOUT 3\/7/],
    ["health", /HEALTH 4\/7/],
    ["system", /SYSTEM 5\/7/],
    ["mobile_meetings", /MEETINGS 6\/7/],
    ["reader", /READER 7\/7/],
    ["cockpit", /COCKPIT 1\/7/],
  ];
  for (const [route, header] of expected) {
    state = g2.reduceGesture(state, "scroll_down", context()).state;
    assert.equal(state.route, route);
    assert.match(g2.renderG2Display(state, context()).header, header);
  }
  // Reader is one swipe up from Overview.
  state = g2.reduceGesture(state, "scroll_up", context()).state;
  assert.equal(state.route, "reader");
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
  assert.equal(state.route, "meeting_agenda");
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
  assert.match(preview.header, /SEARCH 2\/7 · ANSWER/);
  // The answer leads. The question was already read back live while it was
  // being spoken, so repeating it here would spend two of six lines on
  // something the user just watched themselves say; it stays on the details
  // page instead. Provenance is one trailing word, not a banner.
  assert.match(preview.body, /^A direct answer/);
  assert.doesNotMatch(preview.body, /HEARD/);
  assert.match(preview.body, /· OBSIDIAN\/VAULT$/);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "search_detail");
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  assert.equal(state.route, "search_detail");
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  assert.match(g2.renderG2Display(state, context()).body, /SEARCH ORDER/);
});

test("Workout preview names every routine with its focus before its selectable list", () => {
  let state = g2.defaultState({ route: "workout", activePage: 2 });
  let display = g2.renderG2Display(state, context());
  // Six routines fill the six rows on their own; no count line is spent.
  assert.equal(display.body, "PULL1 Pull\nPUSH1 Push\nLEGS1 Pull\nPULL2 Push\nPUSH2 Pull\nLEGS2 Push");
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "workout_list");
  assert.match(g2.renderG2Display(state, context()).header, /1\/6/);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "exercises");
  assert.match(g2.renderG2Display(state, context()).body, /Lat Pulldown/);
});

test("System preview opens services only after Press", () => {
  let state = g2.defaultState({ route: "system", activePage: 3 });
  const preview = g2.renderG2Display(state, context()).body;
  assert.match(preview, /1 NEEDS ATTENTION/);
  // A count on its own cost the wearer two more screens to learn which service
  // and why. The preview now names both.
  assert.match(preview, /NotebookLM/);
  assert.match(preview, /Connection expired/);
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

test("legacy root state migrates to the focused direct product", () => {
  const state = g2.normalizeState({ route: "root", activePage: 2, history: [] });
  assert.equal(state.route, "workout");
  assert.equal(state.activePage, 2);
});

test("Meetings is a true fifth root with a discreet live Copilot HUD", () => {
  let state = g2.defaultState({ route: "mobile_meetings", activePage: 5 });
  let rendered = g2.renderG2Display(state, context({ mobileMeetingConnection: "online", mobileMeetingRecent: [{ id: "old" }] }));
  assert.match(rendered.header, /MEETINGS 6\/7 · ONLINE/);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.route, "mobile_meeting_actions");
  assert.match(g2.renderG2Display(state, context()).body, /Start Conversation[\s\S]*Start Interview · Candidate[\s\S]*Start Interview · Interviewer[\s\S]*Agenda/);

  const activeContext = context({
    mobileMeetingConnection: "online",
    mobileMeetingDisplayMode: "focus",
    nowMs: Date.parse("2026-08-15T12:00:00Z"),
    mobileMeeting: { id: "mobile_1", title: "Checkout", status: "live", elapsedMs: 65000, language: "auto", detectedLanguage: "en", mode: "conversation", prepNotes: "FX rule", currentHint: { answer: "Use the existing FX rule.", keyPoints: ["It already covers this scenario."], expiresAt: "2026-08-15T12:02:00Z" }, transcript: [{ text: "We chose the API.", elapsedMs: 62000 }], audio: { source: "g2-glasses" } },
  });
  state = g2.defaultState({ route: "mobile_meetings", activePage: 4 });
  rendered = g2.renderG2Display(state, activeContext);
  // Elapsed is no longer in the status line: it has its own top-right
  // container so it sits in the same place on every screen.
  // The trailing counter is the Copilot answer's page position. It appears only
  // when the answer needs more than one page, and it lives in the status line
  // rather than the body so Focus stays nothing but the answer.
  assert.equal(rendered.header, "CONV · AUTO · EN · PREP ✓ · 1/2");
  assert.equal(rendered.timer, "1:05");
  assert.equal(rendered.layout.timer.x + rendered.layout.timer.width, 572);
  assert.doesNotMatch(rendered.body, /Checkout|We chose the API|provider|STT/i);
  assert.match(rendered.body, /Use the existing FX rule/);
  assert.equal(rendered.presentationMode, "focus");
  assert.equal(rendered.containers[1], rendered.body);
  assert.equal(rendered.containers[4], undefined);
  assert.ok(rendered.containers[1].length > 0, "the capture container is never blank");
  const opened = g2.reduceGesture(state, "tap", activeContext);
  assert.equal(opened.state.route, "mobile_meeting_menu");
  // Ordered by how often it is needed during a real conversation: ending it and
  // pausing it come first. Finish used to be five items inside a submenu.
  assert.match(g2.renderG2Display(opened.state, activeContext).body, /Finish conversation[\s\S]*Pause conversation[\s\S]*Transcript · OFF/);
  // Answers is further down the list now, so it is asserted on the list itself
  // rather than on the four rows that happen to be visible from the top.
  assert.ok(g2.meetingMenuItems(activeContext).some((item) => /^Answers · \d+$/.test(item.label)));
});

test("an interview hint that arrives without a mode keeps its supporting point", () => {
  // mobileMeetingMode() normalises a missing mode to "conversation", so this is
  // the case where a replayed or version-skewed hint could silently lose help.
  const keyPoints = ["Led the checkout migration.", "Cut latency 40%.", "Team of four."];
  const render = (hint) => {
    const active = { id: "m", status: "live", elapsedMs: 60000, language: "en", currentHint: hint, transcript: [] };
    return g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }),
      context({ mobileMeeting: active, mobileMeetingDisplayMode: "focus", nowMs: Date.parse("2026-08-15T12:00:00Z") })).body.replace(/[\r\n]+/g, " ");
  };
  assert.match(render({ answer: "I led it.", keyPoints, kind: "candidate_answer" }), /Led the checkout migration/);
  assert.match(render({ answer: "I led it.", keyPoints, category: "INTERVIEW_HINT" }), /Led the checkout migration/);
  assert.match(render({ answer: "Ask about scale.", keyPoints, kind: "interviewer_question" }), /Led the checkout migration/);
  // A hint with no interview signal at all is a genuine conversation answer.
  assert.doesNotMatch(render({ answer: "Paris.", keyPoints, kind: "answer" }), /Led the checkout migration/);
});

test("the status line says where a Conversation answer came from", () => {
  const render = (hint) => {
    const active = { id: "m", status: "live", elapsedMs: 60000, language: "en", prepNotes: "# ROLE", currentHint: hint, transcript: [] };
    return g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }),
      context({ mobileMeeting: active, mobileMeetingDisplayMode: "focus", nowMs: Date.parse("2026-08-15T12:00:00Z") })).header;
  };
  // The wearer may read this out loud, so general knowledge must not look like
  // something their own notes said.
  assert.match(render({ answer: "Paris.", mode: "conversation", sourceType: "model" }), /MODEL/);
  assert.match(render({ answer: "Paris.", mode: "conversation", sourceType: "local-knowledge" }), /VAULT/);
  assert.match(render({ answer: "Paris.", mode: "conversation", sourceType: "prep-note" }), /PREP/);
  assert.match(render({ answer: "Paris.", mode: "conversation", sourceType: "current-fact" }), /FACT/);
  // With no answer on screen the line falls back to the Prep indicator.
  assert.match(render(null), /PREP/);
});

test("Focus gives Conversation the whole panel and keeps a supporting point for the interview modes", () => {
  const base = { answer: "Paris is the capital of France.", keyPoints: ["Largest city in France.", "On the Seine.", "Founded as Lutetia."], expiresAt: "2026-08-15T12:02:00Z" };
  // Focus wraps hard at ~26 characters, so assertions compare the unwrapped text.
  const flat = (body) => body.replace(/[\r\n]+/g, " ");
  const render = (hint) => {
    const active = { id: "m", status: "live", elapsedMs: 60000, language: "en", currentHint: hint, transcript: [] };
    return g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }),
      context({ mobileMeeting: active, mobileMeetingDisplayMode: "focus", nowMs: Date.parse("2026-08-15T12:00:00Z") })).body;
  };

  // Conversation is the "I asked, show me the answer" screen: the answer only.
  const conversation = render({ ...base, mode: "conversation" });
  assert.match(flat(conversation), /Paris is the capital of France/);
  assert.doesNotMatch(flat(conversation), /Largest city in France/);

  // Candidate mode is scaffolding the user speaks from, so it keeps one point.
  const candidate = render({ ...base, mode: "interview" });
  assert.match(flat(candidate), /Largest city in France/);
  assert.ok(candidate.length > conversation.length);

  // Wide still shows the supporting points in Conversation for anyone who wants them.
  const active = { id: "m", status: "live", elapsedMs: 60000, language: "en", currentHint: { ...base, mode: "conversation" }, transcript: [] };
  const wide = g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }),
    context({ mobileMeeting: active, mobileMeetingDisplayMode: "wide", nowMs: Date.parse("2026-08-15T12:00:00Z") })).body;
  assert.match(wide.replace(/[\r\n]+/g, " "), /Largest city in France/);
});

test("Focus and Wide use the same hint with real container placement and no transcript auto-open", () => {
  const hint = { answer: "Use the existing FX rule before proposing a change.", keyPoints: ["It is already supported.", "It lowers implementation risk.", "No API change."], expiresAt: "2026-08-15T12:02:00Z" };
  const active = { id: "mobile_focus", status: "live", elapsedMs: 182000, language: "auto", detectedLanguage: "fr", prepNotes: "# ROLE\nProduct Owner", currentHint: hint, transcript: [{ text: "Raw transcript must stay hidden", elapsedMs: 180000 }], activePartial: "Still speaking" };
  const state = g2.defaultState({ route: "mobile_meetings", activePage: 4 });
  const focus = g2.renderG2Display(state, context({ mobileMeeting: active, mobileMeetingDisplayMode: "focus", nowMs: Date.parse("2026-08-15T12:00:00Z") }));
  const wide = g2.renderG2Display(state, context({ mobileMeeting: active, mobileMeetingDisplayMode: "wide", nowMs: Date.parse("2026-08-15T12:00:00Z") }));
  assert.equal(focus.page.route, "mobile_meetings");
  assert.equal(wide.page.route, "mobile_meetings");
  assert.equal(focus.header, "CONV · AUTO · FR · PREP ✓ · 1/4");
  assert.equal(focus.timer, "3:02");
  assert.equal(focus.containers[1], focus.body);
  assert.equal(wide.containers[1], wide.body);
  assert.equal(focus.containers[4], undefined);
  assert.equal(wide.containers[4], undefined);
  // The corner clock is present in both, and never inside the body.
  assert.equal(focus.containers[5], "3:02");
  assert.equal(wide.containers[5], "3:02");
  assert.doesNotMatch(focus.body, /3:02/);
  assert.ok(wide.body.length > focus.body.length);
  assert.doesNotMatch(`${focus.body}\n${wide.body}`, /Raw transcript|Still speaking/);
  for (const line of focus.body.split("\n")) assert.ok(line.trim().split(/\s+/).length <= 6);
});

test("Prep and Transcript are manual, scroll locally, and Double returns straight to live", () => {
  const activeContext = context({ mobileMeeting: { id: "mobile_manual", status: "live", elapsedMs: 42000, language: "en", prepNotes: "# ROLE\nSenior Product Owner\n## EXAMPLE\nAtlas migration\n## KEY POINTS\n- Payments\n- Stakeholders\n- Delivery", transcript: [{ text: "First final line", elapsedMs: 10000 }, { text: "Latest final line", elapsedMs: 40000 }], activePartial: "Current partial" } });
  const root = g2.defaultState({ route: "mobile_meetings", activePage: 4 });
  let menu = g2.reduceGesture(root, "tap", activeContext).state;
  let prep = g2.reduceGesture({ ...menu, selectedItemIndex: menuAt(activeContext, "prep") }, "tap", activeContext).state;
  assert.equal(prep.route, "mobile_meeting_prep");
  assert.match(g2.renderG2Display(prep, activeContext).body, /ROLE[\s\S]*Senior Product Owner/);
  assert.equal(g2.reduceGesture(prep, "double", activeContext).state.route, "mobile_meetings");

  // The display switch is a top-level action; the browsable history is a
  // setting, because turning the transcript on is something you do mid-meeting
  // and scrolling back through it is not.
  menu = g2.reduceGesture(root, "tap", activeContext).state;
  menu = { ...menu, selectedItemIndex: menuAt(activeContext, "transcript_display") };
  assert.deepEqual(g2.reduceGesture(menu, "tap", activeContext).effect, { type: "mobile_meeting_transcript_display", visible: true });
  let more = g2.reduceGesture({ ...menu, selectedItemIndex: menuAt(activeContext, "more") }, "tap", activeContext).state;
  more = { ...more, selectedItemIndex: moreAt(activeContext, "transcript_history") };
  const transcript = g2.reduceGesture(more, "tap", activeContext).state;
  assert.equal(transcript.route, "mobile_meeting_transcript");
  assert.match(g2.renderG2Display(transcript, activeContext).body, /Latest final line[\s\S]*Current partial/);
  assert.equal(g2.reduceGesture(transcript, "double", activeContext).state.route, "mobile_meetings");
});

test("meeting display menu toggles presentation without requesting another Copilot answer", () => {
  const activeContext = context({ mobileMeetingDisplayMode: "focus", mobileMeeting: { id: "mobile_mode", status: "live", language: "en", transcript: [] } });
  let state = g2.reduceGesture(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), "tap", activeContext).state;
  // Display mode is a setting now, not a top-level action: Actions -> More.
  state = g2.reduceGesture({ ...state, selectedItemIndex: menuAt(activeContext, "more") }, "tap", activeContext).state;
  const changed = g2.reduceGesture({ ...state, selectedItemIndex: moreAt(activeContext, "display_mode") }, "tap", activeContext);
  assert.deepEqual(changed.effect, { type: "mobile_meeting_display_mode", mode: "wide" });
  assert.notEqual(changed.effect.type, "mobile_meeting_command");
});

test("G2 names the exact three meeting modes and applies the chosen one in one Press", () => {
  const openPicker = (mode) => {
    const activeContext = context({ mobileMeeting: { id: "mobile_three_modes", status: "live", phase: "LISTENING", mode, language: "en", transcript: [] } });
    let state = g2.reduceGesture(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), "tap", activeContext).state;
    state = { ...state, selectedItemIndex: menuAt(activeContext, "more") };
    state = g2.reduceGesture(state, "tap", activeContext).state;
    assert.match(g2.renderG2Display(state, activeContext).body, /Mode · /);
    state = { ...state, selectedItemIndex: moreAt(activeContext, "mode") };
    const opened = g2.reduceGesture(state, "tap", activeContext);
    assert.equal(opened.state.route, "mobile_meeting_mode");
    assert.equal(opened.effect, null, "opening the picker must not change the mode by itself");
    return { state: opened.state, activeContext };
  };

  // The active mode is named and marked, never inferred from a blind cycle.
  const current = openPicker("interview");
  const rendered = g2.renderG2Display(current.state, current.activeContext);
  assert.match(rendered.header, /MODE · CAND/);
  assert.match(rendered.body, /· Normal Conversation[\s\S]*✓ Interview — Candidate[\s\S]*· Interview — Interviewer/);
  assert.equal(current.state.selectedItemIndex, 1, "the picker opens on the active mode");

  for (const [index, mode] of [[0, "conversation"], [1, "interview"], [2, "interviewer"]]) {
    const picker = openPicker("conversation");
    const chosen = g2.reduceGesture({ ...picker.state, selectedItemIndex: index }, "tap", picker.activeContext);
    assert.deepEqual(chosen.effect, { type: "mobile_meeting_command", action: "mode", mode });
    assert.equal(chosen.state.route, "mobile_meeting_controls", "choosing a mode returns to Controls");
  }
});

test("starting a meeting from the glasses picks the mode and is never silent", () => {
  const idle = context({ mobileMeetingConnection: "online" });
  let actions = g2.reduceGesture(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), "tap", idle).state;
  assert.equal(actions.route, "mobile_meeting_actions");

  // Each of the three modes is startable in one Press, named in full.
  for (const [index, mode] of [[0, "conversation"], [1, "interview"], [2, "interviewer"]]) {
    const chosen = g2.reduceGesture({ ...actions, selectedItemIndex: index }, "tap", idle);
    assert.equal(chosen.effect.type, "mobile_meeting_start");
    assert.equal(chosen.effect.mode, mode);
  }
  assert.equal(g2.reduceGesture({ ...actions, selectedItemIndex: 3 }, "tap", idle).state.route, "meeting_agenda");
  assert.equal(g2.reduceGesture({ ...actions, selectedItemIndex: 4 }, "tap", idle).state.route, "mobile_meeting_history");

  // While the start is in flight the glasses say so, a second Press cannot
  // queue a second meeting, and Double cancels rather than exiting the app.
  const starting = context({ mobileMeetingStarting: true, mobileMeetingStartingMode: "interview" });
  const root = g2.defaultState({ route: "mobile_meetings", activePage: 4 });
  const startingFrame = g2.renderG2Display(root, starting);
  assert.match(startingFrame.header, /STARTING/);
  assert.match(startingFrame.body, /STARTING CANDIDATE…/);
  assert.equal(g2.reduceGesture(root, "tap", starting).effect, null);
  assert.deepEqual(g2.reduceGesture(root, "double", starting).effect, { type: "mobile_meeting_start_cancel" });

  // A failed start is truthful and retryable from the root.
  const failed = context({ mobileMeetingError: "Mobile engine unreachable", mobileMeetingStartingMode: "conversation" });
  const failedFrame = g2.renderG2Display(root, failed);
  assert.match(failedFrame.header, /NOT STARTED/);
  assert.match(failedFrame.body, /COULD NOT START[\s\S]*Mobile engine unreachable[\s\S]*Press to try again/);
  const retry = g2.reduceGesture(root, "tap", failed);
  assert.equal(retry.effect.type, "mobile_meeting_start");
  assert.equal(retry.effect.retry, true);
});

test("mode identity reaches the live HUD, the actions and the copilot list", () => {
  const activeFor = (mode, hint) => context({
    nowMs: Date.parse("2026-08-18T12:00:00Z"),
    mobileMeeting: {
      id: "mobile_mode_identity", status: "live", phase: "LISTENING", mode, language: "en", elapsedMs: 60000, prepNotes: "Focus: delivery",
      currentHint: hint, transcript: [], interviewHints: [{ question: "I led the Atlas migration for two years.", shortAnswer: "What was the hardest trade-off in that migration?", sourceType: "prep-guided", kind: "interviewer_question", keyPoints: ["A concrete example", "The rejected option", "The measured result"] }], copilotAnswers: [],
    },
  });

  const candidate = g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), activeFor("interview", { answer: "I owned the migration end to end.", kind: "candidate_answer", sourceType: "prep-note", keyPoints: ["Payments domain"], expiresAt: "2026-08-18T12:05:00Z" }));
  assert.match(candidate.header, /^CAND · /);
  assert.equal(candidate.timer, "1:00");
  assert.doesNotMatch(candidate.body, /ASK:/);

  // An interviewer question must never be readable as an answer to say.
  const interviewerContext = activeFor("interviewer", { answer: "What was the hardest trade-off in that migration?", kind: "interviewer_question", sourceType: "prep-guided", keyPoints: ["A concrete example", "The rejected option", "The measured result"], expiresAt: "2026-08-18T12:05:00Z" });
  const interviewer = g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), interviewerContext);
  assert.match(interviewer.header, /^ASK · /);
  assert.equal(interviewer.timer, "1:00");
  assert.match(interviewer.body, /^ASK:/);
  const wide = g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), { ...interviewerContext, mobileMeetingDisplayMode: "wide" });
  // Was /^ASK · PREP$/. The provenance half of that was already the last field
  // of the status line directly above it, so the body was spending one of its
  // six rows redrawing a word the wearer could already see. The body keeps ASK,
  // which says what to do with the text; the status line keeps PREP, which says
  // where it came from.
  assert.match(wide.body.split("\n")[0], /^ASK$/);
  assert.match(wide.header, /PREP/, "provenance still reaches the wearer, once");
  assert.ok(wide.body.split("\n").length <= 6);

  let state = g2.reduceGesture(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), "tap", interviewerContext).state;
  // "Answers · N" now sits above it, so the mode-specific action is on the
  // second page of the menu rather than the first.
  const askIndex = menuAt(interviewerContext, "ask");
  assert.match(g2.renderG2Display({ ...state, selectedItemIndex: askIndex }, interviewerContext).body, /Next question to ask/);
  assert.deepEqual(g2.reduceGesture({ ...state, selectedItemIndex: askIndex }, "tap", interviewerContext).effect, { type: "mobile_meeting_command", action: "interviewer_hint" });

  // The answer list shows titles; the answer itself is one Press away.
  const copilot = g2.renderG2Display(g2.defaultState({ route: "mobile_meeting_copilot", activePage: 4 }), interviewerContext);
  assert.match(copilot.header, /ASK · ANSWERS · 1\/1/);
  assert.match(copilot.body, /I led the Atlas migration/);
  const detail = g2.renderG2Display(g2.defaultState({ route: "mobile_meeting_answer", activePage: 4 }), interviewerContext);
  assert.match(detail.body, /What was the hardest trade-off/);
});

test("a live mobile meeting never traps root swipes and finish requires confirmation", () => {
  const activeContext = context({ mobileMeetingConnection: "online", mobileMeeting: { id: "mobile_2", status: "live", mode: "conversation", transcript: [] } });
  let state = g2.defaultState({ route: "mobile_meetings", activePage: 4 });
  const switched = g2.reduceGesture(state, "scroll_down", activeContext);
  assert.equal(switched.state.route, "reader");
  assert.equal(activeContext.mobileMeeting.status, "live");

  state = g2.reduceGesture(state, "tap", activeContext).state;
  // Finish is the first entry now: Press, Press, confirm.
  state = { ...state, selectedItemIndex: menuAt(activeContext, "finish") };
  state = g2.reduceGesture(state, "tap", activeContext).state;
  assert.equal(state.route, "mobile_meeting_finish_confirm");
  const finish = g2.reduceGesture(state, "tap", activeContext);
  assert.deepEqual(finish.effect, { type: "mobile_meeting_command", action: "finish" });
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

function reminderContext(minutesAway, overrides = {}) {
  const now = Date.parse("2026-08-12T08:25:00Z");
  return context({
    nowMs: now,
    today: {
      dateKey: "2026-08-12",
      nextMeeting: {
        id: "m2", date: "2026-08-12", startTime: "10:30", title: "Checkout Weekly Sync",
        startMs: now + minutesAway * 60000,
        recap: { lines: ["Última vez (05/08): Rollout adiado.", "Decidido: Testar no staging.", "Sua ação: Revisar o contrato", "Cobrar: Logs — Ana", "Tickets: ABC-1, ABC-2", "Linha seis", "Linha sete"] },
      },
    },
    ...overrides,
  });
}

test("the pre-meeting reminder is due once, inside the last five minutes, and only with a recap", () => {
  const ctx = reminderContext(4);
  const due = g2.meetingReminderDue(ctx, ctx.nowMs, []);
  assert.equal(due.minutes, 4);
  assert.equal(due.title, "Checkout Weekly Sync");
  assert.equal(g2.meetingReminderDue(ctx, ctx.nowMs, [due.key]), null, "already shown");
  assert.equal(g2.meetingReminderDue(reminderContext(6), ctx.nowMs, []), null, "too early");
  assert.equal(g2.meetingReminderDue(reminderContext(-1), ctx.nowMs, []), null, "already started");
  const busy = reminderContext(4);
  delete busy.today.nextMeeting.recap;
  assert.equal(g2.meetingReminderDue(busy, ctx.nowMs, []), null, "a Busy block has no recap");
});

test("the reminder takes the screen from a product root, pages its recap and records on press", () => {
  const ctx = reminderContext(4);
  const opened = g2.openMeetingReminder(g2.defaultState({ route: "workout" }), ctx);
  assert.equal(opened.route, "meeting_reminder");
  const first = g2.renderG2Display(opened, ctx);
  assert.match(first.header, /IN 4 MIN · 10:30 · 1\/2/);
  assert.match(first.body, /^Checkout Weekly Sync\nÚltima vez \(05\/08\): Rollout adiado\./);
  assert.match(first.footer, /Press record/);
  const paged = g2.reduceGesture(opened, "scroll_down", ctx);
  assert.equal(paged.state.route, "meeting_reminder", "swipe pages the recap, it does not switch app");
  assert.match(g2.renderG2Display(paged.state, ctx).body, /Linha seis/);
  const pressed = g2.reduceGesture(opened, "tap", ctx);
  assert.equal(pressed.effect.type, "mobile_meeting_start");
  assert.equal(pressed.effect.calendarEvent.title, "Checkout Weekly Sync");
  assert.match(pressed.effect.prepNotes, /^- Última vez \(05\/08\): Rollout adiado\.\n- Decidido: Testar no staging\./);
  // Double returns to where the wearer was.
  assert.equal(g2.reduceGesture(opened, "double", ctx).state.route, "workout");
});

test("the reminder never covers a recording, a voice search or a screen the wearer is in", () => {
  const ctx = reminderContext(4);
  assert.equal(g2.openMeetingReminder(g2.defaultState({ route: "mobile_meetings" }), { ...ctx, recording: true }), null);
  assert.equal(g2.openMeetingReminder(g2.defaultState({ route: "search", searchStatus: "listening" }), ctx), null);
  assert.equal(g2.openMeetingReminder(g2.defaultState({ route: "summary_detail" }), ctx), null);
  assert.ok(g2.openMeetingReminder(g2.defaultState({ route: "search", searchStatus: "response" }), ctx));
});

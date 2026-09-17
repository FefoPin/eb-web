"use strict";

// Regression cover for the mobile/G2 display defects reported on 2026-08-22:
// transcript visibility had no control, "COPILOT READY" owned the body region
// permanently, Focus/Wide swapped between two overlapping containers, and the
// Search answer screen had no gesture that started a second query.

const test = require("node:test");
const assert = require("node:assert/strict");
const g2 = require("./mobile_g2_display_core.cjs");

const NOW = Date.parse("2026-08-22T12:00:00Z");

function liveContext(overrides = {}) {
  return {
    today: { nextMeeting: null, meetingsToday: { items: [] } },
    calendarEvents: [],
    conversationsSummary: { day: { total: 0, projects: [] }, week: { total: 0, projects: [] } },
    workoutPlan: { workouts: [] },
    systemHealth: { status: "Healthy", services: [] },
    mobileMeetingConnection: "online",
    mobileMeetingDisplayMode: "focus",
    mobileMeetingRecent: [],
    nowMs: NOW,
    ...overrides,
    mobileMeeting: {
      id: "mobile_live",
      status: "live",
      phase: "LISTENING",
      mode: "conversation",
      language: "auto",
      detectedLanguage: "en",
      elapsedMs: 65000,
      transcript: [{ text: "We agreed to keep the existing FX rule.", elapsedMs: 60000 }],
      activePartial: "and the next step is",
      prepNotes: "",
      ...(overrides.mobileMeeting || {}),
    },
  };
}

const liveRoot = () => g2.defaultState({ route: "mobile_meetings", activePage: 4 });

// --- Transcript display ON/OFF ---------------------------------------------

test("transcript display OFF hides the transcript and shows no permanent COPILOT READY", () => {
  const render = g2.renderG2Display(liveRoot(), liveContext({ mobileMeetingTranscriptVisible: false }));
  assert.doesNotMatch(render.body, /We agreed to keep|and the next step is/);
  assert.doesNotMatch(render.body, /COPILOT READY/);
  assert.match(render.body, /Listening/);
  assert.match(render.footer, /TRANSCRIPT OFF/);
});

test("transcript display ON shows finalized text and the active partial", () => {
  const render = g2.renderG2Display(liveRoot(), liveContext({ mobileMeetingTranscriptVisible: true }));
  assert.match(render.body, /We agreed to keep/);
  assert.match(render.body, /and the next step is/);
  assert.match(render.footer, /TRANSCRIPT ON/);
});

test("a Copilot hint keeps priority over the transcript and neither erases the other", () => {
  const context = liveContext({
    mobileMeetingTranscriptVisible: true,
    mobileMeetingDisplayMode: "wide",
    mobileMeeting: { currentHint: { answer: "Use the existing FX rule.", keyPoints: ["It already covers this."], expiresAt: "2026-08-22T12:05:00Z" } },
  });
  const render = g2.renderG2Display(liveRoot(), context);
  assert.match(render.body, /Use the existing FX rule/, "Copilot content survives");
  assert.match(render.body, /We agreed to keep/, "the transcript still gets its share");
  assert.ok(render.body.split("\n").length <= 6, "the body still fits the panel");
});

test("the transcript toggle is reachable on G2 and reports the current state", () => {
  const offContext = liveContext({ mobileMeetingTranscriptVisible: false });
  const menu = g2.reduceGesture(liveRoot(), "tap", offContext).state;
  assert.equal(menu.route, "mobile_meeting_menu");
  assert.match(g2.renderG2Display(menu, offContext).body, /Transcript · OFF/);

  const toggled = g2.reduceGesture({ ...menu, selectedItemIndex: menuAt(offContext, "transcript_display") }, "tap", offContext);
  assert.deepEqual(toggled.effect, { type: "mobile_meeting_transcript_display", visible: true });

  const onContext = liveContext({ mobileMeetingTranscriptVisible: true });
  assert.match(g2.renderG2Display(menu, onContext).body, /Transcript · ON/);
  assert.deepEqual(
    g2.reduceGesture({ ...menu, selectedItemIndex: menuAt(offContext, "transcript_display") }, "tap", onContext).effect,
    { type: "mobile_meeting_transcript_display", visible: false },
    "the toggle is a real switch, not a one-way door",
  );
});

// --- The body container is the touch target: it can never be blank ----------

test("every route paints a non-empty body, in Focus and in Wide", () => {
  const routes = ["cockpit", "search", "workout", "system", "mobile_meetings", "mobile_meeting_menu", "mobile_meeting_controls", "mobile_meeting_transcript", "mobile_meeting_prep", "mobile_meeting_info"];
  for (const mode of ["focus", "wide"]) {
    for (const route of routes) {
      for (const visible of [true, false]) {
        const render = g2.renderG2Display(
          g2.defaultState({ route, activePage: 4 }),
          liveContext({ mobileMeetingDisplayMode: mode, mobileMeetingTranscriptVisible: visible }),
        );
        assert.ok(render.containers[1] && render.containers[1].length > 0, `${route}/${mode}/${visible} left the capture container empty`);
        assert.equal(render.containers[4], undefined, "the overlapping focus container is gone for good");
      }
    }
  }
});

test("Focus and Wide switch repeatedly without duplicating or dropping content", () => {
  const hint = { answer: "Use the existing FX rule.", keyPoints: ["It already covers this.", "No API change.", "Ship as is."], expiresAt: "2026-08-22T12:05:00Z" };
  const seen = [];
  for (let round = 0; round < 4; round += 1) {
    for (const mode of ["focus", "wide"]) {
      const render = g2.renderG2Display(liveRoot(), liveContext({ mobileMeetingDisplayMode: mode, mobileMeeting: { currentHint: hint } }));
      assert.match(render.body, /Use the existing FX rule/);
      // The same sentence must never appear twice in one frame.
      const occurrences = render.body.split("Use the existing FX rule").length - 1;
      assert.equal(occurrences, 1, `duplicate hint text in ${mode} on round ${round}`);
      seen.push(`${mode}:${render.body}`);
    }
  }
  // Every Focus frame is identical to every other Focus frame: switching back
  // and forth is presentation-only and carries no accumulated state.
  const focusFrames = new Set(seen.filter((item) => item.startsWith("focus:")));
  const wideFrames = new Set(seen.filter((item) => item.startsWith("wide:")));
  assert.equal(focusFrames.size, 1);
  assert.equal(wideFrames.size, 1);
});

// --- Transient status -------------------------------------------------------

test("a transient status takes the footer, never the body, and expires on its own", () => {
  const withStatus = liveContext({ transientStatus: { text: "COPILOT READY", kind: "ready", expiresAt: "2026-08-22T12:00:04Z" } });
  const shown = g2.renderG2Display(liveRoot(), withStatus);
  assert.equal(shown.footer, "COPILOT READY");
  assert.doesNotMatch(shown.body, /COPILOT READY/, "a transient can never cover the body region");

  const expired = g2.renderG2Display(liveRoot(), { ...withStatus, nowMs: NOW + 10000 });
  assert.notEqual(expired.footer, "COPILOT READY", "it disappears without anyone clearing it");
  assert.match(expired.footer, /TRANSCRIPT/);
});

test("the transient queue shows one message at a time, highest priority first", () => {
  let now = NOW;
  const queue = new g2.TransientStatusQueue(() => now);
  queue.push("COPILOT READY", "ready", 4000);
  queue.push("PAUSED", "action", 4000);
  assert.equal(queue.current().text, "PAUSED", "an action outranks a ready notice");
  queue.push("Mobile engine offline", "error", 4000);
  assert.equal(queue.current().text, "Mobile engine offline", "an error outranks everything");
  now += 5000;
  assert.equal(queue.current(), null, "nothing lingers past its lifetime");
});

// --- Search can always ask again -------------------------------------------

test("Double on an answer clears Search instead of quitting the app", () => {
  const answered = g2.applySearchResult(g2.defaultState({ route: "search", activePage: 1 }), {
    ok: true, question: "What is the population of France?", answer: "About 68.4 million.", sourceType: "current-fact",
  }, 1);
  assert.equal(answered.searchStatus, "response");

  const cleared = g2.reduceGesture(answered, "double", {});
  assert.equal(cleared.effect.type, "search_reset", "Double must not be exit_app while an answer is on screen");
  assert.equal(cleared.state.route, "search");
  assert.equal(cleared.state.searchStatus, "idle");
  assert.equal(cleared.state.lastSearchAnswer, "");

  const asking = g2.reduceGesture(cleared.state, "tap", {});
  assert.equal(asking.effect.type, "voice_start", "and the next Press starts a new query");
  assert.equal(asking.state.searchStatus, "starting");
});

test("ten consecutive queries each reach an answer and return to a ready state", () => {
  let state = g2.defaultState({ route: "search", activePage: 1 });
  for (let index = 1; index <= 10; index += 1) {
    const started = g2.reduceGesture(state, "tap", {});
    assert.equal(started.effect.type, "voice_start", `query ${index} could not start`);
    state = { ...started.state, searchStatus: "listening" };

    const sent = g2.reduceGesture(state, "tap", {});
    assert.equal(sent.effect.type, "voice_send", `query ${index} could not be sent`);

    // Query 6 fails on purpose, then query 7 must still work.
    state = index === 6
      ? g2.applySearchResult(sent.state, { ok: false, error: "Search unavailable" }, sent.state.searchRequestId)
      : g2.applySearchResult(sent.state, { ok: true, question: `Question ${index}`, answer: `Answer ${index}`, sourceType: "vault" }, sent.state.searchRequestId);
    assert.equal(state.searchStatus, index === 6 ? "error" : "response", `query ${index} ended in ${state.searchStatus}`);

    // An error is already askable; an answer takes one Double to clear.
    if (state.searchStatus === "response") state = g2.reduceGesture(state, "double", {}).state;
    assert.ok(["idle", "error"].includes(state.searchStatus), `query ${index} did not return to a ready state (${state.searchStatus})`);
    assert.equal(g2.reduceGesture(state, "tap", {}).effect?.type, "voice_start", `query ${index + 1} could not be started`);
  }
});

test("cancelling a listening query leaves Search immediately askable", () => {
  let state = g2.reduceGesture(g2.defaultState({ route: "search", activePage: 1 }), "tap", {}).state;
  state = { ...state, searchStatus: "listening" };
  const cancelled = g2.reduceGesture(state, "double", {});
  assert.equal(cancelled.effect.type, "voice_cancel");
  assert.equal(cancelled.state.searchStatus, "idle");
  assert.equal(g2.reduceGesture(cancelled.state, "tap", {}).effect.type, "voice_start");
});

test("an idle Search still exits the app on Double", () => {
  const idle = g2.defaultState({ route: "search", activePage: 1 });
  assert.deepEqual(g2.reduceGesture(idle, "double", {}).effect, { type: "exit_app", mode: 1 });
});

// Selected by stable id, never by position: the actions list is ordered by how
// often each item is needed and that order is expected to change.
const menuAt = (context, id) => g2.meetingMenuItems(context).findIndex((item) => item.id === id);


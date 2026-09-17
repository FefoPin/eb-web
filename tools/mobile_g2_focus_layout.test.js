"use strict";

// Focus mode must put the Copilot hint in the middle of the glass, using real
// container geometry — the SDK's TextContainerProperty exposes no alignment of
// any kind, so position and size are the only mechanism available, and padding
// the string with spaces is explicitly not acceptable.

const test = require("node:test");
const assert = require("node:assert/strict");
const g2 = require("./mobile_g2_display_core.cjs");

const CANVAS_CENTRE_X = 288;
const CANVAS_CENTRE_Y = 144;

const SHORT = "Use the existing rule.";
const MEDIUM = "Use structured case state and retrieve only evidence relevant to the current step.";
const LONG = "I would use a hybrid architecture rather than one giant context. Structured state first, then targeted retrieval, with deterministic tools for anything that must be exact.";

function liveContext(overrides = {}, hint = null) {
  return {
    today: { nextMeeting: null, meetingsToday: { items: [] } },
    conversationsSummary: { day: { total: 0, projects: [] }, week: { total: 0, projects: [] } },
    workoutPlan: { workouts: [] },
    systemHealth: { status: "Healthy", services: [] },
    mobileMeetingConnection: "online",
    mobileMeetingDisplayMode: "focus",
    mobileMeetingTranscriptVisible: false,
    mobileMeetingRecent: [],
    nowMs: Date.parse("2026-08-24T12:00:00Z"),
    ...overrides,
    mobileMeeting: {
      id: "mobile_focus", status: "live", phase: "LISTENING", mode: "conversation",
      language: "auto", detectedLanguage: "en", elapsedMs: 65000, transcript: [], activePartial: "",
      currentHint: hint === null ? { answer: SHORT, keyPoints: [], expiresAt: "2099-01-01T00:00:00Z" } : hint,
      ...(overrides.mobileMeeting || {}),
    },
  };
}

const focusRoot = () => g2.defaultState({ route: "mobile_meetings", activePage: 4 });

test("Focus centres the text block on the canvas, not on the left edge", () => {
  for (const [label, answer] of [["short", SHORT], ["medium", MEDIUM], ["long", LONG]]) {
    const render = g2.renderG2Display(focusRoot(), liveContext({}, { answer, keyPoints: [], expiresAt: "2099-01-01T00:00:00Z" }));
    const { x, y, width, height } = render.layout.body;
    assert.equal(render.layout.mode, "focus", `${label} should be a focus layout`);
    assert.ok(x > 0, `${label}: container still starts at the left edge (x=${x})`);
    // Deliberately NOT `x + width / 2 === CANVAS_CENTRE_X`. That asserted the
    // padded box was centred, which it always was, while the text inside it sat
    // up to 60 px left of the middle -- the box is rounded up to a 32 px step and
    // all of that rounding fell to the right of the last glyph. What has to be
    // centred is the ink; the box only has to contain it and stay on screen.
    const longest = render.containers[1].split(/\n/).reduce((max, line) => Math.max(max, line.length), 1);
    const textCentreX = x + 6 + (longest * g2.G2_GLYPH_ADVANCE_AVG) / 2;
    assert.ok(
      Math.abs(textCentreX - CANVAS_CENTRE_X) <= 10,
      `${label}: text centre x = ${textCentreX.toFixed(0)}, want ${CANVAS_CENTRE_X} +/- 10 (box x=${x} w=${width})`,
    );
    assert.ok(Math.abs(y + height / 2 - CANVAS_CENTRE_Y) <= 1, `${label}: block centre y = ${y + height / 2}`);
    assert.ok(x + width <= 576 && y + height <= 288, `${label}: block overflows the canvas`);
  }
});

test("Focus draws the hint and nothing else", () => {
  const render = g2.renderG2Display(focusRoot(), liveContext());
  assert.equal(render.layout.showStatus, false, "the status line is chrome Focus does not need");
  assert.equal(render.layout.showFooter, false, "nor the footer");
  // Two containers: the centred hint, and the corner clock the user asked for.
  // They cannot overlap — the clock is above the body region entirely.
  assert.deepEqual(Object.keys(render.containers), ["1", "5"], "Focus is the hint plus the corner clock");
  assert.ok(render.layout.timer.y + render.layout.timer.height <= render.layout.body.y, "the clock never overlaps the hint");
  assert.match(render.containers[1], /Use the existing rule/);
  // None of the labels the request called out as noise.
  assert.doesNotMatch(render.containers[1], /COPILOT READY|MEETING|PREP|CONV ·|Press actions|Double exit/);
});

test("Wide keeps the full-width body, the status line and the footer", () => {
  const render = g2.renderG2Display(focusRoot(), liveContext({ mobileMeetingDisplayMode: "wide" }));
  assert.equal(render.layout.mode, "wide");
  assert.deepEqual(render.layout.body, { x: 0, y: 56, width: 576, height: 190 });
  assert.equal(render.layout.showStatus, true);
  assert.equal(render.layout.showFooter, true);
  assert.deepEqual(Object.keys(render.containers).sort(), ["1", "2", "3", "5"]);
  // The status bar gives up the corner rather than sitting under the clock.
  assert.ok(render.layout.status.width <= render.layout.timer.x, "status and clock must not overlap");
});

test("Focus is not merely Wide with fewer characters", () => {
  const hint = { answer: MEDIUM, keyPoints: ["structured case state", "targeted retrieval", "deterministic tools"], expiresAt: "2099-01-01T00:00:00Z" };
  const focus = g2.renderG2Display(focusRoot(), liveContext({}, hint));
  const wide = g2.renderG2Display(focusRoot(), liveContext({ mobileMeetingDisplayMode: "wide" }, hint));
  assert.notEqual(focus.layout.body.width, wide.layout.body.width, "different geometry");
  assert.ok(wide.body.length > focus.body.length, "Wide carries more context");
  assert.match(wide.body, /structured case state/, "Wide keeps the supporting points");
  assert.doesNotMatch(focus.body, /•/, "Focus is the answer, not a bullet list");
});

test("centering is geometric — never padded whitespace", () => {
  for (const answer of [SHORT, MEDIUM, LONG]) {
    const render = g2.renderG2Display(focusRoot(), liveContext({}, { answer, keyPoints: [], expiresAt: "2099-01-01T00:00:00Z" }));
    for (const line of render.body.split("\n")) {
      assert.equal(line, line.trim(), `line was padded to fake centering: ${JSON.stringify(line)}`);
      assert.doesNotMatch(line, /^\s|\s$| /, `whitespace padding found in ${JSON.stringify(line)}`);
    }
  }
});

test("Focus breaks lines semantically and never mid-sentence at the cap", () => {
  const render = g2.renderG2Display(focusRoot(), liveContext({}, { answer: LONG, keyPoints: [], expiresAt: "2099-01-01T00:00:00Z" }));
  const body = render.body;
  assert.ok(body.split("\n").length <= 6);
  // Whatever survives the cap ends on a sentence boundary.
  assert.match(body.trim(), /[.!?]$/, `Focus ended mid-sentence: ${JSON.stringify(body)}`);
});

test("balanced breaks: no one-word orphan line when the text can be split evenly", () => {
  const lines = g2.focusWrap("Use the existing FX rule first.");
  assert.equal(lines.length, 2);
  const [first, second] = lines.map((line) => line.length);
  assert.ok(Math.abs(first - second) <= 6, `unbalanced break: ${JSON.stringify(lines)}`);
});

test("focusBodyLayout stays inside the canvas for a pathological line", () => {
  const layout = g2.focusBodyLayout(["x".repeat(200)]);
  assert.ok(layout.width <= 576 && layout.x >= 0 && layout.x + layout.width <= 576);
  assert.ok(layout.y >= 0 && layout.y + layout.height <= 288);
});

test("menus and lists never use the Focus layout", () => {
  for (const route of ["mobile_meeting_menu", "mobile_meeting_controls", "mobile_meeting_transcript", "cockpit", "search", "workout", "system"]) {
    const render = g2.renderG2Display(g2.defaultState({ route, activePage: 4 }), liveContext());
    assert.equal(render.layout.mode, "wide", `${route} must stay scannable at full width`);
    assert.equal(render.layout.showFooter, true, `${route} keeps its gesture hints`);
  }
});

test("an empty hint still leaves a non-empty, centred body", () => {
  const render = g2.renderG2Display(focusRoot(), liveContext({}, { answer: "", keyPoints: [], expiresAt: "2099-01-01T00:00:00Z" }));
  assert.ok(render.containers[1].length > 0, "the capture container is never blank");
  // Same correction as the first test: the ink is what has to be centred, and
  // the box around it is quantised, so the box's own midpoint is not the check.
  const longest = render.containers[1].split(/\n/).reduce((max, line) => Math.max(max, line.length), 1);
  const textCentreX = render.layout.body.x + 6 + (longest * g2.G2_GLYPH_ADVANCE_AVG) / 2;
  assert.ok(Math.abs(textCentreX - CANVAS_CENTRE_X) <= 10, `placeholder text centre x = ${textCentreX.toFixed(0)}`);
});

// --- Text centring, measured the way the eye sees it ------------------------
//
// The test above ("an empty hint still leaves a non-empty, centred body")
// asserts that the CONTAINER is centred, and it always passed. Screenshots from
// the Even Hub simulator showed the text inside it sitting left of the middle
// anyway: the container's width is quantised up to a 32 px step so it stops
// being rebuilt on every one-character change, and every pixel of that rounding
// became empty space on the right, because the firmware has no alignment and
// text starts at the container's left padding.
//
// Measured on 20-final-focus.png: the ink block's centre was x=266 against a
// display centre of 288 — 22 px left. So these assert the position of the TEXT,
// which is the thing being looked at, rather than the box it happens to sit in.

// Where the longest line's ink actually starts and ends.
function textCentre(layout, lines) {
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 1);
  const left = layout.x + 6; // G2_FOCUS_PADDING
  return left + (longest * g2.G2_GLYPH_ADVANCE_AVG) / 2;
}

test("the Focus text block is centred on the glass, not merely its container", () => {
  const cases = [
    ["one short line", ["first."]],
    ["two balanced lines", ["Use the existing", "FX rule first,"]],
    ["one long line", ["Use the existing FX rule"]],
    ["three lines", ["Structured state first,", "then targeted retrieval,", "with deterministic tools."]],
    ["a single word", ["Yes."]],
    ["near the width cap", ["I would use a hybrid architecture rather"]],
  ];
  for (const [name, lines] of cases) {
    const layout = g2.focusBodyLayout(lines);
    const centre = textCentre(layout, lines);
    assert.ok(
      Math.abs(centre - CANVAS_CENTRE_X) <= 10,
      `${name}: text centre ${centre.toFixed(0)} is ${Math.abs(centre - CANVAS_CENTRE_X).toFixed(0)} px from the display centre ${CANVAS_CENTRE_X} (layout ${JSON.stringify(layout)})`,
    );
  }
});

test("centring never pushes the Focus container off the canvas", () => {
  for (const lines of [["Yes."], ["x".repeat(200)], ["a".repeat(46)], [""], ["one", "two", "three"]]) {
    const layout = g2.focusBodyLayout(lines);
    assert.ok(layout.x >= 0, `negative x for ${JSON.stringify(lines)}: ${JSON.stringify(layout)}`);
    assert.ok(layout.x + layout.width <= 576, `overflows right edge for ${JSON.stringify(lines)}: ${JSON.stringify(layout)}`);
  }
});

test("the container is still quantised, so one extra character does not rebuild the page", () => {
  // The rounding that caused the off-centre text is what keeps the page stable;
  // the fix moves the box, it does not stop quantising the box.
  const a = g2.focusBodyLayout(["Use the existing FX"]);
  const b = g2.focusBodyLayout(["Use the existing FXs"]);
  assert.equal(a.width, b.width, "a one-character change must not resize the container");
});

// --- Wide mode: the body must not repeat the status line --------------------
//
// Seen on a simulator render of Wide during a Conversation:
//
//   CONV · AUTO · PT-BR · MODEL          0:11     <- status line
//   MODEL                                         <- body, first line
//   Use the existing FX rule first.
//   • It already covers this scenario.
//
// The provenance label was drawn twice. The body has six rows in total, so the
// duplicate cost a sixth of the space the answer had to live in, and in
// Conversation mode -- where there is no SAY/ASK intent to add -- the body's
// header line carried no information at all.
test("Wide does not repeat the provenance label the status line already shows", () => {
  const hint = { answer: "Use the existing FX rule first.", keyPoints: ["It already covers this scenario."], sourceType: "model", expiresAt: "2099-01-01T00:00:00Z" };
  const render = g2.renderG2Display(focusRoot(), liveContext({ mobileMeetingDisplayMode: "wide" }, hint));

  assert.match(render.containers[3], /MODEL/, "the status line still says where the answer came from");
  const bodyLines = render.containers[1].split(/\n/).filter(Boolean);
  assert.notEqual(bodyLines[0].trim(), "MODEL", `the body repeated the status line: ${JSON.stringify(bodyLines)}`);
  assert.match(bodyLines[0], /Use the existing FX rule/, "the answer should be the first thing in the body");
});

test("Wide keeps the SAY / ASK intent, which the status line does not carry", () => {
  for (const [mode, badge] of [["interview", "SAY"], ["interviewer", "ASK"]]) {
    const hint = {
      answer: "I led the migration end to end.",
      keyPoints: ["Owned the rollout plan."],
      sourceType: "prep-note", mode,
      kind: mode === "interviewer" ? "interviewer_question" : "answer",
      expiresAt: "2099-01-01T00:00:00Z",
    };
    const render = g2.renderG2Display(focusRoot(), liveContext({ mobileMeetingDisplayMode: "wide" }, hint));
    assert.match(render.containers[1], new RegExp(badge), `${mode}: the body must still say ${badge}`);
    assert.doesNotMatch(render.containers[1].split(/\n/)[0], /PREP/, `${mode}: provenance belongs to the status line only`);
  }
});

const assert = require("node:assert/strict");
const test = require("node:test");
const g2 = require("./mobile_g2_display_core.cjs");

const longText = Array.from({ length: 40 }, (_, i) => `Sentence number ${i + 1} of the opening section, long enough to wrap.`).join(" ");
const doc = {
  id: "d123456", kind: "document", title: "Interview guide", updated_at: "2026-11-08",
  sections: [
    { heading: "Opening", text: longText },
    { heading: "Questions", text: "Why this team?\n\nWhy now?" },
    { heading: "Checklist", text: "Arrive early." },
  ],
};

function ctx(overrides = {}) {
  return {
    reader: {
      documents: [{ id: doc.id, title: doc.title, kind: "pdf" }, { id: "d999999", title: "Treino", kind: "pdf" }],
      conversations: [{ id: "c1", title: "Grau e astigmatismo", updated_at: "2026-09-21T14:27:46Z" }],
      conversationsTotal: 120,
      positions: {},
      last: null,
      open: null,
      ...overrides,
    },
    workoutPlan: { workouts: [] },
  };
}

test("Reader pages: never more than six rows of 52, sections start a page, nothing lost", () => {
  const pages = g2.readerPages(doc);
  for (const page of pages) {
    const rows = page.text.split("\n");
    assert.ok(rows.length <= g2.READER_PAGE_ROWS, `page too tall: ${rows.length}`);
    assert.ok(rows.every((row) => row.length <= 52));
    assert.notEqual(rows[0], "");
    assert.notEqual(rows[rows.length - 1], "");
  }
  const firsts = [0, 1, 2].map((s) => pages.findIndex((p) => p.section === s));
  assert.match(pages[firsts[1]].text, /^QUESTIONS\nWhy this team\?/);
  const all = pages.map((p) => p.text).join(" ").replace(/\s+/g, " ");
  for (let i = 1; i <= 40; i += 1) assert.ok(all.includes(`Sentence number ${i} `), `lost sentence ${i}`);
});

test("Reader root shows what to continue and opens the library on Press", () => {
  const context = ctx({ last: { kind: "document", id: doc.id, title: doc.title }, positions: { [`document:${doc.id}`]: { page: 3, total: 10 } } });
  let state = g2.defaultState({ route: "reader" });
  const display = g2.renderG2Display(state, context);
  assert.equal(display.header, "READER 7/7");
  assert.match(display.body, /CONTINUE · Interview guide\nPage 4\/10 · 40% read/);
  assert.match(display.body, /2 DOCUMENTS · 120 PC CHATS/);
  const reduced = g2.reduceGesture(state, "tap", context);
  assert.equal(reduced.state.route, "reader_library");
  assert.equal(reduced.effect.type, "reader_refresh");
  assert.match(g2.renderG2Display(reduced.state, context).body, /^> Continue: Interview guide/);
});

test("opening a document resumes its page, swipes page and reports the position", () => {
  let context = ctx({ positions: { [`document:${doc.id}`]: { page: 2, total: 9 } } });
  let state = g2.defaultState({ route: "reader" });
  state = g2.reduceGesture(state, "tap", context).state;
  const opened = g2.reduceGesture(state, "tap", context);
  assert.deepEqual(opened.effect, { type: "reader_open", kind: "document", id: doc.id, title: doc.title });
  state = opened.state;
  assert.equal(state.route, "reader_page");
  assert.equal(state.semanticPageIndex, 2);
  // Content not loaded yet: a holding screen, gestures do nothing harmful.
  assert.match(g2.renderG2Display(state, context).body, /^Opening/);
  context = ctx({ open: { ...doc, status: "ready" } });
  const pages = g2.readerPages(doc);
  const display = g2.renderG2Display(state, context);
  assert.match(display.header, new RegExp(`3/${pages.length} · \\d+%$`));
  const swiped = g2.reduceGesture(state, "scroll_down", context);
  assert.equal(swiped.state.semanticPageIndex, 3);
  assert.deepEqual(swiped.effect, { type: "reader_position", kind: "document", id: doc.id, title: doc.title, page: 3, total: pages.length });
  // Press skips to the next section; Double goes back to the library.
  const pressed = g2.reduceGesture(swiped.state, "tap", context);
  assert.equal(g2.readerPages(doc)[pressed.state.semanticPageIndex].section, 1);
  assert.equal(g2.reduceGesture(pressed.state, "double", context).state.route, "reader_library");
});

test("first page of a swipe-up stays put instead of leaving the document", () => {
  const context = ctx({ open: { ...doc, status: "ready" } });
  const state = g2.defaultState({ route: "reader_page", readerItemId: doc.id, readerKind: "document", semanticPageIndex: 0 });
  const reduced = g2.reduceGesture(state, "scroll_up", context);
  assert.equal(reduced.state.route, "reader_page");
  assert.equal(reduced.effect, null);
});

test("PC conversations list loads, opens a conversation, and explains an offline PC", () => {
  let state = g2.defaultState({ route: "reader" });
  state = g2.reduceGesture(state, "tap", ctx()).state;
  state.selectedItemIndex = 2; // Interview, Treino, PC conversations
  const reduced = g2.reduceGesture(state, "tap", ctx());
  assert.equal(reduced.state.route, "reader_conversations");
  assert.equal(reduced.effect.type, "reader_conversations_refresh");
  assert.match(g2.renderG2Display(reduced.state, ctx()).body, /21 SEP Grau e astigmatismo/);
  const opened = g2.reduceGesture(reduced.state, "tap", ctx());
  assert.deepEqual(opened.effect, { type: "reader_open", kind: "conversation", id: "c1", title: "Grau e astigmatismo" });
  const offline = g2.renderG2Display(reduced.state, ctx({ conversations: [], conversationsStatus: "offline" }));
  assert.match(offline.body, /PC unreachable/);
});

test("an item that failed to open says so and still allows Double back", () => {
  const state = g2.defaultState({ route: "reader_page", readerItemId: "c1", readerKind: "conversation", history: [{ route: "reader_conversations" }] });
  const context = ctx({ open: { id: "c1", kind: "conversation", status: "error", error: "PC unreachable" } });
  assert.match(g2.renderG2Display(state, context).body, /Could not open this item\n\nPC unreachable/);
  assert.equal(g2.reduceGesture(state, "double", context).state.route, "reader_conversations");
});

test("Workout: five-day plan shows each day's focus; detail shows rest range, focus, protocol", () => {
  const workouts = [1, 2, 3, 4, 5].map((n) => ({
    id: `primary-t${n}`, code: `T${n}`, name: `Treino ${n}`, focus: ["Quadríceps + panturrilha", "Costas + tríceps", "Posterior + glúteos + panturrilha", "Ombros + antebraços", "Peito + bíceps"][n - 1],
    exercises: [
      { order: 1, name: "Leg press", sets: 4, reps: "10 + 6", rest_seconds: 90, focus: "Quadríceps, glúteos e posteriores", notes: "Protocolo por série: 10 repetições com 3 s de excêntrica, 10 s de pausa, depois mais 6 repetições. Descanso 90-120 s." },
      { order: 2, name: "Panturrilha no leg press", sets: 4, reps: "12-15", rest_seconds: 60, notes: "Descanso 60-90 s." },
    ],
  }));
  const context = { workoutPlan: { workouts } };
  let state = g2.defaultState({ route: "workout" });
  assert.equal(g2.renderG2Display(state, context).body, "5 WORKOUTS\nT1 Quadríceps + panturrilha\nT2 Costas + tríceps\nT3 Posterior + glúteos + panturrilha\nT4 Ombros + antebraços\nT5 Peito + bíceps");
  state = g2.reduceGesture(state, "tap", context).state;
  state = g2.reduceGesture(state, "tap", context).state;
  state = g2.reduceGesture(state, "tap", context).state;
  assert.equal(state.route, "exercise_detail");
  const detail = g2.renderG2Display(state, context);
  assert.match(detail.header, /^1\/2 · LEG PRESS/);
  assert.match(detail.body, /^4 × 10 \+ 6\nRest 1:30 \(90-120s\)\nFocus: Quadríceps, glúteos e posteriores\nProtocolo por série/);
  // Swipe walks to the next exercise; Double returns to the list on it.
  state = g2.reduceGesture(state, "scroll_down", context).state;
  assert.match(g2.renderG2Display(state, context).header, /^2\/2 · PANTURRILHA/);
  assert.match(g2.renderG2Display(state, context).body, /^4 × 12-15\nRest 1:00 \(60-90s\)$/);
  state = g2.reduceGesture(state, "double", context).state;
  assert.equal(state.route, "exercises");
  assert.equal(state.selectedItemIndex, 1);
});

test("Double from a document returns to the library with the cursor on that document", () => {
  let context = ctx();
  let state = g2.reduceGesture(g2.defaultState({ route: "reader" }), "tap", context).state;
  state = g2.reduceGesture(state, "scroll_down", context).state; // Treino (index 1)
  const opened = g2.reduceGesture(state, "tap", context);
  // The app records it as last-read, which adds the Continue row on top.
  context = ctx({ last: { kind: "document", id: "d999999", title: "Treino" }, open: { id: "d999999", kind: "document", title: "Treino", status: "ready", sections: [{ heading: "", text: "x" }] } });
  const back = g2.reduceGesture(opened.state, "double", context).state;
  assert.equal(back.route, "reader_library");
  assert.match(g2.renderG2Display(back, context).body, /^> Continue: Treino/);
});

"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const core = require("./mobile_g2_display_core.cjs");

const board = (overrides = {}) => ({
  date: "2026-12-19",
  counts: { due: 1, suggestions: 2, open: 2 },
  actions: [
    { id: "act-1", type: "action", title: "Enviar a carta ao banco", date: "2026-12-18", priority: "P2", when: "overdue" },
    { id: "act-2", type: "action", title: "Rever o contrato", date: "2027-01-05", priority: "P3", when: "upcoming" },
  ],
  suggestions: [
    { id: "sug-1", type: "suggestion", title: "Ligar para a seguradora", description: "Pedir a segunda via da apolice.", date: "2026-12-22", priority: "P3", kind: "reminder" },
    { id: "sug-2", type: "suggestion", title: "Marcar dentista", description: "", date: "", priority: "P3" },
  ],
  ...overrides,
});
const context = (b = board()) => ({ today: { nextMeeting: { title: "Daily", startTime: "10:00" }, meetingsToday: { items: [] }, board: b }, conversationsSummary: { day: { total: 3 }, week: { total: 9, projects: [] } } });
const press = (state, gesture, ctx = context()) => core.reduceGesture(state, gesture, ctx);

test("the cockpit says what is due and what is new, and stays as it was without a board", () => {
  const body = core.renderG2Display(core.defaultState(), context()).body;
  assert.match(body, /TO DO 1 due · 2 new/);
  assert.ok(body.split("\n").length <= 5);
  assert.doesNotMatch(core.renderG2Display(core.defaultState(), { today: {} }).body, /TO DO/);
});

test("due first, then suggestions, then the rest", () => {
  assert.deepEqual(core.todoItems(context()).map((i) => i.id), ["act-1", "sug-1", "sug-2", "act-2"]);
  const { state } = core.reduceMenuSelection(core.defaultState(), core.MENU_ACTIONS.TODO_LIST, context());
  const render = core.renderG2Display(state, context());
  assert.match(render.body, /> Enviar a carta ao banco · LATE/);
  assert.match(render.body, /NEW · Ligar para a seguradora · 22 DEC/);
});

test("a suggestion is accepted from the glasses in: open, options, confirm", () => {
  let { state } = core.reduceMenuSelection(core.defaultState(), core.MENU_ACTIONS.TODO_LIST, context());
  ({ state } = press(state, "scroll_down"));
  ({ state } = press(state, "tap"));
  assert.equal(state.route, "todo_detail");
  assert.match(core.renderG2Display(state, context()).body, /segunda via/);
  ({ state } = press(state, "tap"));
  const { state: after, effect } = press(state, "tap");
  assert.deepEqual([effect.type, effect.id, effect.decision], ["todo_decide", "sug-1", "accept"]);
  assert.equal(after.route, "todo_list");
  assert.equal(press(after, "double").state.route, "cockpit");
});

test("a list that moves under the wearer never changes which item is decided", () => {
  let { state } = core.reduceMenuSelection(core.defaultState(), core.MENU_ACTIONS.TODO_LIST, context());
  ({ state } = press(state, "scroll_down"));
  ({ state } = press(state, "tap"));
  const moved = context(board({ actions: [], suggestions: [...board().suggestions].reverse() }));
  ({ state } = press(state, "tap", moved));
  assert.equal(press(state, "tap", moved).effect.id, "sug-1");
  const gone = context(board({ actions: [], suggestions: [] }));
  assert.equal(press(state, "tap", gone).effect, null);
  assert.match(core.renderG2Display(state, gone).body, /no longer on the list/);
});

test("an action offers done and tomorrow", () => {
  let { state } = core.reduceMenuSelection(core.defaultState(), core.MENU_ACTIONS.TODO_LIST, context());
  ({ state } = press(state, "tap"));
  ({ state } = press(state, "tap"));
  assert.equal(press(state, "tap").effect.decision, "complete");
  ({ state } = press(state, "scroll_down"));
  assert.equal(press(state, "tap").effect.decision, "tomorrow");
});

test("no gesture on any to-do screen throws, with or without data", () => {
  for (const route of ["todo_list", "todo_detail", "todo_options"]) {
    for (const ctx of [context(), context(null), {}]) {
      for (const gesture of ["tap", "double", "scroll_up", "scroll_down"]) {
        for (const todoId of ["", "sug-1", "nope"]) {
          const state = core.normalizeState({ route, selectedItemIndex: 9, semanticPageIndex: 9, todoId });
          core.reduceGesture(state, gesture, ctx);
          core.renderG2Display(state, ctx);
        }
      }
    }
  }
});

test("the menu is the same on every product root and holds all its items", () => {
  const roots = ["cockpit", "workout", "health", "system", "reader"].map((route) => JSON.stringify(core.contextualMenu(core.normalizeState({ route }), context()).items));
  assert.equal(new Set(roots).size, 1);
  const items = JSON.parse(roots[0]);
  assert.equal(items.length, core.MENU_MAX_ITEMS);
  assert.ok(items.some((i) => i.id === core.MENU_ACTIONS.TODO_LIST) && items.some((i) => i.id === core.MENU_ACTIONS.SUMMARY_WEEKLY));
});

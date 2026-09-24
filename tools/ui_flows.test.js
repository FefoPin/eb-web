"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildFlows, FLOWS, KINDS } = require("./ui_flows");

test("every arrow connects two steps that exist, and every step has a column", () => {
  for (const flow of FLOWS) {
    const ids = new Set(flow.steps.map((s) => s.id));
    for (const [from, to] of flow.edges) {
      assert.ok(ids.has(from) && ids.has(to), `${flow.id}: ${from} -> ${to}`);
    }
    for (const step of flow.steps) assert.ok(KINDS.includes(step.kind), `${flow.id}.${step.id}`);
  }
});

test("every visible string exists in Portuguese, English and French", () => {
  for (const flow of FLOWS) {
    for (const triple of [flow.title, flow.summary, ...flow.steps.flatMap((s) => [s.title, s.text])]) {
      assert.equal(triple.length, 3);
      assert.ok(triple.every((v) => typeof v === "string" && v.trim()), JSON.stringify(triple));
    }
  }
});

test("an expired Google login shows as a failing source with the fix", () => {
  const view = buildFlows({
    language: "pt",
    live: { calendar: { google: { lastError: "Google HTTP 401: invalid_grant" }, outlook: { lastSuccessAt: new Date().toISOString(), meetings: 3 } } },
  });
  const google = view.flows.find((f) => f.id === "calendar").steps.find((s) => s.id === "google");
  assert.equal(google.status.state, "error");
  assert.match(google.status.message, /expirou/);
  assert.match(google.status.fix, /Reconecte/);
  const outlook = view.flows.find((f) => f.id === "calendar").steps.find((s) => s.id === "outlook");
  assert.equal(outlook.status.state, "ok");
});

test("unknown sources stay neutral instead of being guessed healthy", () => {
  const view = buildFlows({ language: "en", live: {} });
  const todoist = view.flows.find((f) => f.id === "actions").steps.find((s) => s.id === "todoist");
  assert.equal(todoist.status.state, "off");
  assert.equal(view.flows.find((f) => f.id === "search").steps.find((s) => s.id === "index").status, null);
});

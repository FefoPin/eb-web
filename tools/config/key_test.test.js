"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { REQUESTS, testKey } = require("./key_test");
const guides = require("./secret_guides");

const KEY = "sk-fake-only-for-tests";
const service = (saved = {}, env = {}) => ({ env, getSecret: (id) => saved[id] || "" });
const answer = (status, body = "{}", type = "application/json") => async () => ({ status, headers: { get: () => type }, text: async () => body });
const run = (fetchImpl, id = "ai.openai.api_key", config = service({ [id]: KEY }), extra = {}) => testKey(config, id, { fetchImpl, ...extra });

test("each answer of the service becomes one clear state", async () => {
  assert.equal((await run(answer(200))).state, "live");
  assert.equal((await run(answer(401))).state, "rejected");
  assert.equal((await run(answer(429))).state, "live");
  assert.equal((await run(answer(500))).state, "unknown");
  assert.equal((await run(answer(403, "<html>", "text/html"))).state, "blocked");
  assert.equal((await run(answer(403, "Missing scopes: api.model.read"))).state, "limited");
  assert.equal((await run(async () => { throw new Error("fetch failed"); })).state, "unknown");
  assert.equal((await run(answer(400, "API key not valid"), "ai.gemini.api_key")).state, "rejected");
});

test("nothing saved is said plainly, and no request leaves", async () => {
  let calls = 0;
  const result = await run(async () => { calls++; }, "ai.openai.api_key", service());
  assert.deepEqual([result.state, calls], ["missing", 0]);
});

test("a typed key is tested before it is saved, and is never echoed", async () => {
  let sent = "";
  const result = await run(async (url, options) => { sent = options.headers.authorization; return answer(200)(); }, "ai.openai.api_key", service(), { value: ` ${KEY} ` });
  assert.equal(sent, `Bearer ${KEY}`);
  assert.equal(result.testedTyped, true);
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test("a key that cannot even be sent is wrong, not 'offline'", async () => {
  assert.equal((await run(answer(200), "ai.openai.api_key", service({ "ai.openai.api_key": "sk-a\nb" }))).state, "rejected");
  assert.equal((await testKey(service({ "ai.openai.api_key": "sk-…abc" }), "ai.openai.api_key")).state, "rejected");
});

test("an environment variable that wins over the saved key is named", async () => {
  const result = await run(answer(200), "ai.openai.api_key", service({ "ai.openai.api_key": KEY }, { OPENAI_API_KEY: KEY }));
  assert.equal(result.shadowedBy, "OPENAI_API_KEY");
  const said = guides.keyResult(result, "pt", { saved: true });
  assert.equal(said.kind, "warn");
  assert.match(said.text, /OPENAI_API_KEY/);
});

test("the calendar link must really be a calendar", async () => {
  const id = "integrations.outlook.calendar_url";
  const config = service({ [id]: "https://calendar.example/x.ics" });
  assert.equal((await run(answer(200, "BEGIN:VCALENDAR", "text/calendar"), id, config)).state, "live");
  assert.equal((await run(answer(200, "<html>login", "text/html"), id, config)).state, "rejected");
});

test("every request is HTTPS and says the result in three languages", () => {
  for (const [id, build] of Object.entries(REQUESTS)) assert.match(build(id.endsWith("_url") ? "https://x.example/a.ics" : KEY).url, /^https:\/\//);
  for (const lang of ["pt", "en", "fr"]) {
    for (const state of ["live", "limited", "rejected", "blocked", "unknown", "missing", "untestable"]) {
      const said = guides.keyResult({ id: "ai.openai.api_key", state }, lang, { saved: true });
      assert.ok(said.text.startsWith(guides.keyText("saved", lang)), `${lang} ${state}`);
      assert.equal(said.kind === "bad", state === "rejected");
    }
  }
});

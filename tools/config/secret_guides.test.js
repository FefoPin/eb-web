"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const guides = require("./secret_guides");
const { SECRET_DEFINITIONS } = require("./schema");

test("every AI and transcription credential explains itself in pt, en and fr", () => {
  const ids = Object.keys(SECRET_DEFINITIONS || {}).filter((id) => /^(ai|transcription)\./.test(id));
  assert.ok(ids.length >= 7, `expected the AI/STT secrets, got ${ids.length}`);
  for (const id of ids) {
    const g = guides.GUIDES[id];
    assert.ok(g, `no guide for ${id}`);
    for (const key of ["purpose", "how"]) {
      assert.equal(g[key].length, 3, `${id}.${key}`);
      assert.ok(g[key].every((text) => text && text.trim()), `${id}.${key}`);
    }
  }
});

test("the free starter set only names credentials that are free or come with free credit", () => {
  for (const step of guides.startFree("pt").steps) {
    assert.ok(["free", "credit"].includes(guides.GUIDES[step.id].free), step.id);
    assert.match(step.url, /^https:\/\//);
  }
});

test("Soniox is not advertised as free (new accounts get no credit since 2025-10)", () => {
  assert.equal(guides.guideFor("transcription.soniox.api_key", "pt").free, "paid");
});

test("an unknown or advanced credential still gets an honest line instead of nothing", () => {
  const g = guides.guideFor("relay.ocuclaw.token", "fr");
  assert.equal(g.advanced, true);
  assert.ok(g.purpose.length > 10);
});

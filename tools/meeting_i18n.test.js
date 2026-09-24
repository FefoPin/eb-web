"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const i18n = require("./meeting_i18n");

test("fixed UI phrases follow the cockpit language", () => {
  assert.equal(i18n.t("📟 Diagnostics", "pt"), "📟 Diagnóstico");
  assert.equal(i18n.t("📟 Diagnostics", "fr"), "📟 Diagnostic");
  assert.equal(i18n.t("📟 Diagnostics", "en"), "📟 Diagnostics");
});

test("surrounding whitespace is kept so inline layout does not shift", () => {
  assert.equal(i18n.t("  Healthy ", "pt"), "  Saudável ");
});

test("text with numbers in it is translated by pattern", () => {
  assert.equal(i18n.t("Transcription · Healthy · 99.8% connected · 1 switch(es)", "pt"), "Transcrição · Saudável · 99.8% conectada · 1 troca(s)");
  assert.equal(i18n.t("2 services need attention", "pt"), "2 serviços precisam de atenção");
  assert.equal(i18n.t("Today 13:30 · BO tour Gecko", "pt"), "Hoje 13:30 · BO tour Gecko");
});

test("unknown text is left alone rather than guessed", () => {
  assert.equal(i18n.t("Reunião sobre vouchers", "pt"), null);
});

test("every phrase has a Portuguese and a French entry", () => {
  for (const [english, values] of Object.entries(i18n.PHRASES)) {
    assert.equal(values.length, 2, english);
    assert.ok(values[0] && values[1], english);
  }
});

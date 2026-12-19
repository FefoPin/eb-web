"use strict";

// Health lines for the vault notes written by daily_brief.js:
//   - the morning briefing gets how the night went (Luis asked for it);
//   - the personal weekly gets a week of aggregates (also asked for).
//
// Aggregates only — never the raw samples. The store stays in
// %LOCALAPPDATA%\EvenBrain\Health; only these few lines reach the vault.

const path = require("node:path");

function hm(minutes) {
  const n = Math.round(Number(minutes));
  if (!Number.isFinite(n) || n <= 0) return "—";
  return `${Math.floor(n / 60)}h${String(n % 60).padStart(2, "0")}`;
}
function thousands(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "—";
}
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function mean(values) {
  const list = values.filter((v) => Number.isFinite(Number(v)) && Number(v) > 0).map(Number);
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
}
const WEEKDAYS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
function dayLabel(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${dateStr.slice(8, 10)}/${dateStr.slice(5, 7)}`;
}
function clockMinutes(clock) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(clock || ""));
  if (!match) return null;
  // Bedtimes after midnight count as late, not as early morning.
  const m = Number(match[1]) * 60 + Number(match[2]);
  return m < 12 * 60 ? m + 24 * 60 : m;
}
function clockLabel(minutes) {
  if (!Number.isFinite(minutes)) return "";
  const m = Math.round(minutes) % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function loadStore() {
  try {
    const health = require("./health_data");
    const { defaultStoreDir } = require("./health_import");
    return health.readStore(path.join(defaultStoreDir(), "health_daily.json"));
  } catch {
    return null;
  }
}

/** Markdown bullets for the morning briefing of `date`, or [] without data. */
function morningHealthLines(store, date) {
  const days = (store && store.days) || {};
  const keys = Object.keys(days).filter((k) => k <= date).sort();
  if (!keys.length) return [];
  const lastDay = keys[keys.length - 1];
  const lines = [];
  const night = (days[date] || {}).sleep;
  if (night && night.asleep_min) {
    const stages = [night.deep_min ? `profundo ${hm(night.deep_min)}` : "", night.rem_min ? `REM ${hm(night.rem_min)}` : ""].filter(Boolean).join(" · ");
    lines.push(`- **Sono:** ${hm(night.asleep_min)}${night.start ? ` (${night.start}–${night.end})` : ""}${stages ? ` · ${stages}` : ""}`);
  } else {
    lines.push("- **Sono:** sem registro desta noite.");
  }
  const week = Array.from({ length: 7 }, (_, i) => (days[addDays(date, -i)] || {}).sleep).filter((s) => s && s.asleep_min);
  const week90 = Array.from({ length: 90 }, (_, i) => (days[addDays(date, -i)] || {}).sleep).filter((s) => s && s.asleep_min);
  const avg7 = mean(week.map((s) => s.asleep_min));
  const avg90 = mean(week90.map((s) => s.asleep_min));
  if (avg7) lines.push(`- Média de 7 noites: ${hm(avg7)}${avg90 ? ` (90 dias: ${hm(avg90)})` : ""}`);
  const yesterday = days[addDays(date, -1)] || {};
  const activity = [yesterday.steps ? `${thousands(yesterday.steps)} passos` : "", yesterday.exercise_min ? `${yesterday.exercise_min} min de exercício` : ""].filter(Boolean).join(" · ");
  if (activity) lines.push(`- Ontem: ${activity}`);
  const resting = days[date]?.resting_hr || yesterday.resting_hr;
  if (resting) lines.push(`- Frequência de repouso: ${resting} bpm`);
  if (lastDay < addDays(date, -2)) lines.push(`- ⚠ Último dado do Apple Health: ${dayLabel(lastDay)}. A sincronização automática parou?`);
  return lines;
}

/** The "## Saúde" section of the personal weekly (Monday–Sunday), or [] without data. */
function weeklyHealthLines(store, monday) {
  const days = (store && store.days) || {};
  const range = (start) => Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const week = range(monday);
  const previous = range(addDays(monday, -7));
  const records = week.map((date) => ({ date, ...(days[date] || {}) }));
  const hasAny = records.some((r) => r.steps || (r.sleep && r.sleep.asleep_min) || r.resting_hr);
  const workouts = ((store && store.workouts) || []).filter((w) => w.date >= week[0] && w.date <= week[6]);
  if (!hasAny && !workouts.length) return [];

  const nights = records.filter((r) => r.sleep && r.sleep.asleep_min);
  const lines = [];
  if (nights.length) {
    const avg = mean(nights.map((r) => r.sleep.asleep_min));
    const prevAvg = mean(previous.map((d) => (days[d] || {}).sleep?.asleep_min));
    const best = nights.reduce((a, b) => (b.sleep.asleep_min > a.sleep.asleep_min ? b : a));
    const worst = nights.reduce((a, b) => (b.sleep.asleep_min < a.sleep.asleep_min ? b : a));
    const bed = mean(nights.map((r) => clockMinutes(r.sleep.start)).filter((m) => m !== null));
    const delta = prevAvg ? Math.round(avg - prevAvg) : null;
    lines.push(`- **Sono:** média ${hm(avg)} em ${nights.length} ${nights.length === 1 ? "noite" : "noites"}${delta ? ` (${delta > 0 ? "+" : "−"}${Math.abs(delta)} min vs semana anterior)` : ""}${bed ? `, deitando por volta de ${clockLabel(bed)}` : ""}.`);
    if (nights.length > 1 && best.sleep.asleep_min !== worst.sleep.asleep_min) lines.push(`  - Melhor: ${dayLabel(best.date)} ${hm(best.sleep.asleep_min)} · pior: ${dayLabel(worst.date)} ${hm(worst.sleep.asleep_min)}`);
    const short = nights.filter((r) => r.sleep.asleep_min < 6 * 60).length;
    if (short) lines.push(`  - ${short} ${short === 1 ? "noite" : "noites"} com menos de 6h`);
  }
  const steps = mean(records.map((r) => r.steps));
  if (steps) {
    const prevSteps = mean(previous.map((d) => (days[d] || {}).steps));
    lines.push(`- **Passos:** média ${thousands(steps)}/dia${prevSteps ? ` (semana anterior ${thousands(prevSteps)})` : ""}.`);
  }
  const exercise = records.reduce((sum, r) => sum + (Number(r.exercise_min) || 0), 0);
  if (exercise) lines.push(`- **Exercício:** ${exercise} min no total.`);
  if (workouts.length) {
    const byType = new Map();
    for (const w of workouts) byType.set(w.type || "Treino", (byType.get(w.type || "Treino") || 0) + 1);
    lines.push(`- **Treinos do Apple Watch:** ${workouts.length} (${[...byType].map(([type, n]) => `${n}× ${type}`).join(", ")}).`);
  }
  const resting = mean(records.map((r) => r.resting_hr));
  if (resting) {
    const prevResting = mean(previous.map((d) => (days[d] || {}).resting_hr));
    const delta = prevResting ? Math.round(resting - prevResting) : 0;
    lines.push(`- **Frequência de repouso:** ${Math.round(resting)} bpm${delta ? ` (${delta > 0 ? "+" : "−"}${Math.abs(delta)} vs semana anterior)` : ""}.`);
  }
  const hrv = mean(records.map((r) => r.hrv_ms));
  if (hrv) lines.push(`- **HRV:** ${Math.round(hrv)} ms.`);
  const weights = records.filter((r) => r.weight_kg);
  if (weights.length) lines.push(`- **Peso:** ${weights[weights.length - 1].weight_kg} kg (${dayLabel(weights[weights.length - 1].date)}).`);
  return lines;
}

module.exports = { loadStore, morningHealthLines, weeklyHealthLines };

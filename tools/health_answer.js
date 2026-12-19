"use strict";

// Deterministic answers to health questions asked through Search ("como dormi
// esta semana?", "quantos passos hoje?", "minha frequência cardíaca").
//
// The data is the Apple Health summary computed on the PC (health_data.js
// summarise()). Nothing here calls an LLM or writes anywhere: health data is
// sensitive and the vault lives on a corporate OneDrive, so the answer is
// built from numbers already on this machine and returned, never logged.

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

const TOPICS = Object.freeze({
  sleep: /\b(dormi|dormir|dormindo|sono|sleep|slept|deitei|acordei|noite de sono|horas de sono)\b/,
  steps: /\b(passos|steps|caminhei|andei|caminhada hoje)\b/,
  heart: /\b(frequencia cardiaca|batimentos?|coracao|resting heart|heart rate|hrv|variabilidade|fc de repouso)\b/,
  weight: /\b(meu peso|quanto (eu )?peso|peso corporal|body weight|my weight|emagreci|engordei)\b/,
  vo2: /\bvo2/,
  workouts: /\b(treinei|quantas vezes (eu )?treinei|apple watch.*treino|workouts? (this|last) week|exercitei)\b/,
  overview: /\b(minha saude|saude hoje|resumo de saude|health summary|my health|dados de saude)\b/,
});

/** Which health topics the question is about; empty when it is not one. */
function healthTopics(question) {
  const text = normalize(question);
  return Object.entries(TOPICS).filter(([, pattern]) => pattern.test(text)).map(([topic]) => topic);
}

function isHealthQuery(question) {
  return healthTopics(question).length > 0;
}

function period(question) {
  const text = normalize(question);
  if (/\b(semana|week|7 dias|sete dias)\b/.test(text)) return "week";
  if (/\b(mes|month|30 dias|trinta dias)\b/.test(text)) return "month";
  if (/\b(ano|year|anos|meses|tendencia|trend|historico)\b/.test(text)) return "trend";
  return "recent";
}

function hm(minutes) {
  const n = Math.round(Number(minutes));
  if (!Number.isFinite(n) || n <= 0) return "—";
  return `${Math.floor(n / 60)}h${String(n % 60).padStart(2, "0")}`;
}

function thousands(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ".") : "—";
}

const WEEKDAYS_PT = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
function dayLabel(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ""));
  if (!match) return String(dateKey || "");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return `${WEEKDAYS_PT[date.getUTCDay()]} ${match[3]}/${match[2]}`;
}

function monthLabel(month) {
  const [year, mo] = String(month || "").split("-");
  const names = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
  return `${names[Number(mo) - 1] || "?"}/${String(year || "").slice(2)}`;
}

function hasData(summary) {
  const s = summary || {};
  return Number((s.coverage || {}).days) > 0 || ((s.workouts || {}).recent || []).length > 0;
}

function signed(delta, unit = "") {
  const n = Math.round(Number(delta));
  if (!Number.isFinite(n) || n === 0) return "estável";
  return `${n > 0 ? "+" : "−"}${Math.abs(n)}${unit}`;
}

function sleepLines(summary, when) {
  const avg = summary.averages || {};
  const nights = (summary.nights || []).filter((night) => night && night.asleep_min);
  const night = summary.last_night || {};
  if (!nights.length && !night.asleep_min) return ["Sono: sem dados recentes."];
  if (when === "trend" || when === "month") {
    const months = (summary.trend || []).filter((m) => m.sleep_min).slice(when === "month" ? -2 : -6);
    const lines = [`Sono, média por mês: ${months.map((m) => `${monthLabel(m.month)} ${hm(m.sleep_min)}`).join(" · ") || "—"}.`];
    if (avg.sleep_90) lines.push(`Média dos últimos 90 dias: ${hm(avg.sleep_90)}.`);
    return lines;
  }
  if (when === "week") {
    const week = nights.slice(0, 7);
    const best = week.reduce((a, b) => (b.asleep_min > a.asleep_min ? b : a), week[0]);
    const worst = week.reduce((a, b) => (b.asleep_min < a.asleep_min ? b : a), week[0]);
    const lines = [`Sono na semana: média ${hm(avg.sleep_7)}${avg.sleep_90 ? ` (90 dias: ${hm(avg.sleep_90)})` : ""}.`];
    if (week.length > 1 && best.asleep_min !== worst.asleep_min) lines.push(`Melhor noite ${dayLabel(best.date)} ${hm(best.asleep_min)}; pior ${dayLabel(worst.date)} ${hm(worst.asleep_min)}.`);
    if (avg.bedtime_14) lines.push(`Você costuma dormir por volta de ${avg.bedtime_14}.`);
    return lines;
  }
  const lines = [`Última noite (${dayLabel(night.date)}): ${hm(night.asleep_min)} dormindo${night.start ? `, das ${night.start} às ${night.end}` : ""}.`];
  const stages = [night.deep_min ? `profundo ${hm(night.deep_min)}` : "", night.rem_min ? `REM ${hm(night.rem_min)}` : "", night.core_min ? `leve ${hm(night.core_min)}` : ""].filter(Boolean);
  if (stages.length) lines.push(`Fases: ${stages.join(", ")}.`);
  if (avg.sleep_7) lines.push(`Média da semana: ${hm(avg.sleep_7)}.`);
  return lines;
}

function stepsLines(summary, when) {
  const avg = summary.averages || {};
  const today = summary.today_activity || {};
  if (when === "trend" || when === "month") {
    const months = (summary.trend || []).filter((m) => m.steps).slice(when === "month" ? -2 : -6);
    return [`Passos, média diária por mês: ${months.map((m) => `${monthLabel(m.month)} ${thousands(m.steps)}`).join(" · ") || "—"}.`];
  }
  const lines = [];
  if (today.date) lines.push(`${today.date === summary.today ? "Hoje" : `Em ${dayLabel(today.date)}`}: ${thousands(today.steps)} passos${today.exercise_min !== undefined && today.exercise_min !== null ? `, ${today.exercise_min} min de exercício` : ""}.`);
  if (avg.steps_7) lines.push(`Média da semana: ${thousands(avg.steps_7)} passos/dia${avg.steps_90 ? ` (90 dias: ${thousands(avg.steps_90)})` : ""}.`);
  return lines.length ? lines : ["Passos: sem dados recentes."];
}

function heartLines(summary) {
  const avg = summary.averages || {};
  const lines = [];
  if (avg.resting_hr_7) lines.push(`Frequência de repouso: ${avg.resting_hr_7} bpm na semana${avg.resting_hr_90 ? ` (90 dias: ${avg.resting_hr_90}, ${signed(avg.resting_hr_7 - avg.resting_hr_90, " bpm")})` : ""}.`);
  if (avg.hrv_7) lines.push(`HRV: ${avg.hrv_7} ms na semana${avg.hrv_90 ? ` (90 dias: ${avg.hrv_90} ms)` : ""}.`);
  return lines.length ? lines : ["Coração: sem dados de frequência de repouso ou HRV."];
}

function weightLines(summary) {
  const body = summary.body || {};
  if (!body.weight_kg) return ["Peso: nenhum registro no Apple Health."];
  const change = Number(body.weight_change_90);
  return [`Peso: ${body.weight_kg} kg${body.weight_date ? ` em ${dayLabel(body.weight_date)}` : ""}${Number.isFinite(change) && change !== 0 ? ` (${change > 0 ? "+" : "−"}${Math.abs(change).toFixed(1)} kg em 90 dias)` : ""}.`];
}

function vo2Lines(summary) {
  const body = summary.body || {};
  return [body.vo2max ? `VO2 máx: ${body.vo2max}${body.vo2max_date ? ` em ${dayLabel(body.vo2max_date)}` : ""}.` : "VO2 máx: nenhum registro."];
}

function workoutLines(summary) {
  const workouts = summary.workouts || {};
  const recent = (workouts.recent || []).slice(0, 3);
  const lines = [`Treinos registrados no Apple Health: ${workouts.week_count || 0} nesta semana${workouts.weekly_avg_12 ? ` (média de ${workouts.weekly_avg_12}/semana em 12 semanas)` : ""}.`];
  if (recent.length) lines.push(`Últimos: ${recent.map((w) => `${dayLabel(w.date)} ${w.type || "treino"} ${Math.round(Number(w.duration_min) || 0)} min`).join(" · ")}.`);
  return lines;
}

/**
 * Answer a health question from the summary, or null when the question is not
 * about health. Returns { answer, shortAnswer, topics }.
 */
function answerHealthQuestion(question, summary) {
  const topics = healthTopics(question);
  if (!topics.length) return null;
  const s = summary || {};
  if (!hasData(s)) {
    const answer = "Ainda não há dados de saúde no Even Brain. Ative a sincronização automática na aba Health do app (Health Auto Export ou Atalhos), ou, uma vez só: Saúde › sua foto › Exportar Todos os Dados de Saúde e envie o export.zip pela mesma aba.";
    return { answer, shortAnswer: "Ainda não há dados de saúde importados.", topics };
  }
  const when = period(question);
  const wanted = topics.includes("overview") ? ["sleep", "steps", "heart", "workouts"] : topics;
  const lines = [];
  for (const topic of wanted) {
    if (topic === "sleep") lines.push(...sleepLines(s, when));
    else if (topic === "steps") lines.push(...stepsLines(s, when));
    else if (topic === "heart") lines.push(...heartLines(s));
    else if (topic === "weight") lines.push(...weightLines(s));
    else if (topic === "vo2") lines.push(...vo2Lines(s));
    else if (topic === "workouts") lines.push(...workoutLines(s));
  }
  const coverage = s.coverage || {};
  if (coverage.last_day) lines.push(`Fonte: Apple Health, dados até ${dayLabel(coverage.last_day)}.`);
  return { answer: lines.join("\n"), shortAnswer: lines[0], topics };
}

module.exports = { isHealthQuery, healthTopics, answerHealthQuestion };

const fs = require("fs");
const path = require("path");

const WORKOUT_DIR = require("./runtime_paths").vaultPath("PersonalCommandCenter", "02_Workouts");
const DATA_FILE = process.env.G2_WORKOUTS_FILE || path.join(WORKOUT_DIR, "workouts.json");
const SESSION_FILE = process.env.G2_WORKOUT_SESSION_FILE || path.join(WORKOUT_DIR, "current-session.json");
const HISTORY_JSON_FILE = process.env.G2_WORKOUT_HISTORY_JSON_FILE || path.join(WORKOUT_DIR, "workout-history.json");
const HISTORY_MD_FILE = process.env.G2_WORKOUT_HISTORY_MD_FILE || path.join(WORKOUT_DIR, "workout-history.md");

const DAY_ALIASES = new Map([
  ["monday", "monday"], ["mon", "monday"], ["segunda", "monday"], ["segunda feira", "monday"],
  ["tuesday", "tuesday"], ["tue", "tuesday"], ["terca", "tuesday"], ["terca feira", "tuesday"],
  ["wednesday", "wednesday"], ["wed", "wednesday"], ["quarta", "wednesday"], ["quarta feira", "wednesday"],
  ["thursday", "thursday"], ["thu", "thursday"], ["quinta", "thursday"], ["quinta feira", "thursday"],
  ["friday", "friday"], ["fri", "friday"], ["sexta", "friday"], ["sexta feira", "friday"],
  ["saturday", "saturday"], ["sat", "saturday"], ["sabado", "saturday"],
  ["sunday", "sunday"], ["sun", "sunday"], ["domingo", "sunday"],
]);

const DAY_LABELS = {
  monday: "Segunda",
  tuesday: "Terça",
  wednesday: "Quarta",
  thursday: "Quinta",
  friday: "Sexta",
  saturday: "Sábado",
  sunday: "Domingo",
};

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function loadJson(file, fallback = null) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function loadPlan(file = DATA_FILE) {
  return loadJson(file);
}

function defaultSession() {
  return {
    version: 3,
    active: false,
    workout_id: null,
    workout_name: null,
    workout_code: null,
    started_at: null,
    current_exercise_index: 0,
    rest_started_at: null,
    rest_seconds: null,
    completed_exercises: [],
    last_updated_at: null,
  };
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temp, file);
}

function loadSession(file = SESSION_FILE) {
  const session = loadJson(file, defaultSession());
  return { ...defaultSession(), ...(session || {}) };
}

function saveSession(session, file = SESSION_FILE) {
  const value = { ...session, last_updated_at: new Date().toISOString() };
  atomicWriteJson(file, value);
  return value;
}

function weekdayKey(dateArg, timezone) {
  const date = dateArg ? new Date(`${dateArg}T12:00:00Z`) : new Date();
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone || require("./user_timezone").userTimezone(),
    weekday: "long",
  }).format(date).toLowerCase();
}

function addDays(dateArg, days) {
  const base = dateArg ? new Date(`${dateArg}T12:00:00Z`) : new Date();
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

function workoutById(plan, workoutId) {
  return plan.workouts.find((workout) => workout.id === workoutId) || null;
}

function workoutByCode(plan, code) {
  const wanted = normalizeText(code).replace(/^treino /, "");
  return plan.workouts.find((workout) => normalizeText(workout.code) === wanted) || null;
}

/**
 * Last workout actually completed, read from the history file. Used to advance
 * a rotating program, which by definition cannot be derived from the weekday.
 */
function lastCompletedWorkoutId(historyJsonFile) {
  try {
    if (!historyJsonFile || !fs.existsSync(historyJsonFile)) return null;
    const raw = JSON.parse(fs.readFileSync(historyJsonFile, "utf8"));
    const entries = Array.isArray(raw) ? raw : (raw.sessions || raw.history || []);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const id = entries[index]?.workout_id;
      if (id) return id;
    }
    return null;
  } catch {
    return null;
  }
}

/** The workout after `lastWorkoutId` in a rotating program's fixed order. */
function nextInRotation(plan, lastWorkoutId) {
  const order = Array.isArray(plan?.rotation?.order) ? plan.rotation.order : [];
  if (!order.length) return null;
  const position = order.indexOf(lastWorkoutId);
  // Nothing completed yet (or an id no longer in the program): start at the top.
  const nextId = position === -1 ? order[0] : order[(position + 1) % order.length];
  return workoutById(plan, nextId);
}

/**
 * What to train today.
 *
 * A rotating program ("Pull 1 -> Push 1 -> Legs 1 -> ... do not restart on
 * Monday") advances from the last completed session, so pass
 * options.lastWorkoutId. Plans without a `rotation` block keep using the
 * weekday map exactly as before.
 */
function scheduledWorkout(plan, dayKey, options = {}) {
  if (plan?.rotation?.order?.length) {
    // A continuous rotation controls which session is next, while the weekly
    // schedule still controls whether today is a training or recovery day.
    if (plan.weekly_schedule?.[dayKey]?.type === "rest") return null;
    const workout = nextInRotation(plan, options.lastWorkoutId ?? null);
    if (!workout) return null;
    const entry = {
      label: plan.rotation.label || "Rotativo",
      type: workout.type || "strength",
      workout_id: workout.id,
      rotation: true,
    };
    return { entry, workout };
  }
  const entry = plan.weekly_schedule?.[dayKey];
  if (!entry) return null;
  const workout = workoutById(plan, entry.workout_id);
  return workout ? { entry, workout } : null;
}

function firstExercise(workout) {
  return workout?.exercises?.[0] || null;
}

function availablePrescription(exercise) {
  const parts = [];
  if (exercise.sets != null) parts.push(`${exercise.sets} séries`);
  if (exercise.reps != null && !String(exercise.reps).toLowerCase().includes("confirmar")) parts.push(`${exercise.reps} reps`);
  if (exercise.rir != null) parts.push(`RIR ${exercise.rir}`);
  if (exercise.rest_seconds != null) parts.push(`descanso ${exercise.rest_seconds}s`);
  return parts.join(" | ");
}

function formatExercise(exercise, detailed = false) {
  if (!exercise) return "Exercício não encontrado.";
  const prescription = availablePrescription(exercise);
  if (!detailed) return prescription ? `${exercise.name}.\n${prescription}.` : `${exercise.name}.`;
  return [
    `${exercise.order}. ${exercise.name}`,
    exercise.equipment_label ? `Equipamento: ${exercise.equipment_label}.` : null,
    prescription || "Séries, repetições, RIR e descanso: a confirmar.",
    exercise.notes || null,
  ].filter(Boolean).join("\n");
}

function formatToday(plan, dayKey, prefix = "Hoje", detailed = false, listExercises = false, options = {}) {
  const rotating = Boolean(plan?.rotation?.order?.length);
  const lastWorkoutId = rotating ? lastCompletedWorkoutId(options.historyJsonFile) : null;
  const scheduled = scheduledWorkout(plan, dayKey, { lastWorkoutId });
  if (!scheduled) return `${prefix}: sem treino cadastrado.`;
  const { workout } = scheduled;
  // A rotating program has no notion of "tomorrow" or "Monday" — it advances
  // from the last session finished. Answering a weekday question as if it did
  // would hand back a confidently wrong workout.
  if (rotating && prefix !== "Hoje") {
    const first = firstExercise(workout);
    return [
      `Programa rotativo — não segue dia da semana.`,
      `Próximo: ${workout.name}.`,
      `${workout.focus}.`,
      `Primeiro: ${first ? first.name : "a confirmar"}.`,
    ].join("\n");
  }
  if (workout.id === "bike-casa") {
    return `${prefix}: Bike em casa.\nDuração e intensidade: a confirmar.`;
  }
  if (detailed) return formatWorkout(workout, true, prefix);
  if (listExercises) return formatWorkout(workout, false, prefix, true);
  const first = firstExercise(workout);
  return [
    `${prefix}: ${workout.name}.`,
    `${workout.focus}.`,
    `Primeiro: ${first ? first.name : "a confirmar"}.`,
  ].join("\n");
}

function formatWorkout(workout, detailed = false, prefix = null, listExercises = false) {
  if (!workout) return "Treino não encontrado.";
  const heading = prefix ? `${prefix}: ${workout.name}` : workout.name;
  if (!detailed && !listExercises) {
    const first = firstExercise(workout);
    return [`${heading}.`, `${workout.focus}.`, `Primeiro: ${first ? first.name : "a confirmar"}.`].join("\n");
  }
  if (listExercises && !detailed) {
    const exercises = (workout.exercises || []).map((ex, i) => `${ex.order || (i + 1)}. ${ex.name}`).join("\n");
    return `${heading} (${workout.focus}):\n${exercises}`;
  }
  const exercises = (workout.exercises || []).map((exercise) => formatExercise(exercise, true));
  return [
    `${heading}.`,
    workout.theme ? `Tema: ${workout.theme}.` : null,
    workout.character ? `Personagem: ${workout.character}.` : null,
    workout.quote ? `Quote: "${workout.quote}"` : null,
    `Foco: ${workout.focus}.`,
    ...exercises,
    "Dados não preenchidos permanecem a confirmar.",
  ].filter(Boolean).join("\n\n");
}

function formatList(plan) {
  return Object.entries(plan.weekly_schedule).map(([dayKey, entry]) => {
    const workout = workoutById(plan, entry.workout_id);
    return `${DAY_LABELS[dayKey]}: ${workout ? workout.name : "a confirmar"}`;
  }).join("\n");
}

function detectDay(query) {
  const normalized = normalizeText(query);
  for (const [alias, dayKey] of DAY_ALIASES.entries()) {
    if (normalized.includes(alias)) return dayKey;
  }
  return null;
}

function detectWorkoutCode(query) {
  const normalized = normalizeText(query);
  
  if (normalized.includes("vegeta") || normalized.includes("dragon ball z") || normalized.includes("final flash")) return "A";
  if (normalized.includes("zoro") || normalized.includes("roronoa") || normalized.includes("one piece") || normalized.includes("santoryu")) return "B";
  if (normalized.includes("kakashi") || normalized.includes("hatake") || normalized.includes("naruto") || normalized.includes("sharingan")) return "C";
  if (normalized.includes("killua") || normalized.includes("zoldyck") || normalized.includes("hunter") || normalized.includes("godspeed")) return "D";
  if (normalized.includes("gohan") || normalized.includes("ssj2") || normalized.includes("awakened rage")) return "E";

  const whitelist = new Set(["de", "da", "do", "hoje", "amanha", "segunda", "terca", "quarta", "quinta", "sexta", "sabado", "domingo", "secondary", "secondary", "primary", "detalhado", "completo", "full", "basico", "simples"]);

  function isValidCodeMatch(letter, matchIndex, fullMatchLength) {
    const code = letter.toUpperCase();
    if (code !== "A" && code !== "E") return true; // B, C, D, F are always valid
    const after = normalized.slice(matchIndex + fullMatchLength).trim();
    if (!after) return true; // End of string is valid
    const firstWord = after.split(" ")[0];
    return whitelist.has(firstWord);
  }

  let match = normalized.match(/\btreino\s*(?:de\s+|do\s+|da\s+)?([abcdef])\b/);
  if (match && isValidCodeMatch(match[1], match.index, match[0].length)) {
    return match[1].toUpperCase();
  }
  
  const strongMatch = normalized.match(/\b(?:treino|exercicio|treinar|ficha|fazer|rotina|programa|lema|personagem|avatar|frase|citacao)\s*(?:de\s+|do\s+|da\s+)?([abcdef])\b/);
  if (strongMatch && isValidCodeMatch(strongMatch[1], strongMatch.index, strongMatch[0].length)) {
    return strongMatch[1].toUpperCase();
  }

  const relaxedMatch = normalized.match(/\b(?:qual|meu)\s*(?:o\s+|a\s+)?([bcdf])\b/)
    || normalized.match(/\b([bcdf])\b\s*(?:hoje|amanha|segunda|terca|quarta|quinta|sexta|sabado|domingo)/);
  if (relaxedMatch) return relaxedMatch[1].toUpperCase();

  if (normalized.match(/^(?:qual\s+(?:o\s+)?|meu\s+)?a$/)) return "A";

  return null;
}

// Map a spoken muscle group ("costas", "peito", "ombro"...) to a workout code by
// matching it against each workout's `focus` field in the loaded plan. This is
// data-driven on purpose: Primary and Secondary have different splits (e.g. ombro is
// Treino C for Primary but lives elsewhere for Secondary), so reading `focus` from
// whichever plan is loaded keeps the mapping correct for both without hardcoding.
function muscleGroupCode(plan, query) {
  if (!plan || !Array.isArray(plan.workouts)) return null;
  const normalized = normalizeText(query);
  // terms: how the user might say it (accent-stripped) | focus: keyword(s) to look
  // for inside workout.focus. Order matters for compound days (costas+tríceps etc.).
  const groups = [
    { terms: ["costas", "dorsal", "dorsais", "pulley"], focus: ["costas"] },
    { terms: ["peito", "peitoral", "peitorais"], focus: ["peito"] },
    { terms: ["ombro", "ombros", "deltoide", "deltoides"], focus: ["ombro", "deltoide"] },
    { terms: ["triceps", "tricep"], focus: ["triceps"] },
    { terms: ["biceps", "bicep"], focus: ["biceps"] },
    { terms: ["antebraco", "antebracos"], focus: ["antebraco"] },
    { terms: ["quadriceps", "quadricep", "quadro"], focus: ["quadriceps"] },
    { terms: ["panturrilha", "panturrilhas"], focus: ["panturrilha"] },
    { terms: ["posterior", "gluteo", "gluteos", "isquio", "isquios", "isquiotibiais", "adutor", "adutores"], focus: ["posterior", "adutor"] },
    { terms: ["abdominal", "abdominais", "abdomen", "abdome", "core"], focus: ["abdominal", "core"] },
    { terms: ["perna", "pernas"], focus: ["quadriceps", "posterior"] },
  ];
  for (const group of groups) {
    const mentioned = group.terms.some((term) => new RegExp(`\\b${term}\\b`).test(normalized));
    if (!mentioned) continue;
    const candidates = plan.workouts.filter((w) => {
      const focus = normalizeText(w.focus);
      return group.focus.some((keyword) => focus.includes(keyword));
    });
    // Prefer a primary focus ("Posterior, glúteos") over a secondary mention
    // such as "deltoide posterior" in a back session.
    const workout = candidates.find((w) => group.focus.some((keyword) => normalizeText(w.focus).startsWith(keyword))) || candidates[0];
    if (workout && workout.code) return String(workout.code).toUpperCase();
  }
  return null;
}

function detectExerciseIndex(normalized) {
  const ordinals = [
    { words: ["primeiro", "1o", "1°", "first"], index: 0 },
    { words: ["segundo", "2o", "2°", "second"], index: 1 },
    { words: ["terceiro", "3o", "3°", "third"], index: 2 },
    { words: ["quarto", "4o", "4°", "fourth"], index: 3 },
    { words: ["quinto", "5o", "5°", "fifth"], index: 4 },
    { words: ["sexto", "6o", "6°", "sixth"], index: 5 },
    { words: ["setimo", "7o", "7°", "seventh"], index: 6 },
    { words: ["oitavo", "8o", "8°", "eighth"], index: 7 },
    { words: ["nono", "9o", "9°", "ninth"], index: 8 },
    { words: ["decimo", "10o", "10°", "tenth"], index: 9 }
  ];
  for (const group of ordinals) {
    if (group.words.some((word) => normalized.includes(word))) {
      return group.index;
    }
  }
  return null;
}

function isWorkoutQuery(question) {
  const normalized = normalizeText(question);
  const hasWorkoutKeyword = normalized.includes("treino")
    || normalized.includes("exercicio")
    || normalized.includes("academia")
    || normalized.includes("musculacao")
    || normalized.includes("cardio")
    || normalized.includes("alongamento")
    || normalized.includes("treinar")
    || normalized.includes("serie")
    || normalized.includes("descanso")
    || normalized.includes("proximo")
    || normalized.includes("finalizar")
    || normalized.includes("historico")
    || normalized.includes("bike")
    || normalized.includes("bicicleta")
    || /\btreino\s+[a-f]\b/.test(normalized)
    || /\b(treino|treinar)\b/.test(normalized);

  if (hasWorkoutKeyword) {
    return true;
  }

  if (normalized.includes("secondary") || normalized.includes("secondary")) {
    if (normalized.startsWith("quem e") || normalized.startsWith("quem foi") || normalized.startsWith("onde") || normalized.startsWith("como foi") || normalized.startsWith("o que e") || normalized.includes("quem e a secondary") || normalized.includes("quem e secondary") || normalized.includes("quem e secondary") || normalized.includes("quem e a secondary")) {
      return false;
    }
    return true;
  }

  return false;
}


function isConnectionProbe(query) {
  const normalized = normalizeText(query);
  return normalized === "ssj kakaroto"
    || normalized.includes("environment check")
    || normalized.includes("display test")
    || normalized.includes("connection test")
    || normalized.includes("teste de conexao");
}

function stripTransportMetadata(value) {
  let text = String(value || "").trim();
  const timestampPrefix = /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(?:GMT|UTC)[^\]]*\]\s*/i;
  while (timestampPrefix.test(text)) text = text.replace(timestampPrefix, "").trim();
  return text;
}

function pathsFromOptions(options = {}) {
  // Whose plan to use is decided exclusively by explicit name mention in
  // answerWorkoutQuestion (options.file/sessionFile already point at Secondary's
  // files when she's named). Do NOT infer identity from which session
  // happens to be "active" — that previously caused a generic "qual meu
  // treino hoje" from Primary to silently return Secondary's plan whenever her
  // session was active and his wasn't.
  return {
    data: options.file || DATA_FILE,
    session: options.sessionFile || SESSION_FILE,
    historyJson: options.historyJsonFile || HISTORY_JSON_FILE,
    historyMd: options.historyMdFile || HISTORY_MD_FILE,
  };
}

function activeWorkout(plan, session) {
  return session.active ? workoutById(plan, session.workout_id) : null;
}

function startWorkout(options = {}) {
  const paths = pathsFromOptions(options);
  const plan = loadPlan(paths.data);
  const existing = loadSession(paths.session);
  if (existing.active) {
    const workout = activeWorkout(plan, existing);
    const current = workout?.exercises?.[existing.current_exercise_index];
    return `Treino já iniciado: ${existing.workout_name}.\nAtual: ${current?.name || "a confirmar"}.`;
  }
  const explicitCode = options.workoutCode;
  const workout = explicitCode
    ? workoutByCode(plan, explicitCode)
    : scheduledWorkout(plan, weekdayKey(options.date, plan.timezone))?.workout;
  if (!workout) return "Não há treino cadastrado para iniciar.";
  const now = options.now ? new Date(options.now) : new Date();
  const session = saveSession({
    ...defaultSession(),
    active: true,
    workout_id: workout.id,
    workout_name: workout.name,
    workout_code: workout.code,
    started_at: now.toISOString(),
  }, paths.session);
  const first = workout.exercises?.[session.current_exercise_index];
  return `Treino iniciado: ${workout.name}.\nPrimeiro: ${first?.name || "a confirmar"}.`;
}

function currentExerciseAnswer(options = {}, first = false, detailed = false) {
  const paths = pathsFromOptions(options);
  const plan = loadPlan(paths.data);
  const session = loadSession(paths.session);
  let workout;
  let index = 0;
  if (session.active) {
    workout = activeWorkout(plan, session);
    index = first ? 0 : session.current_exercise_index;
  } else {
    workout = scheduledWorkout(plan, weekdayKey(options.date, plan.timezone))?.workout;
  }
  const exercise = workout?.exercises?.[index];
  const label = first ? "Primeiro" : "Atual";
  if (!exercise) return `${label}: exercício não encontrado.`;
  return `${label}: ${formatExercise(exercise, detailed)}`;
}

function nextExercise(options = {}) {
  const paths = pathsFromOptions(options);
  const plan = loadPlan(paths.data);
  const session = loadSession(paths.session);
  const workout = activeWorkout(plan, session);
  if (!workout) return "Nenhum treino ativo. Diga: iniciar treino.";
  const current = workout.exercises?.[session.current_exercise_index];
  if (current && !session.completed_exercises.includes(current.name)) {
    session.completed_exercises.push(current.name);
  }
  const nextIndex = session.current_exercise_index + 1;
  if (nextIndex >= (workout.exercises || []).length) {
    session.current_exercise_index = Math.max(0, workout.exercises.length - 1);
    session.rest_started_at = null;
    saveSession(session, paths.session);
    return "Último exercício concluído.\nDiga: encerrar treino.";
  }
  session.current_exercise_index = nextIndex;
  session.rest_started_at = null;
  session.rest_seconds = null;
  saveSession(session, paths.session);
  return `Próximo: ${formatExercise(workout.exercises[nextIndex], false)}`;
}

function startRest(options = {}) {
  const paths = pathsFromOptions(options);
  const plan = loadPlan(paths.data);
  const session = loadSession(paths.session);
  const workout = activeWorkout(plan, session);
  if (!workout) return "Nenhum treino ativo.";
  const exercise = workout.exercises?.[session.current_exercise_index];
  if (exercise?.rest_seconds == null) {
    return "Descanso não definido para este exercício.\nPreencha o tempo antes de iniciar.";
  }
  const now = options.now ? new Date(options.now) : new Date();
  session.rest_started_at = now.toISOString();
  session.rest_seconds = exercise.rest_seconds;
  saveSession(session, paths.session);
  return `Descanso iniciado: ${exercise.rest_seconds}s.`;
}

function restStatus(options = {}) {
  const paths = pathsFromOptions(options);
  const session = loadSession(paths.session);
  if (!session.active) return "Nenhum treino ativo.";
  if (!session.rest_started_at || session.rest_seconds == null) return "Nenhum descanso ativo.";
  const now = options.now ? new Date(options.now) : new Date();
  const elapsed = Math.max(0, Math.floor((now.getTime() - new Date(session.rest_started_at).getTime()) / 1000));
  const remaining = Math.max(0, session.rest_seconds - elapsed);
  if (remaining === 0) {
    session.rest_started_at = null;
    session.rest_seconds = null;
    saveSession(session, paths.session);
    return "Descanso concluído.";
  }
  return `Descanso: ${remaining}s restantes.`;
}

function skipRest(options = {}) {
  const paths = pathsFromOptions(options);
  const session = loadSession(paths.session);
  if (!session.active) return "Nenhum treino ativo.";
  if (!session.rest_started_at || session.rest_seconds == null) return "Nenhum descanso ativo.";
  session.rest_started_at = null;
  session.rest_seconds = null;
  saveSession(session, paths.session);
  return "Descanso encerrado. Continue o treino.";
}

function appendHistory(record, jsonFile, markdownFile) {
  const history = loadJson(jsonFile, []);
  history.push(record);
  atomicWriteJson(jsonFile, history);
  fs.mkdirSync(path.dirname(markdownFile), { recursive: true });
  if (!fs.existsSync(markdownFile)) fs.writeFileSync(markdownFile, "# Workout History\n\n", "utf8");
  const lines = [
    `\n### ${record.ended_at.slice(0, 10)} — ${record.workout_name}`,
    "",
    `- Início: ${record.started_at}`,
    `- Fim: ${record.ended_at}`,
    `- Duração: ${record.duration_minutes} min`,
    `- Exercícios concluídos: ${record.completed_exercises.length ? record.completed_exercises.join(", ") : "nenhum registrado"}`,
    "",
  ];
  fs.appendFileSync(markdownFile, lines.join("\n"), "utf8");
}

function endWorkout(options = {}) {
  const paths = pathsFromOptions(options);
  const session = loadSession(paths.session);
  if (!session.active) return "Nenhum treino ativo para encerrar.";
  const now = options.now ? new Date(options.now) : new Date();
  const started = new Date(session.started_at);
  const record = {
    id: `workout-${now.toISOString()}`,
    workout_id: session.workout_id,
    workout_name: session.workout_name,
    workout_code: session.workout_code,
    started_at: session.started_at,
    ended_at: now.toISOString(),
    duration_minutes: Math.max(0, Math.round((now.getTime() - started.getTime()) / 60000)),
    completed_exercises: session.completed_exercises,
  };
  appendHistory(record, paths.historyJson, paths.historyMd);
  saveSession(defaultSession(), paths.session);
  return `Treino encerrado: ${record.workout_name}.\nDuração: ${record.duration_minutes} min.`;
}

function historyAnswer(options = {}) {
  const paths = pathsFromOptions(options);
  const history = loadJson(paths.historyJson, []);
  if (!history.length) return "Histórico: nenhum treino concluído.";
  return history.slice(-3).reverse().map((record) => (
    `${record.ended_at.slice(0, 10)}: ${record.workout_name} — ${record.duration_minutes} min`
  )).join("\n");
}

function missingDetails(plan) {
  const missing = new Set();
  for (const workout of plan.workouts) {
    for (const exercise of workout.exercises || []) {
      if (exercise.sets == null) missing.add("séries");
      if (exercise.reps == null || String(exercise.reps).toLowerCase().includes("confirmar")) missing.add("repetições/duração");
      if (exercise.rir == null && workout.type !== "cardio") missing.add("RIR");
      if (exercise.rest_seconds == null) missing.add("descanso");
      if (exercise.load == null) missing.add("carga");
    }
  }
  missing.add("intensidade do cardio");
  return `Dados pendentes: ${Array.from(missing).join(", ")}.`;
}

function answerWorkoutQuestion(question, options = {}) {
  const query = stripTransportMetadata(question);
  const normalized = normalizeText(query);

  if (normalized.includes("secondary") || normalized.includes("secondary")) {
    const workoutsDir = path.dirname(options.file || DATA_FILE);
    const sessionDir = path.dirname(options.sessionFile || SESSION_FILE);
    const historyJsonDir = path.dirname(options.historyJsonFile || HISTORY_JSON_FILE);
    const historyMdDir = path.dirname(options.historyMdFile || HISTORY_MD_FILE);

    options = {
      ...options,
      file: path.join(workoutsDir, "workouts_secondary.json"),
      sessionFile: path.join(sessionDir, "current-session-secondary.json"),
      historyJsonFile: path.join(historyJsonDir, "workout-history-secondary.json"),
      historyMdFile: path.join(historyMdDir, "workout-history-secondary.md"),
    };
  }

  const paths = pathsFromOptions(options);
  const plan = loadPlan(paths.data);
  const detailed = normalized.includes("detalh") || normalized.includes("completo") || normalized.includes("full");

  if (isConnectionProbe(query)) return "SSJ KAKAROTO";

  const targetIndex = detectExerciseIndex(normalized);
  const showThree = normalized.includes("3 primeiro") || normalized.includes("tres primeiro") || normalized.includes("primeiros exercicio") || normalized.includes("3 exercicio") || normalized.includes("tres exercicio") || normalized.includes("3 primeiros") || normalized.includes("tres primeiros");

  if (targetIndex != null && !showThree) {
    const isGeneralSessionQuery = (targetIndex === 0 && (normalized.includes("primeiro exercicio") || normalized.includes("first exercise")))
      && !normalized.includes("amanha") && !normalized.includes("hoje") && !detectDay(query) && !detectWorkoutCode(query);
      
    if (!isGeneralSessionQuery) {
      const dayKey = detectDay(query) || (normalized.includes("amanha") ? weekdayKey(addDays(options.date, 1), plan.timezone) : weekdayKey(options.date, plan.timezone));
      const workoutCode = detectWorkoutCode(query);
      const workout = workoutCode ? workoutByCode(plan, workoutCode) : scheduledWorkout(plan, dayKey)?.workout;
      
      if (!workout) return "Treino não encontrado.";
      if (workout.id === "bike-casa") {
        return `${workout.name}: Bike em casa.`;
      }
      const exercise = workout.exercises?.[targetIndex];
      if (!exercise) return `${workout.name}: exercício ${targetIndex + 1} não encontrado.`;
      const label = `${targetIndex + 1}º`;
      return `${workout.name} (${label}): ${formatExercise(exercise, detailed)}`;
    }
  }

  const isQuoteQuery = normalized.includes("frase") || normalized.includes("lema") || normalized.includes("citacao") || normalized.includes("disse") || normalized.includes("fala");
  const isCharacterQuery = normalized.includes("personagem") || normalized.includes("quem e") || normalized.includes("avatar") || normalized.includes("quem representa");
  const isThemeQuery = normalized.includes("tema") || normalized.includes("anime") || normalized.includes("desenho") || normalized.includes("universo");

  if (isQuoteQuery || isCharacterQuery || isThemeQuery) {
    const workoutCode = detectWorkoutCode(query);
    const workout = workoutCode ? workoutByCode(plan, workoutCode) : scheduledWorkout(plan, weekdayKey(options.date, plan.timezone))?.workout;
    if (workout) {
      if (isQuoteQuery && workout.quote) {
        return `${workout.character}: "${workout.quote}"`;
      }
      if (isCharacterQuery && workout.character) {
        return `O personagem do ${workout.name} é ${workout.character}.`;
      }
      if (isThemeQuery && workout.theme) {
        return `O tema do ${workout.name} é ${workout.theme}.`;
      }
    }
  }

  if (showThree) {
    const dayKey = detectDay(query) || weekdayKey(options.date, plan.timezone);
    const scheduled = scheduledWorkout(plan, dayKey);
    const workoutCode = detectWorkoutCode(query);
    const workout = workoutCode ? workoutByCode(plan, workoutCode) : (scheduled ? scheduled.workout : null);
    if (!workout) return "Treino não encontrado.";
    if (workout.id === "bike-casa") {
      return `${workout.name}: Bike em casa.`;
    }
    const exercises = (workout.exercises || []).slice(0, 3).map((ex) => `${ex.order}. ${ex.name}`);
    return [`${workout.name} (3 primeiros):`, ...exercises].join("\n");
  }

  const wantsList = normalized.includes("quais") || normalized.includes("lista") || normalized.includes("exercicios") || normalized.includes("todos os") || normalized.includes("ver") || normalized.includes("quais sao");

  if (normalized.includes("dados ausentes") || normalized.includes("dados pendentes") || normalized.includes("o que falta")) return missingDetails(plan);
  if (normalized.includes("encerrar treino") || normalized.includes("finalizar treino")) return endWorkout(options);
  if (normalized.includes("iniciar descanso") || normalized.includes("comecar descanso")) return startRest(options);
  if (normalized.includes("quanto falta") || normalized.includes("descanso restante") || normalized.includes("rest status")) return restStatus(options);
  if (normalized.includes("proximo exercicio") || normalized === "proximo" || normalized.includes("next exercise")) return nextExercise(options);
  if (normalized.includes("iniciar treino") || normalized.includes("comecar treino") || normalized.includes("start workout")) {
    return startWorkout({ ...options, workoutCode: detectWorkoutCode(query) });
  }
  if (normalized.includes("historico")) return historyAnswer(options);
  if (normalized.includes("exercicio atual") || normalized.includes("current exercise")) return currentExerciseAnswer(options, false, detailed);
  if (normalized.includes("primeiro exercicio") || normalized.includes("first exercise")) return currentExerciseAnswer(options, true, detailed);
  // An explicit muscle-group query ("meu treino de costas", "dia de peito") names a
  // specific workout and must win over the implicit "today" fallback further down —
  // otherwise it silently returns whatever is scheduled for today. Only fires when no
  // workout letter/character was detected and no competing day/today/tomorrow signal
  // is present (those carry their own intent).
  if (!detectWorkoutCode(query)) {
    const muscleCode = muscleGroupCode(plan, query);
    const hasTimeSignal = detectDay(query)
      || normalized.includes("amanha") || normalized.includes("tomorrow")
      || normalized.includes("hoje") || normalized.includes("today");
    if (muscleCode && !hasTimeSignal) {
      const listExercises = normalized.includes("exercicio") || normalized.includes("lista")
        || normalized.includes("quais") || normalized.includes("mostrar")
        || normalized.includes("ver") || !detailed;
      return formatWorkout(workoutByCode(plan, muscleCode), detailed, null, listExercises);
    }
  }

  const isTomorrow = normalized.includes("amanha") || normalized.includes("tomorrow");
  const isToday = !normalized || (!isTomorrow && (normalized.includes("hoje") || normalized.includes("today")));

  if (isTomorrow) {
    const tomorrow = addDays(options.date, 1);
    return formatToday(plan, weekdayKey(tomorrow, plan.timezone), "Amanhã", detailed, wantsList, options);
  }
  if (isToday) {
    return formatToday(plan, weekdayKey(options.date, plan.timezone), "Hoje", detailed, wantsList, options);
  }
  if (normalized.includes("semana") || normalized.includes("weekly") || normalized.includes("agenda") || normalized.includes("schedule")) return formatList(plan);
  if (normalized.includes("cardio") || normalized.includes("bike") || normalized.includes("bicicleta")) return "Cardio: quinta e domingo.\nBike em casa; duração e intensidade a confirmar.";
  const dayKey = detectDay(query);
  if (dayKey) return formatToday(plan, dayKey, DAY_LABELS[dayKey], detailed, wantsList, options);
  const workoutCode = detectWorkoutCode(query);
  if (workoutCode) {
    const listExercises = normalized.includes("exercicio") || normalized.includes("lista") || normalized.includes("quais") || normalized.includes("mostrar") || normalized.includes("ver") || !detailed;
    return formatWorkout(workoutByCode(plan, workoutCode), detailed, null, listExercises);
  }
  return [formatToday(plan, weekdayKey(options.date, plan.timezone), "Hoje", detailed, wantsList, options), "Pergunte: amanhã, treino A, iniciar treino ou histórico."].join("\n");
}

function readArgValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function runCli(argv) {
  const args = argv.slice(2);
  const command = args[0] || "today";
  const date = readArgValue(args, "--date");
  const question = args.filter((arg, index) => arg !== "--date" && args[index - 1] !== "--date").slice(1).join(" ");
  const options = { date };
  const commands = {
    today: () => answerWorkoutQuestion("hoje", options),
    tomorrow: () => answerWorkoutQuestion("amanhã", options),
    day: () => answerWorkoutQuestion(args[1] || "", options),
    workout: () => formatWorkout(workoutByCode(loadPlan(), args[1] || ""), args.includes("--detailed")),
    list: () => formatList(loadPlan()),
    ask: () => answerWorkoutQuestion(question, options),
    start: () => startWorkout({ ...options, workoutCode: args[1] }),
    next: () => nextExercise(options),
    "rest-start": () => startRest(options),
    "rest-skip": () => skipRest(options),
    "rest-status": () => restStatus(options),
    end: () => endWorkout(options),
    history: () => historyAnswer(options),
    missing: () => missingDetails(loadPlan()),
  };
  if (!commands[command]) {
    console.log("Usage: workout_manager.js today|tomorrow|day|workout|list|ask|start|next|rest-start|rest-skip|rest-status|end|history|missing");
    return;
  }
  console.log(commands[command]());
}

if (require.main === module) runCli(process.argv);

module.exports = {
  answerWorkoutQuestion,
  isWorkoutQuery,
  defaultSession,
  endWorkout,
  formatList,
  formatToday,
  formatWorkout,
  historyAnswer,
  loadPlan,
  loadSession,
  missingDetails,
  nextExercise,
  restStatus,
  scheduledWorkout,
  nextInRotation,
  lastCompletedWorkoutId,
  availablePrescription,
  skipRest,
  startRest,
  startWorkout,
  weekdayKey,
  workoutByCode,
  workoutById,
};

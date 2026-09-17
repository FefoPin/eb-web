// Workout v2 — service layer: the API the provider (and any future standalone
// app) talks to. Every function takes a profile and returns plain JSON.
// No AI, no calendar, no Todoist — the workout flow works with everything
// else offline.

const domain = require("./domain");
const store = require("./store");

const PROGRAM_VERSION = 1;
const ALLOWED_EQUIPMENT = new Set(["machine", "cable", "free_weight", "bodyweight", "smith", "bike", "other", "maquina", "cabo", "livre", "corpo"]);

function programTemplate(profile = "primary") {
  const p = store.normalizeProfile(profile);
  return {
    format: "even-brain-workout-program",
    version: PROGRAM_VERSION,
    profile: p,
    profileName: p === "secondary" ? "Secondary" : "Primary",
    program: {
      title: "Meu programa de treino",
      description: "Explique objetivo, frequência e como seguir a sequência.",
      sequenceType: "continuous_rotation",
      sequence: ["A", "B"],
      source: "Preenchido pelo usuário ou por IA",
      routines: [{
        code: "A",
        title: "Treino A",
        goal: "Objetivo principal",
        durationMinutes: 60,
        notes: "Orientações gerais da sessão.",
        exercises: [{
          name: "Nome do exercício",
          nameEn: "Exercise name",
          equipment: "machine",
          targetSets: 3,
          targetReps: "8-12",
          targetRir: 2,
          restSeconds: 90,
          notes: "Execução essencial, limitações e substituições.",
          videoUrl: ""
        }]
      }]
    }
  };
}

function validateProgram(payload, expectedProfile) {
  const errors = [];
  if (!payload || payload.format !== "even-brain-workout-program") errors.push("format must be even-brain-workout-program");
  if (Number(payload?.version) !== PROGRAM_VERSION) errors.push(`version must be ${PROGRAM_VERSION}`);
  const profile = store.normalizeProfile(expectedProfile || payload?.profile);
  const routines = payload?.program?.routines;
  if (!Array.isArray(routines) || routines.length < 1 || routines.length > 30) errors.push("program.routines must contain 1-30 routines");
  const codes = new Set();
  for (const [ri, routine] of (Array.isArray(routines) ? routines : []).entries()) {
    const at = `program.routines[${ri}]`;
    if (!String(routine?.code || "").trim()) errors.push(`${at}.code is required`);
    if (codes.has(String(routine?.code || "").trim().toLowerCase())) errors.push(`${at}.code must be unique`);
    codes.add(String(routine?.code || "").trim().toLowerCase());
    if (!String(routine?.title || "").trim()) errors.push(`${at}.title is required`);
    if (!Array.isArray(routine?.exercises) || !routine.exercises.length || routine.exercises.length > 20) errors.push(`${at}.exercises must contain 1-20 exercises`);
    for (const [ei, exercise] of (Array.isArray(routine?.exercises) ? routine.exercises : []).entries()) {
      const ep = `${at}.exercises[${ei}]`;
      if (!String(exercise?.name || "").trim()) errors.push(`${ep}.name is required`);
      const sets = Number(exercise?.targetSets);
      if (!Number.isInteger(sets) || sets < 1 || sets > 20) errors.push(`${ep}.targetSets must be 1-20`);
      if (!String(exercise?.targetReps || "").trim()) errors.push(`${ep}.targetReps is required`);
      const rir = Number(exercise?.targetRir);
      if (exercise?.targetRir !== null && exercise?.targetRir !== "" && (!Number.isFinite(rir) || rir < 0 || rir > 10)) errors.push(`${ep}.targetRir must be 0-10 or null`);
      const rest = Number(exercise?.restSeconds);
      if (!Number.isFinite(rest) || rest < 0 || rest > 1800) errors.push(`${ep}.restSeconds must be 0-1800`);
      if (exercise?.equipment && !ALLOWED_EQUIPMENT.has(String(exercise.equipment))) errors.push(`${ep}.equipment is not recognized`);
      if (exercise?.videoUrl && !/^https:\/\//i.test(String(exercise.videoUrl))) errors.push(`${ep}.videoUrl must use https`);
    }
  }
  return { ok: errors.length === 0, profile, errors };
}

function normalizeImportedProgram(payload, profile) {
  const p = store.normalizeProfile(profile || payload.profile);
  const daysByIndex = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  return payload.program.routines.map((routine, ri) => ({
    id: `${p}-${domain.slugify(routine.code || routine.title)}`,
    profile: p,
    code: String(routine.code).trim(),
    title: String(routine.title).trim(),
    goal: String(routine.goal || "").trim(),
    theme: routine.theme || null,
    character: routine.character || null,
    days: Array.isArray(routine.days) ? routine.days : [daysByIndex[ri % daysByIndex.length]],
    progression: routine.progression || "double-progression",
    durationMinutes: Number(routine.durationMinutes) || null,
    notes: String(routine.notes || "").trim(),
    seededFrom: String(payload.program.source || "workout-template-import"),
    sequenceType: payload.program.sequenceType || "continuous_rotation",
    exercises: routine.exercises.map((exercise, ei) => ({
      exerciseId: domain.slugify(exercise.name),
      name: String(exercise.name).trim(),
      nameEn: String(exercise.nameEn || "").trim(),
      order: ei + 1,
      equipment: exercise.equipment || null,
      targetSets: Number(exercise.targetSets),
      targetReps: String(exercise.targetReps).trim(),
      targetRir: exercise.targetRir === null || exercise.targetRir === "" ? null : Number(exercise.targetRir),
      restSeconds: Number(exercise.restSeconds),
      notes: String(exercise.notes || "").trim(),
      videoUrl: String(exercise.videoUrl || "").trim(),
      targetSource: "imported_program",
      substitutions: Array.isArray(exercise.substitutions) ? exercise.substitutions : [],
    })),
  }));
}

function exportProgram(profile) {
  const p = store.normalizeProfile(profile);
  const profiles = store.loadProfiles();
  const routines = store.loadRoutines(p);
  return {
    format: "even-brain-workout-program", version: PROGRAM_VERSION, profile: p,
    profileName: profiles[p]?.name || p,
    exportedAt: new Date().toISOString(),
    program: {
      title: profiles[p]?.programTitle || `${profiles[p]?.name || p} workout program`,
      description: profiles[p]?.notes || "",
      sequenceType: routines[0]?.sequenceType || "continuous_rotation",
      sequence: routines.map((routine) => routine.code),
      source: "Even Brain export",
      routines: routines.map((routine) => ({
        code: routine.code, title: routine.title, goal: routine.goal || "", durationMinutes: routine.durationMinutes || null,
        days: routine.days || [], progression: routine.progression || "double-progression", notes: routine.notes || "",
        exercises: (routine.exercises || []).map((exercise) => ({
          name: exercise.name, nameEn: exercise.nameEn || "", equipment: exercise.equipment || "other",
          targetSets: exercise.targetSets, targetReps: exercise.targetReps, targetRir: exercise.targetRir,
          restSeconds: exercise.restSeconds, notes: exercise.notes || "", videoUrl: exercise.videoUrl || "",
          substitutions: exercise.substitutions || [],
        })),
      })),
    },
  };
}

function previewProgramImport(profile, payload) {
  const validation = validateProgram(payload, profile);
  return { ...validation, routineCount: payload?.program?.routines?.length || 0, exerciseCount: (payload?.program?.routines || []).reduce((n, r) => n + (r.exercises?.length || 0), 0), currentRoutineCount: store.loadRoutines(validation.profile).length };
}

function importProgram(profile, payload) {
  const preview = previewProgramImport(profile, payload);
  if (!preview.ok) { const error = new Error(`invalid_workout_program: ${preview.errors.join("; ")}`); error.statusCode = 400; throw error; }
  const routines = normalizeImportedProgram(payload, preview.profile);
  store.saveRoutines(preview.profile, routines);
  const profiles = store.loadProfiles();
  profiles[preview.profile] = { ...profiles[preview.profile], name: payload.profileName || profiles[preview.profile]?.name, programTitle: payload.program.title || "", notes: payload.program.description || profiles[preview.profile]?.notes || "" };
  store.saveProfiles(profiles);
  return { ok: true, profile: preview.profile, routineCount: routines.length, exerciseCount: preview.exerciseCount, historyPreserved: true };
}

function getState(profile) {
  const p = store.normalizeProfile(profile);
  const routines = store.loadRoutines(p);
  const active = store.loadActive(p);
  const history = store.loadHistory(p);
  const last = history.length ? history[history.length - 1] : null;
  let activeView = null;
  if (active) {
    const currentExercise = active.exercises[active.currentExerciseIndex] || null;
    activeView = {
      ...active,
      restRemaining: domain.restRemaining(active),
      currentExercise: currentExercise ? {
        ...currentExercise,
        last: domain.lastPerformance(currentExercise.name, history),
        suggestion: domain.suggestNext(currentExercise, domain.lastPerformance(currentExercise.name, history)),
      } : null,
      volume: Math.round(domain.sessionVolume(active)),
    };
  }
  return {
    ok: true,
    profile: p,
    profiles: store.loadProfiles(),
    routines: routines.map((r) => ({ id: r.id, code: r.code, title: r.title, goal: r.goal, days: r.days, exerciseCount: (r.exercises || []).length })),
    active: activeView,
    lastSession: last ? { endedAt: last.endedAt, routineTitle: last.routineTitle, summary: last.summary } : null,
    historyCount: history.length,
  };
}

function getRoutine(profile, routineId) {
  const routines = store.loadRoutines(store.normalizeProfile(profile));
  return routines.find((r) => r.id === routineId) || null;
}

function saveRoutine(profile, routine) {
  const p = store.normalizeProfile(profile);
  if (!routine || !routine.title) throw new Error("routine.title is required");
  const routines = store.loadRoutines(p);
  routine.profile = p;
  routine.id = routine.id || `${p}-${domain.slugify(routine.title)}-${Date.now().toString(36)}`;
  (routine.exercises || []).forEach((ex, i) => {
    ex.exerciseId = ex.exerciseId || domain.slugify(ex.name);
    ex.order = i + 1;
    if (ex.targetSets == null) { ex.targetSets = 3; ex.targetSource = ex.targetSource || "default"; }
    if (ex.targetReps == null) ex.targetReps = "8-12";
    if (ex.restSeconds == null) ex.restSeconds = 90;
  });
  const index = routines.findIndex((r) => r.id === routine.id);
  if (index >= 0) routines[index] = routine; else routines.push(routine);
  store.saveRoutines(p, routines);
  return routine;
}

function deleteRoutine(profile, routineId) {
  const p = store.normalizeProfile(profile);
  const routines = store.loadRoutines(p);
  const next = routines.filter((r) => r.id !== routineId);
  if (next.length === routines.length) return false;
  store.saveRoutines(p, next);
  return true;
}

function startSession(profile, routineId) {
  const p = store.normalizeProfile(profile);
  const existing = store.loadActive(p);
  if (existing) return { ok: false, error: "session_already_active", active: existing };
  const routine = getRoutine(p, routineId);
  if (!routine) return { ok: false, error: "routine_not_found" };
  const session = domain.newSession(p, routine);
  store.saveActive(p, session);
  return { ok: true, session };
}

function requireActive(profile) {
  const session = store.loadActive(store.normalizeProfile(profile));
  if (!session) throw new Error("no_active_session");
  return session;
}

function logSet(profile, payload) {
  const p = store.normalizeProfile(profile);
  const session = requireActive(p);
  const set = domain.logSet(session, payload || {});
  store.saveActive(p, session);
  return { ok: true, set, restRemaining: domain.restRemaining(session) };
}

function editSet(profile, exerciseIndex, setNumber, patch) {
  const p = store.normalizeProfile(profile);
  const session = requireActive(p);
  const set = domain.editSet(session, exerciseIndex, setNumber, patch || {});
  store.saveActive(p, session);
  return { ok: true, set };
}

function restControl(profile, action, seconds) {
  const p = store.normalizeProfile(profile);
  const session = requireActive(p);
  if (action === "start") {
    const ex = session.exercises[session.currentExerciseIndex];
    session.rest = { startedAt: new Date().toISOString(), seconds: seconds ?? ex?.restSeconds ?? 90 };
  } else if (action === "skip") {
    session.rest = { startedAt: null, seconds: null };
  } else if (action === "adjust") {
    if (session.rest?.startedAt) session.rest.seconds = Math.max(0, Number(session.rest.seconds || 0) + Number(seconds || 0));
  }
  store.saveActive(p, session);
  return { ok: true, restRemaining: domain.restRemaining(session) };
}

function navigate(profile, action, payload = {}) {
  const p = store.normalizeProfile(profile);
  const session = requireActive(p);
  const count = session.exercises.length;
  if (action === "next") {
    session.currentExerciseIndex = Math.min(count - 1, session.currentExerciseIndex + 1);
  } else if (action === "prev") {
    session.currentExerciseIndex = Math.max(0, session.currentExerciseIndex - 1);
  } else if (action === "goto") {
    session.currentExerciseIndex = Math.min(count - 1, Math.max(0, Number(payload.index || 0)));
  } else if (action === "skip") {
    session.exercises[session.currentExerciseIndex].skipped = true;
    session.currentExerciseIndex = Math.min(count - 1, session.currentExerciseIndex + 1);
  } else if (action === "replace") {
    const ex = session.exercises[session.currentExerciseIndex];
    if (payload.name) {
      ex.name = payload.name;
      ex.exerciseId = domain.slugify(payload.name);
      ex.notes = payload.notes || ex.notes;
    }
  } else if (action === "note") {
    session.notes = String(payload.note || "");
  }
  session.rest = session.rest || { startedAt: null, seconds: null };
  store.saveActive(p, session);
  return { ok: true, currentExerciseIndex: session.currentExerciseIndex };
}

function finishSession(profile) {
  const p = store.normalizeProfile(profile);
  const session = requireActive(p);
  const history = store.loadHistory(p);
  const { summary } = domain.finishSession(session, history);
  const record = { ...session, summary };
  store.appendHistory(p, record);
  store.clearActive(p);
  return { ok: true, summary, routineTitle: session.routineTitle };
}

function cancelSession(profile) {
  const p = store.normalizeProfile(profile);
  const session = store.loadActive(p);
  if (!session) return { ok: false, error: "no_active_session" };
  store.clearActive(p);
  return { ok: true, cancelled: session.id };
}

function history(profile, limit = 20) {
  const p = store.normalizeProfile(profile);
  const records = store.loadHistory(p);
  return {
    ok: true,
    profile: p,
    total: records.length,
    sessions: records.slice(-limit).reverse().map((r) => ({
      id: r.id,
      routineTitle: r.routineTitle,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      summary: r.summary || null,
    })),
  };
}

function exerciseHistory(profile, exerciseName, limit = 10) {
  const p = store.normalizeProfile(profile);
  const key = domain.slugify(exerciseName);
  const records = store.loadHistory(p);
  const entries = [];
  for (const record of [...records].reverse()) {
    for (const ex of record.exercises || []) {
      if (domain.slugify(ex.name) !== key) continue;
      entries.push({
        date: (record.endedAt || "").slice(0, 10),
        sets: (ex.sets || []).filter((s) => s.type !== "warmup").map((s) => ({ weight: s.weight, reps: s.reps, rir: s.rir })),
      });
    }
    if (entries.length >= limit) break;
  }
  const best = domain.bestPerformances(records).get(key) || null;
  return { ok: true, exercise: exerciseName, entries, best };
}

function fullSession(profile) {
  return store.loadActive(store.normalizeProfile(profile));
}

module.exports = {
  getState,
  getRoutine,
  saveRoutine,
  deleteRoutine,
  startSession,
  logSet,
  editSet,
  restControl,
  navigate,
  finishSession,
  cancelSession,
  history,
  exerciseHistory,
  fullSession,
  programTemplate,
  validateProgram,
  exportProgram,
  previewProgramImport,
  importProgram,
};

// Workout v2 — pure domain logic (no I/O). Designed so the whole workout/
// module can later be extracted into a standalone app: nothing in this file
// knows about Even Brain, the provider, or file paths.

function nowIso(now) {
  return (now ? new Date(now) : new Date()).toISOString();
}

function slugify(value) {
  return String(value || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Epley estimated 1RM. Only meaningful for reps 1..12.
function estimate1RM(weight, reps) {
  const w = Number(weight) || 0;
  const r = Number(reps) || 0;
  if (w <= 0 || r <= 0) return 0;
  if (r === 1) return w;
  if (r > 12) return 0;
  return Math.round(w * (1 + r / 30) * 10) / 10;
}

function setVolume(set) {
  if (!set || set.completed === false) return 0;
  if (set.type === "warmup") return 0;
  return (Number(set.weight) || 0) * (Number(set.reps) || 0);
}

function sessionVolume(session) {
  return (session.exercises || []).reduce((total, ex) =>
    total + (ex.sets || []).reduce((t, s) => t + setVolume(s), 0), 0);
}

function completedSetCount(session) {
  return (session.exercises || []).reduce((total, ex) =>
    total + (ex.sets || []).filter((s) => s.completed !== false && s.type !== "warmup").length, 0);
}

// Best (weight, reps at that weight, e1RM) per exercise from history records.
function bestPerformances(historyRecords) {
  const best = new Map();
  for (const record of historyRecords || []) {
    for (const ex of record.exercises || []) {
      const key = slugify(ex.name || ex.exerciseId);
      for (const set of ex.sets || []) {
        if (set.completed === false || set.type === "warmup") continue;
        const weight = Number(set.weight) || 0;
        const reps = Number(set.reps) || 0;
        if (weight <= 0 || reps <= 0) continue;
        const current = best.get(key) || { weight: 0, reps: 0, e1rm: 0, volumeSet: 0 };
        const e1rm = estimate1RM(weight, reps);
        best.set(key, {
          weight: Math.max(current.weight, weight),
          reps: weight >= current.weight ? Math.max(current.reps, reps) : current.reps,
          e1rm: Math.max(current.e1rm, e1rm),
          volumeSet: Math.max(current.volumeSet, weight * reps),
        });
      }
    }
  }
  return best;
}

// PRs achieved in `session` compared against prior history.
function detectPRs(session, historyRecords) {
  const prior = bestPerformances(historyRecords);
  const prs = [];
  for (const ex of session.exercises || []) {
    const key = slugify(ex.name || ex.exerciseId);
    const before = prior.get(key) || { weight: 0, e1rm: 0, volumeSet: 0 };
    for (const set of ex.sets || []) {
      if (set.completed === false || set.type === "warmup") continue;
      const weight = Number(set.weight) || 0;
      const reps = Number(set.reps) || 0;
      if (weight <= 0 || reps <= 0) continue;
      if (weight > before.weight) {
        prs.push({ exercise: ex.name, kind: "weight", value: weight, previous: before.weight || null });
        before.weight = weight;
      }
      const e1rm = estimate1RM(weight, reps);
      if (e1rm > before.e1rm && e1rm > 0) {
        prs.push({ exercise: ex.name, kind: "e1rm", value: e1rm, previous: before.e1rm || null });
        before.e1rm = e1rm;
      }
    }
  }
  return prs;
}

// Last completed performance of an exercise across history (most recent first).
function lastPerformance(exerciseName, historyRecords) {
  const key = slugify(exerciseName);
  const records = [...(historyRecords || [])].reverse();
  for (const record of records) {
    for (const ex of record.exercises || []) {
      if (slugify(ex.name || ex.exerciseId) !== key) continue;
      const working = (ex.sets || []).filter((s) => s.completed !== false && s.type !== "warmup" && Number(s.weight) > 0);
      if (working.length) {
        const top = working.reduce((a, b) => (setVolume(b) > setVolume(a) ? b : a));
        return {
          date: (record.endedAt || record.startedAt || "").slice(0, 10),
          weight: Number(top.weight) || 0,
          reps: Number(top.reps) || 0,
          rir: top.rir ?? null,
          sets: working.length,
        };
      }
    }
  }
  return null;
}

// Simple progressive overload suggestion: same weight until top of rep range
// hit with RIR >= target, then +2.5% (upper body) / +5% (lower body machine)
// rounded to 2.5kg / 1kg steps. Conservative on purpose — never invents jumps.
function suggestNext(exercise, last) {
  if (!last || !last.weight) {
    return { weight: null, reps: exercise?.targetReps || "8-12", note: "Primeira vez: escolha uma carga confortável (RIR 3)." };
  }
  const range = String(exercise?.targetReps || "8-12").match(/(\d+)\s*[-a]\s*(\d+)/);
  const topReps = range ? Number(range[2]) : 12;
  const hitTop = last.reps >= topReps && (last.rir == null || Number(last.rir) >= 1);
  if (!hitTop) {
    return { weight: last.weight, reps: exercise?.targetReps || "8-12", note: `Repita ${last.weight}kg e tente superar ${last.reps} reps.` };
  }
  const lower = /agach|leg|terra|pelvica|flexora|extensora|adutora|panturrilha|bulgaro/i.test(String(exercise?.name || ""));
  const increment = lower ? Math.max(2.5, Math.round(last.weight * 0.05 / 2.5) * 2.5) : 2.5;
  const next = Math.round((last.weight + increment) * 2) / 2;
  return { weight: next, reps: exercise?.targetReps || "8-12", note: `Progrida para ${next}kg (topo da faixa atingido).` };
}

function newSession(profile, routine, now) {
  return {
    id: `sess_${Date.now().toString(36)}`,
    version: 1,
    profile,
    routineId: routine.id,
    routineTitle: routine.title,
    startedAt: nowIso(now),
    endedAt: null,
    status: "active",
    currentExerciseIndex: 0,
    rest: { startedAt: null, seconds: null },
    notes: "",
    exercises: (routine.exercises || []).map((ex, i) => ({
      exerciseId: ex.exerciseId || slugify(ex.name),
      name: ex.name,
      order: i + 1,
      targetSets: ex.targetSets ?? 3,
      targetReps: ex.targetReps ?? "8-12",
      targetRir: ex.targetRir ?? 2,
      restSeconds: ex.restSeconds ?? 90,
      equipment: ex.equipment || null,
      notes: ex.notes || "",
      targetSource: ex.targetSource || "default",
      skipped: false,
      sets: [],
    })),
  };
}

function logSet(session, payload, now) {
  const index = payload.exerciseIndex ?? session.currentExerciseIndex;
  const exercise = (session.exercises || [])[index];
  if (!exercise) throw new Error(`exercise index ${index} not found`);
  const set = {
    number: exercise.sets.length + 1,
    type: payload.type || "working",
    weight: payload.weight != null ? Number(payload.weight) : null,
    reps: payload.reps != null ? Number(payload.reps) : null,
    rir: payload.rir != null ? Number(payload.rir) : null,
    rpe: payload.rpe != null ? Number(payload.rpe) : null,
    completed: payload.completed !== false,
    timestamp: nowIso(now),
    notes: payload.notes || "",
  };
  exercise.sets.push(set);
  // Auto rest timer after a completed working set.
  if (set.completed && set.type !== "warmup") {
    session.rest = { startedAt: nowIso(now), seconds: payload.restSeconds ?? exercise.restSeconds ?? 90 };
  }
  return set;
}

function editSet(session, exerciseIndex, setNumber, patch) {
  const exercise = (session.exercises || [])[exerciseIndex];
  if (!exercise) throw new Error(`exercise index ${exerciseIndex} not found`);
  const set = exercise.sets.find((s) => s.number === setNumber);
  if (!set) throw new Error(`set ${setNumber} not found`);
  for (const field of ["weight", "reps", "rir", "rpe", "type", "notes", "completed"]) {
    if (patch[field] !== undefined) set[field] = patch[field];
  }
  return set;
}

function restRemaining(session, now) {
  const rest = session.rest || {};
  if (!rest.startedAt || rest.seconds == null) return 0;
  const elapsed = Math.floor(((now ? new Date(now) : new Date()).getTime() - new Date(rest.startedAt).getTime()) / 1000);
  return Math.max(0, Number(rest.seconds) - elapsed);
}

function finishSession(session, historyRecords, now) {
  session.endedAt = nowIso(now);
  session.status = "finished";
  const durationMinutes = Math.max(0, Math.round((new Date(session.endedAt) - new Date(session.startedAt)) / 60000));
  const prs = detectPRs(session, historyRecords);
  const missedSets = (session.exercises || []).reduce((t, ex) =>
    t + (ex.skipped ? 0 : Math.max(0, (ex.targetSets || 0) - (ex.sets || []).filter((s) => s.type !== "warmup").length)), 0);
  return {
    session,
    summary: {
      durationMinutes,
      volume: Math.round(sessionVolume(session)),
      sets: completedSetCount(session),
      exercises: (session.exercises || []).filter((ex) => (ex.sets || []).length > 0).length,
      prs,
      missedSets,
    },
  };
}

module.exports = {
  slugify,
  estimate1RM,
  setVolume,
  sessionVolume,
  completedSetCount,
  bestPerformances,
  detectPRs,
  lastPerformance,
  suggestNext,
  newSession,
  logSet,
  editSet,
  restRemaining,
  finishSession,
};

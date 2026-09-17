// Workout v2 — storage layer. JSON files under PersonalCommandCenter/02_Workouts/v2/.
// Profile-scoped: nothing from Primary ever mixes with Secondary. The v1 files
// (workouts.json, current-session.json, ...) are untouched — v2 seeds its
// routines FROM them on first run and then owns its own state.

const fs = require("fs");
const path = require("path");
const { slugify } = require("./domain");

const BASE_DIR = process.env.G2_WORKOUT_V2_DIR
  || require("../runtime_paths").vaultPath("PersonalCommandCenter", "02_Workouts", "v2");

const PROFILES = Object.freeze(["primary", "secondary"]);

function ensureDir() {
  fs.mkdirSync(BASE_DIR, { recursive: true });
}

function fileFor(name) {
  return path.join(BASE_DIR, name);
}

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    return fallback;
  }
}

function atomicWriteJson(file, value) {
  ensureDir();
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temp, file);
}

function normalizeProfile(profile) {
  const p = String(profile || "primary").toLowerCase();
  return PROFILES.includes(p) ? p : "primary";
}

// --- Profiles -----------------------------------------------------------------
function loadProfiles() {
  return loadJson(fileFor("profiles.json"), {
    primary: { id: "primary", name: "Primary", level: "", notes: "" },
    secondary: { id: "secondary", name: "Secondary", level: "", notes: "" },
  });
}

function saveProfiles(profiles) {
  atomicWriteJson(fileFor("profiles.json"), profiles);
}

// --- Routines -------------------------------------------------------------------
function routinesFile(profile) {
  return fileFor(`routines-${normalizeProfile(profile)}.json`);
}

function loadRoutines(profile) {
  const existing = loadJson(routinesFile(profile), null);
  if (existing) return existing;
  const seeded = seedRoutinesFromV1(normalizeProfile(profile));
  if (seeded.length) atomicWriteJson(routinesFile(profile), seeded);
  return seeded;
}

function saveRoutines(profile, routines) {
  atomicWriteJson(routinesFile(profile), routines);
}

// Seed v2 routines from the existing v1 plan files. Targets that are null in
// v1 get SAFE DEFAULTS marked targetSource:"default" — they are placeholders
// to confirm with the personal trainer, not invented prescriptions.
function seedRoutinesFromV1(profile) {
  const v1File = profile === "secondary"
    ? require("../runtime_paths").vaultPath("PersonalCommandCenter", "02_Workouts", "workouts_secondary.json")
    : require("../runtime_paths").vaultPath("PersonalCommandCenter", "02_Workouts", "workouts.json");
  const plan = loadJson(v1File, null);
  if (!plan || !Array.isArray(plan.workouts)) return [];
  return plan.workouts
    .filter((w) => Array.isArray(w.exercises) && w.exercises.length)
    .map((w) => ({
      id: `${profile}-${slugify(w.code || w.id || w.name)}`,
      profile,
      code: w.code || null,
      title: w.name,
      goal: w.focus || "",
      theme: w.theme || null,
      character: w.character || null,
      days: w.days || [],
      progression: "double-progression",
      notes: w.summary || "",
      seededFrom: path.basename(v1File),
      exercises: w.exercises.map((ex, i) => ({
        exerciseId: slugify(ex.name),
        name: ex.name,
        order: ex.order || i + 1,
        equipment: ex.equipment || null,
        targetSets: ex.sets ?? 3,
        targetReps: ex.reps ?? "8-12",
        targetRir: ex.rir ?? 2,
        restSeconds: ex.rest_seconds ?? 90,
        notes: ex.notes || "",
        targetSource: (ex.sets != null && ex.reps != null) ? "plan" : "default",
        substitutions: [],
      })),
    }));
}

// --- Active session --------------------------------------------------------------
function activeFile(profile) {
  return fileFor(`active-session-${normalizeProfile(profile)}.json`);
}

function loadActive(profile) {
  return loadJson(activeFile(profile), null);
}

function saveActive(profile, session) {
  atomicWriteJson(activeFile(profile), session);
}

function clearActive(profile) {
  try { fs.rmSync(activeFile(profile), { force: true }); } catch (e) { /* noop */ }
}

// --- History -----------------------------------------------------------------------
function historyFile(profile) {
  return fileFor(`sessions-${normalizeProfile(profile)}.json`);
}

function loadHistory(profile) {
  return loadJson(historyFile(profile), []);
}

function appendHistory(profile, record) {
  const history = loadHistory(profile);
  history.push(record);
  atomicWriteJson(historyFile(profile), history);
  // Human-readable markdown log alongside.
  const md = fileFor(`sessions-${normalizeProfile(profile)}.md`);
  ensureDir();
  if (!fs.existsSync(md)) fs.writeFileSync(md, `# Workout Sessions (${profile})\n`, "utf8");
  const s = record.summary || {};
  fs.appendFileSync(md, [
    `\n## ${String(record.endedAt || "").slice(0, 10)} — ${record.routineTitle}`,
    `- Duração: ${s.durationMinutes ?? "?"} min · Volume: ${s.volume ?? "?"} kg · Séries: ${s.sets ?? "?"}`,
    s.prs && s.prs.length ? `- PRs: ${s.prs.map((p) => `${p.exercise} ${p.kind} ${p.value}`).join("; ")}` : null,
    "",
  ].filter((l) => l != null).join("\n"), "utf8");
  return history.length;
}

module.exports = {
  BASE_DIR,
  PROFILES,
  normalizeProfile,
  loadProfiles,
  saveProfiles,
  loadRoutines,
  saveRoutines,
  seedRoutinesFromV1,
  loadActive,
  saveActive,
  clearActive,
  loadHistory,
  appendHistory,
};

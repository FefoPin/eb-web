"use strict";

// Sets done during a workout, marked one Press at a time on the G2 (or one tap
// on the phone), optionally with the weight used.
//
// Deliberately separate from the v2 session engine (workout/service.js): the
// G2 plan comes from the legacy workouts.json, and a set mark must work without
// first "starting a session" on the phone. Every entry carries a client id so a
// retried upload from a phone that lost its connection is recorded once.

const fs = require("node:fs");
const path = require("node:path");

const MAX_ENTRIES = 5000;
const PROFILE_RE = /^[a-z0-9_-]{1,32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function nameKey(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function text(value, max = 120) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function positiveNumber(value, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= max ? Math.round(n * 10) / 10 : null;
}

function weightLabel(set) {
  if (!set) return "";
  const kg = set.weightKg != null ? `${String(set.weightKg).replace(".", ",")} kg` : "";
  const reps = set.reps != null ? `${set.reps}` : "";
  return kg && reps ? `${kg} × ${reps}` : (kg || (reps ? `${reps} reps` : ""));
}

function createSetLog({ dir, now = () => new Date() } = {}) {
  if (!dir) throw new Error("set log needs a directory");

  function fileFor(profile) {
    const p = String(profile || "primary").toLowerCase();
    if (!PROFILE_RE.test(p)) throw new Error("invalid_profile");
    return path.join(dir, `set-log-${p}.json`);
  }

  function load(profile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fileFor(profile), "utf8"));
      return Array.isArray(parsed.entries) ? parsed : { version: 1, entries: [] };
    } catch (error) {
      if (error && error.message === "invalid_profile") throw error;
      return { version: 1, entries: [] };
    }
  }

  function save(profile, data) {
    fs.mkdirSync(dir, { recursive: true });
    const file = fileFor(profile);
    const tmp = `${file}.${process.pid}.tmp`;
    const entries = data.entries.slice(-MAX_ENTRIES);
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 1), "utf8");
    fs.renameSync(tmp, file);
  }

  function requireDate(date) {
    const d = String(date || "");
    if (!DATE_RE.test(d)) throw new Error("invalid_date");
    return d;
  }

  /** Record one set. Returns the day after the change. */
  function add(input = {}) {
    const profile = input.profile || "primary";
    const date = requireDate(input.date);
    const exerciseId = text(input.exerciseId, 80);
    const exerciseName = text(input.exerciseName, 120);
    if (!exerciseId && !exerciseName) throw new Error("missing_exercise");
    const id = text(input.id, 64) || `${date}:${exerciseId}:${Date.now()}`;
    const data = load(profile);
    if (!data.entries.some((entry) => entry.id === id)) {
      data.entries.push({
        id,
        at: text(input.at, 40) || now().toISOString(),
        date,
        workoutCode: text(input.workoutCode, 40),
        exerciseId: exerciseId || nameKey(exerciseName),
        exerciseName,
        weightKg: positiveNumber(input.weightKg, 1000),
        reps: positiveNumber(input.reps, 500),
        source: text(input.source, 16) || "g2",
      });
      save(profile, data);
    }
    return day({ profile, date });
  }

  /** Remove the most recent set of an exercise on that day. */
  function undo(input = {}) {
    const profile = input.profile || "primary";
    const date = requireDate(input.date);
    const exerciseId = text(input.exerciseId, 80);
    const data = load(profile);
    for (let i = data.entries.length - 1; i >= 0; i -= 1) {
      const entry = data.entries[i];
      if (entry.date === date && entry.exerciseId === exerciseId) {
        data.entries.splice(i, 1);
        save(profile, data);
        break;
      }
    }
    return day({ profile, date });
  }

  /** Set the weight/reps of the latest set of an exercise on that day. */
  function setWeight(input = {}) {
    const profile = input.profile || "primary";
    const date = requireDate(input.date);
    const exerciseId = text(input.exerciseId, 80);
    const data = load(profile);
    for (let i = data.entries.length - 1; i >= 0; i -= 1) {
      const entry = data.entries[i];
      if (entry.date === date && entry.exerciseId === exerciseId) {
        if (input.weightKg !== undefined) entry.weightKg = positiveNumber(input.weightKg, 1000);
        if (input.reps !== undefined) entry.reps = positiveNumber(input.reps, 500);
        save(profile, data);
        break;
      }
    }
    return day({ profile, date });
  }

  /** { date, exercises: { [exerciseId]: { name, sets: [{ n, weightKg, reps, at }] } } } */
  function day({ profile = "primary", date } = {}) {
    const d = requireDate(date);
    const exercises = {};
    for (const entry of load(profile).entries) {
      if (entry.date !== d) continue;
      const bucket = exercises[entry.exerciseId] || (exercises[entry.exerciseId] = { name: entry.exerciseName, sets: [] });
      bucket.sets.push({ n: bucket.sets.length + 1, weightKg: entry.weightKg, reps: entry.reps, at: entry.at });
    }
    return { date: d, exercises };
  }

  /**
   * The last weight used per exercise BEFORE the given day, keyed by the
   * normalised exercise name so it survives a plan being re-imported with new
   * ids: { [nameKey]: { label: "20 kg × 12", date } }.
   */
  function last({ profile = "primary", before } = {}) {
    const limit = before ? requireDate(before) : "9999-12-31";
    const out = {};
    for (const entry of load(profile).entries) {
      if (entry.date >= limit) continue;
      const label = weightLabel(entry);
      if (!label) continue;
      const key = nameKey(entry.exerciseName || entry.exerciseId);
      const known = out[key];
      if (!known || entry.date > known.date || (entry.date === known.date && entry.at >= known.at)) out[key] = { label, date: entry.date, at: entry.at };
    }
    for (const value of Object.values(out)) delete value.at;
    return out;
  }

  return { add, undo, setWeight, day, last };
}

module.exports = { createSetLog, nameKey, weightLabel };

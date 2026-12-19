"use strict";
// Health data: parse what the iPhone can export, keep one compact daily record
// per day, and summarise it for the glasses, the phone and the web cockpit.
//
// Sources, in the order a person actually gets them:
//   1. Apple Health "Export All Health Data" (export.zip / export.xml): the full
//      history, years of it, in one file. The backfill.
//   2. Health Auto Export (iOS app) JSON, by file or by its REST automation:
//      daily aggregates computed by HealthKit itself. The ongoing sync.
//
// Why aggregation is done here and not naively:
//   * The iPhone and the Watch both record steps, energy and distance for the
//     same minutes. Summing every sample double-counts a day that had both.
//     Apple de-duplicates by source priority; the closest deterministic stand-in
//     is "per hour, the source that recorded the most", summed over the day.
//   * Sleep is written by the Watch, the iPhone (bedtime) and third-party apps,
//     often overlapping. A night is taken from ONE source — the one with stage
//     data, then the one with the most sleep — and its intervals are unioned, so
//     overlapping samples of the same source are not counted twice either.
//   * A night belongs to the morning you wake up: anything that starts after
//     noon is counted for the next day. Day keys use the wall-clock date in the
//     sample itself, so travel across time zones does not shift a night.
//
// Nothing in this module talks to the network. Health data stays on the PC.
const fs = require("node:fs");
const path = require("node:path");
const { listZipEntries, openZipEntryStream } = require("./zip_entry_stream");

const STORE_VERSION = 1;

// --- Units -------------------------------------------------------------------
function energyKcal(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const u = String(unit || "kcal").toLowerCase();
  if (u === "kj") return n / 4.184;
  if (u === "cal" && n > 20000) return n / 1000; // small calories, very rare
  return n;
}
function distanceKm(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const u = String(unit || "km").toLowerCase();
  if (u === "mi") return n * 1.609344;
  if (u === "m") return n / 1000;
  if (u === "yd") return n * 0.0009144;
  if (u === "ft") return n * 0.0003048;
  return n;
}
function massKg(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const u = String(unit || "kg").toLowerCase();
  if (u === "lb") return n * 0.45359237;
  if (u === "g") return n / 1000;
  return n;
}
function percent(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  // HealthKit stores percentages as fractions; Health Auto Export as 0-100.
  return n <= 1.5 && String(unit || "%") === "%" ? n * 100 : n;
}
function round(value, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const f = 10 ** digits;
  return Math.round(Number(value) * f) / f;
}

// --- Time --------------------------------------------------------------------
// "2024-03-10 23:41:12 +0100" (Apple, Health Auto Export) or ISO 8601.
const STAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/;
function parseStamp(value) {
  const match = STAMP.exec(String(value || "").trim());
  if (!match) return null;
  const [, date, hh, mm, ss = "00", zone = ""] = match;
  const offset = !zone ? "Z" : (zone === "Z" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(-2)}`);
  const ms = Date.parse(`${date}T${hh}:${mm}:${ss}${offset}`);
  if (!Number.isFinite(ms)) return null;
  return { ms, date, hour: Number(hh), minute: Number(mm), clock: `${hh}:${mm}` };
}
function addDays(dateKey, days) {
  const [y, m, d] = String(dateKey).split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}
// The morning a sleep sample belongs to.
function nightKey(stamp) {
  return stamp.hour >= 12 ? addDays(stamp.date, 1) : stamp.date;
}
// Daytime sleep (10:00–17:59 start) is a nap, kept apart from the night.
function isNap(stamp) { return stamp.hour >= 10 && stamp.hour < 18; }

// --- Metric catalogue --------------------------------------------------------
// kind "sum": additive per day, de-duplicated across sources by hour.
// kind "avg"/"last": point readings.
const APPLE_QUANTITY = {
  HKQuantityTypeIdentifierStepCount: { field: "steps", kind: "sum", convert: Number },
  HKQuantityTypeIdentifierActiveEnergyBurned: { field: "active_kcal", kind: "sum", convert: energyKcal },
  HKQuantityTypeIdentifierBasalEnergyBurned: { field: "basal_kcal", kind: "sum", convert: energyKcal },
  HKQuantityTypeIdentifierDistanceWalkingRunning: { field: "distance_km", kind: "sum", convert: distanceKm },
  HKQuantityTypeIdentifierDistanceCycling: { field: "cycling_km", kind: "sum", convert: distanceKm },
  HKQuantityTypeIdentifierFlightsClimbed: { field: "flights", kind: "sum", convert: Number },
  HKQuantityTypeIdentifierAppleExerciseTime: { field: "exercise_min", kind: "sum", convert: Number },
  HKQuantityTypeIdentifierRestingHeartRate: { field: "resting_hr", kind: "avg", convert: Number },
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: { field: "hrv_ms", kind: "avg", convert: Number },
  HKQuantityTypeIdentifierWalkingHeartRateAverage: { field: "walking_hr", kind: "avg", convert: Number },
  HKQuantityTypeIdentifierHeartRate: { field: "hr", kind: "range", convert: Number },
  HKQuantityTypeIdentifierRespiratoryRate: { field: "resp_rate", kind: "avg", convert: Number },
  HKQuantityTypeIdentifierOxygenSaturation: { field: "spo2", kind: "avg", convert: percent },
  HKQuantityTypeIdentifierVO2Max: { field: "vo2max", kind: "last", convert: Number },
  HKQuantityTypeIdentifierBodyMass: { field: "weight_kg", kind: "last", convert: massKg },
  HKQuantityTypeIdentifierBodyFatPercentage: { field: "body_fat_pct", kind: "last", convert: percent },
};
// Health Auto Export metric names (display names in snake_case).
const HAE_METRICS = {
  step_count: { field: "steps", convert: Number },
  active_energy: { field: "active_kcal", convert: energyKcal },
  basal_energy_burned: { field: "basal_kcal", convert: energyKcal },
  resting_energy: { field: "basal_kcal", convert: energyKcal },
  walking_running_distance: { field: "distance_km", convert: distanceKm },
  cycling_distance: { field: "cycling_km", convert: distanceKm },
  flights_climbed: { field: "flights", convert: Number },
  apple_exercise_time: { field: "exercise_min", convert: Number },
  apple_stand_hour: { field: "stand_h", convert: Number },
  resting_heart_rate: { field: "resting_hr", convert: Number },
  heart_rate_variability: { field: "hrv_ms", convert: Number },
  walking_heart_rate_average: { field: "walking_hr", convert: Number },
  respiratory_rate: { field: "resp_rate", convert: Number },
  blood_oxygen_saturation: { field: "spo2", convert: percent },
  vo2_max: { field: "vo2max", convert: Number },
  weight_body_mass: { field: "weight_kg", convert: massKg },
  body_fat_percentage: { field: "body_fat_pct", convert: percent },
  mindful_minutes: { field: "mindful_min", convert: Number },
};
const DAY_DIGITS = { distance_km: 2, cycling_km: 2, active_kcal: 0, basal_kcal: 0, steps: 0, flights: 0, exercise_min: 0, stand_h: 0, resting_hr: 0, hrv_ms: 0, walking_hr: 0, resp_rate: 1, spo2: 1, vo2max: 1, weight_kg: 1, body_fat_pct: 1, mindful_min: 0 };

const WORKOUT_NAMES = {
  TraditionalStrengthTraining: "Strength", FunctionalStrengthTraining: "Functional strength", HighIntensityIntervalTraining: "HIIT",
  CoreTraining: "Core", Running: "Run", Walking: "Walk", Cycling: "Cycling", Swimming: "Swim", Yoga: "Yoga", Pilates: "Pilates",
  Elliptical: "Elliptical", Rowing: "Rowing", StairClimbing: "Stairs", Hiking: "Hike", Soccer: "Football", Tennis: "Tennis",
  Padel: "Padel", Dance: "Dance", CrossTraining: "Cross training", MixedCardio: "Cardio", Flexibility: "Flexibility",
  Cooldown: "Cooldown", Boxing: "Boxing", MartialArts: "Martial arts", Climbing: "Climbing", Other: "Workout",
};
function workoutLabel(raw) {
  const key = String(raw || "").replace(/^HKWorkoutActivityType/, "");
  if (WORKOUT_NAMES[key]) return WORKOUT_NAMES[key];
  const spaced = key.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase() : "Workout";
}

// --- Accumulator -------------------------------------------------------------
// Collects samples from any source, then `finish()` turns them into day records.
function createAccumulator() {
  const sums = new Map();      // field|day -> Map(hour -> Map(source -> value))
  const points = new Map();    // field|day -> { sum, n, last, lastMs, min, max }
  const sleeps = new Map();    // night -> Map(source -> [{s,e,stage,startClock,endClock}])
  const naps = new Map();      // day -> minutes
  const activity = new Map();  // day -> { active_kcal, exercise_min, stand_h, *_goal }
  const direct = new Map();    // day -> { field: value } (already-aggregated sources)
  const workouts = new Map();  // key -> workout
  const mindfulDays = new Map(); // day -> minutes
  const counters = { records: 0, workouts: 0, sleep_samples: 0, skipped: 0 };

  function addSum(field, day, hour, source, value) {
    const key = `${field}|${day}`;
    let hours = sums.get(key);
    if (!hours) { hours = new Map(); sums.set(key, hours); }
    let bySource = hours.get(hour);
    if (!bySource) { bySource = new Map(); hours.set(hour, bySource); }
    bySource.set(source, (bySource.get(source) || 0) + value);
  }
  function addPoint(field, day, ms, value, kind) {
    const key = `${field}|${day}`;
    let p = points.get(key);
    if (!p) { p = { sum: 0, n: 0, last: null, lastMs: -Infinity, min: Infinity, max: -Infinity, kind }; points.set(key, p); }
    p.sum += value; p.n += 1;
    if (value < p.min) p.min = value;
    if (value > p.max) p.max = value;
    if (ms >= p.lastMs) { p.lastMs = ms; p.last = value; }
  }

  return {
    counters,
    quantity(type, sourceName, unit, startDate, value) {
      const meta = APPLE_QUANTITY[type];
      if (!meta) return;
      const stamp = parseStamp(startDate);
      const converted = meta.convert(value, unit);
      if (!stamp || converted === null || !Number.isFinite(converted)) { counters.skipped += 1; return; }
      counters.records += 1;
      if (meta.kind === "sum") addSum(meta.field, stamp.date, stamp.hour, String(sourceName || "?"), converted);
      else addPoint(meta.field, stamp.date, stamp.ms, converted, meta.kind);
    },
    sleep(sourceName, value, startDate, endDate) {
      const start = parseStamp(startDate);
      const end = parseStamp(endDate);
      if (!start || !end || end.ms <= start.ms) { counters.skipped += 1; return; }
      counters.sleep_samples += 1;
      const stage = sleepStage(value);
      if (!stage) return;
      if (isNap(start) && stage !== "inbed" && stage !== "awake") {
        naps.set(start.date, (naps.get(start.date) || 0) + (end.ms - start.ms) / 60000);
        return;
      }
      if (isNap(start)) return;
      const night = nightKey(start);
      let bySource = sleeps.get(night);
      if (!bySource) { bySource = new Map(); sleeps.set(night, bySource); }
      const source = String(sourceName || "?");
      if (!bySource.has(source)) bySource.set(source, []);
      bySource.get(source).push({ s: start.ms, e: end.ms, stage, startClock: start.clock, endClock: end.clock });
    },
    activitySummary(attrs) {
      const day = String(attrs.dateComponents || "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
      const record = {};
      const kcal = energyKcal(attrs.activeEnergyBurned, attrs.activeEnergyBurnedUnit);
      if (kcal !== null) record.active_kcal = kcal;
      if (attrs.activeEnergyBurnedGoal !== undefined) record.move_goal_kcal = energyKcal(attrs.activeEnergyBurnedGoal, attrs.activeEnergyBurnedUnit);
      if (attrs.appleExerciseTime !== undefined) record.exercise_min = Number(attrs.appleExerciseTime);
      if (attrs.appleExerciseTimeGoal !== undefined) record.exercise_goal_min = Number(attrs.appleExerciseTimeGoal);
      if (attrs.appleStandHours !== undefined) record.stand_h = Number(attrs.appleStandHours);
      if (attrs.appleStandHoursGoal !== undefined) record.stand_goal_h = Number(attrs.appleStandHoursGoal);
      // A day the Watch was not worn has an all-zero summary; it says nothing.
      if (!record.active_kcal && !record.exercise_min && !record.stand_h) return;
      activity.set(day, record);
    },
    mindful(day, minutes) {
      mindfulDays.set(day, (mindfulDays.get(day) || 0) + minutes);
    },
    directDay(day, field, value) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || value === null || !Number.isFinite(Number(value))) return;
      if (!direct.has(day)) direct.set(day, {});
      direct.get(day)[field] = Number(value);
    },
    directSleep(day, record) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
      if (!direct.has(day)) direct.set(day, {});
      direct.get(day).sleep = record;
    },
    workout(w) {
      if (!w || !w.start) return;
      // The same session synced by two apps (Watch + Strava, say) is one session.
      const key = `${w.start.slice(0, 16)}|${w.type}`;
      const prior = workouts.get(key);
      if (prior && (prior.kcal || 0) >= (w.kcal || 0)) return;
      counters.workouts += prior ? 0 : 1;
      workouts.set(key, w);
    },
    finish() {
      const days = {};
      const day = (key) => (days[key] ||= {});
      for (const [key, hours] of sums) {
        const [field, date] = key.split("|");
        let total = 0;
        for (const bySource of hours.values()) total += Math.max(...bySource.values());
        day(date)[field] = total;
      }
      for (const [key, p] of points) {
        const [field, date] = key.split("|");
        if (p.kind === "range") {
          day(date).hr_min = p.min; day(date).hr_max = p.max; day(date).hr_avg = p.sum / p.n;
        } else {
          day(date)[field] = p.kind === "last" ? p.last : p.sum / p.n;
        }
      }
      // The Watch's own daily rings beat our hourly reconstruction.
      for (const [date, record] of activity) Object.assign(day(date), record);
      for (const [night, bySource] of sleeps) {
        const best = chooseNight(bySource);
        if (best) day(night).sleep = best;
      }
      for (const [date, minutes] of naps) if (minutes >= 10) day(date).nap_min = minutes;
      for (const [date, minutes] of mindfulDays) day(date).mindful_min = minutes;
      for (const [date, record] of direct) Object.assign(day(date), record);
      for (const record of Object.values(days)) roundDay(record);
      const list = [...workouts.values()].sort((a, b) => a.start.localeCompare(b.start));
      return { days, workouts: list };
    },
  };
}

function sleepStage(value) {
  const v = String(value || "");
  if (/InBed$|^In Bed$/i.test(v)) return "inbed";
  if (/Awake$/i.test(v)) return "awake";
  if (/Deep$/i.test(v)) return "deep";
  if (/REM$/i.test(v)) return "rem";
  if (/Core$/i.test(v)) return "core";
  if (/Asleep(Unspecified)?$|^Asleep$|^Unspecified$/i.test(v)) return "asleep";
  return null;
}

// Minutes covered by the union of intervals (overlaps counted once).
function unionMinutes(intervals) {
  if (!intervals.length) return 0;
  const sorted = [...intervals].sort((a, b) => a.s - b.s);
  let total = 0;
  let [s, e] = [sorted[0].s, sorted[0].e];
  for (const item of sorted.slice(1)) {
    if (item.s > e) { total += e - s; s = item.s; e = item.e; } else if (item.e > e) e = item.e;
  }
  total += e - s;
  return total / 60000;
}

function summariseNight(samples) {
  const of = (...stages) => samples.filter((x) => stages.includes(x.stage));
  const asleepSamples = of("core", "deep", "rem", "asleep");
  const asleep = unionMinutes(asleepSamples);
  if (asleep < 30) return null;
  const all = samples;
  const first = asleepSamples.reduce((a, b) => (b.s < a.s ? b : a));
  const last = asleepSamples.reduce((a, b) => (b.e > a.e ? b : a));
  const record = {
    asleep_min: asleep,
    inbed_min: unionMinutes(all),
    deep_min: unionMinutes(of("deep")),
    core_min: unionMinutes(of("core")),
    rem_min: unionMinutes(of("rem")),
    awake_min: unionMinutes(of("awake")),
    start: first.startClock,
    end: last.endClock,
  };
  return record;
}

function chooseNight(bySource) {
  let best = null;
  for (const [source, samples] of bySource) {
    const night = summariseNight(samples);
    if (!night) continue;
    const staged = night.deep_min + night.core_min + night.rem_min > 0;
    const score = (staged ? 1e6 : 0) + night.asleep_min;
    if (!best || score > best.score) best = { score, night: { ...night, source } };
  }
  return best ? best.night : null;
}

function roundDay(record) {
  for (const [field, digits] of Object.entries(DAY_DIGITS)) if (record[field] !== undefined) record[field] = round(record[field], digits);
  for (const field of ["hr_min", "hr_max", "hr_avg", "move_goal_kcal", "exercise_goal_min", "stand_goal_h", "nap_min"]) if (record[field] !== undefined) record[field] = round(record[field]);
  if (record.sleep) for (const k of ["asleep_min", "inbed_min", "deep_min", "core_min", "rem_min", "awake_min"]) record.sleep[k] = round(record.sleep[k]);
  return record;
}

// --- Apple Health export.xml (streaming) -------------------------------------
const ATTR = /([A-Za-z_][\w:.-]*)="([^"]*)"/g;
function decodeEntities(value) {
  return value.indexOf("&") < 0 ? value : value.replace(/&(lt|gt|amp|quot|apos|#\d+);/g, (all, name) => {
    if (name === "lt") return "<"; if (name === "gt") return ">"; if (name === "amp") return "&";
    if (name === "quot") return "\""; if (name === "apos") return "'";
    return String.fromCharCode(Number(name.slice(1)));
  });
}
function attributes(tag) {
  const out = {};
  ATTR.lastIndex = 0;
  let match;
  while ((match = ATTR.exec(tag))) out[match[1]] = decodeEntities(match[2]);
  return out;
}

function createAppleXmlHandler(acc, { since = "" } = {}) {
  let workout = null;
  const keep = (date) => !since || String(date || "").slice(0, 10) >= since;
  function closeWorkout() {
    if (workout && keep(workout.start)) acc.workout(finishWorkout(workout));
    workout = null;
  }
  return {
    tag(text) {
      // text is everything between "<" and ">".
      const c = text.charCodeAt(0);
      if (c === 82 /* R */ && text.startsWith("Record ")) {
        const a = attributes(text);
        if (!keep(a.startDate)) return;
        if (a.type === "HKCategoryTypeIdentifierSleepAnalysis") acc.sleep(a.sourceName, a.value, a.startDate, a.endDate);
        else if (a.type === "HKCategoryTypeIdentifierMindfulSession") {
          const s = parseStamp(a.startDate); const e = parseStamp(a.endDate);
          if (s && e && e.ms > s.ms) acc.mindful(s.date, (e.ms - s.ms) / 60000);
        } else acc.quantity(a.type, a.sourceName, a.unit, a.startDate, a.value);
      } else if (c === 87 /* W */) {
        if (text.startsWith("Workout ")) {
          closeWorkout();
          const a = attributes(text);
          workout = { attrs: a, stats: {}, indoor: false };
          if (text.endsWith("/")) closeWorkout();
        } else if (workout && text.startsWith("WorkoutStatistics ")) {
          const a = attributes(text);
          workout.stats[String(a.type || "").replace(/^HKQuantityTypeIdentifier/, "")] = a;
        }
      } else if (c === 47 /* / */ && text === "/Workout") closeWorkout();
      else if (c === 77 /* M */ && workout && text.startsWith("MetadataEntry ")) {
        const a = attributes(text);
        if (a.key === "HKIndoorWorkout") workout.indoor = a.value === "1";
      } else if (c === 65 /* A */ && text.startsWith("ActivitySummary ")) {
        const a = attributes(text);
        if (keep(a.dateComponents)) acc.activitySummary(a);
      }
    },
    end() { closeWorkout(); },
  };
}

function finishWorkout({ attrs, stats, indoor }) {
  const start = parseStamp(attrs.startDate);
  const end = parseStamp(attrs.endDate);
  const unit = String(attrs.durationUnit || "min").toLowerCase();
  let minutes = Number(attrs.duration);
  if (unit === "s" || unit === "sec") minutes /= 60;
  if (unit === "hr" || unit === "h") minutes *= 60;
  if (!Number.isFinite(minutes) && start && end) minutes = (end.ms - start.ms) / 60000;
  const energy = stats.ActiveEnergyBurned;
  const kcal = energy ? energyKcal(energy.sum, energy.unit) : energyKcal(attrs.totalEnergyBurned, attrs.totalEnergyBurnedUnit);
  const distanceStat = stats.DistanceWalkingRunning || stats.DistanceCycling || stats.DistanceSwimming;
  const km = distanceStat ? distanceKm(distanceStat.sum, distanceStat.unit) : distanceKm(attrs.totalDistance, attrs.totalDistanceUnit);
  const hr = stats.HeartRate || {};
  return {
    start: start ? `${start.date} ${start.clock}` : String(attrs.startDate || ""),
    date: start ? start.date : String(attrs.startDate || "").slice(0, 10),
    type: workoutLabel(attrs.workoutActivityType),
    duration_min: round(minutes),
    kcal: round(kcal),
    distance_km: km ? round(km, 2) : null,
    avg_hr: round(hr.average),
    max_hr: round(hr.maximum),
    indoor: indoor || undefined,
    source: String(attrs.sourceName || ""),
  };
}

async function scanXmlStream(stream, handler, onProgress) {
  stream.setEncoding?.("utf8");
  let carry = "";
  let bytes = 0;
  for await (const chunk of stream) {
    const piece = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    bytes += piece.length;
    let text = carry + piece;
    let at = 0;
    for (;;) {
      const open = text.indexOf("<", at);
      if (open < 0) { at = text.length; break; }
      const close = text.indexOf(">", open + 1);
      if (close < 0) { at = open; break; }
      const inner = text.slice(open + 1, close);
      handler.tag(inner);
      at = close + 1;
    }
    carry = text.slice(at);
    if (carry.length > 1 << 20) carry = carry.slice(-(1 << 16)); // a runaway DTD/comment
    if (onProgress) onProgress(bytes);
  }
  handler.end();
}

// The export's XML is localised (export.xml, exportar.xml, Export.xml …): pick
// the largest .xml at the top of the archive that is not the clinical CDA file.
function pickAppleXmlEntry(entries) {
  return entries
    .filter((e) => /\.xml$/i.test(e.name) && !/cda/i.test(e.name) && e.name.split("/").filter(Boolean).length <= 2)
    .sort((a, b) => b.size - a.size)[0] || null;
}

async function parseAppleHealthFile(file, { since = "", onProgress } = {}) {
  const acc = createAccumulator();
  const handler = createAppleXmlHandler(acc, { since });
  let stream;
  if (/\.zip$/i.test(file)) {
    const entry = pickAppleXmlEntry(listZipEntries(file));
    if (!entry) throw new Error("no_export_xml_in_zip");
    stream = openZipEntryStream(file, entry);
  } else {
    stream = fs.createReadStream(file, { encoding: "utf8", highWaterMark: 1 << 20 });
  }
  await scanXmlStream(stream, handler, onProgress);
  const result = acc.finish();
  return { ...result, counters: acc.counters, source: "apple_health_export" };
}

// --- Health Auto Export JSON -------------------------------------------------
function haeHours(value, units) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return String(units || "hr").toLowerCase().startsWith("min") ? n : n * 60;
}

function parseHealthAutoExport(json, { since = "" } = {}) {
  const root = json && json.data ? json.data : json;
  const acc = createAccumulator();
  const keep = (date) => !since || String(date || "").slice(0, 10) >= since;
  const daySums = new Map();
  for (const metric of Array.isArray(root?.metrics) ? root.metrics : []) {
    const name = String(metric.name || "");
    const points = Array.isArray(metric.data) ? metric.data : [];
    if (name === "sleep_analysis") {
      for (const p of points) {
        if (p.startDate || p.start) {
          if (keep(p.startDate || p.start)) acc.sleep(p.source, p.value, p.startDate || p.start, p.endDate || p.end);
          continue;
        }
        const end = parseStamp(p.sleepEnd || p.inBedEnd);
        const startStamp = parseStamp(p.sleepStart || p.inBedStart);
        const day = end ? end.date : String(p.date || "").slice(0, 10);
        if (!keep(day)) continue;
        const asleep = haeHours(p.totalSleep ?? p.asleep, metric.units);
        if (!asleep || asleep < 30) continue;
        acc.directSleep(day, roundDay({ sleep: {
          asleep_min: asleep,
          inbed_min: haeHours(p.inBed, metric.units) || asleep,
          deep_min: haeHours(p.deep, metric.units) || 0,
          core_min: haeHours(p.core, metric.units) || 0,
          rem_min: haeHours(p.rem, metric.units) || 0,
          awake_min: haeHours(p.awake, metric.units) || 0,
          start: startStamp ? startStamp.clock : "",
          end: end ? end.clock : "",
          source: String(p.source || "Health Auto Export"),
        } }).sleep);
      }
      continue;
    }
    if (name === "heart_rate") {
      for (const p of points) {
        const day = String(p.date || "").slice(0, 10);
        if (!keep(day)) continue;
        if (p.Min !== undefined) acc.directDay(day, "hr_min", round(p.Min));
        if (p.Max !== undefined) acc.directDay(day, "hr_max", round(p.Max));
        if (p.Avg !== undefined) acc.directDay(day, "hr_avg", round(p.Avg));
      }
      continue;
    }
    const meta = HAE_METRICS[name];
    if (!meta) continue;
    for (const p of points) {
      const day = String(p.date || "").slice(0, 10);
      if (!keep(day)) continue;
      const value = meta.convert(p.qty, metric.units);
      if (value === null || !Number.isFinite(value)) continue;
      // Non-summarised exports send many points per day: add sums, keep the
      // last reading for everything else.
      const additive = ["steps", "active_kcal", "basal_kcal", "distance_km", "cycling_km", "flights", "exercise_min", "stand_h", "mindful_min"].includes(meta.field);
      const key = `${day}|${meta.field}`;
      const next = additive ? (daySums.get(key) || 0) + value : value;
      daySums.set(key, next);
      acc.directDay(day, meta.field, next);
    }
  }
  for (const w of Array.isArray(root?.workouts) ? root.workouts : []) {
    const start = parseStamp(w.start);
    if (!start || !keep(start.date)) continue;
    const end = parseStamp(w.end);
    const qty = (field) => (field && typeof field === "object" ? field.qty : field);
    const unit = (field, fallback) => (field && typeof field === "object" ? field.units : fallback);
    const energy = w.activeEnergyBurned || w.activeEnergy;
    const hr = w.heartRate || {};
    acc.workout({
      start: `${start.date} ${start.clock}`,
      date: start.date,
      type: workoutLabel(String(w.name || "Workout").replace(/\s+/g, "")),
      duration_min: round(w.duration ? Number(w.duration) / 60 : (end ? (end.ms - start.ms) / 60000 : null)),
      kcal: round(energyKcal(qty(energy), unit(energy, "kcal"))),
      distance_km: w.distance ? round(distanceKm(qty(w.distance), unit(w.distance, "km")), 2) : null,
      avg_hr: round(qty(w.avgHeartRate) ?? qty(hr.avg)),
      max_hr: round(qty(w.maxHeartRate) ?? qty(hr.max)),
      indoor: w.isIndoor === true || w.location === "Indoor" || undefined,
      source: String(w.source?.name || w.sourceName || "Health Auto Export"),
    });
  }
  const result = acc.finish();
  return { ...result, counters: acc.counters, source: "health_auto_export" };
}

// --- Simple daily JSON (iOS Shortcuts) -----------------------------------------
// A free alternative to Health Auto Export: a personal automation in the
// Shortcuts app reads a few totals from Health and posts them as
//   { "date": "2026-11-17", "steps": 9100, "sleep_hours": 6.7, ... }
// or { "days": [ {...}, ... ] }. Shortcuts hands numbers over as text in the
// phone's locale ("6,7"), and durations in whatever unit the action chose, so
// every field accepts a number or a numeric string and sleep has three units.
const SIMPLE_FIELDS = Object.freeze({
  steps: "steps", active_kcal: "active_kcal", active_energy: "active_kcal", exercise_min: "exercise_min",
  stand_h: "stand_h", resting_hr: "resting_hr", hrv: "hrv_ms", hrv_ms: "hrv_ms", vo2max: "vo2max",
  weight_kg: "weight_kg", distance_km: "distance_km", flights: "flights",
});
function simpleNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  let text = String(value).trim().replace(/\s/g, "");
  // "9.100" / "9,100" are thousands (pt-BR / en steps); "6,7" is a decimal.
  if (/^\d{1,3}([.,]\d{3})+$/.test(text)) text = text.replace(/[.,]/g, "");
  const n = Number(text.replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function simpleClock(value) {
  const match = /(\d{1,2}):(\d{2})/.exec(String(value || ""));
  return match ? `${match[1].padStart(2, "0")}:${match[2]}` : "";
}
function parseSimpleDaily(json) {
  const list = Array.isArray(json) ? json : (Array.isArray(json && json.days) ? json.days : (json && json.date ? [json] : []));
  const acc = createAccumulator();
  for (const raw of list) {
    const item = raw && typeof raw === "object" ? raw : {};
    const date = String(item.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    for (const [key, field] of Object.entries(SIMPLE_FIELDS)) {
      const value = simpleNumber(item[key]);
      if (value !== null) acc.directDay(date, field, round(value, DAY_DIGITS[field] ?? 1));
    }
    const minutes = simpleNumber(item.sleep_min) ?? (simpleNumber(item.sleep_hours) !== null ? simpleNumber(item.sleep_hours) * 60 : null) ?? (simpleNumber(item.sleep_seconds) !== null ? simpleNumber(item.sleep_seconds) / 60 : null);
    if (minutes !== null && minutes >= 30 && minutes <= 20 * 60) {
      acc.directSleep(date, roundDay({ sleep: {
        asleep_min: minutes,
        inbed_min: simpleNumber(item.inbed_min) || minutes,
        deep_min: simpleNumber(item.deep_min) || 0,
        core_min: simpleNumber(item.core_min) || 0,
        rem_min: simpleNumber(item.rem_min) || 0,
        awake_min: simpleNumber(item.awake_min) || 0,
        start: simpleClock(item.sleep_start),
        end: simpleClock(item.sleep_end),
        source: String(item.source || "iOS Shortcuts").slice(0, 40),
      } }).sleep);
    }
  }
  const result = acc.finish();
  return { ...result, counters: acc.counters, source: "ios_shortcut" };
}

// --- Store -------------------------------------------------------------------
function emptyStore() {
  return { version: STORE_VERSION, updated_at: null, days: {}, workouts: [], imports: [] };
}
function readStore(file) {
  try {
    const store = JSON.parse(fs.readFileSync(file, "utf8"));
    if (store && store.version === STORE_VERSION && store.days) return { ...emptyStore(), ...store };
  } catch { /* fall through */ }
  return emptyStore();
}
function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, file);
}

// Newer data wins field by field; a day is never wiped by a partial import.
function mergeParsed(store, parsed, meta = {}) {
  const next = { ...store, days: { ...store.days } };
  let daysTouched = 0;
  for (const [date, record] of Object.entries(parsed.days || {})) {
    next.days[date] = { ...(next.days[date] || {}), ...record };
    daysTouched += 1;
  }
  const byKey = new Map((store.workouts || []).map((w) => [`${w.start.slice(0, 16)}|${w.type}`, w]));
  let workoutsAdded = 0;
  for (const w of parsed.workouts || []) {
    const key = `${w.start.slice(0, 16)}|${w.type}`;
    if (!byKey.has(key)) workoutsAdded += 1;
    byKey.set(key, { ...(byKey.get(key) || {}), ...Object.fromEntries(Object.entries(w).filter(([, v]) => v !== null && v !== undefined)) });
  }
  next.workouts = [...byKey.values()].sort((a, b) => a.start.localeCompare(b.start));
  next.updated_at = new Date().toISOString();
  const dates = Object.keys(parsed.days || {}).sort();
  next.imports = [...(store.imports || []), {
    at: next.updated_at,
    source: parsed.source || meta.source || "unknown",
    file: meta.file ? path.basename(meta.file) : undefined,
    days: daysTouched,
    workouts_added: workoutsAdded,
    first_day: dates[0] || null,
    last_day: dates[dates.length - 1] || null,
  }].slice(-50);
  return next;
}

// --- Summary -----------------------------------------------------------------
function localDateKey(now = new Date()) {
  const y = now.getFullYear(); const m = String(now.getMonth() + 1).padStart(2, "0"); const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
function mean(values) {
  const list = values.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number);
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
}
function stdev(values) {
  const m = mean(values);
  const list = values.filter((v) => Number.isFinite(v));
  if (m === null || list.length < 3) return null;
  return Math.sqrt(list.reduce((a, b) => a + (b - m) ** 2, 0) / list.length);
}
function clockMinutes(clock) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(clock || ""));
  if (!match) return null;
  // Bedtimes straddle midnight: 23:30 and 00:30 are an hour apart, not 23.
  let minutes = Number(match[1]) * 60 + Number(match[2]);
  if (minutes < 12 * 60) minutes += 24 * 60;
  return minutes;
}
function minutesToClock(minutes) {
  if (minutes === null) return "";
  const m = Math.round(minutes) % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}
function daysBack(today, count) {
  return Array.from({ length: count }, (_, i) => addDays(today, -i));
}

function summarise(store, { now = new Date(), months = 24 } = {}) {
  const days = store.days || {};
  const keys = Object.keys(days).sort();
  const today = localDateKey(now);
  const get = (date) => days[date] || {};
  const window = (count, offset = 0) => daysBack(addDays(today, -offset), count).map(get);
  const sleepOf = (d) => (d.sleep && d.sleep.asleep_min) || null;

  // Last night: today's record, or the most recent night within three days.
  let lastNight = null;
  for (const date of daysBack(today, 3)) {
    if (get(date).sleep) { lastNight = { date, ...get(date).sleep }; break; }
  }
  const nights = daysBack(today, 14).map((date) => ({ date, asleep_min: sleepOf(get(date)), deep_min: get(date).sleep?.deep_min ?? null, rem_min: get(date).sleep?.rem_min ?? null, start: get(date).sleep?.start || "", end: get(date).sleep?.end || "" }));
  const activityDays = daysBack(today, 7).map((date) => ({ date, steps: get(date).steps ?? null, active_kcal: get(date).active_kcal ?? null, exercise_min: get(date).exercise_min ?? null, stand_h: get(date).stand_h ?? null }));

  // Today might not have synced yet; "today" falls back to the latest day.
  const latestActivity = [today, addDays(today, -1)].find((date) => get(date).steps !== undefined || get(date).active_kcal !== undefined);
  const todayRecord = latestActivity ? { date: latestActivity, ...pick(get(latestActivity), ["steps", "active_kcal", "exercise_min", "stand_h", "distance_km", "flights", "move_goal_kcal", "exercise_goal_min", "stand_goal_h"]) } : null;

  const sleep7 = mean(window(7).map(sleepOf));
  const sleep90 = mean(window(90).map(sleepOf));
  const steps7 = mean(window(7).map((d) => d.steps));
  const steps90 = mean(window(90).map((d) => d.steps));
  const rhr7 = mean(window(7).map((d) => d.resting_hr));
  const rhr90 = mean(window(90).map((d) => d.resting_hr));
  const hrv7 = mean(window(7).map((d) => d.hrv_ms));
  const hrv90 = mean(window(90).map((d) => d.hrv_ms));
  const bedtimes14 = window(14).map((d) => clockMinutes(d.sleep?.start)).filter((v) => v !== null);
  const bedtimeAvg = mean(bedtimes14);
  const bedtimeSd = stdev(bedtimes14);

  const latestOf = (field) => {
    for (let i = keys.length - 1; i >= 0; i -= 1) if (days[keys[i]][field] !== undefined && days[keys[i]][field] !== null) return { date: keys[i], value: days[keys[i]][field] };
    return null;
  };
  const weight = latestOf("weight_kg");
  const weight90 = (() => {
    if (!weight) return null;
    const earlier = keys.filter((k) => k <= addDays(weight.date, -80) && k >= addDays(weight.date, -120) && days[k].weight_kg).pop();
    return earlier ? round(weight.value - days[earlier].weight_kg, 1) : null;
  })();
  const vo2 = latestOf("vo2max");

  const workouts = store.workouts || [];
  const recent = workouts.slice(-12).reverse();
  const since = (n) => addDays(today, -(n - 1));
  const weekCount = workouts.filter((w) => w.date >= since(7) && w.date <= today).length;
  const weeklyAvg12 = workouts.filter((w) => w.date >= since(84) && w.date < since(7)).length / 11;
  const byType90 = Object.entries(workouts.filter((w) => w.date >= since(90)).reduce((acc, w) => {
    acc[w.type] = acc[w.type] || { type: w.type, count: 0, minutes: 0 };
    acc[w.type].count += 1; acc[w.type].minutes += w.duration_min || 0;
    return acc;
  }, {})).map(([, v]) => v).sort((a, b) => b.count - a.count);

  // Month-by-month for the long view: the "at least two years" ask.
  const monthMap = new Map();
  for (const date of keys) {
    const month = date.slice(0, 7);
    if (!monthMap.has(month)) monthMap.set(month, { sleep: [], steps: [], rhr: [], hrv: [], weight: [] });
    const m = monthMap.get(month); const d = days[date];
    if (sleepOf(d)) m.sleep.push(sleepOf(d));
    if (d.steps !== undefined) m.steps.push(d.steps);
    if (d.resting_hr !== undefined) m.rhr.push(d.resting_hr);
    if (d.hrv_ms !== undefined) m.hrv.push(d.hrv_ms);
    if (d.weight_kg !== undefined) m.weight.push(d.weight_kg);
  }
  const workoutMonths = workouts.reduce((acc, w) => { const k = w.date.slice(0, 7); acc[k] = (acc[k] || 0) + 1; return acc; }, {});
  const trend = [...monthMap.keys()].sort().slice(-months).map((month) => {
    const m = monthMap.get(month);
    return { month, sleep_min: round(mean(m.sleep)), steps: round(mean(m.steps)), resting_hr: round(mean(m.rhr)), hrv_ms: round(mean(m.hrv)), weight_kg: round(mean(m.weight), 1), workouts: workoutMonths[month] || 0, nights: m.sleep.length };
  });

  // Sleep after training vs rest days (last 90 days): does training help?
  const workoutDates = new Set(workouts.filter((w) => w.date >= since(90)).map((w) => w.date));
  const afterTraining = []; const afterRest = [];
  for (const date of daysBack(today, 90)) {
    const s = sleepOf(get(date));
    if (!s) continue;
    (workoutDates.has(addDays(date, -1)) ? afterTraining : afterRest).push(s);
  }

  const insights = [];
  const delta = (a, b) => (a !== null && b !== null ? a - b : null);
  const ds = delta(sleep7, sleep90);
  if (ds !== null && Math.abs(ds) >= 20) insights.push({ id: "sleep_trend", tone: ds < 0 ? "warn" : "good", text: `Sleep ${ds < 0 ? "−" : "+"}${formatMinutes(Math.abs(ds))} a night this week vs 90 days` });
  if (bedtimeSd !== null && bedtimeSd >= 60) insights.push({ id: "bedtime", tone: "warn", text: `Bedtime varies ±${formatMinutes(bedtimeSd)} (usual ${minutesToClock(bedtimeAvg)})` });
  const dr = delta(rhr7, rhr90);
  if (dr !== null && dr >= 3) insights.push({ id: "rhr", tone: "warn", text: `Resting HR +${round(dr)} bpm vs norm: go easier today` });
  if (dr !== null && dr <= -3) insights.push({ id: "rhr", tone: "good", text: `Resting HR −${round(-dr)} bpm vs norm: well recovered` });
  if (hrv7 !== null && hrv90 && hrv7 < hrv90 * 0.85) insights.push({ id: "hrv", tone: "warn", text: `HRV −${round((1 - hrv7 / hrv90) * 100)}% vs 90 days: recovery is low` });
  if (weekCount === 0 && weeklyAvg12 >= 1) insights.push({ id: "workouts", tone: "warn", text: `No workout in 7 days (usual ${round(weeklyAvg12, 1)}/week)` });
  else if (weeklyAvg12 > 0 && weekCount > weeklyAvg12 + 1) insights.push({ id: "workouts", tone: "good", text: `${weekCount} workouts this week (usual ${round(weeklyAvg12, 1)})` });
  const ta = mean(afterTraining); const ra = mean(afterRest);
  if (ta !== null && ra !== null && afterTraining.length >= 8 && afterRest.length >= 8 && Math.abs(ta - ra) >= 15) insights.push({ id: "training_sleep", tone: "info", text: `You sleep ${formatMinutes(Math.abs(ta - ra))} ${ta > ra ? "more" : "less"} after training days` });
  const sp = delta(steps7, steps90);
  if (sp !== null && steps90 && Math.abs(sp) / steps90 >= 0.25) insights.push({ id: "steps", tone: sp < 0 ? "warn" : "good", text: `Steps ${sp < 0 ? "−" : "+"}${round(Math.abs(sp / steps90) * 100)}% this week vs 90 days` });

  const lastImport = (store.imports || []).slice(-1)[0] || null;
  return {
    ok: true,
    generated_at: new Date(now).toISOString(),
    today,
    coverage: {
      first_day: keys[0] || null,
      last_day: keys[keys.length - 1] || null,
      days: keys.length,
      workouts: workouts.length,
      last_import_at: lastImport ? lastImport.at : null,
      last_import_source: lastImport ? lastImport.source : null,
    },
    last_night: lastNight,
    nights,
    today_activity: todayRecord,
    activity_days: activityDays,
    averages: {
      sleep_7: round(sleep7), sleep_90: round(sleep90),
      steps_7: round(steps7), steps_90: round(steps90),
      resting_hr_7: round(rhr7), resting_hr_90: round(rhr90),
      hrv_7: round(hrv7), hrv_90: round(hrv90),
      bedtime_14: bedtimeAvg !== null ? minutesToClock(bedtimeAvg) : "", bedtime_sd_14: round(bedtimeSd),
      sleep_after_training: round(ta), sleep_after_rest: round(ra),
    },
    body: {
      weight_kg: weight ? round(weight.value, 1) : null, weight_date: weight ? weight.date : null, weight_change_90: weight90,
      vo2max: vo2 ? round(vo2.value, 1) : null, vo2max_date: vo2 ? vo2.date : null,
    },
    workouts: { recent, week_count: weekCount, weekly_avg_12: round(weeklyAvg12, 1), by_type_90: byType90 },
    trend,
    insights,
  };
}

function pick(record, fields) {
  const out = {};
  for (const f of fields) if (record[f] !== undefined) out[f] = record[f];
  return out;
}
function formatMinutes(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(Number(minutes))) return "—";
  const m = Math.round(Number(minutes));
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}

module.exports = {
  STORE_VERSION,
  createAccumulator, parseAppleHealthFile, parseHealthAutoExport, parseSimpleDaily, scanXmlStream, createAppleXmlHandler, pickAppleXmlEntry,
  readStore, writeStore, mergeParsed, emptyStore, summarise, formatMinutes,
  parseStamp, nightKey, unionMinutes, workoutLabel, localDateKey, addDays,
};

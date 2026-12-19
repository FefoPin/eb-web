"use strict";

// Installation edition: what this Even Brain installation is FOR.
//
//   full      Everything: cockpit, agenda, actions, search, conversations,
//             workout, health, glasses — the default, unchanged.
//   meetings  Only the meeting assistant: transcription, the Answer Assistant
//             tips, the mini window, meeting history and the System tab to
//             set keys up. For someone who just wants a simple transcript +
//             tips tool, without the rest of Even Brain in the way.
//
// It is a profile, not a separate build: the same code runs, the meetings
// edition simply hides the other areas and does not start their background
// jobs (Todoist, Apple Health inbox, conversation capture, ...). Switching
// back to `full` brings everything back with nothing lost.
//
// Chosen with `npm run start:meetings` (persists the choice), `npm start --
// --full` to go back, or the EB_EDITION environment variable for one run.

const EDITIONS = Object.freeze(["full", "meetings"]);

function normalizeEdition(value) {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  return EDITIONS.includes(v) ? v : null;
}

/** The environment wins for one run; otherwise the saved configuration. */
function resolveEdition(configService, env = process.env) {
  const fromEnv = normalizeEdition(env.EB_EDITION);
  if (fromEnv) return fromEnv;
  let saved = null;
  try { saved = configService && typeof configService.get === "function" ? configService.get("features.edition", "full") : null; } catch { saved = null; }
  return normalizeEdition(saved) || "full";
}

// Cockpit tabs the meetings edition shows. "Sistema" stays: it is where the
// transcription and AI keys are entered.
const MEETINGS_TABS = Object.freeze(["Reuniões", "Sistema"]);

// System-health services that matter to a meetings-only install: the folder
// meetings are saved to and the AI that writes the tips. Calendar is kept only
// when the person connected one (it links a recording to its event).
function healthServicesFor(edition, { calendarConfigured = false } = {}) {
  if (edition !== "meetings") return null; // null = no filter
  return ["obsidian", "ai", "autosave", ...(calendarConfigured ? ["calendar"] : [])];
}

// Background jobs that belong to areas the meetings edition hides.
const NON_MEETING_JOBS = Object.freeze(["todoist", "health_inbox", "capture_watchdog", "architecture_warm"]);
function runsBackgroundJob(edition, job) {
  return !(edition === "meetings" && NON_MEETING_JOBS.includes(job));
}

module.exports = { EDITIONS, normalizeEdition, resolveEdition, MEETINGS_TABS, healthServicesFor, runsBackgroundJob };

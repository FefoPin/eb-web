"use strict";

/**
 * user_timezone.js — the one answer to "what time is it for the user?".
 *
 * Every agenda, summary and reminder used to be computed in Europe/Paris, the
 * time zone of whoever wrote the code. Someone in Brazil saw a 12:00 meeting at
 * 16:00. The zone is now the user's own (System → Configuration → Timezone),
 * and on a fresh install that is the computer's.
 */

function isValidTimezone(timezone) {
  if (!timezone) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); return true; } catch { return false; }
}

function systemTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

/** The provider projects the saved setting into this variable and keeps it current. */
function userTimezone() {
  const fromEnv = String(process.env.G2_MEETING_TIMEZONE || "").trim();
  if (isValidTimezone(fromEnv)) return fromEnv;
  try {
    const saved = require("./config/config_service").getDefaultConfigService().get("profile.timezone", "");
    if (isValidTimezone(saved)) return saved;
  } catch { /* no readable settings: the computer's own clock */ }
  return systemTimezone();
}

const formatters = new Map();
function formatter(timezone) {
  if (!formatters.has(timezone)) {
    formatters.set(timezone, new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }));
  }
  return formatters.get(timezone);
}

/** { date: "YYYY-MM-DD", time: "HH:MM" } on the wall clock of `timezone`. */
function wallClock(value, timezone = userTimezone()) {
  const parts = {};
  for (const part of formatter(timezone).formatToParts(new Date(value))) parts[part.type] = part.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, seconds: Number(parts.second) };
}

/** Epoch ms of a wall-clock date and time in `timezone`. NaN when unreadable. */
function wallClockToMs(date, time, timezone = userTimezone()) {
  const asUtc = Date.parse(`${date}T${String(time || "00:00").slice(0, 5)}:00Z`);
  if (!Number.isFinite(asUtc)) return NaN;
  const offsetAt = (ms) => {
    const local = wallClock(ms, timezone);
    return Date.parse(`${local.date}T${local.time}:00Z`) + local.seconds * 1000 - ms;
  };
  // Twice: the first guess can sit on the other side of a clock change.
  const first = asUtc - offsetAt(asUtc);
  return asUtc - offsetAt(first);
}

/** A cached { date, start_time, end_time } moved to another zone's wall clock. */
function rezoneMeeting(meeting, from, to) {
  if (!meeting || from === to || meeting.all_day || !meeting.date || !/^\d{2}:\d{2}/.test(meeting.start_time || "")) return meeting;
  const startMs = wallClockToMs(meeting.date, meeting.start_time, from);
  if (!Number.isFinite(startMs)) return meeting;
  const start = wallClock(startMs, to);
  const moved = { ...meeting, date: start.date, start_time: start.time };
  if (/^\d{2}:\d{2}/.test(meeting.end_time || "")) {
    let endMs = wallClockToMs(meeting.date, meeting.end_time, from);
    if (endMs < startMs) endMs += 86400000; // ends after midnight
    moved.end_time = wallClock(endMs, to).time;
  }
  return moved;
}

// Outlook writes Windows names in its calendar files ("Romance Standard Time").
const WINDOWS_ZONES = Object.freeze({
  "romance standard time": "Europe/Paris", "w. europe standard time": "Europe/Berlin", "central europe standard time": "Europe/Budapest",
  "central european standard time": "Europe/Warsaw", "gmt standard time": "Europe/London", "greenwich standard time": "Atlantic/Reykjavik",
  "e. europe standard time": "Europe/Chisinau", "gtb standard time": "Europe/Bucharest", "fle standard time": "Europe/Kiev",
  "turkey standard time": "Europe/Istanbul", "russian standard time": "Europe/Moscow", "belarus standard time": "Europe/Minsk",
  "morocco standard time": "Africa/Casablanca", "w. central africa standard time": "Africa/Lagos", "south africa standard time": "Africa/Johannesburg",
  "e. africa standard time": "Africa/Nairobi", "egypt standard time": "Africa/Cairo", "israel standard time": "Asia/Jerusalem",
  "arab standard time": "Asia/Riyadh", "arabian standard time": "Asia/Dubai", "arabic standard time": "Asia/Baghdad", "iran standard time": "Asia/Tehran",
  "pakistan standard time": "Asia/Karachi", "india standard time": "Asia/Kolkata", "sri lanka standard time": "Asia/Colombo", "nepal standard time": "Asia/Kathmandu",
  "bangladesh standard time": "Asia/Dhaka", "se asia standard time": "Asia/Bangkok", "china standard time": "Asia/Shanghai",
  "singapore standard time": "Asia/Singapore", "taipei standard time": "Asia/Taipei", "w. australia standard time": "Australia/Perth",
  "tokyo standard time": "Asia/Tokyo", "korea standard time": "Asia/Seoul", "aus eastern standard time": "Australia/Sydney",
  "e. australia standard time": "Australia/Brisbane", "cen. australia standard time": "Australia/Adelaide", "new zealand standard time": "Pacific/Auckland",
  "azores standard time": "Atlantic/Azores", "cape verde standard time": "Atlantic/Cape_Verde",
  "e. south america standard time": "America/Sao_Paulo", "sa eastern standard time": "America/Cayenne", "bahia standard time": "America/Bahia",
  "tocantins standard time": "America/Araguaina", "argentina standard time": "America/Buenos_Aires", "montevideo standard time": "America/Montevideo",
  "sa western standard time": "America/La_Paz", "central brazilian standard time": "America/Cuiaba", "pacific sa standard time": "America/Santiago",
  "paraguay standard time": "America/Asuncion", "venezuela standard time": "America/Caracas", "sa pacific standard time": "America/Bogota",
  "atlantic standard time": "America/Halifax", "newfoundland standard time": "America/St_Johns", "eastern standard time": "America/New_York",
  "us eastern standard time": "America/Indianapolis", "central standard time": "America/Chicago", "central standard time (mexico)": "America/Mexico_City",
  "central america standard time": "America/Guatemala", "mountain standard time": "America/Denver", "us mountain standard time": "America/Phoenix",
  "pacific standard time": "America/Los_Angeles", "alaskan standard time": "America/Anchorage", "hawaiian standard time": "Pacific/Honolulu", "utc": "UTC",
});

/** IANA name for a calendar file's TZID (Windows or IANA), or "" when unknown. */
function ianaTimezone(name) {
  const clean = String(name || "").trim().replace(/^"|"$/g, "");
  return WINDOWS_ZONES[clean.toLowerCase()] || (clean.includes("/") && isValidTimezone(clean) ? clean : "");
}

/**
 * A calendar file may invent a zone and only describe its two offsets. Any real
 * zone with the same offsets in January and July keeps the same hours, give or
 * take the exact weekend of the change. Offsets are minutes ahead of UTC.
 */
function zoneByOffsets(january, july) {
  const year = new Date().getUTCFullYear();
  const offset = (zone, month) => {
    const at = Date.UTC(year, month, 15, 12);
    const local = wallClock(at, zone);
    return (Date.parse(`${local.date}T${local.time}:00Z`) - at) / 60000;
  };
  return Object.values(WINDOWS_ZONES).find((zone) => offset(zone, 0) === january && offset(zone, 6) === july) || "";
}

module.exports = { zoneByOffsets, ianaTimezone, isValidTimezone, rezoneMeeting, systemTimezone, userTimezone, wallClock, wallClockToMs };

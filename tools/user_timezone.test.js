"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { ianaTimezone, rezoneMeeting, userTimezone, wallClock, wallClockToMs } = require("./user_timezone");
const { mergeMeetingSources } = require("./calendar_manager");
const { normalizeGoogleEvent } = require("./google_calendar_sync");
const { parseIcs } = require("./sync_outlook_calendar");

function withZone(zone, fn) {
  const previous = process.env.G2_MEETING_TIMEZONE;
  process.env.G2_MEETING_TIMEZONE = zone;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.G2_MEETING_TIMEZONE; else process.env.G2_MEETING_TIMEZONE = previous;
  }
}

test("a Google meeting at 12:00 in Brazil is shown at 12:00 in Brazil", () => {
  const event = { id: "e1", summary: "Reunião", start: { dateTime: "2026-12-21T12:00:00-03:00" }, end: { dateTime: "2026-12-21T13:00:00-03:00" } };
  assert.deepEqual(withZone("America/Sao_Paulo", () => { const m = normalizeGoogleEvent(event); return [m.date, m.start_time, m.end_time]; }), ["2026-12-21", "12:00", "13:00"]);
  assert.equal(withZone("Europe/Paris", () => normalizeGoogleEvent(event).start_time), "16:00");
});

test("an all-day Google event stays on its own day west of Greenwich", () => {
  const m = withZone("America/Sao_Paulo", () => normalizeGoogleEvent({ id: "e2", summary: "Feriado", start: { date: "2026-12-25" }, end: { date: "2026-12-26" } }));
  assert.deepEqual([m.date, m.start_time, m.end_time, m.all_day], ["2026-12-25", "00:00", "23:59", true]);
});

test("a cache written in another zone is corrected on read", () => {
  const cache = { timezone: "Europe/Paris", meetings: [
    { id: "a", title: "Meeting", date: "2026-12-21", start_time: "16:00", end_time: "17:00" },
    { id: "b", title: "Late", date: "2026-12-22", start_time: "01:30", end_time: "02:00" },
    { id: "c", title: "Holiday", date: "2026-12-25", start_time: "00:00", end_time: "23:59", all_day: true },
  ] };
  const merged = mergeMeetingSources([cache], "America/Sao_Paulo");
  assert.equal(merged.timezone, "America/Sao_Paulo");
  assert.deepEqual(merged.meetings.map((m) => [m.id, m.date, m.start_time, m.end_time]), [
    ["a", "2026-12-21", "12:00", "13:00"], ["b", "2026-12-21", "21:30", "22:00"], ["c", "2026-12-25", "00:00", "23:59"],
  ]);
});

test("Outlook times are read in the zone the file names, not the computer's", () => {
  const event = (uid, start, end) => `BEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:${uid}\r\n${start}\r\n${end}\r\nEND:VEVENT\r\n`;
  const ics = "BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Customized Time Zone\r\nBEGIN:STANDARD\r\nTZOFFSETFROM:-0300\r\nTZOFFSETTO:-0300\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n"
    + event("windows", "DTSTART;TZID=Romance Standard Time:20990115T094500", "DTEND;TZID=Romance Standard Time:20990115T100000")
    + event("iana", "DTSTART;TZID=America/New_York:20990115T090000", "DTEND;TZID=America/New_York:20990115T093000")
    + event("utc", "DTSTART:20990115T120000Z", "DTEND:20990115T123000Z")
    + event("custom", "DTSTART;TZID=Customized Time Zone:20990115T140000", "DTEND;TZID=Customized Time Zone:20990115T150000")
    + event("floating", "DTSTART:20990115T080000", "DTEND:20990115T083000")
    + "END:VCALENDAR\r\n";
  const at = (zone) => Object.fromEntries(parseIcs(ics, zone).map((m) => [m.title, `${m.start_time}-${m.end_time}`]));
  assert.deepEqual(at("Europe/Paris"), { windows: "09:45-10:00", iana: "15:00-15:30", utc: "13:00-13:30", custom: "18:00-19:00", floating: "08:00-08:30" });
  assert.deepEqual(at("America/Sao_Paulo"), { windows: "05:45-06:00", iana: "11:00-11:30", utc: "09:00-09:30", custom: "14:00-15:00", floating: "08:00-08:30" });
});

test("a zone the file invents, with summer time, keeps its hours", () => {
  const zone = (name, std, dst, month) => `BEGIN:VTIMEZONE\r\nTZID:${name}\r\nBEGIN:STANDARD\r\nDTSTART:16010101T020000\r\nTZOFFSETTO:${std}\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:16010101T020000\r\nTZOFFSETTO:${dst}\r\nRRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=${month}\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n`;
  const event = (name) => `BEGIN:VEVENT\r\nUID:${name}\r\nSUMMARY:${name}\r\nDTSTART;TZID=${name}:20990715T090000\r\nDTEND;TZID=${name}:20990715T100000\r\nEND:VEVENT\r\n`;
  const ics = `BEGIN:VCALENDAR\r\n${zone("My New York", "-0500", "-0400", 3)}${zone("My Santiago", "-0400", "-0300", 9)}${event("My New York")}${event("My Santiago")}END:VCALENDAR\r\n`;
  assert.deepEqual(parseIcs(ics, "UTC").map((m) => [m.title, m.start_time]), [["My New York", "13:00"], ["My Santiago", "13:00"]]);
});

test("wall clock and instant agree on both sides of a clock change", () => {
  for (const [date, time] of [["2026-03-28", "10:00"], ["2026-03-29", "10:00"], ["2026-10-25", "10:00"], ["2026-07-01", "00:00"]]) {
    const back = wallClock(wallClockToMs(date, time, "Europe/Paris"), "Europe/Paris");
    assert.deepEqual([back.date, back.time], [date, time]);
  }
  assert.ok(Number.isNaN(wallClockToMs("", "10:00", "Europe/Paris")));
});

test("a meeting past midnight keeps its length when moved", () => {
  const m = rezoneMeeting({ date: "2026-12-21", start_time: "23:30", end_time: "00:30" }, "America/Sao_Paulo", "Europe/Paris");
  assert.deepEqual([m.date, m.start_time, m.end_time], ["2026-12-22", "03:30", "04:30"]);
});

test("zone names: Windows, IANA, and unknown", () => {
  assert.equal(ianaTimezone("E. South America Standard Time"), "America/Sao_Paulo");
  assert.equal(ianaTimezone("Asia/Kolkata"), "Asia/Kolkata");
  assert.equal(ianaTimezone("Customized Time Zone"), "");
});

test("an invalid zone never reaches the date functions", () => {
  assert.doesNotThrow(() => new Intl.DateTimeFormat("en", { timeZone: withZone("Nowhere/Else", () => userTimezone()) }));
});

test("no code decides that everybody lives in Paris", () => {
  const offenders = [];
  for (const file of fs.readdirSync(__dirname).filter((name) => /\.js$/.test(name) && !/\.test\.js$/.test(name) && name !== "user_timezone.js")) {
    fs.readFileSync(path.join(__dirname, file), "utf8").split("\n").forEach((line, index) => {
      if (!line.trim().startsWith("//") && /["']Europe\/Paris["']/.test(line)) offenders.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

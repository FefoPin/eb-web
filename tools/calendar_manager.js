const fs = require("fs");
const path = require("path");
const { rezoneMeeting, userTimezone } = require("./user_timezone");

const ROOT_DIR = require("./runtime_paths").vaultRoot();
const LEGACY_VAULT_DIR = path.join(ROOT_DIR, "PersonalCommandCenter", "99_Config");
const DEFAULT_DATA_FILE = path.join(LEGACY_VAULT_DIR, "meetings.json");
const DEFAULT_DATA_FILES = [
  path.join(ROOT_DIR, "99_Config", "google-calendar-events.json"),
  path.join(ROOT_DIR, "99_Config", "meetings.json"),
  DEFAULT_DATA_FILE,
];

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function loadMeetings(file = DEFAULT_DATA_FILE) {
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

function meetingKey(meeting) {
  const titleNorm = String(meeting.title || "").toLowerCase().trim().replace(/\s+/g, " ");
  return [
    meeting.date || "",
    meeting.start_time || "",
    meeting.end_time || "",
    titleNorm,
    // Include the source calendar so two genuinely distinct events from
    // different accounts (e.g. two employers both showing generic "Busy"
    // blocks at the same time) are never collapsed into one.
    meeting.calendar || "",
  ].join("|");
}

/**
 * One list from the Google and Outlook caches, on the wall clock of `timezone`.
 * Each cache says which zone its times are in, so changing the setting (or
 * travelling) moves every meeting at once, without waiting for the next sync.
 */
function mergeMeetingSources(sources, timezone = userTimezone()) {
  const meetings = [];
  const seen = new Set();
  for (const source of sources.filter(Boolean)) {
    for (const cached of source.meetings || []) {
      const meeting = rezoneMeeting(cached, source.timezone || timezone, timezone);
      const key = meetingKey(meeting);
      if (seen.has(key)) continue;
      seen.add(key);
      meetings.push(meeting);
    }
  }
  meetings.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) || String(a.start_time || "").localeCompare(String(b.start_time || "")));
  return { timezone, meetings };
}

function loadDefaultMeetings(files = DEFAULT_DATA_FILES) {
  const sources = files.map(loadMeetings).filter(Boolean);
  if (!sources.length) return null;
  return mergeMeetingSources(sources);
}

function currentDateStr(dateArg, timezone) {
  const date = dateArg ? new Date(`${dateArg}T12:00:00Z`) : new Date();
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone || userTimezone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(date);
}

function isCalendarQuery(question) {
  const query = normalizeText(question);
  return query.includes("reuniao")
    || query.includes("reunioes")
    || query.includes("agenda")
    || query.includes("compromisso")
    || query.includes("compromissos")
    || query.includes("meeting")
    || query.includes("meetings")
    || query.includes("calendario");
}

function answerCalendarQuestion(question, options = {}) {
  const cached = options.file ? loadMeetings(options.file) : null;
  const data = options.file ? (cached && mergeMeetingSources([cached])) : loadDefaultMeetings(options.files);
  if (!data) {
    return "Agenda: sem reuniões hoje ou arquivo de agenda não configurado.";
  }

  const query = normalizeText(question);
  const timezone = data.timezone || options.timezone || userTimezone();
  const targetDate = currentDateStr(options.date, timezone);

  // Filter meetings for the target date
  let todaysMeetings = (data.meetings || []).filter(
    (meeting) => meeting.date === targetDate
  );

  // If the target date is today, filter out past meetings based on timezone
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const todayStr = `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;
  const timeStr = `${parts.find((p) => p.type === "hour").value}:${parts.find((p) => p.type === "minute").value}`;

  if (targetDate === todayStr) {
    todaysMeetings = todaysMeetings.filter((meeting) => {
      const timeToCompare = meeting.end_time || meeting.start_time;
      if (!timeToCompare) return true;
      return timeToCompare >= timeStr;
    });
  }

  if (todaysMeetings.length === 0) {
    return "Sem reuniões hoje.";
  }

  // Sort meetings by start_time
  todaysMeetings.sort((a, b) => a.start_time.localeCompare(b.start_time));

  // Determine formatting (detailed or list)
  const detailed = query.includes("detalhad") || query.includes("completo") || query.includes("resumo");

  if (detailed) {
    const header = `Reuniões de hoje (${todaysMeetings.length}):`;
    const list = todaysMeetings.map((m) => {
      const time = `${m.start_time} - ${m.end_time}`;
      const desc = m.summary ? ` (${m.summary})` : "";
      return `- ${time}: ${m.title}${desc}`;
    });
    return [header, ...list].join("\n");
  }

  // Compact format (suited for HUD quick display)
  const header = "Reuniões hoje:";
  const list = todaysMeetings.map((m) => `- ${m.start_time}: ${m.title}`);
  return [header, ...list].join("\n");
}

function runCli(argv) {
  const args = argv.slice(2);
  const command = args[0] || "today";
  const date = args.indexOf("--date") >= 0 ? args[args.indexOf("--date") + 1] : null;
  const options = { date };

  if (command === "today" || command === "ask") {
    const question = command === "ask" ? args.slice(1).filter(arg => arg !== "--date" && args[args.indexOf(arg)-1] !== "--date").join(" ") : "hoje";
    console.log(answerCalendarQuestion(question, options));
    return;
  }

  console.log("Usage: calendar_manager.js [today|ask <question>] [--date YYYY-MM-DD]");
}

if (require.main === module) runCli(process.argv);

module.exports = {
  answerCalendarQuestion,
  DEFAULT_DATA_FILE,
  DEFAULT_DATA_FILES,
  isCalendarQuery,
  loadDefaultMeetings,
  loadMeetings,
  mergeMeetingSources,
  currentDateStr,
};

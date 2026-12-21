const fs = require("fs");
const path = require("path");
const { currentDateStr } = require("./calendar_manager");
const { rezoneMeeting, userTimezone } = require("./user_timezone");

/**
 * Meeting Prep Loader — loads contextual notes for the current meeting.
 * Searches the vault for prep notes matching the meeting title or subject.
 * Falls back to calendar context when no dedicated prep note exists.
 */

function vaultPath() {
  return require("./runtime_paths").vaultRoot();
}

function loadMeetings() {
  const meetingsFile = path.join(vaultPath(), "PersonalCommandCenter", "99_Config", "meetings.json");
  if (!fs.existsSync(meetingsFile)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(meetingsFile, "utf8"));
    const zone = userTimezone();
    return (Array.isArray(data) ? data : (data.meetings || [])).map((meeting) => rezoneMeeting(meeting, data.timezone || zone, zone));
  } catch (e) {
    return [];
  }
}

function normalize(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findPrepNotes(meetingTitle) {
  const root = vaultPath();
  const normalizedTitle = normalize(meetingTitle);
  const words = normalizedTitle.split(" ").filter(w => w.length > 3);
  
  const candidates = [];
  const searchDirs = ["20_Trabalho", "00_Inbox", "30_Projetos"];
  
  for (const dir of searchDirs) {
    const dirPath = path.join(root, dir);
    if (!fs.existsSync(dirPath)) continue;
    
    const walkDir = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".")) continue;
          walkDir(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          const name = normalize(entry.name);
          // Check if the note filename matches any key words from the meeting title
          let score = 0;
          for (const word of words) {
            if (name.includes(word)) score += 1;
          }
          // Also check for explicit "prep" or "reuniao" markers
          if (name.includes("prep") || name.includes("reuniao") || name.includes("meeting")) {
            score += 1;
          }
          if (score > 0) {
            candidates.push({ path: full, score });
          }
        }
      }
    };
    walkDir(dirPath);
  }
  
  // Sort by score descending and return top matches
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 3);
}

function getMeetingContext(meetingTitle) {
  const context = [];
  
  // 1. Load today's calendar events for temporal context
  const meetings = loadMeetings();
  const today = currentDateStr(null);
  const todayMeetings = meetings.filter(m => m.date === today);

  if (todayMeetings.length > 0) {
    context.push("=== Reuniões de Hoje ===");
    for (const m of todayMeetings) {
      context.push(`${m.start_time || ""} — ${m.title || m.summary || "Sem título"}`);
      if (m.summary && m.title) {
        context.push(`  Detalhes: ${m.summary.slice(0, 200)}`);
      }
    }
    context.push("");
  }
  
  // 1.5 Load explicit prep note if it exists
  try {
    const explicitFile = path.join(vaultPath(), "99_Config", "active_prep_note.txt");
    if (fs.existsSync(explicitFile)) {
      const explicitContent = fs.readFileSync(explicitFile, "utf8");
      if (explicitContent.trim()) {
        context.push("=== Notas de Preparação Explícitas ===");
        context.push(explicitContent.trim());
        context.push("");
      }
    }
  } catch (e) {}

  // 2. Search for matching prep notes
  if (meetingTitle) {
    const prepNotes = findPrepNotes(meetingTitle);
    if (prepNotes.length > 0) {
      context.push("=== Notas de Preparação ===");
      for (const note of prepNotes) {
        try {
          const content = fs.readFileSync(note.path, "utf8");
          const basename = path.basename(note.path, ".md");
          // Truncate to 2000 chars to avoid token explosion
          const truncated = content.length > 2000 
            ? content.slice(0, 2000) + "\n... [truncado]"
            : content;
          context.push(`--- ${basename} ---`);
          context.push(truncated);
          context.push("");
        } catch (e) {}
      }
    }
  }
  
  return context.join("\n");
}

module.exports = {
  getMeetingContext,
  findPrepNotes,
  loadMeetings,
};

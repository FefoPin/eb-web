const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { getDefaultConfigService } = require("./config/config_service");
const { ianaTimezone, userTimezone, wallClockToMs, zoneByOffsets } = require("./user_timezone");

const VAULT_DIR = require("./runtime_paths").vaultPath("PersonalCommandCenter", "99_Config");
const TARGET_FILE = path.join(VAULT_DIR, "meetings.json");

function getOutlookUrl() {
  try { return getDefaultConfigService().getSecret("integrations.outlook.calendar_url"); } catch {}
  const isWindows = process.platform === "win32";
  const filename = "outlook-calendar-url";
  const securePaths = [];
  if (isWindows) {
    securePaths.push(path.join(os.homedir(), ".openclaw", filename + ".txt"));
  } else {
    securePaths.push(path.join("/var/lib/even-g2/secure", filename));
    securePaths.push(path.join("/home/even-g2/.openclaw", filename));
  }
  for (const p of securePaths) {
    if (fs.existsSync(p)) {
      try {
        return fs.readFileSync(p, "utf8").trim();
      } catch (e) {}
    }
  }
  return null;
}

function labelFromFilename(filename) {
  // outlook-calendar-url.txt -> "Outlook", outlook-calendar-url-klanik.txt -> "Klanik"
  const match = filename.match(/^outlook-calendar-url(?:-([a-z0-9_-]+))?\.txt$/i);
  const slug = match?.[1];
  if (!slug) return "Outlook";
  return slug.split(/[-_]/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(" ");
}

// Supports MULTIPLE Outlook/Office365 calendars (e.g. one per employer) at once.
// Each is a separate ICS "publish calendar" subscription link, one per secure file
// named outlook-calendar-url.txt (primary/back-compat) or
// outlook-calendar-url-<name>.txt (additional accounts, e.g. -klanik). All matching
// files in the first secure dir that has any are read; results are deduped by URL.
function getOutlookSources({ secureDirs, envUrl, envLabel } = {}) {
  const sources = [];
  let resolvedEnvUrl = envUrl;
  let resolvedEnvLabel = envLabel;
  if (envUrl === undefined) {
    try {
      const service = getDefaultConfigService();
      resolvedEnvUrl = service.getSecret("integrations.outlook.calendar_url");
      if (envLabel === undefined) resolvedEnvLabel = service.get("integrations.outlook.label", "Outlook");
    } catch {
      resolvedEnvUrl = process.env.OUTLOOK_CALENDAR_URL;
    }
  }
  if (resolvedEnvUrl?.trim()) {
    const label = (resolvedEnvLabel !== undefined ? resolvedEnvLabel : process.env.OUTLOOK_CALENDAR_LABEL)?.trim() || "Outlook";
    sources.push({ label, url: resolvedEnvUrl.trim() });
  }
  const isWindows = process.platform === "win32";
  const dirs = secureDirs || (isWindows
    ? [path.join(os.homedir(), ".openclaw")]
    : [path.join("/var/lib/even-g2/secure"), path.join("/home/even-g2/.openclaw")]);
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => /^outlook-calendar-url(-[a-z0-9_-]+)?\.txt$/i.test(f)).sort();
    } catch {
      continue;
    }
    if (!files.length) continue;
    for (const file of files) {
      try {
        const url = fs.readFileSync(path.join(dir, file), "utf8").trim();
        if (url) sources.push({ label: labelFromFilename(file), url });
      } catch {}
    }
    break; // first secure dir that has any matching file wins (mirrors old single-URL lookup order)
  }
  const seen = new Set();
  return sources.filter((s) => (seen.has(s.url) ? false : (seen.add(s.url), true)));
}

// Both Office365 and Outlook.com "publish calendar" ICS links redirect at
// least once (typically to a signed blob-storage URL) before serving actual
// ICS content, so a plain https.get() that doesn't follow redirects always
// failed with "HTTP 302" and never actually fetched a calendar.
function fetchUrl(urlStr, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    // Some ICS hosts (Microsoft's blob-storage redirect target included) reject
    // requests with no User-Agent / an empty Expect handling with 417/403.
    // A plain browser-like UA and an explicit empty Expect avoid both.
    https.get(urlStr, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; EvenBrainCalendarSync/1.0)", Expect: "" },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); // drain so the socket can be reused
        if (redirectsLeft <= 0) return reject(new Error("Failed to fetch ICS: too many redirects"));
        const nextUrl = new URL(res.headers.location, urlStr).toString();
        return resolve(fetchUrl(nextUrl, redirectsLeft - 1));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return reject(new Error(`Failed to fetch ICS: HTTP ${res.statusCode}`));
      }
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve(data));
    }).on("error", reject);
  });
}

function unescapeIcsText(text) {
  if (!text) return "";
  return text
    .replace(/\\n/gi, "\n")
    .replace(/\\r/gi, "\r")
    .replace(/\\t/gi, "\t")
    .replace(/\\(.)/g, "$1");
}

/**
 * Zones the file defines itself ("Customized Time Zone"): minutes ahead of UTC,
 * or, for one with summer time, a real zone that keeps the same hours.
 */
function ownZones(icsText) {
  const zones = {};
  for (const [, block] of icsText.matchAll(/BEGIN:VTIMEZONE([\s\S]*?)END:VTIMEZONE/g)) {
    const name = (block.match(/^TZID:(.+?)\s*$/m) || [])[1];
    if (!name || ianaTimezone(name)) continue;
    // The last definition of each kind is the one in force.
    const part = (kind) => {
      const text = [...block.matchAll(new RegExp(`BEGIN:${kind}([\\s\\S]*?)END:${kind}`, "g"))].pop()?.[1] || "";
      const [, sign, h, m] = text.match(/^TZOFFSETTO:([+-])(\d{2})(\d{2})/m) || [];
      return sign ? { minutes: (sign === "-" ? -1 : 1) * (Number(h) * 60 + Number(m)), month: Number((text.match(/BYMONTH=(\d+)/) || text.match(/^DTSTART[^:]*:\d{4}(\d{2})/m) || [])[1]) } : null;
    };
    const standard = part("STANDARD");
    const daylight = part("DAYLIGHT");
    if (!standard || !daylight || standard.minutes === daylight.minutes) {
      if (standard || daylight) zones[name] = (standard || daylight).minutes;
      continue;
    }
    // South of the equator summer time starts late in the year.
    const south = daylight.month > 6;
    zones[name] = zoneByOffsets(south ? daylight.minutes : standard.minutes, south ? standard.minutes : daylight.minutes) || standard.minutes;
  }
  return zones;
}

function parseIcsDate(propValue, tzid = "", defaultTimezone = "", zones = {}) {
  // Format: 20260621T180000 or 20260621T180000Z
  const match = propValue.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!match) return null;
  const [_, y, m, d, hh, mm, ss, z] = match;
  if (z) {
    return new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
  }
  // "DTSTART;TZID=Romance Standard Time": the hour belongs to THAT zone. Reading
  // it in the computer's own moved every meeting when the laptop travelled.
  const zone = ianaTimezone(tzid) || (typeof zones[tzid] === "string" ? zones[tzid] : "");
  if (!zone && Number.isFinite(zones[tzid])) return new Date(Date.UTC(y, m - 1, d, hh, mm, ss) - zones[tzid] * 60000);
  return new Date(wallClockToMs(`${y}-${m}-${d}`, `${hh}:${mm}`, zone || defaultTimezone || userTimezone()));
}

function formatInTimezone(date, timezone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone || userTimezone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  
  const parts = formatter.formatToParts(date);
  const year = parts.find(p => p.type === 'year').value;
  const month = parts.find(p => p.type === 'month').value;
  const day = parts.find(p => p.type === 'day').value;
  const hour = parts.find(p => p.type === 'hour').value;
  const minute = parts.find(p => p.type === 'minute').value;
  
  return {
    dateStr: `${year}-${month}-${day}`,
    timeStr: `${hour}:${minute}`,
  };
}

function parseIcs(icsText, timezone = userTimezone(), calendarLabel = null) {
  // Unfold lines: ICS wraps long lines by adding a space/tab at start of next line
  const unfolded = icsText.replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);
  const zones = ownZones(unfolded);
  
  const meetings = [];
  let currentEvent = null;
  
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    
    if (trimmed === "BEGIN:VEVENT") {
      currentEvent = {};
      continue;
    }
    
    if (trimmed === "END:VEVENT") {
      if (currentEvent && currentEvent.dtstart && currentEvent.dtend && currentEvent.title) {
        const start = parseIcsDate(currentEvent.dtstart, currentEvent.dtstartZone, timezone, zones);
        const end = parseIcsDate(currentEvent.dtend, currentEvent.dtendZone, timezone, zones);
        
        if (start && end && currentEvent.status !== "CANCELLED") {
          const startFormatted = formatInTimezone(start, timezone);
          const endFormatted = formatInTimezone(end, timezone);
          
          meetings.push({
            date: startFormatted.dateStr,
            start_time: startFormatted.timeStr,
            end_time: endFormatted.timeStr,
            title: currentEvent.title,
            summary: currentEvent.summary || "",
            attendees: currentEvent.attendees || [],
            ...(calendarLabel ? { calendar: calendarLabel } : {}),
          });
        }
      }
      currentEvent = null;
      continue;
    }
    
    if (currentEvent) {
      const colonIndex = trimmed.indexOf(":");
      if (colonIndex < 0) continue;
      
      const propKeyPart = trimmed.slice(0, colonIndex);
      const propVal = trimmed.slice(colonIndex + 1);
      
      // Clean property key (e.g. DTSTART;TZID=Europe/Paris -> DTSTART)
      const cleanKey = propKeyPart.split(";")[0].toUpperCase();
      const tzid = (propKeyPart.match(/;TZID="?([^";]+)"?/i) || [])[1] || "";
      
      if (cleanKey === "DTSTART") {
        currentEvent.dtstart = propVal;
        currentEvent.dtstartZone = tzid;
      } else if (cleanKey === "DTEND") {
        currentEvent.dtend = propVal;
        currentEvent.dtendZone = tzid;
      } else if (cleanKey === "SUMMARY") {
        currentEvent.title = unescapeIcsText(propVal);
      } else if (cleanKey === "DESCRIPTION") {
        currentEvent.summary = unescapeIcsText(propVal).slice(0, 160).replace(/\n/g, " ").trim();
      } else if (cleanKey === "STATUS") {
        currentEvent.status = propVal.toUpperCase();
      }
    }
  }
  
  return meetings;
}

// Returns a structured result (mirrors google_calendar_sync's syncGoogleCalendar
// shape: { synced, meetings, reason, sources }) instead of only setting
// process.exitCode, so callers embedding this as a library (the live server's
// refreshCalendarCache) can react to the outcome instead of just the CLI.
async function sync(options = {}) {
  const sources = getOutlookSources(options);
  if (!sources.length) {
    return { synced: false, reason: "not_configured", meetings: [], sources: [] };
  }

  const targetFile = options.targetFile || TARGET_FILE;

  const timezone = options.timezone || userTimezone();

  // Each account is fetched independently so one broken/expired link (e.g. a
  // revoked ICS subscription) doesn't wipe out the other working calendars.
  const allMeetings = [];
  const sourceResults = [];
  for (const source of sources) {
    console.log(`Fetching Outlook calendar "${source.label}" from ICS...`);
    try {
      const icsContent = await fetchUrl(source.url);
      const parsedMeetings = parseIcs(icsContent, timezone, sources.length > 1 ? source.label : null);
      console.log(`  "${source.label}": parsed ${parsedMeetings.length} meetings.`);
      allMeetings.push(...parsedMeetings);
      sourceResults.push({ label: source.label, ok: true, meetings: parsedMeetings.length });
    } catch (error) {
      console.error(`  "${source.label}" failed: ${error.message}`);
      sourceResults.push({ label: source.label, ok: false, error: error.message });
    }
  }

  const anySucceeded = sourceResults.some((s) => s.ok);
  if (!anySucceeded) {
    return {
      synced: false,
      reason: "all_sources_failed",
      meetings: [],
      sources: sourceResults,
      error: sourceResults.map((s) => `${s.label}: ${s.error}`).join(" | "),
    };
  }

  // Filter meetings: keep meetings from yesterday onwards up to OUTLOOK_SYNC_DAYS_AHEAD days.
  // Default is 60 days so far-future recurring events aren't silently dropped.
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const daysAhead = parseInt(process.env.OUTLOOK_SYNC_DAYS_AHEAD, 10) || 60;
  const limitDate = new Date(today.getTime() + daysAhead * 24 * 60 * 60 * 1000);

  const filtered = allMeetings.filter(m => {
    const mDate = new Date(`${m.date}T12:00:00`);
    return mDate >= new Date(today.getTime() - 24 * 60 * 60 * 1000) && mDate <= limitDate;
  });

  // Sort meetings by date then start_time (stable across calendars once merged)
  filtered.sort((a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time));

  const output = {
    timezone,
    meetings: filtered,
  };

  fs.writeFileSync(targetFile, JSON.stringify(output, null, 2) + "\n", "utf8");
  console.log(`Successfully wrote ${filtered.length} meetings to ${targetFile} (${sources.length} calendar${sources.length > 1 ? "s" : ""}).`);

  // The write above is wholesale, and this task runs every four hours. Without
  // the step below it would reset every meeting to the "Busy" the availability
  // feed carries, four times a day, undoing the real subjects each time. The
  // enrichment therefore belongs HERE rather than on a schedule of its own,
  // where it could only ever race this one.
  //
  // Best-effort by design: no Outlook (a release install, a machine without it)
  // must still leave a synced calendar behind, just an anonymous one.
  const enriched = enrichFromOutlook(targetFile);

  return { synced: true, meetings: filtered, sources: sourceResults, cache_file: targetFile, enriched };
}

function enrichFromOutlook(targetFile) {
  if (String(process.env.G2_SKIP_OUTLOOK_ENRICH || "").trim() === "1") {
    return { ran: false, reason: "disabled" };
  }
  try {
    const { spawnSync } = require("child_process");
    const script = path.join(__dirname, "enrich_meetings_from_outlook.js");
    if (!fs.existsSync(script)) return { ran: false, reason: "tool_absent" };
    const result = spawnSync(process.execPath, [script], {
      cwd: path.join(__dirname, ".."),
      encoding: "utf8",
      timeout: 300000,
    });
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || "").trim().split("\n").pop() || "unknown";
      console.warn(`Calendar enrichment skipped: ${detail}`);
      return { ran: false, reason: "failed", detail };
    }
    const titled = /titles filled\s*:\s*(\d+)/.exec(result.stdout || "");
    const added = /meetings added\s*:\s*(\d+)/.exec(result.stdout || "");
    console.log(`Enriched from Outlook: ${titled ? titled[1] : "?"} title(s) named, ${added ? added[1] : "?"} meeting(s) added.`);
    return { ran: true, titled: titled ? Number(titled[1]) : null, added: added ? Number(added[1]) : null };
  } catch (error) {
    console.warn(`Calendar enrichment skipped: ${error.message}`);
    return { ran: false, reason: "error", detail: error.message };
  }
}

async function runCli() {
  const result = await sync();
  if (!result.synced) {
    console.error(result.reason === "not_configured" ? "Outlook ICS URL not configured." : "Sincronização falhou: nenhuma das agendas Outlook configuradas pôde ser lida.");
    process.exitCode = 1;
  }
}

if (require.main === module) {
  runCli();
}

module.exports = { parseIcs, parseIcsDate, getOutlookUrl, getOutlookSources, labelFromFilename, sync };

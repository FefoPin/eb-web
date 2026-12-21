const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const querystring = require("querystring");
const { getDefaultConfigService } = require("./config/config_service");
const { userTimezone } = require("./user_timezone");

const GOOGLE_API = "www.googleapis.com";
const OAUTH_HOST = "oauth2.googleapis.com";

function repoRoot() {
  return require("./runtime_paths").vaultRoot();
}

function secureFile(name) {
  return path.join(os.homedir(), ".openclaw", name);
}

function fileStatus(file) {
  try {
    if (!fs.existsSync(file)) return { path: file, exists: false, nonEmpty: false, bytes: 0, mtimeMs: null, mtime: null };
    const stat = fs.statSync(file);
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    return {
      path: file,
      exists: true,
      nonEmpty: raw.trim().length > 0,
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      mtime: stat.mtime.toISOString(),
    };
  } catch {
    return { path: file, exists: false, nonEmpty: false, bytes: 0, mtimeMs: null, mtime: null };
  }
}

function readJson(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return value;
}

function credentials(options = {}) {
  const service = options.configService || getDefaultConfigService();
  const pickSecret = (key, id) => Object.prototype.hasOwnProperty.call(options, key)
    ? options[key]
    : service.getSecret(id);
  const clientId = Object.prototype.hasOwnProperty.call(options, "clientId")
    ? options.clientId
    : service.get("integrations.google.clientId", "");
  return {
    accessToken: pickSecret("accessToken", "integrations.google.access_token"),
    refreshToken: pickSecret("refreshToken", "integrations.google.refresh_token"),
    clientId,
    clientSecret: pickSecret("clientSecret", "integrations.google.client_secret"),
  };
}

function cacheFile(root = repoRoot()) {
  return path.join(root, "99_Config", "google-calendar-events.json");
}

function authStateFile(root = repoRoot()) {
  return path.join(root, "99_Config", "google-calendar-auth-state.json");
}

function credentialStatus(root = repoRoot()) {
  return {
    accessToken: fileStatus(secureFile("google-calendar-access-token.txt")),
    refreshToken: fileStatus(secureFile("google-refresh-token.txt")),
    clientId: fileStatus(secureFile("google-client-id.txt")),
    clientSecret: fileStatus(secureFile("google-client-secret.txt")),
    calendarIds: fileStatus(secureFile("google-calendar-ids.txt")),
    cache: fileStatus(cacheFile(root)),
  };
}

function sanitizeGoogleError(error) {
  return String(error?.message || error || "Google Calendar request failed")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [redacted]")
    .slice(0, 1000);
}

function classifyGoogleError(error) {
  const message = sanitizeGoogleError(error);
  if (/invalid_grant|expired or revoked/i.test(message)) return "reauth_required";
  if (/expired|revoked/i.test(message)) return "reauth_required";
  if (error?.statusCode === 401 || /unauthorized|invalid credentials|unauthenticated/i.test(message)) return "expired";
  if (/missing|not configured/i.test(message) || error?.code === "GOOGLE_CALENDAR_MISSING_CREDENTIALS") return "missing_credentials";
  if (/timeout|ENOTFOUND|ECONN|EAI_AGAIN/i.test(message)) return "api_unavailable";
  return "error";
}

function googleAuthState(options = {}) {
  const root = options.root || repoRoot();
  return readJson(authStateFile(root), {
    auth: "UNKNOWN",
    sync: "STALE",
    last_success_at: null,
    last_attempt_at: null,
    last_error: null,
    cache_file: cacheFile(root),
  });
}

function writeGoogleAuthState(patch, options = {}) {
  const root = options.root || repoRoot();
  const previous = googleAuthState({ root });
  const next = {
    ...previous,
    ...patch,
    updated_at: new Date().toISOString(),
    cache_file: cacheFile(root),
  };
  return writeJsonAtomic(authStateFile(root), next);
}

function configuredCalendarIds(options = {}) {
  if (Array.isArray(options.calendarIds) && options.calendarIds.length) return options.calendarIds;
  if (process.env.GOOGLE_CALENDAR_IDS?.trim()) {
    return process.env.GOOGLE_CALENDAR_IDS.split(",").map((item) => item.trim()).filter(Boolean);
  }
  const file = secureFile("google-calendar-ids.txt");
  if (fs.existsSync(file)) {
    const ids = fs.readFileSync(file, "utf8")
      .split(/\r?\n|,/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (ids.length) return ids;
  }
  return ["primary"];
}

function requestJson({ hostname, method = "GET", apiPath, headers = {}, body = null }) {
  const payload = body == null ? null : (typeof body === "string" ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname,
      port: 443,
      path: apiPath,
      method,
      headers: {
        ...headers,
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
      timeout: 30000,
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          if (!data.trim()) return resolve(null);
          try { return resolve(JSON.parse(data)); } catch (error) { return reject(error); }
        }
        const error = new Error(`Google HTTP ${res.statusCode}: ${data}`);
        error.statusCode = res.statusCode;
        reject(error);
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function refreshAccessToken(creds) {
  if (!creds.refreshToken || !creds.clientId || !creds.clientSecret) {
    const error = new Error("Google Calendar credentials not configured");
    error.code = "GOOGLE_CALENDAR_MISSING_CREDENTIALS";
    throw error;
  }
  const body = querystring.stringify({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: "refresh_token",
  });
  const response = await requestJson({
    hostname: OAUTH_HOST,
    method: "POST",
    apiPath: "/token",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response?.access_token) throw new Error("Google OAuth response did not include access_token");
  return response.access_token;
}

function dateWindow(options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const pastDays = options.pastDays == null ? 2 : Number(options.pastDays);
  const futureDays = options.futureDays == null ? 30 : Number(options.futureDays);
  return {
    timeMin: new Date(now.getTime() - pastDays * 86400000).toISOString(),
    timeMax: new Date(now.getTime() + futureDays * 86400000).toISOString(),
  };
}

function formatInTimezone(date, timezone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone || userTimezone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  return {
    date: `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`,
    time: `${parts.find((p) => p.type === "hour").value}:${parts.find((p) => p.type === "minute").value}`,
  };
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function eventDate(value, timezone, fallbackEnd = false) {
  if (value?.dateTime) return formatInTimezone(new Date(value.dateTime), timezone);
  // An all-day event is a day, not an instant: converting it from UTC put it on
  // the day before for everyone west of Greenwich.
  if (value?.date) return { date: value.date, time: fallbackEnd ? "23:59" : "00:00" };
  return { date: "", time: "" };
}

function conferenceLink(event) {
  if (event.hangoutLink) return event.hangoutLink;
  const entryPoints = event.conferenceData?.entryPoints || [];
  const video = entryPoints.find((entry) => entry.entryPointType === "video" && entry.uri);
  return video?.uri || "";
}

function normalizeGoogleEvent(event, calendarId, timezone = userTimezone()) {
  const start = eventDate(event.start, timezone);
  const end = eventDate(event.end, timezone, true);
  return {
    id: `${calendarId}:${event.id}`,
    source: "google",
    calendar_id: calendarId,
    google_calendar_event_id: event.id || "",
    ical_uid: event.iCalUID || "",
    html_link: event.htmlLink || "",
    conference_link: conferenceLink(event),
    date: start.date,
    start_time: start.time,
    end_time: end.time,
    ...(event.start?.date ? { all_day: true } : {}),
    title: event.summary || "(Sem titulo)",
    summary: stripHtml(event.description).slice(0, 300),
    attendees: (event.attendees || []).map((attendee) => attendee.email || attendee.displayName).filter(Boolean),
    creator: event.creator?.email || "",
    organizer: event.organizer?.email || "",
    status: event.status || "",
    updated: event.updated || "",
  };
}

async function listEvents(calendarId, accessToken, options = {}) {
  const timezone = options.timezone || userTimezone();
  const window = dateWindow(options);
  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: String(options.maxResults || 2500),
    timeMin: window.timeMin,
    timeMax: window.timeMax,
    timeZone: timezone,
  });
  if (options.showDeleted) params.set("showDeleted", "true");
  let pageToken = null;
  const items = [];
  do {
    if (pageToken) params.set("pageToken", pageToken);
    const response = await requestJson({
      hostname: GOOGLE_API,
      apiPath: `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    items.push(...(response.items || []));
    pageToken = response.nextPageToken || null;
  } while (pageToken);
  return items.map((event) => normalizeGoogleEvent(event, calendarId, timezone))
    .filter((event) => event.status !== "cancelled" && event.date);
}

async function listCalendars(accessToken) {
  const items = [];
  let pageToken = null;
  do {
    const params = new URLSearchParams({ maxResults: "250" });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await requestJson({
      hostname: GOOGLE_API,
      apiPath: `/calendar/v3/users/me/calendarList?${params.toString()}`,
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    items.push(...(response.items || []));
    pageToken = response.nextPageToken || null;
  } while (pageToken);
  return items
    .filter((cal) => cal.selected !== false && cal.accessRole !== "none")
    .map((cal) => cal.id)
    .filter(Boolean);
}

function writeGoogleCalendarCache(events, options = {}) {
  const root = options.root || repoRoot();
  const file = cacheFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    source: "google-calendar",
    generated_at: new Date().toISOString(),
    timezone: options.timezone || userTimezone(),
    calendar_ids: options.calendarIds || configuredCalendarIds(options),
    meetings: events.sort((a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time)),
  };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { file, payload };
}

function writeAccessToken(token, options = {}) {
  const service = options.configService || getDefaultConfigService();
  service.setSecret("integrations.google.access_token", token);
}

async function refreshAccessTokenOrClassify(creds, options = {}) {
  const root = options.root || repoRoot();
  try {
    const accessToken = await refreshAccessToken(creds);
    writeAccessToken(accessToken, options);
    return { ok: true, accessToken };
  } catch (error) {
    const reason = classifyGoogleError(error);
    const safe = sanitizeGoogleError(error);
    writeGoogleAuthState({
      auth: reason === "reauth_required" ? "REAUTH_REQUIRED" : (reason === "missing_credentials" ? "ERROR" : "EXPIRED"),
      sync: "FAILED",
      last_attempt_at: new Date().toISOString(),
      last_error: safe,
      last_error_reason: reason,
      credentials: credentialStatus(root),
      ...(reason === "reauth_required" ? { reauth_required_since: new Date().toISOString() } : {}),
    }, { root });
    return { ok: false, reason, error: safe };
  }
}

async function syncGoogleCalendar(options = {}) {
  const root = options.root || repoRoot();
  const creds = credentials(options);
  const calendarIds = configuredCalendarIds(options);
  const attemptedAt = new Date().toISOString();
  writeGoogleAuthState({
    auth: "CONNECTED",
    sync: "SYNCING",
    last_attempt_at: attemptedAt,
    last_error: null,
    credentials: credentialStatus(root),
  }, { root });
  if (!creds.accessToken && (!creds.refreshToken || !creds.clientId || !creds.clientSecret)) {
    writeGoogleAuthState({
      auth: "ERROR",
      sync: "FAILED",
      last_attempt_at: attemptedAt,
      last_error: "Google Calendar credentials not configured",
      last_error_reason: "missing_credentials",
      credentials: credentialStatus(root),
    }, { root });
    return {
      synced: false,
      reason: "missing_credentials",
      calendar_ids: calendarIds,
      meetings: [],
      auth: googleAuthState({ root }),
    };
  }
  
  let accessToken = creds.accessToken;
  if (!accessToken) {
    const refreshed = await refreshAccessTokenOrClassify(creds, { root });
    if (!refreshed.ok) {
      return { synced: false, reason: refreshed.reason, calendar_ids: calendarIds, meetings: [], error: refreshed.error, auth: googleAuthState({ root }) };
    }
    accessToken = refreshed.accessToken;
  }

  // If no explicit calendar list is configured, auto-discover all selected
  // calendars on the account via calendarList.list() instead of just "primary".
  let resolvedCalendarIds = calendarIds;
  if (calendarIds.length === 1 && calendarIds[0] === "primary") {
    try {
      const discovered = await listCalendars(accessToken);
      if (discovered.length > 0) {
        console.log(`[Calendar] Auto-descobertos ${discovered.length} calendário(s): ${discovered.join(", ")}`);
        resolvedCalendarIds = discovered;
      }
    } catch (e) {
      console.warn("[Calendar] Auto-descoberta de calendários falhou, usando 'primary':", e.message);
    }
  }

  const events = [];
  try {
    for (const calendarId of resolvedCalendarIds) {
      const calendarEvents = await listEvents(calendarId, accessToken, options);
      events.push(...calendarEvents);
    }
  } catch (error) {
    if (error.statusCode === 401 && creds.refreshToken) {
      console.log("[Calendar] Access token expired (401). Refreshing...");
      const refreshed = await refreshAccessTokenOrClassify(creds, { root });
      if (!refreshed.ok) {
        return { synced: false, reason: refreshed.reason, calendar_ids: resolvedCalendarIds, meetings: [], error: refreshed.error, auth: googleAuthState({ root }) };
      }
      accessToken = refreshed.accessToken;
      events.length = 0; // reset
      try {
        for (const calendarId of resolvedCalendarIds) {
          const calendarEvents = await listEvents(calendarId, accessToken, options);
          events.push(...calendarEvents);
        }
      } catch (retryError) {
        const reason = classifyGoogleError(retryError);
        const safe = sanitizeGoogleError(retryError);
        writeGoogleAuthState({
          auth: reason === "reauth_required" ? "REAUTH_REQUIRED" : "ERROR",
          sync: "FAILED",
          last_attempt_at: attemptedAt,
          last_error: safe,
          last_error_reason: reason,
        }, { root });
        return { synced: false, reason, calendar_ids: resolvedCalendarIds, meetings: [], error: safe, auth: googleAuthState({ root }) };
      }
    } else {
      const reason = classifyGoogleError(error);
      const safe = sanitizeGoogleError(error);
      writeGoogleAuthState({
        auth: reason === "reauth_required" ? "REAUTH_REQUIRED" : "ERROR",
        sync: "FAILED",
        last_attempt_at: attemptedAt,
        last_error: safe,
        last_error_reason: reason,
      }, { root });
      return { synced: false, reason, calendar_ids: resolvedCalendarIds, meetings: [], error: safe, auth: googleAuthState({ root }) };
    }
  }

  const written = options.write === false
    ? null
    : writeGoogleCalendarCache(events, { ...options, root, calendarIds: resolvedCalendarIds });
  writeGoogleAuthState({
    auth: "CONNECTED",
    sync: "FRESH",
    last_success_at: new Date().toISOString(),
    last_attempt_at: attemptedAt,
    last_error: null,
    last_error_reason: null,
    calendar_ids: resolvedCalendarIds,
    cached_meetings: events.length,
    credentials: credentialStatus(root),
    reauth_required_since: null,
  }, { root });
  return {
    synced: true,
    calendar_ids: resolvedCalendarIds,
    meetings: events,
    cache_file: written?.file || null,
    auth: googleAuthState({ root }),
  };
}

async function runCli(argv) {
  const command = argv[2] || "sync";
  if (command === "sync") {
    console.log(JSON.stringify(await syncGoogleCalendar(), null, 2));
    return;
  }
  console.error("Usage: google_calendar_sync.js sync");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv).catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = {
  authStateFile,
  cacheFile,
  classifyGoogleError,
  configuredCalendarIds,
  credentials,
  credentialStatus,
  dateWindow,
  googleAuthState,
  listEvents,
  normalizeGoogleEvent,
  refreshAccessToken,
  sanitizeGoogleError,
  syncGoogleCalendar,
  writeGoogleAuthState,
  writeGoogleCalendarCache,
};

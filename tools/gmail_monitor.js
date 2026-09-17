const https = require("https");
const { getDefaultConfigService } = require("./config/config_service");
const { createAction, listActions } = require("./actions_manager");
const { credentials, refreshAccessToken } = require("./google_calendar_sync");

const GMAIL_HOST = "gmail.googleapis.com";

function requestJson({ hostname, method = "GET", apiPath, headers = {}, body = null }) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname,
      port: 443,
      path: apiPath,
      method,
      headers: {
        ...headers,
        ...(payload ? {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        } : {}),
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
        const error = new Error(`Gmail HTTP ${res.statusCode}: ${data}`);
        error.statusCode = res.statusCode;
        reject(error);
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function writeAccessToken(token, options = {}) {
  (options.configService || getDefaultConfigService()).setSecret("integrations.google.access_token", token);
}

async function gmailAccessToken(options = {}) {
  const creds = credentials(options);
  if (creds.accessToken) return creds.accessToken;
  if (!creds.refreshToken || !creds.clientId || !creds.clientSecret) {
    const error = new Error("Gmail credentials not configured");
    error.code = "GMAIL_MISSING_CREDENTIALS";
    throw error;
  }
  const token = await refreshAccessToken(creds);
  writeAccessToken(token, options);
  return token;
}

async function listGmailMessages(query, options = {}) {
  const token = await gmailAccessToken(options);
  const params = new URLSearchParams({
    q: query,
    maxResults: String(options.maxResults || 20),
  });
  const response = await requestJson({
    hostname: GMAIL_HOST,
    apiPath: `/gmail/v1/users/me/messages?${params.toString()}`,
    headers: { Authorization: `Bearer ${token}` },
  });
  return response?.messages || [];
}

async function getGmailMessageMetadata(id, options = {}) {
  const token = await gmailAccessToken(options);
  const params = new URLSearchParams({
    format: "metadata",
    metadataHeaders: "Subject",
  });
  params.append("metadataHeaders", "From");
  params.append("metadataHeaders", "Date");
  const response = await requestJson({
    hostname: GMAIL_HOST,
    apiPath: `/gmail/v1/users/me/messages/${encodeURIComponent(id)}?${params.toString()}`,
    headers: { Authorization: `Bearer ${token}` },
  });
  return normalizeGmailMessage(response);
}

function headerValue(message, name) {
  const header = (message.payload?.headers || []).find((item) => item.name?.toLowerCase() === name.toLowerCase());
  return header?.value || "";
}

function normalizeGmailMessage(message) {
  return {
    id: message.id,
    threadId: message.threadId || "",
    snippet: message.snippet || "",
    subject: headerValue(message, "Subject"),
    from: headerValue(message, "From"),
    date: headerValue(message, "Date"),
  };
}

function isCloudflareLimitAlert(message) {
  const text = `${message.from} ${message.subject} ${message.snippet}`.toLowerCase();
  return text.includes("cloudflare")
    && (text.includes("durable objects") || text.includes("daily operation limit") || text.includes("limit exceeded"));
}

function actionExistsForMessage(message, options = {}) {
  return listActions(options).some((action) => action.metadata.source === "gmail" && action.metadata.source_id === message.id);
}

function createActionForCloudflareAlert(message, options = {}) {
  if (actionExistsForMessage(message, options)) {
    return { created: false, reason: "duplicate", message };
  }
  const action = createAction({
    title: `Investigar Cloudflare: ${message.subject || "alerta de limite"}`,
    source: "gmail",
    source_id: message.id,
    project: "Even G2",
    priority: "high",
    tags: ["gmail", "cloudflare", "infra"],
    notes: [
      `Email Gmail: ${message.id}`,
      `Thread: ${message.threadId || ""}`,
      `From: ${message.from || ""}`,
      `Date: ${message.date || ""}`,
      "",
      message.snippet || "",
      "",
      "Hipotese atual: Durable Objects mantidos acordados por WebSocket sem hibernation ou long-polling persistente.",
    ].join("\n"),
  }, options);
  return { created: true, action, message };
}

async function syncGmailCloudflareAlerts(options = {}) {
  const query = options.query || 'from:noreply@notify.cloudflare.com newer_than:14d (subject:"Durable Objects" OR subject:"daily operation limit" OR subject:"limit exceeded")';
  let messageRefs;
  try {
    messageRefs = await listGmailMessages(query, options);
  } catch (error) {
    if (error.code === "GMAIL_MISSING_CREDENTIALS") {
      return { synced: false, reason: "missing_credentials", query, messages: [], created: [] };
    }
    if (error.statusCode === 401) {
      try {
        console.log("[Gmail] Access token expired (401). Refreshing...");
        const creds = credentials(options);
        const token = await refreshAccessToken(creds);
        writeAccessToken(token);
        messageRefs = await listGmailMessages(query, { ...options, accessToken: token });
      } catch (retryError) {
        return { synced: false, reason: "error", query, messages: [], created: [], error: retryError.message };
      }
    } else {
      return { synced: false, reason: "error", query, messages: [], created: [], error: error.message };
    }
  }
  const messages = [];
  try {
    const token = options.accessToken || await gmailAccessToken(options);
    for (const ref of messageRefs) {
      messages.push(await getGmailMessageMetadata(ref.id, { ...options, accessToken: token }));
    }
  } catch (error) {
    return { synced: false, reason: "error", query, messages: [], created: [], error: error.message };
  }
  const alerts = messages.filter(isCloudflareLimitAlert);
  const created = alerts.map((message) => createActionForCloudflareAlert(message, options));
  return {
    synced: true,
    query,
    messages,
    alerts,
    created,
  };
}

async function runCli(argv) {
  const command = argv[2] || "cloudflare";
  if (command === "cloudflare") {
    console.log(JSON.stringify(await syncGmailCloudflareAlerts(), null, 2));
    return;
  }
  console.error("Usage: gmail_monitor.js cloudflare");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv).catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = {
  createActionForCloudflareAlert,
  getGmailMessageMetadata,
  gmailAccessToken,
  isCloudflareLimitAlert,
  listGmailMessages,
  normalizeGmailMessage,
  syncGmailCloudflareAlerts,
};

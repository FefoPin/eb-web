"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { AI_PRESETS, SECRET_DEFINITIONS, deepMerge, defaultConfig } = require("./schema");

function readText(file) {
  try { return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim(); } catch { return ""; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

function parseEnvFile(file) {
  const values = {};
  const text = readText(file);
  if (!text) return values;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values[match[1]] = value;
  }
  return values;
}

function nested(object, dottedPath) {
  return String(dottedPath).split(".").reduce((value, key) => value && value[key], object);
}

function equalJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

class LegacyAdapter {
  constructor(options = {}) {
    this.projectRoot = path.resolve(options.projectRoot || path.join(__dirname, "..", ".."));
    this.homeDirectory = path.resolve(options.homeDirectory || os.homedir());
    this.openClawDirectory = path.join(this.homeDirectory, ".openclaw");
    this.env = options.env || process.env;
    this.disabled = this.env.EVEN_BRAIN_NO_LEGACY === "1";
    this.mobileEnv = this.disabled ? {} : parseEnvFile(path.join(this.projectRoot, "tools", "meeting-hub-app", ".env"));
    this.openClaw = this.disabled ? {} : readJson(path.join(this.openClawDirectory, "openclaw.json")) || {};
    this.captureConfig = this.disabled ? null : this._captureConfig();
    this._secretCache = new Map();
  }

  _captureConfig() {
    const candidates = [
      path.join(this.openClawDirectory, "conversation-ingestion.local.json"),
      path.join(this.projectRoot, "config", "conversation-ingestion.local.json"),
    ];
    for (const file of candidates) {
      const value = readJson(file);
      if (value) return { value, source: path.basename(file), local: true };
    }
    // The legacy capture server treated the example as an effective fallback.
    // Preserve that only when this is clearly an existing installation.
    const hasCaptureState = ["ChatGPT", "Claude"].some((provider) => fs.existsSync(path.join(this.projectRoot, "90_Imports", provider)));
    const example = path.join(this.projectRoot, "config", "conversation-ingestion.example.json");
    return hasCaptureState && readJson(example) ? { value: readJson(example), source: path.basename(example), local: false } : null;
  }

  _firstText(files) {
    for (const file of files) {
      const value = readText(file);
      if (value) return { value, source: path.basename(file) };
    }
    return null;
  }

  _firstEnv(names) {
    for (const name of names || []) {
      const value = this.env[name] ?? this.mobileEnv[name];
      if (typeof value === "string" && value.trim()) return { value: value.trim(), source: `environment:${name}` };
    }
    return null;
  }

  _nestedSecret(id) {
    const paths = {
      "transcription.soniox.api_key": ["plugins.entries.ocuclaw.config.sonioxApiKey"],
      "transcription.deepgram.api_key": ["plugins.entries.deepgram.config.apiKey", "plugins.entries.ocuclaw.config.deepgramApiKey"],
      "ai.openai.api_key": ["plugins.entries.openai.config.apiKey", "plugins.entries.ocuclaw.config.openaiApiKey"],
      "agents.even_brain.token": ["plugins.entries.ocuclaw.config.evenAiToken", "models.providers.g2-static.apiKey"],
      "relay.ocuclaw.token": ["plugins.entries.ocuclaw.config.relayToken"],
      "openclaw.gateway.token": ["gateway.auth.token"],
    }[id] || [];
    for (const key of paths) {
      const value = nested(this.openClaw, key);
      if (typeof value === "string" && value.trim()) return { value: value.trim(), source: `openclaw:${key}` };
    }
    return null;
  }

  secretValue(id) {
    if (this.disabled) return null;
    if (this._secretCache.has(id)) return this._secretCache.get(id);
    const definition = SECRET_DEFINITIONS[id];
    if (!definition) return null;
    let found = this._firstEnv(definition.env);
    if (!found && definition.files?.length) {
      found = this._firstText(definition.files.map((name) => path.join(this.openClawDirectory, name)));
    }
    if (!found) found = this._nestedSecret(id);
    if (!found && id === "capture.shared_token") {
      const value = this.captureConfig?.value?.conversation_ingestion?.capture?.token;
      if (typeof value === "string" && value && !/^REPLACE_/i.test(value)) found = { value, source: `legacy:${this.captureConfig.source}` };
    }
    this._secretCache.set(id, found || null);
    return found || null;
  }

  secretStatuses() {
    return Object.keys(SECRET_DEFINITIONS).map((id) => {
      const found = this.secretValue(id);
      return { id, configured: Boolean(found), source: found?.source || null };
    });
  }

  discoverSettings() {
    let config = defaultConfig();
    if (this.disabled) return { config, sources: [], legacyDetected: false };
    const sources = [];
    const mark = (source) => { if (source && !sources.includes(source)) sources.push(source); };

    const localConfigFile = this.env.EVEN_BRAIN_CONFIG || path.join(this.openClawDirectory, "even-brain.local.json");
    const local = readJson(localConfigFile);
    if (local?.services?.provider) {
      config.server.host = String(local.services.provider.host || config.server.host);
      config.server.port = Number(local.services.provider.port || config.server.port);
      config.devices.iphone.localBaseUrl = `http://${config.server.host}:${config.server.port}/v1`;
      mark(path.basename(localConfigFile));
    }
    if (local?.services?.notebooklm) {
      const host = String(local.services.notebooklm.host || "127.0.0.1");
      const port = Number(local.services.notebooklm.port || 4810);
      config.integrations.notebooklm.bridgeUrl = `http://${host}:${port}`;
      mark(path.basename(localConfigFile));
    }

    const vaultPointer = path.join(this.openClawDirectory, "even-knowledge-vault-path.txt");
    const envVault = String(this.env.G2_KNOWLEDGE_VAULT || "").trim();
    const pointedVault = readText(vaultPointer);
    const looksLikeCurrentVault = fs.existsSync(path.join(this.projectRoot, "99_Config")) && fs.existsSync(path.join(this.projectRoot, "tools"));
    config.storage.vaultPath = envVault || pointedVault || (looksLikeCurrentVault ? this.projectRoot : "");
    config.integrations.obsidian.enabled = Boolean(config.storage.vaultPath);
    if (envVault) mark("environment:G2_KNOWLEDGE_VAULT");
    else if (pointedVault) mark(path.basename(vaultPointer));
    else if (looksLikeCurrentVault) mark("project-root-vault");

    // Not google-calendar-events.json: older versions wrote "Europe/Paris" in it
    // for everyone, wherever they were.
    const meetingFiles = [
      path.join(this.projectRoot, "99_Config", "meetings.json"),
      path.join(this.projectRoot, "PersonalCommandCenter", "99_Config", "meetings.json"),
    ];
    const envTimezone = String(this.env.G2_MEETING_TIMEZONE || "").trim();
    let calendarTimezone = "";
    for (const file of meetingFiles) {
      const data = readJson(file);
      if (data?.timezone) { calendarTimezone = data.timezone; mark(path.basename(file)); break; }
    }
    const ingestionTimezone = this.captureConfig?.value?.conversation_ingestion?.timezone || "";
    config.profile.timezone = envTimezone || calendarTimezone || ingestionTimezone || config.profile.timezone;
    if (envTimezone) mark("environment:G2_MEETING_TIMEZONE");

    const ui = readJson(path.join(this.projectRoot, "99_Config", "even-brain-ui-settings.json"));
    if (ui?.language && ["en", "fr", "pt"].includes(ui.language)) {
      config.profile.language = ui.language;
      mark("even-brain-ui-settings.json");
    }

    const ai = readJson(path.join(this.projectRoot, "99_Config", "even-ai-config.json"))?.even_ai;
    if (ai) {
      config.ai.enabled = ai.enabled !== false;
      const roles = {
        generalFast: ai.fast_model || {},
        generalStrong: ai.complex_model || {},
        ...AI_PRESETS.balanced.roles,
      };
      const qa = readJson(path.join(this.projectRoot, "99_Config", "qa-copilot.json")) || {};
      const interview = readJson(path.join(this.projectRoot, "99_Config", "interview-copilot.json")) || {};
      if (qa.models) roles.meetingQa = { tier: "adaptive", ...qa.models };
      if (interview.models) {
        roles.interviewPrimary = interview.models.primary || roles.interviewPrimary;
        roles.interviewSecondary = interview.models.secondary || roles.interviewSecondary;
        roles.interviewTertiary = interview.models.tertiary || roles.interviewTertiary;
      }
      const balancedMatches = equalJson(ai.fast_model || {}, AI_PRESETS.balanced.roles.generalFast)
        && equalJson(ai.complex_model || {}, AI_PRESETS.balanced.roles.generalStrong)
        && (!qa.models || equalJson(qa.models, {
          fast: AI_PRESETS.balanced.roles.meetingQa.fast,
          complex: AI_PRESETS.balanced.roles.meetingQa.complex,
          glm: AI_PRESETS.balanced.roles.meetingQa.glm,
        }))
        && (!interview.models || (equalJson(interview.models.primary || {}, AI_PRESETS.balanced.roles.interviewPrimary)
          && equalJson(interview.models.secondary || {}, AI_PRESETS.balanced.roles.interviewSecondary)
          && equalJson(interview.models.tertiary || {}, AI_PRESETS.balanced.roles.interviewTertiary)));
      config.ai.preset = balancedMatches ? "balanced" : "advanced";
      if (!balancedMatches) config.ai.advanced.roles = roles;
      if (Array.isArray(ai.source_priority)) config.advanced.legacyAiSourcePriority = [...ai.source_priority];
      mark("even-ai-config.json");
    }

    const sttProviders = String(this.env.G2_STREAMING_STT_PROVIDERS || "").split(",").map((item) => item.trim()).filter(Boolean);
    if (sttProviders.length) {
      config.transcription.providerPriority = sttProviders;
      mark("environment:G2_STREAMING_STT_PROVIDERS");
    }
    const sttModels = {
      soniox: this.env.SONIOX_STT_MODEL || this.env.G2_SONIOX_STT_MODEL,
      deepgram: this.env.DEEPGRAM_STT_MODEL || this.env.G2_DEEPGRAM_STT_MODEL,
      openaiRealtime: this.env.OPENAI_REALTIME_TRANSCRIBE_MODEL || this.env.G2_OPENAI_REALTIME_TRANSCRIBE_MODEL,
      openaiBatch: this.env.OPENAI_TRANSCRIBE_MODEL || this.env.G2_OPENAI_TRANSCRIBE_MODEL,
    };
    if (Object.values(sttModels).some(Boolean)) config.transcription.advanced.models = Object.fromEntries(Object.entries(sttModels).filter(([, value]) => value));

    const ingestion = this.captureConfig?.value?.conversation_ingestion;
    if (ingestion) {
      config.integrations.chatgpt.enabled = ingestion.enabled !== false && ingestion.providers?.chatgpt?.enabled !== false;
      config.integrations.claude.enabled = ingestion.enabled !== false && ingestion.providers?.claude?.enabled !== false;
      config.integrations.chatgpt.initialBackfillFrom = ingestion.initial_backfill_from || null;
      config.integrations.claude.initialBackfillFrom = ingestion.initial_backfill_from || null;
      config.integrations.capture.host = ingestion.capture?.host || config.integrations.capture.host;
      config.integrations.capture.port = Number(ingestion.capture?.port || config.integrations.capture.port);
      config.features.conversationIngestion = ingestion.enabled !== false;
      mark(this.captureConfig.source);
    }

    const mobileHttp = this.mobileEnv.VITE_PROVIDER_HTTP_URL;
    const mobileWs = this.mobileEnv.VITE_PROVIDER_WS_URL;
    if (mobileHttp || mobileWs) {
      config.devices.g2.enabled = true;
      config.devices.iphone.enabled = true;
      if (mobileHttp) config.devices.iphone.remoteBaseUrl = mobileHttp.replace(/\/api\/?$/, "");
      if (mobileWs) config.devices.g2.relayUrl = mobileWs;
      mark("meeting-hub-app/.env");
    }

    const display = readJson(path.join(this.projectRoot, "99_Config", "even-brain-display-settings.json"));
    if (display) {
      config.devices.g2.display.answerLength = display.answer_length || config.devices.g2.display.answerLength;
      config.devices.g2.display.statusIndicators = display.status_indicators !== false;
      mark("even-brain-display-settings.json");
    }

    const workoutExists = fs.existsSync(path.join(this.projectRoot, "PersonalCommandCenter", "02_Workouts"));
    if (workoutExists) {
      config.profile.workoutProfile = "primary";
      config.features.workout = true;
      mark("legacy-workout-profile");
    }

    const googleClientId = this._firstEnv(["GOOGLE_CLIENT_ID"]) || this._firstText([path.join(this.openClawDirectory, "google-client-id.txt")]);
    if (googleClientId) { config.integrations.google.clientId = googleClientId.value; mark(googleClientId.source); }
    config.integrations.google.calendarIds = String(this.env.GOOGLE_CALENDAR_IDS || "primary").split(",").map((item) => item.trim()).filter(Boolean);
    config.integrations.google.enabled = Boolean(this.secretValue("integrations.google.access_token") || this.secretValue("integrations.google.refresh_token"));
    config.integrations.outlook.enabled = Boolean(this.secretValue("integrations.outlook.calendar_url"));
    config.integrations.todoist.enabled = Boolean(this.secretValue("integrations.todoist.api_token"));
    config.integrations.notebooklm.enabled = fs.existsSync(path.join(this.projectRoot, ".venv")) || fs.existsSync(path.join(this.homeDirectory, ".notebooklm"));
    config.integrations.businessWorkspace.enabled = Boolean(this.secretValue("integrations.jira.api_token") || this.secretValue("integrations.confluence.api_token"));

    const atlassianSite = String(this.env.ATLASSIAN_SITE_URL || "").trim();
    config.integrations.businessWorkspace.jiraBaseUrl = String(this.env.JIRA_BASE_URL || atlassianSite).trim();
    const atlassianEmailFile = this._firstText([
      path.join(this.openClawDirectory, "jira-email.txt"),
      path.join(this.openClawDirectory, "atlassian-email.txt"),
    ]);
    config.integrations.businessWorkspace.jiraEmail = String(this.env.JIRA_EMAIL || this.env.ATLASSIAN_EMAIL || atlassianEmailFile?.value || "").trim();
    config.integrations.businessWorkspace.confluenceBaseUrl = String(this.env.CONFLUENCE_BASE_URL || atlassianSite).trim();
    const confluenceEmailFile = this._firstText([
      path.join(this.openClawDirectory, "confluence-email.txt"),
      path.join(this.openClawDirectory, "atlassian-email.txt"),
    ]);
    config.integrations.businessWorkspace.confluenceEmail = String(this.env.CONFLUENCE_EMAIL || this.env.ATLASSIAN_EMAIL || confluenceEmailFile?.value || "").trim();
    if (config.integrations.businessWorkspace.jiraBaseUrl || config.integrations.businessWorkspace.confluenceBaseUrl) mark("environment:Atlassian");

    if (this.env.OUTLOOK_CALENDAR_LABEL) config.integrations.outlook.label = this.env.OUTLOOK_CALENDAR_LABEL;
    if (Number(this.env.OUTLOOK_SYNC_DAYS_AHEAD)) config.integrations.outlook.daysAhead = Number(this.env.OUTLOOK_SYNC_DAYS_AHEAD);

    return { config: deepMerge(defaultConfig(), config), sources, legacyDetected: sources.length > 0 };
  }
}

module.exports = { LegacyAdapter, nested, parseEnvFile, readJson, readText };

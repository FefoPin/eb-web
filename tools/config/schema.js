"use strict";

const CONFIG_VERSION = 1;
const AI_PRESET_IDS = Object.freeze(["fast", "balanced", "best_quality", "advanced"]);
const UI_LANGUAGES = Object.freeze(["en", "fr", "pt"]);
const SUPPORTED_LANGUAGES = Object.freeze(["en", "fr", "pt-BR"]);
const STT_PROVIDERS = Object.freeze(["soniox", "deepgram", "openai-realtime", "groq", "openai"]);

const BALANCED_QA_MODELS = Object.freeze({
  fast: { anthropic: "claude-haiku-4-5-20251001", openai: "gpt-5.6-luna", gemini: "gemini-3.1-flash-lite" },
  complex: { anthropic: "claude-sonnet-5", openai: "gpt-5.6-terra", gemini: "gemini-3.5-flash" },
  glm: { enabled_after_probe: true, configured_model: "glm-5.2" },
});

const BALANCED_ROLES = Object.freeze({
  generalFast: { glm: "glm-5.2", anthropic: "claude-haiku-4-5-20251001", openai: "gpt-4o-mini", gemini: "gemini-3.1-flash-lite" },
  generalStrong: { anthropic: "claude-sonnet-5", openai: "gpt-4o", gemini: "gemini-3.5-flash" },
  meetingQa: { tier: "adaptive", ...BALANCED_QA_MODELS },
  meetingSummary: { tier: "adaptive" },
  meetingTitle: { tier: "fast" },
  interviewPrimary: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
  // Measured 2026-09-30 for a two-sentence answer: gpt-5.6-luna median 1.9 s,
  // gemini-3.1-flash-lite 3.1 s. A tier with no key is skipped instantly, so a
  // Gemini-only install still reaches Gemini without waiting.
  interviewSecondary: { provider: "openai", model: "gpt-5.6-luna" },
  interviewTertiary: { provider: "gemini", model: "gemini-3.1-flash-lite" },
});

const AI_PRESETS = Object.freeze({
  fast: {
    label: "Fast",
    description: "Lowest latency and cost using the existing fast model tier.",
    providerPriority: ["glm", "anthropic", "openai", "gemini"],
    roles: {
      ...BALANCED_ROLES,
      generalStrong: BALANCED_ROLES.generalFast,
      meetingQa: { tier: "fast", fast: BALANCED_QA_MODELS.fast, complex: BALANCED_QA_MODELS.fast, glm: BALANCED_QA_MODELS.glm },
      meetingSummary: { tier: "fast" },
    },
  },
  balanced: {
    label: "Balanced",
    description: "The current known-good provider order and adaptive quality split.",
    providerPriority: ["glm", "anthropic", "openai", "gemini"],
    roles: BALANCED_ROLES,
  },
  best_quality: {
    label: "Best Quality",
    description: "Uses the existing strong tier for answer-heavy roles.",
    providerPriority: ["anthropic", "openai", "gemini", "glm"],
    roles: {
      ...BALANCED_ROLES,
      generalFast: BALANCED_ROLES.generalStrong,
      meetingQa: { tier: "strong", fast: BALANCED_QA_MODELS.complex, complex: BALANCED_QA_MODELS.complex, glm: BALANCED_QA_MODELS.glm },
      meetingSummary: { tier: "strong" },
    },
  },
  advanced: {
    label: "Advanced",
    description: "Uses explicit provider and model overrides.",
    providerPriority: ["glm", "anthropic", "openai", "gemini"],
    roles: BALANCED_ROLES,
  },
});

const SECRET_DEFINITIONS = Object.freeze({
  "ai.openai.api_key": { label: "OpenAI", group: "AI providers", env: ["OPENAI_API_KEY"], files: ["openai-api-key.txt"] },
  "ai.anthropic.api_key": { label: "Anthropic", group: "AI providers", env: ["ANTHROPIC_API_KEY", "ANTHROPC_API_KEY"], files: ["anthropic-api-key.txt", "claude-api-key.txt", "calude-api-key.txt"] },
  "ai.gemini.api_key": { label: "Gemini", group: "AI providers", env: ["GEMINI_API_KEY"], files: ["gemini-api-key.txt"] },
  "ai.glm.api_key": { label: "GLM", group: "AI providers", env: ["GLM_API_KEY"], files: ["glm-api-key.txt"] },
  "ai.groq.api_key": { label: "Groq", group: "AI providers", env: ["GROQ_API_KEY"], files: ["groq-api-key.txt"] },
  "transcription.soniox.api_key": { label: "Soniox", group: "Transcription", env: ["SONIOX_API_KEY"], files: ["soniox-api-key.txt"] },
  "transcription.deepgram.api_key": { label: "Deepgram", group: "Transcription", env: ["DEEPGRAM_API_KEY"], files: ["deepgram-api-key.txt"] },
  "integrations.todoist.api_token": { label: "Todoist", group: "Integrations", env: ["TODOIST_API_TOKEN"], files: ["todoist-api-token.txt"] },
  "integrations.notion.api_token": { label: "Notion", group: "Integrations", env: ["NOTION_API_TOKEN"], files: ["notion-api-token.txt"] },
  "integrations.jira.api_token": { label: "Jira", group: "Business", env: ["JIRA_API_TOKEN", "ATLASSIAN_API_TOKEN"], files: ["jira-api-token.txt", "atlassian-api-token.txt"] },
  "integrations.confluence.api_token": { label: "Confluence", group: "Business", env: ["CONFLUENCE_API_TOKEN", "ATLASSIAN_API_TOKEN"], files: ["confluence-api-token.txt", "atlassian-api-token.txt"] },
  "integrations.google.access_token": { label: "Google access token", group: "Google OAuth", env: ["GOOGLE_CALENDAR_ACCESS_TOKEN"], files: ["google-calendar-access-token.txt"] },
  "integrations.google.refresh_token": { label: "Google refresh token", group: "Google OAuth", env: ["GOOGLE_REFRESH_TOKEN"], files: ["google-refresh-token.txt"] },
  "integrations.google.client_secret": { label: "Google client secret", group: "Google OAuth", env: ["GOOGLE_CLIENT_SECRET"], files: ["google-client-secret.txt"] },
  "integrations.outlook.calendar_url": { label: "Outlook private calendar URL", group: "Calendar", env: ["OUTLOOK_CALENDAR_URL"], files: ["outlook-calendar-url.txt"] },
  "capture.shared_token": { label: "Conversation capture", group: "Conversation ingestion", env: ["EVEN_CAPTURE_TOKEN"], files: ["even-capture-token.txt"] },
  "agents.even_brain.token": { label: "Even Brain agent", group: "Agents", env: ["EVEN_BRAIN_AGENT_TOKEN", "G2_AGENT_TOKEN"], files: ["ocuclaw-even-ai-token.txt"] },
  "agents.g2_bridge.token": { label: "G2 bridge", group: "Devices", env: ["G2_BRIDGE_TOKEN"], files: ["g2-openclaw-bridge-token.txt"] },
  "relay.http.client_token": { label: "HTTP relay client", group: "Devices", env: ["VITE_HTTP_RELAY_TOKEN"], files: ["even-brain-http-relay-client-token.txt"], clientCredential: true },
  "relay.http.agent_secret": { label: "HTTP relay agent", group: "Relays", env: ["EVEN_TERMINAL_RELAY_AGENT_SECRET"], files: ["even-brain-http-relay-agent-secret.txt"] },
  "relay.meeting.client_token": { label: "Meeting relay client", group: "Devices", env: ["VITE_MEETING_RELAY_TOKEN"], files: ["meeting-relay-client-token.txt"], clientCredential: true },
  "relay.meeting.agent_secret": { label: "Meeting relay agent", group: "Relays", env: ["G2_MEETING_RELAY_AGENT_SECRET"], files: ["meeting-relay-agent-secret.txt"] },
  "relay.ocuclaw.token": { label: "OcuClaw relay", group: "Relays", env: ["OCUCLAW_RELAY_TOKEN"], files: ["ocuclaw-relay-token.txt"], clientCredential: true },
  "relay.ocuclaw.agent_secret": { label: "OcuClaw relay agent", group: "Relays", env: ["OCUCLAW_RELAY_AGENT_SECRET"], files: ["ocuclaw-relay-agent-secret.txt"] },
  "ngrok.auth_token": { label: "ngrok", group: "Relays", env: ["NGROK_AUTHTOKEN"], files: ["ngrok-authtoken.txt"] },
  "integrations.notebooklm.session": { label: "NotebookLM session", group: "Integrations", env: ["G2_NOTEBOOKLM_SESSION"] },
  "cloudflare.api_token": { label: "Cloudflare", group: "Deployment", env: ["CLOUDFLARE_API_TOKEN"] },
  "github.token": { label: "GitHub", group: "Deployment", env: ["GITHUB_TOKEN", "GH_TOKEN"] },
  "openclaw.gateway.token": { label: "OpenClaw gateway", group: "Agents", env: ["OPENCLAW_GATEWAY_TOKEN"] },
});

function systemTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

function defaultConfig() {
  return {
    configVersion: CONFIG_VERSION,
    revision: 0,
    // role / workContext describe the USER to the copilot prompts. They are
    // empty by default on purpose: a fresh install must not assume anyone's
    // job. They live in the per-user settings file, never in the repository.
    // aliases: what colleagues call the user in meetings ("Felipe, Luis"), so
    // the summariser can tell the user's own actions from everyone else's.
    // glossary: product names and acronyms the transcriber tends to mangle.
    profile: { name: "", email: "", timezone: systemTimezone(), language: "en", workoutProfile: "default", role: "", workContext: "", aliases: "", glossary: "" },
    storage: {
      vaultPath: "",
      folders: {
        rawConversations: "90_Imports",
        meetings: "20_Trabalho/Reunioes",
        sumexamples: "60_Diario/Resumos_IA",
        knowledge: "50_Conhecimento",
        archive: "90_Imports/Archive",
      },
    },
    ai: { enabled: true, preset: "balanced", providerPriority: [...AI_PRESETS.balanced.providerPriority], advanced: { roles: {} } },
    transcription: {
      providerPriority: ["soniox", "deepgram", "openai-realtime", "groq", "openai"],
      supportedLanguages: [...SUPPORTED_LANGUAGES],
      translation: { enabled: false, targetLanguage: "en" },
      advanced: {},
    },
    integrations: {
      obsidian: { enabled: true },
      chatgpt: { enabled: false, source: "local_browser", initialBackfillFrom: null },
      claude: { enabled: false, source: "local_browser", initialBackfillFrom: null },
      capture: { host: "127.0.0.1", port: 4025 },
      google: { enabled: false, clientId: "", calendarIds: ["primary"] },
      outlook: { enabled: false, label: "Outlook", daysAhead: 60 },
      notebooklm: { enabled: false, bridgeUrl: "http://127.0.0.1:4810", storageStatePath: "" },
      todoist: { enabled: false },
      businessWorkspace: { enabled: false, jiraBaseUrl: "", jiraEmail: "", confluenceBaseUrl: "", confluenceEmail: "" },
    },
    devices: {
      g2: { enabled: false, relayUrl: "", display: { answerLength: "short", statusIndicators: true } },
      iphone: { enabled: false, profile: "personal_local", localBaseUrl: "http://127.0.0.1:4011/v1", remoteBaseUrl: "" },
    },
    server: { host: "127.0.0.1", port: 4011, publicBaseUrl: "", trustedOrigins: [] },
    features: { meetingCopilot: true, interviewCopilot: true, workout: false, conversationIngestion: false },
    advanced: {},
  };
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepMerge(base, overlay) {
  if (!isObject(base) || !isObject(overlay)) return deepClone(overlay);
  const output = deepClone(base);
  for (const [key, value] of Object.entries(overlay)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) continue;
    output[key] = isObject(value) && isObject(output[key]) ? deepMerge(output[key], value) : deepClone(value);
  }
  return output;
}

function validTimezone(value) {
  try { new Intl.DateTimeFormat("en", { timeZone: value }).format(); return true; } catch { return false; }
}

function validUrl(value, protocols = ["http:", "https:"]) {
  if (!value) return true;
  try { return protocols.includes(new URL(value).protocol); } catch { return false; }
}

function validateConfig(input) {
  const config = deepMerge(defaultConfig(), input || {});
  const errors = [];
  const warnings = [];
  const add = (path, message) => errors.push({ path, message });
  if (config.configVersion !== CONFIG_VERSION) add("configVersion", `must equal ${CONFIG_VERSION}`);
  if (!validTimezone(config.profile.timezone)) add("profile.timezone", "must be a valid IANA timezone");
  if (!UI_LANGUAGES.includes(config.profile.language)) add("profile.language", `must be one of ${UI_LANGUAGES.join(", ")}`);
  if (config.profile.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.profile.email)) add("profile.email", "must be a valid email address");
  if (typeof config.profile.role !== "string" || config.profile.role.length > 120) add("profile.role", "must be text of at most 120 characters");
  if (typeof config.profile.workContext !== "string" || config.profile.workContext.length > 600) add("profile.workContext", "must be text of at most 600 characters");
  if (config.profile.aliases != null && (typeof config.profile.aliases !== "string" || config.profile.aliases.length > 200)) add("profile.aliases", "must be text of at most 200 characters");
  if (config.profile.glossary != null && (typeof config.profile.glossary !== "string" || config.profile.glossary.length > 1000)) add("profile.glossary", "must be text of at most 1000 characters");
  if (!AI_PRESET_IDS.includes(config.ai.preset)) add("ai.preset", `must be one of ${AI_PRESET_IDS.join(", ")}`);
  if (!Array.isArray(config.ai.providerPriority) || config.ai.providerPriority.some((item) => !["glm", "anthropic", "openai", "gemini"].includes(item))) add("ai.providerPriority", "contains an unsupported provider");
  if (!Array.isArray(config.transcription.providerPriority) || config.transcription.providerPriority.some((item) => !STT_PROVIDERS.includes(item))) add("transcription.providerPriority", "contains an unsupported provider");
  if (!Array.isArray(config.transcription.supportedLanguages) || config.transcription.supportedLanguages.some((item) => !SUPPORTED_LANGUAGES.includes(item))) add("transcription.supportedLanguages", "contains an unsupported language");
  if (!Number.isInteger(config.server.port) || config.server.port < 1 || config.server.port > 65535) add("server.port", "must be an integer from 1 to 65535");
  if (!Number.isInteger(config.integrations.capture.port) || config.integrations.capture.port < 1 || config.integrations.capture.port > 65535) add("integrations.capture.port", "must be an integer from 1 to 65535");
  if (!Number.isInteger(config.integrations.outlook.daysAhead) || config.integrations.outlook.daysAhead < 1 || config.integrations.outlook.daysAhead > 366) add("integrations.outlook.daysAhead", "must be an integer from 1 to 366");
  for (const device of ["g2", "iphone"]) {
    if (typeof config.devices?.[device]?.enabled !== "boolean") add(`devices.${device}.enabled`, "must be a boolean");
  }
  // Installation edition (tools/edition.js). Absent means "full".
  if (config.features?.edition != null && !["full", "meetings"].includes(config.features.edition)) add("features.edition", "must be \"full\" or \"meetings\"");
  for (const [path, value, protocols] of [
    ["integrations.notebooklm.bridgeUrl", config.integrations.notebooklm.bridgeUrl, ["http:", "https:"]],
    ["devices.g2.relayUrl", config.devices.g2.relayUrl, ["https:", "wss:"]],
    ["devices.iphone.localBaseUrl", config.devices.iphone.localBaseUrl, ["http:", "https:"]],
    ["devices.iphone.remoteBaseUrl", config.devices.iphone.remoteBaseUrl, ["https:"]],
    ["server.publicBaseUrl", config.server.publicBaseUrl, ["http:", "https:"]],
  ]) if (!validUrl(value, protocols)) add(path, `must use ${protocols.join(" or ")}`);
  if (config.integrations.obsidian.enabled && !String(config.storage.vaultPath || "").trim()) warnings.push({ path: "storage.vaultPath", message: "required before Obsidian-backed knowledge is ready" });
  if (config.ai.preset === "advanced" && !isObject(config.ai.advanced.roles)) add("ai.advanced.roles", "must be an object for the Advanced preset");
  return { ok: errors.length === 0, errors, warnings, value: config };
}

function effectiveAiConfig(config) {
  const preset = AI_PRESETS[config?.ai?.preset] || AI_PRESETS.balanced;
  const roles = config?.ai?.preset === "advanced"
    ? deepMerge(preset.roles, config.ai.advanced?.roles || {})
    : deepClone(preset.roles);
  return {
    preset: config?.ai?.preset || "balanced",
    providerPriority: config?.ai?.preset === "advanced" ? [...(config.ai.providerPriority || preset.providerPriority)] : [...preset.providerPriority],
    roles,
  };
}

const PUBLIC_SCHEMA = Object.freeze({
  configVersion: CONFIG_VERSION,
  sections: [
    { id: "configuration", label: "Configuration", fields: [
      { key: "profile.timezone", label: "Timezone", type: "timezone", change: "live" },
      { key: "profile.language", label: "Language", type: "select", options: UI_LANGUAGES, change: "live" },
      { key: "profile.workoutProfile", label: "Workout profile", type: "text", change: "live" },
      { key: "profile.role", label: "Your role (optional, tailors the meeting and interview copilot)", type: "text", change: "live" },
      { key: "profile.workContext", label: "Work context (optional, one or two lines the copilot may assume)", type: "text", change: "live" },
      { key: "profile.aliases", label: "What colleagues call you in meetings (comma-separated; separates your actions from others')", type: "text", change: "live" },
      { key: "profile.glossary", label: "Glossary: product names and acronyms used at work (comma-separated)", type: "text", change: "live" },
      { key: "ai.preset", label: "AI profile", type: "select", options: AI_PRESET_IDS.map((id) => ({ value: id, label: AI_PRESETS[id].label })), change: "reconnect_required" },
    ] },
    { id: "storage", label: "Storage", fields: [
      { key: "storage.vaultPath", label: "Obsidian Vault", type: "path", change: "reconnect_required" },
    ] },
    { id: "integrations", label: "Integrations", fields: [
      { key: "integrations.chatgpt.enabled", label: "ChatGPT ingestion", type: "boolean", change: "reconnect_required" },
      { key: "integrations.claude.enabled", label: "Claude ingestion", type: "boolean", change: "reconnect_required" },
      { key: "integrations.google.enabled", label: "Google Calendar", type: "boolean", change: "reconnect_required" },
      { key: "integrations.notebooklm.enabled", label: "NotebookLM", type: "boolean", change: "reconnect_required" },
    ] },
    { id: "devices", label: "Optional glasses clients", fields: [
      { key: "devices.g2.enabled", label: "Enable EB-Glasses", type: "boolean", change: "live" },
      { key: "devices.iphone.enabled", label: "Enable EB-Mobile", type: "boolean", change: "live" },
    ] },
    { id: "advanced", label: "Advanced", fields: [
      { key: "server.host", label: "Bind host", type: "text", change: "restart_required" },
      { key: "server.port", label: "HTTP port", type: "integer", change: "restart_required" },
    ] },
  ],
  aiPresets: Object.fromEntries(Object.entries(AI_PRESETS).map(([id, preset]) => [id, { label: preset.label, description: preset.description }])),
  secrets: Object.entries(SECRET_DEFINITIONS).map(([id, definition]) => ({ id, label: definition.label, group: definition.group, clientCredential: !!definition.clientCredential })),
});

module.exports = {
  AI_PRESETS,
  AI_PRESET_IDS,
  CONFIG_VERSION,
  PUBLIC_SCHEMA,
  SECRET_DEFINITIONS,
  STT_PROVIDERS,
  SUPPORTED_LANGUAGES,
  UI_LANGUAGES,
  deepClone,
  deepMerge,
  defaultConfig,
  effectiveAiConfig,
  validateConfig,
};

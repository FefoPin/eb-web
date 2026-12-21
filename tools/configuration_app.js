"use strict";

const NAV = [
  ["START", [["overview", "Overview", "Readiness, identity and next actions"], ["setup", "Guided Setup", "A simple path from Vault to Doctor"]]],
  ["CORE", [["configuration", "Configuration", "Profile, AI preset and transcription"], ["secrets", "Secrets", "Credentials stored outside portable settings"], ["integrations", "Integrations", "Calendar, capture and optional services"], ["storage", "Knowledge & Storage", "Obsidian Vault and folder mapping"], ["devices", "Devices", "Optional EB-Glasses and EB-Mobile clients"]]],
  ["SAFETY", [["migration", "Migration & Rollback", "Golden-config verification and fallback"], ["doctor", "Doctor", "One actionable health view"], ["transfer", "Import & Export", "Secret-free configuration transfer"], ["guide", "Guide", "How the New version works"]]],
  ["EXPERT", [["advanced", "Advanced", "Server and individual models"]]],
];
const TABS = NAV.flatMap(([, tabs]) => tabs);
const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const clone = (value) => JSON.parse(JSON.stringify(value));
let active = "overview";
let focusId = "";
let payload = null;
let schema = null;
let draft = null;
let doctor = null;
let dirty = false;
let busy = false;
let secretFilter = "";
// Per key: what was typed and not saved, and what happened last. render() rebuilds
// the page (Doctor alone does it seconds after opening), and used to erase both:
// the pasted key vanished before Save, and "saved" vanished before anyone read it.
const secretDrafts = {};
const secretResults = {};
let importPreview = null;
let importPayload = null;
let fieldErrors = {};
let toastTimer = null;

function get(object, dottedPath) { return dottedPath.split(".").reduce((value, key) => value && value[key], object); }
function set(object, dottedPath, value) { const parts = dottedPath.split("."); let cursor = object; parts.slice(0, -1).forEach((key) => { cursor[key] ||= {}; cursor = cursor[key]; }); cursor[parts.at(-1)] = value; markDirty(); }
function status(value) { return `<span class="status ${esc(value)}">${esc(String(value || "UNKNOWN").replaceAll("_", " "))}</span>`; }
function currentTab() { return TABS.find(([id]) => id === active) || TABS[0]; }
function isReadyStatus(value) { return ["READY", "OPTIONAL_NOT_CONFIGURED"].includes(value); }
function doctorCheck(id) { return doctor?.checks?.find((check) => check.id === id) || null; }
function doctorAttention() { return doctor?.checks?.filter((check) => !isReadyStatus(check.status)).length || 0; }
function showToast(message) { const node = $("#toast"); node.textContent = message; node.classList.remove("hidden"); clearTimeout(toastTimer); toastTimer = setTimeout(() => node.classList.add("hidden"), 4200); }
function safeDisplay(value) { if (value === null || value === undefined || value === "") return "not set"; if (typeof value === "object") return JSON.stringify(value); return String(value); }
function domId(prefix, value) { return `${prefix}-${String(value).replace(/[^a-z0-9_-]+/gi, "-")}`; }

function parseHash() {
  const raw = decodeURIComponent(location.hash.replace(/^#/, ""));
  const [requested, ...rest] = raw.split("/");
  active = TABS.some(([id]) => id === requested) ? requested : "overview";
  focusId = rest.join("/");
}
function navigate(id, focus = "") {
  // All sections edit one shared draft. Moving between them must preserve work;
  // only leaving/reloading the page triggers the unsaved-change guard.
  const hash = `#${id}${focus ? `/${encodeURIComponent(focus)}` : ""}`;
  if (location.hash === hash) { active = id; focusId = focus; render(); } else location.hash = hash;
}
function renderNav() {
  $("#nav").innerHTML = NAV.map(([group, tabs]) => `<div class="nav-group">${group}</div>${tabs.map(([id, label]) => `<button class="nav ${active === id ? "active" : ""}" data-tab="${id}">${esc(label)}</button>`).join("")}`).join("");
  document.querySelectorAll("[data-tab]").forEach((button) => { button.onclick = () => navigate(button.dataset.tab); });
}
function header() {
  const [, title, subtitle] = currentTab();
  $("#title").textContent = title;
  $("#subtitle").textContent = subtitle;
  const attention = doctorAttention();
  const ready = !payload.setup.required && attention === 0;
  $("#readiness").textContent = ready ? "READY" : attention ? `${attention} NEEDS ATTENTION` : "SETUP REQUIRED";
  $("#readiness").className = `badge ${ready ? "ready" : "attention"}`;
  const banner = $("#setupBanner");
  if (payload.setup.required) {
    banner.innerHTML = `<span>Setup is incomplete. Choose a valid Obsidian Vault or disable Obsidian-backed knowledge.</span><button class="btn" data-go="setup">Continue setup</button>`;
    banner.classList.remove("hidden");
  } else if (attention && active !== "doctor") {
    banner.innerHTML = `<span>Doctor found ${attention} item${attention === 1 ? "" : "s"} that need attention.</span><button class="btn" data-go="doctor">Review Doctor</button>`;
    banner.classList.remove("hidden");
  } else banner.classList.add("hidden");
}
function markDirty() {
  dirty = true;
  $("#savebar").classList.add("dirty");
  $("#saveState").classList.remove("error");
  $("#saveState").textContent = "Unsaved configuration changes";
  $("#saveButton").disabled = false;
  $("#discardButton").classList.remove("hidden");
}
function cleanState(message = "No unsaved configuration changes") {
  dirty = false;
  fieldErrors = {};
  $("#savebar").classList.remove("dirty");
  $("#saveState").classList.remove("error");
  $("#saveState").textContent = message;
  $("#saveButton").disabled = true;
  $("#discardButton").classList.add("hidden");
}
function discardChanges(renderAfter = true) { draft = clone(payload.config); cleanState("Changes discarded"); if (renderAfter) render(); }
function field(path, label, hint = "", type = "text") {
  const value = get(draft, path);
  const error = fieldErrors[path];
  const id = domId("field", path);
  return `<div class="field"><label for="${id}">${esc(label)}</label><input id="${id}" class="input ${error ? "invalid" : ""}" data-path="${esc(path)}" type="${type}" value="${esc(value ?? "")}">${hint ? `<span class="hint">${esc(hint)}</span>` : ""}${error ? `<span class="field-error">${esc(error)}</span>` : ""}</div>`;
}
function selectField(path, label, options, hint = "") {
  const value = get(draft, path);
  const id = domId("field", path);
  return `<div class="field"><label for="${id}">${esc(label)}</label><select id="${id}" data-path="${esc(path)}">${options.map((option) => { const item = typeof option === "string" ? { value: option, label: option } : option; return `<option value="${esc(item.value)}" ${String(value) === String(item.value) ? "selected" : ""}>${esc(item.label)}</option>`; }).join("")}</select>${hint ? `<span class="hint">${esc(hint)}</span>` : ""}</div>`;
}
function toggle(path, label, hint = "") { const id = domId("toggle", path); return `<div class="toggle-row"><label for="${id}"><b>${esc(label)}</b><div class="hint">${esc(hint)}</div></label><input id="${id}" class="toggle" data-path="${esc(path)}" type="checkbox" ${get(draft, path) ? "checked" : ""}></div>`; }
function card(title, body, extra = "") { return `<section class="card"><h3>${esc(title)}</h3>${extra}<p>${esc(body)}</p></section>`; }
function actionButton(label, target, focus = "", primary = false) { return `<button class="btn ${primary ? "primary" : ""}" data-go="${esc(target)}" ${focus ? `data-focus="${esc(focus)}"` : ""}>${esc(label)}</button>`; }

function overview() {
  const migration = payload.migration;
  const configured = payload.secrets.filter((secret) => secret.configured).length;
  const total = payload.secrets.length;
  const ready = doctor?.summary?.ready ?? "—";
  const attention = doctor?.summary?.attention ?? "—";
  return `<section class="hero"><div><div class="kicker">ACTIVE INSTALLATION</div><h2>${esc(payload.installation.label)}</h2><p>Use this version for daily work. Configuration and credentials are managed separately, with the New folder as the authoritative note store.</p><div class="hero-path">Running from ${esc(payload.installation.projectRoot)}</div></div><div class="hero-actions"><button class="btn primary" id="overviewDoctor">Run Doctor</button>${actionButton("Open Setup", "setup")}${actionButton("Read Guide", "guide")}</div></section>
  <div class="section-title"><div><h2>System at a glance</h2><p>One source of truth for configuration, safety and operational health.</p></div></div>
  <div class="grid four">${card("Setup", payload.setup.ready ? "Vault and required base settings are ready." : "Setup needs attention.", `<div class="metric small">${payload.setup.ready ? "READY" : "INCOMPLETE"}</div>`)}${card("Migration", migration?.activated ? "Legacy settings and secrets were verified before activation." : "Clean-install or legacy compatibility mode.", `<div class="metric small">${migration?.activated ? "VERIFIED" : "NOT ACTIVATED"}</div>`)}${card("Secrets", "Stored outside portable configuration.", `<div class="metric">${configured}<span class="hint"> / ${total}</span></div>`)}${card("Doctor", `${ready} ready · ${attention} attention`, `<div class="metric small">${attention === 0 ? "HEALTHY" : attention === "—" ? "CHECKING" : `${attention} ACTION${attention === 1 ? "" : "S"}`}</div>`)}</div>
  <div class="section-title"><div><h2>Manage Even Brain</h2><p>Start with the common workflows. Advanced controls stay out of the way.</p></div></div>
  <div class="grid three">
    <section class="card flow-card"><div class="flow-icon">✦</div><h3>Guided Setup</h3><p>Review the Vault, AI preset, required credentials, integrations and devices in order.</p>${actionButton("Continue setup", "setup", "", true)}</section>
    <section class="card flow-card"><div class="flow-icon">◈</div><h3>Configuration & Secrets</h3><p>Change portable settings or securely replace credentials without mixing the two.</p><div class="actions">${actionButton("Configuration", "configuration")}${actionButton("Secrets", "secrets")}</div></section>
    <section class="card flow-card"><div class="flow-icon">✓</div><h3>Doctor & Repair</h3><p>Check every major component and jump directly to the correct repair action.</p>${actionButton("Open Doctor", "doctor", "", true)}</section>
    <section class="card flow-card"><div class="flow-icon">⇄</div><h3>Import & Export</h3><p>Transfer non-secret settings with an exact preview. Stored credentials are never overwritten.</p>${actionButton("Open transfer", "transfer")}</section>
    <section class="card flow-card"><div class="flow-icon">⟲</div><h3>Migration & Rollback</h3><p>See the verified golden-configuration comparison and physical Legacy fallback.</p>${actionButton("Review safety", "migration")}</section>
    <section class="card flow-card"><div class="flow-icon">?</div><h3>New Version Guide</h3><p>Understand the two folders, presets, notes, rollback and safe GitHub publishing.</p>${actionButton("Read guide", "guide")}</section>
  </div>`;
}

function setup() {
  const vaultReady = !draft.integrations.obsidian.enabled || Boolean(draft.storage.vaultPath);
  const aiReady = Boolean(draft.ai.preset);
  const primarySecret = payload.secrets.find((secret) => secret.id === "ai.openai.api_key");
  const finalReady = doctor && doctorAttention() === 0;
  return `<section class="card"><div class="steps">
    <div class="step ${vaultReady ? "done" : ""}"><span class="step-number">1</span><div><b>Knowledge home</b><p>Confirm the authoritative Obsidian Vault for New notes.</p></div>${actionButton(vaultReady ? "Review" : "Choose Vault", "storage")}</div>
    <div class="step ${aiReady ? "done" : ""}"><span class="step-number">2</span><div><b>AI experience</b><p>Choose Fast, Balanced, Best Quality or Advanced.</p></div>${actionButton("Choose preset", "configuration", "ai")}</div>
    <div class="step ${primarySecret?.configured ? "done" : ""}"><span class="step-number">3</span><div><b>Credentials</b><p>Add only the credentials needed by enabled capabilities.</p></div>${actionButton("Review secrets", "secrets")}</div>
    <div class="step"><span class="step-number">4</span><div><b>Integrations</b><p>Enable Calendar, conversation capture, tasks and NotebookLM as needed.</p></div>${actionButton("Choose integrations", "integrations")}</div>
    <div class="step"><span class="step-number">5</span><div><b>Optional glasses clients</b><p>EB-Web works on its own. Enable EB-Glasses and EB-Mobile only if you use Even Realities G2 glasses.</p></div>${actionButton("Review devices", "devices")}</div>
    <div class="step ${finalReady ? "done" : ""}"><span class="step-number">6</span><div><b>Final health check</b><p>Doctor confirms what is ready and explains every issue.</p></div>${actionButton(finalReady ? "View result" : "Run Doctor", "doctor", "", true)}</div>
  </div></section><div class="section-title"><div><h2>Current recommendation</h2></div></div><section class="card"><h3>Use Balanced and keep New authoritative</h3><p>Balanced preserves the migrated known-good behavior. Create all new notes in the New folder and leave Legacy unchanged unless an emergency rollback is needed.</p></section>`;
}

function configuration() {
  const presets = schema.aiPresets;
  const providerChoices = ["soniox", "deepgram", "openai-realtime", "groq", "openai"];
  const languages = ["en", "fr", "pt-BR"];
  return `<div class="section-title"><div><h2>Personal profile</h2><p>Only settings actively consumed by Even Brain are shown.</p></div></div><div class="grid"><section class="card">${field("profile.timezone", "Timezone", "IANA timezone, for example Europe/Paris.")}${selectField("profile.language", "Interface language", [{ value: "en", label: "English" }, { value: "fr", label: "Français" }, { value: "pt", label: "Português" }])}</section><section class="card">${field("profile.workoutProfile", "Workout profile", "The migrated profile remains unchanged unless you edit it.")}${toggle("features.workout", "Workout", "Optional when no workout data is used.")}${toggle("features.meetingCopilot", "Meeting Answer Assistant", "Degrades gracefully if no AI provider is configured.")}</section><section class="card"><h3>Answer Assistant profile (optional)</h3><p class="hint">Tells the meeting, summary and interview copilot who you are. Empty = a neutral assistant that assumes nothing about your job. Stored only in this computer's settings file, never in the code.</p>${field("profile.role", "Your role", "e.g. Product Designer, Nurse, Software Engineer. Max 120 characters.")}${field("profile.workContext", "Work context", "One or two lines the copilot may assume, e.g. \"Works at a hospital, night shifts\". Max 600 characters.")}</section></div>
  <div class="section-title" id="ai"><div><h2>AI profile</h2><p>Choose one behavior preset. Individual models live only under Advanced.</p></div></div><div class="presets">${Object.entries(presets).map(([id, preset]) => `<label class="preset ${draft.ai.preset === id ? "selected" : ""}"><input type="radio" name="preset" value="${id}" ${draft.ai.preset === id ? "checked" : ""}><b>${esc(preset.label)}${id === "balanced" ? '<span class="recommended">RECOMMENDED</span>' : ""}</b><p>${esc(preset.description)}</p></label>`).join("")}</div>
  <div class="section-title"><div><h2>Transcription</h2><p>Select allowed providers and languages. Their displayed order is the preference order.</p></div></div><section class="card"><div class="field"><label>Provider priority</label><div class="choice-grid">${providerChoices.map((provider) => `<label class="choice"><input type="checkbox" data-list="transcription.providerPriority" value="${provider}" ${draft.transcription.providerPriority.includes(provider) ? "checked" : ""}>${provider}</label>`).join("")}</div><span class="hint">Uncheck providers you never want Even Brain to use.</span></div><div class="field"><label>Supported languages</label><div class="choice-grid">${languages.map((language) => `<label class="choice"><input type="checkbox" data-list="transcription.supportedLanguages" value="${language}" ${draft.transcription.supportedLanguages.includes(language) ? "checked" : ""}>${language}</label>`).join("")}</div></div>${toggle("transcription.translation.enabled", "Translation", "A provider reconnect may be required.")}${selectField("transcription.translation.targetLanguage", "Translation target", ["en", "fr", "pt-BR"])}</section>`;
}

// The interface language picked in Configuration (pt / en / fr).
function uiLang() { return ["pt", "en", "fr"].includes(draft?.profile?.language) ? draft.profile.language : "en"; }

// "Start without paying": the free combination, shown above every credential.
function startFreeCard() {
  const G = window.EBSecretGuides;
  if (!G) return "";
  const s = G.startFree(uiLang());
  const L = G.labels(uiLang());
  const configured = (id) => payload.secrets.find((item) => item.id === id)?.configured;
  return `<section class="card free-start"><h3>${esc(s.title)}</h3><p>${esc(s.intro)}</p><ol class="free-steps">${s.steps.map((step) => `<li class="${configured(step.id) ? "done" : ""}"><span>${configured(step.id) ? "✓ " : ""}${esc(step.label)}</span><span class="free-actions"><a class="btn" href="${esc(step.url)}" target="_blank" rel="noopener noreferrer">${esc(L.create)}</a><button class="btn" data-jump-secret="${esc(step.id)}">↓</button></span></li>`).join("")}</ol><p class="hint">${esc(s.after)} · ${esc(s.checked)}</p></section>`;
}

// Purpose, cost and how-to for one credential, in the interface language.
function secretGuide(id) {
  const G = window.EBSecretGuides;
  if (!G) return `<span class="secret-use">${esc(secretPurpose(id))}</span>`;
  const g = G.guideFor(id, uiLang());
  const L = G.labels(uiLang());
  if (g.advanced) return `<span class="secret-use">${esc(g.purpose)}</span>`;
  return `<div class="secret-guide">${g.recommended ? `<span class="free-badge rec">${esc(L.recommended)}</span>` : ""}<span class="free-badge ${esc(g.free)}">${esc(g.badge)}</span>
    <p><b>${esc(L.purpose)}:</b> ${esc(g.purpose)}</p>${g.freeText ? `<p><b>${esc(L.free)}:</b> ${esc(g.freeText)}</p>` : ""}${g.how ? `<p><b>${esc(L.how)}:</b> ${esc(g.how)}</p>` : ""}${g.url ? `<a class="btn" href="${esc(g.url)}" target="_blank" rel="noopener noreferrer">${esc(L.create)}</a>` : ""}</div>`;
}

function secretPurpose(id) {
  if (id.startsWith("ai.")) return "AI routing";
  if (id.startsWith("transcription.")) return "Live transcription";
  if (id.startsWith("integrations.google")) return "Google Calendar";
  if (id.includes("relay") || id.includes("g2")) return "Remote device connectivity";
  if (id.startsWith("integrations.")) return "Optional integration";
  return "Optional capability";
}
const keyWord = (name) => window.EBSecretGuides ? window.EBSecretGuides.keyText(name, uiLang()) : name;
function secretState(id) {
  const result = secretResults[id];
  return `<div class="secret-result ${esc(result?.kind || "")}" role="status">${esc(result?.text || "")}</div>`;
}
function secretCard(secret) {
  const id = esc(secret.id);
  const typed = Boolean(secretDrafts[secret.id]);
  const saving = secretResults[secret.id]?.kind === "busy";
  const when = secret.updatedAt && Number.isFinite(Date.parse(secret.updatedAt)) ? ` · ${keyWord("savedOn")} ${new Date(secret.updatedAt).toLocaleString(uiLang(), { dateStyle: "short", timeStyle: "short" })}` : "";
  const badge = `<span class="key-badge ${secret.configured ? "saved" : ""}">${secret.configured ? "✓ " : ""}${esc(keyWord(secret.configured ? "badgeSaved" : "badgeEmpty"))}</span><span class="hint">${esc(when)}</span>`;
  return `<div class="secret-card" id="secret-${esc(secret.id.replaceAll(".", "-"))}"><div class="secret-name"><b>${esc(secret.label)}</b><div class="key-line">${badge}</div>${secretGuide(secret.id)}</div><div class="secret-entry"><input class="input secret-input" aria-label="${esc(secret.label)}" type="password" autocomplete="new-password" placeholder="${secret.configured ? "••••••••••••" : esc(keyWord("paste"))}" data-secret="${id}">${secretState(secret.id)}</div><div class="actions"><button class="btn secret-online" data-secret="${id}" ${saving || !(secret.configured || typed) ? "disabled" : ""}>${esc(keyWord("test"))}</button><button class="btn primary secret-save" data-secret="${id}" ${saving || !typed ? "disabled" : ""}>${esc(keyWord(secret.configured ? "replace" : "save"))}</button>${secret.configured ? `<button class="btn danger secret-delete" data-secret="${id}">${esc(keyWord("remove"))}</button>` : ""}</div></div>`;
}
function secrets() {
  const groups = {};
  const filtered = payload.secrets.filter((secret) => !secretFilter || `${secret.label} ${secret.id} ${secret.group}`.toLowerCase().includes(secretFilter.toLowerCase()));
  filtered.forEach((secret) => (groups[secret.group] ||= []).push(secret));
  const content = Object.entries(groups).map(([group, items]) => `<div class="section-title"><div><h2>${esc(group)} <span class="hint">${items.filter((item) => item.configured).length}/${items.length} configured</span></h2><p>Full values are never returned after save.</p></div></div><section class="card">${items.map(secretCard).join("")}</section>`).join("");
  // Where the keys actually are, said once, in plain words: this page IS the
  // single place for credentials; the file behind it is encrypted and cannot
  // be read by opening it.
  const storeFile = `${payload.dataDirectory || ""}${/\\/.test(payload.dataDirectory || "") ? "\\" : "/"}secrets`;
  return `<section class="card"><h3>All your API keys live here</h3><p>This page is the one place to add, replace, check or remove every key Even Brain uses. They are saved encrypted for your user account (Windows DPAPI; a restricted-permission file on macOS) in <span class="mono">${esc(storeFile)}</span>, so opening that folder shows nothing readable — manage them here. Each card links to where to get the key. Keys are never exported, never shown back after saving, and never go into Git.</p></section>${startFreeCard()}<div class="secret-toolbar"><input id="secretSearch" class="input" type="search" placeholder="Filter credentials" value="${esc(secretFilter)}"><span class="hint">${filtered.length} of ${payload.secrets.length} shown</span></div>${content || '<div class="banner">No credentials match this filter.</div>'}`;
}

function integrationStatus(id) { const check = doctorCheck(id); return check ? status(check.status) : status("CHECKING"); }
function integrations() {
  return `<div class="grid">
  <section class="card integration-card"><div class="row"><h3>ChatGPT ingestion</h3>${integrationStatus("chatgpt_ingestion")}</div>${toggle("integrations.chatgpt.enabled", "Enable ChatGPT ingestion", "Uses the local browser capture engine.")}<div class="integration-actions">${actionButton("Capture credential", "secrets", "capture.shared_token")}</div></section>
  <section class="card integration-card"><div class="row"><h3>Claude ingestion</h3>${integrationStatus("claude_ingestion")}</div>${toggle("integrations.claude.enabled", "Enable Claude ingestion", "Uses the local browser capture engine.")}<div class="integration-actions">${actionButton("Capture credential", "secrets", "capture.shared_token")}</div></section>
  <section id="notebooklm" class="card integration-card"><div class="row"><h3>NotebookLM</h3>${integrationStatus("notebooklm")}</div>${toggle("integrations.notebooklm.enabled", "Enable NotebookLM", "Keeps the existing authenticated local bridge.")}${field("integrations.notebooklm.bridgeUrl", "Bridge URL")}<div class="integration-actions"><button id="startServices" class="btn">Check / start bridge</button></div></section>
  <section id="google" class="card integration-card"><div class="row"><h3>Google Calendar</h3>${integrationStatus("calendar")}</div>${toggle("integrations.google.enabled", "Enable Google Calendar", "OAuth only; never a Gmail password.")}${field("integrations.google.clientId", "Google OAuth client ID", "Portable identifier; the client secret remains in Secrets.")}<div class="banner" style="margin-top:14px"><b>Easiest setup</b><br>Upload the client_secret_….json downloaded from Google Cloud. Even Brain saves the Client ID as configuration and protects the Client Secret in Secrets.</div><div class="integration-actions"><label class="btn">Import Google JSON<input id="googleCredentialsFile" type="file" accept="application/json,.json" hidden></label><button id="googleConnect" class="btn primary">Connect / Reconnect Google</button>${actionButton("OAuth secrets", "secrets", "integrations.google.client_secret")}</div><div id="googleImportNotice" class="notice"></div></section>
  <section class="card integration-card"><h3>Tasks & Outlook</h3>${toggle("integrations.outlook.enabled", "Outlook Calendar", "The private calendar URL remains a secret.")}${toggle("integrations.todoist.enabled", "Todoist", "Optional task integration.")}<div class="integration-actions">${actionButton("Outlook URL", "secrets", "integrations.outlook.calendar_url")}${actionButton("Todoist token", "secrets", "integrations.todoist.api_token")}${actionButton("Notion token", "secrets", "integrations.notion.api_token")}</div></section>
  <section class="card integration-card"><h3>Business workspace</h3>${toggle("integrations.businessWorkspace.enabled", "Jira / Confluence", "Optional business connectors.")}<div class="integration-actions">${actionButton("Jira credential", "secrets", "integrations.jira.api_token")}${actionButton("Confluence credential", "secrets", "integrations.confluence.api_token")}</div></section>
  </div>`;
}

function storage() { return `<section class="hero"><div><div class="kicker">AUTHORITATIVE NOTE STORE</div><h2>Even Brain New Vault</h2><p>New notes, meetings and knowledge should be created here. The Legacy folder is a separate fallback copy and does not synchronize live files.</p><div class="hero-path">${esc(draft.storage.vaultPath || "No Vault selected")}</div></div>${integrationStatus("obsidian")}</section><div class="section-title"><div><h2>Obsidian</h2><p>The Vault path is portable; API keys are not.</p></div></div><section class="card">${toggle("integrations.obsidian.enabled", "Use Obsidian-backed knowledge", "Disable only for a clean installation that does not use a Vault.")}${field("storage.vaultPath", "Vault path", "Recommended New folder: %USERPROFILE%\\Documents\\EvenBrain")}</section><div class="section-title"><div><h2>Folder mapping</h2><p>Defaults preserve the current Vault structure.</p></div></div><div class="grid"><section class="card">${field("storage.folders.rawConversations", "Raw conversations")}${field("storage.folders.meetings", "Meetings")}${field("storage.folders.sumexamples", "Summaries")}</section><section class="card">${field("storage.folders.knowledge", "Knowledge")}${field("storage.folders.archive", "Archive")}<div class="field"><label>Managed configuration directory</label><input class="input mono" value="${esc(payload.dataDirectory)}" disabled><span class="hint">Change through EVEN_BRAIN_DATA_DIR and restart.</span></div></section></div>`; }

function devices() {
  const glassesEnabled = get(draft, "devices.g2.enabled") === true;
  const mobileEnabled = glassesEnabled && get(draft, "devices.iphone.enabled") === true;
  return `<section class="card"><h3>EB-Web is ready without glasses</h3><p>EB-Glasses and EB-Mobile are optional companions for owners of Even Realities G2 glasses. Both start disabled on a new installation. Enable the clients you want to use, then save your changes.</p></section><div class="grid">
    <section class="card"><div class="row"><h3>EB-Glasses</h3>${glassesEnabled ? integrationStatus("g2") : status("OPTIONAL_NOT_CONFIGURED")}</div>${toggle("devices.g2.enabled", "Enable EB-Glasses", "Use the G2 display and gestures with your glasses.")}${glassesEnabled ? `${field("devices.g2.relayUrl", "Meeting relay WebSocket URL", "A packaged endpoint change can require repackaging.")}${selectField("devices.g2.display.answerLength", "Answer length", ["short", "medium", "long"])}` : '<p>No glasses connection or relay configuration is needed for EB-Web.</p>'}</section>
    <section class="card"><h3>EB-Mobile</h3>${glassesEnabled ? toggle("devices.iphone.enabled", "Enable EB-Mobile", "Use the phone companion with your G2 glasses.") : '<p>Enable EB-Glasses to configure the phone companion. EB-Mobile stays inactive while EB-Glasses is disabled.</p>'}${mobileEnabled ? `${selectField("devices.iphone.profile", "Connection profile", ["personal_local", "personal_remote", "development"])}${field("devices.iphone.localBaseUrl", "Local base URL")}${field("devices.iphone.remoteBaseUrl", "Remote HTTPS base URL", "A packaged endpoint change can require repackaging.")}` : '<p>Keep this disabled when using EB-Web without glasses.</p>'}</section>
  </div>`;
}

function migration() {
  const report = payload.migration;
  const settings = report?.settings || {};
  const secretsReport = report?.secrets || {};
  return `<section class="hero"><div><div class="kicker">GOLDEN CONFIGURATION</div><h2>${report?.activated ? "Migration verified and active" : "Migration not activated"}</h2><p>${report?.activated ? "The current legacy installation was converted transactionally and compared before activation. Legacy sources were left untouched." : "This may be a clean install or compatibility mode."}</p></div>${status(report?.activated ? "READY" : "OPTIONAL_NOT_CONFIGURED")}</section><div class="section-title"><div><h2>Sanitized verification report</h2><p>Counts and source identifiers only. Secret values are never displayed.</p></div></div><div class="grid three">${card("Configuration", "Functional sections equal before and after.", `<div class="metric">${settings.equal ?? 0}<span class="hint"> / ${settings.checked ?? 0}</span></div>`)}${card("Credentials", "Securely stored values matched their discovered sources.", `<div class="metric">${secretsReport.equal ?? 0}<span class="hint"> / ${secretsReport.discovered ?? 0}</span></div>`)}${card("Activation", "Settings activate only after comparison succeeds.", `<div class="metric small">${report?.activated ? "ACTIVATED" : "NOT ACTIVATED"}</div>`)}</div><div class="section-title"><div><h2>Physical fallback</h2><p>Use Legacy only when New cannot be repaired quickly.</p></div></div><section class="card"><div class="meta-list"><div class="meta-row"><span>New — daily use</span><span class="mono">%USERPROFILE%\\Documents\\EvenBrain</span></div><div class="meta-row"><span>Legacy — fallback</span><span class="mono">%USERPROFILE%\\Documents\\EvenBrain Legacy</span></div><div class="meta-row"><span>Technical rollback</span><span class="mono">EVEN_BRAIN_DISABLE_NEW_CONFIG=1</span></div></div><p style="margin-top:13px">Only one provider can use port 4011. New notes created in one physical folder do not automatically appear in the other.</p><div class="actions" style="margin-top:13px">${actionButton("Read rollback guide", "guide")}</div></section>`;
}

const FIX = {
  runtime: ["guide", ""], dependencies: ["guide", ""], data_directory: ["advanced", ""], obsidian: ["storage", ""], openai_key: ["secrets", "ai.openai.api_key"], soniox: ["secrets", "transcription.soniox.api_key"], chatgpt_ingestion: ["integrations", ""], claude_ingestion: ["integrations", ""], calendar: ["integrations", "google"], notebooklm: ["integrations", "notebooklm"], http_provider: ["advanced", ""], g2: ["devices", ""],
};
function doctorRows() {
  if (!doctor) return '<p class="hint">Run Doctor to check the current installation.</p>';
  return `<div class="doctor-list">${doctor.checks.map((check) => { const fix = FIX[check.id] || ["guide", ""]; const action = isReadyStatus(check.status) ? "Review" : check.id === "calendar" && check.status === "EXPIRED" ? "Reconnect" : "Fix"; return `<div class="doctor-item"><b>${esc(check.label)}</b>${status(check.status)}<span class="doctor-detail">${esc(check.detail)}</span>${actionButton(action, fix[0], fix[1])}</div>`; }).join("")}</div>`;
}
function doctorView() { return `<section class="hero"><div><div class="kicker">LOCAL · COST-FREE BY DEFAULT</div><h2>${doctorAttention() ? `${doctorAttention()} item${doctorAttention() === 1 ? "" : "s"} need attention` : doctor ? "Even Brain is ready" : "Check the installation"}</h2><p>Doctor does not print credentials. Each issue links to the exact place needed to repair it.</p></div><div class="hero-actions"><button class="btn primary" id="doctorButton">Run Doctor</button><button class="btn" id="onlineDoctor">Verify OpenAI online</button></div></section><div class="section-title"><div><h2>Component health</h2><p>${doctor ? `${doctor.summary.ready} ready · ${doctor.summary.attention} attention · ${doctor.summary.optional} optional` : "Not checked yet"}</p></div></div><section class="card">${doctorRows()}</section>`; }

function transfer() {
  const preview = importPreview;
  return `<div class="grid"><section class="card"><h3>Export portable configuration</h3><p>Includes paths, preferences, enabled capabilities and provider choices. Never includes API keys, OAuth tokens, private calendar URLs or relay secrets.</p><div class="banner" style="margin-top:14px">Exports can still contain private filesystem paths or endpoint names. Review before public sharing.</div><a class="btn primary" href="/v1/config/export">Download export</a></section><section class="card"><h3>Import configuration</h3><p>Select an Even Brain configuration export. Preview happens before any settings change and stored credentials remain untouched.</p><div class="actions" style="margin-top:14px"><label class="btn">Choose file<input id="importFile" type="file" accept="application/json" hidden></label>${preview?.ok ? '<button id="applyImport" class="btn primary">Apply previewed changes</button>' : ""}</div><div id="importNotice" class="notice"></div></section></div>${preview ? `<div class="section-title"><div><h2>Import preview</h2><p>${preview.changed.length} non-secret setting${preview.changed.length === 1 ? "" : "s"} would change · ${esc(String(preview.change || "live").replaceAll("_", " "))}</p></div></div><section class="card">${preview.changes.length ? `<div class="change-list">${preview.changes.map((change) => `<div class="change"><div class="change-path">${esc(change.path)}</div><div class="change-values"><div class="change-value"><b>CURRENT</b>${esc(safeDisplay(change.before))}</div><div class="change-value"><b>IMPORTED</b>${esc(safeDisplay(change.after))}</div></div></div>`).join("")}</div>` : "<p>No effective setting changes.</p>"}${preview.validation?.warnings?.length ? `<div class="banner">${preview.validation.warnings.map((warning) => `${esc(warning.path)}: ${esc(warning.message)}`).join("<br>")}</div>` : ""}</section>` : ""}`;
}

function guide() { return `<section class="hero"><div><div class="kicker">EVEN BRAIN NEW</div><h2>Operating guide</h2><p>A practical explanation of the new configuration platform, two physical folders, notes, migration, Doctor and safe rollback.</p></div><a class="btn" href="/v1/configuration/guide.md" target="_blank" rel="noopener">Open Markdown ↗</a></section><div class="section-title"><div><h2>Golden rules</h2></div></div><div class="grid three">${card("Use New every day", "All future development and new notes belong in Even G2.")}${card("Keep Legacy frozen", "Use Even G2 Legacy only as an emergency fallback.")}${card("One provider at a time", "Both versions use port 4011 and cannot run simultaneously.")}${card("Notes do not merge", "Git shares history and OneDrive backs up folders; neither merges live working files.")}${card("Secrets never export", "Credentials remain in the secure store, separate from portable configuration.")}${card("Run Doctor", "Check health after configuration, credential, import or OAuth changes.")}</div><div class="section-title"><div><h2>How notes work</h2></div></div><section class="card guide-section"><p><strong>Even G2</strong> and <strong>Even G2 Legacy</strong> are separate physical folders. A note created in one does not appear in the other. Use New as the authoritative note store. If Legacy creates emergency data, copy only those new note or meeting files back into New after review—never overwrite the complete New folder.</p></section><div class="section-title"><div><h2>Where to go</h2></div></div><section class="card"><div class="steps"><div class="step done"><span class="step-number">1</span><div><b>Daily start</b><p>Use the Even Brain New desktop shortcut and confirm Running from Even G2.</p></div>${actionButton("Overview", "overview")}</div><div class="step done"><span class="step-number">2</span><div><b>Normal changes</b><p>Use Configuration for settings and Secrets for credentials.</p></div>${actionButton("Configure", "configuration")}</div><div class="step done"><span class="step-number">3</span><div><b>Problems</b><p>Run Doctor and use its contextual Fix or Reconnect action.</p></div>${actionButton("Doctor", "doctor")}</div><div class="step done"><span class="step-number">4</span><div><b>Emergency only</b><p>Stop New before starting Legacy. Preserve any data created during fallback.</p></div>${actionButton("Rollback", "migration")}</div></div></section>`; }

function advanced() { return `<div class="grid"><section class="card"><h3>Local HTTP provider</h3>${field("server.host", "Bind host", "127.0.0.1 is the secure default.")}${field("server.port", "Port", "Requires provider restart.", "number")}${field("server.publicBaseUrl", "Public base URL", "Optional; HTTPS recommended.")}</section><section class="card"><h3>Safety</h3><p>Host and port changes require a restart. Keep the configuration UI local-only and same-origin. Use Import & Export for portable settings.</p><div class="actions" style="margin-top:14px">${actionButton("Import & Export", "transfer")}${actionButton("Doctor", "doctor")}</div></section></div><div class="section-title"><div><h2>Advanced model overrides</h2><p>These are used only while the AI profile is Advanced.</p></div></div>${draft.ai.preset === "advanced" ? `<div class="grid"><section class="card advanced-models"><h3>General routing</h3>${field("ai.advanced.roles.generalFast.glm", "Fast GLM model")}${field("ai.advanced.roles.generalFast.anthropic", "Fast Anthropic model")}${field("ai.advanced.roles.generalFast.openai", "Fast OpenAI model")}${field("ai.advanced.roles.generalFast.gemini", "Fast Gemini model")}${field("ai.advanced.roles.generalStrong.anthropic", "Strong Anthropic model")}${field("ai.advanced.roles.generalStrong.openai", "Strong OpenAI model")}${field("ai.advanced.roles.generalStrong.gemini", "Strong Gemini model")}</section><section class="card advanced-models"><h3>Interview routing</h3>${field("ai.advanced.roles.interviewPrimary.provider", "Primary provider")}${field("ai.advanced.roles.interviewPrimary.model", "Primary model")}${field("ai.advanced.roles.interviewSecondary.provider", "Secondary provider")}${field("ai.advanced.roles.interviewSecondary.model", "Secondary model")}${field("ai.advanced.roles.interviewTertiary.provider", "Tertiary provider")}${field("ai.advanced.roles.interviewTertiary.model", "Tertiary model")}</section><section class="card advanced-models"><h3>Meeting Q&A</h3>${field("ai.advanced.roles.meetingQa.fast.anthropic", "Fast Anthropic model")}${field("ai.advanced.roles.meetingQa.fast.openai", "Fast OpenAI model")}${field("ai.advanced.roles.meetingQa.fast.gemini", "Fast Gemini model")}${field("ai.advanced.roles.meetingQa.complex.anthropic", "Strong Anthropic model")}${field("ai.advanced.roles.meetingQa.complex.openai", "Strong OpenAI model")}${field("ai.advanced.roles.meetingQa.complex.gemini", "Strong Gemini model")}</section></div>` : `<div class="banner"><span>Select Advanced under Configuration to edit individual providers and models.</span>${actionButton("Choose Advanced", "configuration", "ai")}</div>`}`; }

const VIEWS = { overview, setup, configuration, secrets, integrations, storage, devices, migration, doctor: doctorView, transfer, guide, advanced };
function render() {
  // A Doctor result arriving while someone types must not take the field away.
  const typing = document.activeElement?.classList?.contains("secret-input") ? document.activeElement.dataset.secret : "";
  const caret = typing ? document.activeElement.selectionStart : null;
  renderNav(); header(); $("#content").innerHTML = VIEWS[active](); bind();
  if (typing) {
    const field = document.querySelector(`.secret-input[data-secret="${CSS.escape(typing)}"]`);
    field?.focus({ preventScroll: true });
    try { field?.setSelectionRange(caret, caret); } catch { /* not a text field */ }
  }
  requestAnimationFrame(() => {
    if (focusId) {
      const secretNode = document.getElementById(`secret-${focusId.replaceAll(".", "-")}`);
      const node = secretNode || document.getElementById(focusId);
      node?.scrollIntoView({ behavior: "smooth", block: "center" });
      node?.querySelector?.("input")?.focus();
    }
  });
}

function bind() {
  document.querySelectorAll("[data-go]").forEach((button) => { button.onclick = () => navigate(button.dataset.go, button.dataset.focus || ""); });
  document.querySelectorAll("[data-path]").forEach((element) => {
    const update = () => { const value = element.type === "checkbox" ? element.checked : element.type === "number" ? Number(element.value) : element.value; set(draft, element.dataset.path, value); delete fieldErrors[element.dataset.path]; if (element.type === "checkbox" || element.tagName === "SELECT") render(); };
    if (element.type === "checkbox" || element.tagName === "SELECT") element.onchange = update;
    else element.oninput = update;
  });
  document.querySelectorAll("[data-list]").forEach((element) => { element.onchange = () => { const path = element.dataset.list; const values = [...document.querySelectorAll(`[data-list="${CSS.escape(path)}"]:checked`)].map((input) => input.value); if (!values.length) { element.checked = true; showToast("Keep at least one option selected."); return; } set(draft, path, values); render(); }; });
  document.querySelectorAll("input[name=preset]").forEach((element) => { element.onchange = () => { set(draft, "ai.preset", element.value); render(); }; });
  document.querySelectorAll(".secret-save").forEach((button) => { button.onclick = () => saveSecret(button.dataset.secret); });
  document.querySelectorAll("[data-jump-secret]").forEach((button) => { button.onclick = () => { const node = document.getElementById(`secret-${button.dataset.jumpSecret.replaceAll(".", "-")}`); if (node) { node.scrollIntoView({ behavior: "smooth", block: "center" }); node.querySelector("input")?.focus(); } }; });
  document.querySelectorAll(".secret-delete").forEach((button) => { button.onclick = () => deleteSecret(button.dataset.secret); });
  document.querySelectorAll(".secret-online").forEach((button) => { button.onclick = () => testSecret(button.dataset.secret); });
  document.querySelectorAll(".secret-input").forEach((input) => {
    const id = input.dataset.secret;
    input.value = secretDrafts[id] || "";
    input.oninput = () => {
      secretDrafts[id] = input.value;
      const card = input.closest(".secret-card");
      const typed = Boolean(input.value.trim());
      card.querySelector(".secret-save").disabled = !typed;
      card.querySelector(".secret-online").disabled = !typed && !payload.secrets.find((item) => item.id === id)?.configured;
      delete secretResults[id];
      card.querySelector(".secret-result").textContent = "";
    };
    input.onkeydown = (event) => { if (event.key === "Enter") saveSecret(id); };
  });
  if ($("#secretSearch")) $("#secretSearch").oninput = (event) => { secretFilter = event.target.value; const cursor = event.target.selectionStart; render(); const next = $("#secretSearch"); next.focus(); next.setSelectionRange(cursor, cursor); };
  if ($("#doctorButton")) $("#doctorButton").onclick = () => runDoctor(false);
  if ($("#onlineDoctor")) $("#onlineDoctor").onclick = () => runDoctor(true);
  if ($("#overviewDoctor")) $("#overviewDoctor").onclick = async () => { await runDoctor(false); navigate("doctor"); };
  if ($("#googleConnect")) $("#googleConnect").onclick = connectGoogle;
  if ($("#googleCredentialsFile")) $("#googleCredentialsFile").onchange = importGoogleCredentials;
  if ($("#startServices")) $("#startServices").onclick = startServices;
  if ($("#importFile")) $("#importFile").onchange = previewImport;
  if ($("#applyImport")) $("#applyImport").onclick = applyImport;
}

async function api(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options, headers: { "Content-Type": "application/json", ...(options.headers || {}) } });
  const data = await response.json();
  if (!response.ok || (data.ok === false && response.status >= 400)) { const error = new Error(data.error || "Request failed"); error.payload = data; throw error; }
  return data;
}
async function load(options = {}) {
  const [publicPayload, schemaPayload] = await Promise.all([api("/v1/config/public"), api("/v1/config/schema")]);
  payload = publicPayload; schema = schemaPayload.schema;
  if (!options.preserveDraft || !draft) draft = clone(payload.config);
  render();
}
async function initialize() {
  parseHash();
  try { await load(); await runDoctor(false, true); }
  catch (error) { $("#content").innerHTML = `<div class="banner error-banner">${esc(error.message)}</div>`; $("#readiness").textContent = "UNAVAILABLE"; $("#readiness").className = "badge attention"; }
}
async function save() {
  if (busy) return; busy = true; $("#saveButton").disabled = true; $("#saveState").textContent = "Validating and saving…"; $("#saveState").classList.remove("error");
  try {
    const result = await api("/v1/config/settings", { method: "PUT", body: JSON.stringify({ config: draft }) });
    const copy = { live: "Saved and applied.", reconnect_required: "Saved. Reconnect affected services.", restart_required: "Saved. Restart Even Brain New.", repackage_required: "Saved. Rebuild/repackage the affected device client." };
    cleanState(copy[result.change] || "Saved.");
    await load(); await runDoctor(false, true); showToast(copy[result.change] || "Configuration saved.");
  } catch (error) {
    fieldErrors = Object.fromEntries((error.payload?.validation?.errors || []).map((entry) => [entry.path, entry.message]));
    $("#saveState").textContent = error.message; $("#saveState").classList.add("error"); $("#saveButton").disabled = false; render();
    const first = Object.keys(fieldErrors)[0]; if (first) document.querySelector(`[data-path="${CSS.escape(first)}"]`)?.focus();
  } finally { busy = false; }
}
async function runDoctor(online = false, quiet = false) {
  const button = online ? $("#onlineDoctor") : $("#doctorButton"); if (button) { button.disabled = true; button.textContent = online ? "Verifying…" : "Checking…"; }
  try { doctor = await api(`/v1/config/doctor${online ? "?online=1" : ""}`); render(); if (!quiet) showToast(doctor.summary.attention ? `Doctor: ${doctor.summary.attention} item(s) need attention.` : "Doctor: all required checks are ready."); }
  catch (error) { doctor = { summary: { ready: 0, attention: 1, optional: 0 }, checks: [{ id: "doctor", label: "Doctor", status: "CONNECTION_FAILED", detail: error.message }] }; render(); }
}
async function refreshSecretsPreservingDraft() { const currentDraft = draft; await load({ preserveDraft: true }); draft = currentDraft; render(); }
function showSecretResult(id, kind, text) {
  secretResults[id] = { kind, text };
  if (active === "secrets") render();
}
async function testKeyOnline(id, value) {
  return api(`/v1/config/test/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ online: true, ...(value ? { value } : {}) }) });
}
async function saveSecret(id) {
  const G = window.EBSecretGuides;
  const value = String(secretDrafts[id] || "").trim();
  if (!value) { showSecretResult(id, "warn", keyWord("empty")); return; }
  showSecretResult(id, "busy", keyWord("saving"));
  try { await api(`/v1/config/secrets/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ value }) }); }
  catch (error) { showSecretResult(id, "bad", `${keyWord("failed")} ${error.message}`); return; }
  if (String(secretDrafts[id] || "").trim() === value) delete secretDrafts[id];
  await refreshSecretsPreservingDraft().catch(() => {});
  // Saved is a fact already; the test only adds whether it works.
  showSecretResult(id, "busy", `${keyWord("saved")} ${keyWord("testing")}`);
  try {
    const result = G.keyResult(await testKeyOnline(id), uiLang(), { saved: true });
    showSecretResult(id, result.kind, result.text);
  } catch { showSecretResult(id, "warn", `${keyWord("saved")} ${keyWord("unknown")}`); }
  await runDoctor(false, true);
}
async function deleteSecret(id) {
  if (!confirm("Remove this credential? Legacy fallback will remain blocked.")) return;
  try { await api(`/v1/config/secrets/${encodeURIComponent(id)}`, { method: "DELETE" }); await refreshSecretsPreservingDraft(); showSecretResult(id, "warn", keyWord("removed")); await runDoctor(false, true); }
  catch (error) { showSecretResult(id, "bad", error.message); }
}
async function testSecret(id) {
  const value = String(secretDrafts[id] || "").trim();
  showSecretResult(id, "busy", keyWord("testing"));
  try { const result = window.EBSecretGuides.keyResult(await testKeyOnline(id, value), uiLang()); showSecretResult(id, result.kind, result.text); }
  catch (error) { showSecretResult(id, "bad", error.message); }
}
async function connectGoogle() { try { const result = await api("/v1/auth/google/start", { method: "POST", body: "{}" }); showToast(result.message || "Google connection opened."); } catch (error) { showToast(`Google: ${error.message}`); } }
async function importGoogleCredentials(event) {
  const file = event.target.files[0]; if (!file) return;
  const notice = $("#googleImportNotice");
  try {
    const credentials = JSON.parse(await file.text());
    const result = await api("/v1/config/integrations/google/import-oauth-client", { method: "POST", body: JSON.stringify(credentials) });
    cleanState("Google OAuth client imported.");
    await load(); await runDoctor(false, true);
    if ($("#googleImportNotice")) $("#googleImportNotice").textContent = `Imported ${result.clientId}. The client secret is protected and will never be exported.`;
    showToast("Google credentials imported. Now connect Google.");
  } catch (error) {
    if (notice) { notice.textContent = error.message; notice.classList.add("error"); }
  } finally { event.target.value = ""; }
}
async function startServices() { try { const result = await api("/v1/system/start-services", { method: "POST", body: "{}" }); showToast(Object.values(result.results || {}).join(" · ") || "Services checked."); setTimeout(() => runDoctor(false, true), 1000); } catch (error) { showToast(`Services: ${error.message}`); } }
async function previewImport(event) {
  const file = event.target.files[0]; if (!file) return;
  try { importPayload = JSON.parse(await file.text()); importPreview = await api("/v1/config/import/preview", { method: "POST", body: JSON.stringify(importPayload) }); render(); if ($("#importNotice")) $("#importNotice").textContent = "Preview ready. Review every change before applying."; }
  catch (error) { importPreview = null; importPayload = null; render(); if ($("#importNotice")) { $("#importNotice").textContent = error.message; $("#importNotice").classList.add("error"); } }
}
async function applyImport() {
  if (!importPreview?.ok || !importPayload) return;
  if (!confirm(`Apply ${importPreview.changed.length} non-secret configuration change(s)? Existing secrets will not be overwritten.`)) return;
  try { const result = await api("/v1/config/import/apply", { method: "POST", body: JSON.stringify(importPayload) }); importPreview = null; importPayload = null; cleanState(`Imported. ${String(result.change || "live").replaceAll("_", " ")}.`); await load(); await runDoctor(false, true); showToast("Configuration imported. Secrets were unchanged."); }
  catch (error) { showToast(`Import: ${error.message}`); }
}

$("#saveButton").onclick = save;
$("#discardButton").onclick = () => { if (confirm("Discard all unsaved configuration changes?")) discardChanges(); };
window.addEventListener("hashchange", () => { parseHash(); render(); });
window.addEventListener("beforeunload", (event) => { if (!dirty) return; event.preventDefault(); event.returnValue = ""; });
initialize();

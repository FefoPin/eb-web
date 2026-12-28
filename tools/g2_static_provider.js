const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const tls = require("tls");
// Trust the Windows certificate store even when the launcher's
// NODE_USE_SYSTEM_CA=1 got lost or malformed (see system_ca.js). Must run before
// any outbound connection is made.
const SYSTEM_CA_STATUS = require("./system_ca").ensureSystemCa();
if (SYSTEM_CA_STATUS.applied) console.warn(`[even-brain] NODE_USE_SYSTEM_CA was ${SYSTEM_CA_STATUS.reason}; loaded ${SYSTEM_CA_STATUS.system} system certificates at runtime.`);
else if (!["env", "disabled"].includes(SYSTEM_CA_STATUS.reason)) console.warn(`[even-brain] Windows certificates NOT loaded (${SYSTEM_CA_STATUS.reason}${SYSTEM_CA_STATUS.message ? `: ${SYSTEM_CA_STATUS.message}` : ""}); HTTPS behind the corporate proxy will fail.`);
const { spawn } = require("child_process");
const { WebSocket, WebSocketServer } = require("ws");
const PROJECT_ROOT = path.join(__dirname, "..");
// Trimmed: `cmd /c set EB_INSTANCE_KIND=personal && ...` stores "personal ",
// which silently dropped the Personal badge and the capture watchdog.
const INSTANCE_KIND = String(process.env.EB_INSTANCE_KIND || "").trim();
const runtimePaths = require("./runtime_paths");
const { audioCapturePlatform } = require("./meeting_audio_platform");
const dailyBrief = require("./daily_brief");
const sttVocabulary = require("./stt_vocabulary");
const { optionalDevices, unavailableDevice } = require("./optional_devices");
const { getDefaultConfigService } = require("./config");
const { handleConfigurationRoute, isLoopbackAddress, sameOriginOrCli } = require("./config/configuration_routes");
const configService = getDefaultConfigService({ projectRoot: PROJECT_ROOT });
let configPlatformBootError = null;
let effectiveRuntimeAi = null;
if (require.main === module) {
  try {
    configService.loadSync({ autoMigrate: true });
    configService.projectRuntimeEnvironment(process.env);
    effectiveRuntimeAi = configService.getEffectiveAiConfig();
  } catch (error) {
    // The legacy readers remain available so a configuration problem does not
    // take the known-good provider down. Doctor exposes the actionable failure.
    configPlatformBootError = error;
  }
}
const workoutManager = require("./workout_manager");
const workoutV2 = require("./workout/service");
const healthAnswer = require("./health_answer");
const workoutSetLog = require("./workout/set_log");
let setLogInstance = null;
function setLog() {
  if (!setLogInstance) {
    setLogInstance = workoutSetLog.createSetLog({
      dir: process.env.G2_WORKOUT_SET_LOG_DIR || runtimePaths.vaultPath("PersonalCommandCenter", "02_Workouts"),
    });
  }
  return setLogInstance;
}
let captureSummary = null;
try { captureSummary = require("./conversation_capture_summary"); } catch { captureSummary = null; }

// Created on first use so a provider without the Reader's dependencies still
// starts; the vault root is resolved then, the same way every other store is.
let readerLibraryInstance = null;
// Health: Apple Health exports and Health Auto Export JSON, kept on this PC
// (PersonalCommandCenter/07_Health, gitignored). See tools/health_service.js.
let healthServiceInstance = null;
function healthService() {
  if (!healthServiceInstance) {
    const { createHealthService } = require("./health_service");
    const { defaultStoreDir } = require("./health_import");
    healthServiceInstance = createHealthService({
      // The store is local to this PC (special-category data, kept out of the
      // synced vault); the vault folder is only a drop-off inbox.
      dir: defaultStoreDir(),
      extraInboxes: [runtimePaths.vaultPath("PersonalCommandCenter", "07_Health", "inbox")],
    });
  }
  return healthServiceInstance;
}
function readerLibrary() {
  if (!readerLibraryInstance) {
    const { createReaderLibrary } = require("./reader_library");
    let parseTranscript = null;
    let vaultRoot = runtimePaths.vaultRoot();
    try { parseTranscript = require("./conversation_digest").parseTranscript; } catch { parseTranscript = null; }
    try { vaultRoot = require("./conversation_capture_writer").VAULT_ROOT || vaultRoot; } catch { /* keep runtime root */ }
    readerLibraryInstance = createReaderLibrary({
      dir: process.env.EVEN_BRAIN_READER_DIR || runtimePaths.vaultPath("PersonalCommandCenter", "05_Reader"),
      captureSummary,
      parseTranscript,
      vaultRoot,
    });
  }
  return readerLibraryInstance;
}
// Optional by construction: Search must answer even if the history store is
// unavailable. Every call site treats a missing module as "no history".
let searchHistory = null;
try { searchHistory = require("./search_history"); } catch { searchHistory = null; }
const { answerWorkoutQuestion, isWorkoutQuery } = workoutManager;
const { answerKnowledgeQuestion, answerKnowledgeQuestionDetailed, isKnowledgeQuery, getApiKey, clearApiKeyCache, generateText, indexVault } = require("./knowledge_vault");
const { answerCalendarQuestion, isCalendarQuery, loadDefaultMeetings } = require("./calendar_manager");
const { userTimezone } = require("./user_timezone");
const { syncGoogleCalendar } = require("./google_calendar_sync");
const { sync: syncOutlookCalendar } = require("./sync_outlook_calendar");
const { createLocalActionAndMaybeTodoist, closeTodoistTask, readTodoistCache, refreshTodoistCache, startTodoistAutoRefresh, syncActionFileToTodoist, todoistHealth } = require("./todoist_manager");
const actionSuggestions = require("./action_suggestions");
const { actionToApi, createAction, findActionById, listActions, readActionConfig, summarizeActions, updateAction, completeAction } = require("./actions_manager");
const { processMeetingFile } = require("./meeting_postprocess");
const { runBrainSync, status: brainStatus } = require("./brain_sync");
const { appendQuickActionLog, getQuickAction, listQuickActions, readLog: readQuickActionLog } = require("./quick_actions_manager");
const { askNotebookLm, notebookLmStatus } = require("./notebooklm_manager");
const { findPrepNotes } = require("./meeting_prep_loader");
const { start: startGoogleAuth } = require("./google_oauth_setup");
const { validatePathsSync } = require("./check_even_brain_paths");
const { getMode, listModes } = require("./meeting_modes");
const meetingModeSettings = require("./meeting_mode_settings");
const irisQuickActions = require("./iris_quick_actions");
const g2DisplayCore = require("./g2_display_core.cjs");
const evenBrainToday = require("./even_brain_today");
const providerHealth = require("./provider_health");
const edition = require("./edition");
// "full" or "meetings" (tools/edition.js). Read per call: the System tab can
// change the saved choice while the provider runs.
const currentEdition = () => edition.resolveEdition(configService);
const logRotation = require("./log_rotation");
const vaultIndexWarmer = require("./vault_index_warmer");
const architectureModel = require("./architecture_model_worker");
const businessWorkspaceTools = require("./business_workspace");
const transcriptHygiene = require("./transcript_hygiene");
const { RuntimeLanguageDetector } = require("./runtime_language_detector");
const meetingLanguageModel = require("./meeting_language_model");
const transcriptionConfig = require("./transcription_config");
const { MeetingVad } = require("./meeting_vad");
const { MeetingClock } = require("./meeting_clock");
const sttJournalModule = require("./stt_session_journal");
const { SttSessionJournal } = sttJournalModule;
const { TranscriptStore, REASONS: TRANSCRIPT_REASONS } = require("./transcript_store");
const g2TranscriptCore = require("./g2_transcript_state.cjs");
const { answerPersonQuestion } = require("./person_lookup");
const { SpeakerRegistry, SpeakerTurnStabilizer, appendSpeakerSegment, formatSpeakerSegments, groupTokensBySpeaker, localizedSpeakerLabel, speakerLabelSet } = require("./speaker_diarization");
const interviewPrepPack = require("./interview_prep_pack");
const InterviewerHints = require("./interviewer_hints");
const { LiveProductCase, listScenarios: listLiveCaseScenarios } = require("./live_product_case");
const { CareerEvidence } = require("./career_evidence");
const { InterviewDetector } = require("./interview_detector");
const { PipelineMonitor } = require("./meeting_pipeline");
const vaultAutosave = require("./vault_autosave");
const uiFlows = require("./ui_flows");

// In-memory, per-stage view of the meeting pipeline (see meeting_pipeline.js).
// Declared before logEvent: every logged event also feeds it.
const pipelineMonitor = new PipelineMonitor();

const HOST = (process.env.G2_STATIC_HOST || "127.0.0.1").trim();
const PORT = Number(process.env.G2_STATIC_PORT || "4010");
const OCUCLAW_TOKEN_PATH = path.join(os.homedir(), ".openclaw", "ocuclaw-even-ai-token.txt");
const AGENT_TOKEN_ENV = process.env.EVEN_BRAIN_AGENT_TOKEN || process.env.G2_AGENT_TOKEN || "";
let AGENT_TOKEN = "";
let AGENT_TOKEN_SOURCE = "";
if (require.main === module) {
  try {
    AGENT_TOKEN = configService.getSecret("agents.even_brain.token") || "";
    AGENT_TOKEN_SOURCE = AGENT_TOKEN ? configService.secretStatus("agents.even_brain.token").source : "";
  } catch {}
}
if (!AGENT_TOKEN && AGENT_TOKEN_ENV.trim()) {
  AGENT_TOKEN = AGENT_TOKEN_ENV.trim();
  AGENT_TOKEN_SOURCE = "environment";
}
if (!AGENT_TOKEN && process.env.EVEN_BRAIN_NO_LEGACY !== "1" && fs.existsSync(OCUCLAW_TOKEN_PATH)) {
  try {
    AGENT_TOKEN = fs.readFileSync(OCUCLAW_TOKEN_PATH, "utf8").trim();
    AGENT_TOKEN_SOURCE = OCUCLAW_TOKEN_PATH;
  } catch (e) {}
}
const AGENT_TOKEN_CONFIGURED = Boolean(AGENT_TOKEN);
const MESSAGE = AGENT_TOKEN_CONFIGURED ? "Even Brain provider ready." : "Even Brain agent token not configured.";
const MODEL_ID = process.env.G2_STATIC_MODEL || "openclaw";
const LOG_FILE = process.env.G2_STATIC_LOG_FILE
  || path.join(os.homedir(), ".openclaw", "logs", "g2-command-center-provider.log");
// The packaged app's version, read from the manifest rather than retyped here.
// It was a literal in two places, and the release rule in CLAUDE.md lists six
// files that have to agree on it -- a hand-copied seventh is the one nobody
// remembers to bump, which is how the simulator reported 0.12.4 while the
// glasses were running 0.12.7.
const MOBILE_APP_VERSION = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(__dirname, "meeting-hub-app", "app.json"), "utf8")).version || "unknown");
  } catch {
    return "unknown";
  }
})();
const DISPLAY_SETTINGS_FILE = runtimePaths.vaultPath("99_Config", "even-brain-display-settings.json");
const USER_MEMORY_FILE = runtimePaths.vaultPath("99_Config", "even-brain-user-memory.json");
const VOICE_SETTINGS_FILE = runtimePaths.vaultPath("99_Config", "even-brain-voice-settings.json");
const UI_SETTINGS_FILE = runtimePaths.vaultPath("99_Config", "even-brain-ui-settings.json");
// Overridable so a test run never reads, or rewrites, the language the user
// picked for real meetings.
const MEETING_SETTINGS_FILE = process.env.EVEN_BRAIN_MEETING_SETTINGS_FILE
  || runtimePaths.vaultPath("99_Config", "even-brain-meeting-settings.json");
let g2SimulatorSearchSequence = 0;
let g2SimulatorLastSearchMeta = null;

function prepPerspective(requested, mode = null) {
  if (requested === "interviewer") return "interviewer";
  if (requested === "candidate") return "candidate";
  return getMode(mode || meetingSession?.mode).assistanceStrategy === "interviewer_question"
    ? "interviewer"
    : "candidate";
}

function activePrepFile(perspective) {
  return path.join(
    runtimePaths.vaultRoot(),
    "99_Config",
    perspective === "interviewer" ? "active_interviewer_context.txt" : "active_prep_note.txt",
  );
}

/**
 * Writes the active prep notes and rebuilds what is derived from them: the
 * topic list (background LLM call) and the perspective's knowledge pack.
 */
function applyActivePrep(textToSave, perspective) {
  const prepFile = activePrepFile(perspective);
  fs.mkdirSync(path.dirname(prepFile), { recursive: true });
  fs.writeFileSync(prepFile, textToSave, "utf8");

  meetingSession.extractedTopics = [];
  meetingSession.prepTopicsToken = null;
  const hasKeys = getApiKey("glm") || getApiKey("anthropic") || getApiKey("openai") || getApiKey("gemini");
  if (textToSave.trim() && hasKeys) {
    // In the background (2026-10-03): the save used to wait for this
    // optional LLM call, and with GLM out of balance the cascade made every
    // prep-notes save take ~10 s. The topics land on the session when ready
    // (GET returns them); a late answer for older notes is dropped.
    const extractionToken = Symbol("prep-topics");
    meetingSession.prepTopicsToken = extractionToken;
    const sysPrompt = "Você é um extrator de tópicos. Extraia uma lista em JSON com até 15 palavras-chave ou tópicos importantes (ex: ['orçamento', 'prazo', 'migração']) do texto de preparação fornecido. Retorne APENAS um array JSON de strings, sem formatação markdown.";
    generateText(sysPrompt, textToSave.slice(0, 4000), { maxTokens: 100 })
      .then((response) => {
        if (meetingSession.prepTopicsToken !== extractionToken) return;
        const parsed = JSON.parse(String(response || "").replace(/```json|```/g, "").trim());
        meetingSession.extractedTopics = Array.isArray(parsed) ? parsed.slice(0, 15).map(String) : [];
        console.log("[Prep Notes] Tópicos extraídos:", meetingSession.extractedTopics);
      })
      .catch((e) => console.error("Falha ao extrair tópicos das notas de preparação:", e.message));
  }

  // Auto-build the correct perspective-specific knowledge pack. Candidate
  // preparation and information about a person being interviewed must
  // never share a derived pack.
  //
  // This is
  // the fast deterministic parse (prepared answers, STAR, questions) — the
  // optional LLM enrichment is left for an idle moment, never required.
  try {
    const pack = interviewPrepPack.buildPack(textToSave, {
      perspective,
      role: perspective === "interviewer" ? interviewerHints.config.target_role : interviewCopilot.config.target_role,
      company: perspective === "interviewer" ? interviewerHints.config.company : interviewCopilot.config.target_company,
      language: perspective === "interviewer" ? interviewerHints.config.language : interviewCopilot.config.interview_language,
    });
    if (perspective === "interviewer") {
      interviewerHints.setPack(pack);
    } else {
      interviewPrepPack.savePack(pack, runtimePaths.vaultRoot());
      interviewCopilot.setPack(pack);
    }
  } catch (e) {
    console.error("[Live Hints] auto pack build:", e.message);
  }
}

/** Removes the active prep notes of one perspective and what was derived from them. */
function clearActivePrep(perspective) {
  const prepFile = activePrepFile(perspective);
  if (fs.existsSync(prepFile)) fs.unlinkSync(prepFile);
  if (perspective === "interviewer") {
    interviewerHints.setPack(null);
  } else {
    interviewCopilot.setPack(null);
    const candidatePack = runtimePaths.vaultPath("99_Config", "interview-pack.json");
    if (fs.existsSync(candidatePack)) fs.unlinkSync(candidatePack);
  }
  meetingSession.extractedTopics = [];
  meetingSession.prepTopicsToken = null;
}

let autoPrepInstance = null;
function autoPrep() {
  if (!autoPrepInstance) {
    autoPrepInstance = require("./meeting_auto_prep").createAutoPrep({
      root: runtimePaths.vaultRoot(),
      generateText: (sys, user, opts) => generateText(sys, user, opts),
    });
  }
  return autoPrepInstance;
}

/**
 * A meeting started from a calendar event gets that event's automatic prep in
 * its prep notes (unless the user unticked it). Only a prep already built is
 * used: starting a meeting never waits for a model.
 */
function includeAutoPrepForMeeting(event, perspective) {
  try {
    const autoPrepLib = require("./meeting_auto_prep");
    const prep = autoPrep().get(event);
    if (!prep) {
      // Build it now for the next look at the prep panel; not awaited.
      autoPrep().ensure(event).catch(() => {});
      return false;
    }
    const prepFile = activePrepFile(perspective);
    const current = fs.existsSync(prepFile) ? fs.readFileSync(prepFile, "utf8") : "";
    if (current.includes(`— ${prep.title} (`) && autoPrepLib.hasAutoBlock(current)) return false;
    applyActivePrep(autoPrepLib.withAutoBlock(current, prep), perspective);
    return true;
  } catch (error) {
    console.warn("[Auto Prep] include falhou:", safeError(error));
    return false;
  }
}

/**
 * After a meeting is saved its prep notes go to the history
 * (20_Trabalho/Reunioes/_prep/<mês>/) and the active prep is cleared, so the
 * next interview or meeting starts empty (user request 2026-12-04).
 */
function archiveActivePrepAfterMeeting({ title, calendarEvent, savedPath }) {
  try {
    const texts = {};
    for (const perspective of ["candidate", "interviewer"]) {
      const file = activePrepFile(perspective);
      if (fs.existsSync(file)) texts[perspective] = fs.readFileSync(file, "utf8");
    }
    if (!Object.values(texts).some((t) => String(t || "").trim())) return null;
    const archived = autoPrep().archivePrep({
      texts,
      meeting: {
        title: title || calendarEvent?.title || "",
        date: calendarEvent?.date || "",
        start_time: calendarEvent?.start_time || "",
        note: savedPath ? path.relative(runtimePaths.vaultRoot(), savedPath).replace(/\\/g, "/") : "",
      },
    });
    for (const perspective of Object.keys(texts)) clearActivePrep(perspective);
    if (archived) console.log(`[Prep Notes] Arquivadas em ${archived}`);
    return archived;
  } catch (error) {
    console.warn("[Prep Notes] arquivar falhou:", safeError(error));
    return null;
  }
}

function readMeetingSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(MEETING_SETTINGS_FILE, "utf8"));
    return meetingLanguageModel.createLanguageState(parsed);
  } catch {
    return meetingLanguageModel.createLanguageState({ mode: "auto", selectedLanguage: null });
  }
}

function writeMeetingSettings(input = {}) {
  const current = readMeetingSettings();
  const nextState = meetingLanguageModel.createLanguageState({
    ...current,
    ...input,
    lastManualChangeAt: input.mode === "manual" ? new Date().toISOString() : current.lastManualChangeAt,
    updatedAt: new Date().toISOString(),
    source: input.source || (input.mode === "manual" ? "user" : current.source),
  });
  fs.mkdirSync(path.dirname(MEETING_SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(MEETING_SETTINGS_FILE, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
  return nextState;
}

const meetingLanguageState = readMeetingSettings();

function normalizeUiLanguage(value) {
  const language = String(value || "").trim().toLowerCase().split(/[-_]/)[0];
  return ["pt", "en", "fr"].includes(language) ? language : "en";
}

function normalizeTranscriptFontSize(value) {
  const size = Math.round(Number(value));
  return Number.isFinite(size) ? Math.max(12, Math.min(24, size)) : 18;
}

function normalizeTranscriptAlignment(value) {
  const alignment = String(value || "").trim().toLowerCase();
  return ["left", "center", "right"].includes(alignment) ? alignment : "left";
}

function defaultUiSettings() {
  return {
    language: "en",
    transcriptFontSize: 18,
    transcriptAlignment: "left",
    transcriptPanelOpen: true,
    translationPanelOpen: false,
  };
}

function readUiSettings() {
  let settings;
  try {
    const parsed = JSON.parse(fs.readFileSync(UI_SETTINGS_FILE, "utf8"));
    settings = {
      ...defaultUiSettings(),
      language: normalizeUiLanguage(parsed.language),
      transcriptFontSize: normalizeTranscriptFontSize(parsed.transcriptFontSize),
      transcriptAlignment: normalizeTranscriptAlignment(parsed.transcriptAlignment),
      transcriptPanelOpen: parsed.transcriptPanelOpen !== false,
      translationPanelOpen: parsed.translationPanelOpen === true,
    };
  } catch {
    settings = defaultUiSettings();
  }
  if (configService.loaded) settings.language = normalizeUiLanguage(configService.get("profile.language", settings.language));
  return settings;
}

function writeUiSettings(input = {}) {
  const patch = typeof input === "string" ? { language: input } : input;
  const current = readUiSettings();
  const settings = {
    ...current,
    ...(patch.language !== undefined ? { language: normalizeUiLanguage(patch.language) } : {}),
    ...(patch.transcriptFontSize !== undefined ? { transcriptFontSize: normalizeTranscriptFontSize(patch.transcriptFontSize) } : {}),
    ...(patch.transcriptAlignment !== undefined ? { transcriptAlignment: normalizeTranscriptAlignment(patch.transcriptAlignment) } : {}),
    ...(patch.transcriptPanelOpen !== undefined ? { transcriptPanelOpen: patch.transcriptPanelOpen !== false } : {}),
    ...(patch.translationPanelOpen !== undefined ? { translationPanelOpen: patch.translationPanelOpen === true } : {}),
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(UI_SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(UI_SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  if (patch.language !== undefined && configService.loaded) {
    configService.update({ profile: { language: settings.language } });
  }
  return settings;
}

// --- Calendar auto-refresh (Google + Outlook) --------------------------------
// The dashboard used to serve a stale calendar cache that only refreshed when a
// full Brain Sync ran (Google), and Outlook only refreshed via a separate
// OS-level Scheduled Task every 4 hours. The provider now refreshes BOTH
// providers together on its own: at startup and on the same periodic timer
// (default 15 min), plus on-demand via POST /v1/calendar/refresh. Each
// provider is independent — one failing (e.g. Google needing reauth) never
// blocks or clears the other's cache. calendar_manager.js merges both
// providers' cache files at read time (GET /v1/calendar/events).
const CALENDAR_REFRESH_INTERVAL_MS = Number(process.env.G2_CALENDAR_REFRESH_MS || 15 * 60 * 1000);
const calendarSyncState = {
  running: false,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  meetings: 0,
  google: { lastAttemptAt: null, lastSuccessAt: null, lastError: null, meetings: 0 },
  outlook: { lastAttemptAt: null, lastSuccessAt: null, lastError: null, meetings: 0, sources: [] },
};

async function refreshCalendarCache(reason = "timer") {
  // Recording is the highest-priority workload in Even Brain. Calendar parsing
  // can involve large ICS files and must never compete with live audio/STT.
  if (meetingSession?.recording) return { skipped: true, reason: "meeting_recording" };
  if (calendarSyncState.running) return { skipped: true, reason: "in_flight" };
  calendarSyncState.running = true;
  const attemptedAt = new Date().toISOString();
  calendarSyncState.lastAttemptAt = attemptedAt;
  calendarSyncState.google.lastAttemptAt = attemptedAt;
  calendarSyncState.outlook.lastAttemptAt = attemptedAt;
  try {
    const [googleResult, outlookResult] = await Promise.allSettled([
      syncGoogleCalendar(),
      syncOutlookCalendar(),
    ]);

    let googleValue = googleResult.status === "fulfilled" ? googleResult.value : { synced: false, error: googleResult.reason?.message };
    let outlookValue = outlookResult.status === "fulfilled" ? outlookResult.value : { synced: false, error: outlookResult.reason?.message };

    if (googleValue.synced) {
      calendarSyncState.google.lastSuccessAt = new Date().toISOString();
      calendarSyncState.google.lastError = null;
      calendarSyncState.google.meetings = googleValue.meetings.length;
      console.log(`[Calendar] Google atualizado (${reason}): ${googleValue.meetings.length} eventos.`);
    } else if (googleValue.reason !== "not_configured") {
      calendarSyncState.google.lastError = googleValue.error || googleValue.reason || "unknown";
      console.warn(`[Calendar] Google sync falhou (${reason}): ${calendarSyncState.google.lastError}`);
    }

    if (outlookValue.synced) {
      calendarSyncState.outlook.lastSuccessAt = new Date().toISOString();
      calendarSyncState.outlook.lastError = null;
      calendarSyncState.outlook.meetings = outlookValue.meetings.length;
      calendarSyncState.outlook.sources = outlookValue.sources || [];
      console.log(`[Calendar] Outlook atualizado (${reason}): ${outlookValue.meetings.length} eventos (${(outlookValue.sources || []).map(s => s.label).join(", ")}).`);
    } else if (outlookValue.reason !== "not_configured") {
      calendarSyncState.outlook.lastError = outlookValue.error || outlookValue.reason || "unknown";
      calendarSyncState.outlook.sources = outlookValue.sources || [];
      console.warn(`[Calendar] Outlook sync falhou (${reason}): ${calendarSyncState.outlook.lastError}`);
    }

    const anySynced = googleValue.synced || outlookValue.synced;
    if (anySynced) {
      calendarSyncState.lastSuccessAt = new Date().toISOString();
      calendarSyncState.lastError = null;
    } else {
      calendarSyncState.lastError = calendarSyncState.google.lastError || calendarSyncState.outlook.lastError || null;
    }
    calendarSyncState.meetings = (loadDefaultMeetings() || { meetings: [] }).meetings.length;

    return { synced: anySynced, google: googleValue, outlook: outlookValue, meetings: calendarSyncState.meetings };
  } catch (error) {
    calendarSyncState.lastError = error.message;
    console.error(`[Calendar] Sync erro (${reason}):`, error.message);
    return { synced: false, reason: "error", error: error.message };
  } finally {
    calendarSyncState.running = false;
  }
}

function logEvent(event) {
  // Rotates at 8 MB, keeping three generations. This file had been appended to
  // since 17 June and reached 10 MB; a log that size is one nobody greps, and
  // every diagnosis in this project so far has come from grepping it.
  // appendLine never throws — logging must not break the local provider.
  const entry = { time: new Date().toISOString(), ...event };
  logRotation.appendLine(LOG_FILE, JSON.stringify(entry));
  pipelineMonitor.record(entry);
}

// Who is allowed to read this API from a browser.
//
// Every JSON response used to carry `access-control-allow-origin: *`. Combined
// with an API that has no authentication, that meant ANY page the user happened
// to visit could read the whole vault — meetings, transcripts, search, notes —
// with a plain fetch, and the browser would hand it the body. Binding to
// 127.0.0.1 does not help: the request comes from the user's own browser.
//
// The allowlist is deliberately wide enough to keep every real client working,
// because a policy that breaks the phone would just get reverted:
//   - localhost / 127.0.0.1 / ::1 on ANY port (the Hub app, a dev server)
//   - private LAN ranges (the phone reaching the provider over Wi-Fi)
//   - anything in server.trustedOrigins
// and nothing else. A remote site gets no ACAO header at all, so the browser
// refuses to let it read the response.
const PRIVATE_HOST_RE = /^(?:localhost|127\.0\.0\.1|::1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;

function trustedOriginList(service) {
  try {
    const value = (service || configService).get("server.trustedOrigins", []);
    return Array.isArray(value) ? value.filter(Boolean).map(String) : [];
  } catch { return []; }
}

/** The origin to echo back, or null when the caller may not read the response. */
function allowedOrigin(originHeader, service) {
  const raw = String(originHeader || "").trim();
  if (!raw || raw === "null") return null;
  let parsed;
  try { parsed = new URL(raw); } catch { return null; }
  if (PRIVATE_HOST_RE.test(parsed.hostname)) return raw;
  return trustedOriginList(service).includes(raw) ? raw : null;
}

/**
 * Reject a DNS-rebinding attempt.
 *
 * An attacker points a domain they control at 127.0.0.1; the browser then
 * treats their page as same-origin with this server and CORS stops applying.
 * The defence is the Host header: a real local client asks for an IP or
 * localhost, never for someone else's domain name.
 */
function hostHeaderAllowed(hostHeader) {
  const host = String(hostHeader || "").trim();
  if (!host) return true;
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (!name) return true;
  if (PRIVATE_HOST_RE.test(name) || PRIVATE_HOST_RE.test(`[${name}]`)) return true;
  // A bare IPv4/IPv6 literal is fine: rebinding needs a NAME.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name) || /^[0-9a-f:]+$/i.test(name)) return true;
  return false;
}

function corsHeadersFor(res) {
  const origin = res && res.__allowOrigin;
  if (!origin) return { vary: "Origin" };
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,PATCH,OPTIONS",
    "access-control-allow-headers": "content-type,authorization",
    vary: "Origin",
  };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...corsHeadersFor(res),
  });
  res.end(payload);
}

function envelope({ ok = true, source, status = "ok", configured = true, last_sync_at = null, data = null, error = null }) {
  return { ok, source, status, configured, last_sync_at, data, error };
}

function safeError(error) {
  return error && error.message ? error.message : String(error || "unknown error");
}

function withHardTimeout(promise, ms, label = "operation") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function tokenStatus() {
  return {
    configured: AGENT_TOKEN_CONFIGURED,
    source: AGENT_TOKEN_SOURCE || "not_configured",
    value_printed: false,
  };
}

function defaultDisplaySettings() {
  return {
    enabled_pages: ["home", "agenda", "actions", "brain_search", "workout", "conversas", "system"],
    menu_order: ["home", "agenda", "actions", "brain_search", "workout", "conversas", "system"],
    max_menu_items: 7,
    home_layout: "next_meeting_top_action_status",
    show_agenda: true,
    show_actions: true,
    show_brain_search: true,
    show_workout: true,
    show_conversas: true,
    show_system_health: true,
    show_checkout_atlas: false,
    show_notebooklm_source_labels: true,
    answer_length: "short",
    debug_mode: false,
    status_indicators: true,
    auto_refresh_interval_seconds: 30,
    offline_fallback: "show_clear_unavailable_state",
    updated_at: null,
  };
}

function readDisplaySettings() {
  const defaults = defaultDisplaySettings();
  let settings = defaults;
  if (!fs.existsSync(DISPLAY_SETTINGS_FILE)) {
    settings = defaults;
  } else {
    try {
      const loaded = JSON.parse(fs.readFileSync(DISPLAY_SETTINGS_FILE, "utf8").replace(/^\uFEFF/, ""));
      settings = { ...defaults, ...loaded };
    } catch (error) {
      settings = { ...defaults, config_error: safeError(error) };
    }
  }
  if (configService.loaded) {
    settings.answer_length = configService.get("devices.g2.display.answerLength", settings.answer_length);
    settings.status_indicators = configService.get("devices.g2.display.statusIndicators", settings.status_indicators);
  }
  return settings;
}

function writeDisplaySettings(input) {
  const next = {
    ...defaultDisplaySettings(),
    ...readDisplaySettings(),
    ...input,
    updated_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(DISPLAY_SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(DISPLAY_SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  if (configService.loaded && (input.answer_length !== undefined || input.status_indicators !== undefined)) {
    configService.update({ devices: { g2: { display: {
      answerLength: next.answer_length,
      statusIndicators: next.status_indicators !== false,
    } } } });
  }
  return next;
}

function defaultVoiceSettings() {
  return {
    stt_provider: "auto",
    max_capture_seconds: 7,
    search_timeout_ms: 28000,
    endpoint_sensitivity: "auto",
    conversation_context: "Even Brain pesquisa sobre vault, reunioes, acoes, agenda, treinos, projetos e memoria do usuario.",
    auto_start_on_glasses_launch: true,
    even_ai_listen: true,
    agent_mode: "automatic",
    agent_timeout_ms: 6000,
    agent_failure_threshold: 2,
    agent_recovery_successes: 2,
    updated_at: null,
  };
}

function readVoiceSettings() {
  const defaults = defaultVoiceSettings();
  if (!fs.existsSync(VOICE_SETTINGS_FILE)) return defaults;
  try {
    const loaded = JSON.parse(fs.readFileSync(VOICE_SETTINGS_FILE, "utf8").replace(/^\uFEFF/, ""));
    return { ...defaults, ...loaded };
  } catch (error) {
    return { ...defaults, config_error: safeError(error) };
  }
}

function writeVoiceSettings(input) {
  const current = readVoiceSettings();
  const requestedMode = String(input.agent_mode ?? current.agent_mode ?? "automatic");
  const agentMode = ["automatic", "even_brain_only", "even_ai_only"].includes(requestedMode)
    ? requestedMode
    : "automatic";
  const next = {
    ...defaultVoiceSettings(),
    ...current,
    ...input,
    max_capture_seconds: Math.max(3, Math.min(20, Number(input.max_capture_seconds ?? current.max_capture_seconds ?? 7))),
    search_timeout_ms: Math.max(5000, Math.min(60000, Number(input.search_timeout_ms ?? current.search_timeout_ms ?? 28000))),
    agent_mode: agentMode,
    agent_timeout_ms: Math.max(3000, Math.min(15000, Number(input.agent_timeout_ms ?? current.agent_timeout_ms ?? 6000))),
    agent_failure_threshold: 2,
    agent_recovery_successes: 2,
    updated_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(VOICE_SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(VOICE_SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

function getSttApiKey(name) {
  return getApiKey(name);
}

function readUserMemory() {
  const empty = { facts: [], updated_at: null };
  try {
    if (!fs.existsSync(USER_MEMORY_FILE)) return empty;
    const loaded = JSON.parse(fs.readFileSync(USER_MEMORY_FILE, "utf8").replace(/^\uFEFF/, ""));
    return {
      facts: Array.isArray(loaded.facts) ? loaded.facts : [],
      updated_at: loaded.updated_at || null,
    };
  } catch {
    return empty;
  }
}

function writeUserMemory(memory) {
  const next = {
    facts: Array.isArray(memory.facts) ? memory.facts.slice(0, 250) : [],
    updated_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(USER_MEMORY_FILE), { recursive: true });
  fs.writeFileSync(USER_MEMORY_FILE, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

function isLearningOrCorrection(text) {
  return /\b(errado|correcao|corre[cç][aã]o|corrija|aprenda|lembre|na verdade|guarde isso|meu projeto|meus projetos)\b/i
    .test(String(text || ""));
}

function rememberUserFact(text, meta = {}) {
  const fact = String(text || "").replace(/\s+/g, " ").trim();
  if (!fact) return null;
  const memory = readUserMemory();
  const item = {
    id: `mem-${Date.now()}`,
    created_at: new Date().toISOString(),
    source: meta.source || "chat",
    project: meta.project || "",
    text: fact,
  };
  memory.facts.unshift(item);
  writeUserMemory(memory);
  try {
    const memoryNote = runtimePaths.vaultPath("00_Inbox", "even_brain_user_memory.md");
    fs.mkdirSync(path.dirname(memoryNote), { recursive: true });
    fs.appendFileSync(memoryNote, `\n## ${item.created_at}\n- ${fact}\n`, "utf8");
  } catch {}
  return item;
}

// Whistling, a cough, or a question the microphone clipped in half all arrive
// as a short run of words. Answering one of those means inventing a subject,
// which is how "Treino B" ended up on the glasses after a query that was never
// finished. Two real words, or one long one, is the floor — deliberately low,
// because "quem e Secondary?" and "meu treino?" are legitimate questions.
const STT_FILLER = /^(uh+|um+|ah+|eh+|hm+|hum+|mm+|ok|okay|tá|ta|sim|nao|não|obrigado|thanks|thank you|you|bye|tchau)$/i;

function isAnswerableQuery(text) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (cleaned.length < 4) return false;
  const words = cleaned.split(" ").filter((word) => !STT_FILLER.test(word.replace(/[.,!?;:]+$/g, "")));
  if (!words.length) return false;
  if (words.length === 1) return words[0].replace(/[.,!?;:]+$/g, "").length >= 6;
  return true;
}

// --- Search history ---------------------------------------------------------
//
// Both helpers are total: Search must answer even when the history store is
// missing, unreadable or full. Losing a history entry is a nuisance; failing an
// answer because of one is not acceptable.

function rememberSearchInHistory(input = {}) {
  if (!searchHistory) return null;
  // Health answers carry Apple Health numbers. search-history.json lives in the
  // vault and is auto-committed, so they must never be recorded here.
  if (input.origin === "health" || input.sourceType === "health") return null;
  try {
    return searchHistory.record({
      question: input.question,
      answer: input.response || input.answer,
      shortAnswer: input.shortAnswer,
      sourceType: input.sourceType,
      sources: input.sources,
      surface: input.surface || "web",
      ok: input.ok !== false,
    });
  } catch (error) {
    logEvent({ event: "search_history_write_failed", error: safeError(error) });
    return null;
  }
}

/**
 * Earlier questions about the same subject.
 *
 * `minAgeMs` is two minutes: "you asked this before" has to mean before, not
 * the retry you made ten seconds ago because the first answer was cut off.
 */
function relatedSearches(question, limit = 3) {
  if (!searchHistory) return [];
  try {
    return searchHistory.related(question, { limit, minAgeMs: 120000 }).map((entry) => ({
      question: entry.question,
      answer: entry.shortAnswer || entry.answer,
      at: entry.at,
      askedCount: Number(entry.askedCount || 1),
      sourceType: entry.sourceType || "",
      shared: entry.shared || [],
      strength: Number(entry.strength || 1),
    }));
  } catch {
    return [];
  }
}

function recentMemoryContext(limit = 8) {
  const facts = readUserMemory().facts.slice(0, limit);
  if (!facts.length) return "";
  return facts.map((fact) => `- ${fact.text}`).join("\n");
}

function compactLine(value, max = 42) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

function normalizeMeetings(input) {
  if (Array.isArray(input)) return input;
  // No calendar connected yet (a fresh install) loads as null.
  if (!input || typeof input !== "object") return [];
  if (Array.isArray(input.meetings)) return input.meetings;
  if (Array.isArray(input.events)) return input.events;
  return [];
}

function meetingStartMs(meeting, timezone = userTimezone()) {
  const date = meeting.date || meeting.start_date || meeting.day;
  const time = meeting.start_time || meeting.time || "00:00";
  if (!date) return 0;
  const timeStr = String(time).slice(0, 5);
  try {
    const localDate = new Date(`${date}T${timeStr}:00Z`);
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hour12: false,
    });
    const parts = formatter.formatToParts(localDate);
    const year = parseInt(parts.find((p) => p.type === "year").value, 10);
    const month = parseInt(parts.find((p) => p.type === "month").value, 10);
    const day = parseInt(parts.find((p) => p.type === "day").value, 10);
    const hour = parseInt(parts.find((p) => p.type === "hour").value, 10);
    const minute = parseInt(parts.find((p) => p.type === "minute").value, 10);

    const targetDateUTC = Date.UTC(
      parseInt(date.slice(0, 4), 10),
      parseInt(date.slice(5, 7), 10) - 1,
      parseInt(date.slice(8, 10), 10),
      parseInt(timeStr.slice(0, 2), 10),
      parseInt(timeStr.slice(3, 5), 10),
      0
    );
    
    const formattedDateUTC = Date.UTC(year, month - 1, day, hour, minute, 0);
    const offsetMs = formattedDateUTC - localDate.getTime();
    
    return targetDateUTC - offsetMs;
  } catch (error) {
    const value = new Date(`${date}T${timeStr}:00`).getTime();
    return Number.isFinite(value) ? value : 0;
  }
}

// The meeting status is polled every ~1.3 s by the capture alone, and this
// parsed every calendar entry (900+) with Intl on each call: ~0.7 s of every
// 70 s on the live provider. The calendar changes a few times a day.
const UPCOMING_MEETINGS_TTL_MS = 30_000;
let upcomingMeetingsCache = { at: 0, list: null };
function upcomingMeetings(limit = 3) {
  try {
    const now = Date.now();
    if (!upcomingMeetingsCache.list || now - upcomingMeetingsCache.at > UPCOMING_MEETINGS_TTL_MS) {
      const loaded = loadDefaultMeetings();
      const timezone = loaded?.timezone || userTimezone();
      const list = normalizeMeetings(loaded)
        .map((meeting) => ({ meeting, startMs: meetingStartMs(meeting, timezone) }))
        .filter((entry) => entry.startMs >= now - 5 * 60 * 1000)
        .sort((a, b) => a.startMs - b.startMs);
      upcomingMeetingsCache = { at: now, list };
    }
    return upcomingMeetingsCache.list
      .filter((entry) => entry.startMs >= now - 5 * 60 * 1000)
      .slice(0, limit)
      .map((entry) => entry.meeting);
  } catch {
    return [];
  }
}

function isInformativeMeeting(meeting) {
  const title = String(meeting.title || "").trim().toLowerCase();
  // Imported/shared calendars often redact private titles to Busy/Tentative.
  // Those blocks are still essential agenda information and must remain visible
  // in the cockpit. Only genuinely free/available slots are non-events.
  return Boolean(title) && !["free", "available"].includes(title);
}

function displayPreviewSnapshot() {
  const settings = readDisplaySettings();
  let brain = null;
  let meetings = [];
  let actions = [];
  let workout = null;
  let notebook = { ready: false, reason: "not_checked" };

  try { brain = brainStatus({ fast: true, includeInlineTasks: false }); } catch (error) { brain = { error: safeError(error) }; }
  try { meetings = upcomingMeetings(10).filter(isInformativeMeeting).slice(0, 3); } catch {}
  try { actions = listActions({ status: "open", includeInlineTasks: false }).slice(0, 3); } catch {}
  try {
    const WORKOUT_DIR = runtimePaths.vaultPath("PersonalCommandCenter", "02_Workouts");
    const plan = workoutManager.loadPlan(path.join(WORKOUT_DIR, "workouts.json"));
    const session = workoutManager.loadSession(path.join(WORKOUT_DIR, "current-session.json")) || {};
    const today = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const scheduled = workoutManager.scheduledWorkout(plan, workoutManager.weekdayKey(todayStr, plan.timezone || userTimezone()), {
      lastWorkoutId: workoutManager.lastCompletedWorkoutId(path.join(WORKOUT_DIR, "workout-history.json")),
    });
    const active = session.active ? workoutManager.workoutById(plan, session.workout_id) : null;
    workout = {
      session,
      todayWorkout: scheduled.workout || null,
      activeWorkout: active,
      currentExercise: active?.exercises?.[session.current_exercise_index || 0] || null,
    };
  } catch (error) {
    workout = { error: safeError(error) };
  }

  const nextMeeting = meetings[0];
  const vaultStatus = brain.vault.notes !== undefined ? `${brain.vault.notes} notes` : (brain.error ? "error" : "ok");
  const header = "EVEN BRAIN · HOME";
  const body = [
    nextMeeting && settings.show_agenda ? `Next: ${compactLine(`${nextMeeting.start_time || ""} ${nextMeeting.title || ""}`, 38)}` : "Agenda: sem proximos eventos",
    settings.show_actions ? `Actions: ${actions.length} abertas` : null,
    settings.show_workout && workout.currentExercise ? `Workout: ${compactLine(workout.currentExercise.name, 34)}` : (settings.show_workout && workout.todayWorkout ? `Workout: ${compactLine(workout.todayWorkout.name, 34)}` : "Workout: inactive"),
    `Vault: ${vaultStatus}`,
  ].filter(Boolean).join("\n");

  return {
    ok: true,
    source: "even_brain",
    canvas: { width: 576, height: 288, greyscale: "4-bit-compatible", background_fill: false },
    settings,
    pages: settings.menu_order,
    header,
    body,
    footer: "Tap select · Scroll menu",
    data: {
      meetings,
      actions: actions.map((action) => ({ title: action.metadata.title || action.title, priority: action.metadata.priority || "" })),
      workout,
      notebook,
      brain_status: brain.state.last_status || (brain.error ? "error" : "unknown"),
    },
  };
}

function safeRun(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

function lastLine(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const parts = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : text;
}

function workoutFilesForProfile(profile = "primary") {
  const isSecondary = profile === "secondary" || profile === "secondary";
  const WORKOUT_DIR = runtimePaths.vaultPath("PersonalCommandCenter", "02_Workouts");
  return {
    isSecondary,
    dir: WORKOUT_DIR,
    planFile: isSecondary ? path.join(WORKOUT_DIR, "workouts_secondary.json") : path.join(WORKOUT_DIR, "workouts.json"),
    sessionFile: isSecondary ? path.join(WORKOUT_DIR, "current-session-secondary.json") : path.join(WORKOUT_DIR, "current-session.json"),
    historyJsonFile: isSecondary ? path.join(WORKOUT_DIR, "workout-history-secondary.json") : path.join(WORKOUT_DIR, "workout-history.json"),
    historyMdFile: isSecondary ? path.join(WORKOUT_DIR, "workout-history-secondary.md") : path.join(WORKOUT_DIR, "workout-history.md"),
  };
}

// The Resumo page needs both periods at once, and loadCaptureNotes() walks every
// captured note, so build them together and hold the result for a few minutes.
let conversationSummaryCache = { at: 0, value: null };
const CONVERSATION_SUMMARY_TTL_MS = 5 * 60_000;

function conversationSummaryCached() {
  const now = Date.now();
  if (conversationSummaryCache.value && now - conversationSummaryCache.at < CONVERSATION_SUMMARY_TTL_MS) {
    return conversationSummaryCache.value;
  }
  let value = { day: { total: 0, projects: [] }, week: { total: 0, projects: [] } };
  try {
    if (captureSummary) {
      const notes = captureSummary.loadCaptureNotes();
      const today = captureSummary.todayParis();
      // Attach the cached asked/answered/considerations digests. Without this
      // EB-Mobile and EB-Display received conversations carrying only
      // `firstQuestion`, which is why their sumexamples were the question and
      // nothing else while EB-Web's were complete. Read-only and synchronous:
      // the digests are already on disk, one LLM call each, cached against
      // content_hash. See SUMMARY_WEB_REFERENCE.md.
      const attach = typeof captureSummary.attachCachedDigests === "function"
        ? (summary) => captureSummary.attachCachedDigests(summary)
        : (summary) => summary;
      value = {
        day: attach(captureSummary.summarizeDay(today, notes)),
        week: attach(captureSummary.summarizeWeek(today, notes)),
      };
    }
  } catch (error) {
    value = { day: { total: 0, projects: [] }, week: { total: 0, projects: [] }, error: safeError(error) };
  }
  conversationSummaryCache = { at: now, value };
  try { nudgePendingDigests(value); } catch { /* a nudge never fails a read */ }
  return value;
}

// The glasses and the phone only read digests; the capture server writes them,
// and only when EB-Web opened that summary. A chat read only on the glasses
// stayed "SUMMARY PENDING" until the evening routine. A pending digest seen
// here asks the capture server for it (its job skips what is already cached),
// at most every 15 minutes per period; the next summary refresh shows it.
const DIGEST_NUDGE_MS = 15 * 60_000;
const digestNudgedAt = { day: 0, week: 0 };
function nudgePendingDigests(value) {
  for (const period of ["day", "week"]) {
    // Stale: shown, but written without the chat's earlier history.
    const coverage = value?.[period]?.digest_coverage;
    const pending = Number(coverage?.pending || 0) + Number(coverage?.stale || 0);
    if (!pending || Date.now() - digestNudgedAt[period] < DIGEST_NUDGE_MS) continue;
    let token = "";
    try { token = configService.getSecret("capture.shared_token") || ""; } catch { /* capture not set up */ }
    if (!token) continue;
    digestNudgedAt[period] = Date.now();
    const request = http.get({
      host: "127.0.0.1",
      port: 4025,
      path: `/v1/capture/summary?period=${period}`,
      headers: { "x-even-capture-token": token },
      timeout: 20_000,
    }, (response) => response.resume());
    request.on("timeout", () => request.destroy());
    request.on("error", () => { /* capture server down: the capture watchdog restarts it */ });
  }
}

function loadWorkoutSnapshot(profile = "primary") {
  const files = workoutFilesForProfile(profile);
  const plan = workoutManager.loadPlan(files.planFile);
  const session = workoutManager.loadSession(files.sessionFile) || {};
  const timezone = plan.timezone || userTimezone();
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const scheduled = workoutManager.scheduledWorkout(plan, workoutManager.weekdayKey(todayStr, timezone), {
    lastWorkoutId: workoutManager.lastCompletedWorkoutId(files.historyJsonFile),
  });
  let activeWorkout = null;
  let currentExercise = null;
  let restRemaining = 0;

  if (session.active) {
    activeWorkout = workoutManager.workoutById(plan, session.workout_id);
    if (activeWorkout && activeWorkout.exercises) {
      currentExercise = activeWorkout.exercises[session.current_exercise_index] || null;
    }
    if (session.rest_started_at && session.rest_seconds != null) {
      const restStarted = new Date(session.rest_started_at).getTime();
      const elapsed = Math.max(0, Math.floor((Date.now() - restStarted) / 1000));
      restRemaining = Math.max(0, session.rest_seconds - elapsed);
    }
  }

  return {
    profile: files.isSecondary ? "secondary" : "primary",
    plan,
    session,
    todayWorkout: scheduled ? scheduled.workout : null,
    activeWorkout,
    currentExercise,
    nextExercise: activeWorkout?.exercises?.[Number(session.current_exercise_index || 0) + 1] || null,
    exerciseCount: activeWorkout?.exercises?.length || 0,
    restRemaining,
  };
}

function executeWorkoutForSimulator(effect = {}) {
  const profile = effect.profile || "primary";
  const files = workoutFilesForProfile(profile);
  const opts = {
    file: files.planFile,
    sessionFile: files.sessionFile,
    historyJsonFile: files.historyJsonFile,
    historyMdFile: files.historyMdFile,
    workoutCode: effect.workoutCode,
  };
  if (effect.action === "start") return workoutManager.startWorkout(opts);
  if (effect.action === "next") return workoutManager.nextExercise(opts);
  if (effect.action === "rest-start") return workoutManager.startRest(opts);
  if (effect.action === "rest-skip") return workoutManager.skipRest(opts);
  if (effect.action === "end") return workoutManager.endWorkout(opts);
  if (effect.action === "reset") {
    fs.writeFileSync(files.sessionFile, JSON.stringify(workoutManager.defaultSession(), null, 2), "utf8");
    return "Treino resetado com sucesso.";
  }
  throw new Error(`Acao de treino invalida: ${effect.action}`);
}

function completeActionForSimulator(effect = {}) {
  const target = effect.file || effect.id || "";
  if (!target) return null;
  const result = completeAction(target);
  invalidateSnapshotContext(); // the glasses must not show the completed action again
  if (result.metadata && result.metadata.todoist_task_id) {
    closeTodoistTask(result.metadata.todoist_task_id)
      .catch((err) => console.error(`[Todoist] Falha ao fechar via simulador: ${err.message}`));
  }
  return result;
}

// The vault-reading half of the glasses/app context, cached and shared.
//
// 2026-10-14: every call to buildG2SimulatorContext() re-read every action note
// (twice), every captured AI chat, the brain sync state and the calendar —
// 13-20 s of synchronous file reads on the OneDrive-backed vault, measured on
// the live provider. It ran on every /v1/meeting/stream connection, every
// simulator read and every glasses gesture, about once a minute, and froze the
// whole process each time: audio queued up in the capture and was thrown away,
// Deepgram's KeepAlive timer missed its 10 s window, Soniox lagged 3 s, and
// meetings reached the provider with 53-79% of their audio. Live meeting state
// is NOT in here; it is read fresh on every call below.
const G2_HEAVY_CONTEXT_TTL_MS = Number(process.env.G2_HEAVY_CONTEXT_TTL_MS || 60_000);
const G2_HEAVY_CONTEXT_TTL_RECORDING_MS = Number(process.env.G2_HEAVY_CONTEXT_TTL_RECORDING_MS || 10 * 60_000);
let g2HeavyContextCache = { at: 0, profile: "", value: null, inFlight: null };

function invalidateG2HeavyContext() {
  g2HeavyContextCache = { at: 0, profile: "", value: null, inFlight: null };
}

async function g2HeavyContext(profile) {
  const ttl = meetingSession.recording ? G2_HEAVY_CONTEXT_TTL_RECORDING_MS : G2_HEAVY_CONTEXT_TTL_MS;
  const cache = g2HeavyContextCache;
  if (cache.value && cache.profile === profile && Date.now() - cache.at < ttl) return cache.value;
  if (cache.inFlight && cache.profile === profile) return cache.inFlight;
  const inFlight = (async () => {
    const brain = safeRun(() => brainStatus({ fast: true, includeInlineTasks: false }), { error: "brain_status_unavailable", state: {} });
    const today = safeRun(() => buildTodayPayload(profile), null);
    const calendarLoaded = safeRun(() => loadDefaultMeetings(), null);
    const actionList = safeRun(() => listActions({ status: "open", includeInlineTasks: false }), []);
    const notebook = await notebookLmStatus({ timeoutMs: 1000 })
      .catch((error) => ({ ready: false, reason: safeError(error) || "offline" }));
    const meetingBrief = safeRun(() => businessWorkspaceTools.buildMeetingBrief(), null);
    const businessOverview = safeRun(() => businessWorkspaceTools.businessOverview({ notebookHealth: notebook }), {});
    const jira = safeRun(() => businessWorkspaceTools.jiraFocus(), { counts: {}, health: { status: "unavailable" } });
    const decisions = safeRun(() => businessWorkspaceTools.listDecisions({ limit: 3 }), []);
    const todoist = safeRun(() => todoistHealth(), { status: "unknown", counts: { active: 0, today: 0 } });
    const conversationsToday = (() => {
      try { return captureSummary ? captureSummary.todayDigestCached() : { total: 0, grandTotal: 0, projects: [] }; }
      catch { return { total: 0, grandTotal: 0, projects: [] }; }
    })();
    const conversationsSummary = safeRun(() => conversationSummaryCached(), null);
    const systemHealth = safeRun(() => collectSystemHealth(), null);
    return { brain, today, calendarLoaded, actionList, notebook, meetingBrief, businessOverview, jira, decisions, todoist, conversationsToday, conversationsSummary, systemHealth };
  })();
  g2HeavyContextCache = { at: 0, profile, value: null, inFlight };
  try {
    const value = await inFlight;
    if (g2HeavyContextCache.inFlight === inFlight) g2HeavyContextCache = { at: Date.now(), profile, value, inFlight: null };
    return value;
  } catch (error) {
    if (g2HeavyContextCache.inFlight === inFlight) invalidateG2HeavyContext();
    throw error;
  }
}

async function buildG2SimulatorContext(stateOverride = null) {
  const state = stateOverride || g2SimulatorState || g2DisplayCore.defaultState();
  const heavy = await g2HeavyContext(state.workoutProfileSelected || "primary");
  const brain = heavy.brain;
  const today = heavy.today;
  const calendarLoaded = heavy.calendarLoaded;
  const allMeetings = normalizeMeetings(calendarLoaded).filter(isInformativeMeeting);
  const listDate = today?.nextMeeting?.date || today?.dateKey || "";
  const meetings = listDate
    ? allMeetings.filter((meeting) => String(meeting.date || "") === listDate)
      .sort((a, b) => meetingStartMs(a, calendarLoaded?.timezone || userTimezone()) - meetingStartMs(b, calendarLoaded?.timezone || userTimezone()))
    : [];
  const tomorrowKey = today?.dateKey
    ? new Date(`${today.dateKey}T12:00:00Z`).toISOString().slice(0, 10)
    : "";
  const nextDayKey = tomorrowKey
    ? new Date(new Date(`${tomorrowKey}T12:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10)
    : "";
  const meetingListLabel = listDate === today?.dateKey ? "Today" : (listDate === nextDayKey ? "Tomorrow" : listDate);
  const actions = (heavy.actionList || [])
    .map((action) => ({
      file: action.file,
      title: action.metadata?.title || action.title || "",
      status: action.metadata?.status || action.status || "open",
      metadata: action.metadata || {},
    }));
  const notebook = heavy.notebook;
  const workout = safeRun(() => loadWorkoutSnapshot(state.workoutProfileSelected || "primary"), null);
  const meetingBrief = heavy.meetingBrief;
  const businessOverview = heavy.businessOverview || {};
  const qaCurrent = safeRun(() => qaEngine?.getCurrent?.() || businessOverview.currentQaCue || null, null);
  const jira = heavy.jira;
  const decisions = heavy.decisions;
  const todoist = heavy.todoist;
  const displaySettings = readDisplaySettings();
  const order = Array.isArray(displaySettings.menu_order) ? displaySettings.menu_order.join(" > ") : "default";
  const startedAtMs = meetingSession?.startedAt ? new Date(meetingSession.startedAt).getTime() : 0;
  const durationSec = startedAtMs ? Math.max(0, Math.round((Date.now() - startedAtMs) / 1000)) : 0;
  const latestCue = meetingState.cues[0] || null;
  const meetingDisplay = meetingDisplayState();

  let lastSyncMinutesStr = "N/A";
  if (brain?.state?.last_run_at) {
    const diffMins = Math.max(0, Math.round((Date.now() - new Date(brain.state.last_run_at).getTime()) / 60000));
    lastSyncMinutesStr = `${diffMins} min atras`;
  }

  return {
    providerHttpUrl: `http://${HOST}:${PORT}/v1`,
    appVersion: MOBILE_APP_VERSION,
    brainStatus: brain,
    uiLanguage: readUiSettings().language,
    recording: !!meetingSession.recording,
    ...interviewG2Context(),
    meetingTitle: meetingSession.meetingTitle || "",
    durationSec,
    lastMeetingSentence: lastLine(meetingDisplay.text),
    meetingTranscriptState: g2TranscriptCore.snapshot(meetingSession.translationEnabled ? g2TranslationTranscriptState : g2TranscriptState),
    meetingDisplayMode: meetingDisplay.mode,
    meetingDisplayLanguage: meetingDisplay.language,
    lastQaMessage: meetingState.qaLog.slice(-1)[0]?.answer || "",
    latestCue,
    today,
    dateKey: today?.dateKey || "",
    calendarEvents: meetings,
    meetingListLabel,
    openActions: actions,
    // Compact ChatGPT/Claude capture digest for the G2 "Conversas" page. Never
    // let a capture-side hiccup break the whole HUD context.
    conversationsToday: heavy.conversationsToday,
    // Day and week digests for the Resumo page, grouped by project with each
    // conversation's opening question. Cached, because loadCaptureNotes() reads
    // every captured note off the vault.
    conversationsSummary: heavy.conversationsSummary,
    systemHealth: heavy.systemHealth,
    meetingBrief,
    meetingBriefCompact: businessWorkspaceTools.compactMeetingBrief(meetingBrief),
    businessOverview,
    qaCurrent,
    jiraFocus: jira,
    decisions,
    todoistHealth: todoist,
    notebookStatusReady: !!notebook.ready,
    lastNotebookStatus: notebook,
    workoutSession: workout?.session || {},
    workoutProfile: workout?.profile || state.workoutProfileSelected || "primary",
    workoutPlan: workout?.plan || { workouts: [], weekly_schedule: {} },
    todayWorkout: workout?.todayWorkout || null,
    activeWorkout: workout?.activeWorkout || null,
    currentExercise: workout?.currentExercise || null,
    nextExercise: workout?.nextExercise || null,
    exerciseCount: workout?.exerciseCount || 0,
    todayWorkoutName: workout?.todayWorkout?.name || "",
    currentExerciseName: workout?.currentExercise?.name || "",
    restRemainingSeconds: workout?.restRemaining || 0,
    workoutV2: (() => {
      // Set-level session state for the G2 workout page. Never let a v2
      // storage problem break the whole simulator context.
      try {
        const p = workout?.profile || state.workoutProfileSelected || "primary";
        const v2 = workoutV2.getState(p);
        return v2.active ? {
          active: true,
          routineTitle: v2.active.routineTitle,
          exerciseIndex: v2.active.currentExerciseIndex,
          exerciseCount: v2.active.exercises.length,
          exerciseName: v2.active.currentExercise?.name || "",
          setsDone: (v2.active.currentExercise?.sets || []).filter((s) => s.type !== "warmup").length,
          targetSets: v2.active.currentExercise?.targetSets || 0,
          targetReps: v2.active.currentExercise?.targetReps || "",
          last: v2.active.currentExercise?.last || null,
          suggestion: v2.active.currentExercise?.suggestion || null,
          restRemaining: v2.active.restRemaining || 0,
          volume: v2.active.volume || 0,
        } : { active: false };
      } catch (e) {
        return { active: false, error: e?.message || String(e) };
      }
    })(),
    durableObjectRisk: brain?.cloudflare?.durable_object_risk || "low",
    durableObjectUsagePercent: brain?.cloudflare?.durable_object_usage_percent || 12,
    isSyncing: brain?.sync_status === "syncing",
    lastSyncMinutesStr,
    connectionPresence: isG2AppConnected() ? "connected" : "disconnected",
    wsStateLabel: `${g2AppClientCount()} app client(s)`,
    displaySettingsSummary: `Display: ${order}`,
    glassesBattery: latestG2AppState?.glassesBattery ?? null,
    isWearingGlasses: !!latestG2AppState?.isWearingGlasses,
    lastApiError: latestG2AppState?.lastApiError || "",
    lastGestureDebug: state.lastGesture || "",
    lastSearchAnswer: state.lastSearchAnswer || latestG2AppState?.lastSearchAnswer || "",
    lastSearchOrigin: state.lastSearchOrigin || latestG2AppState?.lastSearchOrigin || "",
    lastSearchQuestion: state.lastSearchQuestion || latestG2AppState?.lastSearchQuestion || "",
    lastSearchSourceType: state.lastSearchSourceType || latestG2AppState?.lastSearchSourceType || "",
    lastSearchShortAnswer: state.lastSearchShortAnswer || latestG2AppState?.lastSearchShortAnswer || "",
    searchStatus: state.searchStatus || "idle",
  };
}

// This endpoint feeds the Even Hub app's first paint, and it was shipping about
// 700 KB per refresh: 236 KB of Todoist cache and 93 KB of brain sync state that
// no renderer reads at all, plus 225 action records carrying their whole
// metadata blob when six fields are drawn. Over the relay that routinely blew
// past the client's 12 s abort, which is what surfaced as "Provider HTTP
// indisponivel: Fetch is aborted" on the phone.
//
// So the default response is projected down to the fields that are actually
// rendered, and `?full=1` still returns the complete payload for the dashboard
// and for debugging. Every key keeps its shape and type in both modes; what a
// projection leaves out it reports, so a lean response can never be mistaken
// for an empty one.
const SNAPSHOT_CONTEXT_TTL_MS = 10_000;
let snapshotContextCache = { at: 0, context: null, profile: "", inFlight: null };

// The context is the expensive half of this endpoint — brain status, Vault
// actions, calendar and the workout snapshot, all synchronous file reads plus a
// NotebookLM probe. A polling client used to pay for all of it on every refresh.
// Live meeting state is deliberately NOT cached here: it is read separately.
//
// Keyed by profile even though buildG2SimulatorContext() takes none of its own:
// it reads the selected profile off a mutable global, so keying by the hidden
// global alone would let a profile switch serve the other profile's context for
// a whole TTL window.
async function snapshotContext(profile) {
  const fresh = snapshotContextCache.context
    && snapshotContextCache.profile === profile
    && Date.now() - snapshotContextCache.at < SNAPSHOT_CONTEXT_TTL_MS;
  if (fresh) return snapshotContextCache.context;
  // Without this, every concurrent request arriving on a cold cache runs the
  // whole expensive build, and the slowest one wins the cache slot.
  if (snapshotContextCache.inFlight && snapshotContextCache.profile === profile) {
    return snapshotContextCache.inFlight;
  }
  const inFlight = buildG2SimulatorContext()
    .then((context) => {
      snapshotContextCache = { at: Date.now(), context, profile, inFlight: null };
      return context;
    })
    .catch((error) => {
      // A failed build must never be cached, and must never wedge the next one.
      snapshotContextCache = { at: 0, context: null, profile: "", inFlight: null };
      throw error;
    });
  // The previous entry is cleared, not relabelled: keeping its context while
  // stamping the new profile would let the very next caller read the other
  // profile's data as a fresh hit.
  snapshotContextCache = { at: 0, context: null, profile, inFlight };
  return inFlight;
}

// Read-after-write: completing or creating an action must show up on the next
// refresh, not up to a TTL later.
function invalidateSnapshotContext() {
  todayCache = { at: 0, payload: null, profile: "" };
  snapshotContextCache = { at: 0, context: null, profile: "", inFlight: null };
  invalidateG2HeavyContext();
}

function leanAction(action) {
  const metadata = action?.metadata || {};
  return {
    file: action?.file,
    title: action?.title || "",
    status: action?.status || "open",
    // The renderer draws the title and these five metadata fields; the rest of
    // the record (description, conversation/meeting provenance, sync stamps) is
    // ~1 KB per action that never reaches a pixel.
    metadata: {
      id: metadata.id,
      source: metadata.source,
      priority: metadata.priority,
      due: metadata.due,
      project: metadata.project,
    },
  };
}

function leanSession(session) {
  return {
    file: session?.file,
    title: session?.title || "",
    startedAt: session?.startedAt || null,
    chunks: session?.chunks || 0,
  };
}

function leanBrain(brain) {
  const status = brain || {};
  return {
    // `state` alone is 93 KB of sync bookkeeping; one timestamp is displayed.
    state: { last_run_at: status.state?.last_run_at || null },
    cloudflare: status.cloudflare || {},
    g2_agent: status.g2_agent || null,
  };
}

// Selected explicitly rather than spread: the cache also carries a sync_token
// and whatever fields it grows later, and none of that belongs in a payload
// shipped to a phone. The task bodies are a third of the response and no
// consumer reads them; the count stays so an omission never reads as "no tasks".
function leanTodoist(todoist) {
  const cache = todoist || {};
  const tasks = Array.isArray(cache.tasks) ? cache.tasks : [];
  return {
    ok: cache.ok,
    status: cache.status,
    configured: cache.configured,
    stale: cache.stale,
    sync_mode: cache.sync_mode,
    counts: cache.counts || {},
    latencyMs: cache.latencyMs,
    last_successful_sync_at: cache.last_successful_sync_at,
    last_attempt_at: cache.last_attempt_at,
    today: Array.isArray(cache.today) ? cache.today : [],
    tasks: [],
    tasks_omitted: tasks.length,
  };
}

async function buildDashboardSnapshot(profile = "primary", options = {}) {
  const safeProfile = profile === "secondary" ? "secondary" : "primary";
  const full = options.full === true;
  const context = full ? await buildG2SimulatorContext() : await snapshotContext(safeProfile);
  // generated_at used to imply the whole payload was built now. Most of it can
  // come from the context cache, so the context carries its own age.
  const contextAt = full ? Date.now() : (snapshotContextCache.at || Date.now());
  const workout = safeRun(() => loadWorkoutSnapshot(safeProfile), null);
  const openActions = context.openActions || [];
  const sessions = readMeetingSessions();
  const brain = context.brainStatus || {};
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    context_generated_at: new Date(contextAt).toISOString(),
    context_age_ms: Math.max(0, Date.now() - contextAt),
    projection: full ? "full" : "lean",
    actions: { actions: full ? openActions : openActions.map(leanAction) },
    todoist: full ? readTodoistCache() : leanTodoist(readTodoistCache()),
    calendar: { meetings: context.calendarEvents || [], status: "ok" },
    quickActions: { quick_actions: listQuickActions() },
    notebook: context.lastNotebookStatus || { ready: false, reason: "offline" },
    brain: full ? brain : leanBrain(brain),
    meetingStatus: getMeetingStatus(),
    history: { sessions: full ? sessions : sessions.map(leanSession) },
    workoutData: {
      session: workout?.session || null,
      plan: workout?.plan || null,
      todayWorkout: workout?.todayWorkout || null,
      currentExercise: workout?.currentExercise || null,
      restRemaining: workout?.restRemaining || 0,
    },
    displaySettings: { settings: readDisplaySettings() },
    voiceConfig: { settings: readVoiceSettings() },
    cues: getMeetingCues(),
  };
}

// ---------------------------------------------------------------------------
// Today / System health / Unified search.
//
// The cockpit used to assemble its home screen from ~14 parallel calls, each
// with a different envelope, and re-derive "what matters today" in the browser.
// These three endpoints move that aggregation server-side so the first paint is
// one request, and so the glasses can reuse exactly the same model.
// ---------------------------------------------------------------------------

const TODAY_CACHE_TTL_MS = 20_000;
const HEALTH_CACHE_TTL_MS = 30_000;
const NOTES_CACHE_TTL_MS = 5 * 60_000;

let todayCache = { at: 0, payload: null, profile: "" };
let healthCache = { at: 0, payload: null };
// Important notes need file stats over the canonical set, which is too slow for
// the critical path. It is refreshed lazily in the background: the first Today
// response may ship without a note, the next one has it.
let notesCache = { at: 0, notes: [], refreshing: false };
// Same reasoning for the NotebookLM probe: it is a network round-trip, so it is
// refreshed off the critical path instead of being awaited on every Today call.
let notebookHealthCache = { at: 0, status: { ready: false, reason: "not_checked" }, refreshing: false };

function notebookHealthSnapshot() {
  if (!notebookHealthCache.refreshing && Date.now() - notebookHealthCache.at > HEALTH_CACHE_TTL_MS) {
    notebookHealthCache.refreshing = true;
    notebookLmStatus({ timeoutMs: 1500 })
      .catch((error) => ({ ready: false, reason: safeError(error) }))
      .then((status) => {
        // Only a *successful* probe stamps a time. A failed check is not a
        // "last update", and listing it as one made an offline bridge look
        // freshly synced.
        notebookHealthCache = {
          at: Date.now(),
          status: { ...status, checkedAt: status?.ready === true ? new Date().toISOString() : null },
          refreshing: false,
        };
      });
  }
  return notebookHealthCache.status;
}

function conversationCaptureState(provider) {
  // Read the capture state files directly. The capture server's own status
  // endpoint requires a bearer token, and the cockpit must not hold one.
  const vaultRoot = runtimePaths.vaultRoot();
  const files = {
    chatgpt: path.join(vaultRoot, "90_Imports", "ChatGPT", "chatgpt-capture-state.json"),
    claude: path.join(vaultRoot, "90_Imports", "Claude", "claude-capture-state.json"),
  };
  const file = files[provider];
  if (!file || !fs.existsSync(file)) return { lastSyncAt: null, conversations: 0, pending: 0 };
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    const conversations = Object.values(state.conversations || {});
    let lastSyncAt = null;
    let pending = 0;
    for (const conversation of conversations) {
      const at = conversation?.last_synced_at || null;
      if (at && (!lastSyncAt || String(at) > String(lastSyncAt))) lastSyncAt = at;
      if (conversation?.pending === true) pending += 1;
    }
    return { lastSyncAt, conversations: conversations.length, pending };
  } catch (error) {
    return { lastSyncAt: null, conversations: 0, pending: 0, lastError: safeError(error) };
  }
}

// Capture alerts written by the capture server every 2 minutes
// (capture_alerts.js). A file older than 15 minutes means the capture server
// itself stopped refreshing it — which is an alert of its own.
function captureAlertsSnapshot(now = Date.now()) {
  const file = path.join(runtimePaths.vaultRoot(), "99_Config", "capture-review", "capture-alerts.json");
  const captureOn = configService.get("features.conversationIngestion", false) === true
    || configService.get("integrations.chatgpt.enabled", false) === true
    || configService.get("integrations.claude.enabled", false) === true;
  if (!captureOn) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const age = now - Date.parse(data.generated_at || 0);
    const alerts = Array.isArray(data.alerts) ? data.alerts : [];
    const alertsPt = Array.isArray(data.alerts_pt) ? data.alerts_pt : alerts;
    if (!Number.isFinite(age) || age > 15 * 60 * 1000) {
      const stale = { severity: "error", code: "capture_server_silent", title: "Conversation capture server is not responding", remedy: "Restart Even Brain" };
      const stalePt = { ...stale, title: "O servidor de captura de conversas não responde", remedy: "Reinicie o Even Brain" };
      return { checked: true, generatedAt: data.generated_at || null, alerts: [stale, ...alerts], alerts_pt: [stalePt, ...alertsPt] };
    }
    return { checked: true, generatedAt: data.generated_at, alerts, alerts_pt: alertsPt };
  } catch {
    // Not written yet (first 45 s after a capture restart): missing info, not a fault.
    return { checked: false, generatedAt: null, alerts: [], alerts_pt: [] };
  }
}

function vaultHealthSnapshot() {
  try {
    const root = require("./knowledge_vault").vaultPath();
    const manifestFile = path.join(root, "99_Config", "knowledge-manifest.json");
    const indexFile = path.join(root, "99_Config", "search-index.json");
    if (!fs.existsSync(indexFile)) {
      return { reachable: false, reason: "Vault index not found", noteCount: 0, lastIndexedAt: null };
    }
    const indexedAt = fs.statSync(indexFile).mtime.toISOString();
    let noteCount = 0;
    let canonical = 0;
    if (fs.existsSync(manifestFile)) {
      const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      noteCount = Number(manifest?.counts?.total || 0);
      canonical = Number(manifest?.counts?.canonical || 0);
    }
    return { reachable: true, noteCount, canonical, lastIndexedAt: indexedAt };
  } catch (error) {
    return { reachable: false, reason: safeError(error), noteCount: 0, lastIndexedAt: null };
  }
}

function refreshImportantNotesCache() {
  if (notesCache.refreshing) return;
  notesCache.refreshing = true;
  setImmediate(() => {
    try {
      const knowledgeVault = require("./knowledge_vault");
      const root = knowledgeVault.vaultPath();
      const manifest = knowledgeVault.loadManifest(root);
      const topics = Array.isArray(manifest?.topics) ? manifest.topics.slice(0, 60) : [];
      const notes = [];
      for (const topic of topics) {
        try {
          const file = path.join(root, topic.path);
          if (!fs.existsSync(file)) continue;
          notes.push({
            title: topic.title,
            path: topic.path,
            project: topic.project || null,
            canonical: true,
            updatedAt: fs.statSync(file).mtime.toISOString(),
          });
        } catch { /* a single unreadable note must not break the card */ }
      }
      notes.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      notesCache = { at: Date.now(), notes: notes.slice(0, 12), refreshing: false };
    } catch {
      notesCache = { at: Date.now(), notes: notesCache.notes, refreshing: false };
    }
  });
}

function importantNotesForToday(nextMeetingTitle = "") {
  if (Date.now() - notesCache.at > NOTES_CACHE_TTL_MS) refreshImportantNotesCache();
  const notes = [...notesCache.notes];
  // Prep notes for the next recording outrank a merely-recent canonical note.
  try {
    const perspective = prepPerspective(null);
    const file = activePrepFile(perspective);
    if (file && fs.existsSync(file)) {
      const text = fs.readFileSync(file, "utf8").trim();
      if (text) {
        notes.unshift({
          title: nextMeetingTitle ? `Prep — ${nextMeetingTitle}` : "Preparation notes",
          path: "",
          kind: "prep",
          excerpt: text.slice(0, 400),
          updatedAt: fs.statSync(file).mtime.toISOString(),
        });
      }
    }
  } catch { /* prep notes are optional context */ }
  return notes;
}

// AI provider liveness, refreshed off the request path.
//
// Probing costs a network round trip per provider, so a health request must
// never wait on it: it reads whatever the last refresh left behind and kicks off
// a new one if that is stale. The first call after boot therefore reports
// "checking" rather than blocking the Cockpit for three round trips.
let aiHealthCache = { at: 0, value: null, inFlight: false };
const AI_HEALTH_TTL_MS = Number(process.env.G2_AI_HEALTH_TTL_MS || 15 * 60 * 1000);

function refreshAiHealth(reason = "timer") {
  if (aiHealthCache.inFlight) return;
  aiHealthCache.inFlight = true;
  providerHealth.probeAll({ force: true })
    .then((results) => {
      const summary = providerHealth.summarize(results);
      aiHealthCache = { at: Date.now(), value: { ...summary, providers: results }, inFlight: false };
      if (summary.status === "degraded") {
        logEvent({ event: "ai_provider_degraded", reason, headline: summary.headline, rejected: summary.rejected });
      }
    })
    .catch((error) => {
      // A failed probe is missing information, never a verdict about the keys.
      aiHealthCache = { at: Date.now(), value: { status: "unknown", headline: "Provider check failed", rejected: [], live: [], providers: [], error: safeError(error) }, inFlight: false };
    });
}

function aiHealthSnapshot() {
  if (!aiHealthCache.value || Date.now() - aiHealthCache.at > AI_HEALTH_TTL_MS) refreshAiHealth("stale");
  return aiHealthCache.value || { status: "unknown", headline: "Checking AI providers…", rejected: [], live: [], providers: [] };
}

function collectSystemHealth() {
  if (healthCache.payload && Date.now() - healthCache.at < HEALTH_CACHE_TTL_MS) return healthCache.payload;

  const brain = safeRun(() => brainStatus({ fast: true, includeInlineTasks: false }), {});
  const calendarLoaded = safeRun(() => loadDefaultMeetings(), null);
  const notebook = notebookHealthSnapshot();
  const todoistCache = safeRun(() => readTodoistCache(), {});

  const payload = evenBrainToday.buildSystemHealth({
    vault: vaultHealthSnapshot(),
    calendar: {
      status: calendarLoaded ? "ok" : "not_configured",
      count: (calendarLoaded?.meetings || []).length,
      lastSuccessAt: calendarSyncState.lastSuccessAt,
      lastError: calendarSyncState.lastError,
    },
    todoist: {
      status: brain?.todoist?.health?.status || todoistCache?.status || "unknown",
      ok: brain?.todoist?.health?.ok === true,
      configured: brain?.todoist?.health?.status !== "configuration_missing",
      lastSuccessAt: todoistCache?.last_successful_sync_at || null,
    },
    g2: { connected: isG2AppConnected(), clients: g2AppClientCount(), lastSeenAt: latestHudStateUpdatedAt },
    chatgpt: conversationCaptureState("chatgpt"),
    claude: conversationCaptureState("claude"),
    notebook: { ready: notebook.ready === true, reason: notebook.reason || notebook.status || "", lastCheckedAt: notebook.checkedAt || null },
    ai: aiHealthSnapshot(),
    autosave: safeRun(() => vaultAutosaver.status().health, null),
    capture: safeRun(() => captureAlertsSnapshot(), null),
    gmail: brain?.gmail_cloudflare
      ? { ok: brain.gmail_cloudflare.synced === true || brain.gmail_cloudflare.status === "ok", reason: brain.gmail_cloudflare.status || "", lastSuccessAt: brain.gmail_cloudflare.last_sync_at || null }
      : null,
  }, {
    now: new Date(),
    // Meetings-only installs hear only about the services they use.
    only: edition.healthServicesFor(currentEdition(), {
      calendarConfigured: configService.get("integrations.google.enabled", false) === true
        || configService.get("integrations.outlook.enabled", false) === true,
    }) || undefined,
  });

  payload.edition = currentEdition();
  payload.lastBrainSync = brain?.state?.last_run_at || null;
  healthCache = { at: Date.now(), payload };
  return payload;
}

// What the glasses show five minutes before the next meeting: the last
// occurrence of its series, what was decided and what is still open
// (daily_brief.meetingRecap). Only for a meeting within the hour, and the
// meeting notes are listed at most every 10 minutes (~0.2 s each time).
const RECAP_WINDOW_MIN = 60;
const RECAP_NOTES_TTL_MS = 10 * 60 * 1000;
let recapNotesCache = { at: 0, notes: null };
function nextMeetingRecap(meeting, openActions) {
  if (!meeting || meeting.minutesUntil == null || meeting.minutesUntil > RECAP_WINDOW_MIN) return null;
  try {
    if (!recapNotesCache.notes || Date.now() - recapNotesCache.at > RECAP_NOTES_TTL_MS) {
      const from = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
      recapNotesCache = { at: Date.now(), notes: dailyBrief.listMeetingNotes(runtimePaths.vaultRoot(), { from }) };
    }
    return dailyBrief.recapForEvent(
      { title: meeting.title, date: meeting.date, start_time: meeting.startTime },
      { notes: recapNotesCache.notes, actions: openActions },
    );
  } catch {
    return null;
  }
}

/** The to-do board without its provenance: the phone and the glasses show the item, not how it was found. */
function todoBoardForPhone(openActions) {
  return safeRun(() => {
    const { date, counts, suggestions, actions } = actionSuggestions.board({ actions: openActions });
    const lean = ({ id, type, title, description, kind, date: day, priority, when }) => ({
      id, type, title, description: String(description || "").split("\n\n")[0].slice(0, 400), kind, date: day, priority, ...(when ? { when } : {}),
    });
    return { date, counts, suggestions: suggestions.slice(0, 15).map(lean), actions: actions.slice(0, 30).map(lean) };
  }, null);
}

function buildTodayPayload(profile = "primary") {
  const safeProfile = profile === "secondary" || profile === "secondary" ? "secondary" : "primary";
  if (todayCache.payload && todayCache.profile === safeProfile && Date.now() - todayCache.at < TODAY_CACHE_TTL_MS) {
    return todayCache.payload;
  }

  const calendarLoaded = safeRun(() => loadDefaultMeetings(), null);
  // Deliberately the *unfiltered* meeting list: the Today card shows the whole
  // day, including meetings that already happened, not only what is still ahead.
  const meetings = normalizeMeetings(calendarLoaded).filter(isInformativeMeeting);
  const openActions = safeRun(() => listActions({ status: "open", includeInlineTasks: false }), []);
  const actions = openActions.map((action) => actionToApi(action));
  const workout = safeRun(() => loadWorkoutSnapshot(safeProfile), null);
  const health = collectSystemHealth();

  const model = evenBrainToday.buildTodayModel({
    meetings,
    actions,
    workout,
    workoutProfile: safeProfile,
    timezone: calendarLoaded?.timezone || userTimezone(),
    system: {
      status: health.status,
      attentionCount: health.attentionCount,
      lastObsidianSync: health.lastObsidianSync,
      lastChatGPTSync: health.lastChatGPTSync,
      lastClaudeSync: health.lastClaudeSync,
      lastMeetingSync: health.lastBrainSync,
    },
  }, { now: new Date() });

  model.importantNotes = evenBrainToday.pickImportantNotes(
    importantNotesForToday(model.nextMeeting?.title || ""),
    { limit: evenBrainToday.NOTES_VISIBLE, nextMeetingTitle: model.nextMeeting?.title || "" },
  );
  model.recording = Boolean(getMeetingStatus()?.recording);
  if (model.nextMeeting) model.nextMeeting.recap = nextMeetingRecap(model.nextMeeting, openActions);

  model.board = todoBoardForPhone(openActions);

  todayCache = { at: Date.now(), payload: model, profile: safeProfile };
  return model;
}

function g2AppClientCount() {
  let count = 0;
  for (const profile of g2ClientProfiles.values()) {
    if (profile && profile.client === "even_hub_app") count += 1;
  }
  return count;
}

function isG2AppConnected() {
  return g2AppClientCount() > 0;
}

function sendToG2App(payload) {
  let sent = 0;
  const message = JSON.stringify(payload);
  for (const client of meetingClients) {
    const profile = g2ClientProfiles.get(client);
    if (profile?.client === "even_hub_app" && client.readyState === 1) {
      client.send(message);
      sent += 1;
    }
  }
  return sent;
}

async function g2SimulatorPayload(options = {}) {
  const sessionId = normalizeG2SessionId(options.sessionId);
  const sessionState = getG2SessionState(sessionId);
  const context = options.context || await buildG2SimulatorContext(sessionState);
  const simulated = g2DisplayCore.renderG2Display(sessionState, context);
  const liveAvailable = Boolean(options.preferLive !== false && isG2AppConnected() && latestHudStateUpdatedAt);
  const liveAgeMs = latestHudStateUpdatedAt ? Date.now() - new Date(latestHudStateUpdatedAt).getTime() : null;
  const render = liveAvailable
    ? {
        ...simulated,
        source: "even_hub_app_live",
        live: true,
        containers: { ...latestHudState },
        header: latestHudState[3] || simulated.header,
        body: latestHudState[1] || simulated.body,
        footer: latestHudState[2] || simulated.footer,
        rendered_at: latestHudStateUpdatedAt,
      }
    : { ...simulated, source: "server_simulator", live: false };

  return {
    ok: true,
    mode: liveAvailable ? "Live G2 mirror" : "Simulator Mode",
    g2_connected: isG2AppConnected(),
    g2_clients: g2AppClientCount(),
    live_hud_age_ms: liveAgeMs,
    current_page: render.page?.title || latestG2AppState?.currentPage || "Home",
    session_id: sessionId,
    last_gesture: sessionState.lastGesture || latestG2AppState?.lastGesture || "",
    last_render_time: render.rendered_at,
    state: sessionState,
    contract: g2DisplayCore.G2_CONTRACT,
    search: getG2SessionSearchMeta(sessionId),
    app_state: latestG2AppState,
    render,
    canvas: render.canvas,
    layout: render.layout,
    header: render.header,
    body: render.body,
    footer: render.footer,
    data: {
      meetings: context.calendarEvents.slice(0, 10),
      actions: context.openActions.slice(0, 10),
      workout: {
        profile: context.workoutProfile,
        active: !!context.workoutSession?.active,
        todayWorkoutName: context.todayWorkoutName,
        todayWorkout: context.todayWorkout,
        activeWorkout: context.activeWorkout,
        currentExercise: context.currentExercise,
        nextExercise: context.nextExercise,
        exerciseCount: context.exerciseCount,
        currentExerciseName: context.currentExerciseName,
        restRemainingSeconds: context.restRemainingSeconds,
      },
      recording: context.recording,
      notebookReady: context.notebookStatusReady,
      notebookStatus: context.lastNotebookStatus,
      search: {
        status: sessionState.searchStatus || "idle",
        question: sessionState.lastSearchQuestion || "",
        sourceType: sessionState.lastSearchSourceType || "",
        error: sessionState.lastSearchError || "",
      },
      qa: {
        current: context.qaCurrent || null,
        status: safeRun(() => qaEngine?.getStatus?.() || {}, {}),
      },
    },
  };
}

async function applyG2SimulatorGesture(gesture, options = {}) {
  const sessionId = normalizeG2SessionId(options.sessionId);
  let sessionState = getG2SessionState(sessionId);
  const context = await buildG2SimulatorContext(sessionState);
  const reduced = g2DisplayCore.reduceGesture(sessionState, gesture, context);
  sessionState = reduced.state;
  let effectResult = null;

  if (reduced.effect && options.effectHandled === true) {
    effectResult = { ok: true, type: reduced.effect.type, handled_by: "even_hub_client" };
  } else if (reduced.effect?.type === "meeting_control") {
    await runMeetingAction(reduced.effect.action, {});
    effectResult = { ok: true, type: reduced.effect.type, action: reduced.effect.action };
  } else if (reduced.effect?.type === "complete_action") {
    const action = completeActionForSimulator(reduced.effect);
    effectResult = { ok: true, type: reduced.effect.type, action };
  } else if (reduced.effect?.type === "workout_action") {
    const message = executeWorkoutForSimulator(reduced.effect);
    sessionState.workoutFeedback = message;
    if (reduced.effect.action === "end") sessionState.workoutCompletedSummary = message;
    effectResult = { ok: true, type: reduced.effect.type, message };
  } else if (reduced.effect?.type === "workout_profile") {
    sessionState.workoutFeedback = `Perfil ${reduced.effect.profile === "secondary" ? "Secondary" : "Primary"} selecionado.`;
    effectResult = { ok: true, ...reduced.effect };
  } else if (reduced.effect?.type === "voice_start") {
    effectResult = { ok: true, type: "voice_start", limitation: "HTTP cockpit cannot capture the glasses microphone." };
  } else if (reduced.effect?.type === "voice_send") {
    sessionState.lastSearchAnswer = "Pesquisa por voz do simulador HTTP nao captura audio. Use os oculos ou a aba Pesquisa do cockpit.";
    sessionState.lastSearchOrigin = "voice";
    sessionState.lastSearchSourceType = "voice";
    sessionState.lastSearchShortAnswer = sessionState.lastSearchAnswer;
    effectResult = { ok: true, type: "voice_send", limitation: "no_http_glasses_microphone" };
  } else if (reduced.effect?.type === "voice_cancel") {
    sessionState.lastSearchAnswer = "Pesquisa por voz cancelada.";
    sessionState.lastSearchOrigin = "voice";
    sessionState.lastSearchShortAnswer = sessionState.lastSearchAnswer;
    effectResult = { ok: true, type: "voice_cancel" };
  } else if (reduced.effect?.type === "dismiss_qa") {
    const event = qaEngine.dismiss(reduced.effect.id, "g2");
    answerStage.dismiss(reduced.effect.id);
    effectResult = { ok: !!event, type: "dismiss_qa", event };
  } else if (reduced.effect) {
    effectResult = { ok: true, ...reduced.effect };
  }

  sessionState.lastRenderAt = new Date().toISOString();
  setG2SessionState(sessionId, sessionState);
  return {
    gesture: reduced.gesture,
    effect: reduced.effect,
    effect_result: effectResult,
    // Navigation-only and client-handled gestures can reuse this request's
    // canonical context. Server-side mutations rebuild it before rendering.
    simulator: await g2SimulatorPayload({
      preferLive: false,
      sessionId,
      context: reduced.effect && options.effectHandled !== true ? undefined : context,
    }),
  };
}

async function applyG2SimulatorSearch(question, options = {}) {
  const cleanQuestion = String(question || "").trim();
  if (!cleanQuestion) throw new Error("Pergunta vazia.");
  const sessionId = normalizeG2SessionId(options.sessionId);
  const requestId = nextG2SessionSearchSequence(sessionId);
  const startedAt = Date.now();
  setG2SessionState(sessionId, {
    ...getG2SessionState(sessionId),
    activePage: g2DisplayCore.PAGE_INDEX.pesquisa,
    selectedItemIndex: 0,
    voiceSearchListening: false,
    searchStatus: "searching",
    searchRequestId: requestId,
    lastSearchQuestion: cleanQuestion,
    lastSearchError: "",
  });
  try {
    const result = await answerBrainQuestion(cleanQuestion, {
      project: options.project || undefined,
      history: options.history || [],
      local: options.local === true,
      meetingFirst: false,
      source: "g2_simulator",
      label: "Interacao G2 Simulator Search",
    });
    if (requestId !== Number(g2SessionSearchSequences.get(sessionId) || (sessionId === G2_DEFAULT_SESSION_ID ? g2SimulatorSearchSequence : 0))) {
      return { ok: false, stale: true, request_id: requestId };
    }
    setG2SessionState(sessionId, g2DisplayCore.applySearchResult(getG2SessionState(sessionId), {
      ...result,
      question: cleanQuestion,
    }, requestId));
    const searchMeta = {
      request_id: requestId,
      sourceType: result.sourceType || result.origin || "none",
      sources: Array.isArray(result.sources) ? result.sources.slice(0, 8) : [],
      citations: Number(result.citations || 0),
      latencyMs: result.latencyMs || { total: Date.now() - startedAt },
      fallbackUsed: result.fallbackUsed === true,
      error: result.error || null,
      completed_at: new Date().toISOString(),
    };
    setG2SessionSearchMeta(sessionId, searchMeta);
    const simulator = await g2SimulatorPayload({ preferLive: false, sessionId });
    broadcast({ type: "g2_simulator_state", simulator, search: searchMeta, session_id: sessionId });
    return { ok: true, request_id: requestId, result, search: searchMeta, simulator };
  } catch (error) {
    if (requestId !== Number(g2SessionSearchSequences.get(sessionId) || (sessionId === G2_DEFAULT_SESSION_ID ? g2SimulatorSearchSequence : 0))) return { ok: false, stale: true, request_id: requestId };
    const message = safeError(error).includes("timeout")
      ? "A pesquisa demorou demais. Tente novamente."
      : "Pesquisa indisponivel. Verifique Vault e NotebookLM.";
    setG2SessionState(sessionId, g2DisplayCore.applySearchResult(getG2SessionState(sessionId), {
      ok: false, question: cleanQuestion, answer: message, shortAnswer: message,
      sourceType: "error", origin: "error", error: safeError(error),
    }, requestId));
    const searchMeta = {
      request_id: requestId, sourceType: "error", sources: [], citations: 0,
      latencyMs: { total: Date.now() - startedAt }, fallbackUsed: false,
      error: safeError(error), completed_at: new Date().toISOString(),
    };
    setG2SessionSearchMeta(sessionId, searchMeta);
    const simulator = await g2SimulatorPayload({ preferLive: false, sessionId });
    return { ok: false, request_id: requestId, error: message, search: searchMeta, simulator };
  }
}

function queryLocalOmnisearch(query) {
  return new Promise((resolve) => {
    const encoded = encodeURIComponent(query);
    const url = `http://localhost:51361/searchq=${encoded}`;
    const req = http.get(url, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => {
        try {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(JSON.parse(data));
          } else {
            resolve([]);
          }
        } catch (e) {
          resolve([]);
        }
      });
    }).on("error", () => {
      resolve([]);
    });
    req.setTimeout(2500, () => {
      req.destroy();
      resolve([]);
    });
  });
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function contentToText(content) {
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") {
        return part;
      }
      if (part && typeof part.text === "string") {
        return part.text;
      }
      return JSON.stringify(part);
    }).join("\n");
  }

  return content == null ? "" : String(content);
}

function latestUserPrompt(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && message.role === "user") {
      const text = contentToText(message.content).trim();
      if (text.startsWith("{") && text.includes('"tool":') && (text.includes('"status":') || text.includes('"error":'))) {
        continue;
      }
      if (text) {
        return text;
      }
    }
  }

  return messages
    .map((message) => message && contentToText(message.content))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function hasRenderGlassesTool(tools) {
  return Array.isArray(tools) && tools.some((tool) => {
    const name = tool?.function?.name || tool?.name;
    return name === "render_glasses_ui";
  });
}

function isToolResultContinuation(messages) {
  if (!Array.isArray(messages)) return false;

  // OpenClaw sends the full conversation on every model call. An older tool
  // result in that history must not suppress rendering for every later user
  // turn; only the immediate follow-up call after the current tool result
  // should return plain assistant text instead of requesting the tool again.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") continue;
    const text = contentToText(message.content).trim();
    if (message.role === "tool" || (message.role === "user" && text.startsWith("{") && text.includes('"tool":'))) {
      return true;
    }
    return false;
  }
  return false;
}

function normalizedText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function wantsDetailedSurface(prompt) {
  const text = normalizedText(prompt);

  // The normal OcuClaw stream is the fast path and already paginates text on
  // the glasses. A dedicated surface is reserved for an explicit request for
  // a detailed/complete view; using it for a short voice answer keeps the
  // agent run open until the surface interaction window expires.
  return /\b(detalhad\w*|complet\w*|modo detalhado|tela detalhada|lista completa)\b/.test(text);
}

function isBusinessWorkQuery(prompt) {
  const text = normalizedText(prompt);
  return /\b(jira|confluence|decision|decisao|decisoes|requirement|requisito|acceptance|criterio|criterios|checkout|atlas|rollout|blocked|bloqueado|todoist|acao|acoes|meeting action|reuniao anterior|decidimos|decided)\b/.test(text);
}

function isExplicitWorkItemListing(prompt) {
  const text = normalizedText(prompt);
  const artifact = /\b(jira|todoist|acao|acoes|tarefa|tarefas|decision|decisao|decisoes|requisito|requisitos)\b/.test(text);
  const listing = /\b(liste|listar|mostre|mostrar|quais|quantas|quantos|status|abertas|pendentes|bloqueadas|minhas tarefas|minhas acoes)\b/.test(text);
  return artifact && listing;
}

function titleForContent(content, responseType) {
  if (content === MESSAGE) return "Conexao";
  if (responseType === "knowledge") return "Conhecimento";
  if (responseType === "calendar") return "Agenda";
  if (responseType === "combined") return "Hoje";
  return "Treino";
}

function toolCallResponse(content, responseType) {
  return {
    index: 0,
    message: {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `call_g2_render_${Date.now()}`,
          type: "function",
          function: {
            name: "render_glasses_ui",
            arguments: JSON.stringify({
              kind: "text_surface",
              title: titleForContent(content, responseType),
              body: content,
              timeoutMs: 90000,
            }),
          },
        },
      ],
    },
    finish_reason: "tool_calls",
  };
}

function stripTransportMetadata(value) {
  let text = String(value || "").trim();
  const timestampPrefix = /^\[(:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(::\d{2})\s+(:GMT|UTC)[^\]]*\]\s*/i;
  while (timestampPrefix.test(text)) text = text.replace(timestampPrefix, "").trim();
  return text;
}

async function executeQuickAction(id, body = {}) {
  const action = getQuickAction(id);
  if (!action) {
    const error = new Error(`Unknown quick action: ${id}`);
    error.statusCode = 404;
    throw error;
  }

  if (id === "meeting_start") {
    claimBrowserCapture(body.browserCaptureId);
    await runMeetingAction("start", { language: body.language, meetingTitle: body.meetingTitle || body.title });
    return { ok: true, action, meeting: getMeetingStatus() };
  }
  if (id === "meeting_pause") {
    await runMeetingAction("pause", { language: body.language, meetingTitle: body.meetingTitle || body.title });
    return { ok: true, action, meeting: getMeetingStatus() };
  }
  if (id === "meeting_stop") {
    await runMeetingAction("stop", { language: body.language, meetingTitle: body.meetingTitle || body.title });
    return { ok: true, action, meeting: getMeetingStatus() };
  }
  if (id === "brain_sync") {
    const run = await runBrainSync();
    return { ok: true, action, run };
  }
  if (id === "show_agenda") {
    const data = loadDefaultMeetings();
    return {
      ok: true,
      action,
      timezone: data.timezone || userTimezone(),
      meetings: (data.meetings || []).slice(0, Number(body.limit || 12)),
    };
  }
  if (id === "add_action") {
    const title = String(body.title || body.command || "").trim();
    if (!title) {
      const error = new Error("title is required for add_action");
      error.statusCode = 400;
      throw error;
    }
    const result = await createLocalActionAndMaybeTodoist({
      title,
      owner: body.owner,
      project: body.project,
      priority: body.priority || "medium",
      due: body.due,
      notes: body.notes,
      source: body.source || "quick_action",
      tags: ["quick-action", "todoist", ...(Array.isArray(body.tags) ? body.tags : [])],
    });
    invalidateSnapshotContext();
    return { ok: true, action, created: result };
  }
  if (id === "notebooklm_status") {
    const status = await notebookLmStatus();
    return { ok: status.ok, action, notebooklm: status };
  }

  return { ok: false, action, reason: "not_implemented" };
}

function createServer(options = {}) {
  const activeConfigService = options.configService || configService;
  return http.createServer(async (req, res) => {
  try {
    // Decide who may read this response before anything else answers it, and
    // refuse a Host header that names a domain (see hostHeaderAllowed).
    res.__allowOrigin = allowedOrigin(req.headers.origin, activeConfigService);
    if (!hostHeaderAllowed(req.headers.host)) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8", vary: "Origin" });
      res.end(JSON.stringify({ ok: false, error: { type: "forbidden_host",
        message: "This provider only answers on localhost or an IP address." } }));
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);

    if (await handleConfigurationRoute({ req, res, url, configService: activeConfigService })) {
      // A key saved or removed must count on the next recording, not after the
      // 30 s key cache expires.
      if (req.method !== "GET" && url.pathname.startsWith("/v1/config/secrets/")) clearApiKeyCache();
      return;
    }

    const disabledDevice = unavailableDevice(url.pathname, activeConfigService);
    if (disabledDevice) {
      return sendJson(res, 404, { ok: false, reason: "device_disabled", device: disabledDevice,
        message: `Enable ${disabledDevice} in System > Devices to use this optional integration.` });
    }

    if (req.method === "OPTIONS") {
      // A preflight that answers "*" tells the browser to go ahead with the
      // real request, so it has to apply the same policy as the response will.
      res.writeHead(204, corsHeadersFor(res));
      res.end();
      return;
    }

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz" || url.pathname === "/v1/health")) {
      return sendJson(res, 200, {
        ok: true,
        service: "even-brain-provider",
        message: MESSAGE,
        token_configured: AGENT_TOKEN_CONFIGURED,
        installation: {
          id: /(?:^|[\\/])even g2 legacy$/i.test(activeConfigService.projectRoot || PROJECT_ROOT) ? "legacy" : "new",
          label: /(?:^|[\\/])even g2 legacy$/i.test(activeConfigService.projectRoot || PROJECT_ROOT) ? "Even Brain Legacy" : "Even Brain New",
          project_root: activeConfigService.projectRoot || PROJECT_ROOT,
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/system/status") {
      const paths = validatePathsSync({ port: PORT });
      let notebook = null;
      try {
        notebook = await notebookLmStatus({ timeoutMs: 1500 });
      } catch (error) {
        notebook = { ok: false, ready: false, reason: "unavailable", error: safeError(error) };
      }
      let brain = null;
      try {
        brain = brainStatus({ fast: true, includeInlineTasks: false });
      } catch (error) {
        brain = { error: safeError(error) };
      }
      return sendJson(res, 200, {
        ok: paths.ok && !brain.error,
        generated_at: new Date().toISOString(),
        provider: {
          host: HOST,
          port: PORT,
          model: MODEL_ID,
          log_file: LOG_FILE,
          token: tokenStatus(),
        },
        paths,
        notebooklm: notebook,
        todoist: todoistHealth(),
        business: {
          jira: businessWorkspaceTools.jiraHealth(),
          confluence: businessWorkspaceTools.confluenceHealth(),
          approvals: businessWorkspaceTools.approvalQueue().approvals.length,
        },
        brain,
        display: {
          settings_file: DISPLAY_SETTINGS_FILE,
          settings: readDisplaySettings(),
        },
      });
    }

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
      // A meetings-only install (tools/edition.js) opens straight on the
      // meeting assistant.
      res.writeHead(302, { "Location": currentEdition() === "meetings" ? "/v1/meeting/dashboard" : "/v1/dashboard" });
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/system/start-services") {
      const results = {};
      try {
        const net = require("net");
        const client = new net.Socket();
        client.setTimeout(500);
        
        const triggerCapture = () => {
          try {
            if (audioCapturePlatform().browserRequired) {
              results.audioCapture = "Browser audio: abra Reuniões e clique em Start recording para autorizar as fontes de áudio.";
              return sendJson(res, 200, { ok: true, results });
            }
            captureStopped = false;
            if (captureProc) {
              captureProc.kill();
            } else {
              spawnCapture();
            }
            results.audioCapture = "Serviço de Captura de Áudio iniciado.";
          } catch (err) {
            results.audioCapture = "Erro na Captura: " + err.message;
          }
          return sendJson(res, 200, { ok: true, results });
        };
        
        client.on("connect", () => {
          client.destroy();
          results.notebooklm = "NotebookLM já está ativo.";
          triggerCapture();
        });
        
        client.on("error", () => {
          const pythonPath = venvPython();
          const scriptPath = path.join(__dirname, "notebooklm_bridge.py");
          const child = spawn(pythonPath, [scriptPath], {
            detached: true,
            stdio: "ignore"
          });
          child.unref();
          results.notebooklm = "NotebookLM Bridge inicializado.";
          triggerCapture();
        });
        
        client.connect(4810, "127.0.0.1");
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/hud") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      const filePath = path.join(__dirname, "meeting_hud_app.html");
      res.end(fs.readFileSync(filePath));
      return;
    }

    if (req.method === "GET" && (url.pathname === "/v1/dashboard" || url.pathname === "/v1/brain/dashboard")) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      const filePath = path.join(__dirname, "brain_dashboard.html");
      res.end(fs.readFileSync(filePath));
      return;
    }

    if (req.method === "GET" && ["/v1/configuration", "/v1/configuration/app.css", "/v1/configuration/app.js", "/v1/configuration/guide.md", "/v1/configuration/secret-guides.js"].includes(url.pathname)) {
      if (!isLoopbackAddress(req.socket?.remoteAddress) || !sameOriginOrCli(req)) {
        return sendJson(res, 403, { ok: false, error: "Configuration is available only from the local Even Brain UI." });
      }
      if (url.pathname.endsWith("guide.md")) {
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": "inline; filename=EVEN_BRAIN_NEW_VERSION_GUIDE.md",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(fs.readFileSync(path.join(PROJECT_ROOT, "EVEN_BRAIN_NEW_VERSION_GUIDE.md")));
        return;
      }
      // What each credential is for, whether it is free, and where to create it.
      if (url.pathname.endsWith("/secret-guides.js")) {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(fs.readFileSync(path.join(__dirname, "config", "secret_guides.js")));
        return;
      }
      if (url.pathname.endsWith("app.css") || url.pathname.endsWith("app.js")) {
        const isCss = url.pathname.endsWith(".css");
        res.writeHead(200, {
          "content-type": `${isCss ? "text/css" : "text/javascript"}; charset=utf-8`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(fs.readFileSync(path.join(__dirname, isCss ? "configuration_app.css" : "configuration_app.js")));
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "SAMEORIGIN",
        "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
      });
      res.end(fs.readFileSync(path.join(__dirname, "configuration_app.html")));
      return;
    }

    // Living architecture explorer (page + generated model + vendored mermaid).
    if (req.method === "GET" && url.pathname === "/v1/architecture") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(fs.readFileSync(path.join(__dirname, "architecture.html")));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/architecture/model") {
      let model;
      // Built in a worker and cached — see architecture_model_worker.js. Doing
      // this inline used to block the event loop for ~11s per request.
      try { model = await architectureModel.getModel(); }
      catch (error) { model = { error: safeError(error) }; }
      const text = JSON.stringify(model);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(text);
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/architecture/mermaid.js") {
      const file = path.join(__dirname, "vendor", "mermaid.min.js");
      if (fs.existsSync(file)) {
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "max-age=86400" });
        res.end(fs.readFileSync(file));
      } else {
        res.writeHead(404).end("// mermaid.min.js not vendored");
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/dc-runtime.js") {
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store",
      });
      const filePath = path.join(__dirname, "dc-runtime.js");
      res.end(fs.readFileSync(filePath));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/theme.css") {
      res.writeHead(200, {
        "content-type": "text/css; charset=utf-8",
        "cache-control": "no-store",
      });
      const filePath = path.join(__dirname, "even_brain_theme.css");
      res.end(fs.readFileSync(filePath));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/sdk.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      const filePath = path.join(__dirname, "..", "node_modules", "@evenrealities", "even_hub_sdk", "dist", "index.js");
      res.end(fs.readFileSync(filePath));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      return sendJson(res, 200, {
        object: "list",
        data: [
          {
            id: MODEL_ID,
            object: "model",
            created: 0,
            owned_by: "local-g2-command-center",
          },
        ],
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/dashboard/snapshot") {
      const profile = url.searchParams.get("profile") === "secondary" ? "secondary" : "primary";
      const full = ["1", "true", "yes"].includes(String(url.searchParams.get("full") || "").toLowerCase());
      return sendJson(res, 200, await buildDashboardSnapshot(profile, { full }));
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const raw = await readBody(req);
      let prompt = "";
      let stream = false;
      let tools = [];
      let messages = [];
      if (raw.trim()) {
        const body = JSON.parse(raw);
        stream = Boolean(body.stream);
        tools = Array.isArray(body.tools) ? body.tools : [];
        messages = Array.isArray(body.messages) ? body.messages : [];
        prompt = stripTransportMetadata(latestUserPrompt(messages));
      }
      let responseType = "knowledge"; // Default is knowledge (vault RAG).
      const norm = normalizedText(prompt).trim();
      // Robust schedule detection (accents already stripped; tolerate punctuation
      // and surrounding words like "e amanhã"). Short schedule questions must
      // never fall through to the RAG/LLM path, which can hallucinate a workout.
      const hasToday = /\b(hoje|today)\b/.test(norm);
      const hasTomorrow = /\b(amanha|tomorrow)\b/.test(norm);
      const hasWeekday = /\b(segunda|terca|quarta|quinta|sexta|sabado|domingo)\b/.test(norm);
      const isShort = norm.split(/\s+/).filter(Boolean).length <= 4;

      if (prompt && isWorkoutQuery(prompt)) {
        // Deterministic workout answer; include the day overview when asked.
        responseType = (hasToday || hasTomorrow) ? "combined" : "workout";
      } else if ((hasToday || hasTomorrow) && isShort) {
        responseType = "combined";
      } else if (prompt && isCalendarQuery(prompt)) {
        responseType = "calendar";
      } else if (prompt && isKnowledgeQuery(prompt)) {
        responseType = "knowledge";
      }

      // Safety net: a short question naming a weekday is a schedule question.
      if (responseType === "knowledge" && hasWeekday && isShort) {
        responseType = "combined";
      }

      let content = MESSAGE;
      if (prompt) {
        if (responseType === "combined") {
          const workoutAns = answerWorkoutQuestion(prompt);
          const calendarAns = answerCalendarQuestion(prompt);
          content = `${workoutAns}\n---\n${calendarAns}`;
        } else if (responseType === "workout") {
          content = answerWorkoutQuestion(prompt);
        } else if (responseType === "calendar") {
          content = answerCalendarQuestion(prompt);
        } else {
          content = await answerKnowledgeQuestion(prompt);
        }
      }
      const shouldRender = content !== MESSAGE
        && hasRenderGlassesTool(tools)
        && !isToolResultContinuation(messages)
        && wantsDetailedSurface(prompt);
      logEvent({
        path: url.pathname,
        stream,
        toolCount: tools.length,
        shouldRender,
        responseType,
        promptPreview: prompt.slice(-240),
        responsePreview: content.slice(0, 240),
      });

      if (prompt && content) {
        broadcast({
          type: "completions_query",
          prompt: prompt,
          response: content
        });
      }

      return sendJson(res, 200, {
        id: `chatcmpl-g2-command-center-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
        choices: [
          shouldRender ?
            toolCallResponse(content, responseType)
            : {
              index: 0,
              message: {
                role: "assistant",
                content,
              },
              finish_reason: "stop",
            },
        ],
        usage: {
          prompt_tokens: Math.max(1, prompt.split(/\s+/).filter(Boolean).length),
          completion_tokens: Math.max(1, content.split(/\s+/).filter(Boolean).length),
          total_tokens: Math.max(
            2,
            prompt.split(/\s+/).filter(Boolean).length + content.split(/\s+/).filter(Boolean).length,
          ),
        },
      });
    }

    // --- Meeting Assistant routes (additive, no overlap with existing) ---
    if (req.method === "GET" && url.pathname === "/v1/meeting/audio-capture") {
      return sendJson(res, 200, audioCapturePlatform());
    }
    const browserAudioAssets = {
      "/v1/meeting/browser-audio.js": "browser_audio_capture.js",
      "/v1/meeting/browser-audio-worklet.js": "browser_audio_worklet.js",
    };
    if (req.method === "GET" && browserAudioAssets[url.pathname]) {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" });
      return res.end(fs.readFileSync(path.join(__dirname, browserAudioAssets[url.pathname])));
    }
    if (req.method === "GET" && url.pathname === "/v1/meeting/dashboard") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      const filePath = path.join(__dirname, "meeting_dashboard.html");
      if (fs.existsSync(filePath)) {
        res.end(fs.readFileSync(filePath));
      } else {
        res.end("<h1>Dashboard not found. Create tools/meeting_dashboard.html</h1>");
      }
      return;
    }

    // The mini meeting window: transcript + tips only, to sit over the other
    // person's video in a call. A read-only viewer of /v1/meeting/stream.
    if (req.method === "GET" && url.pathname === "/v1/meeting/mini") {
      const filePath = path.join(__dirname, "meeting_mini.html");
      if (!fs.existsSync(filePath)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("meeting_mini.html not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
      res.end(fs.readFileSync(filePath));
      return;
    }

    // The dashboard's transcript reconciliation, served straight from the
    // module the Node tests exercise. One implementation, one set of rules.
    if (req.method === "GET" && url.pathname === "/v1/meeting/stream-reducer.js") {
      const reducerPath = path.join(__dirname, "meeting_stream_reducer.cjs");
      if (!fs.existsSync(reducerPath)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("stream reducer not found");
        return;
      }
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" });
      res.end(fs.readFileSync(reducerPath));
      return;
    }

    // Fast transcript endpoints: pure in-memory reads of meetingState — no
    // vault walk, no prep-note lookup, no disk IO. These are what the web
    // cockpit / external HTTP consumers should poll for live transcript text;
    // /v1/meeting/status stays the full (heavier) status surface.
    if (req.method === "GET" && (url.pathname === "/v1/transcript" || url.pathname === "/v1/transcript/latest" || url.pathname === "/v1/brain/transcript")) {
      const t0 = Date.now();
      const health = computeMeetingHealth();
      const tail = Math.max(200, Math.min(5000, Number(url.searchParams.get("tail") || 1200)));
      const body = {
        ok: true,
        recording: meetingSession.recording,
        live: meetingSession.recording && health.pcm === "receiving",
        audioSource: health.audioSource,
        transcript: liveTranscriptText().slice(-tail),
        committedTranscript: committedTranscriptText().slice(-tail),
        sttPartial: currentStreamingPartial(),
        sttPartialAt: streamingSttState.lastPartialAt || null,
        translation: (meetingState.translationText || meetingState.fullTranslationText.slice(-5000)).slice(-tail),
        transcriptLength: meetingState.fullTranscriptText.length,
        chunks: meetingSession.totalChunks,
        lastSttAt: meetingSession.lastSttAt || null,
        lastSttError: meetingSession.lastSttError || null,
        latencyMs: { http: Date.now() - t0 },
      };
      return sendJson(res, 200, body);
    }

    // Full meeting diagnostics: the observability surface so the user never
    // guesses whether capture is working. Pure in-memory read.
    /**
     * The shareable diagnostic for ONE conversation.
     *
     * No `file` parameter means the conversation happening now; with one, the
     * sidecar written next to that meeting's note when it was saved. `format`
     * chooses between the rendered Markdown (what you paste to someone) and the
     * raw JSON (what a tool reads).
     */
    if (req.method === "GET" && url.pathname === "/v1/meeting/diagnostics/report") {
      const format = (url.searchParams.get("format") || "json").toLowerCase();
      const language = normalizeUiLanguage(url.searchParams.get("lang") || readUiSettings().language);
      const fileParam = url.searchParams.get("file");
      let report;

      if (fileParam) {
        const vaultRoot = runtimePaths.vaultRoot();
        const notePath = path.resolve(vaultRoot, fileParam);
        // A bare `startsWith(vaultRoot)` also accepts a SIBLING directory that
        // merely shares the prefix — vaultRoot "…\Even G2" would pass for
        // "…\Even G2-private\x.md". Require the separator too.
        const vaultRootWithSep = vaultRoot.endsWith(path.sep) ? vaultRoot : vaultRoot + path.sep;
        if (!notePath.startsWith(vaultRootWithSep) || !notePath.toLowerCase().endsWith(".md")) {
          return sendJson(res, 400, { ok: false, error: "Caminho invalido" });
        }
        const sidecar = sttDiagnosticReportFileFor(notePath);
        if (!sidecar || !fs.existsSync(sidecar)) {
          return sendJson(res, 404, {
            ok: false,
            error: "no_diagnostic_for_session",
            message: "Esta reunião foi gravada antes do diagnóstico compartilhável existir, ou não teve eventos de transcrição.",
          });
        }
        try {
          report = JSON.parse(fs.readFileSync(sidecar, "utf8"));
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: safeError(error) });
        }
      } else {
        report = buildSttDiagnosticReport({ language });
      }

      if (format === "md" || format === "markdown" || format === "text") {
        const markdown = sttJournalModule.formatReportMarkdown(report);
        const stamp = String(report.session?.startedAt || "").slice(0, 10) || "live";
        res.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `attachment; filename="transcript-diagnostic-${stamp}.md"`,
        });
        return res.end(markdown);
      }
      return sendJson(res, 200, { ok: true, report, markdown: sttJournalModule.formatReportMarkdown(report) });
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/diagnostics") {
      const t0 = Date.now();
      const health = computeMeetingHealth();
      return sendJson(res, 200, {
        ok: true,
        session: {
          recording: meetingSession.recording,
          startedAt: meetingSession.startedAt,
          meetingTitle: meetingSession.meetingTitle,
          mode: meetingSession.mode,
          assistanceStrategy: getMode(meetingSession.mode).assistanceStrategy,
          durationSec: meetingClock.elapsedSec(),
        },
        health,
        audio: {
          source: health.audioSource,
          captureEnabled: process.env.G2_MEETING_SPAWN_CAPTURE !== "0",
          captureRunning: captureState.running,
          capturePid: captureState.pid,
          socketConnected: audioCaptureSockets.size > 0,
          audioLevel: meetingSession.lastAudioLevel || 0,
          msSinceLastPacket: health.msSinceAudioPacket,
          packets: meetingSession.audioPackets || 0,
          crashRestarts: captureState.restarts,
          forcedRestarts: captureState.forcedRestarts,
          lastForcedRestartReason: captureState.lastForcedRestartReason,
          degraded: captureState.degraded === true,
          lastError: captureState.lastError,
          g2: audioSourceSnapshot(g2AudioState),
          pc: audioSourceSnapshot(pcAudioState),
        },
        stt: {
          provider: meetingSession.sttProvider,
          model: meetingSession.sttModel,
          lastAt: meetingSession.lastSttAt,
          lastError: meetingSession.lastSttError,
          msSinceLastTranscript: health.msSinceTranscript,
          droppedHallucinations: meetingSession.droppedHallucinations || 0,
          lastHallucinationReason: meetingSession.lastHallucinationReason || null,
          routing: getSttRoutingStatus(),
          streaming: sttStreamingStatus(),
        },
        // Compact form of the shareable report: the verdict and the causes, so
        // the drawer can say WHY without a second round trip. The full timeline
        // stays behind /v1/meeting/diagnostics/report — it is the heavy part and
        // nobody needs it at the 2 s refresh rate.
        diagnostic: (() => {
          const report = safeRun(() => buildSttDiagnosticReport(), null);
          if (!report) return null;
          const { timeline, ...compact } = report;
          return { ...compact, timelineEvents: timeline.length };
        })(),
        transcript: {
          chars: meetingState.fullTranscriptText.length,
          chunks: meetingSession.totalChunks,
          quality: transcriptHygiene.assessTranscriptQuality(meetingState.fullTranscriptText, {
            durationSec: meetingClock.elapsedSec(),
            forcedRestarts: captureState.forcedRestarts,
            droppedHallucinations: meetingSession.droppedHallucinations,
          }),
        },
        language: {
          mode: meetingLanguageState.mode,
          selectedLanguage: meetingLanguageState.selectedLanguage,
          effectiveLanguage: meetingLanguageState.effectiveLanguage,
          detectedLanguage: meetingLanguageState.detectedLanguage,
          source: meetingLanguageState.source,
          ...runtimeLanguageDetector.getState(),
        },
        cleanup: {
          ...transcriptHygieneMonitor.getMetrics(),
          fillerSegmentsDetected: meetingSession.fillerSegmentsDetected || 0,
          fillerSegmentsSuppressed: meetingSession.fillerSegmentsSuppressed || 0,
          duplicateSegmentsSuppressed: g2TranscriptState.droppedDuplicateUpdates || 0,
          lowConfidenceSegmentsSuppressed: meetingSession.lowConfidenceSegmentsSuppressed || 0,
          lastSuppressionReason: meetingSession.lastSuppressionReason || null,
        },
        qa: qaEngine.getStatus(),
        // Stage-by-stage view of the live pipeline. Everything here is a real
        // measured timestamp so a wrong or late transcript can be traced to the
        // stage that stalled instead of being answered with "LIVE".
        pipeline: (() => {
          const now = Date.now();
          const since = (value) => {
            const ms = timestampMs(value);
            return ms ? now - ms : null;
          };
          const lastPartialAgeMs = since(streamingSttState.lastPartialAt);
          const lastFinalAgeMs = since(streamingSttState.lastTranscriptAt);
          const lastQaEvent = qaEngine.getRecent(1, meetingSession.sessionId)[0] || null;
          return {
            sessionId: meetingSession.sessionId,
            meetingId: meetingSession.calendarEvent?.google_calendar_event_id
              || meetingSession.calendarEvent?.id
              || meetingSession.transcriptFilePath
              || meetingSession.meetingTitle
              || `session-${meetingSession.sessionId}`,
            audio: {
              lastChunkAt: lastAudioChunkAt ? new Date(lastAudioChunkAt).toISOString() : null,
              lastChunkAgeMs: lastAudioChunkAt ? now - lastAudioChunkAt : null,
              bufferedChunks: audioBufferList.length,
              level: meetingSession.lastAudioLevel || 0,
            },
            stt: {
              socket: streamingSttState.status,
              provider: streamingSttState.provider,
              model: streamingSttState.model,
              lastPartialAt: streamingSttState.lastPartialAt || null,
              lastPartialAgeMs,
              lastFinalAt: streamingSttState.lastTranscriptAt || null,
              lastFinalAgeMs,
              // Time from the last interim to the final that replaced it — the
              // number that decides whether the "final under 2s" target is met.
              partialToFinalMs: lastPartialAgeMs != null && lastFinalAgeMs != null
                ? Math.max(0, lastPartialAgeMs - lastFinalAgeMs) : null,
              audioBytesSent: streamingSttState.audioBytesSent,
              finalChunks: streamingSttState.finalChunks,
              reconnects: streamingSttState.reconnects,
            },
            transcript: {
              segments: meetingState.speakerSegments.length,
              lastCommitAt: lastTranscriptUpdateAt ? new Date(lastTranscriptUpdateAt).toISOString() : null,
              lastCommitAgeMs: lastTranscriptUpdateAt ? now - lastTranscriptUpdateAt : null,
            },
            qa: {
              phase: qaEngine.getPhase(),
              queueDepth: qaEngine.queue.length,
              lastEventAt: lastQaEvent?.detectedAt || null,
              lastEventAgeMs: since(lastQaEvent?.detectedAt),
              lastLatencyMs: lastQaEvent?.latencyMs?.total ?? null,
              lastParseError: lastQaEvent?.parseError || null,
            },
            transport: {
              websocketClients: meetingClients.size,
              audioSockets: audioCaptureSockets.size,
            },
            errors: pipelineErrors.slice(0, 10),
          };
        })(),
        g2Transcript: g2TranscriptCore.snapshot(meetingSession.translationEnabled ? g2TranslationTranscriptState : g2TranscriptState),
        clients: { hud: meetingClients.size, audio: audioCaptureSockets.size },
        latencyMs: { http: Date.now() - t0 },
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/transcript/status") {
      const t0 = Date.now();
      const health = computeMeetingHealth();
      return sendJson(res, 200, {
        ok: true,
        recording: meetingSession.recording,
        audioConnected: health.pcm === "receiving" || health.socketUp,
        audioSource: health.audioSource,
        captureRunning: captureState.running,
        sttProvider: meetingSession.sttProvider || null,
        sttRouting: getSttRoutingStatus(),
        lastSttAt: meetingSession.lastSttAt || null,
        lastSttError: meetingSession.lastSttError || null,
        transcriptLength: meetingState.fullTranscriptText.length,
        chunks: meetingSession.totalChunks,
        totalDurationSec: meetingSession.totalDurationSec,
        hudClients: meetingClients.size,
        state: !meetingSession.recording
          ? "idle"
          : (health.pcm === "receiving" ? "live" : "recording_no_audio"),
        latencyMs: { http: Date.now() - t0 },
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/status") {
      return sendJson(res, 200, getMeetingStatus());
    }

    if (req.method === "GET" && url.pathname === "/v1/settings/ui") {
      return sendJson(res, 200, { ok: true, ...readUiSettings(), supportedLanguages: ["pt", "en", "fr"] });
    }

    if (req.method === "GET" && (url.pathname === "/v1/meetings/language" || url.pathname === "/v1/meeting/language")) {
      return sendJson(res, 200, {
        ok: true,
        ...readMeetingSettings(),
        supportedLanguages: meetingLanguageModel.SUPPORTED_MEETING_LANGUAGES,
      });
    }

    if ((req.method === "POST" || req.method === "PUT") && (url.pathname === "/v1/meetings/language" || url.pathname === "/v1/meeting/language")) {
      const body = JSON.parse(await readBody(req));
      const mode = body.mode ? meetingLanguageModel.normalizeMode(body.mode) : (body.language === "auto" ? "auto" : "manual");
      const selectedLanguage = mode === "manual" ? meetingLanguageModel.normalizeLanguageCode(body.language || body.selectedLanguage) : null;
      if (mode === "manual" && !selectedLanguage) {
        return sendJson(res, 400, { ok: false, error: "language must be pt, en, or fr for manual mode" });
      }
      const updated = writeMeetingSettings({ mode, selectedLanguage, source: "user" });
      Object.assign(meetingLanguageState, updated);
      runtimeLanguageDetector.reset();
      meetingSession.language = meetingLanguageState.mode === "manual"
        ? meetingLanguageState.selectedLanguage
        : "auto";
      meetingSession.detectedLanguage = meetingLanguageState.detectedLanguage;
      g2TranscriptState.language = meetingLanguageState.effectiveLanguage || "auto";
      broadcastStatus();
      return sendJson(res, 200, {
        ok: true,
        ...meetingLanguageState,
        supportedLanguages: meetingLanguageModel.SUPPORTED_MEETING_LANGUAGES,
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/settings/ui") {
      const body = JSON.parse(await readBody(req));
      const requestedLanguage = body.language === undefined ? null : String(body.language || "").trim().toLowerCase().split(/[-_]/)[0];
      if (requestedLanguage !== null && !["pt", "en", "fr"].includes(requestedLanguage)) {
        return sendJson(res, 400, { ok: false, error: "language must be pt, en, or fr" });
      }
      if (body.transcriptAlignment !== undefined && !["left", "center", "right"].includes(String(body.transcriptAlignment).toLowerCase())) {
        return sendJson(res, 400, { ok: false, error: "transcriptAlignment must be left, center, or right" });
      }
      const settings = writeUiSettings(body);
      broadcastStatus();
      return sendJson(res, 200, { ok: true, ...settings, supportedLanguages: ["pt", "en", "fr"] });
    }

    if (req.method === "POST" && url.pathname === "/v1/meeting/control") {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      if (body.action === "start" || (body.action === "toggle" && !meetingSession.recording)) {
        try { claimBrowserCapture(body.browserCaptureId); }
        catch (error) { return sendJson(res, 409, { error: error.message }); }
      }
      await runMeetingAction(body.action, {
        language: body.language,
        translationLang: body.translationLang,
        translationEnabled: body.translationEnabled,
        meetingTitle: body.meetingTitle || body.title,
        mode: body.mode,
        calendarEvent: body.calendarEvent,
        autoPrep: body.autoPrep,
      });
      return sendJson(res, 200, getMeetingStatus());
    }

    // Toggle live translation on/off and/or set the target language mid-session.
    // Default is OFF; toggling ON translates only speech from that point on
    // (no backfill). Takes effect on the next transcribed chunk.
    if (req.method === "POST" && url.pathname === "/v1/meeting/translation") {
      const body = JSON.parse(await readBody(req));
      if (typeof body.enabled === "boolean") meetingSession.translationEnabled = body.enabled;
      if (body.lang && ["pt", "en", "fr"].includes(body.lang)) meetingSession.translationLang = body.lang;
      if (meetingSession.translationEnabled) meetingSession.translationEverEnabled = true;
      broadcastStatus();
      return sendJson(res, 200, getMeetingStatus());
    }

    // Pipeline view: which stage of the meeting is healthy, right now.
    if (req.method === "GET" && url.pathname === "/v1/meeting/pipeline") {
      const strategy = getMode(meetingSession.mode).assistanceStrategy;
      return sendJson(res, 200, pipelineMonitor.snapshot({
        language: readUiSettings().language,
        recording: meetingSession.recording,
        sessionId: meetingSession.sessionId,
        startedAt: meetingSession.startedAt,
        mode: meetingSession.mode || "conversation",
        modeLabel: getMode(meetingSession.mode).label,
        health: safeRun(() => computeMeetingHealth(), {}),
        routing: safeRun(() => getSttRoutingStatus(), {}),
        vad: safeRun(() => meetingVad.snapshot(), {}),
        manualPin: streamingSttState.manualPin || null,
        copilot: {
          strategy,
          outputs: pipelineMonitor.count("copilot_output"),
          lastOutputAt: pipelineMonitor.lastAt("copilot_output"),
          suggestion: strategy === "general_hints" ? interviewDetector.current(meetingSession.sessionId) : null,
        },
      }));
    }
    // EB-Glasses simulator. The browser runs the SAME display engine that is
    // compiled into the glasses app (.ehpk): mobile_g2_display_core.cjs and its
    // one dependency, read from disk on every request, so the simulator can
    // never fall behind the glasses again (the old cockpit simulator stayed on
    // the frozen four-page g2_display_core.cjs while the app moved to 0.12.x).
    if (req.method === "GET" && url.pathname === "/v1/g2/glasses") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(fs.readFileSync(path.join(__dirname, "g2_glasses_simulator.html"), "utf8"));
    }
    if (req.method === "GET" && url.pathname === "/v1/g2/glasses-core.js") {
      const read = (name) => fs.readFileSync(path.join(__dirname, name), "utf8");
      const stat = (name) => fs.statSync(path.join(__dirname, name)).mtime.toISOString();
      let appVersion = null;
      try { appVersion = JSON.parse(read(path.join("meeting-hub-app", "app.json"))).version || null; } catch {}
      const wrap = (name, body) => `modules[${JSON.stringify(name)}] = function (module, exports, require) {\n${body}\n};\n`;
      const bundle = [
        "(function () {",
        "const modules = {}; const cache = {};",
        "function load(name) { const key = name.replace(/^\\.\\//, ''); if (cache[key]) return cache[key].exports; const module = { exports: {} }; cache[key] = module; modules[key](module, module.exports, load); return module.exports; }",
        wrap("mobile_text_safety.cjs", read("mobile_text_safety.cjs")),
        wrap("mobile_g2_display_core.cjs", read("mobile_g2_display_core.cjs")),
        "window.EBGlassesCore = load('mobile_g2_display_core.cjs');",
        `window.EBGlassesCoreInfo = ${JSON.stringify({ appVersion, coreModifiedAt: stat("mobile_g2_display_core.cjs") })};`,
        "}());",
      ].join("\n");
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      return res.end(bundle);
    }
    // "How does this screen get its data?" — one flow per menu, with the live
    // state of every source that can break (expired logins, failed syncs).
    if (req.method === "GET" && url.pathname === "/v1/flows") {
      const brain = safeRun(() => brainStatus({ fast: true, includeInlineTasks: false }), {});
      const brainState = brain.state || brain || {};
      const [notebooklm, captureUp] = await Promise.all([
        Promise.race([notebookLmStatus({ timeoutMs: 1200 }).catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))]),
        new Promise((resolve) => {
          const probe = http.get({ host: "127.0.0.1", port: 4025, path: "/", timeout: 800 }, (response) => { response.resume(); resolve(true); });
          probe.on("timeout", () => { probe.destroy(); resolve(false); });
          probe.on("error", () => resolve(false));
        }),
      ]);
      return sendJson(res, 200, uiFlows.buildFlows({
        language: readUiSettings().language,
        live: {
          calendar: calendarSyncState,
          brainGoogle: brainState.runs && brainState.runs[0] ? brainState.runs[0].google_calendar : null,
          todoist: safeRun(() => (readTodoistCache() || {}), {}),
          brain: brainState,
          notebooklm,
          captureUp,
          recording: meetingSession.recording,
        },
      }));
    }
    if (req.method === "GET" && url.pathname === "/v1/flows/view") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(fs.readFileSync(path.join(__dirname, "ui_flows.html"), "utf8"));
    }
    // Which installation this is (the owner runs his own Even Brain and a test
    // copy of the published EB-Web side by side). Set by each launcher; unset on
    // a normal installation, which then shows no badge at all.
    if (req.method === "GET" && url.pathname === "/v1/instance") {
      const kind = ["personal", "test"].includes(INSTANCE_KIND) ? INSTANCE_KIND : null;
      return sendJson(res, 200, {
        kind,
        label: kind ? String(process.env.EB_INSTANCE_LABEL || "").slice(0, 60) || null : null,
        color: kind && /^#[0-9a-f]{6}$/i.test(process.env.EB_INSTANCE_COLOR || "") ? process.env.EB_INSTANCE_COLOR : null,
        port: PORT,
      });
    }
    // Browser scripts for the Meeting Assistant: the Pipeline renderer and the
    // page translator. Plain files next to this one, served as-is.
    const meetingScripts = { "/v1/meeting/pipeline/view.js": "meeting_pipeline_view.js", "/v1/meeting/i18n.js": "meeting_i18n.js", "/v1/instance-badge.js": "instance_badge.js", "/v1/flows/view.js": "ui_flows_view.js" };
    if (req.method === "GET" && meetingScripts[url.pathname]) {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      return res.end(fs.readFileSync(path.join(__dirname, meetingScripts[url.pathname]), "utf8"));
    }
    if (req.method === "GET" && url.pathname === "/v1/meeting/pipeline/view") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(fs.readFileSync(path.join(__dirname, "meeting_pipeline.html"), "utf8"));
    }
    // IRIS modes: list available modes, or switch the active mode mid-session.
    // Manual control of the live transcription provider (Pipeline sheet).
    if (req.method === "POST" && url.pathname === "/v1/meeting/stt/switch") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const target = String(body.provider || "").trim().toLowerCase();
      const result = await manualSwitchStreamingProvider(target);
      return sendJson(res, result.ok ? 200 : 409, result);
    }
    if (req.method === "POST" && url.pathname === "/v1/meeting/mode-suggestion/dismiss") {
      interviewDetector.dismiss();
      broadcastStatus();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/v1/meeting/modes") {
      return sendJson(res, 200, { modes: listModes(), active: meetingSession.mode });
    }
    if (url.pathname === "/v1/live-case" || url.pathname.startsWith("/v1/live-case/")) {
      if (await handleLiveCaseRoute(req, res, url)) return;
    }
    if (req.method === "POST" && url.pathname === "/v1/meeting/mode") {
      const body = JSON.parse(await readBody(req));
      const resolved = meetingModeSettings.normalizeMode(body.mode);
      meetingSession.mode = resolved;
      meetingModeSettings.writeSettings(runtimePaths.vaultRoot(), { mode: resolved });
      interviewDetector.dismiss();
      qaEngine.setMode(resolved);
      answerStage.clear();
      interviewState.lastHint = null;
      interviewState.lastHintAt = 0;
      interviewerState.lastHint = null;
      interviewerState.lastHintAt = 0;
      broadcastStatus();
      return sendJson(res, 200, { ok: true, active: resolved, modes: listModes() });
    }

    // Custom-mode creation was retired in 0.9.0: the assistance contract has
    // exactly three strategies so browser, provider and G2 cannot diverge.
    if (
      (req.method === "POST" && ["/v1/meeting/modes", "/v1/meeting/modes/generate"].includes(url.pathname))
      || (req.method === "DELETE" && url.pathname === "/v1/meeting/modes")
    ) {
      return sendJson(res, 410, {
        ok: false,
        error: "custom_modes_retired",
        active: meetingSession.mode,
        modes: listModes(),
      });
    }

    // IRIS Quick Actions: list (scoped to the active mode unless ?all=1), create,
    // delete, and run-against-the-live-transcript.
    if (req.method === "GET" && url.pathname === "/v1/meeting/quick-actions") {
      const all = url.searchParams.get("all") === "1";
      const actions = all ? irisQuickActions.load() : irisQuickActions.listForMode(meetingSession.mode);
      return sendJson(res, 200, { actions, mode: meetingSession.mode });
    }
    if (req.method === "POST" && url.pathname === "/v1/meeting/quick-actions") {
      try {
        const body = JSON.parse(await readBody(req));
        const action = irisQuickActions.create({ label: body.label, instruction: body.instruction, modes: body.modes });
        return sendJson(res, 200, { ok: true, action });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
    }
    if (req.method === "DELETE" && url.pathname === "/v1/meeting/quick-actions") {
      const id = url.searchParams.get("id");
      const removed = id ? irisQuickActions.remove(id) : false;
      return sendJson(res, removed ? 200 : 404, { ok: removed });
    }
    if (req.method === "POST" && url.pathname === "/v1/meeting/quick-action/run") {
      const body = JSON.parse(await readBody(req));
      const action = irisQuickActions.get(body.id);
      if (!action) return sendJson(res, 404, { ok: false, error: "quick action not found" });
      const transcript = meetingState.fullTranscriptText || meetingState.transcriptText || "";
      if (!transcript.trim()) return sendJson(res, 200, { ok: false, error: "sem transcrição ainda" });
      try {
        const { system, user } = irisQuickActions.buildRunPrompt(action, transcript);
        const result = await generateText(system, user, { maxTokens: 300, temperature: 0.4 });
        const text = (result || "").trim();
        if (text) {
          addMeetingCue({
            type: "answer",
            priority: "high",
            title: compactCueText(action.label, 80),
            short: text,
            detail: text,
            source: "quick_action",
          });
          broadcast({ type: "qa", text });
        }
        return sendJson(res, 200, { ok: !!text, result: text, action: action.id });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/sessions") {
      return sendJson(res, 200, { sessions: readMeetingSessions() });
    }

    if (req.method === "GET" && url.pathname === "/v1/actions") {
      const status = url.searchParams.get("status") || "open";
      const includeInlineTasks = url.searchParams.get("include_inline") === "1";
      const filter = url.searchParams.get("filter") || status;
      const project = String(url.searchParams.get("project") || "").trim().toLowerCase();
      const today = new Date().toISOString().slice(0, 10);
      const allActionFiles = listActions({ status: null, includeInlineTasks });
      const allActions = allActionFiles.map(actionToApi);
      const actions = allActions.filter((action) => {
        if (project && String(action.project).toLowerCase() !== project) return false;
        if (filter === "all") return true;
        if (filter === "completed") return action.status === "done";
        if (filter === "today") return !["done", "ignored"].includes(action.status) && String(action.dueDate).slice(0, 10) === today;
        if (filter === "overdue") return !["done", "ignored"].includes(action.status) && /^\d{4}-\d{2}-\d{2}/.test(action.dueDate) && action.dueDate.slice(0, 10) < today;
        if (filter === "high") return !["done", "ignored"].includes(action.status) && ["P1", "P2"].includes(action.priority);
        if (filter === "blocked") return action.status === "blocked";
        if (filter === "in_progress") return action.status === "in_progress";
        if (filter === "meeting") return action.source === "meeting";
        if (filter === "qa") return action.source === "qa";
        if (filter === "pending_todoist") return !action.todoistTaskId && action.todoistSyncStatus === "pending";
        return action.status === (status === "all" ? "open" : status);
      });
      return sendJson(res, 200, {
        actions,
        summary: summarizeActions(allActionFiles),
        config: readActionConfig(),
        status: "ok",
        source: "vault",
        configured: true,
        inline_tasks_included: includeInlineTasks,
        envelope: envelope({ source: "vault_actions", data: { count: actions.length } }),
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/actions") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const result = await createLocalActionAndMaybeTodoist({
        title: body.title,
        owner: body.owner,
        project: body.project,
        priority: body.priority,
        due: body.due || body.dueDate,
        notes: body.notes,
        source: body.source || "dashboard",
        tags: ["todoist", ...(Array.isArray(body.tags) ? body.tags : [])],
      });
      invalidateSnapshotContext();
      return sendJson(res, 201, result);
    }

    if (req.method === "GET" && url.pathname === "/v1/suggestions") {
      return sendJson(res, 200, { ok: true, ...actionSuggestions.board() });
    }
    const suggestionRoute = url.pathname.match(/^\/v1\/suggestions\/([^/]+)\/(accept|ignore|done|undo)$/);
    if (suggestionRoute && req.method === "POST") {
      const id = decodeURIComponent(suggestionRoute[1]);
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const result = suggestionRoute[2] === "undo"
        ? actionSuggestions.undo(id)
        : actionSuggestions.decide(id, suggestionRoute[2], { title: body.title, date: body.date, priority: body.priority });
      invalidateSnapshotContext();
      return sendJson(res, result.ok ? 200 : 404, { ok: result.ok, error: result.error, suggestion: result.suggestion, action: result.action ? actionToApi(result.action) : null });
    }

    const actionRoute = url.pathname.match(/^\/v1\/actions\/([^/]+)(?:\/(complete|reopen|sync))?$/);
    if (actionRoute && req.method === "PATCH" && !actionRoute[2]) {
      const id = decodeURIComponent(actionRoute[1]);
      const existing = findActionById(id);
      if (!existing) return sendJson(res, 404, { ok: false, error: "action_not_found" });
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const updated = updateAction(existing.file, body);
      invalidateSnapshotContext();
      return sendJson(res, 200, { ok: true, action: actionToApi(updated) });
    }
    if (actionRoute && req.method === "POST" && actionRoute[2]) {
      const id = decodeURIComponent(actionRoute[1]);
      const operation = actionRoute[2];
      const existing = findActionById(id);
      if (!existing) return sendJson(res, 404, { ok: false, error: "action_not_found" });
      invalidateSnapshotContext(); // every operation below changes an action
      if (operation === "complete") {
        const completed = completeAction(id);
        let todoist = null;
        if (completed.metadata?.todoist_task_id) {
          try { await closeTodoistTask(completed.metadata.todoist_task_id); todoist = { ok: true, closed: true }; }
          catch (error) { todoist = { ok: false, closed: false, error: safeError(error) }; }
        }
        return sendJson(res, 200, { ok: true, action: actionToApi(completed), todoist });
      }
      if (operation === "reopen") return sendJson(res, 200, { ok: true, action: actionToApi(updateAction(existing.file, { status: "open", completed_at: "" })) });
      if (operation === "sync") {
        const todoist = await syncActionFileToTodoist(existing.file);
        const refreshed = findActionById(id);
        return sendJson(res, 200, { ok: todoist?.ok !== false, action: refreshed ? actionToApi(refreshed) : null, todoist });
      }
    }

    if (req.method === "POST" && url.pathname === "/v1/actions/complete") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const file = body.file || body.id || "";
      if (!file) {
        return sendJson(res, 400, { error: "Parâmetro 'id' ou 'file' é obrigatório." });
      }
      try {
        const result = completeAction(file);
        
        if (result.metadata.todoist_task_id) {
          try {
            await closeTodoistTask(result.metadata.todoist_task_id);
            console.log(`[Todoist] Tarefa ${result.metadata.todoist_task_id} fechada.`);
          } catch (err) {
            console.error(`[Todoist] Falha ao fechar: ${err.message}`);
          }
        }
        
        invalidateSnapshotContext();
        return sendJson(res, 200, { ok: true, action: result });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/v1/calendar/refresh") {
      const result = await refreshCalendarCache("manual");
      return sendJson(res, result.synced === false ? 502 : 200, {
        ok: result.synced !== false,
        synced: result.synced === true,
        skipped: result.skipped === true,
        meetings: Array.isArray(result.meetings) ? result.meetings.length : calendarSyncState.meetings,
        error: result.error || null,
        sync: calendarSyncState,
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/calendar/events") {
      const loaded = loadDefaultMeetings();
      const data = loaded || { meetings: [], timezone: userTimezone() };
      const date = url.searchParams.get("date");
      let meetings = data.meetings || [];

      const timezone = data.timezone || userTimezone();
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

      if (date) {
        meetings = meetings.filter((meeting) => meeting.date === date);
        if (date === todayStr) {
          meetings = meetings.filter((meeting) => {
            const timeToCompare = meeting.end_time || meeting.start_time;
            if (!timeToCompare) return true;
            return timeToCompare >= timeStr;
          });
        }
      } else {
        const futureDate = new Date();
        futureDate.setMonth(futureDate.getMonth() + 6);
        const futureParts = formatter.formatToParts(futureDate);
        const futureStr = `${futureParts.find((p) => p.type === "year").value}-${futureParts.find((p) => p.type === "month").value}-${futureParts.find((p) => p.type === "day").value}`;
        
        meetings = meetings.filter((meeting) => {
          if (meeting.date < todayStr || meeting.date > futureStr) return false;
          if (meeting.date === todayStr) {
            const timeToCompare = meeting.end_time || meeting.start_time;
            if (!timeToCompare) return true;
            return timeToCompare >= timeStr;
          }
          return true;
        });
      }
      return sendJson(res, 200, {
        timezone: data.timezone || userTimezone(),
        meetings,
        status: loaded ? "ok" : "not_configured",
        source: loaded ? "calendar_cache" : "none",
        configured: Boolean(loaded),
        sync: {
          last_success_at: calendarSyncState.lastSuccessAt,
          last_attempt_at: calendarSyncState.lastAttemptAt,
          last_error: calendarSyncState.lastError,
          auto_refresh_minutes: Math.round(CALENDAR_REFRESH_INTERVAL_MS / 60000),
        },
        envelope: envelope({
          source: "calendar",
          status: loaded ? "ok" : "not_configured",
          configured: Boolean(loaded),
          data: { count: meetings.length },
        }),
      });
    }

    // --- Workout v2 (set-level tracking, Primary + Secondary) -------------------------
    // Namespaced under /v1/workout/*; the legacy /v1/brain/workout envelope and
    // v1 session files stay untouched so existing G2/app flows keep working.
    if (url.pathname === "/v1/workout/app" && req.method === "GET") {
      const appFile = path.join(__dirname, "workout_app.html");
      if (fs.existsSync(appFile)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(fs.readFileSync(appFile));
      }
      return sendJson(res, 404, { ok: false, error: "workout_app.html not found" });
    }
    if (url.pathname.startsWith("/v1/workout/")) {
      try {
        const sub = url.pathname.slice("/v1/workout/".length);
        const qProfile = url.searchParams.get("profile") || "primary";
        // Sets marked on the G2 / phone, with the last weight per exercise.
        if (sub === "sets") {
          const log = setLog();
          if (req.method === "GET") {
            const date = url.searchParams.get("date") || "";
            return sendJson(res, 200, { ok: true, ...log.day({ profile: qProfile, date }), last: log.last({ profile: qProfile, before: date }) });
          }
          if (req.method === "POST") {
            const raw = await readBody(req);
            const body = raw.trim() ? JSON.parse(raw) : {};
            const input = { ...body, profile: body.profile || qProfile };
            const action = String(body.action || "add");
            const dayResult = action === "undo" ? log.undo(input) : (action === "weight" ? log.setWeight(input) : log.add(input));
            return sendJson(res, 200, { ok: true, ...dayResult, last: log.last({ profile: input.profile, before: input.date }) });
          }
        }
        if (req.method === "GET") {
          if (sub === "state") return sendJson(res, 200, workoutV2.getState(qProfile));
          if (sub === "template") {
            res.setHeader("content-disposition", `attachment; filename=even-brain-workout-template-${qProfile}.json`);
            return sendJson(res, 200, workoutV2.programTemplate(qProfile));
          }
          if (sub === "export") {
            res.setHeader("content-disposition", `attachment; filename=even-brain-workout-${qProfile}.json`);
            return sendJson(res, 200, workoutV2.exportProgram(qProfile));
          }
          if (sub === "history") {
            const exercise = url.searchParams.get("exercise");
            if (exercise) return sendJson(res, 200, workoutV2.exerciseHistory(qProfile, exercise));
            return sendJson(res, 200, workoutV2.history(qProfile, Number(url.searchParams.get("limit") || 20)));
          }
          if (sub === "session") return sendJson(res, 200, { ok: true, session: workoutV2.fullSession(qProfile) });
          if (sub === "routine") {
            const routine = workoutV2.getRoutine(qProfile, url.searchParams.get("id") || "");
            return sendJson(res, routine ? 200 : 404, { ok: !!routine, routine });
          }
        }
        if (req.method === "POST") {
          const raw = await readBody(req);
          const body = raw.trim() ? JSON.parse(raw) : {};
          const profile = body.profile || qProfile;
          if (sub === "start") return sendJson(res, 200, workoutV2.startSession(profile, body.routineId));
          if (sub === "set") return sendJson(res, 200, workoutV2.logSet(profile, body));
          if (sub === "set/edit") return sendJson(res, 200, workoutV2.editSet(profile, Number(body.exerciseIndex || 0), Number(body.setNumber), body.patch || body));
          if (sub === "rest") return sendJson(res, 200, workoutV2.restControl(profile, body.action || "start", body.seconds));
          if (sub === "navigate") return sendJson(res, 200, workoutV2.navigate(profile, body.action || "next", body));
          if (sub === "finish") return sendJson(res, 200, workoutV2.finishSession(profile));
          if (sub === "cancel") return sendJson(res, 200, workoutV2.cancelSession(profile));
          if (sub === "routine") return sendJson(res, 200, { ok: true, routine: workoutV2.saveRoutine(profile, body.routine || body) });
          if (sub === "routine/delete") return sendJson(res, 200, { ok: workoutV2.deleteRoutine(profile, body.routineId) });
          if (sub === "import/preview") return sendJson(res, 200, workoutV2.previewProgramImport(profile, body.program || body));
          if (sub === "import/apply") return sendJson(res, 200, workoutV2.importProgram(profile, body.program || body));
        }
        return sendJson(res, 404, { ok: false, error: `unknown workout route: ${sub}` });
      } catch (error) {
        const message = error?.message || String(error);
        const status = message === "no_active_session" ? 409 : 400;
        return sendJson(res, status, { ok: false, error: message });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/brain/workout") {
      const profile = url.searchParams.get("profile") || "primary";
      const isSecondary = profile === "secondary" || profile === "secondary";
      
      const WORKOUT_DIR = runtimePaths.vaultPath("PersonalCommandCenter", "02_Workouts");
      const planFile = isSecondary
        ? path.join(WORKOUT_DIR, "workouts_secondary.json")
        : path.join(WORKOUT_DIR, "workouts.json");
      const sessionFile = isSecondary
        ? path.join(WORKOUT_DIR, "current-session-secondary.json")
        : path.join(WORKOUT_DIR, "current-session.json");
      // Needed to advance a rotating program from the last finished session.
      const historyJsonFile = isSecondary
        ? path.join(WORKOUT_DIR, "workout-history-secondary.json")
        : path.join(WORKOUT_DIR, "workout-history.json");

      const plan = workoutManager.loadPlan(planFile);
      const session = workoutManager.loadSession(sessionFile) || {};
      const timezone = plan.timezone || userTimezone();
      
      const today = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
      const dayKey = workoutManager.weekdayKey(todayStr, timezone);
      const scheduled = workoutManager.scheduledWorkout(plan, dayKey, {
        lastWorkoutId: workoutManager.lastCompletedWorkoutId(historyJsonFile),
      });
      
      let currentExercise = null;
      let activeWorkout = null;
      let restRemaining = 0;
      
      if (session.active) {
        activeWorkout = workoutManager.workoutById(plan, session.workout_id);
        if (activeWorkout && activeWorkout.exercises) {
          currentExercise = activeWorkout.exercises[session.current_exercise_index] || null;
        }
        
        if (session.rest_started_at && session.rest_seconds != null) {
          const restStarted = new Date(session.rest_started_at).getTime();
          const elapsed = Math.max(0, Math.floor((Date.now() - restStarted) / 1000));
          restRemaining = Math.max(0, session.rest_seconds - elapsed);
        }
      }
      
      const primarySession = (isSecondary ? workoutManager.loadSession(path.join(WORKOUT_DIR, "current-session.json")) : session) || {};
      const secondarySession = (isSecondary ? session : workoutManager.loadSession(path.join(WORKOUT_DIR, "current-session-secondary.json"))) || {};

      return sendJson(res, 200, {
        session,
        todayWorkout: scheduled ? scheduled.workout : null,
        activeWorkout,
        currentExercise,
        restRemaining,
        primaryActive: !!primarySession.active,
        secondaryActive: !!secondarySession.active,
        plan: {
          weekly_schedule: plan.weekly_schedule || {},
          workouts: plan.workouts || []
        },
        status: plan ? "ok" : "not_configured",
        source: isSecondary ? "workouts_secondary" : "workouts",
        configured: Boolean(plan),
        envelope: envelope({
          source: "workout",
          status: plan ? "ok" : "not_configured",
          configured: Boolean(plan),
          data: {
            profile,
            active: Boolean(session.active),
            today: scheduled?.workout?.name || null,
          },
        }),
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/brain/workout") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const action = body.action || "";
      const profile = body.profile || "primary";
      const isSecondary = profile === "secondary" || profile === "secondary";

      const WORKOUT_DIR = runtimePaths.vaultPath("PersonalCommandCenter", "02_Workouts");
      const planFile = isSecondary
        ? path.join(WORKOUT_DIR, "workouts_secondary.json")
        : path.join(WORKOUT_DIR, "workouts.json");
      const sessionFile = isSecondary
        ? path.join(WORKOUT_DIR, "current-session-secondary.json")
        : path.join(WORKOUT_DIR, "current-session.json");
      const historyJsonFile = isSecondary
        ? path.join(WORKOUT_DIR, "workout-history-secondary.json")
        : path.join(WORKOUT_DIR, "workout-history.json");
      const historyMdFile = isSecondary
        ? path.join(WORKOUT_DIR, "workout-history-secondary.md")
        : path.join(WORKOUT_DIR, "workout-history.md");

      const opts = {
        file: planFile,
        sessionFile,
        historyJsonFile,
        historyMdFile,
        workoutCode: body.workoutCode
      };

      let message = "";
      if (action === "start") {
        message = workoutManager.startWorkout(opts);
      } else if (action === "next") {
        message = workoutManager.nextExercise(opts);
      } else if (action === "rest-start") {
        message = workoutManager.startRest(opts);
      } else if (action === "rest-skip") {
        message = workoutManager.skipRest(opts);
      } else if (action === "end") {
        message = workoutManager.endWorkout(opts);
      } else if (action === "reset") {
        const defaultSess = workoutManager.defaultSession();
        fs.writeFileSync(sessionFile, JSON.stringify(defaultSess, null, 2), "utf8");
        message = "Treino resetado com sucesso.";
      } else {
        return sendJson(res, 400, { error: "Ação de treino inválida: " + action });
      }
      
      const updatedPlan = workoutManager.loadPlan(planFile);
      const updatedSession = workoutManager.loadSession(sessionFile);
      let currentExercise = null;
      let activeWorkout = null;
      let restRemaining = 0;
      
      if (updatedSession.active) {
        activeWorkout = workoutManager.workoutById(updatedPlan, updatedSession.workout_id);
        if (activeWorkout && activeWorkout.exercises) {
          currentExercise = activeWorkout.exercises[updatedSession.current_exercise_index] || null;
        }
        if (updatedSession.rest_started_at && updatedSession.rest_seconds != null) {
          const restStarted = new Date(updatedSession.rest_started_at).getTime();
          const elapsed = Math.max(0, Math.floor((Date.now() - restStarted) / 1000));
          restRemaining = Math.max(0, updatedSession.rest_seconds - elapsed);
        }
      }
      
      return sendJson(res, 200, {
        ok: true,
        message,
        session: updatedSession,
        activeWorkout,
        currentExercise,
        restRemaining
      });
    }

    // One aggregated call for the Today screen. Replaces the cockpit's former
    // startup fan-out; everything it reads is either in-memory or a cached file,
    // so it is safe to hit on every app open.
    if (req.method === "GET" && url.pathname === "/v1/today") {
      try {
        return sendJson(res, 200, buildTodayPayload(url.searchParams.get("profile") || "primary"));
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: safeError(error) });
      }
    }

    const buildLiveWidgetSnapshot = (profile = "primary") => {
      const widgetSnapshot = require("./widget_snapshot");
      const today = safeRun(() => buildTodayPayload(profile), {});
      const sumexamples = safeRun(() => conversationSummaryCached(), {});
      const nextRaw = today?.nextMeeting?.raw || (today?.nextMeeting ? {
        title: today.nextMeeting.title,
        date: today.nextMeeting.date,
        start_time: today.nextMeeting.startTime,
        end_time: today.nextMeeting.endTime,
      } : null);
      const prep = nextRaw ? safeRun(() => autoPrep().get(nextRaw), null) : null;
      return widgetSnapshot.buildWidgetSnapshot({
        today,
        sumexamples,
        prep,
      });
    };

    if (req.method === "GET" && url.pathname === "/v1/widget/snapshot") {
      try {
        const widgetSnapshot = require("./widget_snapshot");
        const syncedFile = process.env.EVEN_BRAIN_WIDGET_SNAPSHOT_FILE;
        const synced = syncedFile ? widgetSnapshot.readSyncedSnapshot(syncedFile) : null;
        if (synced) {
          return sendJson(res, 200, { ...synced, source: "digitalocean_sync" });
        }
        const profile = url.searchParams.get("profile") || "primary";
        const nowMs = Date.now();
        if (
          globalThis.__ebWidgetSnapshotCache &&
          globalThis.__ebWidgetSnapshotCache.profile === profile &&
          nowMs - globalThis.__ebWidgetSnapshotCache.at < 60_000
        ) {
          return sendJson(res, 200, globalThis.__ebWidgetSnapshotCache.payload);
        }
        const payload = buildLiveWidgetSnapshot(profile);
        globalThis.__ebWidgetSnapshotCache = { at: nowMs, profile, payload };
        return sendJson(res, 200, payload);
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: safeError(error) });
      }
    }

    if (req.method === "POST" && url.pathname === "/v1/widget/snapshot") {
      try {
        const syncedFile = process.env.EVEN_BRAIN_WIDGET_SNAPSHOT_FILE;
        if (!syncedFile) {
          return sendJson(res, 400, { ok: false, error: "widget snapshot file store not configured on this host" });
        }
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : null;
        if (!body || body.ok !== true || typeof body.card_calendar !== "string" || typeof body.card_chats !== "string") {
          return sendJson(res, 400, { ok: false, error: "invalid widget snapshot payload" });
        }
        const widgetSnapshot = require("./widget_snapshot");
        const savedPayload = { ...body, source: "digitalocean_sync", synced_at: new Date().toISOString() };
        widgetSnapshot.writeSyncedSnapshot(syncedFile, savedPayload);
        return sendJson(res, 200, { ok: true, saved: true, synced_at: savedPayload.synced_at });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: safeError(error) });
      }
    }

    if (req.method === "POST" && url.pathname === "/v1/widget/refresh") {
      try {
        const profile = url.searchParams.get("profile") || "primary";
        globalThis.__ebWidgetSnapshotCache = null;
        todayCache = { at: 0, payload: null, profile: "" };
        conversationSummaryCache = { at: 0, value: null };
        const snapshot = buildLiveWidgetSnapshot(profile);
        globalThis.__ebWidgetSnapshotCache = { at: Date.now(), profile, payload: snapshot };

        let vmSynced = false;
        let vmError = null;
        const vmTokenFile = path.join(os.homedir(), ".openclaw", "even-brain-vm-relay-client-token.txt");
        if (!process.env.EVEN_BRAIN_WIDGET_SNAPSHOT_FILE && fs.existsSync(vmTokenFile)) {
          try {
            const vmToken = fs.readFileSync(vmTokenFile, "utf8").trim();
            const vmUrl = (process.env.EVEN_BRAIN_VM_RELAY_URL || "https://YOUR-VM-RELAY.example.workers.dev").replace(/\/$/, "");
            if (vmToken) {
              const pushRes = await fetch(`${vmUrl}/api/v1/widget/snapshot`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${vmToken}` },
                body: JSON.stringify({ ...snapshot, source: "digitalocean_sync" }),
                signal: AbortSignal.timeout(8000),
              });
              const pushBody = await pushRes.json().catch(() => null);
              vmSynced = Boolean(pushRes.ok && pushBody && pushBody.ok === true);
              if (!vmSynced) vmError = `HTTP ${pushRes.status}`;
            }
          } catch (err) {
            vmError = safeError(err);
          }
        }
        return sendJson(res, 200, { ok: true, snapshot, vm_synced: vmSynced, ...(vmError ? { vm_error: vmError } : {}) });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: safeError(error) });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/system/health") {
      try {
        return sendJson(res, 200, collectSystemHealth());
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: safeError(error), status: "offline", services: [], attention: [], connected: [] });
      }
    }

    // Capture alerts for the cockpit's Conversas tab badge (no capture token here).
    if (req.method === "GET" && url.pathname === "/v1/capture/alerts") {
      const snap = captureAlertsSnapshot();
      const lang = url.searchParams.get("lang") === "pt" ? "pt" : "en";
      const alerts = snap ? (lang === "pt" ? snap.alerts_pt : snap.alerts) : [];
      return sendJson(res, 200, { ok: true, enabled: Boolean(snap), checked: snap?.checked === true, generatedAt: snap?.generatedAt || null, alerts });
    }

    // Everything ever asked through Search, newest first, optionally filtered.
    // Read-only and additive; no LLM, no retrieval.
    if (req.method === "GET" && url.pathname === "/v1/search/history") {
      if (!searchHistory) return sendJson(res, 200, { ok: false, error: "search history unavailable", total: 0, entries: [] });
      try {
        const listed = searchHistory.list({
          query: url.searchParams.get("q") || "",
          limit: Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || 50))),
        });
        return sendJson(res, 200, { ok: true, ...listed });
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: safeError(error), total: 0, entries: [] });
      }
    }

    // "What have I already asked about this?" — used by the phone before it
    // sends a typed search, and returned inline on every voice answer.
    if (req.method === "GET" && url.pathname === "/v1/search/related") {
      const question = url.searchParams.get("q") || "";
      return sendJson(res, 200, { ok: true, question, related: relatedSearches(question, 3) });
    }

    // Every captured ChatGPT/Claude conversation, not just today and this week.
    //
    // The daily archive under 60_Diario/Resumos_IA/history/ has held months of
    // digested conversations all along and nothing ever exposed it, so the only
    // reachable window was the current day and week. This is that archive,
    // flattened, newest first, with the same asked/answered/considerations
    // digest the sumexamples carry.
    // --- Reader: documents added from the phone (PDF/DOCX/TXT/pasted text)
    // and the conversations captured on this PC, as sections the G2 pages
    // through. See tools/reader_library.js.
    if (url.pathname === "/v1/health/app" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(fs.readFileSync(path.join(__dirname, "health_app.html")));
    }
    if (url.pathname.startsWith("/v1/health/")) {
      try {
        const service = healthService();
        if (req.method === "GET" && url.pathname === "/v1/health/summary") {
          // Files dropped into the inbox start importing in the background; the
          // summary answers at once with whatever is already there.
          const scan = service.scanInbox();
          return sendJson(res, 200, { ...service.summary(), inbox: scan });
        }
        if (req.method === "GET" && url.pathname === "/v1/health/day") {
          const day = service.day(url.searchParams.get("date") || "");
          return day ? sendJson(res, 200, { ok: true, day }) : sendJson(res, 400, { ok: false, error: "date_required" });
        }
        if (req.method === "GET" && url.pathname === "/v1/health/series") {
          return sendJson(res, 200, service.series(url.searchParams.get("days") || 730));
        }
        if (req.method === "GET" && url.pathname === "/v1/health/status") {
          return sendJson(res, 200, { ok: true, import: service.status() });
        }
        if (req.method === "POST" && url.pathname === "/v1/health/import-inbox") {
          return sendJson(res, 200, { ok: true, ...service.scanInbox() });
        }
        if (req.method === "POST" && url.pathname.startsWith("/v1/health/upload/")) {
          const body = JSON.parse((await readBody(req, 1024 * 1024)) || "{}");
          if (url.pathname === "/v1/health/upload/begin") return sendJson(res, 200, { ok: true, ...service.beginUpload({ fileName: body.fileName, size: body.size }) });
          if (url.pathname === "/v1/health/upload/chunk") return sendJson(res, 200, { ok: true, ...service.appendChunk(body.uploadId, body.index, body.data) });
          if (url.pathname === "/v1/health/upload/finish") return sendJson(res, 200, { ok: true, ...service.finishUpload(body.uploadId) });
        }
        if (req.method === "POST" && url.pathname === "/v1/health/ingest") {
          const raw = await readBody(req, 8 * 1024 * 1024);
          const result = service.ingest(raw);
          return sendJson(res, result.ok ? 200 : (result.status || 400), result);
        }
        return sendJson(res, 404, { ok: false, error: "health_route_not_found" });
      } catch (error) {
        return sendJson(res, Number(error && error.status) || 500, { ok: false, error: safeError(error) });
      }
    }
    if (url.pathname.startsWith("/v1/reader/")) {
      const library = readerLibrary();
      const fail = (error) => sendJson(res, Number(error && error.status) || 500, { ok: false, error: safeError(error) });
      try {
        if (req.method === "GET" && url.pathname === "/v1/reader/library") {
          // New files in the OneDrive drop folder are imported first (bounded:
          // three per request, each in its own child process with a deadline).
          let inbox = [];
          try { inbox = await library.importInbox({ max: 3, timeoutMs: 45000 }); } catch { inbox = []; }
          const conversations = library.listConversations({ q: url.searchParams.get("q") || "", limit: Number(url.searchParams.get("limit") || 80) });
          return sendJson(res, 200, {
            ok: true,
            generated_at: new Date().toISOString(),
            documents: library.list(),
            conversations: conversations.conversations,
            conversationsTotal: conversations.total,
            conversationsCaptured: conversations.captured,
            inboxImported: inbox,
          });
        }
        if (req.method === "GET" && url.pathname === "/v1/reader/document") {
          const doc = library.get(url.searchParams.get("id") || "");
          return doc ? sendJson(res, 200, { ok: true, document: doc }) : sendJson(res, 404, { ok: false, error: "document_not_found" });
        }
        if (req.method === "GET" && url.pathname === "/v1/reader/conversation") {
          const conversation = library.getConversation(url.searchParams.get("id") || "");
          return conversation ? sendJson(res, 200, { ok: true, conversation }) : sendJson(res, 404, { ok: false, error: "conversation_not_found" });
        }
        if (req.method === "POST") {
          const raw = await readBody(req, 4 * 1024 * 1024);
          const body = raw.trim() ? JSON.parse(raw) : {};
          if (url.pathname === "/v1/reader/text") {
            return sendJson(res, 200, { ok: true, document: library.importText({ title: body.title, text: body.text, source: "phone" }) });
          }
          if (url.pathname === "/v1/reader/upload/begin") {
            return sendJson(res, 200, { ok: true, ...library.beginUpload({ fileName: body.fileName, size: body.size, title: body.title }) });
          }
          if (url.pathname === "/v1/reader/upload/chunk") {
            return sendJson(res, 200, { ok: true, ...library.appendChunk(body.uploadId, body.index, body.data) });
          }
          if (url.pathname === "/v1/reader/upload/finish") {
            return sendJson(res, 200, { ok: true, document: await library.finishUpload(body.uploadId, { title: body.title }) });
          }
          if (url.pathname === "/v1/reader/document/delete") {
            return sendJson(res, 200, { ok: library.remove(String(body.id || "")) });
          }
          if (url.pathname === "/v1/reader/document/rename") {
            const renamed = library.rename(String(body.id || ""), body.title);
            return renamed ? sendJson(res, 200, { ok: true, document: renamed }) : sendJson(res, 404, { ok: false, error: "document_not_found" });
          }
        }
        return sendJson(res, 404, { ok: false, error: "reader_route_not_found" });
      } catch (error) {
        if (error instanceof SyntaxError) return sendJson(res, 400, { ok: false, error: "invalid_json" });
        return fail(error);
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/mobile/conversations") {
      try {
        const query = String(url.searchParams.get("q") || "").trim().toLowerCase();
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || 60)));
        const notes = captureSummary ? captureSummary.loadCaptureNotes() : [];
        const withDigests = captureSummary && typeof captureSummary.attachCachedDigests === "function"
          ? captureSummary.attachCachedDigests({ projects: [{ conversations: notes }] }).projects[0].conversations
          : notes;
        const sorted = withDigests
          .slice()
          .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
        const filtered = query
          ? sorted.filter((note) => `${note.title} ${note.topic_project} ${note.firstQuestion} ${note.digest?.asked || ""} ${note.digest?.answered || ""}`.toLowerCase().includes(query))
          : sorted;
        return sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          total: filtered.length,
          captured: sorted.length,
          conversations: filtered.slice(0, limit),
        });
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: safeError(error), total: 0, conversations: [] });
      }
    }

    // Additive mobile/G2 read model. It exposes the already-cached canonical
    // day/week sumexamples without changing any browser-facing response contract
    // and never invokes an LLM during a client read.
    if (req.method === "GET" && url.pathname === "/v1/mobile/sumexamples") {
      let freshness = null;
      try {
        freshness = captureSummary && typeof captureSummary.summaryFreshness === "function"
          ? captureSummary.summaryFreshness()
          : null;
      } catch (error) {
        freshness = { status: "ingestion_error", error: safeError(error) };
      }
      try {
        const sumexamples = conversationSummaryCached();
        if (sumexamples.error) {
          return sendJson(res, 200, {
            ok: false,
            generated_at: new Date().toISOString(),
            day: sumexamples.day || { total: 0, projects: [] },
            week: sumexamples.week || { total: 0, projects: [] },
            freshness: { ...(freshness || {}), status: "summary_error", error: sumexamples.error },
            error: sumexamples.error,
          });
        }
        return sendJson(res, 200, {
          ok: true,
          generated_at: new Date().toISOString(),
          day: sumexamples.day || { total: 0, projects: [] },
          week: sumexamples.week || { total: 0, projects: [] },
          freshness,
        });
      } catch (error) {
        return sendJson(res, 200, {
          ok: false,
          generated_at: new Date().toISOString(),
          day: { total: 0, projects: [] },
          week: { total: 0, projects: [] },
          freshness: { ...(freshness || {}), status: "summary_error", error: safeError(error) },
          error: safeError(error),
        });
      }
    }

    // Rebuilds the canonical daily/weekly note on demand, using the existing
    // generator rather than a second implementation. Mobile-only and additive:
    // no browser route, response shape or stored note format changes.
    if (req.method === "POST" && url.pathname === "/v1/mobile/sumexamples/rebuild") {
      const period = url.searchParams.get("period") === "week" ? "week" : "day";
      try {
        if (!captureSummary) throw new Error("conversation capture summary module unavailable");
        const today = captureSummary.todayParis();
        // generateSummary attaches the per-conversation digests (asked / answered /
        // considerations) from the cache and archives the period for the calendar.
        // useLlm:false keeps this route instant — the capture server's background
        // job is what upgrades a digest the LLM has not written yet.
        const built = await captureSummary.generateSummary({ period, date: today, useLlm: false });
        const summary = built.summary;
        const note = built.note;
        conversationSummaryCache = { at: 0, value: null };
        return sendJson(res, 200, {
          ok: true,
          period,
          date: summary.date,
          total: summary.total,
          projects: summary.projects.length,
          note,
          rebuilt_at: new Date().toISOString(),
        });
      } catch (error) {
        return sendJson(res, 200, { ok: false, period, error: safeError(error) });
      }
    }

    // Unified search across meetings, notes, actions and captured AI
    // conversations. Reuses the existing retrieval stack (vault index + catalog)
    // rather than introducing a second search system; this route only normalizes
    // and groups what searchAll already returns.
    if (url.pathname === "/v1/search/unified" && (req.method === "POST" || req.method === "GET")) {
      let query = url.searchParams.get("q") || "";
      let source = url.searchParams.get("source") || "all";
      let limit = Number(url.searchParams.get("limit") || 20);
      if (req.method === "POST") {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        query = String(body.query || body.q || query);
        source = String(body.source || source);
        limit = Number(body.limit || limit);
      }
      query = String(query || "").trim();
      if (!query) return sendJson(res, 200, evenBrainToday.buildSearchResults([], { query: "", source }));
      try {
        const { searchAll } = require("./knowledge_vault");
        const rows = searchAll(query, { limit: Math.max(limit, 30), mode: "live", rawQuery: query });
        return sendJson(res, 200, evenBrainToday.buildSearchResults(rows, { query, source, limit }));
      } catch (error) {
        return sendJson(res, 200, { ...evenBrainToday.buildSearchResults([], { query, source }), ok: false, error: safeError(error) });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/brain/status") {
      const status = brainStatus({ fast: true, includeInlineTasks: false });
      const host = req.headers.host || `${HOST}:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
      
      let finalUrl = `${proto}://${host}/v1`;
      if (host.startsWith("127.0.0.1") || host.startsWith("localhost")) {
        const interfaces = require("os").networkInterfaces();
        let localIp = "127.0.0.1";
        const ipv4Addresses = [];
        for (const name in interfaces) {
          for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
              if (iface.address.startsWith("169.254.")) continue;
              ipv4Addresses.push({ name, address: iface.address });
            }
          }
        }
        
        const preferred = ipv4Addresses.find(item => 
          item.name.toLowerCase().includes("wi-fi") || 
          item.name.toLowerCase().includes("wireless") || 
          item.name.toLowerCase().includes("ethernet") || 
          item.name.toLowerCase().includes("wlan") ||
          item.name.toLowerCase().includes("lan")
        );
        if (preferred) {
          localIp = preferred.address;
        } else if (ipv4Addresses.length > 0) {
          localIp = ipv4Addresses[0].address;
        }
        finalUrl = `http://${localIp}:${PORT}/v1`;
      }
      
      status.g2_agent = {
        name: "Even Brain",
        url: finalUrl,
        token_configured: AGENT_TOKEN_CONFIGURED,
        token_source: AGENT_TOKEN_SOURCE || "not_configured",
        token_preview: AGENT_TOKEN_CONFIGURED ? "[configured]" : "[not configured]",
        token: AGENT_TOKEN_CONFIGURED ? "[configured]" : "[not configured]",
      };
      status.vault = {
        ...(status.vault || {}),
        status: fs.existsSync(runtimePaths.vaultPath("99_Config", "search-index.json")) ? "ok" : "index_missing",
      };
      // Full sync history for the Sistema screen (the state file only keeps the
      // last run). Parsed from 99_Config/brain-sync-log.md, newest first.
      try {
        const logFile = runtimePaths.vaultPath("99_Config", "brain-sync-log.md");
        if (fs.existsSync(logFile)) {
          const rawLog = fs.readFileSync(logFile, "utf8");
          const entries = [];
          const headerRe = /^##\s+(\S+)\s*-\s*(\w+)\s*$/gm;
          let match;
          const headers = [];
          while ((match = headerRe.exec(rawLog)) !== null) {
            headers.push({ time: match[1], status: match[2], index: match.index, end: match.index + match[0].length });
          }
          for (let i = 0; i < headers.length; i += 1) {
            const bodyEnd = i + 1 < headers.length ? headers[i + 1].index : rawLog.length;
            const body = rawLog.slice(headers[i].end, bodyEnd);
            const details = body.split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.startsWith("- "))
              .map((line) => line.slice(2));
            entries.push({ time: headers[i].time, status: headers[i].status, details });
          }
          status.sync_history = entries.reverse().slice(0, 40);
        }
      } catch (e) {
        // History is best-effort; never break brain status over it.
      }
      status.calendar_sync = {
        last_success_at: calendarSyncState.lastSuccessAt,
        last_attempt_at: calendarSyncState.lastAttemptAt,
        last_error: calendarSyncState.lastError,
        meetings: calendarSyncState.meetings,
        google: calendarSyncState.google,
        outlook: calendarSyncState.outlook,
        auto_refresh_minutes: Math.round(CALENDAR_REFRESH_INTERVAL_MS / 60000),
      };
      status.envelope = envelope({
        source: "brain_status",
        status: status.state.last_status || "unknown",
        configured: true,
        last_sync_at: status.state.last_run_at || null,
        data: {
          actions: status.actions,
          google_calendar: status.google_calendar,
          todoist: status.todoist,
          gmail_cloudflare: status.gmail_cloudflare,
        },
      });
      return sendJson(res, 200, status);
    }

    if (req.method === "GET" && url.pathname === "/v1/todoist/health") {
      return sendJson(res, 200, {
        ok: true,
        generated_at: new Date().toISOString(),
        todoist: todoistHealth(),
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/todoist/cache") {
      const cached = readTodoistCache();
      return sendJson(res, 200, {
        ok: cached.ok === true,
        generated_at: new Date().toISOString(),
        todoist: cached,
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/todoist/cache") {
      const refreshed = await refreshTodoistCache({ timeoutMs: 12000 });
      return sendJson(res, 200, {
        ok: refreshed.ok === true,
        generated_at: new Date().toISOString(),
        todoist: refreshed,
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/business/workspace") {
      const notebookHealth = await notebookLmStatus({ timeoutMs: 1000 }).catch((error) => ({ ready: false, status: "unavailable", reason: safeError(error) }));
      return sendJson(res, 200, businessWorkspaceTools.businessWorkspace({
        meetingId: url.searchParams.get("meetingId") || null,
        notebookHealth,
        write: false,
      }));
    }

    if (req.method === "GET" && url.pathname === "/v1/business/overview") {
      const notebookHealth = await notebookLmStatus({ timeoutMs: 1000 }).catch((error) => ({ ready: false, status: "unavailable", reason: safeError(error) }));
      return sendJson(res, 200, businessWorkspaceTools.businessOverview({
        meetingId: url.searchParams.get("meetingId") || null,
        notebookHealth,
      }));
    }

    if (req.method === "GET" && url.pathname === "/v1/business/meeting-brief") {
      return sendJson(res, 200, businessWorkspaceTools.buildMeetingBrief(url.searchParams.get("meetingId") || null));
    }

    if (req.method === "POST" && url.pathname === "/v1/business/meeting-brief") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 200, businessWorkspaceTools.buildMeetingBrief(body.meetingId || null, {
        force: body.force === true,
        event: body.event || null,
      }));
    }

    if (req.method === "GET" && url.pathname === "/v1/business/jira-focus") {
      return sendJson(res, 200, businessWorkspaceTools.jiraFocus());
    }

    if (req.method === "GET" && url.pathname === "/v1/business/decisions") {
      return sendJson(res, 200, {
        ok: true,
        decisions: businessWorkspaceTools.listDecisions({
          query: url.searchParams.get("q") || "",
          limit: Number(url.searchParams.get("limit") || 40),
        }),
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/business/approvals") {
      return sendJson(res, 200, businessWorkspaceTools.approvalQueue());
    }

    if (req.method === "POST" && url.pathname === "/v1/business/approvals") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 201, { ok: true, approval: businessWorkspaceTools.createApproval(body) });
    }

    if (req.method === "POST" && url.pathname === "/v1/business/approvals/update") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const updated = businessWorkspaceTools.updateApproval(body.id, body.status || "pending");
      return sendJson(res, updated ? 200 : 404, updated ? { ok: true, approval: updated } : { ok: false, error: "approval_not_found" });
    }

    if (req.method === "POST" && url.pathname === "/v1/business/debrief") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 200, businessWorkspaceTools.meetingDebrief({
        meetingId: body.meetingId || null,
        title: body.title || meetingSession.meetingTitle || "",
        transcript: body.transcript || meetingState.fullTranslationText || meetingState.fullTranscriptText || "",
      }));
    }

    if (req.method === "POST" && url.pathname === "/v1/business/confluence/compose") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 200, businessWorkspaceTools.confluenceComposer(body));
    }

    if (req.method === "POST" && url.pathname === "/v1/business/requirements") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 200, businessWorkspaceTools.requirementFactory(body));
    }

    if (req.method === "POST" && url.pathname === "/v1/business/search") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 200, businessWorkspaceTools.unifiedWorkSearch(body.query || body.question || "", {
        mode: body.mode || "auto",
      }));
    }

    if (req.method === "POST" && url.pathname === "/v1/notes") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const title = String(body.title || "Nova Nota").trim();
      const content = String(body.content || "").trim();

      const inboxDir = runtimePaths.vaultPath("00_Inbox");
      fs.mkdirSync(inboxDir, { recursive: true });
      const filename = title.replace(/[^A-Za-z0-9\s_-]/g, "").trim() || "Nova Nota";
      const filePath = path.join(inboxDir, `${filename}.md`);

      const markdown = [
        "---",
        `title: "${title.replace(/"/g, '\\"')}"`,
        "type: nota",
        `created_at: "${new Date().toISOString()}"`,
        "tags: [inbox, note-creation]",
        "---",
        "",
        content
      ].join("\n");

      fs.writeFileSync(filePath, markdown, "utf8");

      try {
        indexVault();
      } catch (e) {
        console.error("Failed to re-index after adding note:", e.message);
      }

      return sendJson(res, 201, { ok: true, file: path.relative(runtimePaths.vaultRoot(), filePath).replace(/\\/g, "/") });
    }

    if (req.method === "POST" && url.pathname === "/v1/meeting/prep-notes") {
      // Attachments (base64 TXT/PDF/DOC/DOCX, up to 5) inflate ~33% over the raw
      // file size, so this route needs a much larger cap than the 1 MB default.
      const raw = await readBody(req, 25 * 1024 * 1024);
      const body = JSON.parse(raw);
      const configDir = runtimePaths.vaultPath("99_Config");
      fs.mkdirSync(configDir, { recursive: true });
      const perspective = prepPerspective(body.perspective);
      const prepFile = activePrepFile(perspective);
      
      let textToSave = "";
      if (body.text) textToSave += body.text.trim();

      // Accept up to 5 support files (TXT/PDF/DOC/DOCX). Each one is saved to
      // the vault under 20_Trabalho/Reunioes/_anexos/ and its extracted text is
      // appended to the prep context, so the files stay associated with the
      // meeting being recorded (see meetingSession.attachments + export).
      const incomingFiles = Array.isArray(body.files)
        ? body.files
        : (body.file && body.file.data ? [body.file] : []);
      if (incomingFiles.length + meetingSession.attachments.length > 5) {
        return sendJson(res, 400, { ok: false, error: "Máximo de 5 arquivos por reunião." });
      }
      const allowedExt = new Set(["txt", "pdf", "doc", "docx"]);
      // Guard against a slow upload (big PDF parse) finishing after the meeting
      // was stopped/reset — the result would attach to the WRONG meeting.
      const sessionAtUpload = meetingSession.sessionId;
      const savedAttachments = [];
      for (const file of incomingFiles) {
        if (!file || !file.data || !file.name) continue;
        const ext = String(file.name).toLowerCase().split(".").pop();
        if (!allowedExt.has(ext)) {
          return sendJson(res, 400, { ok: false, error: `Formato não suportado: ${file.name} (aceitos: TXT, PDF, DOC, DOCX)` });
        }
        try {
          const { extractTextFromBuffer } = require("./prep_notes_parser");
          const fileBuffer = Buffer.from(file.data, "base64");
          const fileText = await extractTextFromBuffer(fileBuffer, file.name);
          // Persist the original next to the meetings so the file itself stays
          // linked to the recording, not just its extracted text.
          const attachDir = runtimePaths.vaultPath("20_Trabalho", "Reunioes", "_anexos", new Date().toISOString().slice(0, 10));
          fs.mkdirSync(attachDir, { recursive: true });
          const safeName = String(file.name).replace(/[^\w.\-\s]/g, "_");
          const savedFile = path.join(attachDir, `${Date.now()}-${safeName}`);
          fs.writeFileSync(savedFile, fileBuffer);
          const savedRel = path.relative(runtimePaths.vaultRoot(), savedFile).replace(/\\/g, "/");
          savedAttachments.push({ name: file.name, savedPath: savedRel, chars: fileText.trim().length });
          if (fileText.trim()) {
            textToSave += (textToSave ? "\n\n" : "") + `=== Conteúdo do arquivo: ${file.name} ===\n` + fileText.trim();
          }
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
      if (meetingSession.sessionId !== sessionAtUpload) {
        return sendJson(res, 409, { ok: false, error: "A sessão de reunião mudou durante o upload. Anexe os arquivos novamente." });
      }
      meetingSession.attachments.push(...savedAttachments);

      // Append to (instead of replacing) existing prep content so attaching
      // files in a second step doesn't wipe notes saved a moment before.
      const existingPrep = body.replace === true || !fs.existsSync(prepFile)
        ? ""
        : fs.readFileSync(prepFile, "utf8").trim();
      if (existingPrep && savedAttachments.length && body.text === undefined) {
        textToSave = existingPrep + (textToSave ? "\n\n" + textToSave : "");
      }
      applyActivePrep(textToSave, perspective);

      return sendJson(res, 200, {
        ok: true,
        text: textToSave,
        perspective,
        topics: meetingSession.extractedTopics || [],
        attachments: meetingSession.attachments.map((att) => ({ name: att.name, chars: att.chars })),
      });
    }

    // Automatic prep for a calendar event, from every captured conversation.
    // GET returns the cached prep (never builds: building calls a model);
    // POST builds it (force=true rebuilds).
    if (url.pathname === "/v1/meeting/auto-prep" && (req.method === "GET" || req.method === "POST")) {
      let event;
      let force = false;
      if (req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        event = body.event || {};
        force = body.force === true;
      } else {
        event = { title: url.searchParams.get("title") || "", date: url.searchParams.get("date") || "", start_time: url.searchParams.get("start_time") || "" };
      }
      const prepEvent = {
        title: String(event.title || "").slice(0, 200),
        date: String(event.date || "").slice(0, 10),
        start_time: String(event.start_time || "").slice(0, 5),
        end_time: String(event.end_time || "").slice(0, 5),
        summary: String(event.summary || "").slice(0, 1500),
        attendees: Array.isArray(event.attendees) ? event.attendees.slice(0, 30).map(String) : [],
      };
      const prep = autoPrep();
      if (!prep.eligible(prepEvent)) return sendJson(res, 200, { ok: true, eligible: false, prep: null });
      if (req.method === "GET") return sendJson(res, 200, { ok: true, eligible: true, prep: prep.get(prepEvent) });
      if (meetingSession.recording && force) return sendJson(res, 409, { ok: false, error: "recording" });
      try {
        const built = await prep.ensure(prepEvent, { force });
        return sendJson(res, 200, { ok: true, eligible: true, prep: built });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: safeError(error) });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/prep-history") {
      const id = url.searchParams.get("id");
      if (id) {
        const item = autoPrep().readHistory(id);
        return item ? sendJson(res, 200, { ok: true, item }) : sendJson(res, 404, { ok: false, error: "not_found" });
      }
      return sendJson(res, 200, { ok: true, items: autoPrep().history({ limit: Number(url.searchParams.get("limit") || 30) }) });
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/prep-notes") {
      const perspective = prepPerspective(url.searchParams.get("perspective"));
      const prepFile = activePrepFile(perspective);
      const text = fs.existsSync(prepFile) ? fs.readFileSync(prepFile, "utf8") : "";
      return sendJson(res, 200, {
        ok: true,
        text,
        perspective,
        topics: meetingSession.extractedTopics || [],
        attachments: meetingSession.attachments.map((att) => ({ name: att.name, chars: att.chars })),
      });
    }

    if (req.method === "DELETE" && url.pathname === "/v1/meeting/prep-notes") {
      const perspective = prepPerspective(url.searchParams.get("perspective"));
      clearActivePrep(perspective);
      meetingSession.attachments = [];
      return sendJson(res, 200, { ok: true, perspective });
    }

    if (req.method === "POST" && url.pathname === "/v1/meeting/translate") {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      const filePath = runtimePaths.vaultPath(body.file);
      if (!fs.existsSync(filePath)) {
        return sendJson(res, 404, { ok: false, error: "Arquivo de reunião não encontrado." });
      }
      const targetLang = body.targetLanguage || "pt";
      
      try {
        const mdContent = fs.readFileSync(filePath, "utf8");
        // Split on the newline BEFORE each "## " heading (lookahead keeps the
        // heading with its section). The old pattern /\r\n(=##\s+)/ never matched
        // (literal "=##", CRLF-only), so this route always saw an empty transcript.
        const sections = mdContent.split(/\r?\n(?=##\s+)/);

        let header = sections[0];
        let originalTranscript = "";
        let translatedTranscript = "";
        let qaLog = "";

        for (const sec of sections) {
          const lines = sec.split(/\r?\n/);
          const heading = lines[0].replace(/^##\s+/, "").trim().toLowerCase();
          const content = lines.slice(1).join("\n").trim();
          
          if (heading.includes("transcricao") || heading.includes("transcri")) {
            originalTranscript = content;
          } else if (heading.includes("traducao") || heading.includes("tradu")) {
            translatedTranscript = content;
          } else if (heading.includes("perguntas") || heading.includes("qa")) {
            qaLog = content;
          }
        }
        
        const { translateText } = require("./knowledge_vault");
        const sourceText = originalTranscript || translatedTranscript || "";
        if (!sourceText.trim()) {
          return sendJson(res, 400, { ok: false, error: "Transcrição vazia. Nada para traduzir." });
        }
        
        const newTranslation = await translateText(sourceText, targetLang);
        
        const sysPrompt = `Você é o Even Brain. Resuma a reunião fornecida e extraia decisões e ações futuras. Escreva tudo no idioma de destino: ${targetLang === "en" ? "inglês" : (targetLang === "fr" ? "francês" : "português do Brasil")}.` +
          `
Retorne a resposta estruturada em seções markdown exatamente assim:` +
          `
### Resumo` +
          `
[Escreva o resumo curto aqui]` +
          `

### Decisões` +
          `
- [Decisão 1 ou "Nenhuma decisão explícita detectada."]` +
          `

### Ações Extraídas` +
          `
- [Ação 1 ou "Nenhuma ação explícita detectada."]`;




        const newPostprocess = await generateText(sysPrompt, newTranslation, { maxTokens: 800 });
        
        const langNames = { pt: "PT-BR", en: "English", fr: "Français" };
        const newTranslatedSection = `## Tradução (${langNames[targetLang] || "PT-BR"})\n\n${newTranslation}`;
        
        const newSections = [
          header.trim(),
          `## Transcrição original\n\n${originalTranscript}`,
          newTranslatedSection,
          `## Perguntas e respostas (QA Copilot)\n\n${qaLog}`,
          `<!-- even-brain:postprocess:start -->\n## Even Brain\n\nProcessado em: ${new Date().toISOString()}\n\n${newPostprocess}\n<!-- even-brain:postprocess:end -->`
        ];
        
        const finalMd = newSections.join("\n\n") + "\n";
        fs.writeFileSync(filePath, finalMd, "utf8");
        
        return sendJson(res, 200, {
          ok: true,
          file: body.file,
          translated: newTranslation,
          postprocess: newPostprocess,
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    // Force Even Brain to (re)generate the AI summary + decisions for an existing
    // note — used to refresh older notes that were saved with the old
    // first-sentences summary. Runs in the background; the note shows the
    // "⏳ processando" placeholder until the AI summary lands.
    if (req.method === "POST" && url.pathname === "/v1/meeting/reprocess") {
      const body = JSON.parse(await readBody(req));
      const vaultRoot = runtimePaths.vaultRoot();
      const filePath = path.resolve(vaultRoot, String(body.file || ""));
      // Containment check via path.relative (a bare startsWith prefix match would
      // also accept a sibling dir like "<vault>-other/..").
      const rel = path.relative(vaultRoot, filePath);
      if (rel.startsWith("..") || path.isAbsolute(rel) || !filePath.toLowerCase().endsWith(".md")) {
        return sendJson(res, 400, { ok: false, error: "Caminho invalido" });
      }
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { ok: false, error: "Arquivo nao encontrado" });
      processMeetingFile(filePath, { force: true }).then((r) => {
        console.log(`[Meeting] Reprocessado (${r.actions.length} acoes): ${filePath}`);
      }).catch((e) => console.error("[Meeting] Falha ao reprocessar:", e.message));
      return sendJson(res, 202, { ok: true, status: "processing" });
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/download") {
      const fileParam = url.searchParams.get("file");
      const sectionParam = url.searchParams.get("section") || "all";
      const formatParam = (url.searchParams.get("format") || "txt").toLowerCase();
      if (!fileParam) return sendJson(res, 400, { error: "Parametro file requerido" });

      const vaultRoot = runtimePaths.vaultRoot();
      const filePath = path.resolve(vaultRoot, fileParam);
      // A bare `startsWith(vaultRoot)` also accepts a SIBLING directory that
      // merely shares the prefix — vaultRoot "…\Even G2" would pass for
      // "…\Even G2-private\x.md", since path.resolve() adds no separator
      // boundary. Require the separator too. Same fix as the
      // /v1/meeting/diagnostics/report handler above.
      const vaultRootWithSep = vaultRoot.endsWith(path.sep) ? vaultRoot : vaultRoot + path.sep;
      if (!filePath.startsWith(vaultRootWithSep) || !filePath.toLowerCase().endsWith(".md")) {
        return sendJson(res, 400, { error: "Caminho invalido" });
      }
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: "Arquivo nao encontrado" });

      const content = fs.readFileSync(filePath, "utf8");
      const text = sectionParam === "all" ? content : extractMeetingSection(content, sectionParam);
      const baseName = `${sectionParam}-${path.basename(filePath, ".md")}`;
      if (formatParam === "pdf") {
        const pdf = textToSimplePdf(text || "(secao vazia ou indisponivel)", baseName);
        res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${baseName}.pdf"`
        });
        return res.end(pdf);
      }

      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="${baseName}.txt"`
      });
      return res.end(text || "(secao vazia ou indisponivel)");
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/sessions") {
      const p = sessionsLogPath();
      if (!fs.existsSync(p)) return sendJson(res, 200, []);
      try {
        const data = JSON.parse(fs.readFileSync(p, "utf8"));
        return sendJson(res, 200, data);
      } catch (e) {
        return sendJson(res, 200, []);
      }
    }

    if (req.method === "POST" && url.pathname === "/v1/meeting/iris-settings") {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      const settingsFile = runtimePaths.vaultPath("99_Config", "iris_settings.json");
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, JSON.stringify(body, null, 2), "utf8");
      meetingSession.irisSettings = body;
      
      // Save About Me profile as a text file if provided
      if (typeof body.aboutMe === "string") {
        const aboutMeFile = runtimePaths.vaultPath("99_Config", "about_me.txt");
        fs.writeFileSync(aboutMeFile, body.aboutMe, "utf8");
      }
      
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/v1/meeting/iris-settings") {
      const settingsFile = runtimePaths.vaultPath("99_Config", "iris_settings.json");
      const aboutMeFile = runtimePaths.vaultPath("99_Config", "about_me.txt");
      let aboutMe = "";
      if (fs.existsSync(aboutMeFile)) {
        aboutMe = fs.readFileSync(aboutMeFile, "utf8");
      }
      if (fs.existsSync(settingsFile)) {
        try {
          const body = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
          body.aboutMe = aboutMe;
          meetingSession.irisSettings = body;
          return sendJson(res, 200, body);
        } catch (e) {}
      }
      const defaults = { cuesActive: true, showTranscript: true, showPrep: true, endWithRing: false, mode: "work", aboutMe };
      return sendJson(res, 200, defaults);
    }

    if (req.method === "POST" && url.pathname === "/v1/auth/google/start") {
      startGoogleAuth({ port: 8765 }).then(result => {
        console.log("[OAuth] Google OAuth completed successfully:", result);
      }).catch(err => {
        console.error("[OAuth] Google OAuth error:", err.message);
      });
      return sendJson(res, 200, { ok: true, message: "OAuth iniciado no navegador. Verifique sua tela." });
    }

    if (req.method === "POST" && url.pathname === "/v1/brain/sync") {
      if (meetingSession.recording || meetingControlInFlight.size > 0) {
        return sendJson(res, 409, { ok: false, skipped: true, reason: "meeting_in_progress", message: "Brain Sync waits until the meeting is finished." });
      }
      const run = await runBrainSync();
      return sendJson(res, 200, run);
    }

    if (req.method === "GET" && url.pathname === "/v1/quick-actions") {
      const quickActions = listQuickActions();
      return sendJson(res, 200, {
        quick_actions: quickActions,
        recent: readQuickActionLog().slice(0, 20),
        status: "ok",
        source: "provider",
        configured: true,
        envelope: envelope({ source: "quick_actions", data: { count: quickActions.length } }),
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/quick-actions") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const id = body.id || body.action || (body.title ? "add_action" : "");
      try {
        const result = await executeQuickAction(id, body);
        appendQuickActionLog({
          id,
          source: body.source || "dashboard",
          ok: result.ok !== false,
          result: { status: result.run.status || result.notebooklm.reason || result.meeting.recording || result.created.todoist.reason || null },
        });
        return sendJson(res, 200, result);
      } catch (error) {
        appendQuickActionLog({
          id,
          source: body.source || "dashboard",
          ok: false,
          error: error.message,
        });
        return sendJson(res, error.statusCode || 500, { ok: false, error: error.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/notebooklm/status") {
      const status = await notebookLmStatus({ timeoutMs: 2500 });
      return sendJson(res, 200, {
        ...status,
        status: status.ready ? "ready" : (status.reason === "unavailable" ? "offline" : "not_ready"),
        configured: true,
        envelope: envelope({
          ok: status.ok,
          source: "notebooklm",
          status: status.ready ? "ready" : (status.reason === "unavailable" ? "offline" : "not_ready"),
          configured: true,
          data: { url: status.url },
          error: status.error || null,
        }),
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/display/settings") {
      return sendJson(res, 200, {
        ok: true,
        settings_file: DISPLAY_SETTINGS_FILE,
        settings: readDisplaySettings(),
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/display/settings") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 200, {
        ok: true,
        settings_file: DISPLAY_SETTINGS_FILE,
        settings: writeDisplaySettings(body.settings || body),
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/g2/contract") {
      return sendJson(res, 200, { ok: true, contract: g2DisplayCore.G2_CONTRACT });
    }

    if (req.method === "GET" && (url.pathname === "/v1/g2/simulator" || url.pathname === "/v1/g2/simulator/state")) {
      const preferLive = url.searchParams.get("mode") === "live";
      return sendJson(res, 200, await g2SimulatorPayload({ preferLive, sessionId: url.searchParams.get("sessionId") }));
    }

    if (req.method === "POST" && url.pathname === "/v1/g2/simulator/reset") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const sessionId = normalizeG2SessionId(body.sessionId);
      nextG2SessionSearchSequence(sessionId);
      setG2SessionSearchMeta(sessionId, null);
      setG2SessionState(sessionId, g2DisplayCore.defaultState());
      return sendJson(res, 200, await g2SimulatorPayload({ preferLive: false, sessionId }));
    }

    if (req.method === "POST" && url.pathname === "/v1/g2/simulator/page") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const sessionId = normalizeG2SessionId(body.sessionId);
      let index = Number(body.index);
      if (!Number.isFinite(index) && body.id) index = g2DisplayCore.PAGE_IDS.indexOf(String(body.id));
      if (!Number.isFinite(index) || index < 0 || index >= g2DisplayCore.PAGE_COUNT) {
        return sendJson(res, 400, { ok: false, error: "pagina invalida" });
      }
      setG2SessionState(sessionId, {
        ...getG2SessionState(sessionId),
        route: g2DisplayCore.rootRouteForPage(index),
        activePage: index,
        selectedItemIndex: 0,
        sectionIndex: 0,
        semanticPageIndex: 0,
        history: [],
      });
      return sendJson(res, 200, await g2SimulatorPayload({ preferLive: false, sessionId }));
    }

    if (req.method === "POST" && url.pathname === "/v1/g2/simulator/search") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const result = await applyG2SimulatorSearch(body.question, body);
      return sendJson(res, result.ok ? 200 : (result.stale ? 409 : 200), result);
    }

    if (req.method === "POST" && url.pathname === "/v1/g2/simulator/search-result") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const sessionId = normalizeG2SessionId(body.sessionId);
      const requestedId = Number(body.requestId);
      const currentId = Number(getG2SessionState(sessionId).searchRequestId || 0);
      if (Number.isFinite(requestedId) && requestedId < currentId) {
        return sendJson(res, 409, {
          ok: false,
          stale: true,
          request_id: requestedId,
          current_request_id: currentId,
          simulator: await g2SimulatorPayload({ preferLive: false, sessionId }),
        });
      }
      const requestId = Number.isFinite(requestedId) && requestedId >= currentId
        ? syncG2SessionSearchSequence(sessionId, requestedId)
        : nextG2SessionSearchSequence(sessionId);
      setG2SessionState(sessionId, g2DisplayCore.applySearchResult(getG2SessionState(sessionId), {
        ok: body.ok !== false,
        question: body.question,
        answer: body.answer || body.response,
        shortAnswer: body.shortAnswer,
        sourceType: body.sourceType,
        origin: body.origin,
        error: body.error || body.reason,
      }, requestId));
      const searchMeta = {
        request_id: requestId,
        sourceType: body.sourceType || body.origin || (body.ok === false ? "error" : "none"),
        sources: Array.isArray(body.sources) ? body.sources.slice(0, 8) : [],
        citations: Number(body.citations || 0),
        latencyMs: body.latencyMs || {},
        fallbackUsed: body.fallbackUsed === true,
        error: body.error || body.reason || null,
        completed_at: new Date().toISOString(),
      };
      setG2SessionSearchMeta(sessionId, searchMeta);
      return sendJson(res, 200, await g2SimulatorPayload({ preferLive: false, sessionId }));
    }

    if (req.method === "POST" && url.pathname === "/v1/g2/simulator/gesture") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const sessionId = normalizeG2SessionId(body.sessionId);
      // The physical client reduces locally for instant, offline-safe feedback
      // and sends the exact pre-gesture state for deterministic reconciliation.
      // Existing HTTP/browser simulator callers omit this field and preserve
      // the previous behavior and response contract.
      if (body.state && typeof body.state === "object") {
        setG2SessionState(sessionId, g2DisplayCore.normalizeState(body.state));
      }
      const gesture = g2DisplayCore.normalizeGesture(body.gesture || body.action || body.type);
      if (gesture === "other") {
        return sendJson(res, 400, { ok: false, error: "gesture invalido" });
      }

      if (body.mode === "live" && isG2AppConnected() && body.forceServer !== true) {
        const eventId = `sim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const sent = sendToG2App({
          type: "simulator_gesture",
          id: eventId,
          gesture,
          source: "http_cockpit",
          created_at: new Date().toISOString(),
        });
        g2SimulatorState = g2DisplayCore.normalizeState({
          ...g2SimulatorState,
          lastGesture: gesture,
          lastGestureAt: new Date().toISOString(),
        });
        return sendJson(res, 202, {
          ok: true,
          forwarded: true,
          sent,
          gesture,
          event_id: eventId,
          simulator: await g2SimulatorPayload({ preferLive: true }),
        });
      }

      const result = await applyG2SimulatorGesture(gesture, {
        sessionId,
        effectHandled: body.effectHandled === true,
      });
      broadcast({ type: "g2_simulator_state", simulator: result.simulator, gesture });
      return sendJson(res, 200, { ok: true, forwarded: false, ...result });
    }

    if (req.method === "GET" && url.pathname === "/v1/display/preview") {
      return sendJson(res, 200, await g2SimulatorPayload({ preferLive: true }));
    }

    if (req.method === "GET" && url.pathname === "/v1/cues/session") {
      const legacy = getMeetingCues();
      const seen = new Set(legacy.cues.map((cue) => cue.id).filter(Boolean));
      const recovered = qaEngine.getRecent(40).filter((event) => !seen.has(event.id)).map((event) => ({
        id: event.id, type: event.type.toLowerCase(), priority: event.priority,
        title: qaEngine.eventTitle(event), short: compactCueText(event.suggestion || event.suggestedResponse, 160),
        detail: event.suggestion || event.suggestedResponse || event.triggerText,
        source: event.sources?.[1]?.type || "meeting", created_at: event.detectedAt,
        status: event.status, latencyMs: event.latencyMs, degraded: event.degraded,
      }));
      const cues = [...legacy.cues, ...recovered].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
      return sendJson(res, 200, { ...legacy, source: "qa_copilot", cues, latest: cues[0] || null, qaStatus: qaEngine.getStatus() });
    }

    if (req.method === "POST" && url.pathname === "/v1/cues/session") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      if (body.action === "clear") {
        meetingState.cues = [];
        meetingState.cueKeys = new Set();
        return sendJson(res, 200, getMeetingCues());
      }
      const cue = addMeetingCue({
        type: body.type || "suggestion",
        priority: body.priority || "medium",
        title: body.title || "Dica manual",
        short: body.short || body.text || body.detail,
        detail: body.detail || body.text || body.short,
        source: body.source || "manual",
      });
      return sendJson(res, 200, { ...getMeetingCues(), added: cue });
    }

    // --- Interview Mode (Interview Copilot) ---------------------------------
    if (req.method === "GET" && url.pathname === "/v1/interview/status") {
      return sendJson(res, 200, interviewCopilot.getStatus());
    }
    if (req.method === "GET" && url.pathname === "/v1/interview/current") {
      return sendJson(res, 200, { ok: true, hint: interviewCopilot.getCurrent() });
    }
    if (req.method === "GET" && url.pathname === "/v1/interview/recent") {
      return sendJson(res, 200, { ok: true, hints: interviewCopilot.getRecent(Number(url.searchParams.get("limit") || 20)) });
    }
    if (req.method === "GET" && url.pathname === "/v1/interview/summary") {
      return sendJson(res, 200, { ok: true, summary: interviewCopilot.sessionSummary(url.searchParams.get("sessionId") || undefined) });
    }
    if (req.method === "GET" && url.pathname === "/v1/interview/health") {
      return sendJson(res, 200, interviewCopilot.healthCheck({
        keysAvailable: {
          anthropic: !!getApiKey("anthropic"), openai: !!getApiKey("openai"),
          gemini: !!getApiKey("gemini"), glm: !!getApiKey("glm"),
        },
      }));
    }
    // Setup/config: role, company, language, frequency, answer length, G2
    // width, self speaker. Persisted in 99_Config/interview-copilot.json.
    if (req.method === "POST" && url.pathname === "/v1/interview/config") {
      const body = JSON.parse(await readBody(req));
      const patch = {};
      if (typeof body.target_role === "string") patch.target_role = body.target_role.slice(0, 120);
      if (typeof body.target_company === "string") patch.target_company = body.target_company.slice(0, 120);
      if (["auto", "pt", "en", "fr"].includes(body.interview_language)) patch.interview_language = body.interview_language;
      if (["low", "balanced", "high"].includes(body.hint_frequency)) patch.hint_frequency = body.hint_frequency;
      if (["short", "standard", "detailed"].includes(body.answer_length)) patch.answer_length = body.answer_length;
      if (body.g2 && ["narrow", "medium", "wide"].includes(body.g2.text_width)) patch.g2 = { text_width: body.g2.text_width };
      const config = interviewCopilot.updateConfig(patch);
      broadcastStatus();
      return sendJson(res, 200, { ok: true, config: { ...config, models: config.models } });
    }
    // Rebuild the interview knowledge pack from the active prep note.
    // Deterministic parse runs inline (fast); the optional likely-question
    // enrichment is one LLM call at setup time — never on the live path.
    if (req.method === "POST" && url.pathname === "/v1/interview/pack/rebuild") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const prepFile = runtimePaths.vaultPath("99_Config", "active_prep_note.txt");
      const noteText = fs.existsSync(prepFile) ? fs.readFileSync(prepFile, "utf8") : "";
      if (!noteText.trim()) return sendJson(res, 422, { ok: false, error: "no_prep_notes", message: "Salve Prep Notes antes de gerar o pacote de entrevista." });
      const pack = interviewPrepPack.buildPack(noteText, {
        role: interviewCopilot.config.target_role,
        company: interviewCopilot.config.target_company,
        language: interviewCopilot.config.interview_language,
      });
      let enriched = pack;
      let enrichment = "skipped";
      if (body.enrich !== false) {
        try {
          const prompt = interviewPrepPack.buildEnrichmentPrompt(pack);
          const raw = await generateText(prompt.system, prompt.user, { maxTokens: 1200, temperature: 0.1, skipGlm: true, timeoutMs: 20000 });
          const parsed = JSON.parse(String(raw || "").replace(/^```(?:json)?\s*|\s*```$/gi, ""));
          enriched = interviewPrepPack.mergeEnrichment(pack, parsed);
          enrichment = `ok:${enriched.likelyQuestions.length}`;
        } catch (e) {
          enrichment = `failed:${e.message.slice(0, 80)}`;
        }
      }
      interviewPrepPack.savePack(enriched, runtimePaths.vaultRoot());
      interviewCopilot.setPack(enriched);
      return sendJson(res, 200, {
        ok: true, enrichment,
        pack: { sections: enriched.sections.length, qaPairs: enriched.qaPairs.length, starStories: enriched.starStories.length, questionsToAsk: enriched.questionsToAsk.length, likelyQuestions: enriched.likelyQuestions.length, builtAt: enriched.builtAt },
      });
    }
    if (req.method === "POST" && /^\/v1\/interview\/[^/]+\/feedback$/.test(url.pathname)) {
      const id = url.pathname.split("/")[3];
      const body = JSON.parse(await readBody(req));
      const hint = interviewCopilot.feedback(id, body.useful === true, body.reason || "");
      return sendJson(res, hint ? 200 : 404, { ok: !!hint, hint });
    }

    // --- Interviewer mode: live next-question hints ------------------------
    if (req.method === "GET" && url.pathname === "/v1/interviewer/status") {
      return sendJson(res, 200, interviewerHints.getStatus());
    }
    if (req.method === "GET" && url.pathname === "/v1/interviewer/current") {
      return sendJson(res, 200, { ok: true, hint: interviewerHints.getCurrent() });
    }
    if (req.method === "GET" && url.pathname === "/v1/interviewer/recent") {
      return sendJson(res, 200, { ok: true, hints: interviewerHints.getRecent(Number(url.searchParams.get("limit") || 20)) });
    }
    if (req.method === "POST" && url.pathname === "/v1/interviewer/config") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const patch = {};
      if (typeof body.candidate_name === "string") patch.candidate_name = body.candidate_name.slice(0, 120);
      if (typeof body.target_role === "string") patch.target_role = body.target_role.slice(0, 160);
      if (typeof body.company === "string") patch.company = body.company.slice(0, 160);
      if (typeof body.evaluation_criteria === "string") patch.evaluation_criteria = body.evaluation_criteria.slice(0, 1200);
      if (["auto", "pt", "en", "fr"].includes(body.language)) patch.language = body.language;
      if (["low", "balanced", "high"].includes(body.hint_frequency)) patch.hint_frequency = body.hint_frequency;
      if (body.self_speaker_id === null || typeof body.self_speaker_id === "string") patch.self_speaker_id = body.self_speaker_id || null;
      if (body.g2 && ["narrow", "medium", "wide"].includes(body.g2.text_width)) patch.g2 = { text_width: body.g2.text_width };
      return sendJson(res, 200, { ok: true, config: interviewerHints.updateConfig(patch) });
    }
    if (req.method === "POST" && url.pathname === "/v1/interviewer/pack/rebuild") {
      const contextFile = activePrepFile("interviewer");
      const contextText = fs.existsSync(contextFile) ? fs.readFileSync(contextFile, "utf8") : "";
      if (!contextText.trim()) {
        return sendJson(res, 422, { ok: false, error: "no_candidate_context", message: "Adicione o CV ou os detalhes da pessoa antes de gerar as perguntas." });
      }
      const pack = interviewPrepPack.buildPack(contextText, {
        perspective: "interviewer",
        role: interviewerHints.config.target_role,
        company: interviewerHints.config.company,
        language: interviewerHints.config.language,
      });
      interviewerHints.setPack(pack);
      return sendJson(res, 200, {
        ok: true,
        pack: { sections: pack.sections.length, role: pack.role, company: pack.company, builtAt: pack.builtAt },
      });
    }
    const interviewerAction = url.pathname.match(/^\/v1\/interviewer\/([^/]+)\/(feedback|used|skip)$/);
    if (interviewerAction && req.method === "POST") {
      const id = decodeURIComponent(interviewerAction[1]);
      const operation = interviewerAction[2];
      const body = JSON.parse((await readBody(req)) || "{}");
      const hint = operation === "feedback"
        ? interviewerHints.feedback(id, body.useful === true, body.reason || "")
        : interviewerHints.mark(id, operation === "used" ? "used" : "skipped");
      return sendJson(res, hint ? 200 : 404, { ok: !!hint, hint });
    }

    // Presentation-level compatibility API used by the generic Live Hints UI.
    if (req.method === "GET" && ["/v1/hints/status", "/v1/hints/current", "/v1/hints/recent"].includes(url.pathname)) {
      const strategy = getMode(meetingSession.mode).assistanceStrategy;
      if (strategy === "candidate_answer") {
        if (url.pathname.endsWith("/status")) return sendJson(res, 200, { ...interviewCopilot.getStatus(), strategy });
        // `holding` lets the panel say the hint is pinned while the candidate
        // answers, so a hint that deliberately does not change does not look
        // like a stuck Copilot.
        if (url.pathname.endsWith("/current")) {
          return sendJson(res, 200, {
            ok: true, strategy, hint: interviewCopilot.getCurrent(),
            holding: interviewCopilot.isHoldingHint(),
            holdMsRemaining: Math.max(0, interviewCopilot.heldUntil - Date.now()),
          });
        }
        return sendJson(res, 200, { ok: true, strategy, hints: interviewCopilot.getRecent(Number(url.searchParams.get("limit") || 20)) });
      }
      if (strategy === "interviewer_question") {
        if (url.pathname.endsWith("/status")) return sendJson(res, 200, interviewerHints.getStatus());
        if (url.pathname.endsWith("/current")) return sendJson(res, 200, { ok: true, strategy, hint: interviewerHints.getCurrent() });
        return sendJson(res, 200, { ok: true, strategy, hints: interviewerHints.getRecent(Number(url.searchParams.get("limit") || 20)) });
      }
      if (url.pathname.endsWith("/status")) return sendJson(res, 200, { ...qaEngine.getStatus(), strategy });
      if (url.pathname.endsWith("/current")) return sendJson(res, 200, { ok: true, strategy, hint: qaEngine.getCurrent() });
      return sendJson(res, 200, { ok: true, strategy, hints: qaEngine.getRecent(Number(url.searchParams.get("limit") || 20)) });
    }

    // What is on screen, what waits behind it, and the user's say over both.
    if (url.pathname === "/v1/answers/stage") {
      if (req.method === "POST") {
        const { action, id } = JSON.parse((await readBody(req)) || "{}");
        const actions = {
          next: () => answerStage.next(),
          previous: () => answerStage.previous(),
          pin: () => { answerStage.pin(true); return answerStage.pinned; },
          unpin: () => { answerStage.pin(false); return true; },
          dismiss: () => answerStage.dismiss(String(id || "")),
        };
        if (!Object.hasOwn(actions, action)) return sendJson(res, 400, { ok: false, error: "unknown_answer_action" });
        const done = actions[action]();
        return sendJson(res, 200, { ok: true, done, stage: { ...answerStage.snapshot(), mode: meetingSession.mode } });
      }
      if (req.method === "GET") return sendJson(res, 200, { ok: true, stage: { ...answerStage.snapshot(), mode: meetingSession.mode } });
    }

    if (req.method === "GET" && url.pathname === "/v1/qa/status") {
      return sendJson(res, 200, qaEngine.getStatus());
    }
    if (req.method === "GET" && url.pathname === "/v1/qa/current") {
      return sendJson(res, 200, { ok: true, event: qaEngine.getCurrent() });
    }
    if (req.method === "GET" && url.pathname === "/v1/qa/recent") {
      // Default to the live session so the panel cannot show a previous
      // meeting's cues; ?scope=all is the explicit opt-out for debugging.
      const scoped = url.searchParams.get("scope") !== "all";
      return sendJson(res, 200, {
        ok: true,
        sessionId: meetingSession.sessionId,
        events: qaEngine.getRecent(Number(url.searchParams.get("limit") || 40), scoped ? meetingSession.sessionId : undefined),
      });
    }
    const qaRoute = url.pathname.match(/^\/v1\/qa\/([^/]+)\/(dismiss|feedback|create-action|save-decision)$/);
    if (qaRoute && req.method === "POST") {
      const id = decodeURIComponent(qaRoute[1]);
      const operation = qaRoute[2];
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      const event = qaEngine.getRecent(200).find((item) => item.id === id);
      if (!event) return sendJson(res, 404, { ok: false, error: "qa_event_not_found" });
      try {
      if (operation === "dismiss") {
        answerStage.dismiss(id);
        return sendJson(res, 200, { ok: true, event: qaEngine.dismiss(id) });
      }
      if (operation === "feedback") return sendJson(res, 200, { ok: true, event: qaEngine.feedback(id, body.useful === true || body.rating === "useful", body.reason || "") });
      if (operation === "create-action") {
        if (event.convertedActionId) {
          const existing = findActionById(event.convertedActionId, options.root ? { root: options.root } : {});
          return sendJson(res, 200, { ok: true, action: existing ? actionToApi(existing) : { id: event.convertedActionId }, event, duplicatePrevented: true, externalWritePerformed: false });
        }
        const draftPayload = { title: body.title || event.suggestion || event.triggerText, description: body.description || event.triggerText, project: body.project || event.sources?.find((source) => source.project)?.project || readActionConfig().default_project, sourceMeeting: event.meetingId, triggerText: event.triggerText, confidence: event.confidence, qaEventId: event.id };
        if (body.confirm !== true) {
          let draft = businessWorkspaceTools.approvalQueue(options.root ? { root: options.root } : {}).approvals.find((item) => item.id === event.actionDraftId || item.payload?.qaEventId === event.id);
          if (!draft) draft = businessWorkspaceTools.createApproval({ id: `qa-action-${event.id}`, type: "action", title: draftPayload.title, summary: event.triggerText, payload: draftPayload, source: "qa_copilot" }, options.root ? { root: options.root } : {});
          const updatedEvent = qaEngine.markActionDraft(id, draft.id);
          return sendJson(res, 200, { ok: true, reviewRequired: true, draft, event: updatedEvent, externalWritePerformed: false });
        }
        if (!event.actionDraftId) return sendJson(res, 409, { ok: false, error: "review_required", message: "Create and review the action draft before saving." });
        const created = createActionFromQaEvent(event, { ...draftPayload, ...body }, options.root ? { root: options.root } : {});
        const updatedEvent = qaEngine.markConvertedAction(id, created.metadata.id);
        if (event.actionDraftId) businessWorkspaceTools.updateApproval(event.actionDraftId, "approved", options.root ? { root: options.root } : {});
        return sendJson(res, 201, { ok: true, action: actionToApi(created), event: updatedEvent, externalWritePerformed: false });
      }
      if (operation === "save-decision") {
        if (event.type !== "DECISION" || Number(event.evidence?.score || 0) < Number(qaEngine.config.minimum_evidence_score || 0.5)) return sendJson(res, 422, { ok: false, error: "decision_not_actionable", message: "This cue is not grounded enough to save as a decision." });
        if (event.savedDecisionId) {
          const existing = businessWorkspaceTools.listDecisions({ limit: 500, ...(options.root ? { root: options.root } : {}) }).find((item) => item.id === event.savedDecisionId);
          return sendJson(res, 200, { ok: true, decision: existing || { id: event.savedDecisionId }, event, duplicatePrevented: true, externalWritePerformed: false });
        }
        const decisionPayload = { topic: body.topic || event.normalizedTopic, decision: body.decision || event.suggestion || event.triggerText, reason: body.reason || event.suggestedResponse || "", meetingId: event.meetingId, triggerText: event.triggerText, project: body.project || event.sources.find((source) => source.project)?.project || "", sources: event.sources, confidence: event.confidence, sourceQaEventId: event.id, sourceTimestamp: event.detectedAt };
        if (body.confirm !== true) {
          let draft = businessWorkspaceTools.approvalQueue(options.root ? { root: options.root } : {}).approvals.find((item) => item.id === event.decisionDraftId || item.payload?.qaEventId === event.id);
          if (!draft) draft = businessWorkspaceTools.createApproval({ id: `qa-decision-${event.id}`, type: "decision", title: decisionPayload.topic, summary: event.triggerText, payload: { ...decisionPayload, qaEventId: event.id }, source: "qa_copilot" }, options.root ? { root: options.root } : {});
          const updatedEvent = qaEngine.markDecisionDraft(id, draft.id);
          return sendJson(res, 200, { ok: true, reviewRequired: true, draft, event: updatedEvent, externalWritePerformed: false });
        }
        if (!event.decisionDraftId) return sendJson(res, 409, { ok: false, error: "review_required", message: "Create and review the decision draft before saving." });
        const decision = businessWorkspaceTools.saveDecision({
          ...decisionPayload, ...body,
        }, options.root ? { root: options.root } : {});
        const updatedEvent = qaEngine.markSavedDecision(id, decision.id);
        if (event.decisionDraftId) businessWorkspaceTools.updateApproval(event.decisionDraftId, "approved", options.root ? { root: options.root } : {});
        return sendJson(res, 201, { ok: true, decision, event: updatedEvent, externalWritePerformed: false });
      }
      } catch (error) {
        qaEngine.recordButtonFailure();
        logEvent({ event: "qa_button_failure", operation, qaEventId: id, message: safeError(error) });
        return sendJson(res, 500, { ok: false, error: "qa_operation_failed", message: "The QA action could not be saved. The cue was preserved." });
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/voice/settings") {
      return sendJson(res, 200, {
        ok: true,
        settings_file: VOICE_SETTINGS_FILE,
        settings: readVoiceSettings(),
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/voice/settings") {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      return sendJson(res, 200, {
        ok: true,
        settings_file: VOICE_SETTINGS_FILE,
        settings: writeVoiceSettings(body.settings || body),
      });
    }

    // Which code is actually running, and which app build is asking.
    //
    // This exists because of a four-day failure that left no trace anywhere:
    // the provider process was started on 2026-08-22 and the fixes written on
    // 2026-08-26 were sitting on disk, unloaded. Mobile served a 6-conversation
    // day while the HTTP Conversas tab -- a different process, freshly started,
    // loading the same module -- served 12 for the same day. Nothing in any UI
    // could have shown that, because nothing published the one number that
    // distinguishes them: when this process started, versus when its code was
    // last written.
    //
    // Additive and read-only. New route, no existing response shape touched.
    if (req.method === "GET" && url.pathname === "/v1/diagnostics/runtime") {
      // Anything this process require()s and would keep stale in memory. The
      // list being short is not a safety margin: on 2026-09-21 this route
      // reported "current" while the glasses displayed "Groq rejected the API
      // key", a verdict provider_health.js had stopped producing hours earlier.
      // A module missing from here is a module whose staleness nobody sees.
      const watched = [
        "g2_static_provider.js",
        "conversation_capture_summary.js",
        "knowledge_vault.js",
        "interview_copilot.js",
        "meeting_qa_engine.js",
        "provider_health.js",
        "calendar_manager.js",
        "workout_manager.js",
        "search_history.js",
        "conversation_capture_writer.js",
        "transcript_budget.js",
        "g2_display_core.cjs",
        "g2_transcript_state.cjs",
      ];
      const startedAtMs = Date.now() - Math.round(process.uptime() * 1000);
      const modules = [];
      for (const name of watched) {
        try {
          const stat = fs.statSync(path.join(__dirname, name));
          modules.push({ module: name, modified_at: stat.mtime.toISOString(), stale: stat.mtimeMs > startedAtMs });
        } catch {
          modules.push({ module: name, modified_at: null, stale: false, missing: true });
        }
      }
      const stale = modules.filter((item) => item.stale);
      const clients = [...g2ClientProfiles.values()].map((profile) => ({
        client: profile.client || "unknown",
        app_version: profile.appVersion || null,
        connected_at: profile.connected_at || null,
        last_seen_at: profile.last_seen_at || null,
      }));
      return sendJson(res, 200, {
        ok: stale.length === 0,
        // A named reason, never a bare false: "the provider is running code
        // from before the last edit" and "everything is current" are different
        // situations and the UI must be able to say which one it is.
        status: stale.length ? "stale_runtime" : "current",
        process: {
          pid: process.pid,
          started_at: new Date(startedAtMs).toISOString(),
          uptime_seconds: Math.round(process.uptime()),
          node: process.version,
        },
        app_version: MOBILE_APP_VERSION,
        modules,
        stale_modules: stale.map((item) => item.module),
        connected_clients: clients,
        remedy: stale.length ? "Run tools/start_even_brain.ps1 — it restarts any service whose code is newer than its process." : null,
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/diagnostics/summary") {
      const notebook = await notebookLmStatus({ timeoutMs: 1800 }).catch((error) => ({ ok: false, ready: false, error: safeError(error) }));
      const pathSummary = (() => {
        try {
          const checks = validatePathsSync({ checkUrl: false });
          const items = checks.checks || [];
          return {
            ok: checks.ok !== false,
            ok_count: items.filter((item) => item.status === "OK" || item.ok).length,
            total: items.length,
            missing: items.filter((item) => String(item.status || "").toLowerCase().includes("missing")).map((item) => item.name || item.path).slice(0, 8),
          };
        } catch (error) {
          return { ok: false, error: safeError(error) };
        }
      })();
      const provider = {
        host: HOST,
        port: PORT,
        pid: process.pid,
        uptime_sec: Math.round(process.uptime()),
        token: tokenStatus(),
      };
      return sendJson(res, 200, {
        ok: true,
        generated_at: new Date().toISOString(),
        secrets_included: false,
        provider,
        meeting: getMeetingStatus(),
        notebooklm: {
          ok: notebook.ok !== false,
          ready: !!notebook.ready,
          status: notebook.ready ? "ready" : (notebook.reason || "not_ready"),
          url: notebook.url || null,
          error: notebook.error || null,
        },
        todoist: todoistHealth(),
        business: {
          jira: businessWorkspaceTools.jiraHealth(),
          confluence: businessWorkspaceTools.confluenceHealth(),
          decisions: businessWorkspaceTools.listDecisions({ limit: 1 }).length,
          approvals: businessWorkspaceTools.approvalQueue().approvals.length,
        },
        display: {
          settings: readDisplaySettings(),
          preview: displayPreviewSnapshot(),
        },
        cues: getMeetingCues(),
        meetingStt: getSttRoutingStatus(),
        voice: readVoiceSettings(),
        paths: pathSummary,
      });
    }

    if (req.method === "POST" && (url.pathname === "/v1/notebooklm/ask" || url.pathname === "/v1/brain/search")) {
      const raw = await readBody(req);
      const body = raw.trim() ? JSON.parse(raw) : {};
      try {
        const question = String(body.question || "").trim();
        if (!question) {
          return sendJson(res, 200, {
            ok: false,
            error: "Pergunta vazia.",
            origin: "system",
          });
        }

        // Looked up before the answer is recorded, so a question never links
        // to itself.
        const priorAsks = relatedSearches(question);
        const result = await answerBrainQuestion(question, {
          project: body.project,
          history: body.history,
          local: body.local,
          source: "dashboard",
          label: "Interacao RAG Chat",
        });
        // Typed searches belong in the history too: it is a record of what the
        // user wanted to know, not of which button they used to ask.
        rememberSearchInHistory({ ...result, question, surface: url.pathname === "/v1/brain/search" ? "web" : "notebooklm" });
        return sendJson(res, 200, { ...result, relatedAsks: priorAsks });
      } catch (e) {
        return sendJson(res, 200, {
          ok: false,
          error: e.message && e.message.includes("timeout")
            ? "A pesquisa demorou demais. Tente novamente com uma pergunta mais espec?fica ou desative o Local (Omnisearch)."
            : e.message,
          origin: "error"
        });
      }
    }

    return sendJson(res, 404, {
      error: {
        message: "Not found",
        type: "not_found",
      },
    });
  } catch (error) {
    return sendJson(res, 500, {
      error: {
        message: error.message || "Internal error",
        type: "server_error",
      },
    });
  }
  });
}

let meetingClients = new Set();
// transcriptText/translationText are capped (see the 5000-char slices below)
// because they only need to feed the small live HUD display. fullTranscriptText/
// fullTranslationText are never truncated and are what exportMeetingTranscript()
// writes to the vault, so a long meeting doesn't lose its earlier content.
const meetingState = {
  transcriptText: "",
  translationText: "",
  fullTranscriptText: "",
  fullTranslationText: "",
  speakerSegments: [],
  translationSpeakerSegments: [],
  qaLog: [],
  cues: [],
  cueKeys: new Set(),
};
let audioBufferList = [];
let audioCaptureSockets = new Set();
let browserAudioOwner = null;

function claimBrowserCapture(id) {
  if (!audioCapturePlatform().browserRequired) return;
  const socket = [...audioCaptureSockets].find(item => item.browserCaptureId === id && item.browserReady && item.readyState === 1);
  if (!id || !socket) {
    const error = new Error("Open Meetings and press Start recording to grant microphone and call-audio access in your browser.");
    error.statusCode = 409;
    throw error;
  }
  if (browserAudioOwner && browserAudioOwner !== socket && meetingSession.recording) {
    const error = new Error("Another browser window owns this recording. Pause it before switching audio sources.");
    error.statusCode = 409;
    throw error;
  }
  browserAudioOwner = socket;
}
let lastMeetingSave = null;
let nextCueId = 1;

// ---------------------------------------------------------------------------
// Transcription subsystem (see 99_Config/Docs/even-brain-transcript.md)
// ---------------------------------------------------------------------------

// The meeting clock belongs to the MEETING, not to the STT stream. Nothing in
// the STT/reconnect/language paths is allowed to touch it — that separation is
// the whole fix for the elapsed-time bug.
const meetingClock = new MeetingClock();

// Voice activity gate. Also owns the speech timeline that gives every finalized
// segment audio evidence aligned to its own time range.
let meetingVad = new MeetingVad(transcriptionConfig.getTranscriptionConfig().vad);

// The canonical transcript. `meetingState.fullTranscriptText` and
// `speakerSegments` are now derived views kept in sync for the export/QA/G2
// consumers that already read them.
const transcriptStore = new TranscriptStore({
  ...transcriptionConfig.getTranscriptionConfig().streaming,
  segmentWindow: transcriptionConfig.getTranscriptionConfig().ui.segmentWindow,
});

function compactCueText(value, max = 220) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}...` : text;
}

function addMeetingCue(input = {}) {
  const type = input.type || "suggestion";
  const title = compactCueText(input.title || type, 80);
  const short = compactCueText(input.short || input.detail || title, 160);
  const key = `${type}:${title.toLowerCase()}:${short.toLowerCase()}`;
  if (meetingState.cueKeys.has(key)) return null;
  meetingState.cueKeys.add(key);
  const cue = {
    id: input.id || `cue-${Date.now()}-${nextCueId++}`,
    type,
    priority: input.priority || "medium",
    title,
    short,
    detail: compactCueText(input.detail || short, 700),
    source: input.source || "transcript",
    confidence: input.confidence == null ? null : Number(input.confidence),
    sources: Array.isArray(input.sources) ? input.sources : [],
    latencyMs: input.latencyMs || {},
    status: input.status || "ready",
    expiresAt: input.expiresAt || null,
    suggestedQuestion: input.suggestedQuestion || "",
    suggestedResponse: input.suggestedResponse || "",
    created_at: new Date().toISOString(),
    consumed: false,
  };
  meetingState.cues.unshift(cue);
  meetingState.cues = meetingState.cues.slice(0, 40);
  broadcast({ type: "cue", cue, cues: meetingState.cues.slice(0, 8) });
  return cue;
}

function getMeetingCues() {
  return {
    ok: true,
    source: "meeting",
    status: meetingSession.recording ? "recording" : (meetingState.cues.length ? "ready" : "empty"),
    configured: true,
    updated_at: meetingState.cues[0]?.created_at || null,
    cues: meetingState.cues,
    latest: meetingState.cues[0] || null,
    counts: meetingState.cues.reduce((acc, cue) => {
      acc[cue.type] = (acc[cue.type] || 0) + 1;
      return acc;
    }, {}),
    transcriptLength: meetingState.fullTranscriptText.length,
    recording: meetingSession.recording,
  };
}

// Meeting session state — isolated from the rest of the provider.
const meetingSession = {
  sessionId: 0,
  recording: false,
  startedAt: null,
  // "auto" is a real provider mode, not a guessed English/Portuguese fallback.
  // Manual mode is the only state allowed to pin STT to one language.
  language: meetingLanguageState.mode === "manual"
    ? meetingLanguageState.selectedLanguage
    : "auto",
  detectedLanguage: meetingLanguageState.detectedLanguage || null,
  // Live translation is OFF by default and starts OFF for every meeting (the
  // user turns it on from the dashboard toggle when they want it). translationLang
  // is the target language and is remembered across meetings within a run.
  // translationEverEnabled records whether it was ever on during THIS meeting so
  // the export can distinguish "disabled" from "on but produced nothing".
  translationEnabled: false,
  translationLang: "pt",
  translationEverEnabled: false,
  meetingTitle: null,
  transcriptFilePath: null,
  totalChunks: 0,
  totalDurationSec: 0,
  sttProvider: "none",
  sttModel: null,
  lastSttError: null,
  lastSttAt: null,
  lastAudioSource: null,
  audioPackets: 0,
  // Speech as the VAD saw it, counted at the microphone and NOT at the socket.
  // The socket-level counters live on streamingSttState and reset on every
  // reconnect, so they cannot answer the one question that matters when a
  // meeting goes wrong: "has this person been talking, and has anything at all
  // come back?". These two can.
  firstSpeechAt: null,
  lastSpeechAt: null,
  // captureState.restarts counts for the life of the PROCESS, not of this
  // meeting, and the saved note printed it as though it belonged to the meeting
  // — so a fresh recording opened claiming 25 crashes it had not had. Baseline
  // it at start and export the difference.
  captureRestartsAtStart: 0,
  lastTranslationError: null,
  mode: meetingModeSettings.readSettings(runtimePaths.vaultRoot()).mode,
  // Count of STT outputs dropped as hallucinations this meeting (feeds the
  // summary quality gate and the cockpit diagnostics).
  droppedHallucinations: 0,
  lastHallucinationReason: null,
  fillerSegmentsDetected: 0,
  fillerSegmentsSuppressed: 0,
  lowConfidenceSegmentsSuppressed: 0,
  lastSuppressionReason: null,
  // Calendar event explicitly selected on the dashboard before recording.
  // Shape: { id, google_calendar_event_id, title, date, start_time, end_time,
  // attendees, html_link, conference_link } — persisted into the exported note
  // so recording/transcript/agenda stay linked without heuristics.
  calendarEvent: null,
  // Support files attached to THIS meeting (max 5, TXT/PDF/DOC/DOCX).
  // Each: { name, savedPath, chars }. Extracted text feeds the prep context.
  attachments: [],
};
const runtimeLanguageDetector = new RuntimeLanguageDetector();
const transcriptHygieneMonitor = new transcriptHygiene.TranscriptHygieneMonitor();
const fillerNoiseSuppressor = new transcriptHygiene.FillerNoiseSuppressor();
const g2TranscriptState = g2TranscriptCore.createTranscriptState();
const g2TranslationTranscriptState = g2TranscriptCore.createTranscriptState("pt");
const languageRecheckTimer = setInterval(() => {
  if (!meetingSession.recording || meetingLanguageState.mode !== "auto") return;
  const result = runtimeLanguageDetector.evaluate(Date.now(), "periodic_timer");
  meetingSession.detectedLanguage = result.state.currentLanguage || meetingSession.detectedLanguage;
  meetingLanguageState.detectedLanguage = meetingSession.detectedLanguage;
  meetingLanguageState.effectiveLanguage = meetingSession.detectedLanguage;
  if (result.switched) {
    const languageEvent = result.state.events[0] || {};
    logEvent({ event: "language_switched", from: languageEvent.from || null, to: result.state.currentLanguage, confidence: result.state.confidence, reason: result.reason, windowWords: result.state.recentWindowWords });
    broadcastStatus();
  }
}, runtimeLanguageDetector.config.periodicRecheckMs);
if (typeof languageRecheckTimer.unref === "function") languageRecheckTimer.unref();

// --- Audio-capture supervisor ----------------------------------------------
// The meeting assistant kept failing silently because meeting_audio_capture.py
// ran as a separate window with no logging and no restart -- if it died (or
// never started), audio was simply OFF and nobody could see why. The provider
// now OWNS the capture: spawns it, pipes all its output to a persistent log,
// and auto-restarts it. Gated by G2_MEETING_SPAWN_CAPTURE so the GCP VM (which
// has no audio) never tries this.
// Beside the provider log when an installation names its own log file, so a
// second installation (a test copy of EB-Web) never writes into this one.
const CAPTURE_LOG = process.env.G2_CAPTURE_LOG_FILE
  || (process.env.G2_STATIC_LOG_FILE ? path.join(path.dirname(process.env.G2_STATIC_LOG_FILE), "meeting-audio-capture.log") : null)
  || path.join(os.homedir(), ".openclaw", "logs", "meeting-audio-capture.log");
const AUDIO_CAPTURE_SETTINGS_FILE = runtimePaths.vaultPath("99_Config", "even-brain-audio-capture.json");
const captureState = {
  running: false,
  pid: null,
  restarts: 0,
  lastExitCode: null,
  lastError: null,
  startedAt: null,
  // Observability for the watchdog. forcedRestarts counts watchdog-initiated
  // kills (distinct from crash-restarts); degraded is set when the watchdog
  // WANTS to restart but is rate-limited, so the cockpit can show a real
  // "audio interrupted" state instead of silently thrashing.
  forcedRestarts: 0,
  lastForcedRestartAt: null,
  lastForcedRestartReason: null,
  degraded: false,
};
let captureProc = null;
let captureStopped = false;
let captureBackoffMs = 2000;
let captureRestartTimer = null;

function venvPython() {
  const win = path.join(__dirname, "..", ".venv", "Scripts", "python.exe");
  if (fs.existsSync(win)) return win;
  const nix = path.join(__dirname, "..", ".venv", "bin", "python");
  if (fs.existsSync(nix)) return nix;
  return process.platform === "win32" ? "python" : "python3";
}

function appendCaptureLog(line) {
  // This was the worst offender: 93.7 MB, appended to since June and never
  // rotated. appendLine rotates at 8 MB and swallows its own failures.
  logRotation.appendLine(CAPTURE_LOG, `[${new Date().toISOString()}] ${line}`);
}

function startCaptureSupervisor() {
  if (audioCapturePlatform().browserRequired) return;
  if (process.env.G2_MEETING_SPAWN_CAPTURE === "0") {
    captureState.lastError = "capture disabled by G2_MEETING_SPAWN_CAPTURE=0";
    return;
  }
  captureStopped = false;
  if (!captureState.running) spawnCapture();
}

function readAudioCaptureSettings() {
  try {
    if (!fs.existsSync(AUDIO_CAPTURE_SETTINGS_FILE)) return {};
    return JSON.parse(fs.readFileSync(AUDIO_CAPTURE_SETTINGS_FILE, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    appendCaptureLog(`audio settings invalid: ${safeError(error)}`);
    return {};
  }
}

function audioCaptureArgs(script, audioUrl) {
  const settings = readAudioCaptureSettings();
  const args = ["-u", script, "--url", audioUrl];
  const mic = process.env.G2_MEETING_MIC_DEVICE || settings.mic_device_index;
  const loopback = process.env.G2_MEETING_LOOPBACK_DEVICE || settings.loopback_device_index;
  if (mic !== undefined && mic !== null && String(mic).trim() !== "") args.push("--mic", String(mic).trim());
  if (loopback !== undefined && loopback !== null && String(loopback).trim() !== "") args.push("--loopback", String(loopback).trim());
  return args;
}

function spawnCapture() {
  if (audioCapturePlatform().browserRequired) return;
  if (captureStopped) return;
  // Never run two capture processes at once. A pending restart timer might fire
  // just after another path (startCaptureSupervisor / watchdog) already spawned
  // one; bail here and clear the stale timer so it can't double-spawn.
  if (captureRestartTimer) { clearTimeout(captureRestartTimer); captureRestartTimer = null; }
  if (captureState.running) return;
  const py = venvPython();
  const script = path.join(__dirname, "meeting_audio_capture.py");
  appendCaptureLog(`--- supervisor: iniciando captura (${py}) ---`);
  // spawn's stdio needs a real file descriptor (number), not a WriteStream
  // (whose fd is null until its async open completes). Open the log file
  // synchronously, hand the fd to the child for stdout+stderr, then close our
  // copy (the child keeps its own dup) so restarts don't leak fds.
  let outFd = "ignore";
  try {
    // The child holds this descriptor for its whole life, so rotating
    // underneath it would leave it writing into an unlinked file. Open time is
    // the only safe moment to rotate, and it is exactly when the child respawns.
    outFd = logRotation.openAppendFd(CAPTURE_LOG);
  } catch (e) {
    outFd = "ignore";
  }
  try {
    const audioUrl = process.env.G2_MEETING_AUDIO_WS_URL || `ws://${HOST}:${PORT}/v1/audio/stream`;
    const args = audioCaptureArgs(script, audioUrl);
    appendCaptureLog(`supervisor args: ${args.map((arg) => arg === audioUrl ? "<audio-ws-url>" : arg).join(" ")}`);
    captureProc = spawn(py, args, {
      cwd: path.join(__dirname, ".."),
      stdio: ["ignore", outFd, outFd],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
  } catch (e) {
    captureState.lastError = e.message;
    appendCaptureLog(`supervisor: falha ao spawnar: ${e.message}`);
    if (typeof outFd === "number") { try { fs.closeSync(outFd); } catch (_) {} }
    return scheduleCaptureRestart();
  }
  if (typeof outFd === "number") { try { fs.closeSync(outFd); } catch (_) {} }
  captureState.running = true;
  captureState.pid = captureProc.pid;
  captureState.startedAt = new Date().toISOString();
  captureState.lastExitCode = null;
  captureState.lastError = null;
  captureProc.on("exit", (code, signal) => {
    captureState.running = false;
    captureState.pid = null;
    captureState.lastExitCode = code;
    captureState.lastError = signal ? `signal ${signal}` : (code ? `exit ${code}` : null);
    appendCaptureLog(`supervisor: captura saiu (code=${code} signal=${signal})`);
    broadcastStatus();
    scheduleCaptureRestart();
  });
  captureProc.on("error", (e) => {
    captureState.lastError = e.message;
    appendCaptureLog(`supervisor: erro no processo: ${e.message}`);
  });
  // A clean run keeps going; reset backoff after it has survived 30s.
  setTimeout(() => { if (captureState.running) captureBackoffMs = 2000; }, 30000);
  broadcastStatus();
}

function scheduleCaptureRestart() {
  if (captureStopped) return;
  // A single pending restart at a time. Both the spawn-failure path and the
  // process-exit handler can call this; without the guard they stack timers and
  // spawn duplicate capture processes.
  if (captureRestartTimer) return;
  const delay = captureBackoffMs;
  captureBackoffMs = Math.min(captureBackoffMs * 1.5, 10000);
  captureState.restarts += 1;
  appendCaptureLog(`supervisor: reiniciando em ${Math.round(delay / 1000)}s (restart #${captureState.restarts})`);
  captureRestartTimer = setTimeout(() => {
    captureRestartTimer = null;
    spawnCapture();
  }, delay);
}

// Minimum gap between two watchdog-forced restarts. The 2026-07-06 failure was
// a THRASH: the old 8s socket-gap threshold fired on a transient WebSocket blip
// while the Python capture was already reconnecting on its own (3s), SIGTERM'd
// it mid-reconnect, and forced a 10-15s PyAudio cold-start — 7 times in one
// meeting, each dropping audio. This floor makes a runaway restart loop
// impossible; between attempts the meeting is marked DEGRADED, not silently
// restarted. Tunable via env for tests/hardware.
const WATCHDOG_SOCKET_GAP_MS = Number(process.env.G2_WATCHDOG_SOCKET_GAP_MS || 25000);
const WATCHDOG_NO_FRAMES_MS = Number(process.env.G2_WATCHDOG_NO_FRAMES_MS || 45000);
// A meeting nobody is in must not stay "recording" forever.
//
// Found 2026-09-03: a session started at 12:00 was still recording two and a
// half hours later with 1.5 seconds of audio in it and none since. The mobile
// engine grew this protection after the 370-minute sessions; the HTTP side
// never did, and its watchdog only ever restarted the capture process — it
// would do that indefinitely against a meeting with nobody in it.
//
// It also had a second cost nobody could see: the launcher refuses to restart
// the provider while a meeting is recording, to protect a live transcript. A
// stuck flag therefore blocked every code-change restart, permanently.
//
// Thirty minutes without a single audio frame. A real meeting delivers frames
// continuously even when the room is silent, so this can only fire on one that
// has been abandoned.
const WATCHDOG_ABANDON_NO_AUDIO_MS = Number(process.env.G2_WATCHDOG_ABANDON_MS || 1800000);
// Frames keep flowing from a desktop microphone forever, so the rule above can
// only ever catch a DEAD CAPTURE. These two catch an abandoned MEETING.
//
// Silence: 45 minutes without the voice gate hearing a single word, once
// somebody has spoken at least once. A lecture, a call on hold or a room where
// only the far side is talking all still register as speech, because the gate
// listens to the loopback mix as well as the microphone.
const WATCHDOG_ABANDON_NO_SPEECH_MS = Number(process.env.G2_WATCHDOG_ABANDON_NO_SPEECH_MS || 45 * 60_000);
// A call app was playing earlier in this meeting and has been silent this long.
const WATCHDOG_CALL_ENDED_MS = Number(process.env.G2_WATCHDOG_CALL_ENDED_MS || 30 * 60_000);
// Optional extra condition: nobody spoke for this long either. Off by default:
// the 2026-09-30 sessions ran on with family conversation and videos the
// whole time, so "silence" would never have come — the call is the signal.
const WATCHDOG_CALL_ENDED_QUIET_MS = Number(process.env.G2_WATCHDOG_CALL_ENDED_QUIET_MS || 0);
// Ceiling: no meeting anybody actually attends runs twelve hours. Deliberately
// far above the longest real session in this vault (5 h 16 m on 2026-09-02) so
// it can only ever catch a session nobody ended. Without it, a laptop left open
// merges days of desk audio into one note — and pins the provider on stale code
// for as long as it lasts.
const WATCHDOG_MEETING_CEILING_MS = Number(process.env.G2_WATCHDOG_MEETING_CEILING_MS || 12 * 3600_000);
const WATCHDOG_MIN_RESTART_INTERVAL_MS = Number(process.env.G2_WATCHDOG_MIN_RESTART_INTERVAL_MS || 90000);
const AUDIO_COMMAND_REASSERT_MS = Number(process.env.G2_AUDIO_COMMAND_REASSERT_MS || 1500);

// Force-restart the capture (used by the watchdog). Killing the child triggers
// its exit handler, which reschedules a fresh spawn. Rate-limited: if we
// restarted too recently, refuse and mark the capture DEGRADED instead of
// thrashing — a cold PyAudio restart every few seconds loses more audio than
// it recovers. Returns true only when a restart was actually issued.
function restartCapture(reason = "no_audio") {
  if (audioCapturePlatform().browserRequired) return false;
  if (process.env.G2_MEETING_SPAWN_CAPTURE === "0") return false;
  const now = Date.now();
  if (captureState.lastForcedRestartAt && now - captureState.lastForcedRestartAt < WATCHDOG_MIN_RESTART_INTERVAL_MS) {
    if (!captureState.degraded) {
      captureState.degraded = true;
      appendCaptureLog(`watchdog: ${reason} mas restart recente (<${Math.round(WATCHDOG_MIN_RESTART_INTERVAL_MS / 1000)}s) — mantendo processo e marcando DEGRADED (deixa o reconnect do Python agir).`);
      logEvent({ event: "capture_degraded", reason });
      broadcastStatus();
    }
    return false;
  }
  captureState.lastForcedRestartAt = now;
  captureState.lastForcedRestartReason = reason;
  captureState.forcedRestarts += 1;
  captureState.degraded = false;
  appendCaptureLog(`watchdog: forçando restart da captura (motivo=${reason}).`);
  logEvent({ event: "capture_forced_restart", reason, forcedRestarts: captureState.forcedRestarts });
  sttJournal.countCaptureRestart();
  sttJournal.record("capture_restart", { reason });
  // Test seam: unit tests exercise the rate-limit bookkeeping without spawning a
  // real Python capture. Production always runs the real kill/spawn.
  if (!captureSideEffectsSuppressed) {
    if (captureProc) {
      try { captureProc.kill(); } catch (e) {}
    } else {
      spawnCapture();
    }
  }
  return true;
}
let captureSideEffectsSuppressed = false;

// Watchdog: while recording, recover from two silent failures — (1) no capture
// socket connected at all for a sustained window, and (2) a socket that IS
// connected but has sent no PCM frames for a longer window (a hung Python
// capture that looks alive because its socket is still open).
//
// Both thresholds are deliberately WELL ABOVE the Python capture's own 3s
// reconnect loop. The old 8s/20s thresholds raced that reconnect and caused the
// 2026-07-06 restart thrash. The watchdog must only act when the Python's OWN
// recovery has demonstrably failed, never pre-empt it.
let audioOffSince = null;
let lastAudioChunkAt = 0;
let lastAudioStartCommandAt = 0;
const AUDIO_SOURCE_PC = "pc_mic_plus_system_loopback";
const AUDIO_SOURCE_G2 = "g2_glasses";
const AUDIO_RECENT_MS = 6000;
const MAX_MEETING_AUDIO_BATCH_BYTES = Number(process.env.G2_MEETING_AUDIO_BATCH_MAX_BYTES || 512 * 1024);

function freshAudioSourceStats(source) {
  return {
    source,
    requested: false,
    active: false,
    packets: 0,
    batches: 0,
    bytes: 0,
    dropped: 0,
    sampleRate: 16000,
    audioLevel: 0,
    micPeak: 0,
    loopPeak: 0,
    loopBlocksMixed: 0,
    loopEndpoints: [],
    loopMsSinceBlock: null,
    loopSamplesDropped: 0,
    loopEverReceived: false,
    loopLost: false,
    usedForStt: true,
    lastPacketAt: null,
    lastTelemetryAt: null,
    lastStateAt: null,
    lastError: null,
  };
}

const audioSourceStats = {
  [AUDIO_SOURCE_PC]: freshAudioSourceStats(AUDIO_SOURCE_PC),
  [AUDIO_SOURCE_G2]: freshAudioSourceStats(AUDIO_SOURCE_G2),
};
const pcAudioState = audioSourceStats[AUDIO_SOURCE_PC];
const g2AudioState = audioSourceStats[AUDIO_SOURCE_G2];

function normalizeAudioSource(source) {
  const clean = String(source || "").toLowerCase();
  if (clean.includes("g2") || clean.includes("glass")) return AUDIO_SOURCE_G2;
  return AUDIO_SOURCE_PC;
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function markAudioSourceState(source, patch = {}) {
  const key = normalizeAudioSource(source);
  const stats = audioSourceStats[key];
  if (!stats) return null;
  if (typeof patch.requested === "boolean") stats.requested = patch.requested;
  if (typeof patch.active === "boolean") stats.active = patch.active;
  if (typeof patch.connected === "boolean") stats.active = patch.connected;
  if (typeof patch.sampleRate === "number" && Number.isFinite(patch.sampleRate) && patch.sampleRate > 0) {
    stats.sampleRate = Math.round(patch.sampleRate);
  }
  if (typeof patch.audioLevel === "number") stats.audioLevel = clamp01(patch.audioLevel);
  if (patch.error !== undefined) stats.lastError = patch.error ? String(patch.error).slice(0, 240) : null;
  stats.lastStateAt = new Date().toISOString();
  return stats;
}

function resetAudioSourceStats() {
  for (const source of Object.keys(audioSourceStats)) {
    const next = freshAudioSourceStats(source);
    Object.assign(audioSourceStats[source], next);
  }
}

function audioSourceSnapshot(stats, now = Date.now()) {
  const packetMs = stats.lastPacketAt ? now - stats.lastPacketAt : null;
  return {
    source: stats.source,
    requested: stats.requested,
    active: stats.active,
    packets: stats.packets,
    batches: stats.batches,
    bytes: stats.bytes,
    dropped: stats.dropped,
    sampleRate: stats.sampleRate,
    audioLevel: stats.audioLevel,
    micPeak: stats.micPeak || 0,
    loopPeak: stats.loopPeak || 0,
    loopBlocksMixed: stats.loopBlocksMixed || 0,
    loopEndpoints: Array.isArray(stats.loopEndpoints) ? stats.loopEndpoints.slice() : [],
    loopMsSinceBlock: Number.isFinite(stats.loopMsSinceBlock) ? stats.loopMsSinceBlock : null,
    loopSamplesDropped: stats.loopSamplesDropped || 0,
    loopLost: stats.loopLost === true,
    loopFailedEndpoints: Array.isArray(stats.loopFailedEndpoints) ? stats.loopFailedEndpoints.slice() : [],
    callActive: stats.callActive === true,
    callApps: Array.isArray(stats.callApps) ? stats.callApps.slice() : [],
    callUncaptured: Array.isArray(stats.callUncaptured) ? stats.callUncaptured.slice() : [],
    usedForStt: stats.usedForStt !== false,
    lastPacketAt: stats.lastPacketAt ? new Date(stats.lastPacketAt).toISOString() : null,
    lastTelemetryAt: stats.lastTelemetryAt ? new Date(stats.lastTelemetryAt).toISOString() : null,
    msSinceLastPacket: packetMs,
    lastStateAt: stats.lastStateAt,
    lastError: stats.lastError,
  };
}

function shouldUseSourceForStt(source, now = Date.now()) {
  const key = normalizeAudioSource(source);
  if (key === AUDIO_SOURCE_PC) return true;
  // Meeting audio from the glasses is useful only as a fallback. When the PC
  // capture socket is alive/requested, the PC mix is the only path that can
  // include remote Meet/Teams audio through WASAPI loopback. Feeding G2 mic into
  // the same STT stream made meetings look fast but biased toward only the
  // wearer's voice.
  const recentPcTelemetry = pcAudioState.lastTelemetryAt && now - pcAudioState.lastTelemetryAt <= AUDIO_RECENT_MS;
  if (audioCaptureSockets.size > 0 || recentSource(pcAudioState, now) || recentPcTelemetry) {
    return false;
  }
  return true;
}

function recentSource(stats, now = Date.now()) {
  return Boolean(stats.lastPacketAt && now - stats.lastPacketAt <= AUDIO_RECENT_MS);
}

function activeAudioSource(now = Date.now()) {
  const g2Recent = recentSource(g2AudioState, now);
  const pcRecent = recentSource(pcAudioState, now) || audioCaptureSockets.size > 0;
  if (g2Recent && pcRecent) return `${AUDIO_SOURCE_G2}+${AUDIO_SOURCE_PC}`;
  if (g2Recent) return AUDIO_SOURCE_G2;
  if (pcRecent) return AUDIO_SOURCE_PC;
  if (meetingSession.lastAudioSource) return meetingSession.lastAudioSource;
  if (g2AudioState.requested || g2AudioState.active) return AUDIO_SOURCE_G2;
  return AUDIO_SOURCE_PC;
}

function rememberPcmChunk(chunk, source = AUDIO_SOURCE_PC, meta = {}) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || []);
  if (!buffer.length) return false;
  const key = normalizeAudioSource(source);
  const now = Date.now();
  const stats = markAudioSourceState(key, {
    active: true,
    requested: key === AUDIO_SOURCE_G2 ? true : undefined,
    sampleRate: Number(meta.sampleRate) || 16000,
  });
  const useForStt = shouldUseSourceForStt(key, now);
  stats.usedForStt = useForStt;
  if (useForStt) {
    audioBufferList.push(buffer);
    // Voice activity gate. Silence and room noise are NOT forwarded: a
    // streaming model handed silence does not return nothing, it returns its
    // most plausible short utterance in any of its ~60 languages, which is
    // where "Hallo!" / "Szybciej!" / "Buon giorno." came from. Pre-roll is
    // replayed on speech onset so gating costs no onset latency, and the gate
    // emits a short block of true digital silence on close so the provider
    // still sees a pause and endpoints the utterance.
    const gate = meetingVad.push(buffer);
    // Record that a human spoke, before deciding where the audio goes. Whether
    // a transcriber was reachable is a separate question, and keeping the two
    // apart is what lets the health state say "you are talking and nothing is
    // being transcribed" instead of "ao vivo, aguardando fala".
    if (gate.speechBytes > 0) {
      if (!meetingSession.firstSpeechAt) meetingSession.firstSpeechAt = now;
      meetingSession.lastSpeechAt = now;
    }
    // `closed` is the end of an utterance on the provider clock. It is the only
    // honest place to cut a transcription item, so it travels with the audio.
    if (gate.forward) {
      sendPcmToStreamingStt(gate.forward, {
        speech: gate.speechBytes > 0,
        speechBytes: gate.speechBytes,
        streamStartMs: gate.streamStartMs,
        utteranceEnd: gate.closed === true,
      });
    }
    if (gate.opened) logEvent({ event: "vad_speech_start", streamMs: Math.round(gate.streamMs), noiseFloor: Math.round(gate.noiseFloor || 0) });
    if (gate.closed) logEvent({ event: "vad_speech_end", streamMs: Math.round(gate.streamMs) });
    if (gate.resumed) logEvent({ event: "vad_speech_resumed", streamMs: Math.round(gate.streamMs) });
  }
  lastAudioChunkAt = now;
  const packets = Math.max(1, Math.round(Number(meta.packets) || 1));
  stats.packets += packets;
  stats.batches += 1;
  stats.bytes += buffer.length;
  stats.lastPacketAt = now;
  stats.audioLevel = typeof meta.audioLevel === "number"
    ? clamp01(meta.audioLevel)
    : Math.min(1, pcmMeanAmplitude(buffer) / 6000);
  stats.lastError = null;
  stats.lastStateAt = new Date(now).toISOString();
  meetingSession.lastAudioSource = key;
  meetingSession.audioPackets = (meetingSession.audioPackets || 0) + packets;
  meetingSession.lastAudioLevel = stats.audioLevel;
  return true;
}

function handlePcAudioState(payload = {}) {
  const stats = markAudioSourceState(AUDIO_SOURCE_PC, {
    requested: Boolean(payload.recording ?? meetingSession.recording),
    active: audioCaptureSockets.size > 0,
    audioLevel: Math.max(clamp01(payload.micPeak), clamp01(payload.loopPeak)),
    error: payload.error || null,
  });
  stats.micPeak = clamp01(payload.micPeak);
  stats.loopPeak = clamp01(payload.loopPeak);
  stats.loopBlocksMixed = Math.max(0, Math.round(Number(payload.loopBlocksMixed || 0)));
  if (Array.isArray(payload.loopEndpoints)) stats.loopEndpoints = payload.loopEndpoints.map((name) => String(name).slice(0, 120)).slice(0, 12);
  const sinceBlock = Number(payload.loopMsSinceBlock);
  stats.loopMsSinceBlock = payload.loopMsSinceBlock === null || !Number.isFinite(sinceBlock) ? null : Math.max(0, Math.round(sinceBlock));
  stats.loopSamplesDropped = Math.max(0, Math.round(Number(payload.loopSamplesDropped || 0)));
  stats.micSamplesDropped = Math.max(0, Math.round(Number(payload.micSamplesDropped || 0)));
  // Older captures do not send the flag; treat them as before.
  stats.loopHasBlocks = payload.loopHasBlocks !== false;
  if (Array.isArray(payload.loopFailedEndpoints)) stats.loopFailedEndpoints = payload.loopFailedEndpoints.map((name) => String(name).slice(0, 120)).slice(0, 12);
  // Which call app is playing, where, and whether we capture that endpoint.
  // null = this capture cannot tell (older capture, or Windows did not answer).
  const call = payload.callAudio && typeof payload.callAudio === "object" ? payload.callAudio : null;
  const names = (list) => (Array.isArray(list) ? list.slice(0, 8).map((name) => String(name).slice(0, 120)) : []);
  // A restarted capture sends null until its first session read (~30 s). Keep
  // the last known call state through that gap: "unknown" must not read as
  // "the call ended", nor close an open uncaptured episode.
  if (!call && meetingSession.recording && stats.callKnown) {
    stats.lastTelemetryAt = Date.now();
    stats.usedForStt = true;
    updateSystemAudioLane(stats);
    return audioSourceSnapshot(stats);
  }
  stats.callKnown = Boolean(call);
  stats.callActive = Boolean(call && call.active);
  stats.callApps = call ? names(call.apps) : [];
  stats.callEndpoints = call ? names(call.endpoints) : [];
  stats.callUncaptured = call ? names(call.uncaptured) : [];
  if (meetingSession.recording && stats.callActive) {
    stats.lastCallActiveAt = Date.now();
    if (!stats.callSeenAt) stats.callSeenAt = stats.lastCallActiveAt;
  }
  stats.lastTelemetryAt = Date.now();
  stats.usedForStt = true;
  updateSystemAudioLane(stats);
  return audioSourceSnapshot(stats);
}

// The system-audio (loopback) lane is "lost" when, during a recording, it HAD
// been delivering blocks and then delivered none for SYSTEM_AUDIO_LOST_MS.
// WASAPI loopback only produces blocks while its endpoint is rendering, and a
// Teams/Meet call renders continuously (silence included), so a live call
// whose lane goes quiet this long means the capture is no longer on the
// endpoint the call plays into — on 2026-09-28 a Bluetooth headset switching
// to Hands-Free did exactly that for two hours. A meeting that never had
// system audio (in person) never reaches "lost": it was never received.
const SYSTEM_AUDIO_LOST_MS = Number(process.env.G2_SYSTEM_AUDIO_LOST_MS || 15000);
function updateSystemAudioLane(stats) {
  if (!meetingSession.recording) {
    stats.loopEverReceived = false;
    stats.loopLost = false;
    stats.callSeenAt = null;
    stats.lastCallActiveAt = null;
    stats.callUncapturedSince = null;
    return;
  }
  // Teams (or another call app) is playing into an endpoint the capture does
  // not hear: the most precise diagnosis there is, so it is tracked on its own.
  if (stats.callActive && stats.callUncaptured.length) {
    if (!stats.callUncapturedSince) {
      stats.callUncapturedSince = Date.now();
      const detail = { apps: stats.callApps, endpoints: stats.callUncaptured };
      sttJournal.record("call_audio_uncaptured", detail);
      logEvent({ event: "system_audio_call_uncaptured", apps: stats.callApps.join(", "), endpoints: stats.callUncaptured.join(", ") });
    }
  } else {
    stats.callUncapturedSince = null;
  }
  const since = stats.loopMsSinceBlock;
  // "Ever received" needs a real block. The capture measures silence from its
  // own start when it has none, so a young process must not count as
  // receiving — and it persists across capture restarts within one meeting,
  // which is exactly how the 2026-09-28 restart that never got a block is
  // still recognised as a lost lane.
  if (stats.loopHasBlocks && Number.isFinite(since) && since < SYSTEM_AUDIO_LOST_MS) stats.loopEverReceived = true;
  // With the call state known, silence after the call has ENDED is not a loss
  // (2026-09-30: hours of "lost" alarms in a recording left on at home).
  const callOngoing = !stats.callKnown || stats.callActive;
  const lost = stats.loopEverReceived && Number.isFinite(since) && since >= SYSTEM_AUDIO_LOST_MS && callOngoing;
  if (lost === stats.loopLost) return;
  stats.loopLost = lost;
  const detail = { endpoints: stats.loopEndpoints, failedEndpoints: stats.loopFailedEndpoints || [], msSinceBlock: since };
  sttJournal.record(lost ? "system_audio_lost" : "system_audio_restored", detail);
  logEvent({ event: lost ? "system_audio_lost" : "system_audio_restored", ...detail });
}

/**
 * How much of the meeting's audio actually reached the provider, from the
 * byte counters (16 kHz mono PCM = 32 bytes/ms) against the meeting clock.
 *
 * 2026-10-14: this ratio was 100% in every meeting up to 2026-09-29 and
 * 53-79% afterwards — half the audio was lost before it was ever transcribed,
 * and the only trace was a raw byte count nobody could read. Shown in the
 * note, the health and the Pipeline. null until there is a minute to judge.
 */
function audioReceivedRatio() {
  if (!meetingSession.recording && !meetingSession.startedAt) return null;
  const elapsedMs = meetingClock.elapsedMs();
  if (!Number.isFinite(elapsedMs) || elapsedMs < 60_000) return null;
  const bytes = (audioSourceStats[AUDIO_SOURCE_PC]?.bytes || 0) + (audioSourceStats[AUDIO_SOURCE_G2]?.bytes || 0);
  return Math.min(1.5, bytes / 32 / elapsedMs);
}

/** Ms since a call app last played in THIS meeting, or null if none ever did. */
function callEndedForMs(now = Date.now()) {
  if (!meetingSession.recording || !pcAudioState.callSeenAt) return null;
  if (pcAudioState.callActive) return 0;
  return Math.max(0, now - (pcAudioState.lastCallActiveAt || pcAudioState.callSeenAt));
}

function systemAudioLaneLost() {
  return meetingSession.recording && pcAudioState.loopLost === true;
}

function handleG2AudioState(payload = {}) {
  const stats = markAudioSourceState(AUDIO_SOURCE_G2, {
    requested: Boolean(payload.requested ?? payload.active ?? payload.connected),
    active: Boolean(payload.active ?? payload.connected),
    sampleRate: Number(payload.sampleRate) || 16000,
    audioLevel: Number(payload.audioLevel),
    error: payload.error || null,
  });
  if (payload.reason === "stopped" || payload.reason === "stop" || payload.requested === false) {
    stats.requested = false;
    stats.active = false;
  }
  return audioSourceSnapshot(stats);
}

function handleMeetingAudioChunk(payload = {}) {
  const stats = g2AudioState;
  markAudioSourceState(AUDIO_SOURCE_G2, {
    requested: true,
    active: true,
    sampleRate: Number(payload.sampleRate) || 16000,
    audioLevel: Number(payload.audioLevel),
  });

  let buffer;
  try {
    buffer = Buffer.from(String(payload.audioBase64 || payload.audio || ""), "base64");
  } catch (error) {
    stats.dropped += 1;
    stats.lastError = `invalid_base64: ${safeError(error)}`;
    return { ok: false, reason: "invalid_base64", stats: audioSourceSnapshot(stats) };
  }

  if (!meetingSession.recording) {
    stats.dropped += 1;
    stats.lastError = "dropped_not_recording";
    return { ok: false, reason: "not_recording", bytes: buffer.length, stats: audioSourceSnapshot(stats) };
  }
  if (buffer.length < 64) {
    stats.dropped += 1;
    stats.lastError = "dropped_too_small";
    return { ok: false, reason: "too_small", bytes: buffer.length, stats: audioSourceSnapshot(stats) };
  }
  if (buffer.length > MAX_MEETING_AUDIO_BATCH_BYTES) {
    stats.dropped += 1;
    stats.lastError = `dropped_too_large:${buffer.length}`;
    return { ok: false, reason: "too_large", bytes: buffer.length, stats: audioSourceSnapshot(stats) };
  }

  rememberPcmChunk(buffer, AUDIO_SOURCE_G2, {
    packets: payload.packets,
    sampleRate: payload.sampleRate,
    audioLevel: payload.audioLevel,
  });
  return { ok: true, bytes: buffer.length, stats: audioSourceSnapshot(stats) };
}

function meetingWatchdogTick() {
  if (!meetingSession.recording) {
    audioOffSince = null;
    captureState.degraded = false;
    return;
  }
  // Abandoned-session guard, before anything else: there is no point restarting
  // a capture process for a meeting nobody is in.
  //
  // There are three different ways a meeting can be abandoned, and the original
  // guard could only see the first one.
  //
  //  1. The capture died.  No frames arrive. Caught by frame age.
  //  2. The room emptied.  Frames keep arriving — a desktop microphone never
  //     stops — but nobody has spoken for a long time.
  //  3. Somebody forgot.   Frames arrive, speech arrives, and the meeting simply
  //     never ends because a laptop stayed open.
  //
  // On EB-Web the source is pc_mic_plus_system_loopback, which delivers frames
  // continuously whether or not a human is present, so case 1 is the ONLY case
  // the frame rule can ever detect. On 2026-09-11 a meeting ran for 70 h 23 m
  // and delivered 3 971 984 audio packets; the guard was never within reach of
  // firing. That session also held meetingSession.recording true for three days,
  // which made tools/start_even_brain.ps1 refuse every code-stale restart — so
  // the unbounded session is also why the repairs on disk never loaded.
  const startedAtMs = timestampMs(meetingSession.startedAt);
  const lastAudioMs = lastAudioChunkAt || startedAtMs;
  const now = Date.now();
  const elapsedMs = startedAtMs ? now - startedAtMs : 0;
  if (browserAudioOwner && lastAudioMs && now - lastAudioMs > 15000) {
    void runMeetingAction("pause").catch(error => console.error("Browser audio stalled:", safeError(error)));
    return;
  }
  // Case 2 only applies once somebody has actually spoken. A meeting that has
  // been quiet from the start may be a legitimately silent recording, and
  // culling it on a signal that never began would be guessing.
  const silentMs = meetingSession.firstSpeechAt && meetingSession.lastSpeechAt
    ? now - meetingSession.lastSpeechAt
    : 0;
  // Case 4 (2026-10-03): the CALL ended and the recording was left running.
  // Two sessions of 3 h 53 and 5 h 40 on 2026-09-30 kept recording home
  // conversation and videos long after the call. Only a meeting in which a
  // call app (Teams, Zoom…) was seen playing can end this way — an in-person
  // meeting never shows one — and only when nobody has spoken for a while too.
  const callEndedMs = callEndedForMs(now);
  const callEnded = callEndedMs != null
    && callEndedMs > WATCHDOG_CALL_ENDED_MS
    && (!WATCHDOG_CALL_ENDED_QUIET_MS || !meetingSession.lastSpeechAt || now - meetingSession.lastSpeechAt > WATCHDOG_CALL_ENDED_QUIET_MS);
  const abandonReason = (lastAudioMs && now - lastAudioMs > WATCHDOG_ABANDON_NO_AUDIO_MS)
    ? "no_audio"
    : (silentMs > WATCHDOG_ABANDON_NO_SPEECH_MS)
      ? "no_speech"
      : callEnded
        ? "call_ended"
        : (elapsedMs > WATCHDOG_MEETING_CEILING_MS)
          ? "duration_ceiling"
          : null;
  if (abandonReason) {
    const idleMin = Math.round(
      (abandonReason === "no_speech" ? silentMs : abandonReason === "duration_ceiling" ? elapsedMs : abandonReason === "call_ended" ? callEndedMs : now - lastAudioMs) / 60000,
    );
    console.warn(`[Watchdog] Reuniao encerrada (${abandonReason}, ${idleMin} min); sessao abandonada.`);
    logEvent({
      event: "meeting_abandoned_finalised",
      sessionId: meetingSession.sessionId,
      reason: abandonReason,
      idleMinutes: idleMin,
      elapsedMinutes: Math.round(elapsedMs / 60000),
      totalDurationSec: meetingSession.totalDurationSec,
    });
    audioOffSince = null;
    captureState.degraded = false;
    // Through the normal stop path, so the transcript is saved and every
    // listener sees the same ending it would see from the Stop button. The
    // promise is returned rather than dropped so a caller — the interval
    // ignores it, a test does not — can wait for the session to actually close.
    return runMeetingAction("stop", { reason: `watchdog_${abandonReason}` }).catch((error) => {
      console.warn(`[Watchdog] Falha ao encerrar sessao abandonada: ${safeError(error)}`);
    });
  }
  const g2AudioRecent = recentSource(g2AudioState);
  if (g2AudioState.requested || g2AudioRecent) {
    const stale = lastAudioChunkAt && Date.now() - lastAudioChunkAt > WATCHDOG_NO_FRAMES_MS;
    if (stale && !captureState.degraded) {
      captureState.degraded = true;
      sttJournal.countAudioGap();
      sttJournal.record("audio_gap", { reason: `sem frames por >${Math.round(WATCHDOG_NO_FRAMES_MS / 1000)}s` });
      broadcastStatus();
    } else if (g2AudioRecent && captureState.degraded) {
      captureState.degraded = false;
      broadcastStatus();
    }
    return;
  }
  if (audioCaptureSockets.size === 0) {
    if (audioOffSince === null) {
      audioOffSince = Date.now();
    } else if (Date.now() - audioOffSince > WATCHDOG_SOCKET_GAP_MS) {
      console.warn(`[Watchdog] Gravando sem socket de áudio há >${Math.round(WATCHDOG_SOCKET_GAP_MS / 1000)}s — o reconnect do Python não recuperou; reiniciando.`);
      if (restartCapture("socket_gap")) audioOffSince = null;
    }
    return;
  }
  audioOffSince = null;
  if (!recentSource(pcAudioState) && Date.now() - lastAudioStartCommandAt > AUDIO_COMMAND_REASSERT_MS) {
    sendAudioCommand("start");
  }
  if (lastAudioChunkAt && Date.now() - lastAudioChunkAt > WATCHDOG_NO_FRAMES_MS) {
    console.warn(`[Watchdog] Captura conectada mas sem frames de áudio há >${Math.round(WATCHDOG_NO_FRAMES_MS / 1000)}s — reiniciando.`);
    if (restartCapture("no_frames")) lastAudioChunkAt = 0;
  } else if (captureState.degraded && lastAudioChunkAt && Date.now() - lastAudioChunkAt < 5000) {
    // Frames flowing again after a degraded window — clear the flag.
    captureState.degraded = false;
    broadcastStatus();
  }
}

function existingLastMeetingSave() {
  if (!lastMeetingSave?.path) return null;
  const root = runtimePaths.vaultRoot();
  const rootAbs = path.resolve(root);
  const absolute = path.resolve(root, lastMeetingSave.path);
  if (absolute !== rootAbs && !absolute.startsWith(rootAbs + path.sep)) return null;
  if (!fs.existsSync(absolute)) return null;
  return lastMeetingSave;
}

// findPrepNotes() synchronously walks three vault directories (OneDrive-backed
// — every readdirSync can hit network). getMeetingStatus() is called on every
// /v1/meeting/status poll (the dashboard polls every ~4s), so an uncached walk
// blocked the event loop and delayed live transcript pushes. Memoize per title
// with a 5-minute TTL; prep notes don't appear mid-meeting often enough to
// justify re-walking the vault dozens of times per minute.
const prepNoteCache = new Map();
const prepTtlFromEnv = Number(process.env.G2_PREP_NOTE_TTL_MS);
const PREP_NOTE_TTL_MS = Number.isFinite(prepTtlFromEnv) && prepTtlFromEnv > 0 ? prepTtlFromEnv : 5 * 60 * 1000;

function cachedRecommendedNote(title) {
  const key = String(title || "").trim().toLowerCase();
  if (!key) return null;
  const hit = prepNoteCache.get(key);
  if (hit && Date.now() - hit.at < PREP_NOTE_TTL_MS) return hit.note;
  let note = null;
  const notes = findPrepNotes(title);
  if (notes.length > 0) {
    note = {
      title: path.basename(notes[0].path, ".md"),
      path: path.relative(runtimePaths.vaultRoot(), notes[0].path).replace(/\\/g, "/"),
    };
  }
  prepNoteCache.set(key, { note, at: Date.now() });
  return note;
}

// Explicit capture/STT/transcript health state machine. This is the single
// source of truth the cockpit and the G2 lens both render, so the user never
// has to guess "is it actually recording?". Each sub-state is derived only from
// observed facts (sockets, packet timestamps, STT timestamps), never from
// "audioControl returned ok".
// How long the user may speak into a recorder that has transcribed nothing at
// all before the cockpit says so out loud. On 2026-09-09 that window was
// unbounded: the whole STT ladder timed out, recovery was scheduled a minute
// out, and for 130 seconds the dock read "Ao vivo, aguardando fala..." while
// the meeting was being recorded and thrown away. Twenty seconds is longer than
// any healthy connect (the successful dial that day took 1.3 s) and short
// enough that a sentence, not a monologue, is what gets lost.
const STT_DEAD_AIR_ALERT_MS = Number(process.env.G2_STT_DEAD_AIR_ALERT_MS || 20000);
// The batch path only answers on chunk boundaries, so silence of this length is
// normal there and 20 s would cry wolf on a healthy meeting.
const STT_DEAD_AIR_BATCH_ALERT_MS = Number(process.env.G2_STT_DEAD_AIR_BATCH_ALERT_MS || 45000);
// The alarm is about speech happening NOW. Without this, one cough at 0:05
// followed by a genuinely quiet meeting would report "gravando sem transcrever"
// forever, because the elapsed clock never stops running once it starts.
const STT_DEAD_AIR_SPEECH_RECENT_MS = Number(process.env.G2_STT_DEAD_AIR_SPEECH_RECENT_MS || 15000);

// Why nothing is coming back. Written for a person mid-meeting who has to
// decide in one glance whether to keep talking or stop and fix something, so it
// names the provider and the cause rather than a status word.
function sttDeadAirReason(now = Date.now()) {
  if (!STREAMING_STT_ENABLED) {
    return meetingSession.lastSttError || "transcrição em lote não devolveu nada";
  }
  // A dial in flight is the most actionable thing that can be true: it says
  // "wait, this may be about to fix itself". It outranks the list of parked
  // providers, which is background rather than the current attempt.
  if (streamingSttState.status === "connecting") {
    return `conectando em ${streamingSttState.provider || "provedor"}`;
  }
  const parked = [];
  for (const provider of streamingSttProviderOrder()) {
    const remaining = sttCooldownRemainingMs(provider, now);
    if (remaining > 0) {
      const state = sttCooldownState(provider) || {};
      parked.push(`${provider} em espera ${Math.round(remaining / 1000)}s (${state.cause || "falha"})`);
    }
  }
  // Connected and silent is a different failure from not connected, and it has
  // a different remedy: the socket is fine, so suspect the audio reaching it —
  // the wrong input device, or a loopback carrying no speech. Saying "nenhum
  // provedor conectado" here would send the user to check the one thing that
  // is demonstrably working.
  if (streamingSttState.status === "live") {
    const audioSent = streamingSttState.speechBytesSent > 0;
    return audioSent
      ? `${streamingSttState.provider} conectado, recebeu áudio e não devolveu texto`
      : `${streamingSttState.provider} conectado, mas nenhuma fala foi enviada a ele`;
  }
  if (parked.length > 0) return parked.join("; ");
  if (streamingSttState.lastError) {
    return `${streamingSttState.provider || "stt"}: ${streamingSttState.lastError}`;
  }
  return `nenhum provedor de transcrição conectado (${streamingSttState.status})`;
}

let lastTranscriptUpdateAt = 0;
function computeMeetingHealth() {
  const now = Date.now();
  const recording = meetingSession.recording;
  const pcSocketUp = audioCaptureSockets.size > 0;
  const g2Recent = recentSource(g2AudioState, now);
  const pcRecent = recentSource(pcAudioState, now);
  const socketUp = pcSocketUp || g2Recent;
  const lastObservedAudioAt = Math.max(g2AudioState.lastPacketAt || 0, pcAudioState.lastPacketAt || 0);
  const msSinceAudio = lastObservedAudioAt ? now - lastObservedAudioAt : Infinity;
  const msSinceStt = meetingSession.lastSttAt ? now - new Date(meetingSession.lastSttAt).getTime() : Infinity;
  const msSinceTranscript = lastTranscriptUpdateAt ? now - lastTranscriptUpdateAt : Infinity;
  const audioSource = activeAudioSource(now);
  const pcMicPeak = pcAudioState.micPeak || 0;
  const pcLoopPeak = pcAudioState.loopPeak || 0;
  let loopback;
  if (!recording) loopback = "idle";
  else if (!pcSocketUp) loopback = "unavailable";
  else if (pcAudioState.callUncapturedSince && now - pcAudioState.callUncapturedSince >= 5000) loopback = "call_uncaptured";
  else if (pcAudioState.loopLost) loopback = "lost";
  else if (pcLoopPeak > 0.001) loopback = "receiving";
  else if (pcMicPeak > 0.005) loopback = "silent";
  else loopback = "waiting";

  // CAPTURE: is a real audio source alive and streaming? PC capture and G2
  // glasses audio are both valid sources; neither is allowed to pretend for the
  // other without recent PCM.
  let capture;
  if (!recording) capture = (captureState.running || g2AudioState.requested || g2AudioState.active) ? "ready" : "stopped";
  else if (g2Recent || pcSocketUp || pcRecent) capture = "live";
  else if (g2AudioState.requested || g2AudioState.active) capture = lastObservedAudioAt ? "reconnecting" : "starting";
  else if (!captureState.running) capture = "starting";
  else if (captureState.degraded) capture = "degraded";
  else if (!pcSocketUp) capture = "reconnecting";
  else capture = "live";

  // PCM: are audio frames actually arriving right now?
  let pcm;
  if (!recording) pcm = "idle";
  else if (!lastObservedAudioAt || msSinceAudio > AUDIO_RECENT_MS) pcm = "stalled";
  else pcm = "receiving";

  // STT: is transcription producing output (or a clear error)? Do NOT report
  // "not_configured" just because sttProvider is still "none" before the first
  // non-silent chunk — that falsely alarms during the (normal) "waiting for
  // first speech" window. Only a real missing-key error counts. "delayed"
  // requires prior transcript, so startup is never misread as delayed.
  //
  // "dead_air" is the state this machine was missing entirely: the meeting is
  // recording, the VAD has heard real speech, and NOTHING has ever come back.
  // Every other branch here needs prior output to fire ("delayed" requires
  // fullTranscriptText, "error" requires a reported error), so a ladder that
  // simply never connected produced a clean "live" — which is exactly what the
  // cockpit showed for the first 130 seconds of the 2026-09-09 meeting.
  const noSttKey = /No STT API key/i.test(meetingSession.lastSttError || "");
  const msSinceFirstSpeech = meetingSession.firstSpeechAt ? now - meetingSession.firstSpeechAt : Infinity;
  const msSinceSpeech = meetingSession.lastSpeechAt ? now - meetingSession.lastSpeechAt : Infinity;
  // "Nothing has come back" must be measured in TEXT, never in `lastSttAt`.
  // That timestamp is also stamped when a chunk is skipped as silent, when a
  // transcription throws, and by G2 voice Search — so using it here would have
  // let any of those three quietly disarm the alarm this whole fix exists to
  // raise. Both of these are reset when a meeting starts.
  const nothingEverTranscribed = !meetingState.fullTranscriptText
    && !streamingSttState.lastTranscriptAt
    && !streamingSttState.lastPartialAt;
  // Speech must actually have been heard, and heard RECENTLY. A quiet room
  // transcribes nothing and that is correct behaviour, not a failure; and a
  // single cough must not start a clock that never stops.
  const deadAirWindow = STREAMING_STT_ENABLED ? STT_DEAD_AIR_ALERT_MS : STT_DEAD_AIR_BATCH_ALERT_MS;
  const deadAir = recording
    && Boolean(meetingSession.firstSpeechAt)
    && msSinceSpeech <= STT_DEAD_AIR_SPEECH_RECENT_MS
    && nothingEverTranscribed
    && msSinceFirstSpeech > deadAirWindow;
  let stt;
  if (!recording) stt = "idle";
  else if (noSttKey) stt = "not_configured";
  // dead_air outranks a plain error: both are true during a failed ladder, but
  // only one of them tells the user that the words already spoken are gone.
  else if (deadAir) stt = "dead_air";
  else if (meetingSession.lastSttError && !/abaixo do limiar/i.test(meetingSession.lastSttError) && msSinceStt > 12000) stt = "error";
  else if (meetingState.fullTranscriptText && msSinceTranscript > 15000 && pcm === "receiving") stt = "delayed";
  else stt = "live";

  // TRANSCRIPT: is fresh text landing?
  let transcript;
  if (!recording) transcript = meetingState.fullTranscriptText ? "final" : "idle";
  else if (!meetingState.fullTranscriptText) transcript = "waiting";
  else if (msSinceTranscript > 20000) transcript = "stale";
  else transcript = "live";

  // A single human-facing label + short reason for the compact G2 line.
  let overall = "idle";
  let message = "Reunião parada.";
  let deadAirReason = null;
  if (recording) {
    // Capture still speaks first. When the audio path itself is broken, the
    // transcriber has nothing to fail at, and naming it would send the user to
    // fix the wrong layer — the mistake that cost three rounds on EB-Display.
    if (capture === "starting") { overall = "starting"; message = "Iniciando áudio..."; }
    else if (capture === "reconnecting" || pcm === "stalled") { overall = "reconnecting"; message = "Áudio interrompido, reconectando..."; }
    else if (capture === "degraded") { overall = "degraded"; message = "Áudio instável (reconectando sozinho)."; }
    // With audio proven healthy, dead air outranks everything else: the user is
    // being heard and nothing is being written down.
    else if (stt === "dead_air") {
      overall = "error";
      deadAirReason = sttDeadAirReason(now);
      message = `GRAVANDO SEM TRANSCREVER há ${Math.round(msSinceFirstSpeech / 1000)}s — ${deadAirReason}`;
    }
    else if (stt === "not_configured") { overall = "error"; message = "STT não configurado."; }
    // The remote participants' audio stopped arriving. This is a capture fault,
    // so it outranks any STT symptom it causes: with no system audio the
    // provider "stalls" on silence, and blaming it sent 2026-09-28 through 44
    // provider switches while the real problem was the loopback endpoint.
    else if (loopback === "call_uncaptured") {
      overall = "degraded";
      message = `${(pcAudioState.callApps || []).join(", ") || "A chamada"} está tocando em ${(pcAudioState.callUncaptured || []).join(", ")}, que não está sendo capturado — o som dos outros não será transcrito.`;
    }
    else if (loopback === "lost") {
      overall = "degraded";
      message = `Áudio do sistema (Teams/Meet) sem sinal há ${Math.round((pcAudioState.loopMsSinceBlock || 0) / 1000)}s — confira o fone/saída de áudio.`;
    }
    else if (stt === "error") { overall = "degraded"; message = "Áudio ok, transcrição com erro."; }
    else if (stt === "delayed") { overall = "degraded"; message = "Áudio ok, transcrição atrasada."; }
    else if (loopback === "silent") { overall = "degraded"; message = "Só microfone local; áudio do Meet/Teams não chegou no loopback."; }
    else if (transcript === "waiting") { overall = "live"; message = "Ao vivo, aguardando fala..."; }
    else { overall = "live"; message = "Ao vivo."; }
  }

  return {
    overall,
    message,
    capture,
    pcm,
    stt,
    // Set only while stt === "dead_air". Clients render it as the actionable
    // half of the alert ("soniox em espera 28s (connect_timeout)").
    deadAirReason,
    msSinceFirstSpeech: Number.isFinite(msSinceFirstSpeech) ? msSinceFirstSpeech : null,
    transcript,
    recording,
    socketUp,
    pcSocketUp,
    audioSource,
    loopback,
    pcMicPeak,
    pcLoopPeak,
    loopMsSinceBlock: pcAudioState.loopMsSinceBlock,
    loopEndpoints: pcAudioState.loopEndpoints || [],
    loopFailedEndpoints: pcAudioState.loopFailedEndpoints || [],
    callKnown: pcAudioState.callKnown === true,
    callActive: pcAudioState.callActive === true,
    callApps: pcAudioState.callApps || [],
    callEndpoints: pcAudioState.callEndpoints || [],
    callUncaptured: pcAudioState.callUncaptured || [],
    callEndedForMs: callEndedForMs(now),
    audioReceivedPct: (() => { const r = audioReceivedRatio(); return r == null ? null : Math.round(r * 100); })(),
    micSamplesDropped: pcAudioState.micSamplesDropped || 0,
    loopHasBlocks: pcAudioState.loopHasBlocks === true,
    loopEverReceived: pcAudioState.loopEverReceived === true,
    // A telemetry-only source (the Windows capture) knows its endpoints; the
    // macOS browser path sends none, so the pipeline must not judge a lane it
    // cannot see.
    loopTelemetry: Array.isArray(pcAudioState.loopEndpoints) && pcAudioState.loopEndpoints.length > 0,
    msSinceAudioPacket: Number.isFinite(msSinceAudio) ? msSinceAudio : null,
    msSinceStt: Number.isFinite(msSinceStt) ? msSinceStt : null,
    msSinceTranscript: Number.isFinite(msSinceTranscript) ? msSinceTranscript : null,
    forcedRestarts: captureState.forcedRestarts,
    crashRestarts: captureState.restarts,
    droppedHallucinations: meetingSession.droppedHallucinations || 0,
    degraded: captureState.degraded === true,
  };
}

function getMeetingStatus() {
  const activeTitle = meetingSession.meetingTitle;
  let recommendedNote = null;
  if (activeTitle) {
    recommendedNote = cachedRecommendedNote(activeTitle);
  } else {
    try {
      const upcoming = upcomingMeetings(10).filter(isInformativeMeeting)[0];
      if (upcoming && upcoming.title) {
        recommendedNote = cachedRecommendedNote(upcoming.title);
      }
    } catch (e) {
      // noop
    }
  }
  const health = computeMeetingHealth();
  const now = Date.now();
  const sttRouting = getSttRoutingStatus({ now });

  return {
    // Clients render one session at a time and drop anything stamped with an
    // older one, so this must travel with every status snapshot.
    sessionId: meetingSession.sessionId,
    qaPhase: qaEngine.getPhase(),
    recording: meetingSession.recording,
    startedAt: meetingSession.startedAt,
    languageMode: meetingLanguageState.mode,
    selectedLanguage: meetingLanguageState.selectedLanguage,
    effectiveLanguage: meetingLanguageState.effectiveLanguage,
    detectedLanguage: meetingLanguageState.detectedLanguage,
    language: meetingLanguageState.mode === "manual" ? meetingLanguageState.selectedLanguage : "auto",
    translationEnabled: meetingSession.translationEnabled,
    translationLang: meetingSession.translationLang || "pt",
    languageRuntime: runtimeLanguageDetector.getState(),
    meetingDisplay: meetingDisplayState(),
    mode: meetingSession.mode || "conversation",
    assistanceStrategy: getMode(meetingSession.mode).assistanceStrategy,
    modeSuggestion: getMode(meetingSession.mode).assistanceStrategy === "general_hints" ? interviewDetector.current(meetingSession.sessionId) : null,
    meetingTitle: meetingSession.meetingTitle,
    calendarEvent: meetingSession.calendarEvent,
    attachments: meetingSession.attachments.map((att) => ({ name: att.name, chars: att.chars })),
    totalChunks: meetingSession.totalChunks,
    // Seconds of audio handed to the batch fallback. Kept for cost reporting
    // ONLY. It is 0 whenever streaming STT owns transcription, which is why it
    // was never a valid basis for the elapsed-time display.
    totalDurationSec: meetingSession.totalDurationSec,
    // The meeting timer. Owned by the meeting session, not by the STT stream:
    // reconnects, language switches and provider restarts cannot touch it, and
    // a refreshed browser rebuilds from it instead of restarting at 00:00.
    meetingClock: meetingClock.toJSON(now),
    elapsedMs: meetingClock.elapsedMs(now),
    elapsedSec: meetingClock.elapsedSec(now),
    sttProvider: meetingSession.sttProvider,
    sttModel: meetingSession.sttModel || null,
    sttRouting,
    lastSttError: meetingSession.lastSttError || null,
    lastSttAt: meetingSession.lastSttAt || null,
    lastTranslationError: meetingSession.lastTranslationError || null,
    audioConnected: health.pcm === "receiving" || health.socketUp,
    audioSource: health.audioSource,
    audioLevel: meetingSession.lastAudioLevel || 0,
    lastAudioSource: meetingSession.lastAudioSource || null,
    audioPackets: meetingSession.audioPackets || 0,
    captureRunning: captureState.running,
    audioCapture: audioCapturePlatform(),
    captureEnabled: process.env.G2_MEETING_SPAWN_CAPTURE !== "0",
    capturePid: captureState.pid,
    captureRestarts: captureState.restarts,
    captureLastError: captureState.lastError,
    hudClients: meetingClients.size,
    transcriptLength: meetingState.fullTranscriptText.length,
    transcriptText: liveTranscriptText(),
    speakerTranscriptText: speakerTranscriptText(),
    speakerSegments: transcriptStore.window(),
    segmentTotal: transcriptStore.finalSegments.length,
    segmentWindowStart: Math.max(0, transcriptStore.finalSegments.length - transcriptStore.window().length),
    speakerCount: new Set(meetingState.speakerSegments.map((segment) => segment.speakerId).filter((id) => id !== "person-unknown")).size,
    committedTranscriptText: committedTranscriptText(),
    sttPartial: currentStreamingPartial(),
    sttPartialAt: streamingSttState.lastPartialAt || null,
    translationText: meetingState.translationText || meetingState.fullTranslationText.slice(-5000),
    translationSpeakerText: speakerTranscriptText({ translation: true }),
    qaText: meetingState.qaLog.slice(-5).map((entry) => entry.answer || "").filter(Boolean).join("\n\n"),
    cues: meetingState.cues.slice(0, 8),
    cueCount: meetingState.cues.length,
    latestCue: meetingState.cues[0] || null,
    transcriptFilePath: meetingSession.transcriptFilePath,
    lastSaved: existingLastMeetingSave(),
    recommendedNote,
    captureForcedRestarts: captureState.forcedRestarts,
    captureDegraded: captureState.degraded === true,
    droppedHallucinations: meetingSession.droppedHallucinations || 0,
    transcriptCleanup: {
      ...transcriptHygieneMonitor.getMetrics(),
      fillerSegmentsDetected: meetingSession.fillerSegmentsDetected || 0,
      fillerSegmentsSuppressed: meetingSession.fillerSegmentsSuppressed || 0,
      duplicateSegmentsSuppressed: g2TranscriptState.droppedDuplicateUpdates || 0,
      lowConfidenceSegmentsSuppressed: meetingSession.lowConfidenceSegmentsSuppressed || 0,
      lastSuppressionReason: meetingSession.lastSuppressionReason || meetingSession.lastHallucinationReason || null,
      recentSuppressions: transcriptHygieneMonitor.getSuppressionLog(10),
    },
    // Full transcription diagnostics (§45). Behind the advanced panel — the
    // normal cockpit never shows raw provider internals.
    transcription: {
      vad: meetingVad.snapshot(),
      store: transcriptStore.snapshot(),
      supportedLanguages: transcriptionConfig.SUPPORTED_TRANSCRIPT_LANGUAGES,
      stream: {
        providerSessionId: streamingSttState.sessionId ?? null,
        connectionAgeMs: streamingSttState.connectedAt ? now - new Date(streamingSttState.connectedAt).getTime() : null,
        reconnects: streamingSttState.reconnects,
        rollovers: streamingSttState.rollovers || 0,
        lastFinalAgeMs: streamingSttState.lastTranscriptAt ? now - new Date(streamingSttState.lastTranscriptAt).getTime() : null,
      },
      persistence: {
        journal: meetingSession.transcriptJournalPath || null,
        pendingSegments: transcriptStore.unpersisted().length,
      },
    },
    g2Transcript: g2TranscriptCore.snapshot(meetingSession.translationEnabled ? g2TranslationTranscriptState : g2TranscriptState),
    g2Audio: audioSourceSnapshot(g2AudioState, now),
    pcAudio: audioSourceSnapshot(pcAudioState, now),
    health,
  };
}

// A status broadcast the glasses/dashboard can use to SEE the live state --
// recording, whether the audio capture is actually connected (audioConnected
// false means no audio is reaching the provider, the #1 silent-failure), and
// how many chunks have been transcribed so far.
function broadcastStatus() {
  const health = computeMeetingHealth();
  const now = Date.now();
  const sttRouting = getSttRoutingStatus({ now });
  broadcast({
    type: "status",
    recording: meetingSession.recording,
    startedAt: meetingSession.startedAt,
    languageMode: meetingLanguageState.mode,
    selectedLanguage: meetingLanguageState.selectedLanguage,
    effectiveLanguage: meetingLanguageState.effectiveLanguage,
    detectedLanguage: meetingLanguageState.detectedLanguage,
    language: meetingLanguageState.mode === "manual" ? meetingLanguageState.selectedLanguage : "auto",
    mode: meetingSession.mode || "conversation",
    assistanceStrategy: getMode(meetingSession.mode).assistanceStrategy,
    modeSuggestion: getMode(meetingSession.mode).assistanceStrategy === "general_hints" ? interviewDetector.current(meetingSession.sessionId) : null,
    audioConnected: health.pcm === "receiving" || health.socketUp,
    audioSource: health.audioSource,
    audioLevel: meetingSession.lastAudioLevel || 0,
    lastAudioSource: meetingSession.lastAudioSource || null,
    audioPackets: meetingSession.audioPackets || 0,
    captureRunning: captureState.running,
    chunks: meetingSession.totalChunks,
    totalChunks: meetingSession.totalChunks,
    // Seconds of audio handed to the batch fallback. Kept for cost reporting
    // ONLY. It is 0 whenever streaming STT owns transcription, which is why it
    // was never a valid basis for the elapsed-time display.
    totalDurationSec: meetingSession.totalDurationSec,
    // The meeting timer. Owned by the meeting session, not by the STT stream:
    // reconnects, language switches and provider restarts cannot touch it, and
    // a refreshed browser rebuilds from it instead of restarting at 00:00.
    meetingClock: meetingClock.toJSON(now),
    elapsedMs: meetingClock.elapsedMs(now),
    elapsedSec: meetingClock.elapsedSec(now),
    sttProvider: meetingSession.sttProvider,
    sttModel: meetingSession.sttModel || null,
    sttRouting,
    lastSttError: meetingSession.lastSttError || null,
    lastSttAt: meetingSession.lastSttAt || null,
    lastTranslationError: meetingSession.lastTranslationError || null,
    translationEnabled: meetingSession.translationEnabled,
    translationLang: meetingSession.translationLang || "pt",
    languageRuntime: runtimeLanguageDetector.getState(),
    meetingDisplay: meetingDisplayState(),
    transcriptLength: meetingState.fullTranscriptText.length,
    transcriptText: liveTranscriptText(),
    speakerTranscriptText: speakerTranscriptText(),
    speakerSegments: transcriptStore.window(),
    segmentTotal: transcriptStore.finalSegments.length,
    segmentWindowStart: Math.max(0, transcriptStore.finalSegments.length - transcriptStore.window().length),
    speakerCount: new Set(meetingState.speakerSegments.map((segment) => segment.speakerId).filter((id) => id !== "person-unknown")).size,
    committedTranscriptText: committedTranscriptText(),
    sttPartial: currentStreamingPartial(),
    sttPartialAt: streamingSttState.lastPartialAt || null,
    translationText: meetingState.translationText || meetingState.fullTranslationText.slice(-5000),
    translationSpeakerText: speakerTranscriptText({ translation: true }),
    cueCount: meetingState.cues.length,
    latestCue: meetingState.cues[0] || null,
    g2Audio: audioSourceSnapshot(g2AudioState, now),
    pcAudio: audioSourceSnapshot(pcAudioState, now),
    health,
    droppedHallucinations: meetingSession.droppedHallucinations || 0,
    transcriptCleanup: {
      ...transcriptHygieneMonitor.getMetrics(),
      fillerSegmentsDetected: meetingSession.fillerSegmentsDetected || 0,
      fillerSegmentsSuppressed: meetingSession.fillerSegmentsSuppressed || 0,
      duplicateSegmentsSuppressed: g2TranscriptState.droppedDuplicateUpdates || 0,
      lowConfidenceSegmentsSuppressed: meetingSession.lowConfidenceSegmentsSuppressed || 0,
      lastSuppressionReason: meetingSession.lastSuppressionReason || meetingSession.lastHallucinationReason || null,
      recentSuppressions: transcriptHygieneMonitor.getSuppressionLog(10),
    },
    // Full transcription diagnostics (§45). Behind the advanced panel — the
    // normal cockpit never shows raw provider internals.
    transcription: {
      vad: meetingVad.snapshot(),
      store: transcriptStore.snapshot(),
      supportedLanguages: transcriptionConfig.SUPPORTED_TRANSCRIPT_LANGUAGES,
      stream: {
        providerSessionId: streamingSttState.sessionId ?? null,
        connectionAgeMs: streamingSttState.connectedAt ? now - new Date(streamingSttState.connectedAt).getTime() : null,
        reconnects: streamingSttState.reconnects,
        rollovers: streamingSttState.rollovers || 0,
        lastFinalAgeMs: streamingSttState.lastTranscriptAt ? now - new Date(streamingSttState.lastTranscriptAt).getTime() : null,
      },
      persistence: {
        journal: meetingSession.transcriptJournalPath || null,
        pendingSegments: transcriptStore.unpersisted().length,
      },
    },
    g2Transcript: g2TranscriptCore.snapshot(meetingSession.translationEnabled ? g2TranslationTranscriptState : g2TranscriptState),
  });
}

// Single source of truth for meeting controls, called by both the HTTP
// /v1/meeting/control endpoint and the glasses gesture handler, so the two can
// never diverge. start/pause/toggle/stop/reset.
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let transcriptionFlushRunning = false;

// Translation runs OFF the transcription loop. Historically the loop did
// `await translateToLanguage(...)` on every 3s chunk, so a slow or hung LLM
// (the GLM->Claude->OpenAI->Gemini chain can retry for minutes) froze
// transcription entirely. Now each chunk is appended to a single serialized
// promise chain: jobs run strictly one-at-a-time in arrival order, so
// out-of-order LLM responses can never scramble the accumulated translation,
// and there is exactly one writer to meetingState.*translationText (the old
// 5000-char truncation race is gone). The chain itself never rejects.
let translationChain = Promise.resolve();
const TRANSLATION_TIMEOUT_MS = Number(process.env.G2_MEETING_TRANSLATION_TIMEOUT_MS || 12000);

const META_RESPONSE_PATTERN = /estou pronto|envie o texto|nenhum texto foi fornecido|como (posso|assistente)|i'm ready to|what would you like|please provide|i don't (see|have) any text/i;

function meetingDisplayState() {
  const translationEnabled = meetingSession.translationEnabled === true;
  const original = speakerTranscriptText() || liveTranscriptText();
  const translation = speakerTranscriptText({ translation: true })
    || meetingState.translationText
    || meetingState.fullTranslationText.slice(-5000);
  return {
    mode: translationEnabled ? "translation" : "original",
    language: translationEnabled
      ? (meetingSession.translationLang || "pt")
      : (meetingLanguageState.mode === "manual"
          ? meetingLanguageState.selectedLanguage
          : (meetingLanguageState.effectiveLanguage || meetingSession.detectedLanguage || "auto")),
    text: translationEnabled ? translation : original,
  };
}

function createActionFromQaEvent(event, body = {}, options = {}) {
  if (!event?.id) throw new Error("qa_event_required");
  return createAction({
    title: body.title || event.suggestion || event.triggerText,
    description: body.description || event.triggerText,
    project: body.project || event.sources?.find((source) => source.project)?.project || readActionConfig().default_project,
    priority: body.priority || (event.priority === "high" ? "P2" : "P3"),
    dueDate: body.dueDate || "", owner: body.owner || "", status: body.status || "open",
    source: "qa", sourceId: event.id, meetingId: event.meetingId,
    jiraKey: body.jiraKey || event.sources?.find((source) => source.type === "jira")?.ref || "",
    confidence: event.confidence, tags: ["qa", "approved"],
  }, options);
}

function isTrivialForTranslation(text) {
  const words = String(text || "").trim().split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  return words.length < 2;
}

async function translateToLanguage(text, targetLang) {
  const cleanText = String(text || "").trim();
  const hasKeys = getApiKey("glm") || getApiKey("anthropic") || getApiKey("openai") || getApiKey("gemini");
  if (!hasKeys || isTrivialForTranslation(cleanText)) return cleanText;

  const langNames = {
    pt: "portugues do Brasil",
    en: "ingles",
    fr: "frances",
  };
  const langName = langNames[targetLang] || "portugues do Brasil";

  const systemPrompt = `Voce e um tradutor simultaneo automatico, nao um assistente de chat. Traduza o texto fornecido para o idioma ${langName}. Retorne APENAS a traducao, sem comentarios, explicacoes, perguntas ou aspas. Se ja estiver nesse idioma, retorne exatamente o mesmo texto.`;
  try {
    const translation = await generateText(systemPrompt, cleanText, { maxTokens: 150, temperature: 0.1 });
    const trimmed = translation ? translation.trim() : "";
    if (!trimmed || META_RESPONSE_PATTERN.test(trimmed)) return cleanText;
    meetingSession.lastTranslationError = null;
    return trimmed;
  } catch (e) {
    console.error("[Translation Error] Falha ao traduzir:", e.message);
    meetingSession.lastTranslationError = e.message || String(e);
    // Return null (not the original) so the caller never appends untranslated
    // text to the translation pane masquerading as a translation.
    return null;
  }
}

// Indirection so tests can inject a fake translator without hitting the network.
const meetingTranslator = { fn: translateToLanguage };

// Append a chunk's translation to the serialized chain. No-op when the toggle is
// off. On success it commits to the accumulated translation text, derives cues
// from the translated (PT-centric) text, and broadcasts; on timeout/error it
// records lastTranslationError and commits nothing. Never throws.
function enqueueTranslation(cleanText, sessionId, speakerMeta = {}) {
  if (!meetingSession.translationEnabled) return;
  meetingSession.translationEverEnabled = true;
  const targetLang = meetingSession.translationLang || "pt";
  translationChain = translationChain.then(async () => {
    // The toggle may have been switched off, or the session reset/changed,
    // while this job waited its turn in the chain — drop it if so.
    if (!meetingSession.translationEnabled || meetingSession.sessionId !== sessionId) return;
    let translation;
    try {
      translation = await withHardTimeout(
        meetingTranslator.fn(cleanText, targetLang),
        TRANSLATION_TIMEOUT_MS,
        "translation",
      );
    } catch (e) {
      meetingSession.lastTranslationError = e.message || String(e);
      recordPipelineError("translation", meetingSession.lastTranslationError);
      console.error("[Translation Error]", meetingSession.lastTranslationError);
      return;
    }
    // Re-check after the await: state may have changed while translating.
    if (!meetingSession.translationEnabled || meetingSession.sessionId !== sessionId) return;
    if (!translation) return; // failed/empty — don't pollute the translation pane
    g2TranscriptCore.applyFinal(g2TranslationTranscriptState, translation, {
      language: targetLang,
      speakerLabel: speakerMeta.speakerLabel || "Pessoa não identificada",
    });
    meetingState.fullTranslationText += (meetingState.fullTranslationText ? " " : "") + translation;
    meetingState.translationText += (meetingState.translationText ? " " : "") + translation;
    if (meetingState.translationText.length > 5000) {
      meetingState.translationText = meetingState.translationText.slice(-5000);
    }
    appendSpeakerSegment(meetingState.translationSpeakerSegments, {
      speakerId: speakerMeta.speakerId,
      speakerLabel: speakerMeta.speakerLabel,
      text: translation,
      startMs: speakerMeta.startMs,
      endMs: speakerMeta.endMs,
      language: targetLang,
      provider: speakerMeta.provider,
    });
    broadcast({
      type: "transcript",
      sessionId,
      text: meetingState.transcriptText,
      chunk: null,
      translation,
      translationEnabled: true,
      displayMode: "translation",
      displayText: translation,
      displayLanguage: targetLang,
      speakerId: speakerMeta.speakerId || "person-unknown",
      speakerLabel: speakerMeta.speakerLabel || "Pessoa não identificada",
      speakerSegments: meetingState.translationSpeakerSegments.slice(-100),
      translationSpeakerText: speakerTranscriptText({ translation: true }),
      g2Transcript: g2TranscriptCore.snapshot(g2TranslationTranscriptState),
    });
  }).catch((e) => {
    // Belt-and-braces: the chain must never reject or it stops flowing.
    console.error("[Translation Chain]", e && e.message ? e.message : e);
  });
}

function appendTranscriptPart(existing, next) {
  const left = String(existing || "");
  const right = String(next || "");
  if (!left) return right;
  if (!right) return left;
  if (/^\s/.test(right) || /^[,.;:!?)]/.test(right)) return `${left}${right}`;
  return `${left} ${right}`;
}

// Committed = canonical. This is the text that must never disappear.
function committedTranscriptText() {
  return transcriptStore.tailText(5000);
}

/**
 * The active partial, from the canonical store rather than from the raw
 * provider hypothesis. The store has already removed the words that
 * stable-prefix committing made durable, so the interim row on screen shows
 * only the genuinely unstable tail and can never re-render committed text.
 */
function currentStreamingPartial() {
  if (!meetingSession.recording) return "";
  if (streamingSttState.status !== "live" && streamingSttState.status !== "connecting") return "";
  if (transcriptStore.activePartial) {
    return String(transcriptStore.activePartial.text || "").replace(/\s+/g, " ").trim();
  }
  // The store has no partial. That means either the utterance is fully
  // committed — in which case returning the raw provider hypothesis would
  // re-render words that are already on screen as committed text — or the
  // hypothesis never reached the store at all (a provider path that sets
  // lastPartial directly). Only the second case may fall back.
  if (transcriptStore.utterance.committedWords.length) return "";
  return String(streamingSttState.lastPartial || "").replace(/\s+/g, " ").trim();
}

function liveTranscriptText() {
  const committed = committedTranscriptText();
  const partial = currentStreamingPartial();
  if (!partial) return committed;
  const normalizedCommitted = committed.replace(/\s+/g, " ").trim();
  if (normalizedCommitted && normalizedCommitted.endsWith(partial)) return committed;
  return appendTranscriptPart(committed, partial);
}

function broadcastStreamingPartial(provider) {
  const hypothesis = String(streamingSttState.lastPartial || "").replace(/\s+/g, " ").trim();
  if (!hypothesis) return;
  const partialPerson = meetingSpeakerRegistry.resolve(provider, streamingSttState.lastPartialRawSpeaker);
  const partialLabel = partialPerson.rawSpeaker == null
    ? speakerLabelSet(readUiSettings().language).speakingNow
    : localizedSpeakerLabel(partialPerson.id, readUiSettings().language);

  // Feed the hypothesis to the canonical store. This is where a long speaker
  // turn becomes durable: words that survive several consecutive hypotheses are
  // committed as their own segment and leave the mutable cell, so a five-minute
  // turn does not depend on the provider eventually deciding to endpoint. §15/§16.
  const applied = transcriptStore.applyPartial(hypothesis, {
    speakerLabel: partialLabel,
    elapsedMs: meetingClock.elapsedMs(),
    language: meetingSession.detectedLanguage || meetingSession.language || null,
    speakerId: partialPerson.id,
    provider,
    providerSessionId: streamingSttState.sessionId ?? null,
    // Soniox partials carry only the unstable tail; its finalized tokens
    // accumulate separately in sonioxFinalBuffer. Deepgram and OpenAI realtime
    // both give a growing hypothesis for the whole utterance. Stable-prefix
    // chunking is only valid for the latter — see TranscriptStore.applyPartial.
    cumulativePartials: provider !== "soniox",
    // A stable-prefix commit bypasses the final path's hygiene gate, so it must
    // carry its own audio evidence.
    speechEvidence: meetingVad.evidenceForRecent(),
  });
  if (applied.committed.length) {
    syncLegacyTranscriptViews();
    schedulePersistCanonicalTranscript();
    lastTranscriptUpdateAt = Date.now();
    for (const segment of applied.committed) {
      logEvent({ event: "transcript_stable_prefix_committed", provider, chars: segment.text.length, source: segment.source });
      g2TranscriptCore.applyFinal(g2TranscriptState, segment.text, {
        language: meetingSession.detectedLanguage || meetingSession.language || "auto",
        speakerLabel: partialLabel,
      });
    }
    broadcastCanonicalTranscript({
      provider,
      model: streamingSttState.model,
      chunk: applied.committed.map((segment) => segment.text).join(" "),
      person: partialPerson,
      personLabel: partialLabel,
      activeSessionId: meetingSession.sessionId,
    });
  }
  if (!applied.changed && !applied.committed.length) return;

  const partial = currentStreamingPartial();
  if (!partial) return;
  answerStage.noteSpeech();
  // Interview early detection from stable partials (speculative retrieval
  // only — nothing renders from a partial). Must never affect the fast path.
  if (getMode(meetingSession.mode).assistanceStrategy === "candidate_answer") {
    try { interviewCopilot.notePartial(partial, { speakerId: partialPerson.id }); } catch { /* isolated */ }
  }
  const renderChanged = g2TranscriptCore.applyPartial(g2TranscriptState, partial, {
    language: meetingSession.detectedLanguage || meetingSession.language || "auto",
    speakerLabel: partialLabel,
  });
  if (!renderChanged) return;
  broadcast({
    type: "transcript_partial",
    sessionId: meetingSession.sessionId,
    meetingClock: meetingClock.toJSON(),
    provider,
    text: partial,
    partial,
    partialAt: streamingSttState.lastPartialAt || null,
    committedText: committedTranscriptText(),
    displayText: liveTranscriptText(),
    speakerTranscriptText: speakerTranscriptText(),
    speakerId: partialPerson.id,
    speakerLabel: partialLabel,
    g2Transcript: g2TranscriptCore.snapshot(g2TranscriptState),
  });
}

/**
 * Rebuild the legacy read models from the canonical store.
 *
 * `fullTranscriptText`, `transcriptText` and `speakerSegments` are still read by
 * the export, the post-processor, the QA engine and the G2 pages. They are now
 * DERIVED — nothing writes to them directly any more, so they cannot drift from
 * the canonical transcript or be truncated independently of it.
 */
function syncLegacyTranscriptViews() {
  const full = transcriptStore.fullText();
  meetingState.fullTranscriptText = full;
  // Still a bounded window: it only feeds the small live HUD display.
  meetingState.transcriptText = full.length > 5000 ? full.slice(-5000) : full;
  // Grouped for reading; the canonical atoms behind it stay immutable.
  meetingState.speakerSegments = TranscriptStore.group(transcriptStore.finalSegments);
}

/**
 * One transcript broadcast shape for every path, so the wire payload can never
 * disagree with the canonical store.
 *
 * `speakerSegments` carries a bounded window (default 400 segments) purely to
 * cap the payload; `segmentTotal`/`segmentWindowStart` tell the client how much
 * history exists behind it. The old code sent `slice(-100)` with no such marker
 * and the browser reducer replaced its whole list with it, so on a long meeting
 * the UI quietly forgot everything older than the last 100 segments.
 */
function broadcastCanonicalTranscript({ provider, model, chunk, person, personLabel, activeSessionId }) {
  const window = transcriptStore.window();
  broadcast({
    type: "transcript",
    sessionId: activeSessionId,
    meetingClock: meetingClock.toJSON(),
    text: liveTranscriptText(),
    committedText: committedTranscriptText(),
    partial: currentStreamingPartial(),
    partialAt: streamingSttState.lastPartialAt || null,
    chunk,
    translation: null,
    translationEnabled: meetingSession.translationEnabled,
    displayMode: "original",
    displayText: meetingSession.translationEnabled ? "" : chunk,
    displayLanguage: meetingSession.detectedLanguage || meetingSession.language || "auto",
    provider,
    model,
    speakerId: person?.id || null,
    speakerLabel: personLabel || null,
    speakerSegments: window,
    segmentTotal: transcriptStore.finalSegments.length,
    segmentWindowStart: Math.max(0, transcriptStore.finalSegments.length - window.length),
    speakerTranscriptText: speakerTranscriptText(),
    languageRuntime: runtimeLanguageDetector.getState(),
    g2Transcript: g2TranscriptCore.snapshot(g2TranscriptState),
  });
}

// --- Incremental persistence (§35) ------------------------------------------
// Finalized segments are appended to a journal as they commit, so a crash costs
// at most the last few seconds instead of the whole meeting. The journal is
// append-only and never rewrites the file, so cost does not grow with meeting
// length.
let persistTimer = null;
let persistInFlight = false;

function transcriptJournalPath() {
  if (!meetingClock.startedAtMs) return null;
  const stamp = new Date(meetingClock.startedAtMs).toISOString().replace(/[:.]/g, "-");
  return runtimePaths.vaultPath(".tmp", "transcripts", `meeting-${stamp}-s${meetingSession.sessionId}.jsonl`);
}

function schedulePersistCanonicalTranscript() {
  const config = transcriptionConfig.getTranscriptionConfig().persistence;
  if (!config.incremental || persistTimer) return;
  const pending = transcriptStore.unpersisted().length;
  const delay = pending >= config.flushEverySegments ? 0 : config.flushEveryMs;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushCanonicalTranscript().catch((error) => {
      logEvent({ event: "transcript_persist_failed", message: safeError(error) });
    });
  }, delay);
  if (typeof persistTimer.unref === "function") persistTimer.unref();
}

async function flushCanonicalTranscript() {
  if (persistInFlight) return false;
  const pending = transcriptStore.unpersisted();
  if (!pending.length) return false;
  const file = transcriptJournalPath();
  if (!file) return false;
  persistInFlight = true;
  try {
    const lines = pending.map((segment) => JSON.stringify({
      id: segment.id,
      text: segment.text,
      elapsedMs: segment.elapsedMs,
      startedAt: segment.startedAt,
      endedAt: segment.endedAt,
      language: segment.language,
      speakerId: segment.speakerId,
      speakerLabel: segment.speakerLabel,
      provider: segment.provider,
      providerSessionId: segment.providerSessionId,
      confidence: segment.confidence,
      source: segment.source,
    })).join("\n");
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.appendFile(file, `${lines}\n`, "utf8");
    transcriptStore.markPersisted(pending.map((segment) => segment.id));
    meetingSession.transcriptJournalPath = file;
    return true;
  } finally {
    persistInFlight = false;
  }
}

function commitMeetingTranscriptText(text, meta = {}) {
  let cleanText = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleanText) return false;
  const activeSessionId = meta.sessionId ?? meetingSession.sessionId;
  const provider = meta.provider || meetingSession.sttProvider || "unknown";
  const model = meta.model || meetingSession.sttModel || null;
  const sttMs = Number(meta.sttMs || 0);
  const audioLevel = Number.isFinite(Number(meta.audioLevel))
    ? Number(meta.audioLevel)
    : Math.round((meetingSession.lastAudioLevel || 0) * 6000);

  if (provider && provider !== "unknown") meetingSession.sttProvider = provider;
  if (model) meetingSession.sttModel = model;
  meetingSession.lastSttAt = new Date().toISOString();
  meetingSession.lastSttError = null;

  if (meetingSession.sessionId !== activeSessionId) {
    console.log("[Transcription] resultado antigo ignorado apos reset/troca de sessao.");
    return false;
  }

  // Audio evidence aligned to THIS segment's own time range.
  //
  // The provider stamps tokens on the stream clock — milliseconds of audio it
  // actually received — and MeetingVad records its speech runs on that same
  // clock, so the two line up exactly. The previous code passed
  // `meetingSession.lastAudioLevel`, the level of audio arriving *now*, which
  // for a final that lags its audio by 1-2 s is the wrong moment: at every turn
  // boundary it judged real speech against fresh silence (and suppressed it) and
  // judged silence hallucinations against the tail of real speech (and kept
  // them). Exactly backwards, in both directions.
  // The provider stamps segments on its own clock, which only advances while
  // audio is being forwarded. Translate onto the VAD's clock before asking the
  // VAD what it heard, or the lookup lands in the wrong part of the meeting.
  // Translate only when there is a mapping to translate with. With no anchors —
  // no live streaming socket, so nothing has been forwarded — the two clocks
  // have not had a chance to diverge, and the timestamps are used exactly as
  // before. Changing that path too would alter the behaviour every hallucination
  // test depends on, for no gain.
  const mappedStart = providerMsToVadMs(meta.startMs);
  const mappedEnd = providerMsToVadMs(meta.endMs);
  const rawStart = Number(meta.startMs);
  const rawEnd = Number(meta.endMs);
  const segmentStartVadMs = Number.isFinite(mappedStart) ? mappedStart : rawStart;
  const segmentEndVadMs = Number.isFinite(mappedEnd) ? mappedEnd : rawEnd;
  // A single token stamped with a 60 ms span cannot be judged against a clock
  // carrying 1500 ms of slack. Widen it to something resolvable first.
  const adjudicable = adjudicableWindow(segmentStartVadMs, segmentEndVadMs);
  const measuredEvidence = (Number.isFinite(adjudicable.startMs) && Number.isFinite(adjudicable.endMs))
    ? meetingVad.evidenceForWindow(adjudicable.startMs, adjudicable.endMs)
    : meetingVad.evidenceForRecent();
  // On a widened window the ratio's denominator is ours, not the provider's, so
  // it may not decide anything. Restate the evidence in the only terms that
  // still mean something there: was there speech near this token, yes or no.
  const speechEvidence = adjudicable.widened
    ? {
      ...measuredEvidence,
      coverage: (measuredEvidence.speechMs || 0) >= MIN_SPEECH_MS_IN_WIDENED_WINDOW ? 1 : 0,
      syntheticSpan: true,
    }
    : measuredEvidence;
  const providerLanguage = meta.detectedLanguage ?? null;

  const verdict = transcriptHygieneMonitor.classify(cleanText, {
    audioLevel,
    speechEvidence,
    providerLanguage,
    confidence: meta.confidence,
    silence: meta.silence === true,
  });
  if (verdict.suppress) {
    meetingSession.droppedHallucinations = (meetingSession.droppedHallucinations || 0) + 1;
    meetingSession.lastHallucinationReason = verdict.reason;
    meetingSession.lastSuppressionReason = verdict.reason;
    sttJournal.countSuppression(verdict.reason);
    console.log(`[STT:${provider}] ${sttMs || 0}ms segmento suprimido (${verdict.decision}:${verdict.reason}, level=${Math.round(audioLevel)})`);
    logEvent({
      event: "transcript_segment_suppressed",
      provider,
      decision: verdict.decision,
      reason: verdict.reason,
      level: Math.round(audioLevel),
      // §3: every suppression carries the diagnostics that produced it.
      // The MEASURED coverage, never the binary restatement used for a widened
      // window — the histogram of this field is what found this bug.
      speechCoverage: measuredEvidence.known ? Math.round(measuredEvidence.coverage * 100) / 100 : null,
      speechMs: Math.round(speechEvidence.speechMs || 0),
      segmentMs: Math.round(speechEvidence.spanMs || 0),
      // What the provider actually stamped, and whether the gate had to widen
      // it to reach a resolvable span. The 60 ms windows only became visible
      // because segmentMs was logged; keep the raw span visible too.
      providerSpanMs: Number.isFinite(segmentEndVadMs) && Number.isFinite(segmentStartVadMs)
        ? Math.round(segmentEndVadMs - segmentStartVadMs)
        : null,
      widenedWindow: adjudicable.widened === true,
      confidence: meta.confidence ?? null,
      providerLanguage,
      activeLanguage: meetingSession.detectedLanguage || meetingSession.language || null,
      providerSessionId: streamingSttState.sessionId ?? null,
      words: cleanText.split(/\s+/).filter(Boolean).length,
    });
    return false;
  }
  if (verdict.decision === transcriptHygiene.DECISIONS.REVIEW) {
    logEvent({
      event: "transcript_segment_preserved_for_review",
      provider,
      reason: verdict.reason,
    });
  }

  const fillerVerdict = fillerNoiseSuppressor.classify(cleanText, { audioLevel, speechEvidence, confidence: meta.confidence });
  if (fillerVerdict.filler) meetingSession.fillerSegmentsDetected += 1;
  if (fillerVerdict.suppress) {
    meetingSession.fillerSegmentsSuppressed += Math.max(1, Number(fillerVerdict.removed) || 1);
    if (String(fillerVerdict.reason || "").includes("low_confidence")) meetingSession.lowConfidenceSegmentsSuppressed += 1;
    meetingSession.lastSuppressionReason = fillerVerdict.reason;
    logEvent({ event: "transcript_segment_suppressed", provider, reason: fillerVerdict.reason });
    return false;
  }
  if (typeof fillerVerdict.text === "string" && fillerVerdict.text !== cleanText) {
    const removed = Math.max(1, Number(fillerVerdict.removed) || 1);
    meetingSession.fillerSegmentsSuppressed += removed;
    meetingSession.lastSuppressionReason = fillerVerdict.reason;
    logEvent({ event: "transcript_segment_sanitized", provider, reason: fillerVerdict.reason, removed });
    cleanText = fillerVerdict.text.trim();
    if (!cleanText) return false;
  }

  if (meetingLanguageState.mode === "auto") {
    const languageResult = runtimeLanguageDetector.observeFinal(cleanText, {
      language: meta.detectedLanguage,
      confidence: meta.confidence,
    });
    meetingSession.detectedLanguage = languageResult.state.currentLanguage || meetingSession.detectedLanguage;
    meetingLanguageState.detectedLanguage = meetingSession.detectedLanguage;
    meetingLanguageState.effectiveLanguage = meetingSession.detectedLanguage;
    if (languageResult.switched) {
      const languageEvent = languageResult.state.events[0] || {};
      logEvent({ event: "language_switched", from: languageEvent.from || null, to: languageResult.state.currentLanguage, confidence: languageResult.state.confidence, reason: languageResult.reason, windowWords: languageResult.state.recentWindowWords });
    }
  } else {
    meetingSession.detectedLanguage = meetingSession.language;
  }

  meetingSession.totalChunks += 1;
  // Meeting-clock elapsed. Independent of the STT session by construction.
  const elapsedMs = meetingClock.elapsedMs();
  const stableRawSpeaker = provider === "soniox"
    ? meetingSpeakerStabilizer.resolve(meta.rawSpeaker, { text: cleanText, startMs: meta.startMs, endMs: meta.endMs })
    : meta.rawSpeaker;
  const person = meetingSpeakerRegistry.resolve(provider, stableRawSpeaker);
  const personLabel = localizedSpeakerLabel(person.id, readUiSettings().language);
  const segmentStartMs = Number.isFinite(Number(meta.startMs)) ? Number(meta.startMs) : null;
  const segmentEndMs = Number.isFinite(Number(meta.endMs)) ? Number(meta.endMs) : null;

  // Canonical commit. The store is append-only: this can add a segment, and it
  // can decline to (duplicate / replay / already covered by a stable-prefix
  // commit), but it can never rewrite or remove one that is already there.
  const commit = transcriptStore.commitFinal(cleanText, {
    // Session isolation is enforced ONCE, by the explicit guard above, which
    // logs and returns early. Re-checking it here against a second copy of the
    // session id just creates two things that can disagree.
    elapsedMs,
    startMs: segmentStartMs,
    endMs: segmentEndMs,
    language: meetingSession.detectedLanguage || meetingSession.language || null,
    speakerId: person.id,
    speakerLabel: personLabel,
    provider,
    providerSessionId: streamingSttState.sessionId ?? null,
    providerSegmentId: meta.providerSegmentId || null,
    confidence: meta.confidence,
  });
  if (!commit.committed) {
    logEvent({
      event: "transcript_segment_not_committed",
      provider,
      reason: commit.reason,
      words: cleanText.split(/\s+/).filter(Boolean).length,
    });
    // A declined commit is not an error: the words are already in the canonical
    // transcript (stable-prefix commit, provider replay after a reconnect, or a
    // duplicate final). Broadcasting again would duplicate them on screen.
    if (commit.reason === TRANSCRIPT_REASONS.DROP_ALREADY_COMMITTED_PREFIX) {
      broadcastCanonicalTranscript({ provider, model, chunk: "", person, personLabel, activeSessionId });
    }
    return false;
  }
  syncLegacyTranscriptViews();
  schedulePersistCanonicalTranscript();
  g2TranscriptCore.applyFinal(g2TranscriptState, commit.segment.text, {
    language: meetingSession.detectedLanguage || meetingSession.language || "auto",
    joinToPrevious: meta.joinToPrevious === true,
    speakerLabel: personLabel,
  });
  lastTranscriptUpdateAt = Date.now();
  console.log(`[STT:${provider}] ${sttMs || 0}ms Transcrito: "${cleanText}"`);
  if (sttMs > 8000) {
    logEvent({ event: "stt_slow", provider, sttMs, audioSec: meta.audioSec || null });
  }
  broadcastCanonicalTranscript({ provider, model, chunk: commit.segment.text, person, personLabel, activeSessionId });
  if (meetingSession.translationEnabled) {
    // The COMMITTED text, not the raw final: when stable-prefix committing has
    // already made part of this utterance durable, the final's remainder is
    // what is new. Translating the raw final would re-translate words that are
    // already on screen.
    enqueueTranslation(commit.segment.text, activeSessionId, {
      speakerId: person.id,
      speakerLabel: personLabel,
      startMs: segmentStartMs,
      endMs: segmentEndMs,
      provider,
    });
  }
  // Not written to the log file (one line per segment would drown it); the
  // pipeline view only needs the rate and the latest text.
  pipelineMonitor.record({ event: "transcript_committed", text: cleanText, provider });
  answerStage.noteSegment(cleanText);
  // Fire-and-forget copilot path. enqueueFinal only appends to a bounded
  // in-memory queue and schedules background work; transcript commit/display/
  // persistence never await retrieval or a model call.
  //
  // Interview Mode fully replaces the QA Copilot for the live display: running
  // both would put the QA engine's question-describing "suggestion" cues on
  // screen next to the interview hint. So in interview mode ONLY the Interview
  // Copilot consumes segments; otherwise the QA engine does.
  const assistanceStrategy = getMode(meetingSession.mode).assistanceStrategy;
  if (assistanceStrategy === "candidate_answer") {
    try {
      interviewCopilot.enqueueFinal(cleanText, activeSessionId, {
        speakerId: person.id,
        language: meetingSession.detectedLanguage || meetingSession.language || null,
      });
    } catch (e) {
      console.error("[Interview] enqueueFinal:", e.message);
    }
  } else if (assistanceStrategy === "interviewer_question") {
    try {
      interviewerHints.enqueueFinal(cleanText, activeSessionId, {
        speakerId: person.id,
        language: meetingSession.detectedLanguage || meetingSession.language || null,
        meetingStartedAt: meetingSession.startedAt,
      });
    } catch (e) {
      console.error("[Interviewer Hints] enqueueFinal:", e.message);
    }
  } else if (assistanceStrategy === "live_product_case") {
    // Only a started case listens: practice (the learner rehearsing aloud) or
    // an authorized session with both permissions confirmed. The engine itself
    // refuses speech otherwise, so recording alone never turns it on.
    try {
      if (liveProductCase.isAcceptingSpeech()) {
        liveProductCase.input({ text: cleanText, role: "unknown", source: "speech" });
      }
    } catch (e) {
      console.error("[Live Case] input:", e.message);
    }
  } else {
    try {
      const suggestion = interviewDetector.push(cleanText, activeSessionId);
      if (suggestion) {
        logEvent({ event: "mode_suggestion", guess: suggestion.guess, score: suggestion.score });
        broadcast({ type: "mode_suggestion", suggestion });
      }
    } catch (e) {
      console.error("[Interview detector]", e.message);
    }
    try {
      qaEngine.enqueueFinal(cleanText, activeSessionId, {
        meetingId: meetingSession.calendarEvent?.google_calendar_event_id
          || meetingSession.calendarEvent?.id
          || meetingSession.transcriptFilePath
          || meetingSession.meetingTitle
          || `session-${activeSessionId}`,
        meetingTitle: meetingSession.meetingTitle || "",
      });
    } catch (e) {
      console.error("[QA Copilot] enqueueFinal:", e.message);
    }
  }
  return true;
}

async function transcribePendingAudio(reason = "interval", { force = false } = {}) {
  if (transcriptionFlushRunning) return false;
  if (audioBufferList.length === 0) return false;
  if (!force && !meetingSession.recording) return false;
  if (!force) {
    const staleStreamingReason = streamingSttStaleReason();
    if (staleStreamingReason) {
      demoteStreamingSttToFallback(staleStreamingReason);
    } else if (streamingSttOwnsTranscription()) {
      audioBufferList = [];
      return false;
    }
  }
  transcriptionFlushRunning = true;
  const activeSessionId = meetingSession.sessionId;
  const buffersToTranscribe = audioBufferList;
  audioBufferList = [];
  const pcmBuffer = Buffer.concat(buffersToTranscribe);
  const audioSec = (pcmBuffer.length / 2) / 16000;
  try {
    meetingSession.totalDurationSec += audioSec;
    meetingSession.lastAudioLevel = Math.min(1, pcmMeanAmplitude(pcmBuffer) / 6000);
    broadcastStatus();

    if (isSilentPcm(pcmBuffer)) {
      meetingSession.lastSttError = `audio abaixo do limiar (${Math.round(pcmMeanAmplitude(pcmBuffer))} < ${SILENCE_AMPLITUDE_THRESHOLD})`;
      meetingSession.lastSttAt = new Date().toISOString();
      console.log(`[Transcription] ${reason}: audio silencioso ignorado (level=${meetingSession.lastAudioLevel.toFixed(4)}).`);
      return false;
    }

    const chunkAmplitude = pcmMeanAmplitude(pcmBuffer);
    const wavBuffer = pcmToWav(pcmBuffer, 16000);
    // Hard cap the STT round-trip so a stuck Groq/OpenAI request can't wedge the
    // loop (whisperRequest's own socket timeout is belt; this is braces).
    const tStt = Date.now();
    const text = await withHardTimeout(transcribeAudio(wavBuffer), 90000, "stt");
    const sttMs = Date.now() - tStt;
    if (!text || !text.trim()) return false;

    return commitMeetingTranscriptText(text, {
      sessionId: activeSessionId,
      provider: meetingSession.sttProvider,
      model: meetingSession.sttModel,
      sttMs,
      audioSec,
      audioLevel: chunkAmplitude,
    });
  } catch (e) {
    meetingSession.lastSttError = e.message || String(e);
    meetingSession.lastSttAt = new Date().toISOString();
    console.error("[Transcription Error]", e.message);
    return false;
  } finally {
    transcriptionFlushRunning = false;
  }
}

const meetingControlInFlight = new Map();

function runMeetingAction(action, opts = {}) {
  const normalized = action === "toggle"
    ? (meetingSession.recording ? "pause" : "start")
    : action;
  // Phone, glasses and HTTP fallback can report the same physical gesture.
  // One transition must run exactly once; all duplicates share its result.
  if (["start", "pause", "stop", "reset"].includes(normalized) && meetingControlInFlight.has(normalized)) {
    return meetingControlInFlight.get(normalized);
  }
  const operation = runMeetingActionUnlocked(normalized, opts);
  if (!["start", "pause", "stop", "reset"].includes(normalized)) return operation;
  meetingControlInFlight.set(normalized, operation);
  return operation.finally(() => {
    if (meetingControlInFlight.get(normalized) === operation) meetingControlInFlight.delete(normalized);
  });
}

async function runMeetingActionUnlocked(action, opts = {}) {
  if (action === "toggle") {
    return runMeetingAction(meetingSession.recording ? "pause" : "start", opts);
  }
  if (opts.language) {
    const mode = opts.language === "auto" ? "auto" : "manual";
    const selectedLanguage = mode === "manual" ? meetingLanguageModel.normalizeLanguageCode(opts.language) : null;
    if (mode === "auto" || selectedLanguage) {
      const updated = writeMeetingSettings({ mode, selectedLanguage, source: "user" });
      Object.assign(meetingLanguageState, updated);
      runtimeLanguageDetector.reset();
      meetingSession.language = meetingLanguageState.mode === "manual"
        ? meetingLanguageState.selectedLanguage
        : "auto";
      meetingSession.detectedLanguage = meetingLanguageState.detectedLanguage;
      g2TranscriptState.language = meetingLanguageState.effectiveLanguage || "auto";
      broadcastStatus();
      console.log(`[Meeting] Idioma atualizado: mode=${mode}, lang=${meetingLanguageState.effectiveLanguage}`);
    }
  }
  if (action === "update_language" || action === "control" && !["start", "pause", "stop", "reset"].includes(action)) {
    return null;
  }
  if (action === "start") {
    if (meetingSession.recording) return null;
    startCaptureSupervisor();
    if (!meetingSession.startedAt) meetingSession.sessionId += 1;
    meetingSession.recording = true;
    // Begin the "capture connected but silent" watchdog window at start so a
    // stale timestamp from a previous meeting can't trigger a false restart.
    lastAudioChunkAt = Date.now();
    // The meeting clock starts here and here only. `start()` is idempotent, so
    // a Resume after Pause resumes rather than restarting, and a duplicated
    // control message cannot zero the timer.
    meetingClock.start();
    if (!meetingSession.startedAt) {
      meetingSession.startedAt = new Date(meetingClock.startedAtMs).toISOString();
      // Baseline the process-lifetime capture counter, so the note can report
      // what happened during THIS meeting. Set beside startedAt so a Resume
      // (which does not re-enter this branch) keeps the original baseline.
      meetingSession.captureRestartsAtStart = captureState.restarts;
      pipelineMonitor.startSession(meetingSession.sessionId);
    }
    if (transcriptStore.meetingSessionId !== meetingSession.sessionId) {
      transcriptStore.reset(meetingSession.sessionId);
      meetingVad.reset();
      // One journal per conversation. Resetting here rather than on every
      // Resume is what keeps a paused-and-resumed meeting a single shareable
      // diagnostic instead of three partial ones.
      sttJournal.begin({
        sessionId: meetingSession.sessionId,
        startedAt: meetingSession.startedAt || new Date(meetingClock.startedAtMs).toISOString(),
        title: meetingSession.meetingTitle || meetingSession.calendarEvent?.title || null,
        providerOrder: streamingSttProviderOrder(),
      });
      sttJournal.record("session_started", { reason: meetingSession.mode || "meeting" });
      sttProviderCooldowns.clear();
    }
    if (opts.language) {
      const mode = opts.language === "auto" ? "auto" : "manual";
      const selectedLanguage = mode === "manual" ? meetingLanguageModel.normalizeLanguageCode(opts.language) : null;
      if (mode === "auto" || selectedLanguage) {
        const updated = writeMeetingSettings({ mode, selectedLanguage, source: "user" });
        Object.assign(meetingLanguageState, updated);
        runtimeLanguageDetector.reset();
        meetingSession.language = meetingLanguageState.mode === "manual"
          ? meetingLanguageState.selectedLanguage
          : "auto";
        meetingSession.detectedLanguage = meetingLanguageState.detectedLanguage;
        g2TranscriptState.language = meetingLanguageState.effectiveLanguage || "auto";
      }
    }
    if (opts.translationLang) meetingSession.translationLang = opts.translationLang;
    if (typeof opts.translationEnabled === "boolean") {
      meetingSession.translationEnabled = opts.translationEnabled;
      if (opts.translationEnabled) meetingSession.translationEverEnabled = true;
    }
    if (opts.mode) {
      meetingSession.mode = meetingModeSettings.normalizeMode(opts.mode);
      meetingModeSettings.writeSettings(runtimePaths.vaultRoot(), { mode: meetingSession.mode });
      qaEngine.setMode(meetingSession.mode);
    }
    if (opts.calendarEvent && typeof opts.calendarEvent === "object" && opts.calendarEvent.title) {
      // Sanitize every client-supplied field before it can reach YAML
      // frontmatter or Markdown: no newlines/quotes, bounded length.
      const clean = (value, max = 300) => String(value || "").replace(/[\r\n"]+/g, " ").trim().slice(0, max);
      meetingSession.calendarEvent = {
        id: clean(opts.calendarEvent.id),
        google_calendar_event_id: clean(opts.calendarEvent.google_calendar_event_id),
        title: clean(opts.calendarEvent.title, 200),
        date: clean(opts.calendarEvent.date, 10),
        start_time: clean(opts.calendarEvent.start_time, 5),
        end_time: clean(opts.calendarEvent.end_time, 5),
        attendees: Array.isArray(opts.calendarEvent.attendees)
          ? opts.calendarEvent.attendees.slice(0, 30).map((a) => clean(a, 120)).filter(Boolean)
          : [],
        html_link: clean(opts.calendarEvent.html_link, 500),
        conference_link: clean(opts.calendarEvent.conference_link, 500),
      };
      // The selected agenda meeting names the recording unless the user typed
      // an explicit title.
      if (!opts.meetingTitle) {
        meetingSession.meetingTitle = meetingSession.calendarEvent.title;
        qaEngine.setMeetingTitle(meetingSession.calendarEvent.title);
      }
    }
    if (opts.meetingTitle) {
      meetingSession.meetingTitle = opts.meetingTitle;
      qaEngine.setMeetingTitle(opts.meetingTitle);
    }
    if (meetingSession.calendarEvent && opts.autoPrep !== false) {
      includeAutoPrepForMeeting(meetingSession.calendarEvent, prepPerspective(null));
    }
    markAudioSourceState(AUDIO_SOURCE_PC, { requested: true, active: audioCaptureSockets.size > 0 });
    pulseAudioStartCommand();
    startStreamingSttForMeeting().catch((error) => {
      const message = safeError(error);
      streamingSttState.status = "fallback";
      streamingSttState.fallbackReason = message;
      meetingSession.lastSttError = message;
      console.error("[Streaming STT] Falha ao iniciar:", message);
      broadcastStatus();
    });
    broadcastStatus();
    console.log("[Meeting] Gravação iniciada.");
  } else if (action === "pause") {
    if (!meetingSession.recording) return null;
    // Change state before awaiting network/provider flushes so a second control
    // source cannot begin another pause transition.
    meetingSession.recording = false;
    broadcastStatus();
    const wasStreaming = await stopStreamingSttForMeeting("pause");
    if (wasStreaming) audioBufferList = [];
    else await transcribePendingAudio("pause", { force: true });
    meetingClock.pause();
    await flushCanonicalTranscript().catch(() => {});
    markAudioSourceState(AUDIO_SOURCE_PC, { requested: false, active: audioCaptureSockets.size > 0 });
    sendAudioCommand("stop");
    broadcastStatus();
    console.log("[Meeting] Gravação pausada (sessão continua).");
  } else if (action === "stop") {
    // Stop after a successful stop is a no-op. Never export/log an empty second
    // meeting because a delayed UI click or relay fallback arrived twice.
    if (!meetingSession.startedAt) return lastMeetingSave?.path || null;
    meetingSession.recording = false;
    broadcastStatus();
    sendAudioCommand("stop");
    markAudioSourceState(AUDIO_SOURCE_PC, { requested: false, active: audioCaptureSockets.size > 0 });
    await sleep(600);
    // Wait (bounded) for any in-progress interval flush to finish, otherwise the
    // transcriptionFlushRunning guard makes the stop flush a no-op and that last
    // chunk is lost from the exported note.
    for (let i = 0; i < 20 && transcriptionFlushRunning; i += 1) await sleep(100);
    const wasStreaming = await stopStreamingSttForMeeting("stop");
    if (wasStreaming) audioBufferList = [];
    else await transcribePendingAudio("stop", { force: true });
    meetingClock.stop();
    // Close the diagnostics journal on the same transition that closes the
    // clock. `end()` existed from the day the journal was written and had no
    // caller, which is why every .diagnostics.json in the vault carries
    // "endedAt": null — and why a session that was never stopped reported its
    // elapsed time as "now minus begin". That is how one meeting came to show
    // 70:23:17. The journal is closed before the export so the sidecar written
    // by exportMeetingTranscript records a finished session, not an open one.
    try { sttJournal.end(); } catch (error) { console.warn("[Meeting] sttJournal.end falhou:", safeError(error)); }
    await flushCanonicalTranscript().catch(() => {});
    // Let any in-flight translations finish so they land in the exported note,
    // but never let a hung translation stall stop beyond 15s.
    await withHardTimeout(translationChain, 15000, "translation flush").catch(() => {});
    const savedPath = exportMeetingTranscript();
    lastMeetingSave = savedPath ? {
      path: path.relative(runtimePaths.vaultRoot(), savedPath).replace(/\\/g, "/"),
      savedAt: new Date().toISOString(),
    } : null;
    logMeetingSession(savedPath);
    // The stop transition — flush, close the journal, export, index, reset — is
    // the one path in Meetings that had no automated coverage at all, and the
    // only reason it could not have any is that it ends in a live LLM call.
    // This seam lets the lifecycle be tested without one. It is off unless a
    // test sets it, so production behaviour is unchanged.
    if (savedPath && process.env.G2_SKIP_MEETING_POSTPROCESS !== "1") {
      // Run Even Brain post-processing (AI summary + decisions + actions) in the
      // BACKGROUND so stop returns immediately. processMeetingFile writes a
      // "⏳ processando" placeholder into the note first, then replaces it with
      // the AI summary — the note viewer shows the processing state until it lands.
      // allowRename: this meeting has JUST finished, so nothing references its
      // path yet and the note can be renamed to match the subject the AI finds.
      // /v1/meeting/reprocess deliberately does not pass it — renaming an older
      // note would break the [[wikilink]] and the three *_meeting* fields its
      // action notes in 80_Acoes already carry.
      processMeetingFile(savedPath, { force: true, allowRename: true }).then((result) => {
        console.log(`[Meeting] Even Brain processado: ${result.actions.length} acoes.`);
        // A refinement or planning meeting also gets a story / Confluence draft
        // in 20_Trabalho/Documentacao. Not awaited: a slow model must not hold
        // the meeting's autosave, and its failure never touches the note.
        require("./meeting_doc_draft").draftForNote(result.file, { onlyTypes: true }).then((draft) => {
          if (!draft.written) return;
          console.log(`[Meeting] Rascunho de documentacao: ${draft.file}`);
          vaultAutosaver.schedule("meeting");
        }).catch((error) => console.error("[Meeting] Rascunho de documentacao falhou:", error.message));
      }).catch((error) => {
        console.error("[Meeting] Falha no pos-processamento Even Brain:", error.message);
      }).finally(() => {
        // The note, its rename and its action notes are all written by now.
        vaultAutosaver.schedule("meeting");
      });
    } else if (savedPath) {
      vaultAutosaver.schedule("meeting");
    }
    // The prep notes belonged to this meeting: keep them in the history and
    // start the next meeting empty. Behind the same test seam as the
    // post-processing, because the lifecycle tests run against the real vault.
    if (savedPath && process.env.G2_SKIP_MEETING_POSTPROCESS !== "1") {
      archiveActivePrepAfterMeeting({
        title: meetingSession.meetingTitle,
        calendarEvent: meetingSession.calendarEvent,
        savedPath,
      });
    }
    resetMeetingSession();
    broadcastStatus();
    if (savedPath) console.log(`[Meeting] Transcript exportado: ${savedPath}`);
    console.log("[Meeting] Gravação parada e salva.");
    return savedPath;
  } else if (action === "reset") {
    sendAudioCommand("stop");
    await stopStreamingSttForMeeting("reset");
    resetMeetingSession();
    // The empty arrays matter: clients only replace their transcript when the
    // message actually carries segments, so a bare {text:""} left the previous
    // meeting's lines on screen.
    broadcast({
      type: "transcript",
      text: "",
      reset: true,
      sessionId: meetingSession.sessionId,
      partial: "",
      speakerSegments: [],
      displayMode: "original",
    });
    broadcast({
      type: "transcript",
      text: "",
      reset: true,
      sessionId: meetingSession.sessionId,
      partial: "",
      speakerSegments: [],
      displayMode: "translation",
    });
    broadcast({ type: "qa", text: "", reset: true, sessionId: meetingSession.sessionId });
    broadcastStatus();
    console.log("[Meeting] Sessão resetada.");
  }
  return null;
}

function resetMeetingSession() {
  finishStreamingState("reset");
  meetingSession.sessionId += 1;
  meetingSession.recording = false;
  meetingSession.startedAt = null;
  meetingSession.captureRestartsAtStart = 0;
  // Reset is the ONLY thing allowed to zero the meeting clock. Reconnects,
  // language switches and provider restarts must never reach it.
  meetingClock.reset();
  transcriptStore.reset(meetingSession.sessionId);
  meetingVad.reset();
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  meetingSession.transcriptJournalPath = null;
  meetingSession.meetingTitle = null;
  meetingSession.transcriptFilePath = null;
  meetingSession.totalChunks = 0;
  meetingSession.totalDurationSec = 0;
  meetingSession.sttProvider = "none";
  meetingSession.sttModel = null;
  meetingSession.lastSttError = null;
  meetingSession.lastSttAt = null;
  meetingSession.detectedLanguage = null;
  meetingSession.lastAudioSource = null;
  meetingSession.audioPackets = 0;
  meetingSession.firstSpeechAt = null;
  meetingSession.lastSpeechAt = null;
  meetingSession.lastAudioLevel = 0;
  meetingSession.lastTranslationError = null;
  meetingSession.droppedHallucinations = 0;
  meetingSession.lastHallucinationReason = null;
  meetingSession.fillerSegmentsDetected = 0;
  meetingSession.fillerSegmentsSuppressed = 0;
  meetingSession.lowConfidenceSegmentsSuppressed = 0;
  meetingSession.lastSuppressionReason = null;
  // Reload the persisted language settings so the user's manual selection
  // survives across meeting sessions (stop → new start).
  const restoredLang = readMeetingSettings();
  Object.assign(meetingLanguageState, restoredLang);
  meetingSession.language = meetingLanguageState.mode === "manual"
    ? meetingLanguageState.selectedLanguage
    : "auto";
  meetingSession.detectedLanguage = meetingLanguageState.detectedLanguage;
  runtimeLanguageDetector.reset();
  transcriptHygieneMonitor.reset();
  fillerNoiseSuppressor.reset();
  g2TranscriptCore.resetTranscriptState(g2TranscriptState, meetingLanguageState.effectiveLanguage || "auto");
  g2TranscriptCore.resetTranscriptState(g2TranslationTranscriptState, meetingSession.translationLang || "pt");
  // Reset capture-watchdog observability so a new meeting doesn't inherit the
  // previous meeting's restart/degraded state.
  captureState.forcedRestarts = 0;
  captureState.lastForcedRestartAt = null;
  captureState.lastForcedRestartReason = null;
  captureState.degraded = false;
  audioOffSince = null;
  lastAudioChunkAt = 0;
  audioBufferList = [];
  resetAudioSourceStats();
  // Every meeting starts with translation OFF (user preference). translationLang
  // is intentionally NOT reset so the chosen target language is remembered.
  meetingSession.translationEnabled = false;
  meetingSession.translationEverEnabled = false;
  // Session-only links and upload indicators reset. Since 2026-12-04 a saved
  // meeting archives its preparation context and clears it (see
  // archiveActivePrepAfterMeeting, on the stop path); a reset keeps it, so a
  // discarded take can be restarted with the same notes. Candidate and
  // interviewer files remain isolated.
  meetingSession.calendarEvent = null;
  meetingSession.attachments = [];
  meetingSession.extractedTopics = [];
  meetingSession.prepTopicsToken = null;
  meetingState.transcriptText = "";
  meetingState.translationText = "";
  meetingState.fullTranscriptText = "";
  meetingState.fullTranslationText = "";
  meetingState.speakerSegments = [];
  meetingState.translationSpeakerSegments = [];
  meetingSpeakerRegistry.reset();
  meetingSpeakerStabilizer.reset();
  runtimeLanguageDetector.reset();
  meetingState.qaLog = [];
  meetingState.cues = [];
  meetingState.cueKeys = new Set();
  meetingState.triggeredTopics = new Set();
  qaEngine.reset();
  answerStage.reset(meetingSession.sessionId);
  answerStage.changed(); // open panels drop the previous meeting's answer
  interviewState.lastHint = null;
  interviewState.lastHintAt = 0;
  interviewCopilot.reset();
  interviewerState.lastHint = null;
  interviewerState.lastHintAt = 0;
  interviewerHints.reset();
}

function sessionsLogPath() {
  return runtimePaths.vaultPath("20_Trabalho", "Reunioes", "_sessions.json");
}

function meetingsDir() {
  return runtimePaths.vaultPath("20_Trabalho", "Reunioes");
}

function normalizeHeading(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function extractMeetingSection(content, sectionParam) {
  if (sectionParam === "all") return content;
  const wanted = normalizeHeading(sectionParam);
  const sections = content.split(/\r?\n(?=##\s+)/);
  for (const sec of sections) {
    const lines = sec.split(/\r?\n/);
    const heading = normalizeHeading(lines[0].replace(/^##\s+/, "").trim());
    const bodyText = lines.slice(1).join("\n").trim();
    if (wanted === "transcript" && heading.includes("transcri")) return bodyText;
    if (wanted === "translation" && heading.includes("trad")) return bodyText;
    if ((wanted === "qa" || wanted === "tips") && (heading.includes("perguntas") || heading.includes("qa"))) return bodyText;
  }

  if (["summary", "actions", "decisions", "overview"].includes(wanted)) {
    const match = content.match(/<!-- even-brain:postprocess:start -->([\s\S]*?)<!-- even-brain:postprocess:end -->/);
    const postContent = match ? match[1] : "";
    // "overview": the whole Even Brain block (summary, actions, decisions,
    // risks, next steps, follow-up...) — what the in-browser reader shows.
    if (wanted === "overview") return postContent.replace(/^\s*##\s+Even Brain\s*$/m, "").trim();
    const subSections = postContent.split(/\r?\n(?=###\s+)/);
    for (const sub of subSections) {
      const lines = sub.split(/\r?\n/);
      const heading = normalizeHeading(lines[0].replace(/^###\s+/, "").trim());
      const bodyText = lines.slice(1).join("\n").trim();
      if (wanted === "summary" && heading.includes("resumo")) return bodyText;
      if (wanted === "decisions" && heading.includes("deciso")) return bodyText;
      if (wanted === "actions" && (heading.includes("acao") || heading.includes("acoes"))) return bodyText;
    }
  }
  return "";
}

function textToSimplePdf(text, title = "Even Brain Meeting") {
  const clean = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\x09\x0a\x0d\x20-\x7e]/g, (ch) => ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "") || "?");
  const words = clean.split(/\s+/);
  const wrapped = [];
  let line = "";
  for (const word of words) {
    if ((line + " " + word).trim().length > 92) {
      wrapped.push(line);
      line = word;
    } else {
      line = (line + " " + word).trim();
    }
  }
  if (line) wrapped.push(line);
  const lines = [title, "", ...wrapped];
  const pageLines = [];
  for (let i = 0; i < lines.length; i += 44) pageLines.push(lines.slice(i, i + 44));
  const objects = {
    1: "<< /Type /Catalog /Pages 2 0 R >>",
    3: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  };
  const pageIds = [];
  let nextId = 4;
  for (const chunk of pageLines) {
    const stream = [
      "BT",
      "/F1 10 Tf",
      "50 790 Td",
      "14 TL",
      ...chunk.map((value) => `(${String(value).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")}) Tj T*`),
      "ET",
    ].join("\n");
    const contentId = nextId++;
    const pageId = nextId++;
    objects[contentId] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    pageIds.push(pageId);
  }
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  const chunks = ["%PDF-1.4\n"];
  const offsets = Array(nextId).fill(0);
  for (let id = 1; id < nextId; id++) {
    offsets[id] = Buffer.byteLength(chunks.join(""));
    chunks.push(`${id} 0 obj\n${objects[id]}\nendobj\n`);
  }
  const xrefOffset = Buffer.byteLength(chunks.join(""));
  chunks.push(`xref\n0 ${nextId}\n0000000000 65535 f \n`);
  for (let i = 1; i < nextId; i++) chunks.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  chunks.push(`trailer\n<< /Size ${nextId} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`);
  return Buffer.from(chunks.join(""), "binary");
}

function parseMeetingNote(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const rel = path.relative(runtimePaths.vaultRoot(), filePath).replace(/\\/g, "/");
  const titleMatch = content.match(/^title:\s*"?([^"\n]+)"?/m) || content.match(/^#\s+(.+)$/m);
  const startedMatch = content.match(/^started_at:\s*"?([^"\n]+)"?/m);
  const transcriptMatch = content.match(/##\s+Transcri[^\n]*\n([\s\S]*?)(?=\n##\s+|\s*$)/i);
  const stats = fs.statSync(filePath);
  return {
    startedAt: startedMatch ? startedMatch[1] : stats.mtime.toISOString(),
    endedAt: stats.mtime.toISOString(),
    durationSec: 0,
    chunks: 0,
    transcriptChars: transcriptMatch ? transcriptMatch[1].trim().length : 0,
    sttProvider: "file",
    title: titleMatch ? titleMatch[1].trim() : path.basename(filePath, ".md"),
    file: rel,
  };
}

/**
 * The session index exactly as it is stored, with nothing merged in.
 *
 * `readMeetingSessions()` below is a READ projection: it also walks the meetings
 * directory and synthesises a row for any note the index does not know about, so
 * history stays complete even for notes written by something else. That is right
 * for display and wrong for writing, because one of the notes it discovers is the
 * one the save has just written — so the index ended up with two rows per
 * meeting, one real and one `sttProvider: "file"`. Against the 100-row cap that
 * halved usable history: 100 rows covering 51 meetings, with 113 notes on disk.
 */
function storedMeetingSessions() {
  try {
    const p = sessionsLogPath();
    const logged = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : [];
    return Array.isArray(logged) ? logged : (Array.isArray(logged.sessions) ? logged.sessions : []);
  } catch {
    return [];
  }
}

function readMeetingSessions() {
  try {
    const p = sessionsLogPath();
    const logged = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : [];
    const sessions = Array.isArray(logged) ? logged : (Array.isArray(logged.sessions) ? logged.sessions : []);
    const seen = new Set(sessions.map((item) => item && item.file).filter(Boolean));
    const dir = meetingsDir();
    if (fs.existsSync(dir)) {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.toLowerCase().endsWith(".md") || entry.startsWith("_")) continue;
        const fullPath = path.join(dir, entry);
        const rel = path.relative(runtimePaths.vaultRoot(), fullPath).replace(/\\/g, "/");
        if (seen.has(rel)) continue;
        try {
          sessions.push(parseMeetingNote(fullPath));
          seen.add(rel);
        } catch {}
      }
    }
    return sessions
      .filter((item) => item && item.file)
      .sort((a, b) => new Date(b.endedAt || b.startedAt || 0) - new Date(a.endedAt || a.startedAt || 0));
  } catch (e) {
    return [];
  }
}

// Append one completed (start -> stop) session to a visible log in the vault,
// so the user can confirm meetings are actually being captured and saved. Pause
// does NOT log -- only a full stop.
function logMeetingSession(savedPath) {
  try {
    const dir = runtimePaths.vaultPath("20_Trabalho", "Reunioes");
    fs.mkdirSync(dir, { recursive: true });
    const endedAt = new Date().toISOString();
    const startedAt = meetingSession.startedAt || endedAt;
    const durationSec = Math.max(0, Math.round((new Date(endedAt) - new Date(startedAt)) / 1000));
    // Write against what is STORED, never against the directory-merged view —
    // see storedMeetingSessions(). The note this save just wrote is sitting in
    // that directory, and merging it in here is what produced a second row for
    // every meeting.
    const rel = savedPath
      ? path.relative(runtimePaths.vaultRoot(), savedPath).replace(/\\/g, "/")
      : null;
    const log = storedMeetingSessions().filter((row) => !rel || String(row?.file || "").replace(/\\/g, "/") !== rel);
    log.unshift({
      startedAt,
      endedAt,
      durationSec,
      chunks: meetingSession.totalChunks,
      transcriptChars: meetingState.fullTranscriptText.length,
      sttProvider: meetingSession.sttProvider,
      audioSource: activeAudioSource(),
      audioPackets: meetingSession.audioPackets || 0,
      title: meetingSession.meetingTitle || null,
      calendarEvent: meetingSession.calendarEvent
        ? {
            title: meetingSession.calendarEvent.title,
            date: meetingSession.calendarEvent.date,
            start_time: meetingSession.calendarEvent.start_time,
            html_link: meetingSession.calendarEvent.html_link,
          }
        : null,
      attachments: meetingSession.attachments.map((att) => att.name),
      file: savedPath
        ? path.relative(runtimePaths.vaultRoot(), savedPath).replace(/\\/g, "/")
        : null,
    });
    fs.writeFileSync(sessionsLogPath(), JSON.stringify(log.slice(0, 100), null, 2), "utf8");
    console.log(`[Meeting] Sessão registrada no log (${meetingSession.totalChunks} trechos, ${durationSec}s).`);
  } catch (e) {
    console.error("[Meeting] falha ao gravar log de sessão:", e.message);
  }
}

function slugify(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

// Wall-clock timezone (the user's own) for anything a human reads. ISO/UTC
// belongs in machine fields (started_at, exported_at), never in a filename
// someone has to recognise at a glance.

/**
 * `YYYY-MM-DD-HH-mm` on the wall clock, not in UTC.
 *
 * `toISOString().slice(0,16)` was being used for this, which is UTC: a meeting
 * held at 09:48 in Paris was filed as `2026-08-11-07-48`, two hours adrift in
 * summer. The frontmatter keeps the exact UTC instant; the name people read
 * should say when the meeting actually happened.
 */
function localMeetingStamp(date, timeZone = userTimezone()) {
  const when = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(when).reduce((acc, part) => {
      if (part.type !== "literal") acc[part.type] = part.value;
      return acc;
    }, {});
    // hour12:false still yields "24" at midnight in some ICU versions.
    const hour = parts.hour === "24" ? "00" : parts.hour;
    return `${parts.year}-${parts.month}-${parts.day}-${hour}-${parts.minute}`;
  } catch {
    // An invalid timezone must not stop a meeting from being saved.
    return when.toISOString().slice(0, 16).replace(/[:T]/g, "-");
  }
}

// Words that carry no topic. A sentence made only of these is someone clearing
// their throat, not the subject of the meeting.
const TITLE_FILLER_WORDS = new Set([
  // pt
  "a", "o", "as", "os", "um", "uma", "de", "da", "do", "das", "dos", "e", "é", "em", "no", "na",
  "que", "se", "por", "com", "pra", "para", "eu", "voce", "você", "tu", "ele", "ela", "nao", "não",
  "sim", "ta", "tá", "ok", "entao", "então", "tipo", "assim", "aqui", "ali", "ai", "aí", "bom",
  "bem", "ah", "eh", "hum", "né", "ne", "vamos", "vou", "ter", "tem", "foi", "mais", "mas", "ja", "já",
  // en
  "the", "a", "an", "of", "to", "and", "is", "are", "in", "on", "it", "that", "this", "i", "you",
  "we", "he", "she", "they", "yes", "no", "ok", "okay", "so", "well", "just", "like", "right",
  "hey", "hi", "hello", "um", "uh", "gonna", "want", "have", "has", "was", "were", "but", "if",
  // fr
  "le", "la", "les", "un", "une", "de", "du", "des", "et", "est", "sont", "en", "dans", "que",
  "qui", "si", "pour", "avec", "je", "tu", "il", "elle", "nous", "vous", "oui", "non", "bon",
  "ben", "alors", "donc", "voila", "voilà", "ouais", "peu", "cette", "ce", "ces", "jai", "j'ai",
]);

const TITLE_GREETING_OPENERS = /^((bom dia|boa tarde|boa noite|hello|hi there|hi|hey|oi|ola|olá|bonjour|salut|good morning|good afternoon)[\s,.!]*)+/i;

/** The words in a candidate that actually carry meaning. */
function titleContentWords(words) {
  return words.filter((w) => w.length > 2 && !TITLE_FILLER_WORDS.has(w.toLowerCase()));
}

/**
 * Best-effort meeting title from the transcript.
 *
 * This is the name the file gets at save time and the one shown in the history
 * list until the LLM title from `meeting_postprocess` lands a few seconds
 * later. It used to be the literal first eight words, which is how a meeting
 * ended up called "Regardez si cette Après-midi si jai un peu" — the opening of
 * a sentence is where the greetings and the hesitation live, almost never where
 * the subject is.
 *
 * So: skip the greeting, split into sentences, and pick the first one that is
 * actually ABOUT something (enough words, mostly content words). Falling back
 * to a dated generic name is better than a confident-looking fragment of
 * nonsense — the LLM title will replace it shortly either way.
 */
function inferMeetingTitle() {
  const explicit = String(meetingSession.meetingTitle || "").trim();
  if (explicit) return explicit;

  const source = String(meetingState.fullTranslationText || meetingState.fullTranscriptText || "")
    .replace(/\s+/g, " ")
    .trim();

  const dated = `Reuniao ${localMeetingStamp(meetingSession.startedAt ? new Date(meetingSession.startedAt) : new Date()).replace(/-(\d{2})-(\d{2})$/, " $1:$2")}`;
  if (!source) return dated;

  const sentences = source
    .replace(TITLE_GREETING_OPENERS, "")
    // Speaker labels ("Speaker 1:") are not part of the subject.
    .replace(/\b(speaker|locutor|interlocuteur)\s*\d+\s*:/gi, " ")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/[^\p{L}\p{N}\s:,'-]/gu, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    const words = sentence.split(/\s+/).filter(Boolean);
    if (words.length < 4) continue;
    const meaty = titleContentWords(words);
    // Both tests matter. The ratio alone accepted "Ça ensemble, si vous êtes
    // dispo" — half its words clear the filler list, but three content words
    // is still not a subject. Requiring an absolute count is what separates
    // small talk from a sentence that is about something.
    if (meaty.length < 4) continue;
    if (meaty.length / words.length < 0.5) continue;
    return words.slice(0, 10).join(" ");
  }

  // Nothing sentence-shaped qualified — try the transcript as one bag of words
  // before giving up, so a single long unpunctuated utterance still gets a name.
  const meaty = titleContentWords(sentences.join(" ").split(/\s+/).filter(Boolean));
  if (meaty.length >= 4) return meaty.slice(0, 8).join(" ");

  return dated;
}

function exportMeetingTranscript() {
  const hasMeetingContent = Boolean(
    String(meetingState.fullTranscriptText || "").trim()
    || String(meetingState.fullTranslationText || "").trim()
    || meetingState.qaLog.length
    || meetingState.cues.length
  );
  if (!hasMeetingContent) return null;

  const vaultRoot = runtimePaths.vaultRoot();
  const dir = path.join(vaultRoot, "20_Trabalho", "Reunioes");
  fs.mkdirSync(dir, { recursive: true });
  const meetingTitle = inferMeetingTitle();
  meetingSession.meetingTitle = meetingTitle;

  if (!meetingSession.transcriptFilePath) {
    const started = meetingSession.startedAt ? new Date(meetingSession.startedAt) : new Date();
    const stamp = localMeetingStamp(started);
    const titleSlug = slugify(meetingTitle) || "sem-titulo";
    meetingSession.transcriptFilePath = path.join(dir, `${stamp}-${titleSlug}.md`);
  }

  // Quality gate: assess whether the transcript is complete enough to trust the
  // summary. Restarts, low word-coverage for the elapsed time, and residual
  // non-Latin (hallucination) fraction each degrade confidence. This banner is
  // what tells the user "the summary may be missing parts" instead of pretending
  // everything was captured.
  const quality = transcriptHygiene.assessTranscriptQuality(meetingState.fullTranscriptText, {
    durationSec: meetingClock.elapsedSec(),
    forcedRestarts: captureState.forcedRestarts,
    droppedHallucinations: meetingSession.droppedHallucinations,
  });
  const health = computeMeetingHealth();
  const g2Audio = audioSourceSnapshot(g2AudioState);
  const pcAudio = audioSourceSnapshot(pcAudioState);
  meetingSession.lastQuality = quality;
  const qualityLabel = { good: "BOA", degraded: "DEGRADADA", poor: "RUIM" }[quality.quality] || "DESCONHECIDA";
  const qualityBanner = quality.quality === "good"
    ? []
    : [
        `> ⚠️ QUALIDADE DA TRANSCRIÇÃO: ${qualityLabel}`,
        ">",
        "> A transcrição pode estar incompleta. O resumo abaixo deve ser lido com cautela.",
        ...quality.warnings.map((w) => `> - ${w}`),
        "",
      ];

  const qaSection = meetingState.qaLog.length
    ? meetingState.qaLog.map((entry) => `- **${entry.time}** - Pergunta: ${entry.question}\n  Resposta: ${entry.answer}`).join("\n")
    : "Nenhuma pergunta detectada.";
  const cuesSection = meetingState.cues.length
    ? meetingState.cues
        .slice()
        .reverse()
        .map((cue) => `- **${cue.type} / ${cue.priority}** - ${cue.title}: ${cue.short}`)
        .join("\n")
    : "Nenhuma dica detectada.";

  const rawOriginalTranscript = speakerTranscriptText({ markdown: true }) || meetingState.fullTranscriptText || "(vazio)";
  const exportTranscriptCleanup = transcriptHygiene.sanitizeAcknowledgementFlood(rawOriginalTranscript);
  if (exportTranscriptCleanup.modified) {
    meetingSession.fillerSegmentsSuppressed += exportTranscriptCleanup.removed;
    meetingSession.lastSuppressionReason = "acknowledgement_flood_export_cleanup";
    logEvent({
      event: "transcript_export_sanitized",
      reason: "acknowledgement_flood",
      removed: exportTranscriptCleanup.removed,
      density: Math.round(exportTranscriptCleanup.density * 1000) / 1000,
    });
  }

  const content = [
    "---",
    `title: "${meetingTitle.replace(/"/g, '\\"')}"`,
    "domain: trabalho",
    "type: nota",
    "source: \"Meeting Assistant (Even G2)\"",
    `started_at: "${meetingSession.startedAt || ""}"`,
    `exported_at: "${new Date().toISOString()}"`,
    `language: "${meetingLanguageState.effectiveLanguage || meetingSession.language}"`,
    "tags: [reuniao, meeting-assistant]",
    `quality: "${quality.quality}"`,
    `audio_source: "${health.audioSource}"`,
    ...(meetingSession.calendarEvent ? [
      `google_calendar_event_id: "${meetingSession.calendarEvent.google_calendar_event_id || meetingSession.calendarEvent.id}"`,
      `google_calendar_link: "${meetingSession.calendarEvent.html_link || ""}"`,
      `google_meet_link: "${meetingSession.calendarEvent.conference_link || ""}"`,
      `calendar_event_date: "${meetingSession.calendarEvent.date || ""}"`,
      `calendar_event_time: "${meetingSession.calendarEvent.start_time || ""}-${meetingSession.calendarEvent.end_time || ""}"`,
    ] : []),
    "---",
    "",
    `# ${meetingTitle}`,
    "",
    ...(meetingSession.calendarEvent ? [
      "## Evento da agenda",
      "",
      `- ${meetingSession.calendarEvent.date} ${meetingSession.calendarEvent.start_time}-${meetingSession.calendarEvent.end_time}: ${meetingSession.calendarEvent.title}`,
      ...(meetingSession.calendarEvent.attendees.length
        ? [`- Participantes: ${meetingSession.calendarEvent.attendees.join(", ")}`]
        : []),
      ...(meetingSession.calendarEvent.html_link ? [`- Link: ${meetingSession.calendarEvent.html_link}`] : []),
      "",
    ] : []),
    ...(meetingSession.attachments.length ? [
      "## Arquivos de apoio",
      "",
      ...meetingSession.attachments.map((att) => `- ${att.name}${att.savedPath ? ` (${att.savedPath})` : ""} — ${att.chars} caracteres extraídos`),
      "",
    ] : []),
    ...qualityBanner,
    "## Transcrição original",
    "",
    exportTranscriptCleanup.text,
    "",
    "## Diagnostico da captura",
    "",
    `- Qualidade da transcrição: ${qualityLabel} (cobertura ~${quality.wordCoverageRatio === null ? "n/a" : Math.round(quality.wordCoverageRatio * 100) + "%"}, ${quality.words} palavras em ${quality.durationMinutes}min)`,
    `- Fonte de audio ao salvar: ${health.audioSource}`,
    `- Audio conectado ao salvar: ${health.pcm === "receiving" || health.socketUp ? "sim" : "nao"}`,
    `- Pacotes G2 recebidos: ${g2Audio.packets} (${g2Audio.bytes} bytes, descartados ${g2Audio.dropped})`,
    `- Pacotes PC recebidos: ${pcAudio.packets} (${pcAudio.bytes} bytes, descartados ${pcAudio.dropped})`,
    ...(() => {
      const ratio = audioReceivedRatio();
      if (ratio == null) return [];
      const pct = Math.round(ratio * 100);
      return [`- Áudio que chegou à transcrição: ${pct}% da reunião${pct < 90 ? " ⚠️ parte da fala nunca chegou ao provedor (veja o Pipeline → Captura)" : ""}`];
    })(),
    `- Capturador rodando: ${captureState.running ? "sim" : "nao"}`,
    `- PID capturador: ${captureState.pid || "n/a"}`,
    `- Reinicios do capturador (crash) nesta reuniao: ${Math.max(0, captureState.restarts - (meetingSession.captureRestartsAtStart || 0))} (${captureState.restarts} desde que o provider subiu)`,
    `- Restarts forçados pelo watchdog: ${captureState.forcedRestarts}`,
    `- Trechos descartados como alucinação: ${meetingSession.droppedHallucinations}`,
    `- Ultimo erro do capturador: ${captureState.lastError || "nenhum"}`,
    `- Trechos recebidos: ${meetingSession.totalChunks}`,
    `- Caracteres transcritos: ${meetingState.fullTranscriptText.length}`,
    "",
    // The provider-by-provider story of this conversation, embedded in the note
    // itself so it travels with the meeting instead of living only in a log
    // that gets rotated away. The full timeline is in the .diagnostics.json
    // sidecar written alongside this file.
    ...(() => {
      const report = safeRun(() => buildSttDiagnosticReport({ language: "pt" }), null);
      if (!report) return [];
      const lines = ["### Transcrição — o que aconteceu", "", report.headline, ""];
      for (const cause of report.causes) {
        lines.push(`- **${cause.title}**${cause.providers.length ? ` (${cause.providers.join(", ")})` : ""} — ${cause.count}x. ${cause.explain} _${cause.fix}_`);
      }
      if (!report.causes.length) lines.push("- Nenhuma falha de provedor registrada.");
      lines.push("");
      for (const entry of report.providers) {
        lines.push(`- ${entry.provider}: ${entry.sharePct}% do tempo, ${entry.connects} conexão(ões), ${entry.failures + entry.errors} falha(s), ${entry.finals} segmento(s)`);
      }
      lines.push("");
      return lines;
    })(),
    `## Tradução (${{ pt: "PT-BR", en: "EN", fr: "FR" }[meetingSession.translationLang] || "PT-BR"})`,
    "",
    meetingState.fullTranslationText
      ? (speakerTranscriptText({ translation: true }) || meetingState.fullTranslationText)
      : (meetingSession.translationEverEnabled
        ? "(vazio ou reunião já no idioma-alvo)"
        : "(tradução desativada nesta reunião)"),
    "",
    "## Perguntas e respostas (QA Copilot)",
    "",
    qaSection,
    "",
    "## AI Cues",
    "",
    cuesSection,
    "",
  ].join("\n");

  fs.writeFileSync(meetingSession.transcriptFilePath, content, "utf8");

  // Sidecar with the complete report, including the timeline. Kept out of the
  // note so the note stays readable, kept next to it so "share the diagnostic
  // for that meeting last Tuesday" resolves from the file the user already has.
  try {
    const sidecar = sttDiagnosticReportFileFor(meetingSession.transcriptFilePath);
    const report = buildSttDiagnosticReport({ language: readUiSettings().language });
    if (sidecar) fs.writeFileSync(sidecar, JSON.stringify(report, null, 2), "utf8");
  } catch (error) {
    logEvent({ event: "stt_diagnostic_sidecar_failed", message: safeError(error) });
  }

  return meetingSession.transcriptFilePath;
}

function sendAudioCommand(command) {
  const payload = JSON.stringify({ command });
  if (command === "start") lastAudioStartCommandAt = Date.now();
  for (const ws of audioCaptureSockets) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

function pulseAudioStartCommand() {
  sendAudioCommand("start");
  for (const delay of [250, 750, 1500]) {
    const timer = setTimeout(() => {
      if (meetingSession.recording) sendAudioCommand("start");
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
  }
}

// The answer on screen and the queue behind it (tools/answer_stage.js). Every
// mode's answers go through here, so the panel, the mini window and the glasses
// follow one rule: an answer being read is never replaced under the reader.
const { AnswerStage } = require("./answer_stage");
const answerStage = new AnswerStage({
  onChange: (stage) => broadcast({ type: "answer_stage", stage: { ...stage, mode: meetingSession.mode } }),
});
const answerStageTimer = setInterval(() => { if (meetingSession.recording) answerStage.tick(); }, 500);
if (typeof answerStageTimer.unref === "function") answerStageTimer.unref();

function offerQaEvent(event) {
  const isQuestion = event.type === "QUESTION";
  return answerStage.offer({
    id: event.id, sessionId: event.sessionId,
    kind: isQuestion ? "answer" : "note", noteType: event.type,
    question: event.triggerText || "",
    answer: event.suggestedResponse || event.suggestion || "",
    keyPoints: event.keyPoints || [], payload: event,
  });
}

function offerHint(hint, strategy) {
  const interviewer = strategy === "interviewer_question";
  return answerStage.offer({
    id: hint.id, sessionId: meetingSession.sessionId, strategy,
    question: interviewer ? "" : (hint.questionText || ""),
    answer: interviewer ? (hint.primaryQuestion || "") : (hint.shortAnswer || hint.standardAnswer || hint.note || ""),
    keyPoints: hint.keyPoints || [], payload: hint, latestOnly: interviewer,
  });
}

const MeetingQaEngine = require("./meeting_qa_engine");
const qaEngine = new MeetingQaEngine(
  (answer, question, sessionId) => {
    // Drop answers that resolved after the meeting was stopped/reset so a stale
    // async answer never pollutes a fresh meeting's Q&A log.
    if (sessionId !== undefined && sessionId !== meetingSession.sessionId) return;
    meetingState.qaLog.push({ time: new Date().toISOString(), question, answer });
    // `auto` keeps it out of the panel's action log: that line sits above the
    // answer being read and used to be overwritten by every new one.
    broadcast({ type: "qa", text: answer, auto: true });
  },
  // Proactive IRIS-style cue sink: typed cues generated from the live transcript
  // by the active mode. Reuses addMeetingCue so they flow to the same UI/HUD.
  (cue, sessionId) => {
    if (sessionId !== undefined && sessionId !== meetingSession.sessionId) return;
    addMeetingCue({
      id: cue.id,
      type: cue.type,
      priority: cue.priority,
      title: cue.title,
      short: cue.short,
      detail: cue.detail,
      source: cue.source || "qa_copilot",
      confidence: cue.event?.confidence,
      sources: cue.event?.sources,
      latencyMs: cue.event?.latencyMs,
      status: cue.event?.status,
      expiresAt: cue.event?.expiresAt,
      suggestedQuestion: cue.event?.suggestedQuestion,
      suggestedResponse: cue.event?.suggestedResponse,
    });
  },
  {
    config: effectiveRuntimeAi?.roles?.meetingQa ? {
      models: {
        fast: effectiveRuntimeAi.roles.meetingQa.fast || {},
        complex: effectiveRuntimeAi.roles.meetingQa.complex || {},
        glm: effectiveRuntimeAi.roles.meetingQa.glm || {},
      },
    } : undefined,
    answerQuestion: (question) => answerBrainQuestion(question, {
      project: "even g2",
      source: "meeting_auto_qa",
      label: "Meeting Auto QA",
      meetingFirst: true,
      // The Copilot's "question" is a fragment of the live transcript, so the
      // usual infer-from-the-question rule would answer in whatever language
      // the room happens to be speaking — and a short opening fragment matches
      // nothing and falls through to Portuguese. The Copilot writes to the
      // operator, not to the room, so it follows the interface language. Read
      // at call time so switching the UI language takes effect immediately.
      answerLanguage: readUiSettings().language,
    }),
    isSessionCurrent: (sessionId) => sessionId === meetingSession.sessionId,
    onEvent: (event) => {
      broadcast({ type: "qa_event", event });
      if (event.sessionId === meetingSession.sessionId) offerQaEvent(event);
    },
    startupProbe: require.main === module,
  }
);

/**
 * The shareable per-conversation diagnostic.
 *
 * Everything the journal cannot know on its own — audio source, capture health,
 * transcript quality — is folded in here, so the resulting document stands
 * alone: paste it into a chat and the reader can tell what went wrong without
 * access to this machine.
 */
function buildSttDiagnosticReport({ language = null, now = Date.now() } = {}) {
  const lang = language || readUiSettings().language;
  const pt = lang === "pt";
  const health = safeRun(() => computeMeetingHealth(), {});
  const quality = safeRun(() => transcriptHygiene.assessTranscriptQuality(meetingState.fullTranscriptText, {
    durationSec: meetingClock.elapsedSec(),
    forcedRestarts: captureState.forcedRestarts,
    droppedHallucinations: meetingSession.droppedHallucinations,
  }), null);
  const context = {
    title: meetingSession.meetingTitle || meetingSession.calendarEvent?.title || null,
    [pt ? "Modo" : "Mode"]: meetingSession.mode || "—",
    [pt ? "Idioma" : "Language"]: meetingLanguageState.effectiveLanguage || meetingSession.language || "auto",
    [pt ? "Fonte de áudio" : "Audio source"]: health.audioSource || "—",
    [pt ? "Captura rodando" : "Capture running"]: captureState.running ? (pt ? "sim" : "yes") : (pt ? "não" : "no"),
    [pt ? "Reinícios forçados da captura" : "Forced capture restarts"]: captureState.forcedRestarts || 0,
    [pt ? "Áudio que chegou à transcrição" : "Audio that reached transcription"]: (() => { const r = audioReceivedRatio(); return r == null ? "—" : `${Math.round(r * 100)}%`; })(),
    [pt ? "Qualidade da transcrição" : "Transcript quality"]: quality ? quality.quality : "—",
    [pt ? "Caracteres transcritos" : "Transcript characters"]: meetingState.fullTranscriptText.length,
    [pt ? "CA corporativa configurada" : "Corporate CA configured"]: STT_CA_FILE ? STT_CA_FILE : (pt ? "não" : "no"),
    [pt ? "Certificados do Windows" : "Windows certificates"]: SYSTEM_CA_STATUS.applied ? (pt ? `carregados em runtime (${SYSTEM_CA_STATUS.reason})` : `loaded at runtime (${SYSTEM_CA_STATUS.reason})`) : SYSTEM_CA_STATUS.reason,
  };
  // The order matters to whoever reads the report even when nothing has been
  // attempted yet — it says which engines were on the table.
  if (!sttJournal.providerOrder.length) sttJournal.providerOrder = streamingSttProviderOrder();
  return sttJournal.buildReport({ language: lang, now, context });
}

function sttDiagnosticReportFileFor(transcriptPath) {
  if (!transcriptPath) return null;
  return transcriptPath.replace(/\.md$/i, "") + ".diagnostics.json";
}

// Bounded ring of pipeline failures with timestamps. Diagnostics used to show
// only the single most recent error per subsystem, which is useless for
// answering "why did the transcript go wrong three minutes ago".
const pipelineErrors = [];
function recordPipelineError(scope, message) {
  pipelineErrors.unshift({ at: new Date().toISOString(), scope, message: String(message || "").slice(0, 300) });
  pipelineErrors.length = Math.min(pipelineErrors.length, 25);
}

// What the pipeline view counts as the Copilot producing something.
const COPILOT_OUTPUT_TYPES = new Set(["qa", "live_hint", "cue"]);

function broadcast(message) {
  if (COPILOT_OUTPUT_TYPES.has(message?.type) && !message.reset && (message.text || message.hint || message.cue)) {
    pipelineMonitor.record({ event: "copilot_output", type: message.type, strategy: message.strategy || undefined });
  }
  const payload = JSON.stringify(message);
  for (const client of meetingClients) {
    if (client.readyState === 1 /* OPEN */) {
      client.send(payload);
    }
  }
}

// --- Interview Mode (Interview Copilot) --------------------------------------
// Dedicated live-interview engine. Consumes transcript events asynchronously
// (see the fire-and-forget hooks in handleStreamingFinalText and
// broadcastStreamingPartial); its failures never reach the transcript path.
const InterviewCopilot = require("./interview_copilot");
const interviewCopilot = new InterviewCopilot({
  root: runtimePaths.vaultRoot(),
  generateText,
  config: effectiveRuntimeAi ? {
    models: {
      primary: effectiveRuntimeAi.roles.interviewPrimary,
      secondary: effectiveRuntimeAi.roles.interviewSecondary,
      tertiary: effectiveRuntimeAi.roles.interviewTertiary,
    },
  } : undefined,
  isSessionCurrent: (sessionId) => sessionId === meetingSession.sessionId,
  onHint: (hint, sessionId) => {
    if (sessionId !== undefined && sessionId !== meetingSession.sessionId) return;
    interviewState.lastHint = hint;
    interviewState.lastHintAt = Date.now();
    // Pre-render the G2 body here (shared renderer) so the Even Hub app can
    // display it without duplicating any layout logic — the app just pushes
    // these strings into the G2 text containers.
    const g2 = interviewHintG2Payload(hint);
    broadcast({ type: "interview_hint", hint, g2 });
    broadcast({ type: "live_hint", strategy: "candidate_answer", hint, g2 });
    offerHint(hint, "candidate_answer");
  },
});
const interviewState = { lastHint: null, lastHintAt: 0 };
interviewCopilot.loadPackFromDisk();

// Meetings, actions and captured conversations are committed to the vault's
// git history on their own (content folders only, never source code).
const vaultAutosaver = vaultAutosave.createScheduler({
  root: runtimePaths.vaultRoot(),
  log: logEvent,
  isRecording: () => meetingSession.recording,
});

// Spots an interview being run in Normal Conversation and proposes a mode.
const interviewDetector = new InterviewDetector();

const interviewerHints = new InterviewerHints({
  root: runtimePaths.vaultRoot(),
  generateText,
  isSessionCurrent: (sessionId) => sessionId === meetingSession.sessionId,
  onHint: (hint, sessionId) => {
    if (sessionId !== undefined && sessionId !== meetingSession.sessionId) return;
    interviewerState.lastHint = hint;
    interviewerState.lastHintAt = Date.now();
    broadcast({
      type: "live_hint",
      strategy: "interviewer_question",
      hint,
      g2: interviewerHintG2Payload(hint),
    });
    offerHint(hint, "interviewer_question");
  },
});
const interviewerState = { lastHint: null, lastHintAt: 0 };

// Live Product Case: one in-memory case per provider. The snapshot goes to
// .tmp/live-case (gitignored, outside the vault) so a crash does not lose the
// session; nothing about it reaches the vault unless the user exports it.
const liveProductCase = new LiveProductCase({
  // GLM has no balance and the case model call is optional: skip it outright.
  generateText: (system, user, opts) => generateText(system, user, { ...opts, skipGlm: true }),
  persistDir: path.join(runtimePaths.PROJECT_ROOT, ".tmp", "live-case"),
  // A small curated pack, read locally. Missing is fine: the mode says so.
  career: new CareerEvidence({
    file: process.env.EVEN_BRAIN_CAREER_PACK || runtimePaths.vaultPath("99_Config", "career-evidence.json"),
  }),
  log: logEvent,
});
liveProductCase.onChange((state) => {
  broadcast({
    type: "live_case",
    revision: state.revision,
    status: state.status,
    submode: state.submode,
    displayText: state.displayText,
  });
});

const LIVE_CASE_ACTIONS = {
  next: () => liveProductCase.next(),
  hint: () => liveProductCase.hint(),
  feedback: () => liveProductCase.feedback(),
  reveal: () => liveProductCase.reveal(),
  end: () => ({ ok: true, state: liveProductCase.end() }),
  reset: () => ({ ok: true, state: liveProductCase.reset() }),
  pause: () => ({ ok: true, state: liveProductCase.pause() }),
  resume: () => {
    const state = liveProductCase.resume();
    if (state.status === "active") return { ok: true, state };
    return liveProductCase.isPermitted()
      ? { ok: false, error: "not_active", state }
      : { ok: false, error: "consent_required", message: "Permission was revoked. Start a new session and confirm it again.", state };
  },
  revoke: () => ({ ok: true, state: liveProductCase.revokeConsent() }),
  "career/back": () => liveProductCase.backToCase(),
};

// Routes under /v1/live-case. Returns true when it answered.
async function handleLiveCaseRoute(req, res, url) {
  const route = url.pathname.slice("/v1/live-case".length).replace(/^\/+/, "");
  if (req.method === "GET" && (route === "" || route === "state")) {
    sendJson(res, 200, {
      ok: true,
      modeActive: getMode(meetingSession.mode).assistanceStrategy === "live_product_case",
      recording: meetingSession.recording,
      listening: liveProductCase.isAcceptingSpeech() && meetingSession.recording
        && getMode(meetingSession.mode).assistanceStrategy === "live_product_case",
      scenarios: listLiveCaseScenarios(),
      state: liveProductCase.snapshot(),
    });
    return true;
  }
  if (req.method === "GET" && route === "ui") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    res.end(fs.readFileSync(path.join(__dirname, "live_case_workspace.html")));
    return true;
  }
  if (req.method === "GET" && route === "export.md") {
    res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
    res.end(liveProductCase.exportMarkdown());
    return true;
  }
  if (req.method !== "POST") return false;
  let body = {};
  try { body = JSON.parse((await readBody(req, 256 * 1024)) || "{}"); } catch {
    sendJson(res, 400, { ok: false, error: "invalid_json" });
    return true;
  }
  let result;
  if (route === "start") {
    result = liveProductCase.start({
      submode: String(body.submode || "practice"),
      caseId: body.caseId ? String(body.caseId) : null,
      title: body.title ? String(body.title).slice(0, 120) : null,
      consent: { aiAllowed: body.consent?.aiAllowed === true, recordingAllowed: body.consent?.recordingAllowed === true },
    });
    logEvent({ event: "live_case_start", submode: body.submode || "practice", caseId: body.caseId || null, ok: result.ok, error: result.error || null });
  } else if (route === "input") {
    const role = ["interviewer", "candidate", "unknown"].includes(body.role) ? body.role : "unknown";
    result = liveProductCase.input({ text: String(body.text || "").slice(0, 4000), role, source: "typed" });
  } else if (route === "fact") {
    result = liveProductCase.setFact({ key: String(body.key || ""), value: body.value, unit: body.unit });
  } else if (route === "fact/confirm") {
    result = liveProductCase.confirmFact(String(body.id || ""));
  } else if (route === "fact/reject") {
    result = liveProductCase.rejectFact(String(body.id || ""));
  } else if (route === "career") {
    result = liveProductCase.askCareer(String(body.question || "").slice(0, 600));
  } else if (route === "career/select") {
    result = liveProductCase.selectStory(String(body.id || ""));
  } else if (route === "import") {
    result = liveProductCase.importTranscript(String(body.text || "").slice(0, 200000));
  } else if (route === "analyse") {
    result = await liveProductCase.analyse({ question: String(body.question || "").slice(0, 400) });
    logEvent({ event: "live_case_analyse", ok: result.ok, error: result.error || null, latencyMs: result.analysis?.latencyMs ?? null });
  } else if (route === "export") {
    // Only on an explicit request: a dated note under 20_Trabalho/Live Product Case.
    const state = liveProductCase.snapshot();
    if (state.status === "idle") { sendJson(res, 409, { ok: false, error: "no_case" }); return true; }
    const dir = runtimePaths.vaultPath("20_Trabalho", "Live Product Case");
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    const file = path.join(dir, `${stamp}-${String(state.caseId || "case").replace(/[^a-z0-9_-]/gi, "")}.md`);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, liveProductCase.exportMarkdown(), "utf8");
    result = { ok: true, file: path.relative(runtimePaths.vaultRoot(), file).replace(/\\/g, "/") };
  } else if (LIVE_CASE_ACTIONS[route]) {
    result = LIVE_CASE_ACTIONS[route]();
  } else {
    return false;
  }
  sendJson(res, result.ok ? 200 : (result.error === "not_active" || result.error === "consent_required" ? 409 : 400), {
    ...result,
    state: result.state || liveProductCase.snapshot(),
  });
  return true;
}

// Shared-renderer G2 body for a hint (key points first, then opening). Used for
// both the WS broadcast to the app and the simulator/HTTP pull context.
function interviewHintG2Payload(hint) {
  const width = interviewCopilot.config.g2.text_width;
  const rendered = g2DisplayCore.renderInterviewHintBody({
    shortAnswer: hint.shortAnswer, keyPoints: hint.keyPoints, note: hint.note || "",
  }, width);
  return {
    body: rendered.body,
    footer: hint.sourceType === "prep_notes" ? "Prep Notes" : "",
    width,
    ttlMs: INTERVIEW_HINT_G2_TTL_MS,
  };
}

function interviewerHintG2Payload(hint) {
  const width = interviewerHints.config.g2.text_width;
  const rendered = g2DisplayCore.renderInterviewerHintBody(hint, width);
  return {
    body: rendered.body,
    footer: hint.sourceRefs?.length ? "Candidate context" : "Live answer",
    width,
    ttlMs: INTERVIEW_HINT_G2_TTL_MS,
  };
}

// Compact hint payload for the G2 display context. Hints stay on the glasses
// for a bounded window, then the live transcript view returns.
const INTERVIEW_HINT_G2_TTL_MS = Number(process.env.G2_INTERVIEW_HINT_TTL_MS || 45000);
function interviewG2Context() {
  const mode = getMode(meetingSession.mode);
  if (!["candidate_answer", "interviewer_question"].includes(mode.assistanceStrategy)) {
    return { interviewActive: false, liveHintsActive: false };
  }
  const isInterviewer = mode.assistanceStrategy === "interviewer_question";
  // The same answer the panel shows, for as long as it is being read.
  const shown = answerStage.current?.strategy === mode.assistanceStrategy ? answerStage.current : null;
  const fresh = shown && (!answerStage.finished() || Date.now() - shown.shownAt <= INTERVIEW_HINT_G2_TTL_MS);
  const hint = fresh ? shown.payload : null;
  return {
    interviewActive: true,
    liveHintsActive: true,
    liveHintStrategy: mode.assistanceStrategy,
    interviewG2Width: isInterviewer ? interviewerHints.config.g2.text_width : interviewCopilot.config.g2.text_width,
    interviewHint: hint ? {
      id: hint.id,
      questionTopic: hint.questionText || hint.previousQuestion || "",
      shortAnswer: isInterviewer ? hint.primaryQuestion : hint.shortAnswer,
      keyPoints: isInterviewer
        ? (hint.optionalFollowUp ? [`Follow-up: ${hint.optionalFollowUp}`] : [])
        : hint.keyPoints,
      note: hint.note || hint.reason || "",
      sourceType: hint.sourceType,
    } : null,
  };
}

function appendBrainInteraction(label, question, answer) {
  if (process.env.G2_TEST_DISABLE_INTERACTION_LOG === "1") return;
  // Fire-and-forget on the async fs thread pool: this writes to the
  // OneDrive-backed vault, which can stall for seconds. It must never block
  // the event loop nor sit between "answer ready" and "HTTP response".
  const chatFile = runtimePaths.vaultPath("00_Inbox", "rag_chat_interactions.md");
  const header = `## ${label} - ${new Date().toISOString()}\n`;
  const entry = `- **Usuario**: ${question}\n- **Even Brain**: ${answer}\n\n`;
  fs.promises.mkdir(path.dirname(chatFile), { recursive: true })
    .then(() => fs.promises.appendFile(chatFile, header + entry, "utf8"))
    .catch(() => {});
}

function citationCount(answer) {
  const text = String(answer || "");
  if (text.includes("Fontes:")) {
    return text.split("Fontes:")[1].split("\n").filter((line) => line.trim().startsWith("-")).length;
  }
  return text.includes("Fontes (NotebookLM") ? 1 : 0;
}

// Q&A LAYER 1: answer from the CURRENT meeting transcript first. During the
// 2026-07-06 test, a wearer question went straight to the Vault/general-AI path
// and never consulted the live meeting — so "what deadline did they agree?"
// couldn't be answered from what was just said. When a meeting is live (or just
// ended with a transcript), route the question through the transcript first.
// Returns a structured result, or null to fall through to the Vault path.
async function answerFromMeetingTranscript(question, options = {}) {
  const transcript = String(meetingState.fullTranscriptText || "").trim();
  // Only while a meeting is actively recording. (A normal stop calls
  // resetMeetingSession() which clears fullTranscriptText, so there is no
  // "just-ended" transcript to consult anyway — gating on recording keeps this
  // from shadowing legitimate Vault answers once the meeting is over.)
  if (!meetingSession.recording || transcript.length < 40) return null;
  if (!getApiKey("glm") && !getApiKey("anthropic") && !getApiKey("openai") && !getApiKey("gemini")) return null;

  // Intent: "recent" questions (just/agora/acabou de / just said/agreed) look at
  // the tail; broader meeting questions get a larger window.
  const recent = /\b(just|agora|acabou de|acabaram de|disse|mencionou|falou|said|agreed|mentioned|prazo|deadline|último|ultima|ultimo)\b/i.test(question);
  const windowChars = recent ? 2500 : 9000;
  const context = transcript.slice(-windowChars);

  const system = "Voce responde a uma pergunta sobre a REUNIAO ATUAL usando SOMENTE a transcricao fornecida. "
    + "Responda de forma direta e curta (1-3 linhas), no idioma da pergunta. "
    + "Se a transcricao NAO contiver a resposta, responda EXATAMENTE com o token NEEDS_BROADER_SEARCH e nada mais.";
  const user = `Transcricao da reuniao (trecho ${recent ? "recente" : "amplo"}):\n${context}\n\nPergunta: ${question}`;

  let answer;
  try {
    answer = await withHardTimeout(generateText(system, user, { maxTokens: 220, temperature: 0.2 }), 20000, "meeting qa");
  } catch (e) {
    return null; // fall back to Vault path
  }
  const clean = String(answer || "").trim();
  // Fall back to the Vault path on the explicit token OR any natural-language
  // "not in the transcript" non-answer, so a model that ignores the token
  // contract can't shadow a legitimate Vault answer.
  const nonAnswer = /NEEDS_BROADER_SEARCH|n[ãa]o (sei|informa|cont[ée]m|h[áa]|foi (dito|mencionad)|est[áa] (na|no) transcri)|not (in|mentioned|available|found|present)|no information|sem informa|transcri[çc][ãa]o n[ãa]o/i;
  if (!clean || nonAnswer.test(clean)) return null;
  return {
    ok: true,
    answer: clean,
    response: clean,
    shortAnswer: clean.split("\n")[0].slice(0, 180),
    sourceType: "meeting",
    sources: [{ title: meetingSession.meetingTitle || "Reunião atual", origin: "meeting" }],
    latencyMs: {},
    fallbackUsed: false,
    error: null,
    citations: 1,
    origin: "meeting",
  };
}

async function answerBrainQuestion(question, options = {}) {
  const cleanQuestion = String(question || "").trim();
  if (!cleanQuestion) {
    return {
      ok: false, reason: "empty_question", answer: "Nao ouvi uma pergunta clara.",
      response: "Nao ouvi uma pergunta clara.", shortAnswer: "Nao ouvi uma pergunta clara.",
      sourceType: "none", sources: [], latencyMs: {}, fallbackUsed: false, error: "empty_question",
      origin: "system", citations: 0,
    };
  }

  let learned = null;
  if (isLearningOrCorrection(cleanQuestion)) {
    learned = rememberUserFact(cleanQuestion, { source: options.source || "chat", project: options.project || "" });
  }

  // Deterministic routes share the same structured shape as the knowledge path
  // so /v1/brain/search consumers can always rely on sourceType/shortAnswer.
  const deterministic = (finalAnswer, sourceType, tStart) => ({
    ok: true,
    answer: finalAnswer,
    response: finalAnswer,
    shortAnswer: String(finalAnswer || "").split("\n")[0].slice(0, 180),
    sourceType,
    sources: [],
    latencyMs: { total: Date.now() - tStart },
    fallbackUsed: false,
    error: null,
    citations: 0,
    origin: sourceType,
    intent: sourceType,
    chain: [{ step: "deterministic_state", ms: Date.now() - tStart, source: sourceType }],
  });

  const personAnswer = answerPersonQuestion(cleanQuestion);
  if (personAnswer) {
    const tStart = Date.now();
    const finalAnswer = learned ? `Aprendi a correcao.\n\n${personAnswer.answer}` : personAnswer.answer;
    appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, finalAnswer);
    const result = deterministic(finalAnswer, "person", tStart);
    result.shortAnswer = personAnswer.shortAnswer;
    result.sources = personAnswer.sources;
    result.citations = personAnswer.sources.length;
    result.origin = "vault";
    result.intent = "person";
    result.chain = [{ step: "canonical_person_lookup", ms: Date.now() - tStart, source: "vault" }];
    return result;
  }

  // Health before workout: "como dormi depois do treino" is about sleep. The
  // answer is built from the local Apple Health summary and deliberately NOT
  // appended to the brain interaction log — health data stays off the vault.
  if (healthAnswer.isHealthQuery(cleanQuestion)) {
    const tStart = Date.now();
    let summary = null;
    try { summary = healthService().summary(); } catch { summary = null; }
    const health = healthAnswer.answerHealthQuestion(cleanQuestion, summary);
    if (health) {
      const result = deterministic(health.answer, "health", tStart);
      result.shortAnswer = String(health.shortAnswer || "").slice(0, 180);
      result.origin = "health";
      result.chain = [{ step: "health_summary", ms: Date.now() - tStart, source: "health", topics: health.topics }];
      return result;
    }
  }

  if (isWorkoutQuery(cleanQuestion)) {
    const tStart = Date.now();
    const answer = answerWorkoutQuestion(cleanQuestion, { project: options.project });
    const finalAnswer = learned ? `Aprendi a correcao.\n\n${answer}` : answer;
    appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, finalAnswer);
    return deterministic(finalAnswer, "workout", tStart);
  }

  if (isCalendarQuery(cleanQuestion)) {
    const tStart = Date.now();
    const answer = answerCalendarQuestion(cleanQuestion);
    const finalAnswer = learned ? `Aprendi a correcao.\n\n${answer}` : answer;
    appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, finalAnswer);
    return deterministic(finalAnswer, "calendar", tStart);
  }

  // Only explicit inventory/status requests use the deterministic work-item
  // listing. Conceptual questions (for example ExampleRisk/Checkout) must continue
  // to the Vault RAG path, which reads the retrieved files and synthesizes an
  // answer instead of returning "Found N relevant work items".
  if (isBusinessWorkQuery(cleanQuestion) && isExplicitWorkItemListing(cleanQuestion)) {
    const tStart = Date.now();
    const work = businessWorkspaceTools.unifiedWorkSearch(cleanQuestion, { mode: options.mode || "auto" });
    if (work.sources.length || /\b(jira|confluence|decision|decisao|requirement|requisito|todoist)\b/i.test(cleanQuestion)) {
      const finalAnswer = learned ? `Aprendi a correcao.\n\n${work.answer}` : work.answer;
      appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, finalAnswer);
      const result = deterministic(finalAnswer, "work", tStart);
      result.sources = work.sources;
      result.citations = work.sources.length;
      result.routing = work.routing;
      result.shortAnswer = work.shortAnswer || result.shortAnswer;
      return result;
    }
  }

  if (options.local || cleanQuestion.toLowerCase().startsWith("local:") || cleanQuestion.toLowerCase().includes("local search")) {
    const tStart = Date.now();
    const cleanQuery = cleanQuestion.replace(/^local:\s*/i, "").trim();
    const matches = await queryLocalOmnisearch(cleanQuery);
    if (!matches || matches.length === 0) {
      const answer = learned
        ? `Aprendi isso para as proximas conversas.\n\nNenhum resultado local encontrado no cofre para: "${cleanQuery}"`
        : `Nenhum resultado local encontrado no cofre para: "${cleanQuery}"`;
      appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, answer);
      return deterministic(answer, learned ? "memory" : "vault", tStart);
    }

    const formattedLines = [`Resultados locais para "${cleanQuery}":`];
    matches.slice(0, 3).forEach((item, idx) => {
      const extract = item.matches && item.matches.length > 0
        ? item.matches[0].match.replace(/<[^>]*>/g, "").trim()
        : "";
      formattedLines.push(`${idx + 1}. [${item.basename}]`);
      if (extract) formattedLines.push(`   "...${extract.slice(0, 100)}..."`);
    });
    const answer = formattedLines.join("\n");
    appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, answer);
    const result = deterministic(answer, "vault", tStart);
    result.citations = Math.min(3, matches.length);
    return result;
  }

  // Q&A LAYER 1: the current meeting transcript takes priority over the Vault
  // when a meeting is live/just-ended, unless the user explicitly asked to learn
  // a fact (handled below via `learned`).
  if (!learned && options.meetingFirst !== false) {
    const meetingAnswer = await answerFromMeetingTranscript(cleanQuestion, options);
    if (meetingAnswer) {
      appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, meetingAnswer.answer);
      return meetingAnswer;
    }
  }

  let enrichedQuestion = cleanQuestion;
  const memoryContext = recentMemoryContext();
  if (memoryContext) {
    // Keep transport context available to the answer layer while marking the
    // actual query explicitly. knowledge_vault strips everything before the
    // final "Nova pergunta:" for lexical ranking, so memory cannot dilute a
    // specific Vault lookup (as it previously did for ExampleRisk).
    // Framed as background, explicitly not as material to report.
    //
    // These are corrections the user typed months ago ("errado, meu treino
    // amanha eh treino B, amanha eh terca feira"). Handed to a model under a
    // bare heading, they read as facts worth volunteering — so a question the
    // model could not answer came back as something about Treino B, which is
    // exactly what the user saw on the glasses. They are context for
    // disambiguation, and silence about them is the correct default.
    enrichedQuestion = `Contexto de fundo sobre o usuario (NAO mencione, NAO relate e NAO responda sobre estes itens a menos que a pergunta seja diretamente sobre eles; alguns podem estar desatualizados):\n${memoryContext}\n\nNova pergunta: ${enrichedQuestion}`;
  }
  if (Array.isArray(options.history) && options.history.length > 0) {
    const historyText = options.history.slice(-4).map((h) => `${h.role === "user" ? "Usuario" : "Even Brain"}: ${h.text}`).join("\n");
    enrichedQuestion = `Contexto da conversa anterior:\n${historyText}\n\nNova pergunta: ${enrichedQuestion}`;
  }

  const t0 = Date.now();
  let detailed = null;
  if (learned) {
    detailed = {
      answer: "Aprendi isso para as proximas conversas.",
      shortAnswer: "Aprendi isso para as proximas conversas.",
      sourceType: "memory",
      sources: [],
      latencyMs: {},
      fallbackUsed: false,
    };
  } else {
    detailed = await withHardTimeout(
      answerKnowledgeQuestionDetailed(enrichedQuestion, {
        project: options.project,
        answerLanguage: options.answerLanguage,
      }),
      Number(readVoiceSettings().search_timeout_ms || 28000),
      "brain search"
    );
  }
  const answer = detailed.answer;
  detailed.latencyMs.total = detailed.latencyMs.total ?? (Date.now() - t0);
  logEvent({ event: "brain_search", sourceType: detailed.sourceType, latencyMs: detailed.latencyMs, fallbackUsed: detailed.fallbackUsed });
  appendBrainInteraction(options.label || "Interacao Even Brain", cleanQuestion, answer);
  return {
    ok: true,
    answer: answer || "Nenhuma resposta obtida.",
    response: answer || "Nenhuma resposta obtida.",
    shortAnswer: detailed.shortAnswer || null,
    sourceType: learned ? "memory" : (detailed.sourceType || "none"),
    sources: detailed.sources || [],
    latencyMs: detailed.latencyMs || {},
    fallbackUsed: detailed.fallbackUsed === true,
    error: null,
    citations: citationCount(answer),
    origin: learned ? "memory" : (String(answer || "").includes("NotebookLM") ? "notebooklm" : "vault"),
    intent: learned ? "learning" : "knowledge",
    queryId: detailed.queryId || null,
    chain: detailed.chain || [],
    budget: detailed.budget || null,
    deep: detailed.deep === true,
  };
}

async function answerStreamSearch(question, options = {}) {
  const cleanQuestion = String(question || "").trim();
  if (!cleanQuestion) {
    return { ok: false, reason: "empty_question", response: "Nao ouvi uma pergunta clara." };
  }

  const result = await answerBrainQuestion(cleanQuestion, {
    project: options.project || "even g2",
    source: options.source || "g2_voice",
    label: "Interacao G2 Voice Search",
  });

  return {
    ok: result.ok !== false,
    question: cleanQuestion,
    response: result.response || result.answer || "Nenhuma resposta obtida.",
    shortAnswer: result.shortAnswer || null,
    sourceType: result.sourceType || null,
    origin: result.origin || "vault",
    reason: result.reason || null,
    sources: result.sources || [],
    citations: result.citations || 0,
    latencyMs: result.latencyMs || {},
    fallbackUsed: result.fallbackUsed === true,
    chain: result.chain || [],
  };
}

async function handleStreamBrainSearch(payload) {
  try {
    const result = await answerStreamSearch(payload.question, { project: payload.project });
    broadcast({
      type: "completions_query",
      question: result.question || payload.question || "",
      response: result.response,
      shortAnswer: result.shortAnswer || null,
      sourceType: result.sourceType || null,
      origin: result.origin || "vault",
      ok: result.ok !== false,
      reason: result.reason || null,
      sources: result.sources || [],
      citations: result.citations || 0,
      latencyMs: result.latencyMs || {},
      fallbackUsed: result.fallbackUsed === true,
    });
  } catch (error) {
    broadcast({
      type: "completions_query",
      response: `Erro na pesquisa: ${safeError(error)}`,
      origin: "error",
      ok: false,
    });
  }
}

const voiceSearchRequests = new Map();

function rememberVoiceSearchResult(requestId, result) {
  if (!requestId) return;
  voiceSearchRequests.set(requestId, { state: "complete", result, updatedAt: Date.now() });
  while (voiceSearchRequests.size > 100) {
    voiceSearchRequests.delete(voiceSearchRequests.keys().next().value);
  }
}

function broadcastVoiceSearch(payload, data) {
  const message = { type: "completions_query", requestId: payload.requestId || null, ...data };
  broadcast(message);
  return message;
}

const VOICE_SEARCH_SOURCE_ORDER = Object.freeze([
  "direct:people/workouts/calendar",
  "current_or_recent_meeting",
  "obsidian_vault_with_chatgpt_claude_ingestion",
  "notebooklm_when_project_and_budget_allow",
  "general_ai_fallback",
]);

function pcmPeakAmplitude(buffer) {
  let peak = 0;
  for (let offset = 0; offset + 1 < buffer.length; offset += 2) peak = Math.max(peak, Math.abs(buffer.readInt16LE(offset)));
  return peak;
}

function normalizeVoiceSearchPcm(buffer) {
  const meanBefore = pcmMeanAmplitude(buffer);
  const peakBefore = pcmPeakAmplitude(buffer);
  const gain = meanBefore >= SILENCE_AMPLITUDE_THRESHOLD && meanBefore < 700
    ? Math.min(4, Math.max(1, 900 / Math.max(1, meanBefore)))
    : 1;
  if (gain <= 1.05) return { buffer, meanBefore, peakBefore, gain: 1, peakAfter: peakBefore };
  const normalized = Buffer.allocUnsafe(buffer.length);
  let peakAfter = 0;
  for (let offset = 0; offset + 1 < buffer.length; offset += 2) {
    const sample = Math.max(-32768, Math.min(32767, Math.round(buffer.readInt16LE(offset) * gain)));
    normalized.writeInt16LE(sample, offset);
    peakAfter = Math.max(peakAfter, Math.abs(sample));
  }
  return { buffer: normalized, meanBefore, peakBefore, gain: Number(gain.toFixed(2)), peakAfter };
}

async function handleStreamSearchAudio(payload) {
  const requestId = String(payload.requestId || "").trim();
  if (requestId) {
    const previous = voiceSearchRequests.get(requestId);
    if (previous?.state === "complete" && previous.result) {
      broadcast(previous.result);
      return;
    }
    if (previous?.state === "pending") {
      broadcastVoiceSearch(payload, { response: "Pesquisa já recebida; processando...", origin: "voice", ok: true, phase: "accepted" });
      return;
    }
    voiceSearchRequests.set(requestId, { state: "pending", updatedAt: Date.now() });
  }
  try {
    const pcmBase64 = String(payload.audioBase64 || "");
    const sampleRate = Math.max(8000, Math.min(48000, Number(payload.sampleRate || 16000)));
    const pcmBuffer = Buffer.from(pcmBase64, "base64");
    if (pcmBuffer.length < 1600) {
      const message = broadcastVoiceSearch(payload, { response: "Nao ouvi audio suficiente para pesquisar.", origin: "voice", ok: false, phase: "error" });
      rememberVoiceSearchResult(requestId, message);
      return;
    }
    if (pcmBuffer.length > 1024 * 1024) {
      const message = broadcastVoiceSearch(payload, { response: "Audio de pesquisa muito longo. Tente uma pergunta curta.", origin: "voice", ok: false, phase: "error" });
      rememberVoiceSearchResult(requestId, message);
      return;
    }
    if (isSilentPcm(pcmBuffer)) {
      const message = broadcastVoiceSearch(payload, { response: "Audio silencioso. Tente falar novamente.", origin: "voice", ok: false, phase: "error" });
      rememberVoiceSearchResult(requestId, message);
      return;
    }

    const normalizedAudio = normalizeVoiceSearchPcm(pcmBuffer);
    const audioDiagnostics = {
      source: "g2_glasses",
      bytes: pcmBuffer.length,
      durationMs: Math.round(pcmBuffer.length / (sampleRate * 2) * 1000),
      sampleRate,
      meanAmplitude: Math.round(normalizedAudio.meanBefore),
      peakAmplitude: normalizedAudio.peakBefore,
      gainApplied: normalizedAudio.gain,
      sttLanguage: ["pt", "en", "fr"].includes(String(payload.language || "")) ? payload.language : "auto",
    };
    logEvent({ event: "g2_voice_search_audio", requestId, ...audioDiagnostics });
    broadcastVoiceSearch(payload, { response: "Transcrevendo pesquisa por voz...", origin: "voice", ok: true, phase: "transcribing", audioDiagnostics, searchOrder: VOICE_SEARCH_SOURCE_ORDER });
    const text = await transcribeAudio(pcmToWav(normalizedAudio.buffer, sampleRate), { language: audioDiagnostics.sttLanguage, purpose: "g2_voice_search" });
    const question = String(text || "").trim();
    if (!question) {
      const message = broadcastVoiceSearch(payload, { response: "Nao consegui transcrever a pergunta.", origin: "voice", ok: false, phase: "error" });
      rememberVoiceSearchResult(requestId, message);
      return;
    }
    // A fragment is worse than nothing. Only an empty transcript was refused,
    // so a query clipped to "quais sao as" reached the model, which — having no
    // real question — answered from the nearest thing in its prompt. Saying "I
    // only caught X" hands the turn back instead of inventing a subject.
    if (!isAnswerableQuery(question)) {
      const message = broadcastVoiceSearch(payload, {
        question,
        response: `So ouvi "${question}". Toque e pergunte de novo.`,
        origin: "voice",
        ok: false,
        reason: "query_too_short",
        phase: "error",
        audioDiagnostics,
      });
      logEvent({ event: "g2_voice_search_rejected", requestId, question, reason: "query_too_short" });
      rememberVoiceSearchResult(requestId, message);
      return;
    }

    logEvent({ event: "g2_voice_search_transcript", requestId, question, provider: meetingSession.sttProvider, model: meetingSession.sttModel });
    broadcastVoiceSearch(payload, { question, response: `Entendi: ${question}\nPesquisando...`, origin: "voice", ok: true, phase: "searching", audioDiagnostics, searchOrder: VOICE_SEARCH_SOURCE_ORDER });
    // Looked up BEFORE recording, so a question never links to itself.
    const priorAsks = relatedSearches(question);
    const result = await answerStreamSearch(question, { project: payload.project || "even g2" });
    rememberSearchInHistory({ ...result, question, surface: "display" });
    const message = broadcastVoiceSearch(payload, {
      question,
      response: result.response,
      shortAnswer: result.shortAnswer || null,
      sourceType: result.sourceType || null,
      origin: result.origin || "vault",
      ok: result.ok !== false,
      sources: result.sources || [],
      citations: result.citations || 0,
      latencyMs: result.latencyMs || {},
      fallbackUsed: result.fallbackUsed === true,
      chain: result.chain || [],
      searchOrder: VOICE_SEARCH_SOURCE_ORDER,
      audioDiagnostics,
      // "You asked something like this before" — the earlier questions and what
      // they were answered with, so a subject can be followed across weeks
      // instead of being re-answered from scratch every time.
      relatedAsks: priorAsks,
      phase: "complete",
    });
    logEvent({ event: "g2_voice_search_complete", requestId, question, sourceType: result.sourceType, fallbackUsed: result.fallbackUsed === true, chain: result.chain || [], audioDiagnostics });
    rememberVoiceSearchResult(requestId, message);
  } catch (error) {
    const message = broadcastVoiceSearch(payload, {
      response: `Erro na pesquisa por voz: ${safeError(error)}`,
      origin: "error",
      ok: false,
      phase: "error",
    });
    rememberVoiceSearchResult(requestId, message);
  }
}

// Whisper-family STT models hallucinate filler phrases ("Thank you for
// watching" in many languages, a YouTube-training-data artifact) when fed
// near-silent audio. Mean absolute Int16 amplitude is a cheap proxy for
// "is there actual speech here" — skip the STT call entirely below this.
const SILENCE_AMPLITUDE_THRESHOLD = Number(process.env.G2_MEETING_SILENCE_THRESHOLD || "20");

function pcmMeanAmplitude(buffer) {
  const sampleCount = Math.floor(buffer.length / 2);
  if (sampleCount === 0) return 0;
  let sum = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    sum += Math.abs(buffer.readInt16LE(i * 2));
  }
  return sum / sampleCount;
}

function isSilentPcm(buffer, threshold = SILENCE_AMPLITUDE_THRESHOLD) {
  return pcmMeanAmplitude(buffer) < threshold;
}

function pcmToWav(pcmBuffer, sampleRate = 16000) {
  const wavHeader = Buffer.alloc(44);
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const subChunk2Size = pcmBuffer.length;
  const chunkSize = 36 + subChunk2Size;

  wavHeader.write("RIFF", 0);
  wavHeader.writeUInt32LE(chunkSize, 4);
  wavHeader.write("WAVE", 8);
  wavHeader.write("fmt ", 12);
  wavHeader.writeUInt32LE(16, 16);
  wavHeader.writeUInt16LE(1, 20);
  wavHeader.writeUInt16LE(numChannels, 22);
  wavHeader.writeUInt32LE(sampleRate, 24);
  wavHeader.writeUInt32LE(byteRate, 28);
  wavHeader.writeUInt16LE(blockAlign, 32);
  wavHeader.writeUInt16LE(bitsPerSample, 34);
  wavHeader.write("data", 36);
  wavHeader.writeUInt32LE(subChunk2Size, 40);

  return Buffer.concat([wavHeader, pcmBuffer]);
}

function buildWhisperMultipart(wavBuffer, model, language) {
  const boundary = `----WebKitFormBoundary${Math.random().toString(36).substring(2)}`;
  const cleanLang = language && language !== "auto" && language !== "multi"
    ? meetingLanguageModel.normalizeLanguageCode(language)
    : null;

  const parts = [
    `--${boundary}\r\n`,
    `Content-Disposition: form-data; name="model"\r\n\r\n`,
    `${model}\r\n`,
  ];
  if (cleanLang) {
    parts.push(
      `--${boundary}\r\n`,
      `Content-Disposition: form-data; name="language"\r\n\r\n`,
      `${cleanLang}\r\n`,
    );
  }
  parts.push(
    `--${boundary}\r\n`,
    `Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n`,
    `Content-Type: audio/wav\r\n\r\n`,
  );
  const footerPart = `\r\n--${boundary}--\r\n`;
  const bodyBuffer = Buffer.concat([
    Buffer.from(parts.join("")),
    wavBuffer,
    Buffer.from(footerPart),
  ]);
  return { boundary, bodyBuffer };
}

function whisperRequest(hostname, apiPath, apiKey, wavBuffer, model, language) {
  const { boundary, bodyBuffer } = buildWhisperMultipart(wavBuffer, model, language);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname,
      port: 443,
      path: apiPath,
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": bodyBuffer.length,
      },
      timeout: 20000,
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            const parsed = JSON.parse(data);
            resolve(parsed.text || parsed.transcript || "");
          } catch (e) { reject(e); }
        } else {
          let safeMessage = data;
          try {
            const parsed = JSON.parse(data);
            safeMessage = parsed.error?.message || parsed.message || data;
          } catch {}
          const error = new Error(`STT HTTP ${res.statusCode}: ${safeMessage}`);
          error.statusCode = res.statusCode;
          error.rawBody = data;
          reject(error);
        }
      });
    });
    req.on("error", reject);
    // The `timeout: 20000` option above only fires this event — without an
    // explicit handler the socket idles and the request never aborts.
    req.on("timeout", () => req.destroy(new Error("STT socket timeout (20s)")));
    req.write(bodyBuffer);
    req.end();
  });
}

// On some corporate networks api.groq.com is intercepted by a security
// proxy (e.g. Netskope), so every call fails the same way. Once that
// happens, stop wasting a failed round-trip on every 3-second chunk for a
// while instead of retrying forever within the same session.
let groqUnavailableUntil = 0;
const GROQ_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const OPENAI_TRANSCRIBE_MODELS = (process.env.OPENAI_TRANSCRIBE_MODEL || process.env.G2_OPENAI_TRANSCRIBE_MODEL || "gpt-4o-transcribe,gpt-4o-mini-transcribe,whisper-1")
  .split(",")
  .map((model) => model.trim())
  .filter(Boolean);

const STREAMING_STT_ENABLED = process.env.G2_STREAMING_STT !== "0";
// 7 s was tight on a TLS-inspecting corporate network, where the extra
// handshake with the middlebox pushes an otherwise healthy dial past the
// deadline: the log for one meeting shows 13 "soniox connect timeout after
// 7000ms" that were the network being slow, not the provider being down.
// Losing the preferred provider to an impatient stopwatch is the worst reason
// to lose it.
const STREAMING_STT_CONNECT_TIMEOUT_MS = Number(process.env.G2_STREAMING_STT_CONNECT_TIMEOUT_MS || 12000);
const STREAMING_STT_SONIOX_FLUSH_MS = Number(process.env.G2_STREAMING_STT_SONIOX_FLUSH_MS || 220);
const STREAMING_STT_STALL_MS = Number(process.env.G2_STREAMING_STT_STALL_MS || 20000);
// How much MEASURED speech must go unanswered before the watchdog may fire.
// Raised from 6 s to 10 s: a provider is entitled to a long pause inside a
// sentence, and demoting it costs a reconnect gap that is worse than the wait.
const STREAMING_STT_STALL_MIN_AUDIO_BYTES = Number(process.env.G2_STREAMING_STT_STALL_MIN_AUDIO_BYTES || 16000 * 2 * 10);
// Extra patience for the provider we actually want to be on.
//
// Demoting the FIRST choice is a strictly worse trade than demoting a fallback:
// it costs a reconnect gap AND lands us on a weaker engine, and the ladder then
// has to climb all the way back. The preferred provider therefore gets a longer
// rope before the stall watchdog is allowed to give up on it. This is what
// "stay on Soniox longer" means in code — the other tunables above just stop it
// being dropped for the wrong reasons.
const STREAMING_STT_PREFERRED_STALL_FACTOR = Number(process.env.G2_STREAMING_STT_PREFERRED_STALL_FACTOR || 2);
// Measured speech after which a provider that has never returned any text at all
// is declared dead (see streamingSttStaleReason).
const STREAMING_STT_FIRST_TEXT_MIN_SPEECH_BYTES = Number(process.env.G2_STREAMING_STT_FIRST_TEXT_MIN_SPEECH_BYTES || 16000 * 2 * 15);
const STREAMING_STT_RECOVERY_MS = Number(process.env.G2_STREAMING_STT_RECOVERY_MS || 60000);
// The first retry when NOTHING is transcribing. See scheduleStreamingSttRecovery:
// a probe that might disturb a working stream deserves patience, dead air does
// not. Short enough that the ladder is walked again while the speaker is still
// on their first sentence.
const STREAMING_STT_DEAD_AIR_RECOVERY_MS = Number(process.env.G2_STREAMING_STT_DEAD_AIR_RECOVERY_MS || 1500);
// Cooldown for a connect timeout suffered before anything has connected this
// session. See noteSttProviderFailure: a cold-network timeout must not park the
// whole ladder. Long enough not to spin, short enough that the warm retry lands
// while the speaker is still on their first sentence.
const STREAMING_STT_COLD_START_COOLDOWN_MS = Number(process.env.G2_STREAMING_STT_COLD_START_COOLDOWN_MS || 2000);
// Ceiling for the exponential backoff applied to repeated recovery attempts. A
// flat 60 s meant a provider that is down for the whole meeting was probed ~40
// times, and (before the shadow probe below) each probe cost the live stream.
const STREAMING_STT_RECOVERY_MAX_MS = Number(process.env.G2_STREAMING_STT_RECOVERY_MAX_MS || 300000);
// Corporate networks that terminate TLS re-sign every certificate with a
// private root Node.js has never heard of, and every provider then fails at
// once with "self-signed certificate in certificate chain". Pointing this at
// the corporate root PEM fixes all three providers together. Opt-in and
// explicit — certificate verification itself is never disabled.
const STT_CA_FILE = String(process.env.G2_STT_CA_FILE || "").trim();
const DEEPGRAM_STREAMING_MODEL = process.env.DEEPGRAM_STT_MODEL || process.env.G2_DEEPGRAM_STT_MODEL || "nova-3";
const SONIOX_STREAMING_MODEL = process.env.SONIOX_STT_MODEL || process.env.G2_SONIOX_STT_MODEL || "stt-rt-v5";
const OPENAI_REALTIME_TRANSCRIBE_MODEL = process.env.OPENAI_REALTIME_TRANSCRIBE_MODEL || process.env.G2_OPENAI_REALTIME_TRANSCRIBE_MODEL || "gpt-realtime-whisper";
const OPENAI_REALTIME_TRANSCRIBE_DELAY = process.env.OPENAI_REALTIME_TRANSCRIBE_DELAY || process.env.G2_OPENAI_REALTIME_TRANSCRIBE_DELAY || "minimal";
const OPENAI_REALTIME_SAMPLE_RATE = 24000;
// An OpenAI realtime transcription session with `turn_detection: null` makes
// each commit its own transcription item. Committing on a short timer therefore
// asks a Whisper-class model to decode isolated fragments — and a fragment that
// short carries no context, so the model returns its most plausible guess in
// any language it knows. That is exactly where "如何", "Tunguvela" and
// "surtout Yeah" came from: not a bad model, a bad question.
//
// Commits are now driven by the voice gate: one commit per utterance, with a
// ceiling so a monologue still streams instead of waiting for a pause.
const OPENAI_REALTIME_MAX_COMMIT_MS = Number(process.env.G2_OPENAI_REALTIME_MAX_COMMIT_MS || 15000);
// The API's own floor: a commit carrying less than 100 ms of audio is an error,
// not a short sentence. This is a hard guard, not a tuning knob — a real but
// very short utterance must still be committed, never dropped.
const OPENAI_REALTIME_MIN_COMMIT_BYTES = Math.ceil(OPENAI_REALTIME_SAMPLE_RATE * 2 * 0.1);
// Meeting captions favour stable recognition and diarization over the most
// aggressive possible endpoint latency. Soniox documents that maximum latency
// adjustment can reduce recognition and diarization accuracy. Keep that mode
// available as an explicit opt-in, but use their balanced real-time starting
// point by default.
const SONIOX_LOW_LATENCY = process.env.G2_SONIOX_LOW_LATENCY === "1";
// Speaker diarization is OPT-IN. Soniox documents that asking for speaker labels
// costs recognition accuracy, and with a single mono/far-field mic it mostly
// produced "unidentified person" on every line while garbling the words. A
// faithful transcript of WHAT was said beats a wrong guess about WHO said it.
// Turn it on with G2_SONIOX_DIARIZATION=1 when a good multi-mic setup is used.
const SONIOX_ENABLE_DIARIZATION = process.env.G2_SONIOX_DIARIZATION === "1";
// Deepgram had been left on `diarize=true` when Soniox was switched off. Every
// meeting that fell back to Deepgram came out as "Pessoa 1 / Pessoa 2" (2026-09-23:
// 30 labels; 2026-09-28: 73; Soniox-only 2026-09-24: 0) — generic labels on a
// mono mic+loopback mix that name nobody. Same opt-in rule as Soniox now.
const DEEPGRAM_ENABLE_DIARIZATION = process.env.G2_DEEPGRAM_DIARIZATION === "1";
// Language identification is only meaningful when the meeting language is
// "auto" (multi). With a pinned language it just gives the model licence to
// drift into other languages, which is how whole sentences of Hungarian /
// Turkish / Cyrillic ended up in a Portuguese transcript. Forced off with
// G2_SONIOX_LANGUAGE_ID=0.
const SONIOX_LANGUAGE_ID_ALLOWED = process.env.G2_SONIOX_LANGUAGE_ID !== "0";
const SONIOX_MAX_NON_FINAL_TOKENS_DURATION_MS = Number(process.env.G2_SONIOX_MAX_NON_FINAL_TOKENS_DURATION_MS || (SONIOX_LOW_LATENCY ? 500 : 0));
const SONIOX_MAX_ENDPOINT_DELAY_MS = Number(process.env.G2_SONIOX_MAX_ENDPOINT_DELAY_MS || (SONIOX_LOW_LATENCY ? 500 : 1500));
const SONIOX_ENDPOINT_LATENCY_ADJUSTMENT_LEVEL = Number(process.env.G2_SONIOX_ENDPOINT_LATENCY_ADJUSTMENT_LEVEL || (SONIOX_LOW_LATENCY ? 3 : 2));
const SONIOX_ENDPOINT_SENSITIVITY = Number(process.env.G2_SONIOX_ENDPOINT_SENSITIVITY || (SONIOX_LOW_LATENCY ? 0.7 : 0.3));
const streamingSttState = {
  enabled: STREAMING_STT_ENABLED,
  status: STREAMING_STT_ENABLED ? "idle" : "disabled",
  provider: "none",
  model: null,
  sessionId: null,
  ws: null,
  connectedAt: null,
  // Has any provider connected since this meeting started? A connect timeout
  // before the first success is evidence about a cold network path, not about
  // the provider, and is judged far more leniently. Reset on every start.
  everConnectedThisSession: false,
  lastError: null,
  lastTranscriptAt: null,
  lastPartial: "",
  lastPartialRawSpeaker: null,
  lastPartialAt: null,
  lastMessageAt: null,
  lastAudioSentAt: null,
  audioBytesSent: 0,
  // Maps the provider's audio clock onto the VAD's stream clock. See
  // recordStreamClockAnchor().
  clockAnchors: [],
  // Speech, tracked apart from total bytes on purpose. The voice gate keeps the
  // socket warm by sending a 20 ms block of digital silence every 5 s, which
  // moves `lastAudioSentAt`/`audioBytesSent` even when nobody is talking. The
  // stall watchdog used those two, so every quiet stretch of a meeting read as
  // "audio is flowing and the provider has returned nothing" and demoted a
  // perfectly healthy provider — the churn between the three engines, in one
  // line. Only real speech may arm the watchdog.
  speechBytesSent: 0,
  lastSpeechSentAt: null,
  finalChunks: 0,
  reconnects: 0,
  fallbackReason: null,
  fallbackCause: null,
  sonioxFinalBuffer: "",
  sonioxFinalSpeakerGroups: [],
  sonioxFlushTimer: null,
  openaiRealtimePartial: "",
  openaiRealtimeAudioBytesSinceCommit: 0,
  openaiRealtimeLastCommitAt: 0,
  // Provider-clock bounds of the audio sitting in the uncommitted buffer, so a
  // realtime final can be judged against the audio it actually came from
  // instead of against "whatever is arriving now".
  openaiRealtimeUtteranceStartMs: null,
  openaiRealtimeUtteranceEndMs: null,
  // FIFO of committed-but-not-yet-transcribed utterance windows. Items complete
  // in commit order, so the head is the window the next `completed` belongs to.
  openaiRealtimePendingWindows: [],
  keepAliveTimer: null,
  recoveryTimer: null,
  // Wall-clock deadline of recoveryTimer, so a later request can tell whether it
  // wants to act sooner than the armed one. See scheduleStreamingSttRecovery.
  recoveryDueAt: 0,
  recoveryAttempts: 0,
  lastRecoveryAt: null,
  rolloverTimer: null,
  rollovers: 0,
  // Set while a shadow probe is dialling a preferred provider. The live socket
  // keeps running throughout; only a probe that actually opens replaces it.
  probing: null,
  // Bumped every time the live connection's identity changes — a fresh adopt
  // or a teardown. A probe captures this before dialling and checks it is
  // unchanged before adopting, so a probe that resolves after some OTHER
  // reconnect already replaced the incumbent cannot clobber that newer
  // connection with a stale one. See probeForPreferredStreamingProvider().
  epoch: 0,
};
const meetingSpeakerRegistry = new SpeakerRegistry();
const meetingSpeakerStabilizer = new SpeakerTurnStabilizer();

/**
 * Per-conversation diagnostic journal (§ shareable diagnostics).
 *
 * The live status endpoint says what is true right now; by the time anyone
 * looks at a bad meeting the provider has already reconnected and every gauge
 * reads green. This keeps the history so the question "why did it keep
 * switching between the three engines?" has an answer after the fact.
 */
const sttJournal = new SttSessionJournal();

/**
 * Per-provider cooldowns.
 *
 * Deepgram answering 402 does not stop answering 402 because we reconnected,
 * yet the ladder retried it on every recovery cycle and paid a full connect
 * timeout of dead air each time. A classified failure now parks the provider
 * for a while — long for "no credit"/"bad key", short and exponential for
 * timeouts and dropped sockets.
 */
const sttProviderCooldowns = new Map();

function sttCooldownState(provider) {
  const key = String(provider || "unknown");
  if (!sttProviderCooldowns.has(key)) sttProviderCooldowns.set(key, { until: 0, strikes: 0, cause: null, message: null });
  return sttProviderCooldowns.get(key);
}

function sttCooldownRemainingMs(provider, now = Date.now()) {
  return Math.max(0, sttCooldownState(provider).until - now);
}

function noteSttProviderFailure(provider, message, now = Date.now()) {
  const state = sttCooldownState(provider);
  const cause = sttJournalModule.classifyProviderFailure(message);
  let base = sttJournalModule.cooldownForFailure(message);
  // A connect timeout before ANYTHING has connected this session is evidence
  // about the network, not about the provider.
  //
  // This machine sits behind a TLS-inspecting middlebox, so the first dial of a
  // session pays an extra handshake and regularly overruns the deadline — for
  // all three providers at once. Parking each of them for 30 s on that evidence
  // is what turned a slow start into a two-minute one: the ladder timed out
  // three times (47 s), then every provider was parked, so the retry had
  // nothing left to try and had to wait the cooldowns out. The very next dial
  // usually connects in about a second, because by then the path is warm.
  //
  // Once a provider has connected in this session, a timeout means what it
  // always meant and keeps its full cooldown.
  if (cause === "connect_timeout" && !streamingSttState.everConnectedThisSession) {
    base = Math.min(base, STREAMING_STT_COLD_START_COOLDOWN_MS);
  }
  // A permanent fault does not get worse by waiting, so it takes its full
  // cooldown immediately. A transient one doubles per consecutive strike, which
  // is what keeps a flapping provider from monopolising the recovery slot.
  state.strikes = state.cause === cause ? state.strikes + 1 : 1;
  const grown = sttJournalModule.isPermanentFailure(message)
    ? base
    : Math.min(STREAMING_STT_RECOVERY_MAX_MS, base * Math.pow(2, Math.min(4, state.strikes - 1)));
  state.until = now + grown;
  state.cause = cause;
  state.message = String(message || "").slice(0, 300);
  sttJournal.record("provider_cooldown", { now, provider, message, cooldownMs: grown });
  logEvent({ event: "streaming_stt_cooldown", provider, cause, cooldownMs: grown, strikes: state.strikes });
  return grown;
}

function clearSttProviderCooldown(provider) {
  const state = sttCooldownState(provider);
  state.until = 0;
  state.strikes = 0;
  state.cause = null;
  state.message = null;
}

function sttCooldownSnapshot(now = Date.now()) {
  const out = {};
  for (const [provider, state] of sttProviderCooldowns) {
    const remainingMs = Math.max(0, state.until - now);
    if (!remainingMs && !state.cause) continue;
    out[provider] = { remainingMs, cause: state.cause, message: state.message, strikes: state.strikes };
  }
  return out;
}

/**
 * Extra socket options for every streaming provider connection.
 *
 * Only ever ADDS trust (a corporate root CA); it never turns verification off.
 * Read per connection rather than cached so swapping the PEM does not require a
 * provider restart.
 */
function sttSocketTlsOptions() {
  if (!STT_CA_FILE) return {};
  try {
    // `ca` REPLACES the default trust store rather than adding to it, so the
    // corporate root must be handed over together with the public roots.
    // Without this, configuring the CA to fix a proxied provider would break
    // every provider that is not behind the proxy.
    return { ca: [...tls.rootCertificates, fs.readFileSync(STT_CA_FILE, "utf8")] };
  } catch (error) {
    logEvent({ event: "streaming_stt_ca_unreadable", file: STT_CA_FILE, message: safeError(error) });
    return {};
  }
}

function speakerTranscriptText({ translation = false, markdown = false } = {}) {
  const segments = translation ? meetingState.translationSpeakerSegments : meetingState.speakerSegments;
  return formatSpeakerSegments(segments, { markdown, language: readUiSettings().language });
}

function normalizeSttLanguage(language) {
  // When user selects a language (not "auto"), use ONLY that language.
  // No detection, no multi-language guessing. This prevents Whisper from
  // hallucinating in other scripts (CJK, Cyrillic, Arabic, etc).
  const clean = String(language || "auto").toLowerCase().trim();
  if (!clean || clean === "auto") return "multi";
  // Only accept languages from the dropdown: pt, en, fr
  if (clean === "pt" || clean === "português" || clean === "portuguese") return "pt";
  if (clean === "en" || clean === "english" || clean === "inglés") return "en";
  if (clean === "fr" || clean === "french" || clean === "francés") return "fr";
  // Safety: if user somehow sets an unknown language, stay in multi but warn
  console.warn(`[STT] Unknown language "${language}" requested; using multi-language mode`);
  return "multi";
}

function streamingSttProviderOrder() {
  const configured = process.env.G2_STREAMING_STT_PROVIDERS || process.env.G2_STREAMING_STT_PRIMARY || "";
  const raw = configured
    ? configured.split(",")
    // Soniox is the known-good real-time path for this Even Brain setup.
    // Deepgram remains the immediate fallback when Soniox cannot stream.
    : ["soniox", "deepgram", "openai-realtime"];
  const seen = new Set();
  const normalized = raw
    .map((item) => String(item || "").trim().toLowerCase())
    .map((item) => item === "openai_realtime" || item === "realtime-openai" ? "openai-realtime" : item)
    .filter((item) => ["deepgram", "openai-realtime", "soniox"].includes(item))
    .filter((item) => {
      if (seen.has(item)) return false;
      seen.add(item);
      return true;
    });
  // OpenAI is always the last streaming resort. Even if an old environment
  // variable lists it first, Soniox/Deepgram must get priority on every start
  // and on every automatic recovery attempt.
  return [
    ...normalized.filter((item) => item !== "openai-realtime"),
    ...normalized.filter((item) => item === "openai-realtime"),
  ];
}

function sttProviderApiKeyName(provider) {
  return provider === "openai-realtime" ? "openai" : provider;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function buildSonioxStartConfig(apiKey, model, language) {
  const config = {
    // No api_key here: Soniox refuses keys in the first message from
    // 2027-01-15. The key travels as an Authorization header on connect.
    model,
    audio_format: "pcm_s16le",
    sample_rate: 16000,
    num_channels: 1,
    enable_speaker_diarization: SONIOX_ENABLE_DIARIZATION,
    // Only let the model pick a language when the user actually asked for
    // auto-detect. Pinned pt/en/fr => no drifting into other languages.
    enable_language_identification: SONIOX_LANGUAGE_ID_ALLOWED && language === "multi",
    enable_endpoint_detection: true,
    max_endpoint_delay_ms: clampNumber(SONIOX_MAX_ENDPOINT_DELAY_MS, 500, 3000, 500),
    endpoint_sensitivity: clampNumber(SONIOX_ENDPOINT_SENSITIVITY, -1, 1, 0.7),
    endpoint_latency_adjustment_level: clampNumber(SONIOX_ENDPOINT_LATENCY_ADJUSTMENT_LEVEL, 0, 3, 3),
    // Hints come from the ONE allowlist, never from a literal here. They bias
    // the model toward en/fr/pt but do not constrain it — Soniox can and does
    // still return other languages on unintelligible audio, which is why the
    // VAD gate upstream and the language gate in transcript_hygiene.js are the
    // actual guarantees. This is defence in depth, not the defence.
    language_hints: language === transcriptionConfig.MULTI_LANGUAGE_SENTINEL
      ? transcriptionConfig.providerLanguageHints("soniox")
      : [language],
  };
  if (SONIOX_MAX_NON_FINAL_TOKENS_DURATION_MS > 0) {
    config.max_non_final_tokens_duration_ms = Math.max(200, Math.round(SONIOX_MAX_NON_FINAL_TOKENS_DURATION_MS));
  }
  // The user's glossary and the people they meet, so "Atlas" stops coming out
  // as "if Xbox" (stt_vocabulary.js). If Soniox ever refuses it, the session
  // is retried without it for the rest of this process — see the in-band
  // error handler.
  if (!sonioxContextDisabled) {
    try {
      const context = sttVocabulary.currentSonioxContext();
      if (context) config.context = context;
    } catch { /* a session without vocabulary is still a session */ }
  }
  return config;
}

let sonioxContextDisabled = false;

function buildOpenAiRealtimeSessionUpdate(model, language) {
  const cleanLang = language && language !== "multi" && language !== "auto"
    ? meetingLanguageModel.normalizeLanguageCode(language)
    : null;

  const transcription = {
    model,
    delay: OPENAI_REALTIME_TRANSCRIBE_DELAY,
  };
  if (cleanLang) {
    transcription.language = cleanLang;
  }
  return {
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: {
            type: "audio/pcm",
            rate: OPENAI_REALTIME_SAMPLE_RATE,
          },
          transcription,
          turn_detection: null,
        },
      },
    },
  };
}

function pcm16MonoResample(buffer, fromRate = 16000, toRate = 24000) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return Buffer.alloc(0);
  if (fromRate === toRate) return buffer;
  const inputSamples = Math.floor(buffer.length / 2);
  if (inputSamples <= 0) return Buffer.alloc(0);
  const outputSamples = Math.max(1, Math.round(inputSamples * toRate / fromRate));
  const output = Buffer.alloc(outputSamples * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outputSamples; i += 1) {
    const sourceIndex = i * ratio;
    const leftIndex = Math.min(inputSamples - 1, Math.floor(sourceIndex));
    const rightIndex = Math.min(inputSamples - 1, leftIndex + 1);
    const frac = sourceIndex - leftIndex;
    const left = buffer.readInt16LE(leftIndex * 2);
    const right = buffer.readInt16LE(rightIndex * 2);
    const sample = Math.max(-32768, Math.min(32767, Math.round(left + (right - left) * frac)));
    output.writeInt16LE(sample, i * 2);
  }
  return output;
}

function parseDeepgramStreamingMessage(payload) {
  if (!payload || payload.type !== "Results") return null;
  const alternative = payload.channel?.alternatives?.[0] || {};
  const transcript = String(alternative.transcript || "").trim();
  if (!transcript) return null;
  return {
    text: transcript,
    final: payload.is_final === true || payload.speech_final === true,
    speechFinal: payload.speech_final === true,
    confidence: alternative.confidence ?? null,
    detectedLanguage: payload.channel?.detected_language || payload.metadata?.detected_language || null,
    speakerGroups: groupTokensBySpeaker(
      (Array.isArray(alternative.words) ? alternative.words : []).map((word) => ({
        ...word,
        text: word.punctuated_word || word.word || "",
        is_final: true,
      })),
    ),
  };
}

function appendSonioxFinalTokens(payload, state = streamingSttState) {
  const tokens = Array.isArray(payload?.tokens) ? payload.tokens : [];
  const finalText = tokens
    .filter((token) => token && token.is_final === true && String(token.text || "") !== "<end>")
    .map((token) => String(token.text || ""))
    .join("");
  if (finalText) state.sonioxFinalBuffer += finalText;
  const groups = groupTokensBySpeaker(tokens, { spacing: "verbatim" });
  if (!Array.isArray(state.sonioxFinalSpeakerGroups)) state.sonioxFinalSpeakerGroups = [];
  for (const group of groups) {
    const last = state.sonioxFinalSpeakerGroups[state.sonioxFinalSpeakerGroups.length - 1];
    if (last && String(last.rawSpeaker) === String(group.rawSpeaker)) {
      const concatenate = group.joinToPrevious && !/[.!?;:]$/.test(last.text);
      last.text = concatenate ? `${last.text}${group.text}` : appendTranscriptPart(last.text, group.text);
      if (group.endMs != null) last.endMs = group.endMs;
      if (Number.isFinite(Number(group.confidence))) {
        const previousCount = Number(last.confidenceCount || 0);
        const incomingCount = Number(group.confidenceCount || 1);
        last.confidenceSum = Number(last.confidenceSum || 0) + Number(group.confidence) * incomingCount;
        last.confidenceCount = previousCount + incomingCount;
        last.confidence = last.confidenceSum / last.confidenceCount;
      }
    } else {
      state.sonioxFinalSpeakerGroups.push({ ...group });
    }
  }
  const nonFinalText = tokens
    .filter((token) => token && token.is_final !== true && String(token.text || "") !== "<end>")
    .map((token) => String(token.text || ""))
    .join("");
  const partialGroups = groupTokensBySpeaker(
    tokens.filter((token) => token && token.is_final !== true),
    { finalOnly: false, spacing: "verbatim" },
  );
  return {
    finalText,
    partialText: nonFinalText,
    partialGroups,
    finished: payload?.finished === true,
    error: payload?.error_message || null,
    detectedLanguage: tokens.filter((token) => token?.is_final === true).map((token) => token?.language || token?.language_code).filter(Boolean).pop()
      || tokens.map((token) => token?.language || token?.language_code).filter(Boolean).pop() || null,
    confidence: (() => {
      const values = tokens.filter((token) => token?.is_final === true).map((token) => Number(token?.confidence)).filter(Number.isFinite);
      return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    })(),
  };
}

function popSonioxFinalBuffer(state = streamingSttState) {
  const text = String(state.sonioxFinalBuffer || "").replace(/\s+/g, " ").trim();
  state.sonioxFinalBuffer = "";
  state.sonioxFinalSpeakerGroups = [];
  return text;
}

function popSonioxFinalSpeakerGroups(state = streamingSttState) {
  const fallbackText = String(state.sonioxFinalBuffer || "").replace(/\s+/g, " ").trim();
  const groups = Array.isArray(state.sonioxFinalSpeakerGroups)
    ? state.sonioxFinalSpeakerGroups.map((group) => ({ ...group }))
    : [];
  state.sonioxFinalBuffer = "";
  state.sonioxFinalSpeakerGroups = [];
  if (groups.length) return groups;
  return fallbackText ? [{ rawSpeaker: null, text: fallbackText, startMs: null, endMs: null }] : [];
}

function flushSonioxFinalSegments(state = streamingSttState) {
  const groups = popSonioxFinalSpeakerGroups(state);
  for (const group of groups) {
    handleStreamingFinalText(group.text, {
      ...group,
      detectedLanguage: state.lastDetectedLanguage,
      confidence: Number.isFinite(Number(group.confidence)) ? Number(group.confidence) : state.lastLanguageConfidence,
    });
  }
  return groups.length;
}

function sttStreamingStatus() {
  return {
    enabled: streamingSttState.enabled,
    status: streamingSttState.status,
    provider: streamingSttState.provider,
    model: streamingSttState.model,
    connectedAt: streamingSttState.connectedAt,
    lastError: streamingSttState.lastError,
    lastTranscriptAt: streamingSttState.lastTranscriptAt,
    lastPartial: streamingSttState.lastPartial || null,
    lastPartialAt: streamingSttState.lastPartialAt,
    // How far the recognised text trails the audio already sent (ms), and a
    // smoothed version. This is the delay the user feels between speaking and
    // seeing the words.
    textLagMs: Number.isFinite(streamingSttState.textLagMs) ? streamingSttState.textLagMs : null,
    textLagAvgMs: Number.isFinite(streamingSttState.textLagAvgMs) ? Math.round(streamingSttState.textLagAvgMs) : null,
    lastMessageAt: streamingSttState.lastMessageAt,
    lastAudioSentAt: streamingSttState.lastAudioSentAt,
    audioBytesSent: streamingSttState.audioBytesSent,
    speechBytesSent: streamingSttState.speechBytesSent,
    lastSpeechSentAt: streamingSttState.lastSpeechSentAt,
    finalChunks: streamingSttState.finalChunks,
    reconnects: streamingSttState.reconnects,
    fallbackReason: streamingSttState.fallbackReason,
    fallbackCause: streamingSttState.fallbackCause,
    providerOrder: streamingSttProviderOrder(),
    recoveryAttempts: streamingSttState.recoveryAttempts,
    lastRecoveryAt: streamingSttState.lastRecoveryAt,
    recoveryScheduled: Boolean(streamingSttState.recoveryTimer),
    probing: streamingSttState.probing,
    cooldowns: sttCooldownSnapshot(),
  };
}

function isPreferredStreamingProvider(provider) {
  const preferred = streamingSttProviderOrder().filter((item) => item !== "openai-realtime");
  return preferred.includes(provider);
}

function clearStreamingSttRecovery() {
  if (!streamingSttState.recoveryTimer) return;
  clearTimeout(streamingSttState.recoveryTimer);
  streamingSttState.recoveryTimer = null;
  streamingSttState.recoveryDueAt = 0;
}

/**
 * Schedule the next attempt to get back onto a preferred provider.
 *
 * The delay grows with consecutive attempts. It used to be a flat 60 s, so a
 * provider that was down for an entire meeting was probed roughly once a
 * minute for the whole hour — and, before the probe became non-destructive,
 * every one of those probes tore down the stream that was actually working.
 */
/**
 * How long to wait before the next attempt to get a provider back.
 *
 * Pure so it can be tested against the timeline that motivated it.
 *
 * @param deadAir  true when NO provider is currently transcribing
 * @param attempt  consecutive recovery attempts already made
 * @param explicit caller-supplied delay, which always wins
 */
function streamingRecoveryDelayMs(deadAir, attempt = 0, explicit = null) {
  const steps = Math.max(0, Number(attempt) || 0);
  if (explicit != null) {
    // An explicit delay is a deadline someone else computed (the soonest
    // cooldown expiry, say). Respect it, but never let the old 5 s floor push
    // a dead stream further out than the caller asked for.
    return deadAir ? Math.max(STREAMING_STT_DEAD_AIR_RECOVERY_MS, explicit) : Math.max(5000, explicit);
  }
  if (deadAir) {
    // Fast at first, doubling, and never slower than the patient cadence it
    // grows into — so a provider down for a whole meeting settles at one probe
    // a minute instead of being hammered.
    return Math.max(
      STREAMING_STT_DEAD_AIR_RECOVERY_MS,
      Math.min(STREAMING_STT_RECOVERY_MS, STREAMING_STT_DEAD_AIR_RECOVERY_MS * Math.pow(2, Math.min(6, steps))),
    );
  }
  return Math.max(5000, Math.min(STREAMING_STT_RECOVERY_MAX_MS, STREAMING_STT_RECOVERY_MS * Math.pow(2, Math.min(4, steps))));
}

function scheduleStreamingSttRecovery(reason = "fallback", delayMs = null) {
  if (!STREAMING_STT_ENABLED || !meetingSession.recording) return false;
  const attempt = Math.max(0, streamingSttState.recoveryAttempts);
  // An armed timer used to make this a no-op, and that single line cost more
  // speech than any other in the file.
  //
  // Adopting a non-preferred provider arms an UPGRADE probe (60 s, then 120 s)
  // — correct, because a stream is live and the probe can only disturb it.
  // When that stream then dies seconds later, the close handler asks for the
  // 1.5 s dead-air retry and used to be turned away, because a timer already
  // existed. The meeting then waited out the full upgrade delay with nothing
  // connected at all.
  //
  // Measured on 2026-09-14 11:31, a real 29-minute meeting: two windows of
  // 118.4 s and 115.3 s, 13.7% of the session spent in total silence. The same
  // shape appears three times on 2026-09-11 (117.8 s, 120.0 s, 119.2 s).
  //
  // So the timer is preemptible: a request that wants to act SOONER than the
  // armed one replaces it. A request that wants to wait longer is still
  // ignored, so a healthy stream cannot be probed into the ground, and the
  // backoff still grows because recoveryAttempts is untouched here.
  const deadAirNow = streamingSttState.status !== "live";
  const wanted = streamingRecoveryDelayMs(deadAirNow, attempt, delayMs);
  if (streamingSttState.recoveryTimer) {
    const remaining = Math.max(0, (streamingSttState.recoveryDueAt || 0) - Date.now());
    if (wanted >= remaining) return false;
    clearStreamingSttRecovery();
    sttJournal.record("provider_recovery_preempted", {
      reason,
      remainingMs: Math.round(remaining),
      cooldownMs: wanted,
    });
  }
  // Two completely different situations shared one delay, and the patient one
  // won.
  //
  // When a provider IS live, the next attempt is a shadow probe trying to
  // UPGRADE a working stream. Waiting a minute is right: the probe can only
  // disturb something that is already doing its job.
  //
  // When nothing is live there is no stream to protect and every second is
  // speech going into the void. A meeting on 2026-09-09 lost its first 130
  // seconds exactly this way: three providers timed out serially (47 s), and
  // then the ladder sat out a full 60-second cooldown before trying again. The
  // user talked for over two minutes into a recorder that was not recording.
  const delay = wanted;
  sttJournal.record("provider_recovery_scheduled", { reason, attempt: attempt + 1, cooldownMs: delay });
  streamingSttState.recoveryDueAt = Date.now() + delay;
  streamingSttState.recoveryTimer = setTimeout(() => {
    streamingSttState.recoveryTimer = null;
    streamingSttState.recoveryDueAt = 0;
    if (!meetingSession.recording) return;
    streamingSttState.recoveryAttempts += 1;
    streamingSttState.lastRecoveryAt = new Date().toISOString();
    logEvent({ event: "streaming_stt_preferred_recovery", reason, attempt: streamingSttState.recoveryAttempts });
    // A live stream is never sacrificed for a probe: if one is up, the upgrade
    // runs on its own socket and swaps in only once it is actually open.
    const upgrade = streamingSttState.status === "live"
      ? probeForPreferredStreamingProvider()
      : startStreamingSttForMeeting({ recovery: true });
    upgrade.catch((error) => {
      streamingSttState.lastError = safeError(error);
      scheduleStreamingSttRecovery("recovery-error");
    });
  }, delay);
  if (typeof streamingSttState.recoveryTimer.unref === "function") streamingSttState.recoveryTimer.unref();
  return true;
}

/**
 * Try to upgrade a working-but-not-preferred stream, without interrupting it.
 *
 * `startStreamingSttForMeeting` begins by calling `finishStreamingState`, which
 * closes the current socket before the first dial. That is correct when nothing
 * is running and catastrophic when something is: it guaranteed a multi-second
 * hole in the transcript on every recovery tick, for a provider that might well
 * refuse the connection anyway. Here the candidate is dialled on its own
 * socket; the incumbent is only retired once the replacement is live.
 */
async function probeForPreferredStreamingProvider() {
  if (!STREAMING_STT_ENABLED || !meetingSession.recording) return false;
  if (streamingSttState.probing) return false;
  // The user chose this provider by hand: do not "upgrade" away from it.
  if (streamingSttState.manualPin && streamingSttState.manualPin === streamingSttState.provider) return false;
  if (streamingSttState.status !== "live") return false;

  // Snapshot which "live connection" this probe is trying to improve on. If a
  // rollover or a from-scratch reconnect (finishStreamingState / adopt) runs
  // while this probe is still awaiting its socket, the incumbent it was
  // probing against no longer exists — session id and `status === "live"`
  // both stay true across that swap, so those checks alone do not catch it.
  // Without the epoch check, a stale probe resolving late would tear down the
  // FRESH connection and install itself in its place: the transcript gap the
  // probe design exists to prevent, reintroduced by the probe itself.
  const epochAtStart = streamingSttState.epoch;

  const now = Date.now();
  const current = streamingSttState.provider;
  const order = streamingSttProviderOrder();
  const currentRank = order.indexOf(current);
  // Only ever move UP the ladder. Anything at or below the incumbent's rank is
  // not an upgrade, and swapping to it would cost a gap for nothing.
  const candidates = order
    .slice(0, currentRank === -1 ? order.length : currentRank)
    .filter((provider) => getSttApiKey(sttProviderApiKeyName(provider)))
    .filter((provider) => sttCooldownRemainingMs(provider, now) === 0);

  if (!candidates.length) {
    scheduleStreamingSttRecovery("no-preferred-candidate");
    return false;
  }

  for (const provider of candidates) {
    streamingSttState.probing = provider;
    sttJournal.record("provider_connect_attempt", { provider, reason: "shadow-probe" });
    try {
      const probe = await openStreamingSocket(provider, meetingSession.sessionId, { probe: true });
      // The meeting may have stopped, or the incumbent may have died and been
      // replaced — by this same probe loop moving to the next candidate, or by
      // an unrelated reconnect elsewhere — while this probe was dialling.
      // Session id and `status === "live"` alone do not catch a replace-then-
      // reconnect: both stay true across it. The epoch does, because it is
      // bumped every time the live connection's identity actually changes.
      if (
        !meetingSession.recording
        || meetingSession.sessionId !== probe.sessionId
        || streamingSttState.status !== "live"
        || streamingSttState.epoch !== epochAtStart
      ) {
        try { probe.ws.close(1000, "probe-stale"); } catch {}
        return false;
      }
      const replaced = streamingSttState.provider;
      logEvent({ event: "streaming_stt_upgraded", from: replaced, to: provider, model: probe.model });
      sttJournal.record("provider_closed", { provider: replaced, reason: `upgraded to ${provider}` });
      // Commit whatever the incumbent had already finalized before retiring it,
      // then adopt the probe socket as the live one.
      closeStreamingSocket("upgrade");
      adoptStreamingSocket(probe);
      clearStreamingSttRecovery();
      streamingSttState.recoveryAttempts = 0;
      broadcastStatus();
      return true;
    } catch (error) {
      const message = safeError(error);
      noteSttProviderFailure(provider, message);
      sttJournal.record("provider_connect_failed", { provider, message, reason: "shadow-probe" });
      logEvent({ event: "streaming_stt_probe_failed", provider, message });
    } finally {
      // Whatever happened — adopted, dropped as stale, or thrown from inside
      // adoption — the probe slot must reopen, or no future upgrade can run.
      streamingSttState.probing = null;
    }
  }
  scheduleStreamingSttRecovery("probe-failed");
  return false;
}

function timestampMs(value) {
  const ms = value ? new Date(value).getTime() : 0;
  return Number.isFinite(ms) ? ms : 0;
}

function streamingSttLastResultAtMs() {
  return Math.max(
    timestampMs(streamingSttState.lastTranscriptAt),
    timestampMs(streamingSttState.lastPartialAt),
    timestampMs(streamingSttState.connectedAt),
  );
}

/**
 * Is the live provider genuinely stuck, or is the room simply quiet?
 *
 * The distinction is the whole point. This used to key on `audioBytesSent` and
 * `lastAudioSentAt`, but the voice gate keeps the socket warm with a 20 ms
 * block of digital silence every 5 s — so during any silent stretch the test
 * read "audio is flowing, no text for 12 s" and demoted a provider that had
 * nothing to transcribe. That single confusion produced the connect → 14 s →
 * demote → reconnect loop in the logs, and with it the visible churn across all
 * three engines.
 *
 * A provider is stalled only when we have fed it real SPEECH — recently, and
 * enough of it — and it still has not produced a word.
 */
// --- Provider clock vs VAD clock ------------------------------------------
//
// These are two different timelines and nothing was translating between them.
//
// The voice gate deliberately does NOT forward silence to the streaming
// provider — that is what stopped "Hallo!" / "Szybciej!" appearing out of a
// quiet room. So the provider's clock only advances while somebody is speaking,
// while the VAD's streamMs advances over ALL audio. They diverge by exactly the
// amount of silence suppressed so far, and that grows for the whole meeting.
//
// Every transcript segment was then judged by looking up the provider's
// timestamps in the VAD timeline, which meant looking in the wrong place by an
// ever-growing margin. Early in a meeting the drift is small and everything
// works; once it exceeds a segment's length every lookup lands in silence and
// the hygiene layer suppresses real speech as "no_speech_in_segment_window:0.00"
// — 300 times in this log. That is the "it works fine and then suddenly stops".
//
// It also compounds: a suppressed segment never updates lastTranscriptAt, so the
// stall watchdog demotes a provider that is working perfectly, and the reconnect
// resets the provider clock to zero while streamMs keeps counting — after which
// the drift is the entire elapsed meeting and it never recovers on its own.
//
// The anchors below are exact rather than estimated: within one forwarded block
// both clocks advance at the same rate, so recording the pair at each block
// start is enough to translate any timestamp inside it.
const STREAMING_STT_BYTES_PER_MS = 32; // 16 kHz, mono, 16-bit
const STREAMING_STT_MAX_ANCHORS = 4096;
// Slack for a provider that stamps a token a moment past the audio it has
// acknowledged. Generous enough for jitter, far short of a silence gap.
const STREAMING_STT_CLOCK_TOLERANCE_MS = 1500;

// The narrowest time range the audio-evidence gate is allowed to judge.
//
// Soniox stamps each token with its own tiny span. In the 2026-09-11 meeting
// 358 of 529 "no speech in segment window" suppressions judged a window of
// exactly 60 ms, and 426 of the 434 windows under 200 ms came back at coverage
// 0.00 — 158 of them while the room was measurably loud (level >= 1000).
//
// A 60 ms needle looked up in a timeline carrying up to 1500 ms of slack is not
// a measurement. It nearly always lands in an inter-syllable gap, and the gate
// then reports "the VAD heard nothing here" with total confidence. That is how
// a French lesson lost two thirds of its words while the engine reported LIVE.
//
// So: widen a too-short span around its own midpoint before asking the VAD.
// Half a second is about one spoken word — wide enough that a token sitting
// inside real speech overlaps it, and far short of the tolerance, so a token
// emitted during a genuine silence still scores zero and is still suppressed.
// Widening to the full tolerance would reach the tail of the previous
// utterance and start keeping the hallucinations this gate exists to catch.
const MIN_ADJUDICABLE_SPAN_MS = (() => {
  const configured = Number(process.env.G2_MIN_ADJUDICABLE_SPAN_MS);
  // A NaN here would produce NaN endpoints and silently drop the gate onto
  // `evidenceForRecent()` — the broad "audio around now" path this exists to
  // stop using. Refuse the value rather than the measurement.
  return Number.isFinite(configured) && configured > 0 ? configured : 500;
})();

// Once a window has been widened, the coverage RATIO is no longer a statement
// about the token: its denominator is a number this code chose. 60 ms of real
// speech inside a synthetic 500 ms window scores 0.12 and would be suppressed
// all over again — the fix would have changed the numerator and kept the bug.
//
// So a widened window is judged on ABSOLUTE evidence instead: did the VAD hear
// anything at all near this token? Two frames is far below a spoken word and
// comfortably above a single stray frame of noise.
const MIN_SPEECH_MS_IN_WIDENED_WINDOW = 40;

/**
 * Widen a provider-stamped window to something the clock can actually resolve.
 * Returns the range unchanged when it is already wide enough, and reports
 * whether it had to widen — the caller must not read a ratio off a span it
 * invented.
 */
function adjudicableWindow(startMs, endMs, minSpanMs = MIN_ADJUDICABLE_SPAN_MS) {
  const from = Number(startMs);
  const to = Number(endMs);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { startMs: from, endMs: to, widened: false };
  const span = to - from;
  if (span >= minSpanMs) return { startMs: from, endMs: to, widened: false };
  const midpoint = (from + to) / 2;
  // Clamped at the start of the stream; the span is preserved rather than
  // truncated, because a shorter window is exactly what is unjudgeable.
  const start = Math.max(0, midpoint - minSpanMs / 2);
  return { startMs: start, endMs: start + minSpanMs, widened: true };
}

function recordStreamClockAnchor(meta) {
  const vadMs = Number(meta?.streamStartMs);
  if (!Number.isFinite(vadMs)) return;
  const providerMs = streamingSttState.audioBytesSent / STREAMING_STT_BYTES_PER_MS;
  const anchors = streamingSttState.clockAnchors;
  const last = anchors[anchors.length - 1];
  // A continuous run needs one anchor, not one per buffer.
  if (last && Math.abs((vadMs - last.vadMs) - (providerMs - last.providerMs)) < 1) return;
  anchors.push({ providerMs, vadMs });
  if (anchors.length > STREAMING_STT_MAX_ANCHORS) anchors.splice(0, anchors.length - STREAMING_STT_MAX_ANCHORS);
}

/**
 * A provider timestamp, expressed on the VAD's stream clock.
 * Returns null when there is nothing to translate with, so the caller can fall
 * back to "unknown" rather than to a confidently wrong window.
 */
function providerMsToVadMs(providerMs) {
  const target = Number(providerMs);
  if (!Number.isFinite(target)) return null;
  const anchors = streamingSttState.clockAnchors;
  if (!anchors.length) return null;
  // Never translate a timestamp for audio the provider was never sent.
  //
  // A hallucination during a long silence is stamped at the provider's current
  // stream end, and extrapolating that forward would invent a VAD window that
  // does not exist — the lookup then finds no runs at all, reports "unaligned",
  // and the Tier-1 audio-evidence gate never gets to fire. That gate is what
  // stops "Hallo!" and "Szybciej!", so losing it would be far worse than the
  // drift this mapping exists to fix. Beyond the forwarded audio the honest
  // answer is "I cannot place this", which sends the caller to the
  // recent-audio window — measured silence, correctly suppressed.
  const forwardedMs = streamingSttState.audioBytesSent / STREAMING_STT_BYTES_PER_MS;
  if (target > forwardedMs + STREAMING_STT_CLOCK_TOLERANCE_MS) return null;
  let chosen = null;
  for (const anchor of anchors) {
    if (anchor.providerMs <= target) chosen = anchor;
    else break;
  }
  // Before the first anchor the only honest answer is the first anchor itself.
  if (!chosen) chosen = anchors[0];
  return chosen.vadMs + (target - chosen.providerMs);
}

function streamingSttStaleReason(now = Date.now()) {
  if (!STREAMING_STT_ENABLED || streamingSttState.status !== "live") return null;
  if (!meetingSession.recording) return null;
  if (streamingSttState.speechBytesSent < STREAMING_STT_STALL_MIN_AUDIO_BYTES) return null;
  const lastSpeechSentAt = timestampMs(streamingSttState.lastSpeechSentAt);
  if (!lastSpeechSentAt || now - lastSpeechSentAt > AUDIO_RECENT_MS) return null;
  const lastResultAt = streamingSttLastResultAtMs();
  // A provider that has not returned a single word, not even a partial, since
  // it connected, while it has been sent this much real speech, is not slow: its
  // session is dead. Soniox streams partials within a second of speech. On
  // 2026-09-23 and again on 2026-09-24 a Soniox session connected, accepted
  // 45-50 s of speech and answered nothing; the 40 s patience owed to a
  // preferred provider that is merely slow is the wrong rule for that.
  // OpenAI Realtime is exempt: it only emits text once an utterance is
  // committed, so one long uninterrupted answer looks exactly like this.
  const everText = timestampMs(streamingSttState.lastTranscriptAt) || timestampMs(streamingSttState.lastPartialAt);
  if (!everText && streamingSttState.provider !== "openai-realtime"
    && streamingSttState.speechBytesSent >= STREAMING_STT_FIRST_TEXT_MIN_SPEECH_BYTES) {
    const speechSec = Math.round(streamingSttState.speechBytesSent / (16000 * 2));
    return `${streamingSttState.provider} sem texto novo (nenhum desde a conexão) após ${speechSec}s de fala; usando fallback chunked`;
  }
  // The provider we actually want to be on gets a longer rope: giving up on it
  // costs a reconnect gap AND drops us onto a weaker engine.
  const stallWindowMs = isPreferredStreamingProvider(streamingSttState.provider)
    ? STREAMING_STT_STALL_MS * Math.max(1, STREAMING_STT_PREFERRED_STALL_FACTOR)
    : STREAMING_STT_STALL_MS;
  if (!lastResultAt || now - lastResultAt <= stallWindowMs) return null;
  return `${streamingSttState.provider} sem texto novo por ${Math.round((now - lastResultAt) / 1000)}s de fala; usando fallback chunked`;
}

function streamingSttOwnsTranscription() {
  return STREAMING_STT_ENABLED
    && streamingSttState.status === "live"
    && !streamingSttStaleReason();
}

/**
 * Is there any OTHER streaming provider we could actually dial right now?
 *
 * Demoting is only ever an improvement if there is somewhere better to go. With
 * Deepgram answering 402 and OpenAI answering "no credits remaining", every rung
 * below Soniox is parked, and a demotion becomes pure loss: it closes the only
 * socket that works, parks it behind a cooldown that doubles per strike
 * (15s, 30s, 60s, 120s, 240s), and then discovers there is nothing to dial.
 */
function hasAlternativeStreamingProvider(exclude, now = Date.now()) {
  return streamingSttProviderOrder().some(
    (candidate) => candidate !== exclude
      && Boolean(getSttApiKey(sttProviderApiKeyName(candidate)))
      && sttCooldownRemainingMs(candidate, now) === 0,
  );
}

function demoteStreamingSttToFallback(reason) {
  if (!reason || streamingSttState.status !== "live") return false;
  const provider = streamingSttState.provider;
  // A stall says the provider went quiet. It does NOT say the provider is
  // broken — and when it is the last one standing, parking it is the single
  // most expensive thing this code can do.
  //
  // 2026-09-14 11:31, a real 29-minute meeting: Soniox had been live for 859 s
  // and had produced 318 finals. The stall watchdog fired, Soniox was demoted
  // AND parked, the ladder walked into Deepgram (402) and OpenAI (no credit),
  // and the meeting lost 115 seconds. Then it did it again.
  //
  // So: keep the demotion — it hands transcription to the chunked batch path,
  // which is the useful half — but do not park the incumbent when nothing else
  // is reachable, so the recovery tick can re-dial it immediately.
  //
  // Same rule when the system-audio lane is lost: the provider went quiet
  // because the remote side is no longer in the audio it receives. Parking it
  // for that walked 2026-09-28 into a Soniox <-> Deepgram ping-pong (44
  // switches, and Deepgram's generic speaker labels) that fixed nothing.
  const isStall = sttJournalModule.classifyProviderFailure(reason) === "stall_no_text";
  const captureSuspect = isStall && systemAudioLaneLost();
  const strandable = isStall && (captureSuspect || !hasAlternativeStreamingProvider(provider));
  closeStreamingSocket("fallback-stale");
  streamingSttState.status = "fallback";
  streamingSttState.provider = "none";
  streamingSttState.model = null;
  streamingSttState.sessionId = null;
  streamingSttState.fallbackReason = reason;
  streamingSttState.fallbackCause = sttJournalModule.classifyProviderFailure(reason);
  streamingSttState.lastError = reason;
  meetingSession.lastSttError = null;
  if (!strandable) noteSttProviderFailure(provider, reason);
  sttJournal.record("provider_demoted", { provider, message: reason, soleProvider: strandable, captureSuspect });
  logEvent({ event: "streaming_stt_demoted_to_fallback", provider, reason, soleProvider: strandable, captureSuspect });
  scheduleStreamingSttRecovery(reason);
  broadcastStatus();
  return true;
}

function closeStreamingSocket(reason = "close") {
  if (streamingSttState.sonioxFlushTimer) {
    clearTimeout(streamingSttState.sonioxFlushTimer);
    streamingSttState.sonioxFlushTimer = null;
  }
  // Commit anything the provider had ALREADY FINALIZED but that was still
  // waiting in the buffer for a sentence boundary. Without this the buffer was
  // simply overwritten by connectStreamingProvider()/finishStreamingState(),
  // so every reconnect, stall-demotion and stop silently destroyed up to ~180
  // characters of speech the provider had already committed to. That is the
  // "text disappears during long speech" bug in its purest form.
  try {
    // The live line showed buffer + tail. The tail dies with this socket and
    // the buffer is about to be committed: clear the line first, or the
    // committed words would also stay on screen as "live".
    if (streamingSttState.provider === "soniox") {
      streamingSttState.sonioxNonFinalText = "";
      try { transcriptStore.applyPartial("", { provider: "soniox", cumulativePartials: false }); } catch { /* display only */ }
    }
    const flushed = flushSonioxFinalSegments(streamingSttState);
    if (flushed) logEvent({ event: "streaming_stt_flushed_before_close", reason, segments: flushed });
  } catch (error) {
    logEvent({ event: "streaming_stt_flush_before_close_failed", reason, message: safeError(error) });
  }
  if (streamingSttState.keepAliveTimer) {
    clearInterval(streamingSttState.keepAliveTimer);
    streamingSttState.keepAliveTimer = null;
  }
  if (streamingSttState.rolloverTimer) {
    clearTimeout(streamingSttState.rolloverTimer);
    streamingSttState.rolloverTimer = null;
  }
  const ws = streamingSttState.ws;
  streamingSttState.ws = null;
  if (ws) {
    // Belt-and-braces alongside the `sourceWs` guard in handleStreamingMessage:
    // once this socket is retired, nothing it emits should run any handler at
    // all.
    try { ws.removeAllListeners("message"); } catch {}
    try {
      if (ws.readyState === WebSocket.OPEN && streamingSttState.provider === "deepgram") {
        ws.send(JSON.stringify({ type: "CloseStream" }));
      } else if (ws.readyState === WebSocket.OPEN && streamingSttState.provider === "soniox") {
        ws.send(Buffer.alloc(0));
      } else if (ws.readyState === WebSocket.OPEN && streamingSttState.provider === "openai-realtime") {
        sendOpenAiRealtimeCommit(ws);
      }
    } catch {}
    try { ws.close(1000, reason); } catch {}
  }
}

function finishStreamingState(reason = "stopped") {
  clearStreamingSttRecovery();
  streamingSttState.epoch += 1;
  closeStreamingSocket(reason);
  streamingSttState.status = STREAMING_STT_ENABLED ? "idle" : "disabled";
  streamingSttState.provider = "none";
  streamingSttState.model = null;
  streamingSttState.sessionId = null;
  streamingSttState.connectedAt = null;
  streamingSttState.lastPartial = "";
  streamingSttState.lastPartialRawSpeaker = null;
  streamingSttState.lastPartialAt = null;
  streamingSttState.lastMessageAt = null;
  streamingSttState.lastAudioSentAt = null;
  streamingSttState.audioBytesSent = 0;
  streamingSttState.textLagMs = null;
  streamingSttState.textLagAvgMs = null;
  // The provider's clock restarts at zero here; stale anchors would map every
  // future timestamp to the wrong place, which is what made the drift permanent.
  streamingSttState.clockAnchors = [];
  streamingSttState.speechBytesSent = 0;
  streamingSttState.lastSpeechSentAt = null;
  streamingSttState.finalChunks = 0;
  streamingSttState.sonioxFinalBuffer = "";
  streamingSttState.sonioxNonFinalText = "";
  streamingSttState.sonioxFinalSpeakerGroups = [];
  streamingSttState.openaiRealtimePartial = "";
  streamingSttState.openaiRealtimeAudioBytesSinceCommit = 0;
  streamingSttState.openaiRealtimeLastCommitAt = 0;
  streamingSttState.openaiRealtimeUtteranceStartMs = null;
  streamingSttState.openaiRealtimeUtteranceEndMs = null;
  streamingSttState.openaiRealtimePendingWindows = [];
  streamingSttState.probing = null;
  if (reason === "stopped" || reason === "stop" || reason === "reset") {
    streamingSttState.recoveryAttempts = 0;
    streamingSttState.lastRecoveryAt = null;
    streamingSttState.everConnectedThisSession = false;
    sttProviderCooldowns.clear();
  }
}

function handleStreamingFinalText(text, meta = {}) {
  const cleanText = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleanText) return false;
  streamingSttState.lastTranscriptAt = new Date().toISOString();
  streamingSttState.finalChunks += 1;
  sttJournal.countFinal(streamingSttState.provider);
  streamingSttState.lastPartial = "";
  streamingSttState.lastPartialRawSpeaker = null;
  streamingSttState.lastPartialAt = null;
  return commitMeetingTranscriptText(cleanText, {
    sessionId: streamingSttState.sessionId,
    provider: streamingSttState.provider,
    model: streamingSttState.model,
    sttMs: meta.sttMs || 0,
    audioLevel: Math.round((meetingSession.lastAudioLevel || 0) * 6000),
    rawSpeaker: meta.rawSpeaker,
    startMs: meta.startMs,
    endMs: meta.endMs,
    joinToPrevious: meta.joinToPrevious === true,
    detectedLanguage: meta.detectedLanguage,
    confidence: meta.confidence,
  });
}

/**
 * Roll the STT connection over before the provider hangs up on it (§25).
 *
 * Every streaming STT vendor caps connection lifetime. Being disconnected at
 * the cap is indistinguishable from a network failure and lands mid-utterance;
 * rolling over on our own schedule means we choose the moment. The canonical
 * transcript, the meeting clock and the VAD timeline all survive by
 * construction — they belong to the meeting, not to the connection — and
 * closeStreamingSocket() commits the provider's already-finalized buffer before
 * the socket goes, so nothing in flight is lost.
 */
function scheduleStreamingSttRollover() {
  if (streamingSttState.rolloverTimer) {
    clearTimeout(streamingSttState.rolloverTimer);
    streamingSttState.rolloverTimer = null;
  }
  const maxStreamMs = transcriptionConfig.getTranscriptionConfig().streaming.maxStreamMs;
  if (!Number.isFinite(maxStreamMs) || maxStreamMs <= 0) return;
  streamingSttState.rolloverTimer = setTimeout(() => {
    streamingSttState.rolloverTimer = null;
    if (!meetingSession.recording) return;
    streamingSttState.rollovers = (streamingSttState.rollovers || 0) + 1;
    logEvent({
      event: "streaming_stt_rollover",
      provider: streamingSttState.provider,
      ageMs: maxStreamMs,
      rollovers: streamingSttState.rollovers,
    });
    sttJournal.record("provider_rollover", { provider: streamingSttState.provider, reason: "stream lifetime cap" });
    startStreamingSttForMeeting({ recovery: true, rollover: true }).catch((error) => {
      streamingSttState.lastError = safeError(error);
      logEvent({ event: "streaming_stt_rollover_failed", message: streamingSttState.lastError });
    });
  }, maxStreamMs);
  if (typeof streamingSttState.rolloverTimer.unref === "function") streamingSttState.rolloverTimer.unref();
}

function scheduleSonioxFinalFlush() {
  if (streamingSttState.sonioxFlushTimer) clearTimeout(streamingSttState.sonioxFlushTimer);
  streamingSttState.sonioxFlushTimer = setTimeout(() => {
    streamingSttState.sonioxFlushTimer = null;
    flushSonioxWithDisplay();
  }, Math.max(100, STREAMING_STT_SONIOX_FLUSH_MS));
}

// Commit the buffered finals and keep the live line consistent. The store's
// live line is narrowed to the non-final tail BEFORE the commit, so the commit
// broadcast (which carries the live line too) can never show the buffered
// words twice; the refreshed tail is broadcast after.
function flushSonioxWithDisplay() {
  if (streamingSttState.provider === "soniox") {
    const tail = String(streamingSttState.sonioxNonFinalText || "").replace(/\s+/g, " ").trim();
    try { transcriptStore.applyPartial(tail, { provider: "soniox", cumulativePartials: false, elapsedMs: meetingClock.elapsedMs() }); } catch { /* display only */ }
  }
  flushSonioxFinalSegments(streamingSttState);
  refreshSonioxPartialAfterFlush();
}

/**
 * Text lag = audio already forwarded on this socket minus the end of the last
 * word Soniox returned. Both are on the provider's own clock (it only ever sees
 * the audio we forward), so the difference is exactly "how much of what you
 * said has not come back as text yet". Only measured while speech is flowing:
 * during silence the gate forwards keep-warm frames and the gap is meaningless.
 */
function noteSonioxTextLag(payload) {
  const tokens = Array.isArray(payload?.tokens) ? payload.tokens : [];
  let lastEnd = null;
  for (const token of tokens) {
    const end = Number(token?.end_ms);
    if (Number.isFinite(end) && String(token?.text || "") !== "<end>") lastEnd = lastEnd == null ? end : Math.max(lastEnd, end);
  }
  if (lastEnd == null) return;
  const lastSpeech = timestampMs(streamingSttState.lastSpeechSentAt);
  if (!lastSpeech || Date.now() - lastSpeech > 1500) return;
  const forwardedMs = streamingSttState.audioBytesSent / STREAMING_STT_BYTES_PER_MS;
  const lag = Math.max(0, Math.round(forwardedMs - lastEnd));
  if (lag > 60_000) return; // clock reset or a replayed socket; not a measurement
  streamingSttState.textLagMs = lag;
  // Kept per meeting, so "the transcript was slow" can be checked afterwards.
  try { sttJournal.noteTextLag(lag); } catch { /* diagnostics only */ }
  streamingSttState.textLagAvgMs = Number.isFinite(streamingSttState.textLagAvgMs)
    ? streamingSttState.textLagAvgMs * 0.85 + lag * 0.15
    : lag;
}

/** Finalised-but-unflushed words, then the non-final tail. */
function sonioxVisiblePartial(state = streamingSttState) {
  const buffered = String(state.sonioxFinalBuffer || "");
  const tail = String(state.sonioxNonFinalText || "");
  return `${buffered}${buffered && tail && !/\s$/.test(buffered) ? " " : ""}${tail}`.replace(/\s+/g, " ").trim();
}

// After a flush the buffered words are committed text. The live line must drop
// them at once, or they would sit on screen twice (committed + partial) until
// Soniox's next message.
function refreshSonioxPartialAfterFlush() {
  if (streamingSttState.provider !== "soniox") return;
  const visible = sonioxVisiblePartial(streamingSttState);
  streamingSttState.lastPartial = visible;
  if (visible) {
    streamingSttState.lastPartialAt = new Date().toISOString();
    broadcastStreamingPartial("soniox");
  } else {
    try { transcriptStore.applyPartial("", { provider: "soniox", cumulativePartials: false, elapsedMs: meetingClock.elapsedMs() }); } catch { /* display only */ }
  }
}

function handleOpenAiRealtimeTranscriptionEvent(payload, state = streamingSttState) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.type === "conversation.item.input_audio_transcription.delta") {
    const delta = String(payload.delta || "");
    if (!delta) return false;
    state.openaiRealtimePartial = `${state.openaiRealtimePartial || ""}${delta}`;
    state.lastPartial = state.openaiRealtimePartial.replace(/\s+/g, " ").trim();
    state.lastPartialAt = new Date().toISOString();
    broadcastStreamingPartial("openai-realtime");
    return true;
  }
  if (payload.type === "conversation.item.input_audio_transcription.completed") {
    const transcript = String(payload.transcript || state.openaiRealtimePartial || "").replace(/\s+/g, " ").trim();
    state.openaiRealtimePartial = "";
    // Items complete in the order they were committed, so the oldest pending
    // window is this one's. Without it every realtime final reached the hygiene
    // gate with no audio evidence at all, and the gate has to keep what it
    // cannot judge — which is how hallucinated fragments survived.
    const window = Array.isArray(state.openaiRealtimePendingWindows)
      ? state.openaiRealtimePendingWindows.shift()
      : null;
    if (transcript) {
      handleStreamingFinalText(transcript, window ? { startMs: window.startMs, endMs: window.endMs } : {});
    }
    return Boolean(transcript);
  }
  return false;
}

/**
 * `sourceWs`, when given, must be the socket that actually emitted this
 * message. A WebSocket close is asynchronous — a message already in flight on
 * a socket we just retired (an upgrade, a rollover, a reconnect) can still
 * arrive after `streamingSttState` has been reassigned to a NEW socket's
 * provider/session/buffers. Without this guard that stray message gets
 * processed against the wrong provider's state: an OpenAI Realtime
 * `...completed` event from the retired socket would shift the NEW socket's
 * `openaiRealtimePendingWindows` FIFO, attaching the wrong audio window (or
 * none) to a segment that never came from it. `sourceWs` is optional so
 * direct calls (tests, and any future non-socket caller) are unaffected.
 */
function handleStreamingMessage(raw, sourceWs = null) {
  if (sourceWs && sourceWs !== streamingSttState.ws) return;
  streamingSttState.lastMessageAt = new Date().toISOString();
  let payload;
  try {
    payload = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (payload?.error || payload?.error_message) {
    const message = payload.error_message || payload.error?.message || payload.error || "streaming stt error";
    streamingSttState.lastError = String(message).slice(0, 500);
    meetingSession.lastSttError = `${streamingSttState.provider}: ${streamingSttState.lastError}`;
    recordPipelineError(`stt:${streamingSttState.provider}`, streamingSttState.lastError);
    sttJournal.record("provider_error", { provider: streamingSttState.provider, message: streamingSttState.lastError });
    logEvent({ event: "streaming_stt_error", provider: streamingSttState.provider, message: streamingSttState.lastError });
    // An item that errors never produces a `completed`, so the window queue
    // would drift by one and every later final would be judged against the
    // wrong stretch of audio. Wrong evidence is worse than none: drop the
    // queue and let those finals fall back to "recent audio".
    if (streamingSttState.provider === "openai-realtime") streamingSttState.openaiRealtimePendingWindows = [];
    // A refused vocabulary must cost one reconnect, not the transcript. Soniox
    // may name the field or only say invalid_request; either way the retry
    // goes out without the vocabulary (losing it costs little, looping on a
    // refused config would cost the meeting).
    const refusedConfig = /context|invalid/i.test(streamingSttState.lastError) || Number(payload.error_code) === 400;
    if (streamingSttState.provider === "soniox" && !sonioxContextDisabled && refusedConfig) {
      sonioxContextDisabled = true;
      logEvent({ event: "soniox_context_disabled", message: streamingSttState.lastError });
    }

    // An in-band fatal error used to be the ONLY failure channel with no
    // consequence: it logged, and the provider stayed installed as the live
    // stream. Every other channel — the socket `error` handler, the connect
    // catch — calls noteSttProviderFailure and feeds the cooldown map.
    //
    // That gap is what let a credit-dead OpenAI be adopted 544 times in one
    // meeting. It answers the handshake happily, then says "You have no
    // credits remaining" in-band, and the only reason it ever went away was
    // that the socket happened to close afterwards — which classified as
    // `network_drop` (20 s) rather than `provider_no_credit` (30 min). The
    // penalty came from the symptom instead of the cause.
    //
    // So: always let the cause reach the cooldown map, and when it can never
    // improve by waiting, stop transcribing on this provider NOW rather than
    // waiting out a 40 s stall window for text that cannot arrive.
    const fatal = sttJournalModule.isPermanentFailure(streamingSttState.lastError);
    noteSttProviderFailure(streamingSttState.provider, streamingSttState.lastError);
    if (fatal) demoteStreamingSttToFallback(streamingSttState.lastError);
    return;
  }

  if (streamingSttState.provider === "deepgram") {
    const result = parseDeepgramStreamingMessage(payload);
    if (!result) return;
    if (result.final) {
      if (result.speakerGroups.length) {
        for (const group of result.speakerGroups) handleStreamingFinalText(group.text, { ...group, detectedLanguage: result.detectedLanguage, confidence: result.confidence });
      } else {
        handleStreamingFinalText(result.text, { detectedLanguage: result.detectedLanguage, confidence: result.confidence });
      }
    } else {
      streamingSttState.lastPartial = result.text;
      streamingSttState.lastPartialRawSpeaker = result.speakerGroups[0]?.rawSpeaker ?? null;
      streamingSttState.lastPartialAt = new Date().toISOString();
      broadcastStreamingPartial("deepgram");
    }
    return;
  }

  if (streamingSttState.provider === "soniox") {
    const result = appendSonioxFinalTokens(payload, streamingSttState);
    if (result.detectedLanguage) streamingSttState.lastDetectedLanguage = result.detectedLanguage;
    if (Number.isFinite(Number(result.confidence))) streamingSttState.lastLanguageConfidence = Number(result.confidence);
    // What the screen shows while someone speaks = the words Soniox already
    // FINALISED but that are still waiting in sonioxFinalBuffer for a sentence
    // boundary, followed by the non-final tail. Until 2026-09-30 only the tail
    // was shown, so during continuous speech the finalised words — up to 180
    // characters, ~8 s at normal pace — were invisible until the buffer
    // flushed, and the transcript arrived late and in bursts (reproduced: 24
    // words spoken, 1 on screen, 23 hidden). Committing is unchanged: the
    // buffer still reaches the transcript only through the final path and its
    // hygiene gate; this only changes what is DISPLAYED meanwhile.
    streamingSttState.sonioxNonFinalText = result.partialText ? result.partialText.replace(/\s+/g, " ").trim() : "";
    noteSonioxTextLag(payload);
    if (result.partialText || result.finalText) {
      const visible = sonioxVisiblePartial(streamingSttState);
      if (visible) {
        streamingSttState.lastPartial = visible;
        streamingSttState.lastPartialRawSpeaker = result.partialGroups[0]?.rawSpeaker ?? streamingSttState.lastPartialRawSpeaker ?? null;
        streamingSttState.lastPartialAt = new Date().toISOString();
        broadcastStreamingPartial("soniox");
      }
    }
    if (streamingSttState.sonioxFinalBuffer) {
      if (/[.!?]\s*$/.test(streamingSttState.sonioxFinalBuffer) || streamingSttState.sonioxFinalBuffer.length > 180 || result.finished) {
        flushSonioxWithDisplay();
      } else {
        scheduleSonioxFinalFlush();
      }
    }
    return;
  }

  if (streamingSttState.provider === "openai-realtime") {
    handleOpenAiRealtimeTranscriptionEvent(payload, streamingSttState);
  }
}

function streamingProviderUrl(provider, model, language) {
  if (provider === "deepgram") {
    const params = new URLSearchParams({
      model,
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      punctuate: "true",
      smart_format: "true",
      interim_results: "true",
      endpointing: "500",
      vad_events: "true",
      diarize: DEEPGRAM_ENABLE_DIARIZATION ? "true" : "false",
      utterances: "true",
      language,
    });
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }
  if (provider === "openai-realtime") return "wss://api.openai.com/v1/realtime?intent=transcription";
  return "wss://stt-rt.soniox.com/transcribe-websocket";
}

/**
 * Dial one provider and resolve once its socket is open and configured.
 *
 * Deliberately does NOT touch the live streaming state. That separation is what
 * lets a preferred provider be probed on its own socket while the incumbent
 * keeps carrying the meeting — see `probeForPreferredStreamingProvider`. The
 * caller adopts the returned handle with `adoptStreamingSocket`, or drops it.
 */
function openStreamingSocket(provider, sessionId, { probe = false } = {}) {
  const key = getSttApiKey(sttProviderApiKeyName(provider));
  if (!key) return Promise.reject(new Error(`${provider} API key not configured`));
  // Manual mode pins the provider to exactly one language. AUTO passes the
  // multi sentinel, which every provider builder turns into "restricted to the
  // three supported languages", never into unrestricted 60-language mode.
  const targetLanguage = meetingLanguageState.mode === "manual"
    ? meetingLanguageState.selectedLanguage
    : null;
  const language = transcriptionConfig.toProviderLanguage(targetLanguage, provider);
  const model = provider === "deepgram"
    ? DEEPGRAM_STREAMING_MODEL
    : (provider === "openai-realtime" ? OPENAI_REALTIME_TRANSCRIBE_MODEL : SONIOX_STREAMING_MODEL);
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { if (ws) ws.terminate(); } catch {}
      reject(new Error(`${provider} connect timeout after ${STREAMING_STT_CONNECT_TIMEOUT_MS}ms`));
    }, Math.max(1000, STREAMING_STT_CONNECT_TIMEOUT_MS));

    ws = new WebSocket(streamingProviderUrl(provider, model, language), {
      headers: provider === "deepgram"
        ? { Authorization: `Token ${key}` }
        : { Authorization: `Bearer ${key}` }, // openai-realtime and soniox
      ...sttSocketTlsOptions(),
    });

    const handle = { provider, model, sessionId, ws, language, key, connectedAt: null, probe };

    ws.on("open", () => {
      if (settled) return;
      if (meetingSession.sessionId !== sessionId || !meetingSession.recording) {
        clearTimeout(timeout);
        settled = true;
        try { ws.close(1000, "stale-session"); } catch {}
        reject(new Error(`${provider} connection opened after session changed`));
        return;
      }
      clearTimeout(timeout);
      settled = true;
      handle.connectedAt = new Date().toISOString();
      handle.latencyMs = Date.now() - startedAt;
      if (provider === "soniox") {
        ws.send(JSON.stringify(buildSonioxStartConfig(key, model, language)));
      } else if (provider === "openai-realtime") {
        ws.send(JSON.stringify(buildOpenAiRealtimeSessionUpdate(model, language)));
      }
      resolve(handle);
    });

    ws.on("error", (error) => {
      const message = safeError(error);
      if (!settled) {
        clearTimeout(timeout);
        settled = true;
        reject(error);
        return;
      }
      // Past this point the only socket that may disturb the live state is the
      // one the live state is actually holding. A late error from a probe we
      // abandoned, or from a socket already replaced by an upgrade, is noise.
      if (streamingSttState.ws !== ws) return;
      streamingSttState.status = "error";
      streamingSttState.lastError = message;
      streamingSttState.fallbackReason = message;
      streamingSttState.fallbackCause = sttJournalModule.classifyProviderFailure(message);
      meetingSession.lastSttError = `${provider}: ${message}`;
      noteSttProviderFailure(provider, message);
      sttJournal.record("provider_error", { provider, message });
      logEvent({ event: "streaming_stt_error", provider, message });
      scheduleStreamingSttRecovery(`${provider}-error`);
      broadcastStatus();
    });

    ws.on("close", (code, reasonBuffer) => {
      clearTimeout(timeout);
      const reason = reasonBuffer ? String(reasonBuffer) : "";
      const wasLive = streamingSttState.ws === ws;
      if (wasLive) streamingSttState.ws = null;
      if (!settled) {
        settled = true;
        reject(new Error(`${provider} websocket closed ${code}${reason ? `: ${reason}` : ""}`));
        return;
      }
      if (!wasLive) return;
      if (streamingSttState.sonioxFinalBuffer) flushSonioxFinalSegments(streamingSttState);
      if (streamingSttState.status === "live" || streamingSttState.status === "connecting") {
        const message = `closed ${code}${reason ? `: ${reason}` : ""}`;
        streamingSttState.status = "error";
        streamingSttState.fallbackReason = message;
        streamingSttState.fallbackCause = sttJournalModule.classifyProviderFailure(message);
        // A clean 1000 is the provider saying goodbye on purpose (an idle
        // stream, a lifetime cap). It is not a fault worth parking it for.
        if (code !== 1000) noteSttProviderFailure(provider, message);
        sttJournal.record("provider_closed", { provider, message });
        logEvent({ event: "streaming_stt_closed", provider, code, reason });
        scheduleStreamingSttRecovery(`${provider}-closed`);
        broadcastStatus();
      }
    });
  });
}

/** Install an open socket as THE live stream and start its timers. */
function adoptStreamingSocket(handle) {
  const { provider, model, sessionId, ws } = handle;
  streamingSttState.epoch += 1;
  streamingSttState.ws = ws;
  streamingSttState.status = "live";
  streamingSttState.provider = provider;
  streamingSttState.model = model;
  streamingSttState.sessionId = sessionId;
  streamingSttState.connectedAt = handle.connectedAt || new Date().toISOString();
  // From here on a connect timeout is real evidence about the provider: this
  // session has proved the network path works.
  streamingSttState.everConnectedThisSession = true;
  streamingSttState.lastError = null;
  streamingSttState.fallbackReason = null;
  streamingSttState.fallbackCause = null;
  streamingSttState.audioBytesSent = 0;
  streamingSttState.textLagMs = null;
  streamingSttState.textLagAvgMs = null;
  // The provider's clock restarts at zero here; stale anchors would map every
  // future timestamp to the wrong place, which is what made the drift permanent.
  streamingSttState.clockAnchors = [];
  streamingSttState.speechBytesSent = 0;
  streamingSttState.lastSpeechSentAt = null;
  streamingSttState.finalChunks = 0;
  streamingSttState.lastPartial = "";
  streamingSttState.lastPartialAt = null;
  streamingSttState.lastMessageAt = null;
  streamingSttState.lastAudioSentAt = null;
  streamingSttState.sonioxFinalBuffer = "";
  streamingSttState.sonioxNonFinalText = "";
  streamingSttState.sonioxFinalSpeakerGroups = [];
  streamingSttState.openaiRealtimePartial = "";
  streamingSttState.openaiRealtimeAudioBytesSinceCommit = 0;
  streamingSttState.openaiRealtimeLastCommitAt = Date.now();
  streamingSttState.openaiRealtimeUtteranceStartMs = null;
  streamingSttState.openaiRealtimeUtteranceEndMs = null;
  streamingSttState.openaiRealtimePendingWindows = [];
  meetingSession.sttProvider = provider;
  meetingSession.sttModel = model;

  ws.on("message", (raw) => handleStreamingMessage(raw, ws));
  streamingSttState.keepAliveTimer = setInterval(() => {
    try {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (provider === "deepgram") ws.send(JSON.stringify({ type: "KeepAlive" }));
      else ws.ping();
    } catch {}
  // Deepgram hangs up after 10 s without audio or a KeepAlive (NET-0001) and
  // asks for one every 3-5 s. At 8 s one delayed tick of a busy event loop was
  // enough to lose the socket mid-interview on 2026-09-23.
  }, provider === "deepgram" ? 4000 : 8000);
  if (typeof streamingSttState.keepAliveTimer.unref === "function") streamingSttState.keepAliveTimer.unref();

  clearSttProviderCooldown(provider);
  sttJournal.record("provider_connected", { provider, model, latencyMs: handle.latencyMs });
  logEvent({ event: "streaming_stt_connected", provider, model, latencyMs: handle.latencyMs });
  scheduleStreamingSttRollover();
  if (isPreferredStreamingProvider(provider)) {
    clearStreamingSttRecovery();
    streamingSttState.recoveryAttempts = 0;
  } else {
    scheduleStreamingSttRecovery(`${provider}-temporary-fallback`);
  }
  broadcastStatus();
  return true;
}

async function connectStreamingProvider(provider, sessionId) {
  streamingSttState.status = "connecting";
  streamingSttState.provider = provider;
  streamingSttState.sessionId = sessionId;
  streamingSttState.lastError = null;
  broadcastStatus();
  const handle = await openStreamingSocket(provider, sessionId);
  return adoptStreamingSocket(handle);
}

function sendOpenAiRealtimeCommit(ws = streamingSttState.ws) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  if (streamingSttState.openaiRealtimeAudioBytesSinceCommit < OPENAI_REALTIME_MIN_COMMIT_BYTES) return false;
  try {
    ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    // Remember which stretch of the provider clock this item covers so the
    // transcript that comes back can be judged against the audio it came from
    // rather than against whatever is arriving when it lands.
    if (streamingSttState.openaiRealtimeUtteranceStartMs != null) {
      streamingSttState.openaiRealtimePendingWindows.push({
        startMs: streamingSttState.openaiRealtimeUtteranceStartMs,
        endMs: streamingSttState.openaiRealtimeUtteranceEndMs ?? meetingVad.streamMs,
      });
      if (streamingSttState.openaiRealtimePendingWindows.length > 12) streamingSttState.openaiRealtimePendingWindows.shift();
    }
    streamingSttState.openaiRealtimeUtteranceStartMs = null;
    streamingSttState.openaiRealtimeUtteranceEndMs = null;
    streamingSttState.openaiRealtimeAudioBytesSinceCommit = 0;
    streamingSttState.openaiRealtimeLastCommitAt = Date.now();
    return true;
  } catch {
    return false;
  }
}

/**
 * Switch the live transcription to `provider` by hand (or back to automatic).
 *
 * The new socket is opened BEFORE the old one is closed, exactly like the
 * upgrade probe, so a switch costs no transcript gap; the old provider's
 * already-finalised text is flushed on the way out. A manual choice is pinned:
 * the automatic upgrade probe will not move away from it until the user picks
 * "auto" or the meeting ends. The stall watchdog stays on — a pinned provider
 * that goes mute still falls back rather than losing speech.
 */
async function manualSwitchStreamingProvider(provider) {
  if (!STREAMING_STT_ENABLED) return { ok: false, error: "streaming_disabled" };
  if (!meetingSession.recording) return { ok: false, error: "not_recording" };
  if (provider === "auto") {
    streamingSttState.manualPin = null;
    logEvent({ event: "streaming_stt_manual_auto" });
    scheduleStreamingSttRecovery("manual-auto", 500);
    broadcastStatus();
    return { ok: true, mode: "auto" };
  }
  if (!streamingSttProviderOrder().includes(provider)) return { ok: false, error: "unknown_provider" };
  if (!getSttApiKey(sttProviderApiKeyName(provider))) return { ok: false, error: "key_not_configured" };
  if (streamingSttState.probing) return { ok: false, error: "busy_probing" };
  sttProviderCooldowns.delete(provider); // the user overrides an automatic park
  const from = streamingSttState.provider;
  const epochAtStart = streamingSttState.epoch;
  streamingSttState.probing = provider;
  sttJournal.record("provider_connect_attempt", { provider, reason: "manual" });
  try {
    const handle = await openStreamingSocket(provider, meetingSession.sessionId, { probe: true });
    if (!meetingSession.recording || meetingSession.sessionId !== handle.sessionId) {
      try { handle.ws.close(1000, "manual-stale"); } catch {}
      return { ok: false, error: "meeting_changed" };
    }
    // Recovery may have moved to this very provider while we were dialling:
    // keep that connection, drop ours, and just pin the choice.
    if (streamingSttState.epoch !== epochAtStart && streamingSttState.status === "live" && streamingSttState.provider === provider) {
      try { handle.ws.close(1000, "manual-duplicate"); } catch {}
      streamingSttState.manualPin = provider;
      broadcastStatus();
      return { ok: true, provider, model: streamingSttState.model };
    }
    if (streamingSttState.status === "live") {
      sttJournal.record("provider_closed", { provider: streamingSttState.provider, reason: `manual switch to ${provider}` });
      closeStreamingSocket("manual");
    }
    adoptStreamingSocket(handle);
    clearStreamingSttRecovery();
    streamingSttState.recoveryAttempts = 0;
    streamingSttState.manualPin = provider;
    logEvent({ event: "streaming_stt_manual_switch", from, to: provider, model: handle.model });
    broadcastStatus();
    return { ok: true, provider, model: handle.model };
  } catch (error) {
    const message = safeError(error);
    noteSttProviderFailure(provider, message);
    sttJournal.record("provider_connect_failed", { provider, message, reason: "manual" });
    logEvent({ event: "streaming_stt_manual_switch_failed", provider, message });
    return { ok: false, error: message };
  } finally {
    streamingSttState.probing = null;
  }
}

async function startStreamingSttForMeeting(options = {}) {
  if (!STREAMING_STT_ENABLED) {
    streamingSttState.status = "disabled";
    streamingSttState.fallbackReason = "disabled";
    return false;
  }
  finishStreamingState("restart");
  if (!options.recovery && !options.rollover) streamingSttState.manualPin = null;
  const sessionId = meetingSession.sessionId;
  const errors = [];
  const now = Date.now();
  const order = streamingSttProviderOrder();
  let allParked = true;
  for (const provider of order) {
    if (!getSttApiKey(sttProviderApiKeyName(provider))) {
      const message = "key not configured";
      errors.push(`${provider}: ${message}`);
      sttJournal.record("provider_skipped", { provider, message });
      continue;
    }
    // A provider parked by a classified failure is skipped rather than dialled.
    // Deepgram answering 402 costs a full connect timeout of dead air every
    // time it is tried, and it will answer 402 again.
    const cooling = sttCooldownRemainingMs(provider, now);
    if (cooling > 0) {
      const state = sttCooldownState(provider);
      errors.push(`${provider}: em espera ${Math.round(cooling / 1000)}s (${state.cause})`);
      sttJournal.record("provider_skipped", { provider, reason: `cooldown ${Math.round(cooling / 1000)}s`, message: state.message });
      continue;
    }
    allParked = false;
    sttJournal.record("provider_connect_attempt", { provider, reason: options.rollover ? "rollover" : (options.recovery ? "recovery" : "start") });
    try {
      await connectStreamingProvider(provider, sessionId);
      return true;
    } catch (error) {
      const message = safeError(error);
      errors.push(`${provider}: ${message}`);
      streamingSttState.reconnects += 1;
      streamingSttState.lastError = message;
      noteSttProviderFailure(provider, message);
      sttJournal.record("provider_connect_failed", { provider, message });
      closeStreamingSocket("connect-failed");
      logEvent({ event: "streaming_stt_connect_failed", provider, message });
    }
  }
  // Every provider parked at once means the ladder has nothing left to try. The
  // shortest cooldown decides when it is worth waking up again; retrying sooner
  // would just re-skip everything.
  if (allParked && order.length) {
    const soonest = Math.min(...order.map((provider) => sttCooldownRemainingMs(provider, now) || Number.POSITIVE_INFINITY));
    if (Number.isFinite(soonest)) scheduleStreamingSttRecovery("all-providers-cooling", soonest + 1000);
  }
  streamingSttState.status = "fallback";
  streamingSttState.provider = "none";
  streamingSttState.model = null;
  streamingSttState.sessionId = null;
  streamingSttState.fallbackReason = errors.join(" | ") || "no streaming provider configured";
  streamingSttState.fallbackCause = sttJournalModule.classifyProviderFailure(streamingSttState.fallbackReason);
  meetingSession.lastSttError = streamingSttState.fallbackReason;
  scheduleStreamingSttRecovery(options.recovery ? "preferred-providers-still-unavailable" : "initial-connect-failed");
  broadcastStatus();
  return false;
}

/**
 * Forward gated PCM to the live provider.
 *
 * `meta.speech` says whether this block is real speech or the voice gate's
 * keep-warm silence, and `meta.utteranceEnd` marks the moment the gate closed.
 * Both matter: the first keeps the stall watchdog honest, the second is what
 * tells the OpenAI realtime path where one utterance ends and the next begins.
 */
function sendPcmToStreamingStt(buffer, meta = {}) {
  if (!STREAMING_STT_ENABLED) return false;
  const ws = streamingSttState.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN || streamingSttState.status !== "live") return false;
  try {
    if (streamingSttState.provider === "openai-realtime") {
      const pcm24k = pcm16MonoResample(buffer, 16000, OPENAI_REALTIME_SAMPLE_RATE);
      if (!pcm24k.length) return false;
      ws.send(JSON.stringify({
        type: "input_audio_buffer.append",
        audio: pcm24k.toString("base64"),
      }));
      streamingSttState.openaiRealtimeAudioBytesSinceCommit += pcm24k.length;
      if (streamingSttState.openaiRealtimeUtteranceStartMs == null) {
        streamingSttState.openaiRealtimeUtteranceStartMs = Number.isFinite(Number(meta.streamStartMs))
          ? Number(meta.streamStartMs)
          : meetingVad.streamMs;
      }
      streamingSttState.openaiRealtimeUtteranceEndMs = meetingVad.streamMs;
      // ONE commit per utterance. With `turn_detection: null` each commit is a
      // separate transcription item, so committing on a 200 ms timer asked the
      // model to decode 200 ms fragments in isolation — no context, and a
      // Whisper-class model with no context answers with its most plausible
      // guess in any language it knows. The ceiling below still splits a
      // monologue so a long turn keeps streaming instead of waiting for a pause.
      const bufferedMs = streamingSttState.openaiRealtimeAudioBytesSinceCommit
        / (OPENAI_REALTIME_SAMPLE_RATE * 2) * 1000;
      if (meta.utteranceEnd === true || bufferedMs >= Math.max(2000, OPENAI_REALTIME_MAX_COMMIT_MS)) {
        sendOpenAiRealtimeCommit(ws);
      }
    } else {
      ws.send(buffer);
    }
    // Anchor BEFORE the counter moves: audioBytesSent is the provider's clock at
    // the start of this block, and meta.streamStartMs is the VAD's clock for the
    // same instant.
    recordStreamClockAnchor(meta);
    streamingSttState.audioBytesSent += buffer.length;
    streamingSttState.lastAudioSentAt = new Date().toISOString();
    // Only real speech arms the stall watchdog. Keep-warm silence moves bytes
    // but proves nothing about whether the provider is working.
    if (meta.speech !== false && Number(meta.speechBytes) !== 0) {
      const speechBytes = Number.isFinite(Number(meta.speechBytes)) ? Number(meta.speechBytes) : buffer.length;
      if (speechBytes > 0) {
        streamingSttState.speechBytesSent += speechBytes;
        streamingSttState.lastSpeechSentAt = new Date().toISOString();
      }
    }
    return true;
  } catch (error) {
    const message = safeError(error);
    streamingSttState.status = "error";
    streamingSttState.lastError = message;
    streamingSttState.fallbackReason = message;
    streamingSttState.fallbackCause = sttJournalModule.classifyProviderFailure(message);
    meetingSession.lastSttError = `${streamingSttState.provider}: ${message}`;
    noteSttProviderFailure(streamingSttState.provider, message);
    sttJournal.record("provider_error", { provider: streamingSttState.provider, message });
    broadcastStatus();
    return false;
  }
}

async function stopStreamingSttForMeeting(reason = "stop") {
  const wasLive = streamingSttState.status === "live" || streamingSttState.status === "connecting";
  const provider = streamingSttState.provider;
  const ws = streamingSttState.ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      if (provider === "deepgram") ws.send(JSON.stringify({ type: "Finalize" }));
      else if (provider === "soniox") ws.send(Buffer.alloc(0));
      else if (provider === "openai-realtime") sendOpenAiRealtimeCommit(ws);
    } catch {}
    await sleep(900);
  }
  if (streamingSttState.sonioxFinalBuffer) {
    flushSonioxFinalSegments(streamingSttState);
  }
  finishStreamingState(reason);
  return wasLive;
}

function getSttRoutingStatus({ now = Date.now() } = {}) {
  const deepgramConfigured = Boolean(getSttApiKey("deepgram"));
  const sonioxConfigured = Boolean(getSttApiKey("soniox"));
  const openaiRealtimeConfigured = Boolean(getSttApiKey("openai"));
  const groqConfigured = Boolean(getSttApiKey("groq"));
  const openaiConfigured = Boolean(getSttApiKey("openai"));
  const groqCooldownMs = Math.max(0, groqUnavailableUntil - now);
  const streamingOrder = streamingSttProviderOrder().filter((provider) => (
    (provider === "deepgram" && deepgramConfigured)
    || (provider === "openai-realtime" && openaiRealtimeConfigured)
    || (provider === "soniox" && sonioxConfigured)
  ));
  const fallbackProvider = groqConfigured ? "groq" : (openaiConfigured ? "openai" : null);
  const preferredProvider = STREAMING_STT_ENABLED && streamingOrder.length > 0
    ? streamingOrder[0]
    : (fallbackProvider || "none");
  const currentCandidate = streamingSttState.status === "live"
    ? streamingSttState.provider
    : (streamingSttState.status === "fallback"
      ? (fallbackProvider || "none")
      : (STREAMING_STT_ENABLED && streamingOrder.length > 0
      ? streamingOrder[0]
      : ((groqConfigured && groqCooldownMs === 0)
        ? "groq"
        : (openaiConfigured ? "openai" : (groqConfigured ? "groq" : "none")))));

  return {
    preferredProvider,
    currentCandidate,
    streaming: sttStreamingStatus(),
    fallbackChain: [
      ...streamingOrder,
      ...(groqConfigured ? ["groq"] : []),
      ...(openaiConfigured ? ["openai"] : []),
    ],
    fallbackProvider,
    deepgramConfigured,
    sonioxConfigured,
    openaiRealtimeConfigured,
    groqConfigured,
    openaiConfigured,
    groqCooldownMs,
    groqCooldownUntil: groqCooldownMs > 0 ? new Date(groqUnavailableUntil).toISOString() : null,
    openaiModels: OPENAI_TRANSCRIBE_MODELS,
    lastProvider: meetingSession.sttProvider || "none",
    lastModel: meetingSession.sttModel || null,
    lastError: meetingSession.lastSttError || null,
  };
}

const latestHudState = {
  1: "Aguardando sinal...",
  2: "Toque: Selecionar | Scroll ▼: Agenda",
  3: "CONECTANDO..."
};
let latestHudStateUpdatedAt = null;
let latestG2AppState = null;
let g2SimulatorState = g2DisplayCore.defaultState();
const G2_DEFAULT_SESSION_ID = "simulator";
const g2SessionStates = new Map();
const g2SessionSearchMeta = new Map();
const g2SessionSearchSequences = new Map();
const G2_MAX_SESSIONS = 32;

function normalizeG2SessionId(value) {
  const id = String(value || G2_DEFAULT_SESSION_ID).trim().replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 80);
  return id || G2_DEFAULT_SESSION_ID;
}

function reserveG2Session(sessionId) {
  const id = normalizeG2SessionId(sessionId);
  if (id === G2_DEFAULT_SESSION_ID || g2SessionStates.has(id) || g2SessionStates.size < G2_MAX_SESSIONS) return id;
  const oldest = g2SessionStates.keys().next().value;
  if (oldest) {
    g2SessionStates.delete(oldest);
    g2SessionSearchMeta.delete(oldest);
    g2SessionSearchSequences.delete(oldest);
  }
  return id;
}

function getG2SessionState(sessionId) {
  const id = reserveG2Session(sessionId);
  if (id === G2_DEFAULT_SESSION_ID) return g2SimulatorState;
  if (!g2SessionStates.has(id)) g2SessionStates.set(id, g2DisplayCore.defaultState());
  return g2SessionStates.get(id);
}

function setG2SessionState(sessionId, state) {
  const id = reserveG2Session(sessionId);
  const normalized = g2DisplayCore.normalizeState(state);
  if (id === G2_DEFAULT_SESSION_ID) g2SimulatorState = normalized;
  else g2SessionStates.set(id, normalized);
  return normalized;
}

function getG2SessionSearchMeta(sessionId) {
  const id = normalizeG2SessionId(sessionId);
  return id === G2_DEFAULT_SESSION_ID ? g2SimulatorLastSearchMeta : (g2SessionSearchMeta.get(id) || null);
}

function nextG2SessionSearchSequence(sessionId) {
  const id = normalizeG2SessionId(sessionId);
  const currentStateId = Number(getG2SessionState(id).searchRequestId || 0);
  if (id === G2_DEFAULT_SESSION_ID) {
    g2SimulatorSearchSequence = Math.max(g2SimulatorSearchSequence, currentStateId) + 1;
    return g2SimulatorSearchSequence;
  }
  const next = Math.max(Number(g2SessionSearchSequences.get(id) || 0), currentStateId) + 1;
  g2SessionSearchSequences.set(id, next);
  return next;
}

function syncG2SessionSearchSequence(sessionId, requestId) {
  const id = normalizeG2SessionId(sessionId);
  const next = Math.max(0, Number(requestId || 0));
  if (id === G2_DEFAULT_SESSION_ID) g2SimulatorSearchSequence = Math.max(g2SimulatorSearchSequence, next);
  else g2SessionSearchSequences.set(id, Math.max(Number(g2SessionSearchSequences.get(id) || 0), next));
  return next;
}

function setG2SessionSearchMeta(sessionId, meta) {
  const id = normalizeG2SessionId(sessionId);
  if (id === G2_DEFAULT_SESSION_ID) g2SimulatorLastSearchMeta = meta;
  else if (meta == null) g2SessionSearchMeta.delete(id);
  else g2SessionSearchMeta.set(id, meta);
}
let g2ClientProfiles = new Map();

async function transcribeAudio(wavBuffer, options = {}) {
  const requestedLanguage = String(options.language || "").trim().toLowerCase();
  const language = ["pt", "en", "fr"].includes(requestedLanguage)
    ? requestedLanguage
    : (options.purpose === "g2_voice_search" ? "auto" : (meetingLanguageState.mode === "manual" ? meetingLanguageState.selectedLanguage : "auto"));
  meetingSession.lastSttError = null;
  meetingSession.lastSttAt = new Date().toISOString();

  if (process.env.G2_TEST_FAKE_STT_TEXT) {
    meetingSession.sttProvider = "test";
    meetingSession.sttModel = "fake-stt";
    return process.env.G2_TEST_FAKE_STT_TEXT;
  }

  const groqKey = getSttApiKey("groq");
  if (groqKey && Date.now() >= groqUnavailableUntil) {
    try {
      meetingSession.sttProvider = "groq";
      meetingSession.sttModel = "whisper-large-v3-turbo";
      return await whisperRequest(
        "api.groq.com",
        "/openai/v1/audio/transcriptions",
        groqKey,
        wavBuffer,
        "whisper-large-v3-turbo",
        language,
      );
    } catch (e) {
      console.error("[Transcription] Groq failed, falling back to OpenAI:", e.message);
      meetingSession.lastSttError = `groq: ${e.message}`;
      groqUnavailableUntil = Date.now() + GROQ_RETRY_COOLDOWN_MS;
    }
  }

  const openaiKey = getSttApiKey("openai");
  if (openaiKey) {
    const errors = [];
    for (const model of OPENAI_TRANSCRIBE_MODELS) {
      try {
        meetingSession.sttProvider = "openai";
        meetingSession.sttModel = model;
        return await whisperRequest(
          "api.openai.com",
          "/v1/audio/transcriptions",
          openaiKey,
          wavBuffer,
          model,
          language,
        );
      } catch (e) {
        const message = `${model}: ${e.message}`;
        errors.push(message);
        console.error("[Transcription] OpenAI STT failed:", message);
        if (!/not_found|model|404/i.test(e.message)) break;
      }
    }
    meetingSession.lastSttError = errors.join(" | ");
    throw new Error(`OpenAI STT unavailable: ${meetingSession.lastSttError}`);
  }

  meetingSession.sttProvider = "none";
  meetingSession.sttModel = null;
  // The prefix "No STT API key" is matched by the transcript-health check.
  meetingSession.lastSttError = "No STT API key configured — add a free Deepgram or Groq key (Meeting Assistant → Start without paying, or System → Secrets).";
  console.error("[Transcription] No STT API key configured (Soniox, Deepgram, Groq or OpenAI).");
  return null;
}
function setupWebSocketServer(server, options = {}) {
  const activeConfigService = options.configService || configService;
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/v1/audio/stream" || url.pathname === "/v1/meeting/stream") {
      // Browsers must connect from this application, not an unrelated website.
      if (url.searchParams.has("browserCapture") && (!req.headers.origin || !sameOriginOrCli(req) || !/^[a-zA-Z0-9-]{16,80}$/.test(url.searchParams.get("browserCapture")))) { socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/v1/meeting/stream") {
      meetingClients.add(ws);
      g2ClientProfiles.set(ws, { client: "unknown", connected_at: new Date().toISOString() });
      
      // Send current HUD state on connection
      ws.send(JSON.stringify({ type: "hud_state", state: latestHudState }));
      g2SimulatorPayload({ preferLive: true })
        .then((simulator) => {
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: "g2_simulator_state", simulator }));
        })
        .catch(() => {});
      
      // The welcome frame is the whole backlog for a client that connects in
      // the middle of a meeting — a reload, a reconnect, or opening the
      // dashboard while already recording. It used to carry only flat text,
      // and the cockpit renders from `speakerSegments`, so such a client had
      // nothing to draw until the next final segment happened to land.
      ws.send(JSON.stringify({
        type: "transcript",
        sessionId: meetingSession.sessionId,
        meetingClock: meetingClock.toJSON(),
        text: liveTranscriptText(),
        committedText: committedTranscriptText(),
        partial: currentStreamingPartial(),
        partialAt: streamingSttState.lastPartialAt || null,
        translation: meetingState.translationText,
        translationEnabled: meetingSession.translationEnabled,
        displayMode: meetingDisplayState().mode,
        displayText: meetingDisplayState().text,
        displayLanguage: meetingDisplayState().language,
        ...(() => {
          // Same shape as broadcastCanonicalTranscript: `segmentWindowStart`
          // is what tells the reducer whether this is the complete transcript
          // or a window to merge over what it already holds.
          const window = transcriptStore.window();
          return {
            speakerSegments: window,
            segmentTotal: transcriptStore.finalSegments.length,
            segmentWindowStart: Math.max(0, transcriptStore.finalSegments.length - window.length),
          };
        })(),
      }));
      ws.on("close", () => {
        meetingClients.delete(ws);
        g2ClientProfiles.delete(ws);
      });
      ws.on("message", async (msg) => {
        try {
          const payload = JSON.parse(msg);

          if (payload.type === "client_hello") {
            if (payload.client === "even_hub_app" && !optionalDevices(activeConfigService).glasses) {
              ws.close(1008, "EB-Glasses is disabled in System > Devices");
              return;
            }
            const sessionId = normalizeG2SessionId(payload.sessionId);
            const profile = {
              client: payload.client || "unknown",
              appVersion: payload.appVersion || null,
              sessionId,
              userAgent: payload.userAgent || null,
              connected_at: g2ClientProfiles.get(ws)?.connected_at || new Date().toISOString(),
              last_seen_at: new Date().toISOString(),
            };
            g2ClientProfiles.set(ws, profile);
            broadcast({ type: "g2_connection", connected: isG2AppConnected(), clients: g2AppClientCount() });
            return;
          }
          
          if (payload.type === "hud_upgrade") {
            if (payload.source !== "http_cockpit" && !optionalDevices(activeConfigService).glasses) return;
            g2ClientProfiles.set(ws, {
              ...(g2ClientProfiles.get(ws) || {}),
              client: payload.source === "http_cockpit" ? "http_cockpit" : "even_hub_app",
              last_seen_at: new Date().toISOString(),
            });
            latestHudState[payload.containerID] = payload.content;
            latestHudStateUpdatedAt = new Date().toISOString();
            broadcast(payload);
            return;
          }

          if (payload.type === "g2_state") {
            if (!optionalDevices(activeConfigService).glasses) return;
            const sessionId = normalizeG2SessionId(payload.sessionId || g2ClientProfiles.get(ws)?.sessionId);
            g2ClientProfiles.set(ws, {
              ...(g2ClientProfiles.get(ws) || {}),
              client: "even_hub_app",
              sessionId,
              last_seen_at: new Date().toISOString(),
            });
            latestG2AppState = {
              ...(latestG2AppState || {}),
              ...payload.state,
              sessionId,
              updated_at: new Date().toISOString(),
            };
            if (payload.state) {
              setG2SessionState(sessionId, {
                ...getG2SessionState(sessionId),
                activePage: payload.state.activePage,
                route: payload.state.route,
                history: payload.state.history,
                selectedItemIndex: payload.state.selectedItemIndex,
                sectionIndex: payload.state.sectionIndex,
                semanticPageIndex: payload.state.semanticPageIndex,
                summaryPeriod: payload.state.summaryPeriod,
                projectId: payload.state.projectId,
                workoutCode: payload.state.workoutCode,
                exerciseId: payload.state.exerciseId,
                serviceId: payload.state.serviceId,
                revision: payload.state.revision,
                workoutSubMenu: payload.state.workoutSubMenu,
                workoutProfileSelected: payload.state.workoutProfileSelected,
                voiceSearchListening: payload.state.voiceSearchListening,
                searchStatus: payload.state.searchStatus,
                searchRequestId: payload.state.searchRequestId,
                lastGesture: payload.state.lastGesture,
                lastSearchAnswer: payload.state.lastSearchAnswer,
                lastSearchOrigin: payload.state.lastSearchOrigin,
                lastSearchQuestion: payload.state.lastSearchQuestion,
                lastSearchSourceType: payload.state.lastSearchSourceType,
                lastSearchShortAnswer: payload.state.lastSearchShortAnswer,
                lastSearchSources: payload.state.lastSearchSources,
              });
            }
            broadcast({ type: "g2_state", state: latestG2AppState, session_id: sessionId });
            return;
          }

          if (payload.type === "g2_audio_state") {
            handleG2AudioState(payload);
            broadcastStatus();
            return;
          }

          if (payload.type === "meeting_audio_chunk") {
            const result = handleMeetingAudioChunk(payload);
            if (!result.ok) {
              console.warn(`[G2 Audio] chunk ignored: ${result.reason} (${result.bytes || 0} bytes)`);
            }
            if (result.ok || result.reason !== "not_recording") broadcastStatus();
            return;
          }

          if (payload.type === "search_audio") {
            handleStreamSearchAudio(payload);
            return;
          }

          if (payload.type === "brain_search") {
            handleStreamBrainSearch(payload);
            return;
          }
          
          if (payload.type === "gesture") {
            // The app's menu sends explicit start / pause / stop (and legacy
            // toggle). All routed through the single runMeetingAction so HTTP
            // and gestures behave identically.
            if (["start", "pause", "stop", "toggle", "reset"].includes(payload.action)) {
              await runMeetingAction(payload.action, { meetingTitle: payload.meetingTitle || payload.title });
              console.log(`[HUD Gesture] ${payload.action}`);
            } else if (payload.action === "clear" || payload.eventType === 3) {
              // Clears the small HUD display only — fullTranscriptText/
              // fullTranslationText/qaLog (the export source of truth) survive.
              meetingState.transcriptText = "";
              meetingState.translationText = "";
              broadcast({ type: "transcript", text: "" });
            }
          }
          } catch (e) {
            console.error("[HUD Gesture] Falha ao processar comando:", e.message);
          }
      });
    } else if (url.pathname === "/v1/audio/stream") {
      ws.browserCaptureId = url.searchParams.get("browserCapture") || null;
      console.log(`[Audio Stream] ${ws.browserCaptureId ? "Browser" : "Desktop"} audio connected.`);
      audioCaptureSockets.add(ws);
      markAudioSourceState(AUDIO_SOURCE_PC, { active: true, requested: meetingSession.recording });
      broadcastStatus(); // tell the glasses/dashboard audio is now connected
      // If already recording, tell the newly connected capture client to start
      if (meetingSession.recording && !ws.browserCaptureId) {
        ws.send(JSON.stringify({ command: "start" }));
      }
      ws.on("message", async (msg, isBinary) => {
        if (isBinary) {
          const ownsAudio = ws.browserCaptureId ? browserAudioOwner === ws && ws.browserReady : !browserAudioOwner;
          if (ownsAudio && meetingSession.recording && msg.length > 0 && msg.length <= 32768 && msg.length % 2 === 0) rememberPcmChunk(msg, AUDIO_SOURCE_PC);
          return;
        }

        // JSON control messages from the capture client. ws can deliver text
        // frames as Buffer objects, so use the frame type instead of typeof.
        try {
          const text = Buffer.isBuffer(msg) ? msg.toString("utf8") : String(msg || "");
          const payload = JSON.parse(text);
          if (payload.type === "browser_audio_ready" && ws.browserCaptureId) {
            ws.browserReady = true;
            ws.send(JSON.stringify({ type: "browser_audio_ready" }));
            return;
          }
          if (payload.type === "voice_activity") {
            if (meetingSession.recording) answerStage.setVoice(payload);
            return;
          }
          if (payload.type === "pc_audio_state") {
            handlePcAudioState(payload);
            broadcastStatus();
            return;
          }
          // The capture is about to exit to re-open devices, and says why.
          // Until 2026-09-30 that reason existed only in its log file, so the
          // Pipeline could show "capture restarted" but never "because your
          // headset switched to Hands-Free".
          if (payload.type === "pc_audio_device_change") {
            const detail = {
              kind: String(payload.kind || "").slice(0, 20),
              from: payload.from ? String(payload.from).slice(0, 120) : null,
              to: payload.to ? String(payload.to).slice(0, 120) : null,
              appeared: Array.isArray(payload.appeared) ? payload.appeared.slice(0, 8).map((n) => String(n).slice(0, 120)) : [],
              vanished: Array.isArray(payload.vanished) ? payload.vanished.slice(0, 8).map((n) => String(n).slice(0, 120)) : [],
            };
            detail.handsFree = [detail.to, ...detail.appeared].some((name) => /hands-?free/i.test(name || ""));
            logEvent({ event: "capture_device_change", ...detail, appeared: detail.appeared.join(", "), vanished: detail.vanished.join(", ") });
            if (meetingSession.recording) sttJournal.record("capture_restart", { reason: `device change: ${detail.kind}${detail.handsFree ? " (Hands-Free)" : ""}` });
            return;
          }
          if (payload.type === "toggle") {
            await runMeetingAction("toggle");
          }
        } catch (e) {
          console.error("[Audio Stream] Falha ao processar comando:", e.message);
        }
      });
      ws.on("close", () => {
        audioCaptureSockets.delete(ws);
        if (browserAudioOwner === ws) {
          browserAudioOwner = null;
          // Closing/reloading the capture window must never leave a meeting
          // recording silently. Preserve its transcript for Resume or Save.
          if (meetingSession.recording) void runMeetingAction("pause").catch(error => console.error("Browser capture pause:", safeError(error)));
        }
        if (audioCaptureSockets.size === 0) markAudioSourceState(AUDIO_SOURCE_PC, { active: false });
        broadcastStatus(); // audio just disconnected -- make it visible
        console.log("[Audio Stream] Gravador desconectado.");
      });
    }
  });

  // Transcription loop - runs every 3 seconds (optimized for Groq chunking)
  const transcriptionInterval = setInterval(async () => {
    if (!meetingSession.recording) return;
    await transcribePendingAudio("interval");
  }, 3000);
  if (typeof transcriptionInterval.unref === "function") transcriptionInterval.unref();
}

if (require.main === module) {
  const server = createServer();
  setupWebSocketServer(server);
  server.listen(PORT, HOST, () => {
    console.log(`G2 command center provider listening on http://${HOST}:${PORT}`);
    console.log(`Agent token configured: ${AGENT_TOKEN_CONFIGURED ? "yes" : "no"} (value not printed)`);
    // Own the audio-capture lifecycle (spawn + log + auto-restart) when asked
    // to -- local meeting mode sets G2_MEETING_SPAWN_CAPTURE=1; the GCP VM does
    // not, so it never tries to capture audio it doesn't have.
    startCaptureSupervisor();
    setInterval(meetingWatchdogTick, 3000);
    if (process.env.G2_PROVIDER_BACKGROUND_JOBS !== "0") {
      // So the first screen opened does not wait for every conversation note.
      captureSummary?.warmCaptureNotes?.().catch(() => {});
      // Keep the Google Calendar cache fresh without depending on Brain Sync.
      refreshCalendarCache("startup").catch(() => {});
      const calendarTimer = setInterval(() => refreshCalendarCache("timer").catch(() => {}), CALENDAR_REFRESH_INTERVAL_MS);
      if (typeof calendarTimer.unref === "function") calendarTimer.unref();
      // Automatic prep for the next meetings, built ahead of time so opening
      // the prep panel (or starting the meeting) finds it ready. One meeting
      // at a time, never while recording.
      const prepareAutoPrep = () => {
        if (meetingSession.recording) return;
        let events = [];
        try { events = (loadDefaultMeetings() || { meetings: [] }).meetings || []; } catch { events = []; }
        autoPrep().prepareUpcoming(events, { withinHours: 20, max: 4, isBusy: () => meetingSession.recording })
          .then((built) => { if (built.length) console.log(`[Auto Prep] ${built.length} prep(s): ${built.map((p) => p.title).join(" | ")}`); })
          .catch((error) => console.warn("[Auto Prep] falhou:", safeError(error)));
      };
      const autoPrepFirst = setTimeout(prepareAutoPrep, 3 * 60 * 1000);
      const autoPrepTimer = setInterval(prepareAutoPrep, 30 * 60 * 1000);
      if (typeof autoPrepFirst.unref === "function") autoPrepFirst.unref();
      if (typeof autoPrepTimer.unref === "function") autoPrepTimer.unref();
      // A health export saved to the OneDrive inbox from the iPhone imports by
      // itself, even if no screen asks for the summary.
      // The meetings-only edition (tools/edition.js) does not start the jobs
      // of the areas it hides.
      const bootEdition = currentEdition();
      if (edition.runsBackgroundJob(bootEdition, "health_inbox")) {
        const healthTimer = setInterval(() => { try { healthService().scanInbox(); } catch { /* next tick */ } }, 10 * 60 * 1000);
        if (typeof healthTimer.unref === "function") healthTimer.unref();
      }
      // Keep external Todoist edits visible without waiting for a manual Brain
      // Sync. /sync is incremental after the first cursor and refreshes at most
      // once every five minutes; the manager coalesces overlapping requests.
      if (edition.runsBackgroundJob(bootEdition, "todoist")) startTodoistAutoRefresh({ timeoutMs: 12000 });
      // The capture server is started once per login and died silently twice,
      // for days each time. Only the personal install owns it (the EB-Web test
      // copy and the VM must not start one on its port).
      if (INSTANCE_KIND === "personal" && edition.runsBackgroundJob(bootEdition, "capture_watchdog") && String(process.env.EVEN_CAPTURE_WATCHDOG || "").trim() !== "0") {
        try {
          const capture = configService.get("integrations.capture", {}) || {};
          require("./conversation_capture_watchdog").createCaptureWatchdog({
            host: capture.host || "127.0.0.1",
            port: Number(capture.port) || 4025,
            scriptPath: path.join(__dirname, "conversation_capture_server.js"),
            cwd: path.join(__dirname, ".."),
            logDir: path.join(__dirname, "..", "99_Config", "logs"),
          }).start();
        } catch (error) {
          console.error("[capture-watchdog]", error.message);
        }
      }
      // Keep the vault search index warm in a worker thread. Previously the first
      // (or first post-TTL) search rebuilt it on the main thread, ~15s of blocking
      // fs work on a OneDrive-backed vault — the app looked frozen, and searches
      // felt broken. The foreground now always finds a warm cache.
      if (process.env.G2_VAULT_INDEX_WARMER !== "0") {
        vaultIndexWarmer.start({ firstDelayMs: 1000 });
      }
      // The speech-to-text vocabulary reads every action note (~0.7 s of sync
      // fs), so it is refreshed only while nothing is being recorded.
      const refreshSttVocabulary = () => {
        if (meetingSession.recording) return;
        try { sttVocabulary.refreshVocabulary(); } catch (error) { console.error("[stt-vocabulary]", error.message); }
      };
      setTimeout(refreshSttVocabulary, 20_000).unref?.();
      setInterval(refreshSttVocabulary, 6 * 60 * 60 * 1000).unref?.();
      // Warm the architecture model too, so the first open of the page is instant.
      if (process.env.G2_ARCHITECTURE_WARM !== "0" && edition.runsBackgroundJob(bootEdition, "architecture_warm")) {
        setTimeout(() => architectureModel.warm(), 4000).unref?.();
      }
    }
  });
}

// Both halves of the provider clock, reset together — which is exactly what a
// reconnect does. Resetting the anchors while leaving audioBytesSent behind
// would map every later timestamp from a base the new stream never had.
function resetStreamClockAnchors() {
  streamingSttState.clockAnchors = [];
  streamingSttState.audioBytesSent = 0;
  streamingSttState.textLagMs = null;
  streamingSttState.textLagAvgMs = null;
}
function streamingSttStateForTests() { return streamingSttState; }

module.exports = {
  // What the history reader and the download buttons show for a section.
  extractMeetingSection,
  // The clock mapping is exported for its regression suite: it is the fix for
  // the transcript that "worked fine and then suddenly stopped", and it must
  // stay testable without standing up a meeting.
  meetingWatchdogTick,
  callEndedForMs,
  audioReceivedRatio,
  g2HeavyContextForTests: g2HeavyContext,
  invalidateSnapshotContextForTests: invalidateSnapshotContext,
  // The watchdog reads a module-local timestamp; the suite needs to place it.
  setLastAudioChunkAtForTests(value) { lastAudioChunkAt = value; },
  recordStreamClockAnchor,
  providerMsToVadMs,
  // The minimum window the audio-evidence gate may judge. Exported because the
  // 60 ms windows it exists to reject were 82% of one meeting's suppressions.
  adjudicableWindow,
  resetStreamClockAnchors,
  streamingSttStateForTests,
  // The link between "the VAD heard a person" and "the health machine knows it".
  // Exported so the dead-air suite can prove that link with real PCM instead of
  // asserting on a hand-set flag.
  rememberPcmChunk,
  contentToText,
  // The gate that stops a clipped query being answered as though it were a
  // question. Exported for its regression suite.
  isAnswerableQuery,
  // Dead-air recovery pacing: the fix for a meeting whose first 130 seconds
  // were never transcribed. Exported so the timeline can be asserted.
  streamingRecoveryDelayMs,
  // The ladder's three self-harming behaviours, each exported for the suite that
  // proves it is fixed. All three were measured on real meetings, not imagined:
  //   scheduleStreamingSttRecovery — an armed 120 s upgrade probe used to block
  //     the 1.5 s dead-air retry, costing 118 s and 115 s in one 29-minute
  //     meeting on 2026-09-14.
  //   demoteStreamingSttToFallback / hasAlternativeStreamingProvider — demoting
  //     used to park the only provider that worked.
  //   noteSttProviderFailure / sttCooldownRemainingMs — the cooldown map the
  //     other two are judged against.
  scheduleStreamingSttRecovery,
  clearStreamingSttRecovery,
  demoteStreamingSttToFallback,
  hasAlternativeStreamingProvider,
  noteSttProviderFailure,
  sttCooldownRemainingMs,
  createServer,
  allowedOrigin,
  hostHeaderAllowed,
  isToolResultContinuation,
  latestUserPrompt,
  wantsDetailedSurface,
  isExplicitWorkItemListing,
  isInformativeMeeting,
  answerBrainQuestion,
  answerStreamSearch,
  buildDashboardSnapshot,
  defaultVoiceSettings,
  defaultUiSettings,
  normalizeTranscriptFontSize,
  normalizeTranscriptAlignment,
  setupWebSocketServer,
  exportMeetingTranscript,
  enqueueTranslation,
  translateToLanguage,
  meetingTranslator,
  // Test helper: returns the current tail of the serialized translation chain so
  // tests can await all in-flight translation jobs deterministically.
  awaitTranslations: () => translationChain,
  getMeetingStatus,
  runMeetingAction,
  resetMeetingSession,
  meetingState,
  meetingSession,
  runtimeLanguageDetector,
  qaEngine,
  answerStage,
  createActionFromQaEvent,
  // Test seams for the capture-health/observability work.
  computeMeetingHealth,
  restartCapture,
  captureState,
  handleMeetingAudioChunk,
  handleG2AudioState,
  handlePcAudioState,
  // The live set of PC capture sockets, so health tests can model "capture is
  // connected" without opening a real WebSocket.
  audioCaptureSocketsForTests: () => audioCaptureSockets,
  audioSourceStats,
  activeAudioSource,
  getSttRoutingStatus,
  streamingSttProviderOrder,
  sttStreamingStatus,
  meetingDisplayState,
  parseDeepgramStreamingMessage,
  appendSonioxFinalTokens,
  flushSonioxFinalSegments,
  closeStreamingSocket,
  broadcastStreamingPartial,
  handleStreamingFinalText,
  popSonioxFinalBuffer,
  commitMeetingTranscriptText,
  liveTranscriptText,
  currentStreamingPartial,
  buildSonioxStartConfig,
  buildOpenAiRealtimeSessionUpdate,
  pcm16MonoResample,
  handleOpenAiRealtimeTranscriptionEvent,
  streamingSttState,
  // Transcription subsystem internals, exported for tests and diagnostics.
  transcriptStore,
  meetingClock,
  meetingVad,
  meetingLanguageState,
  runtimeLanguageDetector,
  flushCanonicalTranscript,
  streamingSttStaleReason,
  demoteStreamingSttToFallback,
  // Meeting naming: exported so the title heuristic and the local-time stamp
  // can be tested without saving a real meeting.
  inferMeetingTitle,
  localMeetingStamp,
  // Shareable per-conversation diagnostics.
  sttJournal,
  buildSttDiagnosticReport,
  sttDiagnosticReportFileFor,
  noteSttProviderFailure,
  clearSttProviderCooldown,
  sttCooldownRemainingMs,
  probeForPreferredStreamingProvider,
  openStreamingSocket,
  adoptStreamingSocket,
  sendPcmToStreamingStt,
  sendOpenAiRealtimeCommit,
  handleStreamingMessage,
  __transcribePendingAudio: transcribePendingAudio,
  __setLastAudioChunkAt: (t) => { lastAudioChunkAt = t; },
  __setLastTranscriptUpdateAt: (t) => { lastTranscriptUpdateAt = t; },
  __suppressCaptureSideEffects: (v) => { captureSideEffectsSuppressed = v !== false; },
};

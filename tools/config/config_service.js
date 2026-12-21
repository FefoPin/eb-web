"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { atomicWriteJson, ensureDirectory, readJsonFile } = require("./atomic_file");
const { LegacyAdapter } = require("./legacy_adapter");
const { assertPortableObject, redactObject } = require("./redaction");
const {
  CONFIG_VERSION,
  PUBLIC_SCHEMA,
  SECRET_DEFINITIONS,
  deepClone,
  deepMerge,
  defaultConfig,
  effectiveAiConfig,
  validateConfig,
} = require("./schema");
const { createDefaultSecretStore } = require("./secret_store");

function platformDataDirectory(env = process.env, homeDirectory = os.homedir()) {
  if (env.EVEN_BRAIN_DATA_DIR?.trim()) return path.resolve(env.EVEN_BRAIN_DATA_DIR.trim());
  if (process.platform === "win32") return path.join(env.LOCALAPPDATA || path.join(homeDirectory, "AppData", "Local"), "EvenBrain");
  if (process.platform === "darwin") return path.join(homeDirectory, "Library", "Application Support", "EvenBrain");
  return path.join(env.XDG_DATA_HOME || path.join(homeDirectory, ".local", "share"), "even-brain");
}

function getPath(object, dottedPath, fallback = undefined) {
  const value = String(dottedPath || "").split(".").filter(Boolean).reduce((current, key) => current && current[key], object);
  return value === undefined ? fallback : value;
}

function setPath(object, dottedPath, value) {
  const parts = String(dottedPath).split(".").filter(Boolean);
  let current = object;
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (!current[parts[index]] || typeof current[parts[index]] !== "object") current[parts[index]] = {};
    current = current[parts[index]];
  }
  current[parts[parts.length - 1]] = value;
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

function functionalView(config) {
  return {
    configVersion: config.configVersion,
    profile: config.profile,
    storage: config.storage,
    ai: effectiveAiConfig(config),
    transcription: config.transcription,
    integrations: config.integrations,
    devices: config.devices,
    server: config.server,
    features: config.features,
    advanced: config.advanced,
  };
}

function changedPaths(before, after, prefix = "") {
  const changed = [];
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const key of keys) {
    const next = prefix ? `${prefix}.${key}` : key;
    const left = before?.[key];
    const right = after?.[key];
    if (left && right && typeof left === "object" && typeof right === "object" && !Array.isArray(left) && !Array.isArray(right)) {
      changed.push(...changedPaths(left, right, next));
    } else if (JSON.stringify(left) !== JSON.stringify(right)) {
      changed.push(next);
    }
  }
  return changed;
}

function changeRequirement(paths) {
  const declared = new Map();
  for (const section of PUBLIC_SCHEMA.sections || []) {
    for (const field of section.fields || []) declared.set(field.key, field.change || "live");
  }
  const rank = { live: 0, reconnect_required: 1, restart_required: 2, repackage_required: 3 };
  let outcome = "live";
  for (const changed of paths) {
    let requirement = declared.get(changed);
    if (!requirement && (changed.startsWith("devices.g2.") || changed.startsWith("devices.iphone.remoteBaseUrl"))) requirement = "repackage_required";
    if (!requirement && (changed.startsWith("server.") || changed.startsWith("advanced."))) requirement = "restart_required";
    if (!requirement && (changed.startsWith("ai.") || changed.startsWith("transcription.") || changed.startsWith("integrations.") || changed.startsWith("storage."))) requirement = "reconnect_required";
    requirement ||= "live";
    if (rank[requirement] > rank[outcome]) outcome = requirement;
  }
  return outcome;
}

function environmentOverlay(env) {
  const overlay = {};
  const string = (name, key) => { if (env[name]?.trim()) setPath(overlay, key, env[name].trim()); };
  const number = (name, key) => { if (env[name] !== undefined && Number.isFinite(Number(env[name]))) setPath(overlay, key, Number(env[name])); };
  string("G2_KNOWLEDGE_VAULT", "storage.vaultPath");
  string("G2_MEETING_TIMEZONE", "profile.timezone");
  string("G2_STATIC_HOST", "server.host");
  number("G2_STATIC_PORT", "server.port");
  string("G2_NOTEBOOKLM_BRIDGE_URL", "integrations.notebooklm.bridgeUrl");
  string("OUTLOOK_CALENDAR_LABEL", "integrations.outlook.label");
  number("OUTLOOK_SYNC_DAYS_AHEAD", "integrations.outlook.daysAhead");
  if (env.GOOGLE_CALENDAR_IDS?.trim()) setPath(overlay, "integrations.google.calendarIds", env.GOOGLE_CALENDAR_IDS.split(",").map((item) => item.trim()).filter(Boolean));
  if (env.G2_STREAMING_STT_PROVIDERS?.trim()) setPath(overlay, "transcription.providerPriority", env.G2_STREAMING_STT_PROVIDERS.split(",").map((item) => item.trim()).filter(Boolean));
  return overlay;
}

class ConfigService {
  constructor(options = {}) {
    this.projectRoot = path.resolve(options.projectRoot || path.join(__dirname, "..", ".."));
    this.homeDirectory = path.resolve(options.homeDirectory || os.homedir());
    this.env = options.env || process.env;
    this.legacyEnabled = this.env.EVEN_BRAIN_NO_LEGACY !== "1";
    this.dataDirectory = path.resolve(options.dataDirectory || platformDataDirectory(this.env, this.homeDirectory));
    this.settingsFile = options.settingsFile || path.join(this.dataDirectory, "config", "settings.json");
    this.appConfigFile = options.appConfigFile || path.join(this.projectRoot, "config", "app.json");
    this.migrationReportFile = options.migrationReportFile || path.join(this.dataDirectory, "migrations", "legacy-v1-report.json");
    this.secretStore = options.secretStore || createDefaultSecretStore(this.dataDirectory, this.env);
    this.legacy = options.legacyAdapter || new LegacyAdapter({ projectRoot: this.projectRoot, homeDirectory: this.homeDirectory, env: this.env });
    this.cliOverrides = options.cliOverrides || {};
    this.loaded = false;
    this.config = null;
    this.layers = {};
    this.legacyFallbacks = new Set();
  }

  _readSettings() {
    if (!fs.existsSync(this.settingsFile)) return null;
    try { return readJsonFile(this.settingsFile); }
    catch (error) {
      const backup = `${this.settingsFile}.bak`;
      if (fs.existsSync(backup)) return readJsonFile(backup);
      throw new Error(`Invalid Even Brain settings: ${error.message}`);
    }
  }

  loadSync(options = {}) {
    const legacyOnly = this.legacyEnabled && this.env.EVEN_BRAIN_DISABLE_NEW_CONFIG === "1";
    const autoMigrate = this.legacyEnabled && options.autoMigrate !== false && this.env.EVEN_BRAIN_NO_AUTO_MIGRATE !== "1" && !legacyOnly;
    let user = legacyOnly ? this.legacy.discoverSettings().config : this._readSettings();
    if (!user && autoMigrate) {
      const migration = this.migrateLegacySync({ dryRun: false });
      if (migration.activated) user = this._readSettings();
    }
    const app = fs.existsSync(this.appConfigFile) ? readJsonFile(this.appConfigFile, {}) : {};
    const environment = environmentOverlay(this.env);
    const merged = deepMerge(deepMerge(deepMerge(defaultConfig(), app || {}), user || {}), deepMerge(environment, this.cliOverrides));
    const validation = validateConfig(merged);
    if (!validation.ok) {
      const detail = validation.errors.map((entry) => `${entry.path}: ${entry.message}`).join("; ");
      throw new Error(`Even Brain configuration is invalid: ${detail}`);
    }
    this.config = validation.value;
    this.layers = { defaults: true, app: Boolean(app && Object.keys(app).length), user: Boolean(user) && !legacyOnly, legacy: legacyOnly, environment: Object.keys(environment).length > 0, cli: Object.keys(this.cliOverrides).length > 0 };
    this.loaded = true;
    return this.config;
  }

  ensureLoaded() { if (!this.loaded) this.loadSync(); return this; }

  get(dottedPath, fallback) { this.ensureLoaded(); return getPath(this.config, dottedPath, fallback); }
  getAppConfig() { this.ensureLoaded(); return deepClone({ server: this.config.server, features: this.config.features, advanced: this.config.advanced }); }
  getUserSettings() { this.ensureLoaded(); return deepClone({ profile: this.config.profile, storage: this.config.storage, devices: this.config.devices }); }
  getIntegrationConfig() { this.ensureLoaded(); return deepClone(this.config.integrations); }
  getEffectiveAiConfig() { this.ensureLoaded(); return effectiveAiConfig(this.config); }
  validate(candidate) { return validateConfig(candidate); }

  setupStatus() {
    this.ensureLoaded();
    const vaultRequired = this.config.integrations.obsidian.enabled;
    const vault = String(this.config.storage.vaultPath || "").trim();
    const vaultReady = !vaultRequired || (vault && fs.existsSync(vault) && fs.statSync(vault).isDirectory());
    return {
      required: !vaultReady,
      ready: Boolean(vaultReady),
      reasons: vaultReady ? [] : ["obsidian_vault_required"],
    };
  }

  _environmentSecret(id) {
    const definition = SECRET_DEFINITIONS[id];
    if (!definition) return null;
    for (const name of definition.env || []) {
      const value = this.env[name];
      if (typeof value === "string" && value.trim()) return { value: value.trim(), source: `environment:${name}` };
    }
    return null;
  }

  // The user keeps keys in ~/.openclaw/<name>-api-key.txt (shortcuts to them sit
  // in a desktop folder) and updates them there. The SecretStore used to win
  // forever, so a renewed key in that file was silently ignored while the old
  // one kept failing (2026-10-06: Anthropic "credit balance too low"). A key
  // file NEWER than the stored entry is imported and used. Checked at most
  // every 30 s per secret; a failed import never breaks the stored key.
  _newerKeyFile(id, stored) {
    if (!this.legacyEnabled || this.env.EVEN_BRAIN_NO_LEGACY === "1") return null;
    const files = SECRET_DEFINITIONS[id]?.files || [];
    if (!files.length || !this.legacy?.openClawDirectory) return null;
    this._keyFileChecks = this._keyFileChecks || new Map();
    const last = this._keyFileChecks.get(id);
    if (last && Date.now() - last.at < 30_000) return last.value;
    let value = null;
    try {
      const updatedAt = Date.parse(this.secretStore.status(id)?.updatedAt || "") || 0;
      for (const name of files) {
        const file = path.join(this.legacy.openClawDirectory, name);
        if (!fs.existsSync(file)) continue;
        const mtime = fs.statSync(file).mtimeMs;
        const text = fs.readFileSync(file, "utf8").trim();
        if (mtime > updatedAt && text.length >= 15 && !/\s/.test(text) && text !== stored) {
          this.secretStore.set(id, text);
          value = text;
          console.warn(`[config] ${SECRET_DEFINITIONS[id].label || id}: newer key file ${name} imported into the secret store.`);
        }
        break;
      }
    } catch { value = null; }
    this._keyFileChecks.set(id, { at: Date.now(), value });
    return value;
  }

  getSecret(id) {
    if (!SECRET_DEFINITIONS[id]) throw new Error("Unknown secret ID");
    const environment = this._environmentSecret(id);
    if (environment) return environment.value;
    if (this.legacyEnabled && this.env.EVEN_BRAIN_DISABLE_NEW_CONFIG === "1") {
      const legacy = this.legacy.secretValue(id);
      if (legacy) return legacy.value;
    }
    const stored = this.secretStore.get(id);
    if (stored) {
      const newer = this._newerKeyFile(id, stored);
      return newer || stored;
    }
    if (!this.legacyEnabled) return null;
    if (this.secretStore.isLegacyBlocked?.(id)) return null;
    const legacy = this.legacy.secretValue(id);
    if (legacy) {
      this.legacyFallbacks.add(id);
      return legacy.value;
    }
    return null;
  }

  secretStatus(id) {
    if (!SECRET_DEFINITIONS[id]) throw new Error("Unknown secret ID");
    const environment = this._environmentSecret(id);
    if (environment) return { configured: true, source: "environment", backend: "runtime", updatedAt: null };
    if (this.legacyEnabled && this.env.EVEN_BRAIN_DISABLE_NEW_CONFIG === "1") {
      const legacy = this.legacy.secretValue(id);
      if (legacy) return { configured: true, source: "legacy_rollback", backend: "legacy_read_only", updatedAt: null };
    }
    const stored = this.secretStore.status(id);
    if (stored.configured) return { ...stored, source: "secret_store" };
    if (this.legacyEnabled && !this.secretStore.isLegacyBlocked?.(id) && this.legacy.secretValue(id)) return { configured: true, source: "legacy", backend: "legacy_read_only", updatedAt: null };
    return { configured: false, source: stored.backend || "not_configured", backend: stored.backend || null, updatedAt: stored.updatedAt || null };
  }

  setSecret(id, value) {
    if (!SECRET_DEFINITIONS[id]) throw new Error("Unknown secret ID");
    this.secretStore.set(id, value);
    return this.secretStatus(id);
  }

  deleteSecret(id) {
    if (!SECRET_DEFINITIONS[id]) throw new Error("Unknown secret ID");
    this.secretStore.delete(id);
    return this.secretStatus(id);
  }

  importGoogleOAuthCredentials(payload) {
    this.ensureLoaded();
    const credentials = payload?.installed || payload?.web;
    if (!credentials || typeof credentials !== "object") {
      throw Object.assign(new Error("Choose a Google OAuth client JSON file (Desktop app recommended)."), { statusCode: 400 });
    }
    const clientId = String(credentials.client_id || "").trim();
    const clientSecret = String(credentials.client_secret || "").trim();
    if (!clientId || !clientId.endsWith(".apps.googleusercontent.com") || !clientSecret) {
      throw Object.assign(new Error("The Google JSON must contain a valid client_id and client_secret."), { statusCode: 400 });
    }
    const secretSnapshot = this.secretStore.snapshot?.();
    try {
      this.setSecret("integrations.google.client_secret", clientSecret);
      const saved = this.update({ integrations: { google: { clientId, enabled: true } } });
      return {
        clientId,
        applicationType: payload.installed ? "desktop" : "web",
        secret: this.secretStatus("integrations.google.client_secret"),
        revision: saved.config.revision,
        change: saved.change,
      };
    } catch (error) {
      if (secretSnapshot && this.secretStore.restore) this.secretStore.restore(secretSnapshot);
      throw error;
    }
  }

  secretStatuses() {
    return Object.entries(SECRET_DEFINITIONS).map(([id, definition]) => ({ id, label: definition.label, group: definition.group, clientCredential: !!definition.clientCredential, ...this.secretStatus(id) }));
  }

  publicConfig() {
    this.ensureLoaded();
    const legacyEdition = /(?:^|[\\/])even g2 legacy$/i.test(this.projectRoot);
    return redactObject({
      configVersion: CONFIG_VERSION,
      revision: this.config.revision,
      config: deepClone(this.config),
      effectiveAi: this.getEffectiveAiConfig(),
      secrets: this.secretStatuses(),
      setup: this.setupStatus(),
      dataDirectory: this.dataDirectory,
      layers: { ...this.layers },
      migration: this.migrationStatus(),
      legacyFallbacks: [...this.legacyFallbacks],
      installation: {
        id: legacyEdition ? "legacy" : "new",
        label: legacyEdition ? "Even Brain Legacy" : "Even Brain New",
        projectRoot: this.projectRoot,
        canonicalNotesRoot: this.config.storage.vaultPath || this.projectRoot,
      },
    });
  }

  schema() { return deepClone(PUBLIC_SCHEMA); }

  update(patch) {
    this.ensureLoaded();
    assertPortableObject(patch);
    const candidate = deepMerge(this.config, patch || {});
    candidate.configVersion = CONFIG_VERSION;
    candidate.revision = Number(this.config.revision || 0) + 1;
    const validation = validateConfig(candidate);
    if (!validation.ok) {
      const error = new Error("Configuration validation failed");
      error.validation = validation;
      throw error;
    }
    const paths = changedPaths(this.config, validation.value).filter((entry) => entry !== "revision");
    atomicWriteJson(this.settingsFile, validation.value, { mode: 0o600 });
    const previousTimezone = this.config.profile.timezone;
    this.config = validation.value;
    // The variable was projected from this setting at start. Left stale, every
    // reader (and the next load) would keep the old zone until a restart.
    if (this.projectedTimezone && this.projectedTimezone.G2_MEETING_TIMEZONE === previousTimezone) {
      this.projectedTimezone.G2_MEETING_TIMEZONE = this.config.profile.timezone;
    }
    this.layers.user = true;
    return { config: deepClone(this.config), validation, change: changeRequirement(paths), changedPaths: paths };
  }

  ensureInitialized() {
    if (fs.existsSync(this.settingsFile)) return this.loadSync({ autoMigrate: false });
    const validation = validateConfig(defaultConfig());
    atomicWriteJson(this.settingsFile, validation.value, { mode: 0o600 });
    this.loaded = false;
    return this.loadSync({ autoMigrate: false });
  }

  exportPortable() {
    this.ensureLoaded();
    const portable = { exportVersion: 1, exportedAt: new Date().toISOString(), config: deepClone(this.config) };
    assertPortableObject(portable);
    return portable;
  }

  previewImport(payload) {
    const incoming = payload?.config || payload;
    assertPortableObject(incoming);
    const candidate = deepMerge(this.config || defaultConfig(), incoming || {});
    candidate.configVersion = CONFIG_VERSION;
    const validation = validateConfig(candidate);
    const current = this.config || defaultConfig();
    const changed = changedPaths(current, validation.value).filter((entry) => entry !== "revision");
    const changes = changed.map((entry) => ({ path: entry, before: deepClone(getPath(current, entry, null)), after: deepClone(getPath(validation.value, entry, null)) }));
    return { ok: validation.ok, validation, changed, changes, change: changeRequirement(changed), candidate: validation.ok ? validation.value : null };
  }

  applyImport(payload) {
    const preview = this.previewImport(payload);
    if (!preview.ok) {
      const error = new Error("Imported configuration is invalid");
      error.validation = preview.validation;
      throw error;
    }
    return { ...this.update(preview.candidate), changed: preview.changed };
  }

  migrateLegacySync(options = {}) {
    if (!this.legacyEnabled) return { activated: false, reason: "legacy_disabled" };
    if (fs.existsSync(this.settingsFile) && !options.force) return { activated: false, reason: "already_migrated", report: this.migrationStatus() };
    const discovery = this.legacy.discoverSettings();
    if (!discovery.legacyDetected) return { activated: false, reason: "no_legacy_configuration" };
    const validation = validateConfig(discovery.config);
    if (!validation.ok) return { activated: false, reason: "validation_failed", validation };

    const secretResults = [];
    const secretVerification = [];
    const secretSnapshot = !options.dryRun && this.secretStore.snapshot ? this.secretStore.snapshot() : null;
    try {
      for (const id of Object.keys(SECRET_DEFINITIONS)) {
        const legacy = this.legacy.secretValue(id);
        if (!legacy) continue;
        if (!options.dryRun) this.secretStore.set(id, legacy.value);
        secretVerification.push({ id, value: legacy.value });
        secretResults.push({ id, migrated: !options.dryRun, equal: options.dryRun, source: legacy.source.split(/[\\/]/).pop(), fingerprint: fingerprint(legacy.value) });
      }
      if (!options.dryRun) {
        for (let index = 0; index < secretVerification.length; index += 1) {
          secretResults[index].equal = this.secretStore.get(secretVerification[index].id) === secretVerification[index].value;
        }
      }
    } catch (error) {
      if (secretSnapshot) this.secretStore.restore(secretSnapshot);
      throw error;
    }

    const candidate = deepClone(validation.value);
    candidate.revision = 1;
    const beforeView = functionalView(validation.value);
    let staged = candidate;
    const candidateFile = `${this.settingsFile}.migration-candidate`;
    if (!options.dryRun) {
      try {
        atomicWriteJson(candidateFile, candidate, { mode: 0o600 });
        staged = readJsonFile(candidateFile);
      } catch (error) {
        if (secretSnapshot) this.secretStore.restore(secretSnapshot);
        throw error;
      } finally {
        try { if (fs.existsSync(candidateFile)) fs.unlinkSync(candidateFile); } catch {}
      }
    }
    const stagedValidation = validateConfig(staged);
    const afterView = stagedValidation.ok ? functionalView(stagedValidation.value) : {};
    const settingsChecks = Object.keys(beforeView).map((key) => ({
      key,
      equal: JSON.stringify(beforeView[key]) === JSON.stringify(afterView[key]),
    }));
    const comparisonOk = stagedValidation.ok && settingsChecks.every((entry) => entry.equal) && secretResults.every((entry) => entry.equal);
    const report = {
      reportVersion: 1,
      configVersion: CONFIG_VERSION,
      generatedAt: new Date().toISOString(),
      dryRun: Boolean(options.dryRun),
      activated: false,
      legacySources: discovery.sources.map((source) => source.split(/[\\/]/).pop()),
      settings: { checked: settingsChecks.length, equal: settingsChecks.filter((entry) => entry.equal).length, comparisons: settingsChecks },
      secrets: { discovered: secretResults.length, equal: secretResults.filter((entry) => entry.equal).length, items: secretResults },
    };

    if (!options.dryRun && comparisonOk) {
      try {
        atomicWriteJson(this.settingsFile, candidate, { mode: 0o600 });
        const reloaded = readJsonFile(this.settingsFile);
        const reloadValidation = validateConfig(reloaded);
        if (!reloadValidation.ok || JSON.stringify(functionalView(reloadValidation.value)) !== JSON.stringify(beforeView)) {
          throw new Error("Migrated configuration failed functional reload comparison");
        }
        report.activated = true;
      } catch (error) {
        if (secretSnapshot) this.secretStore.restore(secretSnapshot);
        throw error;
      }
    } else if (!options.dryRun && secretSnapshot) {
      this.secretStore.restore(secretSnapshot);
    }
    if (!options.dryRun) atomicWriteJson(this.migrationReportFile, report, { mode: 0o600 });
    return { activated: report.activated, reason: comparisonOk ? (options.dryRun ? "dry_run" : "migrated") : "comparison_failed", report };
  }

  migrationStatus() {
    try { return readJsonFile(this.migrationReportFile, null); } catch { return { activated: false, reason: "invalid_migration_report" }; }
  }

  projectRuntimeEnvironment(target = process.env) {
    this.ensureLoaded();
    const ai = this.getEffectiveAiConfig();
    const set = (name, value) => { if ((target[name] === undefined || target[name] === "") && value !== undefined && value !== null && value !== "") target[name] = String(value); };
    set("G2_KNOWLEDGE_VAULT", this.config.storage.vaultPath);
    if (!target.G2_MEETING_TIMEZONE) this.projectedTimezone = target;
    set("G2_MEETING_TIMEZONE", this.config.profile.timezone);
    set("G2_STATIC_HOST", this.config.server.host);
    set("G2_STATIC_PORT", this.config.server.port);
    set("G2_STREAMING_STT_PROVIDERS", this.config.transcription.providerPriority.join(","));
    set("G2_NOTEBOOKLM_BRIDGE_URL", this.config.integrations.notebooklm.bridgeUrl);
    set("GOOGLE_CALENDAR_IDS", this.config.integrations.google.calendarIds.join(","));
    set("OUTLOOK_CALENDAR_LABEL", this.config.integrations.outlook.label);
    set("OUTLOOK_SYNC_DAYS_AHEAD", this.config.integrations.outlook.daysAhead);
    set("G2_HAIKU_MODEL", ai.roles.generalFast?.anthropic);
    set("G2_GLM_MODEL", ai.roles.generalFast?.glm);
    set("G2_GEMINI_MODEL", ai.roles.generalFast?.gemini);
    set("G2_COMPLEX_MODEL", ai.roles.generalStrong?.anthropic);
    const models = this.config.transcription.advanced?.models || {};
    set("G2_SONIOX_STT_MODEL", models.soniox);
    set("G2_DEEPGRAM_STT_MODEL", models.deepgram);
    set("G2_OPENAI_REALTIME_TRANSCRIBE_MODEL", models.openaiRealtime);
    set("G2_OPENAI_TRANSCRIBE_MODEL", models.openaiBatch);
    return target;
  }
}

let defaultService = null;
function getDefaultConfigService(options = {}) {
  if (!defaultService || options.reset) defaultService = new ConfigService(options);
  return defaultService;
}
function resetDefaultConfigService() { defaultService = null; }

module.exports = {
  ConfigService,
  environmentOverlay,
  getDefaultConfigService,
  getPath,
  platformDataDirectory,
  resetDefaultConfigService,
  setPath,
};

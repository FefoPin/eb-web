"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { atomicWriteJson, ensureDirectory, readJsonFile } = require("./atomic_file");

const DPAPI_ENTROPY = "EvenBrain.SecretStore.v1";

class MemorySecretStore {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
    this.blocked = new Set();
    this.updatedAt = new Map();
  }

  get(id) { return this.blocked.has(id) ? null : (this.values.get(id) || null); }
  has(id) { return !this.blocked.has(id) && Boolean(this.values.get(id)); }
  isLegacyBlocked(id) { return this.blocked.has(id); }
  set(id, value) {
    const clean = String(value || "").trim();
    if (!clean) throw new Error("Secret value cannot be empty");
    this.values.set(id, clean);
    this.blocked.delete(id);
    this.updatedAt.set(id, new Date().toISOString());
    return this.status(id);
  }
  delete(id) {
    this.values.delete(id);
    this.blocked.add(id);
    this.updatedAt.set(id, new Date().toISOString());
    return this.status(id);
  }
  status(id) { return { configured: this.has(id), backend: "memory", updatedAt: this.updatedAt.get(id) || null }; }
  snapshot() { return { values: new Map(this.values), blocked: new Set(this.blocked), updatedAt: new Map(this.updatedAt) }; }
  restore(snapshot) {
    this.values = new Map(snapshot.values);
    this.blocked = new Set(snapshot.blocked);
    this.updatedAt = new Map(snapshot.updatedAt);
  }
}

class JsonSecretStore {
  constructor(file, options = {}) {
    this.file = file;
    this.backend = options.backend || "local_secret_file";
    this.mode = options.mode || 0o600;
  }

  _load() {
    const loaded = readJsonFile(this.file, null);
    if (!loaded) return { version: 1, protection: this.backend, secrets: {} };
    if (loaded.version !== 1 || !loaded.secrets || typeof loaded.secrets !== "object") throw new Error("Invalid secret-store format");
    return loaded;
  }

  _save(data) {
    ensureDirectory(path.dirname(this.file));
    return atomicWriteJson(this.file, data, { mode: this.mode });
  }

  get(id) {
    const entry = this._load().secrets[id];
    if (!entry || entry.disabled) return null;
    return typeof entry.value === "string" ? entry.value : null;
  }

  has(id) { return Boolean(this.get(id)); }
  isLegacyBlocked(id) { return this._load().secrets[id]?.disabled === true; }

  set(id, value) {
    const clean = String(value || "").trim();
    if (!clean) throw new Error("Secret value cannot be empty");
    const data = this._load();
    data.secrets[id] = { value: clean, updatedAt: new Date().toISOString() };
    this._save(data);
    return this.status(id);
  }

  delete(id) {
    const data = this._load();
    data.secrets[id] = { disabled: true, updatedAt: new Date().toISOString() };
    this._save(data);
    return this.status(id);
  }

  status(id) {
    const entry = this._load().secrets[id];
    return { configured: Boolean(entry && !entry.disabled && entry.value), backend: this.backend, updatedAt: entry?.updatedAt || null };
  }
  snapshot() { return { exists: fs.existsSync(this.file), data: this._load() }; }
  restore(snapshot) {
    if (!snapshot.exists) {
      if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
      return;
    }
    this._save(snapshot.data);
  }
}

class DpapiSecretStore {
  constructor(file, options = {}) {
    this.file = file;
    this.powershell = options.powershell || "powershell.exe";
    this.entropy = options.entropy || DPAPI_ENTROPY;
    this.decryptedCache = null;
    this.cacheSignature = null;
  }

  _load() {
    const loaded = readJsonFile(this.file, null);
    if (!loaded) return { version: 1, protection: "windows-dpapi-current-user", secrets: {} };
    if (loaded.version !== 1 || loaded.protection !== "windows-dpapi-current-user" || !loaded.secrets || typeof loaded.secrets !== "object") {
      throw new Error("Invalid DPAPI secret-store format");
    }
    return loaded;
  }

  _save(data) {
    ensureDirectory(path.dirname(this.file));
    return atomicWriteJson(this.file, data, { mode: 0o600 });
  }

  _dpapi(operation, input) {
    const protect = operation === "protect";
    const script = protect
      ? `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $raw=[Console]::In.ReadToEnd(); $bytes=[Text.Encoding]::UTF8.GetBytes($raw); $entropy=[Text.Encoding]::UTF8.GetBytes('${this.entropy}'); $cipher=[Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($cipher))`
      : `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $raw=[Console]::In.ReadToEnd(); $cipher=[Convert]::FromBase64String($raw); $entropy=[Text.Encoding]::UTF8.GetBytes('${this.entropy}'); $plain=[Security.Cryptography.ProtectedData]::Unprotect($cipher,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))`;
    const result = spawnSync(this.powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      input: String(input), encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024,
    });
    if (result.status !== 0) throw new Error(`Windows secure storage failed (${operation})`);
    return String(result.stdout || "");
  }

  _signature() {
    try {
      const stat = fs.statSync(this.file);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch { return "missing"; }
  }

  _decryptAll(data) {
    const signature = this._signature();
    if (this.decryptedCache && this.cacheSignature === signature) return this.decryptedCache;
    const encrypted = Object.fromEntries(Object.entries(data.secrets)
      .filter(([, entry]) => entry && !entry.disabled && entry.ciphertext)
      .map(([id, entry]) => [id, entry.ciphertext]));
    if (!Object.keys(encrypted).length) {
      this.decryptedCache = new Map();
      this.cacheSignature = signature;
      return this.decryptedCache;
    }
    const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $raw=[Console]::In.ReadToEnd(); $items=$raw|ConvertFrom-Json; $entropy=[Text.Encoding]::UTF8.GetBytes('${this.entropy}'); $out=[ordered]@{}; foreach($p in $items.PSObject.Properties){$cipher=[Convert]::FromBase64String([string]$p.Value); $plain=[Security.Cryptography.ProtectedData]::Unprotect($cipher,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser); $out[$p.Name]=[Text.Encoding]::UTF8.GetString($plain)}; [Console]::Out.Write(($out|ConvertTo-Json -Compress))`;
    const result = spawnSync(this.powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      input: JSON.stringify(encrypted), encoding: "utf8", windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error("Windows secure storage failed (unprotect)");
    const plain = JSON.parse(String(result.stdout || "{}"));
    this.decryptedCache = new Map(Object.entries(plain));
    this.cacheSignature = signature;
    return this.decryptedCache;
  }

  get(id) {
    const data = this._load();
    const entry = data.secrets[id];
    if (!entry || entry.disabled || !entry.ciphertext) return null;
    return this._decryptAll(data).get(id) || null;
  }

  has(id) {
    const entry = this._load().secrets[id];
    return Boolean(entry && !entry.disabled && entry.ciphertext);
  }

  isLegacyBlocked(id) { return this._load().secrets[id]?.disabled === true; }

  set(id, value) {
    const clean = String(value || "").trim();
    if (!clean) throw new Error("Secret value cannot be empty");
    const data = this._load();
    const ciphertext = this._dpapi("protect", clean);
    data.secrets[id] = { ciphertext, updatedAt: new Date().toISOString() };
    this._save(data);
    if (this._dpapi("unprotect", ciphertext) !== clean) throw new Error("Windows secure storage verification failed");
    this.decryptedCache = null;
    this.cacheSignature = null;
    return this.status(id);
  }

  delete(id) {
    const data = this._load();
    data.secrets[id] = { disabled: true, updatedAt: new Date().toISOString() };
    this._save(data);
    this.decryptedCache = null;
    this.cacheSignature = null;
    return this.status(id);
  }

  status(id) {
    const entry = this._load().secrets[id];
    return { configured: Boolean(entry && !entry.disabled && entry.ciphertext), backend: "windows_dpapi", updatedAt: entry?.updatedAt || null };
  }
  snapshot() { return { exists: fs.existsSync(this.file), data: this._load() }; }
  restore(snapshot) {
    if (!snapshot.exists) {
      if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
    } else {
      this._save(snapshot.data);
    }
    this.decryptedCache = null;
    this.cacheSignature = null;
  }
}

function createDefaultSecretStore(dataDirectory, env = process.env) {
  const requested = String(env.EVEN_BRAIN_SECRET_BACKEND || "").trim().toLowerCase();
  if (requested === "memory") return new MemorySecretStore();
  if (requested === "file" || process.platform !== "win32") {
    return new JsonSecretStore(path.join(dataDirectory, "secrets", "secrets.json"));
  }
  return new DpapiSecretStore(path.join(dataDirectory, "secrets", "secrets.dpapi.json"));
}

module.exports = { DpapiSecretStore, JsonSecretStore, MemorySecretStore, createDefaultSecretStore };

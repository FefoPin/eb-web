#!/usr/bin/env node
"use strict";

// The shareable installation starts the web server alone. Device services are
// explicit opt-ins and private state lives outside the source checkout.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { ConfigService } = require("./config/config_service");
const { optionalDevices } = require("./optional_devices");
const { audioCapturePlatform } = require("./meeting_audio_platform");
const { resolveEdition } = require("./edition");

function prepareEnvironment(env = process.env, projectRoot = path.join(__dirname, ".."), platform = process.platform) {
  const runtimeEnv = { ...env, EVEN_BRAIN_NO_AUTO_MIGRATE: "1", EVEN_BRAIN_NO_LEGACY: "1" };
  const service = new ConfigService({ projectRoot, env: runtimeEnv });
  service.loadSync({ autoMigrate: false });
  const vault = path.resolve(service.get("storage.vaultPath", "") || path.join(service.dataDirectory, "vault"));
  const relative = path.relative(path.resolve(projectRoot), vault);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Choose a vault outside the code folder (G2_KNOWLEDGE_VAULT or System > Configuration).");
  }
  fs.mkdirSync(vault, { recursive: true });
  for (const folder of ["00_Inbox", "20_Trabalho/Reunioes", "50_Conhecimento", "80_Acoes", "99_Config"]) {
    fs.mkdirSync(path.join(vault, folder), { recursive: true });
  }
  if (!service.get("storage.vaultPath", "")) service.update({ storage: { vaultPath: vault } });
  runtimeEnv.G2_KNOWLEDGE_VAULT = vault;
  runtimeEnv.MOBILE_MEETING_STORAGE_DIR = env.MOBILE_MEETING_STORAGE_DIR || path.join(vault, "PersonalCommandCenter", "03_MobileMeetings");
  runtimeEnv.G2_STATIC_HOST = service.get("server.host", "127.0.0.1");
  runtimeEnv.G2_STATIC_PORT = String(service.get("server.port", 4011));
  runtimeEnv.G2_STATIC_LOG_FILE = path.join(service.dataDirectory, "logs", "eb-web.log");
  // The Windows desktop capture mixes the microphone and system output.
  const audio = audioCapturePlatform(env, platform);
  runtimeEnv.G2_MEETING_AUDIO_BACKEND = audio.backend;
  runtimeEnv.G2_MEETING_SPAWN_CAPTURE = audio.browserRequired ? "0" : (env.G2_MEETING_SPAWN_CAPTURE || "1");
  runtimeEnv.EVEN_BRAIN_DATA_DIR = service.dataDirectory;
  return { env: runtimeEnv, service, vault };
}

// `--meetings` saves the meetings-only edition (transcript + tips, nothing
// else); `--full` saves the full edition back. Without either flag the saved
// choice is used. See tools/edition.js.
function applyEditionFlag(prepared, argv = process.argv) {
  const wantsMeetings = argv.includes("--meetings");
  const wantsFull = argv.includes("--full");
  if (wantsMeetings && wantsFull) throw new Error("Choose either --meetings or --full.");
  if (wantsMeetings || wantsFull) prepared.service.update({ features: { edition: wantsMeetings ? "meetings" : "full" } });
  const edition = resolveEdition(prepared.service, prepared.env);
  prepared.env.EB_EDITION = edition;
  return edition;
}

function main() {
  const prepared = prepareEnvironment();
  const edition = applyEditionFlag(prepared);
  const mobile = process.argv.includes("--mobile");
  const capture = process.argv.includes("--capture");
  if (mobile && capture) throw new Error("Choose either --mobile or --capture for a companion process.");
  if (mobile && !optionalDevices(prepared.service).mobile) {
    throw new Error("Enable EB-Glasses and EB-Mobile in System > Devices before starting the companion server.");
  }
  if (capture && !prepared.service.get("features.conversationIngestion", false)
      && !prepared.service.get("integrations.chatgpt.enabled", false)
      && !prepared.service.get("integrations.claude.enabled", false)) {
    throw new Error("Enable conversation capture in System > Integrations before starting it.");
  }
  const script = capture ? "conversation_capture_server.js" : mobile ? "mobile-meetings/mobile_meeting_server.cjs" : "g2_static_provider.js";
  if (!mobile && !capture) {
    const base = `http://${prepared.env.G2_STATIC_HOST}:${prepared.env.G2_STATIC_PORT}`;
    console.log(edition === "meetings"
      ? `EB-Web (meetings only): ${base}/v1/meeting/dashboard\nMini window: ${base}/v1/meeting/mini\nVault: ${prepared.vault}`
      : `EB-Web: ${base}/v1/dashboard\nVault: ${prepared.vault}`);
  }
  const child = spawn(process.execPath, [path.join(__dirname, script)], {
    env: prepared.env, stdio: "inherit", windowsHide: true,
  });
  child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
  child.on("exit", (code) => { process.exitCode = code == null ? 1 : code; });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(`EB-Web: ${error.message}`); process.exitCode = 1; }
}
module.exports = { prepareEnvironment, applyEditionFlag };

"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
const GATES = [
  "browser_audio_capture", "browser_audio_integration", "start_ebweb",
  "meeting_abandon_watchdog", "meeting_ladder_recovery", "meeting_filename",
  "meeting_lifecycle_ebweb", "meeting_dead_air_recovery", "adjudicable_window",
  "meeting_dashboard_render_latch", "streaming_clock_alignment", "transcript_reliability",
  "transcript_store", "provider_health", "log_rotation", "vault_index_warmer",
  "vault_path_containment", "scan_secrets", "runtime_paths", "optional_devices",
  "action_suggestions", "suggestion_engine", "user_timezone", "config/key_test",
  "answer_stage", "answer_stage_routes",
  "meeting_system_audio_lane", "public_install_generic", "meeting_transcript_latency",
];
const files = GATES.map((name) => `tools/${name}.test.js`);
for (const file of files) {
  if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`Missing regression gate: ${file}`);
}
const env = { ...process.env, NODE_ENV: "test", G2_MEETING_SPAWN_CAPTURE: "0" };
for (const key of Object.keys(env)) {
  if (/(?:API_KEY|APIKEY|AUTH_TOKEN|ACCESS_TOKEN|RELAY_TOKEN)$/.test(key) || /^(?:EVEN|G2)_.*(?:DIR|PATH|TOKEN|KEY)$/.test(key)) delete env[key];
}
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ebweb-gates-"));
env.G2_KNOWLEDGE_VAULT = path.join(scratch, "vault");
env.EVEN_BRAIN_DATA_DIR = path.join(scratch, "settings");
env.EVEN_BRAIN_NO_LEGACY = "1";
env.EVEN_BRAIN_NO_AUTO_MIGRATE = "1";
fs.mkdirSync(env.G2_KNOWLEDGE_VAULT);
try {
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], { cwd: ROOT, env, stdio: "inherit" });
  console.log(`${GATES.length} EB-Web regression gates: ${result.status === 0 ? "passed" : "failed"}`);
  process.exitCode = result.status === 0 ? 0 : 1;
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

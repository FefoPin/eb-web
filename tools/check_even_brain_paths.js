const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { getDefaultConfigService } = require("./config/config_service");

const ROOT = path.resolve(path.join(__dirname, ".."));
const runtimePaths = require("./runtime_paths");

function existsType(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) return "directory";
    if (stat.isFile()) return "file";
    return "other";
  } catch {
    return null;
  }
}

function canRead(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function checkPath(label, relativeOrAbsolute, expectedType, recommendedFix, options = {}) {
  const filePath = path.isAbsolute(relativeOrAbsolute)
    ? relativeOrAbsolute
    : runtimePaths.vaultPath(relativeOrAbsolute);
  const actualType = existsType(filePath);
  let status = "OK";
  let issue = "";

  if (!actualType) {
    status = options.optional ? "missing_optional" : "missing";
    issue = "Path does not exist.";
  } else if (expectedType && actualType !== expectedType) {
    status = "wrong_path";
    issue = `Expected ${expectedType}, found ${actualType}.`;
  } else if (!canRead(filePath)) {
    status = "permission_issue";
    issue = "Path exists but is not readable.";
  }

  return {
    label,
    path: filePath,
    expected_type: expectedType || "any",
    status,
    issue,
    recommended_fix: status === "OK" ? "" : recommendedFix,
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    return { error: error.message };
  }
}

function summarizeObsidianPlugins() {
  const communityFile = runtimePaths.vaultPath(".obsidian", "community-plugins.json");
  const pluginsDir = runtimePaths.vaultPath(".obsidian", "plugins");
  const enabled = fs.existsSync(communityFile) ? readJsonSafe(communityFile) : [];
  const enabledSet = new Set(Array.isArray(enabled) ? enabled : []);
  const installed = fs.existsSync(pluginsDir)
    ? fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : [];
  return installed.sort().map((id) => ({
    id,
    installed: true,
    enabled: enabledSet.has(id),
    config_exists: fs.existsSync(path.join(pluginsDir, id, "data.json")),
  }));
}

function checkLocalUrl(port = 4011, timeoutMs = 700) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({
        label: "local cockpit URL",
        path: `http://127.0.0.1:${port}/v1/dashboard`,
        expected_type: "url",
        status: res.statusCode >= 200 && res.statusCode < 500 ? "OK" : "wrong_path",
        issue: res.statusCode >= 200 && res.statusCode < 500 ? "" : `HTTP ${res.statusCode}`,
        recommended_fix: res.statusCode >= 200 && res.statusCode < 500 ? "" : "Start Even Brain with tools/start_even_brain.ps1.",
      });
    });
    req.on("error", (error) => resolve({
      label: "local cockpit URL",
      path: `http://127.0.0.1:${port}/v1/dashboard`,
      expected_type: "url",
      status: "missing",
      issue: error.message,
      recommended_fix: "Start Even Brain with tools/start_even_brain.ps1.",
    }));
    req.on("timeout", () => {
      req.destroy(new Error("health check timeout"));
    });
  });
}

function validatePathsSync(options = {}) {
  const port = Number(options.port || process.env.G2_STATIC_PORT || 4011);
  const checks = [
    checkPath("project root", ROOT, "directory", "Run from the Even G2 workspace."),
    checkPath("Obsidian vault root", runtimePaths.vaultRoot(), "directory", "Set G2_KNOWLEDGE_VAULT to the vault root."),
    checkPath("00_Inbox", "00_Inbox", "directory", "Create 00_Inbox for quick notes and RAG chat logs."),
    checkPath("20_Trabalho/Reunioes", path.join("20_Trabalho", "Reunioes"), "directory", "Create the meetings folder or update calendar/meeting config."),
    checkPath("70_Treinos", "70_Treinos", "directory", "Create 70_Treinos or update workout documentation path.", { optional: true }),
    checkPath("80_Acoes", "80_Acoes", "directory", "Create 80_Acoes for action notes."),
    checkPath("90_Imports", "90_Imports", "directory", "Create 90_Imports for imported knowledge sources."),
    checkPath("99_Config", "99_Config", "directory", "Create 99_Config for Even Brain state and docs."),
    checkPath("search-index.json", path.join("99_Config", "search-index.json"), "file", "Run brain sync or vault indexing.", { optional: true }),
    checkPath("knowledge-manifest.json", path.join("99_Config", "knowledge-manifest.json"), "file", "Run the knowledge manifest/index step.", { optional: true }),
    checkPath("knowledge-catalog.sqlite", path.join("99_Config", "knowledge-catalog.sqlite"), "file", "Build the knowledge catalog if SQLite search is enabled.", { optional: true }),
    checkPath("notebooklm-sync-state.json", path.join("99_Config", "notebooklm-sync-state.json"), "file", "Run NotebookLM sync if that integration is enabled.", { optional: true }),
    checkPath("Google Calendar cache", path.join("99_Config", "google-calendar-events.json"), "file", "Run Google Calendar sync or connect Google credentials.", { optional: true }),
    checkPath("brain sync state", path.join("99_Config", "brain-sync-state.json"), "file", "Run node tools/brain_sync.js run.", { optional: true }),
    checkPath("quick actions log", path.join("99_Config", "quick-actions-log.json"), "file", "Execute any quick action once; optional.", { optional: true }),
    checkPath("Even Brain icon", path.join(ROOT, "assets", "branding", "even-brain.ico"), "file", "Restore the stable icon used by the desktop shortcut.", { optional: true }),
    checkPath("provider script", path.join(ROOT, "tools", "g2_static_provider.js"), "file", "Restore tools/g2_static_provider.js."),
    checkPath("cockpit HTML", path.join(ROOT, "tools", "brain_dashboard.html"), "file", "Restore tools/brain_dashboard.html."),
    checkPath("launcher PowerShell", path.join(ROOT, "tools", "start_even_brain.ps1"), "file", "Create tools/start_even_brain.ps1.", { optional: true }),
    checkPath("launcher BAT wrapper", path.join(ROOT, "tools", "start_even_brain.bat"), "file", "Create tools/start_even_brain.bat.", { optional: true }),
    checkPath("Even Hub app manifest", path.join(ROOT, "tools", "meeting-hub-app", "app.json"), "file", "Restore Even Hub app manifest.", { optional: true }),
    checkPath("Even Hub app entry", path.join(ROOT, "tools", "meeting-hub-app", "index.html"), "file", "Restore Even Hub app index.", { optional: true }),
    checkPath("Even Hub package output", path.join(ROOT, "tools", "meeting-hub-app", "even-brain.ehpk"), "file", "Run npm --prefix tools/meeting-hub-app run pack.", { optional: true }),
    checkPath("Primary workout plan", path.join("PersonalCommandCenter", "02_Workouts", "workouts.json"), "file", "Configure a workout plan when enabling workouts.", { optional: true }),
    checkPath("Secondary workout plan", path.join("PersonalCommandCenter", "02_Workouts", "workouts_secondary.json"), "file", "Restore workouts_secondary.json if Secondary profile is enabled.", { optional: true }),
    checkPath("Primary workout session", path.join("PersonalCommandCenter", "02_Workouts", "current-session.json"), "file", "Create default workout session.", { optional: true }),
    checkPath("Secondary workout session", path.join("PersonalCommandCenter", "02_Workouts", "current-session-secondary.json"), "file", "Create default Secondary session if needed.", { optional: true }),
  ];

  const missing = checks.filter((item) => item.status === "missing" || item.status === "wrong_path" || item.status === "permission_issue");
  const optionalMissing = checks.filter((item) => item.status === "missing_optional");
  let tokenStatus = { configured: false, source: "not_configured" };
  try { tokenStatus = getDefaultConfigService({ projectRoot: ROOT }).secretStatus("agents.even_brain.token"); } catch {}

  return {
    ok: missing.length === 0,
    generated_at: new Date().toISOString(),
    root: ROOT,
    vault_root: runtimePaths.vaultRoot(),
    port,
    summary: {
      total: checks.length,
      ok: checks.filter((item) => item.status === "OK").length,
      missing: checks.filter((item) => item.status === "missing").length,
      missing_optional: optionalMissing.length,
      wrong_path: checks.filter((item) => item.status === "wrong_path").length,
      permission_issue: checks.filter((item) => item.status === "permission_issue").length,
    },
    credentials: {
      even_ai_token_configured: tokenStatus.configured,
      even_ai_token_source: tokenStatus.source,
      real_values_printed: false,
    },
    obsidian_plugins: summarizeObsidianPlugins(),
    checks,
  };
}

async function validatePaths(options = {}) {
  const result = validatePathsSync(options);
  if (options.checkUrl !== false) {
    const urlCheck = await checkLocalUrl(result.port, options.urlTimeoutMs || 700);
    result.checks.push(urlCheck);
    result.summary.total += 1;
    result.summary[urlCheck.status] = (result.summary[urlCheck.status] || 0) + 1;
    result.ok = result.ok && urlCheck.status === "OK";
  }
  return result;
}

function printHuman(result) {
  console.log(`Even Brain path validation (${result.generated_at})`);
  console.log(`Root: ${result.root}`);
  console.log(`OK: ${result.summary.ok}/${result.summary.total}`);
  console.log("");
  for (const item of result.checks) {
    const fix = item.recommended_fix ? ` | fix: ${item.recommended_fix}` : "";
    console.log(`${item.status.padEnd(16)} ${item.label} -> ${item.path}${item.issue ? ` | ${item.issue}` : ""}${fix}`);
  }
  console.log("");
  console.log(`Token configured: ${result.credentials.even_ai_token_configured ? "yes" : "no"} (value not printed)`);
}

async function runCli(argv) {
  const json = argv.includes("--json");
  const noUrl = argv.includes("--no-url");
  const result = await validatePaths({ checkUrl: !noUrl });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(result);
  }
  process.exitCode = result.ok ? 0 : 1;
}

if (require.main === module) {
  runCli(process.argv).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  ROOT,
  validatePaths,
  validatePathsSync,
};

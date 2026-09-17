// Path containment on the two endpoints that read a caller-supplied file path.
//
// Both used a bare `resolved.startsWith(vaultRoot)`. path.resolve() adds no
// separator boundary, so that also accepts any SIBLING directory sharing the
// prefix: with a vault root of "…\Even G2", a path resolving to
// "…\Even G2-private\x.md" passed the check and the file was served.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const test = require("node:test");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const PORT = 4104;
const BASE = `http://127.0.0.1:${PORT}`;

async function waitForHealth(proc) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    assert.equal(proc.exitCode, null, "provider exited before health check");
    try {
      const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(800) });
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("provider did not become healthy");
}

test("file endpoints use the selected external vault and reject paths outside it", async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "eb-web-external-vault-"));
  const vault = path.join(temporary, "vault");
  const relativeNote = "20_Trabalho/Reunioes/synthetic-meeting.md";
  const note = path.join(vault, relativeNote);
  const content = "# Synthetic meeting\n\n## Transcricao\nA synthetic external-vault meeting.\n";
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, content);
  fs.writeFileSync(note.replace(/\.md$/, ".diagnostics.json"), JSON.stringify({
    synthetic: true, session: { id: 1 }, causes: [], providers: [], counters: {}, timeline: [],
  }));
  const proc = spawn(process.execPath, ["tools/g2_static_provider.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      G2_KNOWLEDGE_VAULT: vault,
      EVEN_BRAIN_DATA_DIR: path.join(temporary, "settings"),
      EVEN_BRAIN_NO_LEGACY: "1",
      EVEN_BRAIN_NO_AUTO_MIGRATE: "1",
      G2_STATIC_LOG_FILE: path.join(temporary, "provider.log"),
      OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", ANTHROPC_API_KEY: "", GEMINI_API_KEY: "", GLM_API_KEY: "", GROQ_API_KEY: "",
      SONIOX_API_KEY: "", DEEPGRAM_API_KEY: "", TODOIST_API_TOKEN: "", GOOGLE_CALENDAR_ACCESS_TOKEN: "", GOOGLE_REFRESH_TOKEN: "",
      G2_STATIC_HOST: "127.0.0.1",
      G2_STATIC_PORT: String(PORT),
      G2_MEETING_SPAWN_CAPTURE: "0",
      G2_STREAMING_STT: "0",
      G2_NOTEBOOKLM_FALLBACK_ENABLED: "false",
      G2_TEST_DISABLE_INTERACTION_LOG: "1",
      G2_PROVIDER_BACKGROUND_JOBS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForHealth(proc);

    for (const endpoint of ["/v1/g2/contract", "/v1/mobile/sumexamples"]) {
      const response = await fetch(`${BASE}${endpoint}`);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).reason, "device_disabled");
    }
    const enable = await fetch(`${BASE}/v1/config/settings`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ devices: { g2: { enabled: true }, iphone: { enabled: true } } }),
    });
    assert.equal(enable.status, 200);
    assert.equal((await fetch(`${BASE}/v1/g2/contract`)).status, 200);
    assert.equal((await fetch(`${BASE}/v1/mobile/sumexamples`)).status, 200);
    await fetch(`${BASE}/v1/config/settings`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ devices: { g2: { enabled: false } } }),
    });
    assert.equal((await fetch(`${BASE}/v1/g2/contract`)).status, 404);
    assert.equal((await fetch(`${BASE}/v1/mobile/sumexamples`)).status, 404);
    assert.equal((await fetch(`${BASE}/v1/meeting/status`)).status, 200);
    const created = await fetch(`${BASE}/v1/notes`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Synthetic external note", content: "Only in the test vault." }),
    });
    assert.equal(created.status, 201);
    const createdNote = await created.json();
    assert.equal(createdNote.file, "00_Inbox/Synthetic external note.md");
    assert.match(fs.readFileSync(path.join(vault, createdNote.file), "utf8"), /Only in the test vault/);

    const vaultName = path.basename(vault);
    const escapes = [
      // The sibling that shares the prefix — the whole point of this fix.
      `../${vaultName}-private/secret.md`,
      // A sibling with no separator at all after the prefix.
      `../${vaultName}Extra/secret.md`,
      // Plain traversal, which the old check already caught.
      "../../secret.md",
      "../../../Windows/System32/drivers/etc/hosts.md",
    ];

    for (const file of escapes) {
      for (const endpoint of ["/v1/meeting/download", "/v1/meeting/diagnostics/report"]) {
        const url = `${BASE}${endpoint}?file=${encodeURIComponent(file)}`;
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
        assert.equal(
          response.status,
          400,
          `${endpoint} must reject ${file} as an invalid path, got ${response.status}`,
        );
        const body = await response.json();
        assert.match(String(body.error || ""), /invalid/i, `${endpoint} rejected ${file} for the wrong reason`);
      }
      const reprocess = await fetch(`${BASE}/v1/meeting/reprocess`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ file }), signal: AbortSignal.timeout(5000),
      });
      assert.equal(reprocess.status, 400, "reprocess must reject external paths too");
    }

    const download = await fetch(`${BASE}/v1/meeting/download?file=${encodeURIComponent(relativeNote)}`);
    assert.equal(download.status, 200, "download must resolve against the chosen external vault");
    assert.equal(await download.text(), content);
    const report = await fetch(`${BASE}/v1/meeting/diagnostics/report?file=${encodeURIComponent(relativeNote)}`);
    assert.equal(report.status, 200, "diagnostics must resolve the sidecar in the chosen external vault");
    assert.equal((await report.json()).report.synthetic, true);
    const reprocess = await fetch(`${BASE}/v1/meeting/reprocess`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: relativeNote }), signal: AbortSignal.timeout(5000),
    });
    assert.equal(reprocess.status, 202, "reprocess must find the existing note in the chosen external vault");

    // The guard must not have become so strict that real files stop resolving.
    // A path inside the vault gets past validation: 404 (no such meeting) or
    // 200 (it exists) both prove containment accepted it; 400 would mean the
    // check now rejects legitimate paths.
    for (const endpoint of ["/v1/meeting/download", "/v1/meeting/diagnostics/report"]) {
      const url = `${BASE}${endpoint}?file=${encodeURIComponent("20_Trabalho/Reunioes/does-not-exist.md")}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      assert.notEqual(response.status, 400, `${endpoint} rejected a legitimate in-vault path`);
    }

    // Non-.md is refused on the download path regardless of location.
    const notMarkdown = await fetch(
      `${BASE}/v1/meeting/download?file=${encodeURIComponent(".env")}`,
      { signal: AbortSignal.timeout(5000) },
    );
    assert.equal(notMarkdown.status, 400);
  } finally {
    proc.kill();
    await new Promise((resolve) => proc.on("exit", resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

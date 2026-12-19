const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Redirect runtime queue + log off the real Vault BEFORE the module loads.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "even-capture-srv-"));
process.env.EVEN_CAPTURE_QUEUE_DIR = path.join(TMP, "queue");
process.env.EVEN_CAPTURE_LOG_FILE = path.join(TMP, "capture.log");
process.env.EVEN_CAPTURE_SETTINGS_FILE = path.join(TMP, "settings.json");
process.env.EVEN_CAPTURE_TELEMETRY_FILE = path.join(TMP, "telemetry.json");
process.env.EVEN_CAPTURE_ALERTS_FILE = path.join(TMP, "capture-alerts.json");
process.env.EVEN_CAPTURE_PENDING_FILE = path.join(TMP, "pending.jsonl");
process.env.EVEN_CAPTURE_ACTIONS_DIR = path.join(TMP, "acoes");
process.env.EVEN_CAPTURE_INBOX_DIR = path.join(TMP, "inbox");
// The local Antigravity / Claude Code pollers would otherwise read the real
// installs and write their notes into the real vault.
process.env.EB_ANTIGRAVITY_DIR = path.join(TMP, "no-antigravity");
process.env.EB_CLAUDE_CODE_DIR = path.join(TMP, "no-claude-code");

const server = require("./conversation_capture_server");
const { createHandler, drainQueue } = server;
const server_module = server;

const QUEUE_DIR = process.env.EVEN_CAPTURE_QUEUE_DIR;
const QUEUE_FILE = path.join(QUEUE_DIR, "capture-queue.jsonl");
const PROCESSING_FILE = `${QUEUE_FILE}.processing`;

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// A pre-cutoff item drains to skipped_before_cutoff (no Vault write) and the
// queue ends empty — proving the claim/drain cycle removes processed items.
test("drain empties the queue for a processed item", async () => {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const item = {
    payload: { provider: "chatgpt", conversation_id: "drain-test-1", updated_at: "2026-01-01T00:00:00Z", messages: [{ role: "user", text: "old thread pre cutoff" }] },
    received_at: new Date().toISOString(),
  };
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(item) + "\n");
  await drainQueue();
  const left = fs.existsSync(QUEUE_FILE) ? fs.readFileSync(QUEUE_FILE, "utf8").trim() : "";
  assert.equal(left, "");
  assert.ok(!fs.existsSync(PROCESSING_FILE));
});

// A leftover .processing file from a simulated crash is folded back in and drained,
// so a crash mid-drain never loses a captured payload.
test("a leftover processing file is recovered and drained", async () => {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const orphan = {
    payload: { provider: "claude", conversation_id: "orphan-1", updated_at: "2026-01-01T00:00:00Z", messages: [{ role: "user", text: "orphaned pre cutoff item" }] },
    received_at: new Date().toISOString(),
  };
  fs.writeFileSync(PROCESSING_FILE, JSON.stringify(orphan) + "\n");
  // A fresh item also present in the live queue.
  const fresh = {
    payload: { provider: "claude", conversation_id: "fresh-1", updated_at: "2026-01-01T00:00:00Z", messages: [{ role: "user", text: "fresh pre cutoff item" }] },
    received_at: new Date().toISOString(),
  };
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(fresh) + "\n");
  await drainQueue();
  const left = fs.existsSync(QUEUE_FILE) ? fs.readFileSync(QUEUE_FILE, "utf8").trim() : "";
  assert.equal(left, "");
  assert.ok(!fs.existsSync(PROCESSING_FILE));
});

const TOKEN = "test-token-abc123";

function listen() {
  const server = http.createServer(createHandler(TOKEN));
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, { method = "GET", pathName = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      { host: "127.0.0.1", port, path: pathName, method, headers: { ...headers, ...(data ? { "Content-Type": "application/json" } : {}) } },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          let parsed = null;
          try { parsed = buf ? JSON.parse(buf) : null; } catch { /* not JSON, e.g. the userscript */ }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: buf });
        });
      }
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

test("health endpoint is open and reports the service", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, { pathName: "/v1/capture/health" });
    assert.equal(res.status, 200);
    assert.equal(res.body.service, "conversation-capture");
  } finally {
    server.close();
  }
});

test("capture without a token is rejected", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, {
      method: "POST",
      pathName: "/v1/capture",
      body: { provider: "chatgpt", conversation_id: "x-1", messages: [{ role: "user", text: "hello there" }] },
    });
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});

test("capture with a wrong token is rejected", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, {
      method: "POST",
      pathName: "/v1/capture",
      headers: { Authorization: "Bearer nope" },
      body: { provider: "chatgpt", conversation_id: "x-1", messages: [{ role: "user", text: "hello there" }] },
    });
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});

test("a request from a disallowed origin is forbidden", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, {
      method: "POST",
      pathName: "/v1/capture",
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: "https://evil.example.com" },
      body: { provider: "chatgpt", conversation_id: "x-1", messages: [{ role: "user", text: "hello there" }] },
    });
    assert.equal(res.status, 403);
  } finally {
    server.close();
  }
});

test("a malformed payload is rejected with 422 before queueing", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, {
      method: "POST",
      pathName: "/v1/capture",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: { provider: "chatgpt" },
    });
    assert.equal(res.status, 422);
    assert.equal(res.body.ok, false);
  } finally {
    server.close();
  }
});

test("a valid capture from an allowed origin is accepted and queued", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, {
      method: "POST",
      pathName: "/v1/capture",
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: "https://claude.ai" },
      body: {
        // updated_at is well before the cutoff so the async drain will classify
        // this as skipped_before_cutoff and never write into the real Vault.
        provider: "claude",
        conversation_id: "server-test-conv-9999",
        title: "server test",
        updated_at: "2026-01-01T00:00:00Z",
        messages: [{ role: "user", text: "does the server accept this?" }, { role: "assistant", text: "yes it does" }],
      },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.status, "queued");
    assert.equal(res.headers["access-control-allow-origin"], "https://claude.ai");
  } finally {
    server.close();
  }
});

test("preflight from an allowed origin returns permissive CORS", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, {
      method: "OPTIONS",
      pathName: "/v1/capture",
      headers: { Origin: "https://chatgpt.com", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(res.status, 204);
  } finally {
    server.close();
  }
});

// --- settings, telemetry and calendar ---------------------------------------

test("settings default to auto-approval and can be toggled", async () => {
  const { server, port } = await listen();
  try {
    const initial = await request(port, { pathName: "/v1/capture/settings", headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.settings.auto_approve, true);
    assert.equal(initial.body.settings.llm_digests, true);

    const off = await request(port, {
      method: "POST",
      pathName: "/v1/capture/settings",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: { auto_approve: false },
    });
    assert.equal(off.status, 200);
    assert.equal(off.body.settings.auto_approve, false);
    assert.equal(off.body.settings.llm_digests, true); // untouched keys survive
    assert.equal(server_module.loadSettings().auto_approve, false);

    // Restore, so later tests / the real runtime keep the default.
    await request(port, {
      method: "POST",
      pathName: "/v1/capture/settings",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: { auto_approve: true },
    });
  } finally {
    server.close();
  }
});

test("settings require a token", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, { pathName: "/v1/capture/settings" });
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});

test("userscript telemetry is recorded per provider and surfaced in status", async () => {
  const { server, port } = await listen();
  try {
    const ok = await request(port, {
      method: "POST",
      pathName: "/v1/capture/telemetry",
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: "https://claude.ai" },
      body: { provider: "claude", event: "sweep_done", mode: "quick", sent: 3, scanned: 12, script_version: "0.8.0" },
    });
    assert.equal(ok.status, 200);

    const bad = await request(port, {
      method: "POST",
      pathName: "/v1/capture/telemetry",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: { provider: "not-a-provider", event: "sweep_done" },
    });
    assert.equal(bad.status, 422);

    const err = await request(port, {
      method: "POST",
      pathName: "/v1/capture/telemetry",
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: "https://claude.ai" },
      body: { provider: "claude", event: "sweep_error", mode: "quick", error: "no_session" },
    });
    assert.equal(err.status, 200);

    const status = await request(port, { pathName: "/v1/capture/status", headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(status.status, 200);
    const claude = status.body.userscript.claude;
    assert.equal(claude.last_sweep_sent, 3);
    assert.equal(claude.script_version, "0.8.0");
    assert.equal(claude.last_sweep_error.error, "no_session");
    assert.ok(claude.last_seen_at);
  } finally {
    server.close();
  }
});

// The userscript's status light polls this; it must be authed, reject unknown
// providers, and report the provider's sweep/capture times from telemetry.
test("pill status reports provider sync times and an unknown conversation as null", async () => {
  const { server, port } = await listen();
  try {
    const noAuth = await request(port, { pathName: "/v1/capture/pill?provider=chatgpt" });
    assert.equal(noAuth.status, 401);
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const bad = await request(port, { pathName: "/v1/capture/pill?provider=nope", headers: auth });
    assert.equal(bad.status, 422);

    await request(port, {
      method: "POST",
      pathName: "/v1/capture/telemetry",
      headers: { ...auth, Origin: "https://chatgpt.com" },
      body: { provider: "chatgpt", event: "sweep_done", mode: "quick", sent: 2, scanned: 5, script_version: "0.11.0" },
    });
    await request(port, {
      method: "POST",
      pathName: "/v1/capture/telemetry",
      headers: { ...auth, Origin: "https://chatgpt.com" },
      body: { provider: "chatgpt", event: "capture", script_version: "0.11.0" },
    });

    const pill = await request(port, { pathName: "/v1/capture/pill?provider=chatgpt&conversation_id=pill-test-unknown", headers: auth });
    assert.equal(pill.status, 200);
    assert.equal(pill.body.conversation, null);
    assert.equal(pill.body.provider.last_sweep_scanned, 5);
    assert.ok(pill.body.provider.last_sweep_at);
    assert.ok(pill.body.provider.last_capture_at);
    assert.equal(pill.body.provider.last_sweep_error, null);
  } finally {
    server.close();
  }
});

// An install configured for another port must get a userscript that talks to
// (and updates from) that port, not the 4025 written in the file.
test("the served userscript points at the configured capture address", async () => {
  const { server, port } = await listen();
  const saved = server_module.runtime.scriptBase;
  try {
    const def = await request(port, { pathName: "/even-capture.user.js" });
    assert.equal(def.status, 200);
    assert.match(def.raw, /endpoint: "http:\/\/127\.0\.0\.1:4025"/);

    server_module.runtime.scriptBase = "http://127.0.0.1:4555";
    const moved = await request(port, { pathName: "/even-capture.user.js" });
    assert.ok(!moved.raw.includes("127.0.0.1:4025"));
    assert.match(moved.raw, /@updateURL\s+http:\/\/127\.0\.0\.1:4555\/even-capture\.user\.js/);
    assert.match(moved.raw, /endpoint: "http:\/\/127\.0\.0\.1:4555"/);
  } finally {
    server_module.runtime.scriptBase = saved;
    server.close();
  }
});

test("calendar returns a month grid and defaults to the current month", async () => {
  const { server, port } = await listen();
  try {
    const res = await request(port, { pathName: "/v1/capture/calendar?month=2026-07", headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    assert.equal(res.body.month, "2026-07");
    assert.ok(Array.isArray(res.body.days));

    const fallback = await request(port, { pathName: "/v1/capture/calendar?month=nonsense", headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.match(fallback.body.month, /^\d{4}-\d{2}$/);

    const unauthorized = await request(port, { pathName: "/v1/capture/calendar" });
    assert.equal(unauthorized.status, 401);
  } finally {
    server.close();
  }
});

test("a policy interstitial is recorded as a gate, not as a broken userscript", async () => {
  const { server, port } = await listen();
  try {
    // The sweep failing because of the corporate gate.
    const gated = await request(port, {
      method: "POST",
      pathName: "/v1/capture/telemetry",
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: "https://chatgpt.com" },
      body: { provider: "chatgpt", event: "sweep_error", mode: "catchup", error: "policy_gate", script_version: "0.9.0" },
    });
    assert.equal(gated.status, 200);

    // The gate seen on the page itself, before any sweep is attempted.
    const seen = await request(port, {
      method: "POST",
      pathName: "/v1/capture/telemetry",
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: "https://chatgpt.com" },
      body: { provider: "chatgpt", event: "gate", url: "https://chatgpt.com" },
    });
    assert.equal(seen.status, 200);

    const status = await request(port, { pathName: "/v1/capture/status", headers: { Authorization: `Bearer ${TOKEN}` } });
    const chatgpt = status.body.userscript.chatgpt;
    assert.equal(chatgpt.last_sweep_error.error, "policy_gate");
    assert.ok(chatgpt.last_gate_at, "the gate timestamp is recorded on its own");
    assert.equal(chatgpt.script_version, "0.9.0");
  } finally {
    server.close();
  }
});

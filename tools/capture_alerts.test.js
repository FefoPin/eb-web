const test = require("node:test");
const assert = require("node:assert/strict");
const { computeCaptureAlerts, describe, compareVersions } = require("./capture_alerts");

const NOW = Date.parse("2026-12-03T10:00:00Z");
const ago = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
const healthy = (extra = {}) => ({ last_seen_at: ago(1), last_sweep_at: ago(2), last_sweep_scanned: 9, last_sweep_sent: 9, last_sweep_error: null, script_version: "0.12.1", ...extra });
const codes = (alerts) => alerts.map((a) => `${a.severity}:${a.code}:${a.provider}`);

test("healthy capture raises nothing", () => {
  const out = computeCaptureAlerts({
    now: NOW,
    telemetry: { chatgpt: healthy(), claude: healthy() },
    newestSync: { chatgpt: ago(3), claude: ago(5) },
    pollers: { antigravity: { enabled: true, last_run_at: ago(0.05) }, claude_code: { enabled: true, last_run_at: ago(0.05) } },
    servedVersion: "0.12.1",
  });
  assert.deepEqual(out, []);
});

test("the month-long claude.ai failure: sweep runs, lists 0, nothing new for weeks", () => {
  const out = computeCaptureAlerts({
    now: NOW,
    telemetry: { chatgpt: healthy(), claude: healthy({ last_sweep_scanned: 0, last_sweep_sent: 0 }) },
    newestSync: { chatgpt: ago(3), claude: ago(21 * 24) },
    servedVersion: "0.12.1",
  });
  assert.deepEqual(codes(out), ["error:sweep_empty:claude"]);
  assert.equal(out[0].params.days, 21);
  assert.match(describe(out[0], "pt").title, /não encontra nenhuma conversa/);
});

test("an empty sweep right after a real capture is not an alert", () => {
  const out = computeCaptureAlerts({ now: NOW, telemetry: { claude: healthy({ last_sweep_scanned: 0 }) }, newestSync: { claude: ago(5) }, userscriptProviders: ["claude"] });
  assert.deepEqual(out, []);
});

test("silent Tampermonkey, sweep error, policy gate", () => {
  const out = computeCaptureAlerts({
    now: NOW,
    telemetry: {
      chatgpt: healthy({ last_seen_at: ago(50), last_sweep_error: { at: ago(1), error: "claude_list_shape v1:object" } }),
      claude: healthy({ last_sweep_error: { at: ago(1), error: "policy_gate" } }),
    },
    newestSync: { chatgpt: ago(3), claude: ago(3) },
  });
  assert.deepEqual(codes(out), ["error:sweep_error:chatgpt", "warn:not_seen:chatgpt", "warn:policy_gate:claude"]);
  // An error older than the last good sweep is history, not a current fault.
  const old = computeCaptureAlerts({ now: NOW, telemetry: { chatgpt: healthy({ last_sweep_error: { at: ago(5), error: "x" } }) }, newestSync: { chatgpt: ago(3) }, userscriptProviders: ["chatgpt"] });
  assert.deepEqual(old, []);
});

test("an outdated script is info for a day, then a warning", () => {
  const base = { now: NOW, telemetry: { chatgpt: healthy({ script_version: "0.12.0" }) }, newestSync: { chatgpt: ago(3) }, userscriptProviders: ["chatgpt"], servedVersion: "0.12.1" };
  assert.deepEqual(codes(computeCaptureAlerts({ ...base, servedSinceMs: NOW - 2 * 3600 * 1000 })), ["info:outdated_script:chatgpt"]);
  assert.deepEqual(codes(computeCaptureAlerts({ ...base, servedSinceMs: NOW - 30 * 3600 * 1000 })), ["warn:outdated_script:chatgpt"]);
  assert.equal(compareVersions("0.12.10", "0.12.9"), 1);
});

test("local pollers: errors, stalls, and a fresh restart is not a stall", () => {
  const out = computeCaptureAlerts({
    now: NOW,
    userscriptProviders: [],
    pollers: { antigravity: { enabled: true, error: "database is locked" }, claude_code: { enabled: true, last_run_at: ago(2) } },
    queueDepth: 40,
  });
  assert.deepEqual(codes(out), ["error:poller_error:antigravity", "warn:poller_stalled:claude_code", "warn:queue_backlog:null"]);
  const fresh = computeCaptureAlerts({ now: NOW, userscriptProviders: [], startedAtMs: NOW - 60000, pollers: { claude_code: { enabled: true, last_run_at: null } } });
  assert.deepEqual(fresh, []);
});

test("every code has text in pt, en and fr", () => {
  for (const code of ["never_reported", "not_seen", "policy_gate", "sweep_error", "sweep_empty", "stale_sync", "outdated_script", "poller_error", "poller_stalled", "queue_backlog"]) {
    for (const lang of ["pt", "en", "fr"]) {
      const d = describe({ severity: "warn", code, provider: "claude", params: { hours: 1, days: 2, minutes: 3, count: 4, have: "a", want: "b", error: "e" } }, lang);
      assert.ok(d.title && d.title !== code && d.remedy, `${code}/${lang}`);
    }
  }
});

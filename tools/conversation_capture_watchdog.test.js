/**
 * CAPTURE_SERVER_IS_SUPERVISED (2026-10-31).
 *
 * The capture server died silently on 2026-10-29 and stayed down for two days:
 * the userscript showed "Brain desligado" while the rest of Even Brain was up.
 * The provider now restarts it, only when its port refuses connections.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { createCaptureWatchdog, probeCaptureHealth } = require("./conversation_capture_watchdog");

function harness(statuses, options = {}) {
  let clock = 0;
  const restarts = [];
  const queue = [...statuses];
  const watchdog = createCaptureWatchdog({
    port: 4025,
    probe: async () => queue.shift() || "ok",
    restart: () => { restarts.push(clock); return 1234; },
    log: () => {},
    now: () => clock,
    ...options,
  });
  return { watchdog, restarts, advance: (ms) => { clock += ms; } };
}

test("a refused port is restarted after two probes in a row", async () => {
  const { watchdog, restarts } = harness(["down", "down"]);
  await watchdog.tick();
  assert.equal(restarts.length, 0, "one refused probe may be a restart in progress");
  await watchdog.tick();
  assert.equal(restarts.length, 1);
});

test("a healthy probe in between resets the count", async () => {
  const { watchdog, restarts } = harness(["down", "ok", "down"]);
  await watchdog.tick();
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(restarts.length, 0);
});

test("a port that answers badly is never touched", async () => {
  const { watchdog, restarts } = harness(["unhealthy", "unhealthy", "unhealthy", "unhealthy"]);
  for (let i = 0; i < 4; i += 1) await watchdog.tick();
  assert.equal(restarts.length, 0);
});

test("a server that keeps dying is retried at most every ten minutes", async () => {
  const { watchdog, restarts, advance } = harness(Array(12).fill("down"));
  for (let i = 0; i < 6; i += 1) { await watchdog.tick(); advance(60_000); }
  assert.equal(restarts.length, 1);
  advance(10 * 60_000);
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(restarts.length, 2);
});

test("the probe tells refused, healthy and foreign ports apart", async () => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const freePort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  assert.equal(await probeCaptureHealth({ port: freePort }), "down");

  for (const [body, expected] of [[{ ok: true, service: "conversation-capture" }, "ok"], [{ hello: 1 }, "unhealthy"]]) {
    const server = http.createServer((req, res) => res.end(JSON.stringify(body)));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      assert.equal(await probeCaptureHealth({ port: server.address().port }), expected);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

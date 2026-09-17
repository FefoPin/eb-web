"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { WebSocketServer } = require("ws");

const AGENT = path.join(__dirname, "mobile_meeting_relay_agent.js");

async function listen(handler) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const sockets = new Set();
  server.on("connection", (socket, request) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); handler(socket, request); });
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject) });
  const port = server.address().port;
  return { server, sockets, url: () => `ws://127.0.0.1:${port}`, close: () => new Promise((resolve) => { for (const socket of sockets) socket.terminate(); server.close(resolve); }) };
}

function waitFor(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value;
      try { value = check() } catch (error) { return reject(error) }
      if (value) return resolve(value);
      if (Date.now() > deadline) return reject(new Error("timed out waiting for condition"));
      setTimeout(tick, 25);
    };
    tick();
  });
}

// The relay is two hops, so a fixture is only useful if it owns both ends: a
// fake engine on the local side and a fake Durable Object on the remote side.
function startAgent({ localUrl, remoteUrl, pingMs = 120, silenceMs = 600 }) {
  const child = spawn(process.execPath, [AGENT], {
    env: {
      ...process.env,
      MOBILE_MEETING_LOCAL_URL: localUrl,
      MOBILE_MEETING_RELAY_AGENT_URL: remoteUrl,
      MOBILE_MEETING_RELAY_AGENT_SECRET: "test-secret",
      MOBILE_MEETING_RELAY_PING_MS: String(pingMs),
      MOBILE_MEETING_RELAY_SILENCE_MS: String(silenceMs),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = [];
  child.stdout.on("data", (chunk) => lines.push(...String(chunk).split("\n").filter(Boolean)));
  child.stderr.on("data", (chunk) => lines.push(...String(chunk).split("\n").filter(Boolean)));
  return { child, lines, kill: () => new Promise((resolve) => { child.once("exit", resolve); child.kill() }) };
}

test("relays frames in both directions", async () => {
  const engineInbox = []; const phoneInbox = [];
  const engine = await listen((socket) => socket.on("message", (data) => engineInbox.push(String(data))));
  const relay = await listen((socket) => socket.on("message", (data) => { if (String(data) !== "ping") phoneInbox.push(String(data)) }));
  const agent = startAgent({ localUrl: engine.url(), remoteUrl: relay.url() });
  try {
    await waitFor(() => engine.sockets.size === 1 && relay.sockets.size === 1);
    [...relay.sockets][0].send(JSON.stringify({ type: "mobile_meeting_command", action: "start" }));
    await waitFor(() => engineInbox.some((line) => line.includes("mobile_meeting_command")));
    [...engine.sockets][0].send(JSON.stringify({ type: "mobile_meeting_state", state: { active: { id: "m1" } } }));
    await waitFor(() => phoneInbox.some((line) => line.includes("mobile_meeting_state")));
  } finally { await agent.kill(); await engine.close(); await relay.close() }
});

test("keepalive pings the relay and never forwards the pong to the engine", async () => {
  const engineInbox = []; const pings = [];
  const engine = await listen((socket) => socket.on("message", (data) => engineInbox.push(String(data))));
  // The real Durable Object answers "ping" with "pong" via setWebSocketAutoResponse.
  const relay = await listen((socket) => socket.on("message", (data) => { if (String(data) === "ping") { pings.push(Date.now()); socket.send("pong") } }));
  const agent = startAgent({ localUrl: engine.url(), remoteUrl: relay.url() });
  try {
    await waitFor(() => pings.length >= 3);
    assert.equal(engineInbox.filter((line) => line === "pong").length, 0, "pong must not reach the meeting engine");
    assert.equal(engineInbox.length, 0);
  } finally { await agent.kill(); await engine.close(); await relay.close() }
});

// The bug this file exists for: the relay stopped answering while the TCP
// connection stayed Established, so the agent sat "connected" to nothing for
// two days and every command the phone sent vanished.
test("a silent half-open relay is torn down and reconnected", async () => {
  const engine = await listen(() => {});
  let generation = 0;
  const relay = await listen((socket) => { generation += 1; const mine = generation; socket.on("message", (data) => { if (String(data) === "ping" && mine > 1) socket.send("pong") }) });
  const agent = startAgent({ localUrl: engine.url(), remoteUrl: relay.url(), pingMs: 100, silenceMs: 500 });
  try {
    await waitFor(() => generation >= 1);
    await waitFor(() => generation >= 2, 8000);
    await waitFor(() => agent.lines.some((line) => line.includes("no traffic for")));
    assert.ok(agent.lines.filter((line) => line.includes("mobile relay connected")).length >= 2, "agent must reconnect after the watchdog fires");
  } finally { await agent.kill(); await engine.close(); await relay.close() }
});

test("a dropped frame is logged instead of vanishing", async () => {
  const relay = await listen(() => {});
  const agent = startAgent({ localUrl: "ws://127.0.0.1:1/none", remoteUrl: relay.url() });
  try {
    await waitFor(() => relay.sockets.size === 1);
    [...relay.sockets][0].send(JSON.stringify({ type: "mobile_meeting_command", action: "start" }));
    await waitFor(() => agent.lines.some((line) => line.includes("dropped") && line.includes("phone → engine")));
  } finally { await agent.kill(); await relay.close() }
});

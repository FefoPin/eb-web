"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const WORKER_HOST = process.env.MOBILE_MEETING_RELAY_HOST || "even-brain-mobile-meetings.example.workers.dev";
const LOCAL_URL = process.env.MOBILE_MEETING_LOCAL_URL || "ws://127.0.0.1:4021/v1/mobile-meeting/stream";
// Only tests point the agent anywhere but the production relay; the host stays
// the documented knob for everything else.
const REMOTE_URL = process.env.MOBILE_MEETING_RELAY_AGENT_URL || "";
// The relay object answers the literal text "ping" with "pong" without waking the
// Durable Object, so this is the cheapest liveness probe the remote link can have.
const KEEPALIVE_TEXT = "ping";
const KEEPALIVE_REPLY = "pong";
const PING_INTERVAL_MS = Number(process.env.MOBILE_MEETING_RELAY_PING_MS || 20000);
const SILENCE_LIMIT_MS = Number(process.env.MOBILE_MEETING_RELAY_SILENCE_MS || 65000);
// The watchdog only starts once a socket is open, so a handshake that stalls
// forever would reproduce the very freeze this file exists to prevent.
const HANDSHAKE_TIMEOUT_MS = Number(process.env.MOBILE_MEETING_RELAY_HANDSHAKE_MS || 15000);

function secret() { return (process.env.MOBILE_MEETING_RELAY_AGENT_SECRET || fs.readFileSync(path.join(os.homedir(), ".openclaw", "meeting-relay-agent-secret.txt"), "utf8")).trim(); }
function log(...args) { console.log(new Date().toISOString(), ...args); }
let local; let remote;
let localGeneration = 0; let remoteGeneration = 0;
let droppedFrames = 0; let droppedLoggedAt = 0;
const open = (socket) => socket?.readyState === WebSocket.OPEN;

// A frame that arrives while the other half of the relay is down is gone for
// good: the phone's command, or the engine's answer, silently disappears. That
// is invisible without a log, which is how a dead link went unnoticed for days.
function dropped(direction) {
  droppedFrames += 1;
  if (Date.now() - droppedLoggedAt < 10000) return;
  droppedLoggedAt = Date.now();
  log(`dropped ${droppedFrames} frame(s) ${direction} — the other half of the relay is down`);
}

function connectLocal() {
  const generation = ++localGeneration;
  const socket = new WebSocket(LOCAL_URL, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
  local = socket;
  let heartbeat = null; let lastSeenAt = Date.now(); let stopped = false;
  const stop = (reason) => {
    if (stopped) return;
    stopped = true;
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    try { socket.terminate(); } catch { /* already gone */ }
    if (generation !== localGeneration) return;
    log("mobile engine disconnected —", reason);
    setTimeout(connectLocal, 3000);
  };
  socket.on("open", () => {
    lastSeenAt = Date.now();
    log("mobile engine connected", LOCAL_URL);
    heartbeat = setInterval(() => {
      if (Date.now() - lastSeenAt > SILENCE_LIMIT_MS) return stop(`no traffic for ${Math.round((Date.now() - lastSeenAt) / 1000)}s`);
      if (open(socket)) { try { socket.ping() } catch (error) { stop(`ping failed: ${error.message}`) } }
    }, PING_INTERVAL_MS);
  });
  socket.on("pong", () => { lastSeenAt = Date.now() });
  socket.on("message", (data, binary) => { lastSeenAt = Date.now(); if (open(remote)) remote.send(data, { binary }); else dropped("engine → phone") });
  socket.on("close", (code, reason) => stop(`close ${code} ${String(reason || "").slice(0, 120)}`));
  socket.on("error", (error) => stop(`error ${error.message}`));
}

function connectRemote() {
  let value; try { value = secret(); } catch (error) { log("agent secret unavailable", error.message); return setTimeout(connectRemote, 5000); }
  const generation = ++remoteGeneration;
  const socket = new WebSocket(REMOTE_URL ? `${REMOTE_URL}?secret=${encodeURIComponent(value)}` : `wss://${WORKER_HOST}/agent?secret=${encodeURIComponent(value)}`, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
  remote = socket;
  let heartbeat = null; let lastSeenAt = Date.now(); let stopped = false;
  // terminate(), never close(): a half-open socket never completes a closing
  // handshake, so waiting politely for one is exactly what froze this agent
  // with an "Established" TCP connection the relay had long since forgotten.
  const stop = (reason) => {
    if (stopped) return;
    stopped = true;
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    try { socket.terminate(); } catch { /* already gone */ }
    if (generation !== remoteGeneration) return;
    log("mobile relay disconnected —", reason);
    setTimeout(connectRemote, 3000);
  };
  socket.on("open", () => {
    lastSeenAt = Date.now();
    log("mobile relay connected", REMOTE_URL || WORKER_HOST);
    heartbeat = setInterval(() => {
      if (Date.now() - lastSeenAt > SILENCE_LIMIT_MS) return stop(`no traffic for ${Math.round((Date.now() - lastSeenAt) / 1000)}s`);
      if (open(socket)) { try { socket.send(KEEPALIVE_TEXT) } catch (error) { stop(`keepalive failed: ${error.message}`) } }
    }, PING_INTERVAL_MS);
  });
  socket.on("message", (data, binary) => {
    lastSeenAt = Date.now();
    // The keepalive reply is relay bookkeeping. Forwarding it would push a bare
    // "pong" frame into the meeting engine's command stream.
    if (!binary && String(data) === KEEPALIVE_REPLY) return;
    if (open(local)) local.send(data, { binary }); else dropped("phone → engine");
  });
  socket.on("close", (code, reason) => stop(`close ${code} ${String(reason || "").slice(0, 120)}`));
  socket.on("error", (error) => stop(`error ${error.message}`));
}

connectLocal(); connectRemote();

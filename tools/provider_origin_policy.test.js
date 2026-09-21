"use strict";

/**
 * Who may read the local API from a browser.
 *
 * The defect these cover, found 2026-09-21 while reviewing the published repo:
 * sendJson() set `access-control-allow-origin: *` on EVERY JSON response, and
 * the API has no authentication. Any page the user visited could therefore
 * fetch the whole vault — meetings, transcripts, notes, search — and read the
 * body. Binding to 127.0.0.1 is no defence at all, because the request
 * originates in the user's own browser.
 *
 * The second hole is the Host header. An attacker who points their own domain
 * at 127.0.0.1 (DNS rebinding) becomes same-origin, at which point CORS stops
 * applying and the allowlist above is irrelevant.
 *
 * These tests are mostly about what must KEEP working: a policy that blocks the
 * phone or the Hub app would be reverted within a day, and then the hole is
 * back.
 */

process.env.G2_MEETING_SPAWN_CAPTURE = "0";
process.env.G2_STREAMING_STT = "0";

const test = require("node:test");
const assert = require("node:assert/strict");

const provider = require("./g2_static_provider.js");
const { allowedOrigin, hostHeaderAllowed } = provider;

// --- origins that must keep working -----------------------------------------

test("local clients on any port are allowed", () => {
  for (const origin of [
    "http://127.0.0.1:4011",
    "http://localhost:5173",   // a vite dev server
    "http://localhost:4011",
    "http://[::1]:4011",
  ]) {
    assert.equal(allowedOrigin(origin), origin, `${origin} must be allowed`);
  }
});

test("the phone reaching the provider over Wi-Fi is allowed", () => {
  for (const origin of ["http://192.168.1.40:4011", "http://10.0.0.5:4011", "http://172.16.3.9:4011"]) {
    assert.equal(allowedOrigin(origin), origin, `${origin} is a LAN client, not an attacker`);
  }
});

// --- origins that must not be ------------------------------------------------

test("a remote site gets no CORS header, so the browser will not let it read", () => {
  for (const origin of [
    "https://evil.example",
    "http://evil.example",
    "https://chatgpt.com",
    "https://127.0.0.1.nip.io",     // resolves to loopback, but is NOT loopback
    "http://notlocalhost.example",
  ]) {
    assert.equal(allowedOrigin(origin), null, `${origin} must not be echoed back`);
  }
});

test("a public IP is not treated as a LAN address", () => {
  // 172.15 and 172.32 sit just outside the private block; 11.x is public.
  for (const origin of ["http://172.15.0.1", "http://172.32.0.1", "http://11.0.0.1"]) {
    assert.equal(allowedOrigin(origin), null, `${origin} is not private`);
  }
});

test("a missing, empty or opaque origin yields no header", () => {
  // No Origin at all is a native client or a same-origin GET: nothing to echo,
  // and echoing something would be worse than echoing nothing.
  for (const value of [undefined, "", "   ", "null", "not a url"]) {
    assert.equal(allowedOrigin(value), null);
  }
});

test("an explicitly trusted origin is honoured", () => {
  const service = { get: (key, fallback) => (key === "server.trustedOrigins" ? ["https://studio.example"] : fallback) };
  assert.equal(allowedOrigin("https://studio.example", service), "https://studio.example");
  assert.equal(allowedOrigin("https://other.example", service), null);
});

test("a broken trustedOrigins setting fails closed, not open", () => {
  const throwing = { get() { throw new Error("config unreadable"); } };
  assert.equal(allowedOrigin("https://evil.example", throwing), null);
  const garbage = { get: () => "not-an-array" };
  assert.equal(allowedOrigin("https://evil.example", garbage), null);
});

// --- DNS rebinding -----------------------------------------------------------

test("a Host header naming a domain is refused", () => {
  for (const host of ["evil.example", "evil.example:4011", "127.0.0.1.nip.io:4011"]) {
    assert.equal(hostHeaderAllowed(host), false, `${host} is a rebinding attempt`);
  }
});

test("the Host headers real clients send are accepted", () => {
  for (const host of [
    "127.0.0.1:4011",
    "localhost:4011",
    "192.168.1.40:4011",   // the phone
    "[::1]:4011",
    "10.0.0.5:4011",
    undefined,             // HTTP/1.0 client with no Host
    "",
  ]) {
    assert.equal(hostHeaderAllowed(host), true, `${host} must keep working`);
  }
});

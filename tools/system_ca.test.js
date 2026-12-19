"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ensureSystemCa } = require("./system_ca");

function fakeTls() {
  const calls = [];
  return {
    calls,
    getCACertificates: (kind) => (kind === "system" ? ["SYS-A", "SHARED"] : ["DEF-A", "SHARED"]),
    setDefaultCACertificates: (list) => calls.push(list),
  };
}

test("leaves Node alone when NODE_USE_SYSTEM_CA is exactly 1", () => {
  const tls = fakeTls();
  assert.deepEqual(ensureSystemCa({ env: { NODE_USE_SYSTEM_CA: "1" }, tlsModule: tls }), { applied: false, reason: "env" });
  assert.equal(tls.calls.length, 0);
});

test("the cmd trailing-space value '1 ' still gets the Windows store", () => {
  const tls = fakeTls();
  const result = ensureSystemCa({ env: { NODE_USE_SYSTEM_CA: "1 " }, tlsModule: tls });
  assert.equal(result.applied, true);
  assert.equal(result.reason, "env_malformed");
  assert.deepEqual(tls.calls, [["DEF-A", "SHARED", "SYS-A"]]);
});

test("a missing variable gets the Windows store too", () => {
  const tls = fakeTls();
  assert.equal(ensureSystemCa({ env: {}, tlsModule: tls }).reason, "env_missing");
  assert.equal(tls.calls.length, 1);
});

test("an explicit 0 opts out", () => {
  const tls = fakeTls();
  assert.equal(ensureSystemCa({ env: { NODE_USE_SYSTEM_CA: "0 " }, tlsModule: tls }).reason, "disabled");
  assert.equal(tls.calls.length, 0);
});

test("older Node without the runtime API is reported, not thrown", () => {
  assert.equal(ensureSystemCa({ env: {}, tlsModule: {} }).reason, "unsupported");
});

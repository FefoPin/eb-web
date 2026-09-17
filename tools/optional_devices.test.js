"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { optionalDevices, unavailableDevice } = require("./optional_devices");
const config = (g2 = false, iphone = false) => ({ get: (name) => ({ "devices.g2.enabled": g2, "devices.iphone.enabled": iphone })[name] });

test("a web-only installation leaves meeting routes available and disables optional device routes", () => {
  const service = config();
  assert.deepEqual(optionalDevices(service), { glasses: false, mobile: false });
  assert.equal(unavailableDevice("/v1/meeting/status", service), null);
  assert.equal(unavailableDevice("/v1/dashboard", service), null);
  assert.equal(unavailableDevice("/v1/g2/simulator", service), "EB-Glasses");
  assert.equal(unavailableDevice("/v1/mobile/sumexamples", service), "EB-Mobile");
});

test("mobile companion requires both glasses ownership and explicit mobile opt-in", () => {
  assert.equal(optionalDevices(config(false, true)).mobile, false);
  assert.equal(optionalDevices(config(true, false)).mobile, false);
  assert.equal(unavailableDevice("/v1/mobile/sumexamples", config(true, true)), null);
  assert.equal(unavailableDevice("/v1/g2/simulator", config(true)), null);
});

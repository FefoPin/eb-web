const test = require("node:test");
const assert = require("node:assert/strict");

const {
  generateText,
  noteProviderFailure,
  providerParked,
  clearProviderParking,
} = require("./knowledge_vault");

test("GLM is the last resort: a working Haiku answers without GLM ever being called", async () => {
  clearProviderParking();
  const calls = [];
  const out = await generateText("sys", "user", {
    getApiKey: (name) => ({ glm: "glm-fake-key-1234567890", anthropic: "ant-fake-key-1234567890" })[name] || null,
    postRequest: async (url) => {
      calls.push(url);
      return { status: 200, body: JSON.stringify({ content: [{ text: "ok-from-haiku" }] }) };
    },
  });
  assert.equal(out, "ok-from-haiku");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /api\.anthropic\.com/);
  clearProviderParking();
});

test("GLM 1113 Insufficient balance error parks GLM immediately without retries", async () => {
  clearProviderParking();
  const calls = [];
  // Only GLM configured, so the chain reaches it.
  const fakeKeys = { glm: "glm-fake-key-1234567890" };
  const out = await generateText("sys", "user", {
    retries: 4,
    getApiKey: (name) => fakeKeys[name] || null,
    postRequest: async (url) => {
      calls.push(url);
      throw new Error('HTTP 429: {"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}');
    },
  });

  assert.equal(out, null);
  assert.equal(calls.filter((u) => u.includes("api.z.ai")).length, 1);
  assert.equal(providerParked("glm"), true);

  // Subsequent call should skip GLM entirely while parked.
  const calls2 = [];
  const out2 = await generateText("sys", "user", {
    getApiKey: (name) => fakeKeys[name] || null,
    postRequest: async (url) => {
      calls2.push(url);
      return { status: 200, body: JSON.stringify({ choices: [{ message: { content: "never" } }] }) };
    },
  });
  assert.equal(out2, null);
  assert.equal(calls2.some((u) => u.includes("api.z.ai")), false);
  clearProviderParking();
});

test("cheapFirst skips GLM and prefers Gemini then OpenAI before Anthropic", async () => {
  clearProviderParking();
  const calls = [];
  const fakeKeys = {
    glm: "glm-fake-key-1234567890",
    gemini: "gem-fake-key-1234567890",
    openai: "oai-fake-key-1234567890",
    anthropic: "ant-fake-key-1234567890",
  };

  const outGemini = await generateText("sys", "user", {
    cheapFirst: true,
    getApiKey: (name) => fakeKeys[name] || null,
    postRequest: async (url) => {
      calls.push(url);
      return {
        status: 200,
        body: JSON.stringify({ candidates: [{ content: { parts: [{ text: "cheap-gemini" }] } }] }),
      };
    },
  });
  assert.equal(outGemini, "cheap-gemini");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /generativelanguage\.googleapis\.com/);

  // Fallback to OpenAI when Gemini fails
  const calls2 = [];
  const outOpenai = await generateText("sys", "user", {
    cheapFirst: true,
    getApiKey: (name) => fakeKeys[name] || null,
    postRequest: async (url) => {
      calls2.push(url);
      if (url.includes("generativelanguage.googleapis.com")) {
        throw new Error("HTTP 503: upstream busy");
      }
      return {
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: "cheap-openai" } }] }),
      };
    },
  });
  assert.equal(outOpenai, "cheap-openai");
  assert.equal(calls2.length, 2);
  assert.match(calls2[0], /generativelanguage\.googleapis\.com/);
  assert.match(calls2[1], /api\.openai\.com/);
  assert.equal(noteProviderFailure("glm", 'HTTP 429: {"error":{"code":"1113","message":"Insufficient balance"}}'), true);
  clearProviderParking();
});

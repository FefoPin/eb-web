const http = require("http");

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:4810";

function bridgeUrl(options = {}) {
  return String(options.url || process.env.G2_NOTEBOOKLM_BRIDGE_URL || DEFAULT_BRIDGE_URL).replace(/\/$/, "");
}

function requestJson(method, url, body = null, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method,
      headers: payload ? {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      } : {},
      timeout: timeoutMs,
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        let parsed = {};
        if (data.trim()) {
          try {
            parsed = JSON.parse(data);
          } catch (error) {
            error.message = `Invalid NotebookLM JSON: ${error.message}`;
            return reject(error);
          }
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve(parsed);
        }
        const error = new Error(`NotebookLM bridge HTTP ${res.statusCode}`);
        error.statusCode = res.statusCode;
        error.body = parsed;
        reject(error);
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("NotebookLM bridge timeout"));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function notebookLmStatus(options = {}) {
  const url = bridgeUrl(options);
  try {
    const health = await requestJson("GET", `${url}/health`, null, { timeoutMs: options.timeoutMs || 3000 });
    return {
      ok: health.ok === true,
      ready: health.ready === true,
      url,
      reason: health.ready ? null : (health.reason || "not_ready"),
      error: health.error || null,
    };
  } catch (error) {
    return {
      ok: false,
      ready: false,
      url,
      reason: "unavailable",
      error: error.message,
    };
  }
}

async function askNotebookLm({ project, question }, options = {}) {
  const cleanProject = String(project || "").trim();
  const cleanQuestion = String(question || "").trim();
  if (!cleanProject || !cleanQuestion) {
    return { ok: false, reason: "bad_request" };
  }
  const url = bridgeUrl(options);
  try {
    return await requestJson("POST", `${url}/v1/ask`, {
      project: cleanProject,
      question: cleanQuestion,
    }, { timeoutMs: options.timeoutMs || 45000 });
  } catch (error) {
    return {
      ok: false,
      reason: "bridge_error",
      error: error.message,
      detail: error.body || null,
    };
  }
}

module.exports = {
  askNotebookLm,
  bridgeUrl,
  notebookLmStatus,
  requestJson,
};

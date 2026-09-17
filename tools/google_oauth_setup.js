const http = require("http");
const https = require("https");
const querystring = require("querystring");
const { spawn } = require("child_process");
const { credentials } = require("./google_calendar_sync");
const { getDefaultConfigService } = require("./config/config_service");

const SCOPES = [
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/gmail.readonly",
];

function writeGoogleTokens(tokens, options = {}) {
  const service = options.configService || getDefaultConfigService();
  if (tokens.refresh_token) service.setSecret("integrations.google.refresh_token", tokens.refresh_token);
  if (tokens.access_token) service.setSecret("integrations.google.access_token", tokens.access_token);
}

function buildAuthUrl(options = {}) {
  const creds = credentials(options);
  if (!creds.clientId) {
    const error = new Error("Missing Google client ID in System → Integrations");
    error.code = "GOOGLE_MISSING_CLIENT_ID";
    throw error;
  }
  const redirectUri = options.redirectUri || `http://127.0.0.1:${options.port || 8765}/oauth2callback`;
  const params = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: (options.scopes || SCOPES).join(" "),
    access_type: "offline",
    prompt: "consent",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

function tokenRequest(body) {
  const payload = querystring.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "oauth2.googleapis.com",
      port: 443,
      path: "/token",
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(payload),
      },
      timeout: 30000,
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { return resolve(JSON.parse(data)); } catch (error) { return reject(error); }
        }
        reject(new Error(`Google OAuth HTTP ${res.statusCode}: ${data}`));
      });
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function exchangeCode(code, options = {}) {
  const creds = credentials(options);
  if (!creds.clientId || !creds.clientSecret) {
    throw new Error("Missing Google client id/client secret");
  }
  const redirectUri = options.redirectUri || `http://127.0.0.1:${options.port || 8765}/oauth2callback`;
  return tokenRequest({
    code,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
}

function openBrowser(url) {
  if (process.platform === "win32") {
    // NOT `powershell -Command Start-Process <url>` (throws "AmpersandNotAllowed"
    // parsing every Google OAuth URL, which always has multiple unescaped `&`
    // query separators) and NOT `cmd /c start "<url>"` either — cmd's /c mode
    // rejoins and re-tokenizes the whole line as a batch command, so it splits
    // on `&` too regardless of quoting. Both failed completely silently since
    // this is spawned detached with stdio ignored — the button just did nothing.
    // rundll32's url.dll handler takes the URL as a single argv token with no
    // shell (cmd or powershell) ever reparsing it, so `&` is inert.
    spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

function waitForCode(port = 8765) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (url.pathname !== "/oauth2callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      if (error || !code) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end(`OAuth failed: ${error || "missing code"}`);
        server.close();
        reject(new Error(error || "OAuth callback missing code"));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<h1>Even G2 conectado ao Google.</h1><p>Pode fechar esta aba.</p>");
      server.close();
      resolve(code);
    });
    server.listen(port, "127.0.0.1", () => {});
    server.on("error", reject);
  });
}

async function start(options = {}) {
  const port = options.port || 8765;
  const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
  const url = buildAuthUrl({ ...options, port, redirectUri });
  const pendingCode = waitForCode(port);
  openBrowser(url);
  const code = await pendingCode;
  const tokens = await exchangeCode(code, { ...options, port, redirectUri });
  writeGoogleTokens(tokens, options);
  return {
    ok: true,
    refreshTokenSaved: Boolean(tokens.refresh_token),
    accessTokenSaved: Boolean(tokens.access_token),
    scope: tokens.scope || "",
  };
}

async function runCli(argv) {
  const command = argv[2] || "url";
  if (command === "url") {
    console.log(buildAuthUrl());
    return;
  }
  if (command === "start") {
    console.log(JSON.stringify(await start(), null, 2));
    return;
  }
  if (command === "exchange") {
    const code = argv[3];
    if (!code) throw new Error("Usage: google_oauth_setup.js exchange <code>");
    const tokens = await exchangeCode(code);
    writeGoogleTokens(tokens);
    console.log(JSON.stringify({
      ok: true,
      refreshTokenSaved: Boolean(tokens.refresh_token),
      accessTokenSaved: Boolean(tokens.access_token),
      scope: tokens.scope || "",
    }, null, 2));
    return;
  }
  console.error("Usage: google_oauth_setup.js url|start|exchange <code>");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = {
  buildAuthUrl,
  exchangeCode,
  start,
  waitForCode,
  writeGoogleTokens,
};

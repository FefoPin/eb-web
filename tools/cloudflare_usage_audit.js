const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

function repoRoot() {
  return path.resolve(path.join(__dirname, ".."));
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function inspectWorker(file) {
  const text = readIfExists(file);
  const findings = [];
  if (!text) return findings;
  if (/new\s+WebSocketPair\s*\(/.test(text) && !/acceptWebSocket|getWebSockets|serializeAttachment/.test(text)) {
    findings.push({
      severity: "high",
      file,
      issue: "Durable Object usa WebSocket padrao sem Hibernation API",
      impact: "Pode acumular Durable Objects duration enquanto sockets ficam abertos.",
      recommendation: "Migrar para WebSocket Hibernation API ou desconectar quando idle.",
    });
  }
  if (/setTimeout\([^,]+,\s*AGENT_POLL_MS\)/.test(text) || /agentWaiters/.test(text)) {
    const hasHibernatableAgentSocket = /acceptWebSocket\([^)]*server,\s*\["agent"\]/.test(text) || /getWebSockets\("agent"\)/.test(text);
    findings.push({
      severity: hasHibernatableAgentSocket ? "medium" : "high",
      file,
      issue: hasHibernatableAgentSocket
        ? "Durable Object mantem long-polling como fallback"
        : "Durable Object usa long-polling persistente",
      impact: hasHibernatableAgentSocket
        ? "Fallback de poll ainda pode gerar duration se o agent nao conseguir usar WebSocket."
        : "Polls longos podem manter o objeto acordado continuamente.",
      recommendation: hasHibernatableAgentSocket
        ? "Deployar Worker atualizado e confirmar agent em transporte WebSocket."
        : "Reduzir pollers, aumentar idle/backoff ou trocar por WebSocket hibernavel.",
    });
  }
  if (/TransformStream/.test(text)) {
    findings.push({
      severity: "medium",
      file,
      issue: "Relay pode manter resposta streaming aberta",
      impact: "Requests streaming mantem Worker/DO vivo ate fechamento.",
      recommendation: "Garantir timeout maximo e fechamento em erro/idle.",
    });
  }
  return findings;
}

function inspectLocalScripts(root = repoRoot()) {
  const candidates = [
    "meeting-relay/src/worker.js",
    "remote-relay/src/worker.js",
  ].map((rel) => path.join(root, rel));
  return candidates.flatMap(inspectWorker);
}

function listRuntimeProcesses() {
  if (process.platform !== "win32") return [];
  try {
    const script = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node|python|cloudflared|ngrok|wrangler' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 10000 });
    const parsed = JSON.parse(out || "[]");
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) {
    return [];
  }
}

function classifyProcess(proc) {
  const cmd = String(proc.CommandLine || "");
  const risks = [];
  if (/cloudflared\.exe/i.test(cmd)) risks.push("cloudflared tunnel persistente");
  if (/even_terminal_https_relay_agent\.js/i.test(cmd)) risks.push("Even Terminal relay agent persistente");
  if (/meeting_relay_agent\.js/i.test(cmd)) risks.push("Meeting relay agent persistente");
  if (/notebooklm_bridge\.py/i.test(cmd)) risks.push("NotebookLM bridge persistente");
  if (/g2_openclaw_bridge\.js/i.test(cmd)) risks.push("OpenClaw bridge persistente");
  return { ...proc, risks };
}

function detectEvenRelayTransport() {
  const candidates = [
    path.join(os.homedir(), ".openclaw", "logs", "even-terminal-relay-agent.log"),
    path.join(os.homedir(), ".openclaw", "logs", "even-terminal-relay-agent-restart.out.log"),
  ];
  const lines = [];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      lines.push(...fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).slice(-80));
    } catch (e) {}
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/"event":"ws-ready"/.test(lines[i])) return "websocket";
    if (/"event":"ready"/.test(lines[i]) && /"transport":"poll"/.test(lines[i])) return "poll";
  }
  return "unknown";
}

function adjustFindingsForRuntime(findings, relayTransport) {
  return findings.map((finding) => {
    if (relayTransport === "websocket" && finding.issue === "Durable Object mantem long-polling como fallback") {
      return {
        ...finding,
        severity: "low",
        impact: "Fallback de poll existe no codigo, mas o agent local confirmou transporte WebSocket.",
        recommendation: "Manter fallback apenas para recuperacao; investigar se o log voltar para transport=poll.",
      };
    }
    return finding;
  });
}

function audit(options = {}) {
  const root = options.root || repoRoot();
  const relayTransport = detectEvenRelayTransport();
  const findings = adjustFindingsForRuntime(inspectLocalScripts(root), relayTransport);
  const processes = listRuntimeProcesses().map(classifyProcess);
  for (const proc of processes) {
    if (relayTransport === "websocket") {
      proc.risks = proc.risks.filter((risk) => risk !== "Even Terminal relay agent persistente");
    }
  }
  const riskyProcesses = processes.filter((proc) => proc.risks.length);
  const nextActions = relayTransport === "websocket"
    ? [
      "Monitorar se o log do agent continua emitindo ws-ready e nao volta para transport=poll.",
      "Desligar cloudflared/bridges locais quando nao estiver testando o G2.",
      "Adicionar idle shutdown opcional para bridges locais quando nao houver uso.",
      "Se ainda houver alerta Cloudflare, revisar requests streaming longos no remote-relay.",
    ]
    : [
      "Confirmar que o agent local esta usando transporte WebSocket e nao fallback de polling.",
      "Desligar relays e cloudflared quando nao estiver testando o G2.",
      "Deployar meeting-relay e remote-relay atualizados no Cloudflare.",
      "Adicionar idle shutdown opcional para bridges locais quando nao houver uso.",
    ];
  return {
    generated_at: new Date().toISOString(),
    durable_object_risk: findings.some((f) => f.severity === "high") ? "high" : (findings.length ? "medium" : "low"),
    even_terminal_relay_transport: relayTransport,
    findings,
    riskyProcesses,
    next_actions: nextActions,
  };
}

function runCli() {
  console.log(JSON.stringify(audit(), null, 2));
}

if (require.main === module) runCli();

module.exports = {
  audit,
  classifyProcess,
  detectEvenRelayTransport,
  inspectLocalScripts,
  inspectWorker,
  listRuntimeProcesses,
};

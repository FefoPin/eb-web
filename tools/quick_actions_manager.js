const fs = require("fs");
const path = require("path");
const { vaultPath } = require("./actions_manager");

const QUICK_ACTIONS = [
  {
    id: "meeting_start",
    label: "Gravar reuniao",
    category: "meetings",
    description: "Inicia a captura do Meeting Assistant.",
  },
  {
    id: "meeting_pause",
    label: "Pausar reuniao",
    category: "meetings",
    description: "Pausa a captura sem salvar a sessao.",
  },
  {
    id: "meeting_stop",
    label: "Salvar reuniao",
    category: "meetings",
    description: "Para a captura, salva a reuniao no vault e roda o pos-processamento.",
  },
  {
    id: "brain_sync",
    label: "Sincronizar cerebro",
    category: "brain",
    description: "Atualiza Calendar, Gmail Cloudflare, reunioes, Todoist, indice do vault e auditoria Cloudflare.",
  },
  {
    id: "show_agenda",
    label: "Ver agenda",
    category: "calendar",
    description: "Mostra os proximos eventos carregados do Google Calendar/cache local.",
  },
  {
    id: "add_action",
    label: "Criar tarefa",
    category: "actions",
    description: "Cria uma acao no Obsidian vault e sincroniza com Todoist quando possivel.",
    requires: ["title"],
  },
  {
    id: "notebooklm_status",
    label: "Status NotebookLM",
    category: "research",
    description: "Confere se o bridge local do NotebookLM esta pronto.",
  },
];

function configDir(root = vaultPath()) {
  return path.join(root, "99_Config");
}

function logFile(root = vaultPath()) {
  return path.join(configDir(root), "quick-actions-log.json");
}

function listQuickActions() {
  return QUICK_ACTIONS.map((action) => ({ ...action }));
}

function getQuickAction(id) {
  return listQuickActions().find((action) => action.id === id) || null;
}

function readLog(root = vaultPath()) {
  const file = logFile(root);
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function appendQuickActionLog(entry, options = {}) {
  const root = options.root || vaultPath();
  fs.mkdirSync(configDir(root), { recursive: true });
  const current = readLog(root);
  const record = {
    at: entry.at || new Date().toISOString(),
    id: entry.id || "",
    source: entry.source || "unknown",
    ok: entry.ok !== false,
    result: entry.result || null,
    error: entry.error || null,
  };
  fs.writeFileSync(logFile(root), `${JSON.stringify([record, ...current].slice(0, 200), null, 2)}\n`, "utf8");
  return record;
}

module.exports = {
  appendQuickActionLog,
  getQuickAction,
  listQuickActions,
  readLog,
};

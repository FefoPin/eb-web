// IRIS Quick Actions — user-defined custom buttons that appear on the meeting
// recording screen. Each has a label + an instruction (a prompt) and an optional
// mode scope. Tapping one runs the instruction against the full conversation so
// far and sends the result to the glasses/HUD — no waiting for an automatic cue.
// This mirrors the IRIS app's "Quick actions" feature.
//
// Distinct from quick_actions_manager.js, which holds fixed SYSTEM actions
// (start meeting, sync brain, etc.) with no per-conversation instruction.
const fs = require("fs");
const path = require("path");
const { vaultPath } = require("./actions_manager");
const { getMode, listModes } = require("./meeting_modes");

// Computed fresh each call, not cached at module load, so custom modes created
// after startup are still recognized when scoping a quick action.
function validModeIds() {
  return new Set(listModes().map((m) => m.id));
}

function storeFile(root = vaultPath()) {
  return path.join(root, "99_Config", "iris-quick-actions.json");
}

// Seed defaults mirroring the IRIS examples. modes: [] means "all modes".
const DEFAULTS = [
  {
    id: "close",
    label: "Close",
    instruction:
      "Com base nesta conversa de vendas, me dê as palavras exatas para fechar o negócio agora. " +
      "Seja direto, confiante e use o que foi realmente dito.",
    modes: ["conversation", "everyday"],
    builtin: true,
  },
  {
    id: "boundary",
    label: "Boundary",
    instruction:
      "Estou tentando estabelecer um limite aqui. Escreva exatamente o que dizer para manter minha " +
      "posição sem ser ríspido — uma ou duas frases que eu possa falar em voz alta.",
    modes: ["conversation", "everyday"],
    builtin: true,
  },
  {
    id: "summary",
    label: "Summary",
    instruction:
      "Resuma as principais decisões e quaisquer questões em aberto desta conversa até agora.",
    modes: [],
    builtin: true,
  },
  {
    id: "answer",
    label: "Answer",
    instruction:
      "A outra pessoa acabou de me fazer uma pergunta difícil. Dê uma resposta pensada e direta " +
      "com base no que eu sei desta conversa.",
    modes: ["conversation", "study", "everyday"],
    builtin: true,
  },
];

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 40) || "acao";
}

function sanitize(action) {
  // Keep only real mode ids; an unknown/typo'd mode is dropped (NOT silently
  // remapped to "conversation"), so scoping never widens by accident.
  const valid = validModeIds();
  const modes = Array.isArray(action.modes)
    ? action.modes
        .map((m) => String(m || "").toLowerCase().trim())
        .filter((m) => valid.has(m))
        .filter((v, i, a) => a.indexOf(v) === i)
    : [];
  return {
    id: String(action.id || slugify(action.label)),
    label: String(action.label || action.id || "Ação").trim().slice(0, 40),
    instruction: String(action.instruction || "").trim().slice(0, 2000),
    modes,
    builtin: action.builtin === true,
  };
}

function load(root = vaultPath()) {
  const file = storeFile(root);
  if (!fs.existsSync(file)) return DEFAULTS.map(sanitize);
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (!Array.isArray(data)) return DEFAULTS.map(sanitize);
    return data.map(sanitize);
  } catch {
    return DEFAULTS.map(sanitize);
  }
}

function save(list, root = vaultPath()) {
  const file = storeFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(list.map(sanitize), null, 2)}\n`, "utf8");
  return list;
}

// Actions available in a given mode: unscoped (modes: []) OR scoped to it.
function listForMode(mode, root = vaultPath()) {
  const modeId = getMode(mode).id;
  return load(root).filter((a) => !a.modes.length || a.modes.includes(modeId));
}

function get(id, root = vaultPath()) {
  return load(root).find((a) => a.id === id) || null;
}

function create(input, root = vaultPath()) {
  if (!input || !String(input.label || "").trim() || !String(input.instruction || "").trim()) {
    throw new Error("label and instruction are required");
  }
  const list = load(root);
  const base = input.id ? slugify(input.id) : slugify(input.label);
  let id = base;
  let n = 2;
  while (list.some((a) => a.id === id)) id = `${base}-${n++}`;
  const action = sanitize({ ...input, id, builtin: false });
  list.push(action);
  save(list, root);
  return action;
}

function remove(id, root = vaultPath()) {
  const list = load(root);
  const next = list.filter((a) => a.id !== id);
  if (next.length === list.length) return false;
  save(next, root);
  return true;
}

// Build the prompt for running a quick action against the live transcript.
// `action` is the quick-action object (use get(id) first). The provider supplies
// the transcript and calls the AI engine with the returned {system, user}.
function buildRunPrompt(action, transcript) {
  const instruction = String((action && action.instruction) || action || "").trim();
  const convo = String(transcript || "").slice(-4000);
  const system =
    "Você é o IRIS, copiloto de reunião. Execute a instrução do usuário usando APENAS o que foi dito na " +
    "conversa abaixo. Responda curto e direto (2 a 4 frases, salvo se a instrução pedir mais), em português, " +
    "pronto para aparecer na lente dos óculos. Não repita a instrução nem descreva o que vai fazer.";
  const user = `Instrução: ${instruction}\n\nConversa até agora:\n${convo}`;
  return { system, user };
}

module.exports = {
  DEFAULTS,
  storeFile,
  load,
  save,
  listForMode,
  get,
  create,
  remove,
  buildRunPrompt,
  sanitize,
  slugify,
};

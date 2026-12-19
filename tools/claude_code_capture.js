/**
 * claude_code_capture.js
 *
 * Reads Claude Code's own session transcripts and turns each session into a
 * normal capture payload (provider "claude_code"), so it flows through the same
 * writer, digests and G2 sumexamples as ChatGPT / Claude / Antigravity.
 *
 * Source: ~/.claude/projects/<encoded folder>/<session id>.jsonl, one JSON
 * object per line. Only the conversation is kept:
 *   - user lines typed by a person (origin.kind "human", or no origin on older
 *     versions), with system reminders and slash-command wrappers removed;
 *   - assistant "text" blocks. Thinking, tool calls and tool results are left
 *     out: they are the bulk of a session and are not what was said.
 * Sub-agent transcripts (<session>/subagents/*.jsonl) are not read.
 *
 * Read-only towards Claude Code; no network.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_DIR = path.join(os.homedir(), ".claude", "projects");
// The writer refuses payloads over 3 MB. A long coding session can be far
// larger, so keep the most recent turns and cap each message.
const MAX_MESSAGES = 400;
const MAX_MESSAGE_CHARS = 12000;
const MAX_PAYLOAD_BYTES = 2_500_000;

function projectsDir(override) {
  return override || process.env.EB_CLAUDE_CODE_DIR || DEFAULT_DIR;
}

// One file per session, directly inside each project folder.
function listSessionFiles(dir) {
  let projects;
  try {
    projects = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = [];
  for (const entry of projects) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(dir, entry.name);
    let names;
    try { names = fs.readdirSync(folder, { withFileTypes: true }); } catch { continue; }
    for (const f of names) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const file = path.join(folder, f.name);
      try {
        const st = fs.statSync(file);
        files.push({ file, sessionId: f.name.slice(0, -6), size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* vanished */ }
    }
  }
  return files;
}

function stripNoise(text) {
  return String(text || "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/\1>/g, "")
    .trim();
}

function blocksText(content, wanted) {
  if (typeof content === "string") return wanted === "text" ? content : "";
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === wanted && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n\n");
}

function isHumanTurn(entry) {
  if (entry.isSidechain || entry.isMeta) return false;
  const kind = entry.origin && typeof entry.origin === "object" ? entry.origin.kind : null;
  if (kind && kind !== "human") return false;
  const content = entry.message && entry.message.content;
  // A user line made only of tool results is the tool talking, not the person.
  if (Array.isArray(content) && content.length && content.every((b) => b && b.type === "tool_result")) return false;
  return true;
}

/**
 * Parse the lines of one session file into { title, cwd, updatedMs, messages }.
 */
function parseSession(lines) {
  const messages = [];
  let customTitle = "";
  let agentName = "";
  let summary = "";
  let cwd = "";
  let updatedMs = 0;
  for (const line of lines) {
    if (!line || line[0] !== "{") continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "custom-title" && entry.customTitle) customTitle = String(entry.customTitle);
    else if (entry.type === "agent-name" && entry.agentName) agentName = String(entry.agentName);
    else if (entry.type === "summary" && entry.summary) summary = String(entry.summary);
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    if (entry.isSidechain) continue;
    const ts = Date.parse(entry.timestamp || "") || 0;
    let role;
    let text;
    if (entry.type === "user") {
      if (!isHumanTurn(entry)) continue;
      role = "user";
      text = stripNoise(blocksText(entry.message && entry.message.content, "text"));
    } else {
      role = "assistant";
      text = blocksText(entry.message && entry.message.content, "text").trim();
    }
    if (!text) continue;
    if (!cwd && entry.cwd) cwd = String(entry.cwd);
    if (ts > updatedMs) updatedMs = ts;
    const last = messages[messages.length - 1];
    // One assistant turn is written as many lines (one per content block).
    if (last && last.role === role) {
      last.text += `\n\n${text}`;
      if (ts) last.ts = ts;
    } else {
      messages.push({ role, text, ts });
    }
  }
  return { customTitle, agentName, summary, cwd, updatedMs, messages };
}

function titleFrom(parsed) {
  const own = (parsed.customTitle || parsed.agentName || parsed.summary || "").trim();
  if (own) return own.slice(0, 120);
  const firstUser = parsed.messages.find((m) => m.role === "user");
  const line = firstUser ? firstUser.text.split(/\r?\n/).find((l) => l.trim()) || "" : "";
  return line.trim().replace(/\s+/g, " ").slice(0, 80) || "Claude Code session";
}

// Keep the newest turns that fit; say so at the top when anything was dropped.
function fitMessages(messages) {
  let out = messages.map((m) => (m.text.length > MAX_MESSAGE_CHARS
    ? { ...m, text: `${m.text.slice(0, MAX_MESSAGE_CHARS)}\n\n[…truncated]` }
    : m));
  let dropped = 0;
  if (out.length > MAX_MESSAGES) {
    dropped = out.length - MAX_MESSAGES;
    out = out.slice(-MAX_MESSAGES);
  }
  while (out.length > 1 && Buffer.byteLength(JSON.stringify(out), "utf8") > MAX_PAYLOAD_BYTES) {
    const cut = Math.max(1, Math.floor(out.length / 10));
    dropped += cut;
    out = out.slice(cut);
  }
  if (dropped) {
    out = [{ role: "user", text: `[${dropped} earlier message(s) of this session not captured]`, ts: out[0].ts || 0 }, ...out];
  }
  return out;
}

/**
 * @param {object} options { dir, sinceMs, skip(file) -> boolean }
 * @returns {{ ok: boolean, error?: string, scanned: number, payloads: object[] }}
 */
function collect(options = {}) {
  const dir = projectsDir(options.dir);
  const sinceMs = Number(options.sinceMs) || 0;
  const files = listSessionFiles(dir);
  if (!files) return { ok: false, error: "claude_code_dir_not_found", scanned: 0, payloads: [] };
  const payloads = [];
  let scanned = 0;
  for (const f of files) {
    if (sinceMs && f.mtimeMs < sinceMs) continue;
    if (options.skip && options.skip(f)) continue;
    scanned += 1;
    let raw;
    try { raw = fs.readFileSync(f.file, "utf8"); } catch { continue; }
    const parsed = parseSession(raw.split(/\r?\n/));
    if (!parsed.messages.some((m) => m.role === "user") || !parsed.messages.some((m) => m.role === "assistant")) continue;
    const updatedMs = parsed.updatedMs || f.mtimeMs;
    payloads.push({
      provider: "claude_code",
      conversation_id: f.sessionId,
      title: titleFrom(parsed),
      // Filed by the folder the session worked in, like Antigravity workspaces.
      project_name: parsed.cwd ? path.basename(parsed.cwd.replace(/[\\/]+$/, "")) || null : null,
      updated_at: new Date(updatedMs).toISOString(),
      model: "Claude Code",
      messages: fitMessages(parsed.messages),
      _file: f.file,
      _fingerprint: `${f.size}:${f.mtimeMs}`,
      _updated_ms: updatedMs,
    });
  }
  return { ok: true, scanned, payloads };
}

module.exports = { collect, parseSession, titleFrom, fitMessages, stripNoise, listSessionFiles, projectsDir };

if (require.main === module) {
  // Dry run: print what would be captured, never write anything.
  const days = Number(process.argv[2] || 7);
  const out = collect({ sinceMs: Date.now() - days * 86400000 });
  if (!out.ok) {
    console.error(out.error);
    process.exit(1);
  }
  for (const p of out.payloads) {
    console.log(`${p.updated_at.slice(0, 16)}  ${String(p.project_name || "-").slice(0, 24).padEnd(24)}  ${String(p.messages.length).padStart(4)} msgs  ${p.title}`);
  }
  console.log(`\n${out.payloads.length} session(s) with a conversation, ${out.scanned} scanned (last ${days} days).`);
}

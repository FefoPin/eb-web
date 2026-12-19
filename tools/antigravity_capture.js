/**
 * antigravity_capture.js
 *
 * Reads Google Antigravity's own local conversation index and turns each
 * conversation into a normal capture payload (provider "antigravity"), so it
 * flows through the same writer, digests and G2 sumexamples as ChatGPT/Claude.
 *
 * Source: ~/.gemini/antigravity/conversation_summaries.db (SQLite).
 *   - conversation_summaries: one row per conversation (title, workspace, times).
 *   - conversations_fts_content: the search index Antigravity keeps. Per
 *     conversation, chunk c1 = -1 holds metadata and chunks c1 >= 0 hold the
 *     plain text of a range of steps: c13 = user text, c14 = agent text, and
 *     c8 / c9 = JSON [[step_index, byte_offset], ...] marking where each step
 *     starts inside that chunk's user / agent text.
 *
 * Antigravity keeps that file open, so it is never read in place: the DB (and
 * its -wal/-shm, when present) is copied to a temp folder and read from there.
 * Read-only towards Antigravity; no network.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_DIR = path.join(os.homedir(), ".gemini", "antigravity");
const DB_NAME = "conversation_summaries.db";

function antigravityDir(override) {
  return override || process.env.EB_ANTIGRAVITY_DIR || DEFAULT_DIR;
}

function snapshotDb(dir) {
  const src = path.join(dir, DB_NAME);
  if (!fs.existsSync(src)) return null;
  // A copy taken while Antigravity is writing can be torn, and a torn read
  // could rewrite a note with a shorter transcript. Fingerprint the files
  // before and after copying; if anything moved, retry, then give up until the
  // next poll.
  const fingerprint = () => ["", "-wal"].map((suffix) => {
    try { const st = fs.statSync(src + suffix); return `${st.size}:${st.mtimeMs}`; } catch { return "-"; }
  }).join("|");
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = fingerprint();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-antigravity-"));
    for (const suffix of ["", "-wal", "-shm"]) {
      const from = src + suffix;
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(tmp, DB_NAME + suffix));
    }
    if (fingerprint() === before) return { tmp, file: path.join(tmp, DB_NAME) };
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  throw new Error("antigravity db changed during every copy attempt");
}

function parseOffsets(value) {
  if (value == null || value === "") return [];
  const text = Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value);
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed)
      ? parsed.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      : [];
  } catch {
    return [];
  }
}

// Split one chunk body into its steps. Offsets are UTF-8 byte offsets.
function splitSteps(body, offsets) {
  const buf = Buffer.from(String(body || ""), "utf8");
  if (!buf.length) return [];
  const sorted = offsets.slice().sort((a, b) => a[1] - b[1]);
  if (!sorted.length) return [{ step: 0, text: buf.toString("utf8") }];
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = Math.max(0, Math.min(buf.length, sorted[i][1]));
    const end = i + 1 < sorted.length ? Math.max(start, Math.min(buf.length, sorted[i + 1][1])) : buf.length;
    out.push({ step: sorted[i][0], text: buf.subarray(start, end).toString("utf8") });
  }
  return out;
}

/**
 * Rebuild an ordered user/assistant transcript from the FTS chunks of one
 * conversation. Consecutive steps of the same role are merged (an agent turn
 * is many small steps).
 */
function buildMessages(chunks) {
  const steps = [];
  for (const chunk of chunks) {
    if (Number(chunk.chunk_index) < 0) continue;
    for (const s of splitSteps(chunk.user_body, parseOffsets(chunk.user_offsets))) steps.push({ ...s, role: "user" });
    for (const s of splitSteps(chunk.agent_body, parseOffsets(chunk.agent_offsets))) steps.push({ ...s, role: "assistant" });
  }
  steps.sort((a, b) => a.step - b.step || (a.role === "user" ? -1 : 1));
  const messages = [];
  for (const s of steps) {
    const text = s.text.trim();
    if (!text) continue;
    const last = messages[messages.length - 1];
    if (last && last.role === s.role) last.text += `\n\n${text}`;
    else messages.push({ role: s.role, text });
  }
  return messages;
}

function workspaceName(workspaceUris) {
  try {
    const list = JSON.parse(String(workspaceUris || "[]"));
    const first = Array.isArray(list) && list.length ? String(list[0]) : "";
    if (!first) return null;
    const decoded = decodeURIComponent(first.replace(/^file:\/\/\/?/i, ""));
    const name = decoded.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    return name || null;
  } catch {
    return null;
  }
}

// Antigravity writes Go-style times ("2026-12-01 20:25:55.7568791+00:00").
function parseTime(value) {
  if (!value) return 0;
  const iso = String(value).trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function titleFrom(row, messages) {
  const own = String(row.title || "").trim();
  if (own && own.toLowerCase() !== "generic") return own;
  const firstUser = messages.find((m) => m.role === "user");
  const line = firstUser ? firstUser.text.split(/\r?\n/).find((l) => l.trim()) || "" : "";
  const short = line.trim().replace(/\s+/g, " ").slice(0, 80);
  return short || own || "Antigravity conversation";
}

/**
 * @param {object} options { dir, sinceMs, only (Set of conversation ids) }
 * @returns {{ ok: boolean, error?: string, scanned: number, payloads: object[] }}
 */
function collect(options = {}) {
  const dir = antigravityDir(options.dir);
  const sinceMs = Number(options.sinceMs) || 0;
  let snap;
  try {
    snap = snapshotDb(dir);
  } catch (error) {
    return { ok: false, error: `snapshot_failed: ${error.message}`, scanned: 0, payloads: [] };
  }
  if (!snap) return { ok: false, error: "antigravity_db_not_found", scanned: 0, payloads: [] };

  let db;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(snap.file, { readOnly: true });
    const rows = db.prepare(
      `SELECT conversation_id, title, last_modified_time, last_user_input_time, workspace_uris, killed
         FROM conversation_summaries`
    ).all();
    const chunkStmt = db.prepare(
      `SELECT c1 AS chunk_index, c8 AS user_offsets, c9 AS agent_offsets, c13 AS user_body, c14 AS agent_body
         FROM conversations_fts_content WHERE c0 = ? ORDER BY c1`
    );
    const payloads = [];
    let scanned = 0;
    for (const row of rows) {
      const updatedMs = parseTime(row.last_modified_time) || parseTime(row.last_user_input_time);
      if (sinceMs && updatedMs && updatedMs < sinceMs) continue;
      if (options.only && !options.only.has(row.conversation_id)) continue;
      scanned += 1;
      const messages = buildMessages(chunkStmt.all(row.conversation_id));
      if (!messages.length) continue;
      // Per-step times are not in the index; the last turn is as recent as the
      // conversation itself, which is what the cutoff and the day windows need.
      if (updatedMs) messages[messages.length - 1].ts = updatedMs;
      payloads.push({
        provider: "antigravity",
        conversation_id: String(row.conversation_id),
        title: titleFrom(row, messages),
        // Filed by workspace, the way ChatGPT/Claude notes are filed by project.
        project_name: workspaceName(row.workspace_uris),
        updated_at: updatedMs ? new Date(updatedMs).toISOString() : "",
        model: "Antigravity",
        messages,
        _updated_ms: updatedMs,
      });
    }
    return { ok: true, scanned, payloads };
  } catch (error) {
    return { ok: false, error: `read_failed: ${error.message}`, scanned: 0, payloads: [] };
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
    try { fs.rmSync(snap.tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

module.exports = { collect, buildMessages, splitSteps, parseOffsets, workspaceName, parseTime, titleFrom, antigravityDir };

if (require.main === module) {
  // Dry run: print what would be captured, never write anything.
  const out = collect({});
  if (!out.ok) {
    console.error(out.error);
    process.exit(1);
  }
  for (const p of out.payloads) {
    console.log(`${p.updated_at.slice(0, 16)}  ${String(p.project_name || "-").padEnd(16)}  ${String(p.messages.length).padStart(4)} msgs  ${p.title}`);
  }
  console.log(`\n${out.payloads.length} conversation(s) with text, ${out.scanned} scanned.`);
}

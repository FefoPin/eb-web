"use strict";

// Reader library: the documents the user added (PDF, DOCX, TXT, pasted text)
// and the conversations Even Brain captured on the PC, both served as
// sections the G2 Reader pages through.
//
// Documents live in PersonalCommandCenter/05_Reader (OneDrive-synced, not in
// git: the originals are personal files and the JSON is derived from them).
//   documents/<id>.json   normalized sections + metadata
//   originals/<id>.<ext>  the uploaded file, so a better extractor can rerun
//   archive/              removed documents (never hard-deleted here)

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const readerText = require("./reader_text.cjs");

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_CHUNK_BYTES = 512 * 1024;
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 90 * 1000;
const ID_PATTERN = /^[a-z][a-z0-9-]{5,63}$/;
const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "text", "csv", "log", "rtf"]);

function nowIso(now) { return (now ? now() : new Date()).toISOString(); }
function sha(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
function extension(fileName) { return String(path.extname(String(fileName || "")).slice(1) || "").toLowerCase(); }
function cleanTitle(value, fallback = "Documento") {
  const title = readerText.cleanGlyphs(String(value || "")).replace(/\s+/g, " ").trim().slice(0, 120);
  return title || fallback;
}
function titleFromFileName(fileName) {
  return cleanTitle(String(fileName || "").replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").replace(/\s+-\s+/g, " - "), "Documento");
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.part`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function detectKind(fileName, bytes) {
  const buf = Buffer.from(bytes || []);
  const ext = extension(fileName);
  if (buf.slice(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    if (ext === "docx" || ext === "") return "docx";
    throw Object.assign(new Error(`unsupported_file: .${ext} (ZIP) não é suportado; use PDF, DOCX ou TXT`), { status: 415 });
  }
  if (ext === "pdf") throw Object.assign(new Error("invalid_pdf: o arquivo não começa como um PDF"), { status: 415 });
  if (ext === "doc") throw Object.assign(new Error("unsupported_file: .doc antigo; salve como .docx ou PDF"), { status: 415 });
  // A text file has no NUL bytes in its first KB; a binary almost always does.
  const head = buf.slice(0, 1024);
  if (TEXT_EXTENSIONS.has(ext) || (head.length && !head.includes(0))) return "txt";
  throw Object.assign(new Error(`unsupported_file: .${ext || "?"} não é suportado; use PDF, DOCX ou TXT`), { status: 415 });
}

// Extraction runs in a child process, never on the provider's event loop and
// never in a worker thread: pdf.js crashed the whole runtime with a segfault on
// a 900 KB API guide, and a crash in a worker thread is a crash of the process
// that owns it — the one serving live meetings.
function runExtractChild(kind, bytes, timeoutMs = EXTRACT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "even-brain-reader-"));
    const input = path.join(scratch, "input.bin");
    fs.writeFileSync(input, Buffer.from(bytes));
    const cleanup = () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } };
    const fail = (message) => Object.assign(new Error(message), { status: 422 });
    execFile(process.execPath, ["--max-old-space-size=1024", path.join(__dirname, "reader_extract_child.mjs"), kind, input], {
      cwd: path.join(__dirname, ".."),
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout) => {
      cleanup();
      let message = null;
      try { message = JSON.parse(String(stdout || "")); } catch { message = null; }
      if (message && message.ok) return resolve(message);
      if (error && (error.killed || error.signal)) return reject(fail("extract_timeout: o arquivo demorou demais para ser lido"));
      if (message && message.error) return reject(fail(`extract_failed: ${message.error}`));
      return reject(fail(`extract_failed: ${error ? `${error.code ?? error.signal ?? ""} ${error.message}`.trim() : "saída vazia"}`.slice(0, 300)));
    });
  });
}

async function extractDocument(kind, bytes, { title = "", fileName = "", timeoutMs } = {}) {
  const raw = await runExtractChild(kind, bytes, timeoutMs);
  const fallback = title || titleFromFileName(fileName);
  if (kind === "pdf") {
    const metaTitle = String(raw.title || "").trim();
    // PDF metadata titles are often junk ("Microsoft Word - doc1.docx"); the
    // file name the user chose is the better default.
    const useMeta = !title && metaTitle && !/microsoft|untitled|^document|\.docx?$|\.pdf$/i.test(metaTitle);
    return readerText.normalizePdfPages(raw.pages, { title: title || (useMeta ? metaTitle : fallback) });
  }
  if (kind === "docx") return readerText.normalizeHtml(raw.html, { title: fallback, kind: "docx" });
  return readerText.normalizePlainText(raw.text, { title: fallback, kind: "txt" });
}

function conversationLabel(provider) {
  if (provider === "claude") return "Claude";
  if (provider === "chatgpt") return "ChatGPT";
  if (provider === "antigravity") return "Antigravity";
  if (provider === "claude_code") return "Claude Code";
  return String(provider || "AI");
}

function createReaderLibrary(options = {}) {
  const dir = options.dir;
  if (!dir) throw new Error("reader library needs a dir");
  const now = options.now || null;
  const documentsDir = path.join(dir, "documents");
  const originalsDir = path.join(dir, "originals");
  const archiveDir = path.join(dir, "archive");
  const uploadsDir = options.uploadsDir || path.join(os.tmpdir(), "even-brain-reader-uploads");
  const metaCache = new Map();
  const conversationCache = new Map();

  function docFile(id) {
    if (!ID_PATTERN.test(String(id || ""))) throw Object.assign(new Error("invalid_id"), { status: 400 });
    return path.join(documentsDir, `${id}.json`);
  }

  function metadata(doc) {
    return {
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
      file_name: doc.file_name || "",
      bytes: doc.bytes || 0,
      source: doc.source || "",
      created_at: doc.created_at,
      updated_at: doc.updated_at,
      stats: doc.stats || {},
      warnings: doc.warnings || [],
    };
  }

  function save(normalized, { fileName = "", bytes = null, source = "phone", contentKey = "" } = {}) {
    const key = contentKey || sha(JSON.stringify(normalized.sections));
    const id = `d${key.slice(0, 15)}`;
    const file = docFile(id);
    const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    const stamp = nowIso(now);
    const doc = {
      format: "even-brain-reader-document",
      version: 1,
      id,
      title: normalized.title,
      kind: normalized.kind,
      file_name: fileName ? path.basename(String(fileName)) : "",
      bytes: bytes ? bytes.length : 0,
      source,
      created_at: previous ? previous.created_at : stamp,
      updated_at: stamp,
      stats: normalized.stats,
      warnings: normalized.warnings,
      sections: normalized.sections,
    };
    writeJsonAtomic(file, doc);
    if (bytes) {
      fs.mkdirSync(originalsDir, { recursive: true });
      fs.writeFileSync(path.join(originalsDir, `${id}.${normalized.kind === "txt" ? "txt" : normalized.kind}`), Buffer.from(bytes));
    }
    metaCache.delete(file);
    return doc;
  }

  async function importFile({ fileName = "", bytes, title = "", source = "phone", timeoutMs } = {}) {
    const buf = Buffer.from(bytes || []);
    if (!buf.length) throw Object.assign(new Error("empty_file"), { status: 400 });
    if (buf.length > MAX_UPLOAD_BYTES) throw Object.assign(new Error(`file_too_large: máximo ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`), { status: 413 });
    const kind = detectKind(fileName, buf);
    const normalized = await extractDocument(kind, buf, { title: title ? cleanTitle(title) : "", fileName, timeoutMs });
    const blocking = normalized.warnings.find((w) => w.code === "no_text_layer");
    if (blocking && normalized.stats.chars < 5) throw Object.assign(new Error(`no_text_layer: ${blocking.message}`), { status: 422 });
    return save(normalized, { fileName, bytes: buf, source, contentKey: sha(Buffer.concat([Buffer.from(`${kind}:`), buf])) });
  }

  function importText({ title = "", text = "", source = "phone" } = {}) {
    const value = String(text || "");
    if (!value.trim()) throw Object.assign(new Error("empty_text"), { status: 400 });
    if (value.length > readerText.MAX_TEXT_CHARS * 2) throw Object.assign(new Error("text_too_large"), { status: 413 });
    const normalized = readerText.normalizePlainText(value, { title: cleanTitle(title, "") || "Texto colado", kind: "txt" });
    return save(normalized, { fileName: "", bytes: null, source, contentKey: sha(`text:${value}`) });
  }

  function list() {
    if (!fs.existsSync(documentsDir)) return [];
    const out = [];
    for (const name of fs.readdirSync(documentsDir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(documentsDir, name);
      try {
        const mtime = fs.statSync(file).mtimeMs;
        const cached = metaCache.get(file);
        if (cached && cached.mtime === mtime) { out.push(cached.meta); continue; }
        const meta = metadata(JSON.parse(fs.readFileSync(file, "utf8")));
        metaCache.set(file, { mtime, meta });
        out.push(meta);
      } catch { /* a half-written or foreign file is skipped, never fatal */ }
    }
    return out.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  }

  function get(id) {
    const file = docFile(id);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }

  function rename(id, title) {
    const doc = get(id);
    if (!doc) return null;
    doc.title = cleanTitle(title, doc.title);
    doc.updated_at = nowIso(now);
    writeJsonAtomic(docFile(id), doc);
    metaCache.delete(docFile(id));
    return metadata(doc);
  }

  // Removal is an archive move: a document added by mistake on the phone is
  // one file move away from coming back.
  function remove(id) {
    const file = docFile(id);
    if (!fs.existsSync(file)) return false;
    fs.mkdirSync(archiveDir, { recursive: true });
    const stamp = nowIso(now).replace(/[:.]/g, "-");
    fs.renameSync(file, path.join(archiveDir, `${id}.${stamp}.json`));
    if (fs.existsSync(originalsDir)) {
      for (const name of fs.readdirSync(originalsDir)) {
        if (name.startsWith(`${id}.`)) fs.renameSync(path.join(originalsDir, name), path.join(archiveDir, `${id}.${stamp}.${name.slice(id.length + 1)}`));
      }
    }
    metaCache.delete(file);
    return true;
  }

  // --- Chunked upload: the HTTP relay delivers each request to the PC over a
  // WebSocket, so a phone upload travels in pieces well below any frame limit.
  function sweepUploads() {
    if (!fs.existsSync(uploadsDir)) return;
    for (const name of fs.readdirSync(uploadsDir)) {
      const target = path.join(uploadsDir, name);
      try {
        if (Date.now() - fs.statSync(target).mtimeMs > UPLOAD_TTL_MS) fs.rmSync(target, { recursive: true, force: true });
      } catch { /* best effort */ }
    }
  }
  function uploadDir(uploadId) {
    if (!/^u[a-f0-9]{24}$/.test(String(uploadId || ""))) throw Object.assign(new Error("invalid_upload"), { status: 400 });
    return path.join(uploadsDir, uploadId);
  }
  function beginUpload({ fileName = "", size = 0, title = "" } = {}) {
    const total = Number(size) || 0;
    if (total <= 0) throw Object.assign(new Error("empty_file"), { status: 400 });
    if (total > MAX_UPLOAD_BYTES) throw Object.assign(new Error(`file_too_large: máximo ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`), { status: 413 });
    sweepUploads();
    const uploadId = `u${crypto.randomBytes(12).toString("hex")}`;
    const target = uploadDir(uploadId);
    fs.mkdirSync(target, { recursive: true });
    writeJsonAtomic(path.join(target, "upload.json"), { fileName: path.basename(String(fileName || "")), size: total, title: String(title || ""), received: 0, chunks: 0 });
    return { uploadId, chunkBytes: Math.min(MAX_CHUNK_BYTES, 192 * 1024) };
  }
  function appendChunk(uploadId, index, base64) {
    const target = uploadDir(uploadId);
    const metaFile = path.join(target, "upload.json");
    if (!fs.existsSync(metaFile)) throw Object.assign(new Error("upload_not_found"), { status: 404 });
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    const at = Number(index);
    // A retried chunk the PC already has is acknowledged, not appended twice.
    if (at < meta.chunks) return { received: meta.received, chunks: meta.chunks, duplicate: true };
    if (at !== meta.chunks) throw Object.assign(new Error(`chunk_out_of_order: expected ${meta.chunks}, got ${at}`), { status: 409 });
    const bytes = Buffer.from(String(base64 || ""), "base64");
    if (!bytes.length || bytes.length > MAX_CHUNK_BYTES) throw Object.assign(new Error("invalid_chunk"), { status: 400 });
    if (meta.received + bytes.length > meta.size) throw Object.assign(new Error("upload_size_mismatch"), { status: 400 });
    fs.appendFileSync(path.join(target, "data.bin"), bytes);
    meta.received += bytes.length;
    meta.chunks += 1;
    writeJsonAtomic(metaFile, meta);
    return { received: meta.received, chunks: meta.chunks };
  }
  async function finishUpload(uploadId, { title = "" } = {}) {
    const target = uploadDir(uploadId);
    const metaFile = path.join(target, "upload.json");
    if (!fs.existsSync(metaFile)) throw Object.assign(new Error("upload_not_found"), { status: 404 });
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (meta.received !== meta.size) throw Object.assign(new Error(`upload_incomplete: ${meta.received}/${meta.size}`), { status: 409 });
    try {
      const bytes = fs.readFileSync(path.join(target, "data.bin"));
      return await importFile({ fileName: meta.fileName, bytes, title: title || meta.title, source: "phone" });
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  }

  // --- Conversations captured on the PC (ChatGPT / Claude) -----------------
  function conversationNotes() {
    const summary = options.captureSummary;
    return summary ? summary.loadCaptureNotes() : [];
  }
  function listConversations({ q = "", limit = 80 } = {}) {
    const query = String(q || "").trim().toLowerCase();
    const notes = conversationNotes()
      .filter((note) => note.conversation_id)
      .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    const filtered = query
      ? notes.filter((note) => `${note.title} ${note.topic_project} ${note.firstQuestion || ""}`.toLowerCase().includes(query))
      : notes;
    return {
      total: filtered.length,
      captured: notes.length,
      conversations: filtered.slice(0, Math.max(1, Math.min(300, Number(limit) || 80))).map((note) => ({
        id: String(note.conversation_id),
        provider: note.provider,
        title: cleanTitle(note.title, "(sem título)"),
        project: note.topic_project || "",
        updated_at: note.updated_at || "",
        day: note.day || "",
        time: note.time || "",
        message_count: note.message_count || 0,
      })),
    };
  }
  function getConversation(id) {
    const wanted = String(id || "");
    if (!wanted || wanted.length > 120) return null;
    const note = conversationNotes().find((item) => String(item.conversation_id) === wanted);
    if (!note) return null;
    const key = `${note.provider}:${wanted}`;
    const cached = conversationCache.get(key);
    if (cached && cached.hash && cached.hash === note.content_hash) return cached.value;
    let body = "";
    try { body = fs.readFileSync(path.join(options.vaultRoot || "", note.output_file), "utf8"); } catch { return null; }
    const messages = options.parseTranscript ? options.parseTranscript(body) : [];
    const label = conversationLabel(note.provider);
    const formatted = readerText.conversationSections(messages, { title: note.title, assistantLabel: label });
    const value = {
      id: wanted,
      kind: "conversation",
      provider: note.provider,
      title: cleanTitle(note.title, "(sem título)"),
      project: note.topic_project || "",
      updated_at: note.updated_at || "",
      message_count: note.message_count || messages.length,
      sections: formatted.sections,
      stats: formatted.stats,
      warnings: formatted.warnings,
    };
    conversationCache.set(key, { hash: note.content_hash, value });
    if (conversationCache.size > 40) conversationCache.delete(conversationCache.keys().next().value);
    return value;
  }

  // --- Drop folder: <dir>/inbox -------------------------------------------
  // The folder is OneDrive-synced, so a PDF saved into it from the OneDrive
  // app on the phone (or dropped on the PC) shows up in the Reader without the
  // in-app file picker, which not every Even App WebView implements.
  const inboxDir = path.join(dir, "inbox");
  let inboxRun = null;
  async function importInbox({ max = 3, timeoutMs } = {}) {
    if (inboxRun) return inboxRun;
    inboxRun = (async () => {
      const results = [];
      try {
        fs.mkdirSync(inboxDir, { recursive: true });
        const files = fs.readdirSync(inboxDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && /\.(pdf|docx|txt|md|markdown)$/i.test(entry.name) && !entry.name.startsWith("~$"))
          .map((entry) => entry.name)
          .slice(0, max);
        for (const name of files) {
          const source = path.join(inboxDir, name);
          // OneDrive writes placeholders and partial files; wait for a stable size.
          const stat = fs.statSync(source);
          if (!stat.size || Date.now() - stat.mtimeMs < 3000) continue;
          try {
            const doc = await importFile({ fileName: name, bytes: fs.readFileSync(source), source: "inbox", timeoutMs });
            fs.mkdirSync(path.join(inboxDir, "imported"), { recursive: true });
            fs.renameSync(source, path.join(inboxDir, "imported", name));
            results.push({ file: name, ok: true, id: doc.id });
          } catch (error) {
            fs.mkdirSync(path.join(inboxDir, "failed"), { recursive: true });
            fs.renameSync(source, path.join(inboxDir, "failed", name));
            fs.writeFileSync(path.join(inboxDir, "failed", `${name}.error.txt`), `${error.message}\n`, "utf8");
            results.push({ file: name, ok: false, error: error.message });
          }
        }
      } finally {
        inboxRun = null;
      }
      return results;
    })();
    return inboxRun;
  }

  return {
    dir,
    inboxDir,
    importInbox,
    list,
    get,
    rename,
    remove,
    importFile,
    importText,
    beginUpload,
    appendChunk,
    finishUpload,
    listConversations,
    getConversation,
  };
}

module.exports = {
  MAX_UPLOAD_BYTES,
  MAX_CHUNK_BYTES,
  createReaderLibrary,
  detectKind,
  extractDocument,
  titleFromFileName,
};

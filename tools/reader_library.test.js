const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createReaderLibrary, detectKind } = require("./reader_library");

// Always a temp dir: the checkout is the real vault (see memory: tests write
// into the real vault), so nothing here may touch PersonalCommandCenter.
function tempLibrary(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reader-lib-test-"));
  return { dir, library: createReaderLibrary({ dir, uploadsDir: path.join(dir, "uploads"), ...extra }) };
}

test("kind detection trusts magic bytes over the extension", () => {
  assert.equal(detectKind("a.pdf", Buffer.from("%PDF-1.7 ...")), "pdf");
  assert.equal(detectKind("notes.txt", Buffer.from("hello")), "txt");
  assert.equal(detectKind("x.docx", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0])), "docx");
  assert.throws(() => detectKind("fake.pdf", Buffer.from("not a pdf")), /invalid_pdf/);
  assert.throws(() => detectKind("bin.exe", Buffer.from([0, 1, 2, 0])), /unsupported_file/);
});

test("pasted text is stored, listed, deduplicated and archived on removal", () => {
  const { dir, library } = tempLibrary();
  const first = library.importText({ title: "Prep", text: "# Opening\nHello there." });
  const again = library.importText({ title: "Prep", text: "# Opening\nHello there." });
  assert.equal(first.id, again.id);
  assert.equal(library.list().length, 1);
  assert.equal(library.get(first.id).sections[0].heading, "Opening");
  assert.equal(library.rename(first.id, "Interview prep").title, "Interview prep");
  assert.equal(library.remove(first.id), true);
  assert.equal(library.list().length, 0);
  assert.equal(fs.readdirSync(path.join(dir, "archive")).length, 1);
});

test("ids are validated so a request can never walk out of the library", () => {
  const { library } = tempLibrary();
  assert.throws(() => library.get("../../secrets"), /invalid_id/);
  assert.throws(() => library.appendChunk("../x", 0, "AA=="), /invalid_upload/);
});

test("chunked upload: ordered, retry-safe, size-checked, then extracted", async () => {
  const { library } = tempLibrary();
  const text = Buffer.from("TREINO 1\nCadeira extensora 4 x 10-12\nTREINO 2\nPulley aberto 4 x 8-12\n", "utf8");
  const { uploadId } = library.beginUpload({ fileName: "treino.txt", size: text.length });
  const a = text.subarray(0, 20).toString("base64");
  const b = text.subarray(20).toString("base64");
  assert.throws(() => library.appendChunk(uploadId, 1, b), /chunk_out_of_order/);
  library.appendChunk(uploadId, 0, a);
  assert.equal(library.appendChunk(uploadId, 0, a).duplicate, true);
  await assert.rejects(library.finishUpload(uploadId), /upload_incomplete/);
  library.appendChunk(uploadId, 1, b);
  const doc = await library.finishUpload(uploadId);
  assert.deepEqual(doc.sections.map((s) => s.heading), ["TREINO 1", "TREINO 2"]);
  assert.equal(doc.title, "treino");
});

test("a real PDF is extracted in a child process", async () => {
  const pdf = Buffer.from(minimalPdf("Hello Reader"), "latin1");
  const { library } = tempLibrary();
  const doc = await library.importFile({ fileName: "hello.pdf", bytes: pdf });
  assert.equal(doc.kind, "pdf");
  assert.match(doc.sections[0].text || doc.sections[0].heading, /Hello Reader/);
});

test("conversations come from capture notes, newest first, as question sections", () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), "reader-vault-"));
  fs.writeFileSync(path.join(vault, "a.md"), "## Transcricao normalizada\n\n**Usuario:** First question?\n\n**ChatGPT:** An answer.\n");
  const notes = [
    { provider: "chatgpt", conversation_id: "old", title: "Old", updated_at: "2026-01-01T00:00:00Z", output_file: "a.md", content_hash: "1" },
    { provider: "chatgpt", conversation_id: "new", title: "New", updated_at: "2026-11-01T00:00:00Z", output_file: "a.md", content_hash: "2" },
  ];
  const { library } = tempLibrary({
    vaultRoot: vault,
    captureSummary: { loadCaptureNotes: () => notes },
    parseTranscript: require("./conversation_digest").parseTranscript,
  });
  const listed = library.listConversations();
  assert.deepEqual(listed.conversations.map((c) => c.id), ["new", "old"]);
  const chat = library.getConversation("new");
  assert.equal(chat.sections[0].heading, "QUESTION 1/1");
  assert.equal(chat.sections[0].text, "YOU: First question?\n\nCHATGPT: An answer.");
  assert.equal(library.getConversation("missing"), null);
});

// A one-page PDF with a single line of Helvetica text, offsets computed.
function minimalPdf(text) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, index) => { offsets.push(out.length); out += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

test("drop folder: a stable file is imported and moved, a bad one goes to failed/", async () => {
  const { dir, library } = tempLibrary();
  fs.mkdirSync(path.join(dir, "inbox"), { recursive: true });
  const good = path.join(dir, "inbox", "prep notes.txt");
  const bad = path.join(dir, "inbox", "broken.pdf");
  fs.writeFileSync(good, "OPENING\nSay hello.\n");
  fs.writeFileSync(bad, "not really a pdf");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(good, old, old);
  fs.utimesSync(bad, old, old);
  const results = await library.importInbox();
  assert.deepEqual(results.map((r) => [r.file, r.ok]).sort(), [["broken.pdf", false], ["prep notes.txt", true]]);
  assert.equal(library.list()[0].title, "prep notes");
  assert.ok(fs.existsSync(path.join(dir, "inbox", "imported", "prep notes.txt")));
  assert.ok(fs.existsSync(path.join(dir, "inbox", "failed", "broken.pdf.error.txt")));
});

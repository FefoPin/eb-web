// Text extraction for the Reader, run as a child process.
//
//   node reader_extract_child.mjs <kind> <input-file>   → JSON on stdout
//
// pdf.js parses on whatever thread calls it, and a hostile or just enormous
// PDF can take seconds or crash the runtime outright (a worker thread that
// segfaults takes its whole process with it — measured on a 900 KB API guide).
// The provider is a single event loop that also serves live meetings, so
// extraction runs here, in its own process, with a deadline enforced by
// reader_library.js.
//
// Output is raw geometry (PDF), raw markup (DOCX) or decoded text (TXT).
// Turning that into readable sections is reader_text.cjs's job, so it stays
// pure and testable without a PDF.

import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function decodeText(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "");
  } catch {
    // Not valid UTF-8: almost always a Windows-1252 export.
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function fontIsBold(page, fontName, style) {
  try {
    const font = page.commonObjs.has(fontName) ? page.commonObjs.get(fontName) : null;
    const name = String((font && (font.name || font.loadedName)) || (style && style.fontFamily) || "");
    return Boolean((font && (font.bold || font.black)) || /bold|black|heavy|semibold|demi/i.test(name));
  } catch {
    return false;
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

// A cell's text from its pieces. Letter-spaced titles ("P E R S O N A L")
// arrive one glyph per item with the same gap between every letter; there a
// space is only a gap clearly wider than the letter gap. Ordinary text gets a
// space at any gap wider than a sliver.
function cellText(cell) {
  const parts = cell.parts;
  const single = parts.filter((part) => part.text.trim().length === 1).length;
  const spaced = parts.length >= 4 && single / parts.length >= 0.6;
  const gaps = parts.slice(1).map((part) => part.gap).filter((gap) => gap > 0);
  const letterGap = median(gaps);
  let text = "";
  parts.forEach((part, index) => {
    if (index > 0 && !/\s$/.test(text) && !/^\s/.test(part.text)) {
      const wide = spaced ? part.gap > Math.max(letterGap * 1.8, part.size * 0.3) : part.gap > part.size * 0.15;
      if (wide) text += " ";
    }
    text += spaced ? part.text.trim() || " " : part.text;
  });
  return despace(text).replace(/\s+/g, " ").trim();
}

// The same letter-spacing baked into one string: "P E R S O N A L  T R A I N E R".
// Words are the runs between wider gaps; inside a run of single letters the
// spaces are tracking, not word breaks.
function despace(text) {
  return String(text).split(/\s{2,}/).map((segment) => segment.replace(
    /(?:^|(?<=\s))(?:[\p{L}\p{N}&] ){3,}[\p{L}\p{N}&](?=\s|$)/gu,
    (run) => run.replace(/ /g, ""),
  )).join("  ");
}

async function pdfPages(bytes) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: bytes,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
    stopAtErrors: false,
  });
  const doc = await task.promise;
  const pages = [];
  let title = "";
  try {
    const meta = await doc.getMetadata();
    title = String(meta?.info?.Title || "").trim();
  } catch { /* metadata is optional */ }
  for (let number = 1; number <= doc.numPages; number += 1) {
    const page = await doc.getPage(number);
    // The operator list is what loads the fonts into commonObjs, which is the
    // only place pdf.js exposes a font's real name (and so its weight).
    try { await page.getOperatorList(); } catch { /* weight falls back to style */ }
    const content = await page.getTextContent({ includeMarkedContent: false });
    // A line is everything on one baseline, kept as cells: a horizontal gap
    // wider than a couple of spaces is a column boundary (a table, a
    // "label      value" layout), which reader_text.cjs rebuilds as a table.
    const lines = [];
    let line = null;
    const round = (value) => Math.round(value * 10) / 10;
    const flush = () => {
      if (line) {
        const cells = line.cells
          .map((cell) => ({ text: cellText(cell), x: round(cell.x), right: round(cell.right), bold: cell.boldChars > cell.chars / 2 }))
          .filter((cell) => cell.text);
        if (cells.length) {
          lines.push({
            text: cells.map((cell) => cell.text).join(" "),
            x: round(Math.min(...cells.map((cell) => cell.x))),
            right: round(Math.max(...cells.map((cell) => cell.right))),
            y: round(line.y),
            size: round(line.size),
            bold: line.boldChars > line.chars / 2,
            cells,
          });
        }
      }
      line = null;
    };
    for (const item of content.items) {
      if (typeof item.str !== "string") continue;
      const [a, b, c, d, e, f] = item.transform || [1, 0, 0, 1, 0, 0];
      const size = Math.hypot(c, d) || Math.hypot(a, b) || item.height || 10;
      const text = item.str;
      if (!text.trim()) {
        if (line && text.length) {
          const cell = line.cells[line.cells.length - 1];
          cell.parts.push({ text: " ", gap: 0, size });
        }
        continue;
      }
      const width = Number(item.width) || 0;
      // Stream order, not a y-sort: a two-column PDF keeps its columns in
      // reading order. A new line starts when the baseline moves, or when the
      // stream jumps back left on the same baseline (the next column's text).
      if (line && (Math.abs(f - line.y) > Math.max(2, Math.min(size, line.size) * 0.45) || e < line.cells[0].x - size)) flush();
      const bold = fontIsBold(page, item.fontName, content.styles?.[item.fontName]);
      if (!line) line = { y: f, size, chars: 0, boldChars: 0, cells: [] };
      let cell = line.cells[line.cells.length - 1];
      const gap = cell ? e - cell.right : 0;
      if (!cell || gap > Math.max(size * 1.2, 6)) {
        cell = { parts: [], x: e, right: e + width, chars: 0, boldChars: 0 };
        line.cells.push(cell);
      }
      cell.parts.push({ text, gap: cell.parts.length ? gap : 0, size });
      cell.right = Math.max(cell.right, e + width);
      cell.chars += text.length;
      line.chars += text.length;
      line.size = Math.max(line.size, size);
      if (bold) { cell.boldChars += text.length; line.boldChars += text.length; }
    }
    flush();
    pages.push(lines);
    page.cleanup();
  }
  await doc.destroy();
  return { pages, title };
}

async function docxHtml(bytes) {
  const mammoth = require("mammoth");
  const result = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
  return { html: result.value || "" };
}

async function main() {
  const [kind, input] = process.argv.slice(2);
  const data = new Uint8Array(fs.readFileSync(input));
  if (kind === "pdf") return pdfPages(data);
  if (kind === "docx") return docxHtml(data);
  return { text: decodeText(data) };
}

main()
  .then((result) => { process.stdout.write(JSON.stringify({ ok: true, ...result })); })
  .catch((error) => {
    process.stdout.write(JSON.stringify({ ok: false, error: String((error && error.message) || error) }));
    process.exitCode = 2;
  });

"use strict";

// Reader text pipeline: whatever a PDF, a DOCX, a text file or a paste gives
// us, turned into sections of plain paragraphs the G2 can page through.
//
// Pure and dependency-free on purpose: the provider runs it on uploads and the
// phone app bundles it so a pasted text is readable even when the PC is off.
//
// Lessons taken from the Even Realities Teleprompt (TXT/DOCX/PDF, "simple
// layouts work best", unsupported characters flagged before use) and from
// e-readers: never lose text, rebuild paragraphs instead of showing the PDF's
// line breaks, drop page furniture (running headers, footers, page numbers),
// and keep a section structure so a long document can be skipped through.

const MAX_TEXT_CHARS = 800000;
const MAX_HEADING_CHARS = 120;
const TINY_SECTION_CHARS = 40;

// Characters the G2 firmware font is not known to draw are mapped to a close
// ASCII equivalent; anything else outside the safe set is removed and counted
// so the phone can say so, the way the native Teleprompt flags them.
const GLYPH_MAP = Object.freeze({
  " ": " ", " ": " ", " ": " ", " ": " ", " ": " ", " ": " ", "　": " ",
  "​": "", "‌": "", "‍": "", "﻿": "", "­": "", "⁠": "",
  "ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl",
  "“": "\"", "”": "\"", "„": "\"", "«": "\"", "»": "\"", "″": "\"",
  "‘": "'", "’": "'", "‚": "'", "′": "'", "´": "'", "`": "'",
  "•": "-", "◦": "-", "▪": "-", "■": "-", "●": "-", "○": "-", "⁃": "-", "∙": "-", "": "-", "": "-",
  "►": ">", "▶": ">", "➢": ">", "➤": ">", "→": "->", "←": "<-", "⇒": "=>", "➔": "->",
  "✓": "v", "✔": "v", "✗": "x", "✘": "x", "☐": "[ ]", "☑": "[x]", "☒": "[x]",
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "―": "-", "−": "-",
  "…": "...", "≤": "<=", "≥": ">=", "≠": "!=", "≈": "~", "×": "x",
  "\t": " ", "\u000b": " ", "\f": "\n",
});

// Printable ASCII, Latin-1 letters/punctuation and Latin Extended-A (Portuguese,
// French, Spanish, Italian, German all live here), plus the few symbols the
// display core itself already draws.
function isSafeChar(ch) {
  const code = ch.codePointAt(0);
  if (code === 10) return true;
  if (code >= 0x20 && code <= 0x7e) return true;
  if (code >= 0xa1 && code <= 0x17f) return true;
  return ch === "€" || ch === "·";
}

function cleanGlyphs(value, stats = null) {
  let out = "";
  for (const ch of String(value == null ? "" : value).replace(/\r\n?/g, "\n").normalize("NFC")) {
    if (Object.prototype.hasOwnProperty.call(GLYPH_MAP, ch)) { out += GLYPH_MAP[ch]; continue; }
    if (isSafeChar(ch)) { out += ch; continue; }
    const code = ch.codePointAt(0);
    if (code < 0x20) continue; // control characters carry no meaning on a display
    // Accented letters outside Latin-1 often decompose to a safe base letter.
    const base = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
    if (base && base !== ch && [...base].every(isSafeChar)) { out += base; continue; }
    if (stats) {
      stats.removed = (stats.removed || 0) + 1;
      if (!stats.samples) stats.samples = [];
      if (stats.samples.length < 8 && !stats.samples.includes(ch)) stats.samples.push(ch);
    }
  }
  return out;
}

function collapse(value) { return String(value || "").replace(/[ ]{2,}/g, " ").trim(); }
function letters(value) { return String(value || "").replace(/[^A-Za-zÀ-ÖØ-öø-ſ]/g, ""); }
function upperRatio(value) {
  const all = letters(value);
  if (!all.length) return 0;
  return all.replace(/[^A-ZÀ-ÖØ-Þ]/g, "").length / all.length;
}
function endsSentence(value) { return /[.!?:;]["')\]]?$/.test(String(value || "").trim()); }

const BULLET = /^(?:[-*+>]|\d{1,3}[.)]|[a-zA-Z][.)]|\(\w{1,3}\))\s+\S/;
function isBullet(value) { return BULLET.test(String(value || "").trim()); }
function normalizeBullet(value) { return String(value || "").trim().replace(/^[*+]\s+/, "- "); }

// Inline markdown that would otherwise show as literal asterisks on the lens.
function stripInlineMarkdown(value) {
  return String(value || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\((?:[^)(]|\([^)]*\))*\)/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1");
}

// --- Intermediate representation -------------------------------------------
//
// Every source becomes a flat list of lines:
//   { text, wrap, gap, heading, bullet }
//   wrap     the line runs on into the next one (the text reached the margin)
//   gap      a paragraph break comes before this line
//   heading  0 = body, 1+ = heading strength
// and one function turns that into sections. Only the way `wrap` and `heading`
// are decided differs per source.

function joinWrapped(prev, next) {
  if (/[A-Za-zÀ-ÿ]-$/.test(prev) && /^[a-zà-ÿ]/.test(next)) return `${prev.slice(0, -1)}${next}`;
  return `${prev} ${next}`;
}

function buildSections(lines, { title = "" } = {}) {
  const sections = [];
  let current = { heading: "", paragraphs: [] };
  let paragraph = "";
  let paragraphOpen = false;
  const flushParagraph = () => {
    const text = collapse(paragraph);
    if (text) current.paragraphs.push(text);
    paragraph = "";
    paragraphOpen = false;
  };
  const bodyChars = (section) => section.paragraphs.join(" ").length;
  const startSection = (heading, level, weak = false) => {
    flushParagraph();
    const cleanHeading = collapse(heading).slice(0, MAX_HEADING_CHARS);
    if (current.heading || current.paragraphs.length) {
      // A heading with nothing under it is not a section of its own: it is a
      // title block ("REVENUE MANAGEMENT · Product Manager · Playbook").
      if (current.heading && !current.paragraphs.length) {
        current.heading = `${current.heading} · ${cleanHeading}`.slice(0, MAX_HEADING_CHARS);
        current.level = Math.max(current.level || 0, level);
        return;
      }
      // A weak (bold-only) heading right under a stronger title with next to
      // nothing between them is a label inside that section, not a new one.
      // Same-strength headings never fold: a short section is still a section.
      if (weak && current.heading && level < (current.level || 0) && bodyChars(current) < TINY_SECTION_CHARS) {
        current.paragraphs.push(cleanHeading);
        return;
      }
      sections.push(current);
    }
    current = { heading: cleanHeading, level, paragraphs: [] };
  };

  let previous = null;
  for (const raw of lines) {
    const text = collapse(raw && raw.text);
    if (!text) { flushParagraph(); previous = null; continue; }
    if (raw.heading) { startSection(text, Number(raw.heading) || 1, raw.weak === true); previous = null; continue; }
    const bullet = raw.bullet || isBullet(text);
    // A line that opens in lower case after an unfinished sentence is the same
    // sentence, whatever the margin said (indented quotes, ragged layouts).
    const continues = previous && !raw.gap && /^[a-zà-ÿ]/.test(text) && !endsSentence(paragraph);
    if (!paragraphOpen || raw.gap || bullet || !previous || !(previous.wrap || continues)) {
      flushParagraph();
      paragraph = bullet ? normalizeBullet(text) : text;
      paragraphOpen = true;
    } else {
      paragraph = joinWrapped(paragraph, text);
    }
    previous = { wrap: Boolean(raw.wrap) };
  }
  flushParagraph();
  if (current.heading || current.paragraphs.length) sections.push(current);

  const out = sections
    .map((section) => ({ heading: section.heading, text: section.paragraphs.join("\n\n") }))
    .filter((section) => section.heading || section.text);
  if (!out.length) return [{ heading: collapse(title).slice(0, MAX_HEADING_CHARS), text: "" }];
  return out;
}

// --- Plain text / Markdown --------------------------------------------------

function plainTextLines(text) {
  const raw = String(text || "").split("\n");
  const inFence = { on: false };
  const lines = [];
  // Hard-wrapped prose (e-mails, exported notes at ~72-100 columns) is
  // rejoined; anything else keeps the author's line breaks, which is what a
  // pasted workout table or a list needs.
  const lengths = raw.map((line) => line.trim().length).filter((n) => n > 0).sort((a, b) => a - b);
  const p90 = lengths.length ? lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * 0.9))] : 0;
  const nearMargin = lengths.filter((n) => n >= p90 * 0.8).length;
  const hardWrapped = p90 >= 60 && p90 <= 110 && lengths.length >= 6 && nearMargin / lengths.length >= 0.4;
  let gap = false;
  for (const original of raw) {
    let line = original.replace(/\s+$/, "");
    if (/^\s*(```|~~~)/.test(line)) { inFence.on = !inFence.on; gap = true; continue; }
    if (inFence.on) { lines.push({ text: line.trim(), wrap: false, gap: false, heading: 0 }); continue; }
    if (!line.trim()) { gap = true; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { gap = true; continue; } // horizontal rule
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) continue; // table divider
    const trimmed = line.trim();
    let heading = 0;
    let shown = trimmed;
    const md = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    const boldOnly = trimmed.match(/^\*\*([^*]{2,80})\*\*:?$/);
    if (md) { heading = Math.max(1, 4 - md[1].length); shown = md[2]; }
    else if (boldOnly) { heading = 1; shown = boldOnly[1]; }
    else if (trimmed.length <= 60 && letters(trimmed).length >= 3 && upperRatio(trimmed) >= 0.85 && !/[,;]$/.test(trimmed)) heading = 1;
    if (/^\|.*\|$/.test(shown)) shown = shown.slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean).join(" · ");
    shown = stripInlineMarkdown(shown).replace(/^>\s?/, "");
    const length = shown.length;
    lines.push({
      text: shown,
      heading,
      gap,
      wrap: hardWrapped && !heading && length >= p90 * 0.8,
    });
    gap = false;
  }
  return lines;
}

// --- PDF geometry -----------------------------------------------------------
//
// The extractor hands over lines with their geometry, one array per page:
//   { text, x, right, y, size, bold }
// Page furniture is removed first, then a line "wraps" when it reaches the
// text block's right margin, and a heading is set apart by size or weight.

function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return sorted[Math.floor(sorted.length / 2)];
}
function percentile(values, p) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function furnitureKey(text) {
  return collapse(text).toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ");
}
const PAGE_NUMBER = /^(?:-+\s*)?(?:(?:page|página|pagina|pág\.?|pag\.?|p\.)\s*)?#(?:\s*(?:\/|of|de|sur|von)\s*#)?(?:\s*-+)?$/;

// Running headers and footers: a line in the top/bottom zone of most pages.
// The exact same text repeating is furniture at any size. The same text with
// only its numbers changing ("Page 2", "PREPARATION 3 / 15") is furniture
// only when set smaller than the body: "TREINO 1".."TREINO 5" opening each
// page in a large font is the document's own section titles.
function stripPageFurniture(pages, bodySize = 0) {
  const count = pages.length;
  const zoneLines = (page) => page.filter((line, index) => index < 2 || index >= page.length - 3);
  const exact = new Map();
  const masked = new Map();
  for (const page of pages) {
    const zone = zoneLines(page);
    for (const key of new Set(zone.map((line) => collapse(line.text).toLowerCase()))) exact.set(key, (exact.get(key) || 0) + 1);
    for (const key of new Set(zone.map((line) => furnitureKey(line.text)))) masked.set(key, (masked.get(key) || 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(count * 0.5));
  let removed = 0;
  const cleaned = pages.map((page) => page.filter((line, index) => {
    const key = furnitureKey(line.text);
    const inZone = index < 2 || index >= page.length - 3;
    const small = !bodySize || !Number(line.size) || Number(line.size) < bodySize * 0.97;
    const repeated = count >= 3 && key.length >= 4 && (
      (exact.get(collapse(line.text).toLowerCase()) || 0) >= threshold
      || (small && (masked.get(key) || 0) >= threshold)
    );
    const drop = inZone && (PAGE_NUMBER.test(key) || repeated);
    if (drop) removed += 1;
    return !drop;
  }));
  return { pages: cleaned, removed };
}

// --- PDF tables -------------------------------------------------------------
//
// A table on the lens is one paragraph per row: the first cell, then the
// other cells labelled with their column header, e.g.
//
//   Cadeira extensora unilateral
//   Series / reps: 4 x 10-12 · Descanso: 60-90 s · Foco: Quadriceps
//
// Rows come from stream order, not from y: word processors and browsers emit
// a table cell by cell, row by row, so a row starts when the text returns to
// the first column after visiting another. That is what keeps a cell that
// wraps onto three lines in its own row whatever its vertical alignment.

function lineCells(line) {
  return Array.isArray(line.cells) && line.cells.length ? line.cells : [{ text: line.text, x: line.x, right: line.right, bold: line.bold }];
}
function isMultiCell(line) { return Array.isArray(line.cells) && line.cells.length >= 2; }

function headerLabel(value) {
  const text = collapse(value);
  if (upperRatio(text) >= 0.85) return text.charAt(0) + text.slice(1).toLowerCase();
  return text;
}

// Columns are the left edges data cells share. A header is usually centred
// over its column, so its own left edge is not a column; it is placed by how
// much it overlaps a column's span.
function tableColumns(lines, tol) {
  const cells = lines.flatMap(lineCells).map((cell) => ({ x: Number(cell.x), right: Number(cell.right) }));
  const clusters = [];
  for (const cell of [...cells].sort((a, b) => a.x - b.x)) {
    const last = clusters[clusters.length - 1];
    if (last && cell.x - last.x <= tol) { last.count += 1; last.right = Math.max(last.right, cell.right); }
    else clusters.push({ x: cell.x, right: cell.right, count: 1 });
  }
  const kept = clusters.filter((cluster) => cluster.count >= 2);
  return kept.length >= 2 ? kept : [];
}

function buildTable(lines, columns) {
  const column = (cell) => {
    const x = Number(cell.x);
    const right = Number(cell.right);
    let best = 0;
    let bestOverlap = -Infinity;
    columns.forEach((col, index) => {
      const overlap = Math.min(right, col.right) - Math.max(x, col.x);
      const score = overlap > 0 ? overlap : -Math.abs(x - col.x) - 1000;
      if (score > bestOverlap) { bestOverlap = score; best = index; }
    });
    return best;
  };
  const sorted = columns;
  const rows = [];
  let row = null;
  let lastColumn = -1;
  for (const line of lines) {
    for (const cell of lineCells(line)) {
      const col = column(cell);
      if (!row || (col === 0 && lastColumn !== 0)) {
        row = { cells: sorted.map(() => []), bold: [] };
        rows.push(row);
      }
      row.cells[col].push(cell.text);
      row.bold.push(Boolean(cell.bold) || upperRatio(cell.text) >= 0.85);
      lastColumn = col;
    }
  }
  const texts = rows.map((r) => r.cells.map((parts) => collapse(parts.join(" "))));
  const first = rows[0];
  const hasHeader = rows.length >= 2 && first.bold.length > 0 && first.bold.every(Boolean) && texts[0].every((cell) => cell.length <= 40);
  const header = hasHeader ? texts[0].map(headerLabel) : null;
  const body = hasHeader ? texts.slice(1) : texts;
  return body
    .map((cells) => {
      const filled = cells.map((cell, index) => ({ cell, index })).filter((item) => item.cell);
      if (!filled.length) return "";
      if (!header) return filled.map((item) => item.cell).join(" · ");
      const [lead, ...rest] = filled;
      const leadText = lead.index === 0 ? lead.cell : `${header[lead.index]}: ${lead.cell}`;
      const tail = rest.map((item) => (header[item.index] ? `${header[item.index]}: ${item.cell}` : item.cell)).join(" · ");
      // A short key ("1", "Seg") reads better inline: "Dia 1 · Foco: ...".
      if (lead.index === 0 && lead.cell.length <= 6) return [`${header[0]} ${lead.cell}`.trim(), tail].filter(Boolean).join(" · ");
      return tail ? `${leadText}\n${tail}` : leadText;
    })
    .filter(Boolean);
}

// Splits a page's lines into prose lines and tables, in reading order.
function pageBlocks(page, bodySize) {
  const out = [];
  const tol = Math.max(bodySize * 1.2, 6);
  let index = 0;
  while (index < page.length) {
    const start = page[index];
    if (!isMultiCell(start)) { out.push({ line: start }); index += 1; continue; }
    let regionX = Number(start.x);
    let regionRight = Number(start.right);
    let end = index + 1;
    let lastY = Number(start.y);
    while (end < page.length) {
      const line = page[end];
      // The table ends at a clear vertical gap, at a heading-sized line, or at
      // a single line as wide as the table (the prose resuming).
      if (Math.abs(lastY - Number(line.y)) > bodySize * 6) break;
      if ((Number(line.size) || bodySize) >= bodySize * 1.15) break;
      if (isMultiCell(line)) {
        // A centred header row starts right of the data's first column.
        regionX = Math.min(regionX, Number(line.x));
        regionRight = Math.max(regionRight, Number(line.right));
      } else {
        if (Number(line.right) - Number(line.x) > (regionRight - regionX) * 0.7) break;
        if (Number(line.x) < regionX - tol * 2) break;
      }
      lastY = Number(line.y);
      end += 1;
    }
    const lines = page.slice(index, end);
    const columns = lines.length >= 3 ? tableColumns(lines, tol) : [];
    if (!columns.length) {
      // One "label      value" line is not a table; keep its parts apart.
      out.push({ line: { ...start, text: lineCells(start).map((cell) => cell.text).join(" · ") } });
      index += 1;
      continue;
    }
    out.push({ table: buildTable(lines, columns) });
    index = end;
  }
  return out;
}

function pdfLines(rawPages, stats = {}) {
  // Table-of-contents leaders ("Overview . . . . . 2") are one entry, not a
  // two-column table, and the dots are noise on the lens.
  const LEADER = /(?:\s?\.){4,}\s*/g;
  const pages = rawPages.map((page) => (Array.isArray(page) ? page : (page && page.lines) || [])
    .map((line) => {
      const text = collapse(cleanGlyphs(line.text, stats.glyphs));
      if (/(?:\s?\.){4,}/.test(text)) return { ...line, text: collapse(text.replace(LEADER, " · ")), cells: undefined };
      return {
        ...line,
        text,
        cells: Array.isArray(line.cells)
          ? line.cells.map((cell) => ({ ...cell, text: collapse(cleanGlyphs(cell.text)) })).filter((cell) => cell.text)
          : undefined,
      };
    })
    .filter((line) => line.text));
  const weighted = [];
  for (const line of pages.flat()) for (let i = 0; i < Math.min(200, line.text.length); i += 1) weighted.push(Number(line.size) || 0);
  const bodySize = median(weighted) || 10;
  const { pages: cleaned, removed } = stripPageFurniture(pages, bodySize);
  stats.furnitureRemoved = removed;
  const out = [];
  for (const page of cleaned) {
    const prose = page.filter((line) => line.text.length >= 25 && Math.abs((Number(line.size) || bodySize) - bodySize) < bodySize * 0.12);
    const pageRight = percentile((prose.length ? prose : page).map((line) => Number(line.right)), 0.9);
    const spacings = [];
    for (let i = 1; i < page.length; i += 1) {
      const d = Math.abs(Number(page[i - 1].y) - Number(page[i].y));
      if (d > 0 && d < bodySize * 4) spacings.push(d);
    }
    const lineSpacing = median(spacings) || bodySize * 1.25;
    let prev = null;
    pageBlocks(page, bodySize).forEach((block, index) => {
      if (block.table) {
        block.table.forEach((row) => out.push({ text: row, heading: 0, gap: true, wrap: false, bullet: false }));
        prev = null;
        return;
      }
      const line = block.line;
      const size = Number(line.size) || bodySize;
      const chars = Math.max(1, line.text.length);
      const charWidth = Math.max(1, (Number(line.right) - Number(line.x)) / chars);
      const tolerance = Math.max(charWidth * 3, (pageRight || 1) * 0.04);
      const spacing = prev ? Math.abs(Number(prev.y) - Number(line.y)) : Infinity;
      prev = line;
      const short = line.text.length <= 90 && !/[,;]$/.test(line.text);
      const bigger = size >= bodySize * 1.15;
      // A bold "Label: value" line is a field, not a title.
      const field = /\S:\s+\S/.test(line.text);
      const heading = short && (bigger || (line.bold && !field && !endsSentence(line.text) && line.text.length <= 80 && letters(line.text).length >= 3))
        ? (bigger ? 2 : 1)
        : 0;
      out.push({
        text: line.text,
        heading,
        weak: heading === 1,
        gap: index === 0 ? false : spacing > lineSpacing * 1.45,
        wrap: !heading && Number(line.right) >= pageRight - tolerance,
      });
    });
    // A page break is never a paragraph break by itself: the last line of a
    // page that reached the margin keeps running onto the next page.
  }
  return out;
}

// --- DOCX (mammoth HTML) ----------------------------------------------------

function decodeEntities(value) {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function htmlLines(html, stats = {}) {
  const lines = [];
  const re = /<(h[1-6]|p|li|td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = re.exec(String(html || "")))) {
    const tag = match[1].toLowerCase();
    const text = collapse(cleanGlyphs(decodeEntities(match[2]), stats.glyphs));
    if (!text) continue;
    const heading = tag[0] === "h" ? Math.max(1, 4 - Number(tag[1])) : 0;
    lines.push({ text: tag === "li" ? `- ${text}` : text, heading, gap: true, wrap: false, bullet: tag === "li" });
  }
  return lines;
}

// --- Entry points -----------------------------------------------------------

function documentStats(sections) {
  const text = sections.map((s) => `${s.heading}\n${s.text}`).join("\n");
  const words = (text.match(/\S+/g) || []).length;
  return {
    chars: text.length,
    words,
    sections: sections.length,
    readingMinutes: Math.max(1, Math.round(words / 200)),
  };
}

function capSections(sections, warnings) {
  let total = 0;
  const kept = [];
  for (const section of sections) {
    const size = section.heading.length + section.text.length;
    if (total + size > MAX_TEXT_CHARS) {
      const room = Math.max(0, MAX_TEXT_CHARS - total - section.heading.length);
      if (room > 200) kept.push({ heading: section.heading, text: `${section.text.slice(0, room).replace(/\s+\S*$/, "")} …` });
      warnings.push({ code: "truncated", message: `Documento muito longo: mantidos os primeiros ${Math.round(MAX_TEXT_CHARS / 1000)} mil caracteres.` });
      break;
    }
    kept.push(section);
    total += size;
  }
  return kept;
}

function finish(lines, { title, kind, stats, pageCount = 0 }) {
  const warnings = [];
  let sections = buildSections(lines, { title });
  sections = capSections(sections, warnings);
  const summary = documentStats(sections);
  if (stats.glyphs && stats.glyphs.removed) {
    warnings.push({
      code: "unsupported_characters",
      message: `${stats.glyphs.removed} caractere(s) que o G2 não exibe foram removidos${stats.glyphs.samples && stats.glyphs.samples.length ? ` (${stats.glyphs.samples.join(" ")})` : ""}.`,
    });
  }
  if (kind === "pdf" && pageCount > 0 && summary.chars < pageCount * 40 && summary.chars < 400) {
    warnings.push({ code: "no_text_layer", message: "Este PDF quase não tem texto selecionável (provavelmente escaneado). O G2 só consegue mostrar texto." });
  }
  return {
    title: collapse(cleanGlyphs(title)).slice(0, MAX_HEADING_CHARS) || (sections[0] && sections[0].heading) || "Documento",
    kind,
    sections,
    stats: { ...summary, pages: pageCount || undefined, furnitureRemoved: stats.furnitureRemoved || 0 },
    warnings,
  };
}

function normalizePlainText(text, { title = "", kind = "txt" } = {}) {
  const stats = { glyphs: {} };
  const cleaned = cleanGlyphs(String(text || "").slice(0, MAX_TEXT_CHARS * 2), stats.glyphs);
  return finish(plainTextLines(cleaned), { title, kind, stats });
}

function normalizePdfPages(pages, { title = "" } = {}) {
  const stats = { glyphs: {} };
  return finish(pdfLines(pages || [], stats), { title, kind: "pdf", stats, pageCount: (pages || []).length });
}

function normalizeHtml(html, { title = "", kind = "docx" } = {}) {
  const stats = { glyphs: {} };
  return finish(htmlLines(html, stats), { title, kind, stats });
}

// --- Conversations ----------------------------------------------------------

// A chat answer is Markdown. On the lens it becomes paragraphs and "- " lists;
// code blocks are summarised (nobody reads code on a 576 px display) and
// tables become one "a · b · c" line per row.
function markdownToPlain(markdown) {
  const out = [];
  let fence = null;
  for (const raw of String(markdown || "").replace(/\r/g, "").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const fenceMatch = line.match(/^\s*(```|~~~)\s*([\w+-]*)/);
    if (fenceMatch) {
      if (fence) { out.push(`[código${fence.lang ? ` ${fence.lang}` : ""}: ${fence.lines} linha${fence.lines === 1 ? "" : "s"}]`, ""); fence = null; }
      else fence = { lang: fenceMatch[2] || "", lines: 0 };
      continue;
    }
    if (fence) { fence.lines += 1; continue; }
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) continue;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(""); continue; }
    let text = line.trim();
    if (!text) { out.push(""); continue; }
    const heading = text.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (heading) { out.push("", stripInlineMarkdown(heading[1]).toUpperCase(), ""); continue; }
    if (/^\|.*\|$/.test(text)) text = text.slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean).join(" · ");
    text = text.replace(/^>\s?/, "").replace(/^[*+]\s+/, "- ");
    out.push(stripInlineMarkdown(text));
  }
  if (fence) out.push(`[código: ${fence.lines} linhas]`);
  // Consecutive non-blank lines are separate lines in chat Markdown (lists,
  // short statements); keep each as its own paragraph.
  return cleanGlyphs(out.join("\n"))
    .replace(/cite[a-z]*turn\d+\w*/gi, "")
    .replace(/\bmemcite\b/gi, "")
    .replace(/:::[a-z]*\{[^}]*\}|:::/gi, "")
    .split(/\n+/)
    .map((p) => collapse(p))
    .filter(Boolean)
    .join("\n\n");
}

// Web pages pasted into ChatGPT arrive with every icon as a bare "svg" token
// ("Le Cannet svg ## Accessibilité", "svg svgPrimary User"). Measured on 150 PC
// conversations: 77 such tokens, and no other UI label worth removing —
// "Editar", "Copy" and "Share" were legitimate words every time. A lowercase
// svg after a word that names it ("um arquivo svg", "export as svg") is kept.
const SVG_KEEP_BEFORE = new Set(["arquivo", "arquivos", "file", "files", "formato", "format", "as", "em", "para", "to", "in", "como", "um", "uma", "an", "a", "o", "the", "de", "of", "en", "un", "une", "le", "la", "image", "imagem", "icon", "ícone", "icone"]);
function stripCaptureNoise(text) {
  const source = String(text || "");
  if (!/svg/.test(source)) return source;
  // A token: at a line start or after whitespace (never "<svg", "/svg"), and
  // followed by a capital (the glued "svgLuis"), a separator or the end.
  const out = source.replace(/(^|[^\S\n]+)(\*{0,2})svg\2(?=[A-ZÀ-Ö]|[^\w.>/-]|$)/gm, (match, lead, stars, offset, whole) => {
    const before = whole.slice(0, offset).match(/([\p{L}]+)[^\S\n]*$/u);
    if (before && SVG_KEEP_BEFORE.has(before[1].toLowerCase())) return match;
    return lead ? " " : "";
  });
  return out.replace(/[^\S\n]{2,}/g, " ").replace(/^[^\S\n]+|[^\S\n]+$/gm, "");
}

function conversationSections(messages, { title = "", assistantLabel = "AI" } = {}) {
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && String(m.text || "").trim());
  const questions = list.filter((m) => m.role === "user").length;
  const sections = [];
  let current = null;
  let index = 0;
  for (const message of list) {
    const body = stripCaptureNoise(markdownToPlain(message.text));
    if (!body) continue;
    if (message.role === "user" || !current) {
      if (message.role === "user") index += 1;
      current = { heading: message.role === "user" ? `QUESTION ${index}/${questions}` : "START", parts: [] };
      sections.push(current);
    }
    const label = message.role === "user" ? "YOU" : collapse(cleanGlyphs(message.label || assistantLabel)).toUpperCase() || "AI";
    current.parts.push(`${label}: ${body}`);
  }
  const out = sections.map((s) => ({ heading: s.heading, text: s.parts.join("\n\n") }));
  const warnings = [];
  const capped = capSections(out.length ? out : [{ heading: collapse(title), text: "" }], warnings);
  return { sections: capped, stats: { ...documentStats(capped), questions }, warnings };
}

function sectionsToText(sections) {
  return (Array.isArray(sections) ? sections : [])
    .map((s) => [s.heading ? s.heading.toUpperCase() : "", s.text].filter(Boolean).join("\n\n"))
    .join("\n\n");
}

module.exports = {
  MAX_TEXT_CHARS,
  cleanGlyphs,
  isSafeChar,
  stripInlineMarkdown,
  buildSections,
  plainTextLines,
  stripPageFurniture,
  pdfLines,
  htmlLines,
  normalizePlainText,
  normalizePdfPages,
  normalizeHtml,
  markdownToPlain,
  conversationSections,
  stripCaptureNoise,
  documentStats,
  sectionsToText,
};

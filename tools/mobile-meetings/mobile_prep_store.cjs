"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_PREP_CHARS = 500000;

function cleanTitle(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 160) || "Untitled Prep Note";
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, value, "utf8");
  fs.renameSync(temporary, file);
}

class MobilePrepStore {
  constructor(storageDir) {
    this.dir = path.join(storageDir, "prep-notes");
    this.indexFile = path.join(this.dir, "index.json");
    this.index = this.loadIndex();
  }

  loadIndex() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, "utf8"));
      return {
        selectedId: parsed.selectedId || null,
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      };
    } catch {
      return { selectedId: null, notes: [] };
    }
  }

  persistIndex() { atomicWrite(this.indexFile, `${JSON.stringify(this.index, null, 2)}\n`); }
  noteFile(id) { return path.join(this.dir, `${id}.json`); }

  list() {
    return this.index.notes
      .slice()
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
      .map((note) => ({ ...note, selected: note.id === this.index.selectedId }));
  }

  get(id = this.index.selectedId) {
    if (!id) return null;
    try { return JSON.parse(fs.readFileSync(this.noteFile(id), "utf8")); } catch { return null; }
  }

  save(input = {}) {
    const body = String(input.body ?? input.text ?? "");
    if (body.length > MAX_PREP_CHARS) throw new Error("prep_note_too_large");
    const existing = input.id ? this.get(input.id) : null;
    const id = existing?.id || `prep_${crypto.randomUUID()}`;
    const version = Number(existing?.version || 0) + 1;
    const now = new Date().toISOString();
    const note = {
      id,
      title: cleanTitle(input.title || existing?.title),
      body,
      version,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    if (existing) atomicWrite(`${this.noteFile(id)}.v${existing.version}.bak`, `${JSON.stringify(existing, null, 2)}\n`);
    atomicWrite(this.noteFile(id), `${JSON.stringify(note, null, 2)}\n`);
    const summary = { id, title: note.title, version, chars: body.length, createdAt: note.createdAt, updatedAt: now };
    const index = this.index.notes.findIndex((item) => item.id === id);
    if (index >= 0) this.index.notes[index] = summary; else this.index.notes.unshift(summary);
    if (input.select !== false || !this.index.selectedId) this.index.selectedId = id;
    this.persistIndex();
    return note;
  }

  select(id) {
    if (!this.index.notes.some((item) => item.id === id) || !this.get(id)) throw new Error("prep_note_not_found");
    this.index.selectedId = id;
    this.persistIndex();
    return this.get(id);
  }

  delete(id) {
    const index = this.index.notes.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.index.notes.splice(index, 1);
    try { fs.unlinkSync(this.noteFile(id)); } catch {}
    if (this.index.selectedId === id) this.index.selectedId = this.index.notes[0]?.id || null;
    this.persistIndex();
    return true;
  }

  snapshot() { return { selectedId: this.index.selectedId, selected: this.get(), notes: this.list(), maxChars: MAX_PREP_CHARS }; }
}

module.exports = { MobilePrepStore, MAX_PREP_CHARS, atomicWrite };

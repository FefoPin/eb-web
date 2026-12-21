"use strict";

// Parsed vault notes kept in memory.
//
// The provider reads these lists on the same thread that handles a meeting's
// audio. With a thousand notes, re-reading them held it for 1-3 s, and in the
// running provider even asking Windows whether a file changed costs 0.7 ms each.
// So a known note is answered from memory and checked for outside changes in the
// background, at most every few minutes; the next call sees the result.

const fs = require("fs");

const stampOf = (stat) => `${stat.mtimeMs}|${stat.ctimeMs}|${stat.size}`;

/**
 * @param parse  (text, context) => value
 * @param alwaysCheck  (value) => true for notes that must be checked on every call
 */
function createNoteCache({ parse, alwaysCheck = () => false, recheckMs = 5 * 60_000 }) {
  const entries = new Map();
  const due = new Set();
  let checking = null;

  // Spread out, so notes loaded together are not all due together.
  const nextCheck = () => Date.now() + recheckMs * (1 + Math.random());

  function store(file, tag, stamp, text, context) {
    const value = parse(text.replace(/^\uFEFF/, ""), context);
    entries.set(file, { tag, stamp, value, recheckAt: nextCheck() });
    return value;
  }

  /** The parsed note. `tag` is anything else the value depends on. Throws if the file is missing. */
  function get(file, tag, context) {
    const hit = entries.get(file);
    if (hit && hit.tag === tag) {
      if (!alwaysCheck(hit.value)) {
        if (Date.now() >= hit.recheckAt) { due.add(file); checkDue(); }
        return hit.value;
      }
      if (stampOf(fs.statSync(file)) === hit.stamp) return hit.value;
    }
    entries.delete(file);
    const stamp = stampOf(fs.statSync(file));
    return store(file, tag, stamp, fs.readFileSync(file, "utf8"), context);
  }

  function checkDue() {
    if (!checking) {
      checking = (async () => {
        for (const file of due) {
          due.delete(file);
          const hit = entries.get(file);
          if (!hit) continue;
          const stat = await fs.promises.stat(file).catch(() => null);
          if (entries.get(file) !== hit) continue;
          if (!stat || stampOf(stat) !== hit.stamp) entries.delete(file);
          else hit.recheckAt = nextCheck();
        }
      })().finally(() => { checking = null; });
    }
    return checking;
  }

  /** Load notes ahead of the first call, giving the thread back after each one. */
  async function warm(items) {
    for (const { file, tag, context } of items) {
      if (entries.get(file)?.tag === tag) continue;
      try {
        const stat = await fs.promises.stat(file);
        const text = await fs.promises.readFile(file, "utf8");
        if (entries.get(file)?.tag !== tag) store(file, tag, stampOf(stat), text, context);
      } catch { /* missing or unreadable: get() decides */ }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return {
    get,
    warm,
    checkDue,
    forget: (file) => entries.delete(file),
    files: () => [...entries.keys()],
  };
}

module.exports = { createNoteCache };

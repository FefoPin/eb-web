"use strict";

// Shared text-safety layer for the mobile/G2 product only. The frozen
// HTTP/browser product does not use it.
//
// Why this exists
// ---------------
// Every display path in this product ended in some variant of
// `String(value || "")`. That is a silent trap: hand it an object and it
// produces the literal string "[object Object]", which is truthy, passes every
// downstream emptiness and hallucination check, and gets rendered — and, in the
// transcript's case, persisted into the saved meeting record.
//
// The rule here is the opposite of defensive stringification: an unexpected
// object is *not* text and must never become text. It is dropped, counted, and
// made visible in diagnostics, so the architecture bug that produced it stays
// findable instead of being papered over on screen.

// Shapes we understand and can legitimately read a string out of. Anything else
// is an integration bug, not a formatting decision.
const KNOWN_TEXT_KEYS = Object.freeze(["text", "transcript", "content", "value", "label", "title"]);

// Refusing objects is not enough. Once something upstream has already coerced an
// object with `String(...)`, what arrives here is a perfectly ordinary *string*
// that reads "[object Object]" — and a formatter that only rejects objects waves
// it straight through. It is never anything a person said or a model wrote, so
// it is treated as corruption wherever it appears, including in data that was
// persisted by an earlier build.
const STRINGIFIED_OBJECT = /\[object [A-Z]\w+\]|(?:^|\s)object Object(?:\s|$)/;

/** True when a string is the residue of a bad coercion rather than real text. */
function isStringifiedObject(value) {
  return typeof value === "string" && STRINGIFIED_OBJECT.test(value);
}

/**
 * Removes stringified-object residue from a line, keeping any real text around
 * it. A segment that is nothing but residue becomes empty.
 */
function stripStringifiedObjects(value) {
  return String(value)
    .replace(/\[object [A-Z]\w+\]/g, " ")
    .replace(/(?:^|\s)object Object(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const diagnostics = {
  rejected: 0,
  lastReason: "",
  lastAt: null,
  lastContext: "",
  samples: [],
};

function describe(value) {
  if (Array.isArray(value)) return `array(${value.length})`;
  if (value instanceof Error) return "error";
  if (typeof value === "object") {
    const keys = Object.keys(value).slice(0, 6);
    return `object{${keys.join(",")}}`;
  }
  return typeof value;
}

function reject(value, context) {
  diagnostics.rejected += 1;
  diagnostics.lastReason = describe(value);
  diagnostics.lastAt = new Date().toISOString();
  diagnostics.lastContext = String(context || "");
  diagnostics.samples.unshift({ at: diagnostics.lastAt, context: diagnostics.lastContext, shape: diagnostics.lastReason });
  diagnostics.samples = diagnostics.samples.slice(0, 10);
  // Loud in development, silent-but-counted in production. Never thrown: a
  // rendering bug must not take a live meeting down with it.
  try {
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn(`[EvenBrain] refused to render a non-text value (${diagnostics.lastReason})${context ? ` at ${context}` : ""}`);
    }
  } catch { /* logging is best effort */ }
  return "";
}

/**
 * The single gate every user-facing string passes through.
 *
 * string          -> used as-is
 * number/boolean  -> rendered (finite numbers only; NaN and Infinity are not text)
 * null/undefined  -> "" (an absent value is not an error)
 * known shape     -> the string field it actually carries, recursively checked
 * anything else   -> "" plus a diagnostic
 */
function toDisplayText(value, context = "") {
  if (typeof value === "string") {
    if (!isStringifiedObject(value)) return value;
    // Real words either side of the residue are still worth showing; residue on
    // its own is not, and either way it is counted as a defect.
    const salvaged = stripStringifiedObjects(value);
    reject(`stringified-object in: ${value.slice(0, 40)}`, context);
    return salvaged;
  }
  if (value == null) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : reject(value, context);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) {
    // An array of strings is a legitimate multi-line value; an array of objects
    // is the "[object Object] × 3" bug in the making.
    const parts = value.map((entry) => (typeof entry === "string" ? entry : toDisplayText(entry, context)));
    const usable = parts.filter((part) => part !== "");
    if (!usable.length && value.length) return reject(value, context);
    return usable.join("\n");
  }
  if (typeof value === "object") {
    for (const key of KNOWN_TEXT_KEYS) {
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim()) return candidate;
    }
    return reject(value, context);
  }
  return reject(value, context);
}

/** `toDisplayText` plus whitespace collapsing — the common case for one line. */
function toDisplayLine(value, context = "") {
  return toDisplayText(value, context).replace(/\s+/g, " ").trim();
}

/**
 * True when a value is safe to show. Used by callers that need to decide
 * between "render this" and "keep the last good value".
 */
function isDisplayable(value) {
  if (typeof value === "string") return stripStringifiedObjects(value) !== "";
  if (value == null) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean" || typeof value === "bigint") return true;
  return toDisplayText(value, "probe") !== "";
}

function displayTextDiagnostics() {
  return { ...diagnostics, samples: diagnostics.samples.slice(0, 5) };
}

function resetDisplayTextDiagnostics() {
  diagnostics.rejected = 0;
  diagnostics.lastReason = "";
  diagnostics.lastAt = null;
  diagnostics.lastContext = "";
  diagnostics.samples = [];
}

module.exports = {
  toDisplayText,
  toDisplayLine,
  isDisplayable,
  isStringifiedObject,
  stripStringifiedObjects,
  displayTextDiagnostics,
  resetDisplayTextDiagnostics,
  KNOWN_TEXT_KEYS,
};

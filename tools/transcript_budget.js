"use strict";

/**
 * Share a transcript's character budget across its messages.
 *
 * The three importers each walked the messages in order, subtracting from one
 * shared budget, and `break`-ing at the first message that overflowed. Whatever
 * came after was simply absent from the note.
 *
 * That is fine until somebody pastes a Jira page into the question. One 6 KB
 * user message then consumes the whole budget, the loop breaks, and the
 * assistant's answer — the part worth keeping — never reaches the file. Found
 * 2026-09-21: 115 of 2240 captured conversations held a question and no answer
 * at all, and 73% of those ended at the truncation marker.
 *
 * So: no message may starve another. Every message appears, even if only as a
 * stub. Short messages are written in full and hand their unused share to the
 * long ones, which is what keeps a normal conversation untouched — this only
 * changes the shape of transcripts that were being cut off anyway.
 */

/** The ellipsis a truncated message ends with. */
const ELLIPSIS = "…";

/** Below this, a slice is noise rather than content, so the message is dropped. */
const MIN_USEFUL_SLICE = 40;

/**
 * How many characters each message may use.
 *
 * Two passes. The first gives everyone an equal share and notes who did not
 * need all of it; the second splits the leftovers among those who did, in
 * proportion to what they asked for. A conversation that fits gets its full
 * length back and is never touched.
 */
function allocate(lengths, limit) {
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total <= limit) return lengths.slice();

  const count = lengths.length;
  if (!count) return [];

  const fairShare = Math.floor(limit / count);
  const allowance = lengths.map((length) => Math.min(length, fairShare));
  const used = allowance.reduce((sum, value) => sum + value, 0);
  let spare = limit - used;

  // Who still wants more, and how much more they want in total.
  const hungry = [];
  let wanted = 0;
  for (let index = 0; index < count; index += 1) {
    const shortfall = lengths[index] - allowance[index];
    if (shortfall > 0) {
      hungry.push(index);
      wanted += shortfall;
    }
  }

  if (spare > 0 && wanted > 0) {
    for (const index of hungry) {
      const shortfall = lengths[index] - allowance[index];
      const extra = Math.floor((shortfall / wanted) * spare);
      allowance[index] += extra;
    }
    // Rounding leaves a few characters over; give them to the longest message.
    const after = allowance.reduce((sum, value) => sum + value, 0);
    let remainder = limit - after;
    for (const index of hungry) {
      if (remainder <= 0) break;
      const room = lengths[index] - allowance[index];
      const give = Math.min(room, remainder);
      allowance[index] += give;
      remainder -= give;
    }
  }

  return allowance;
}

/**
 * Render messages as `**Role:** text` lines within `limit` characters.
 *
 * `messages` is `[{ role, text }]`; `label` maps a role to its display name.
 * Returns the lines and whether anything was shortened, so the caller can add
 * its own "truncated" note in its own wording.
 */
function buildTranscript(messages, { limit = 12000, label = (role) => role } = {}) {
  const usable = (Array.isArray(messages) ? messages : [])
    .map((message) => ({
      role: message && message.role,
      text: String((message && message.text) || "").replace(/\s+/g, " ").trim(),
    }))
    .filter((message) => message.text);

  if (!usable.length) return { lines: [], truncated: false };

  const rendered = usable.map((message) => `**${label(message.role) || message.role}:** ${message.text}`);
  const allowance = allocate(rendered.map((line) => line.length), limit);

  const lines = [];
  let truncated = false;
  for (let index = 0; index < rendered.length; index += 1) {
    const line = rendered[index];
    const allowed = allowance[index];
    if (allowed >= line.length) {
      lines.push(line);
    } else if (allowed >= MIN_USEFUL_SLICE) {
      lines.push(`${line.slice(0, allowed - 1).trimEnd()}${ELLIPSIS}`);
      truncated = true;
    } else {
      // No room for anything meaningful, but the turn still happened: say so
      // rather than leaving a silent hole where an answer used to be.
      lines.push(`**${label(usable[index].role) || usable[index].role}:** ${ELLIPSIS}`);
      truncated = true;
    }
    lines.push("");
  }

  return { lines, truncated };
}

module.exports = { allocate, buildTranscript, ELLIPSIS, MIN_USEFUL_SLICE };

"use strict";
function clean(value) { return String(value || "").replace(/\s+/g, " ").trim(); }
function createTranscriptState(language = "auto") { return { previousFinal: "", previousSpeakerLabel: "", currentFinal: "", currentPartial: "", currentSpeakerLabel: "", displayCurrent: "", language, updatedAt: null, droppedDuplicateUpdates: 0, renderCount: 0, renderLatencyTotalMs: 0 }; }
function resetTranscriptState(state, language = "auto") { Object.assign(state, createTranscriptState(language)); return state; }
function applyPartial(state, text, options = {}) {
  const partial = clean(text);
  if (!partial || partial === state.currentPartial || partial === state.displayCurrent) { state.droppedDuplicateUpdates += 1; return false; }
  if (state.currentFinal && !state.currentPartial) { state.previousFinal = state.currentFinal; state.previousSpeakerLabel = state.currentSpeakerLabel; state.currentFinal = ""; }
  const previous = state.displayCurrent;
  state.currentPartial = partial; state.displayCurrent = partial; state.currentSpeakerLabel = options.speakerLabel || state.currentSpeakerLabel; state.language = options.language || state.language; state.updatedAt = options.updatedAt || new Date().toISOString();
  return !(partial.startsWith(previous) && partial.length - previous.length < Number(options.minimumRenderDelta || 3));
}
function applyFinal(state, text, options = {}) {
  const finalText = clean(text);
  if (!finalText || finalText === state.currentFinal || (finalText === state.displayCurrent && !state.currentPartial)) { state.droppedDuplicateUpdates += 1; return false; }
  if (options.joinToPrevious === true && state.currentFinal) {
    state.currentFinal = `${state.currentFinal}${finalText}`;
    state.currentPartial = ""; state.displayCurrent = state.currentFinal; state.currentSpeakerLabel = options.speakerLabel || state.currentSpeakerLabel; state.language = options.language || state.language; state.updatedAt = options.updatedAt || new Date().toISOString();
    return true;
  }
  if (state.currentFinal && state.currentFinal !== finalText) { state.previousFinal = state.currentFinal; state.previousSpeakerLabel = state.currentSpeakerLabel; }
  state.currentFinal = finalText; state.currentPartial = ""; state.displayCurrent = finalText; state.currentSpeakerLabel = options.speakerLabel || state.currentSpeakerLabel; state.language = options.language || state.language; state.updatedAt = options.updatedAt || new Date().toISOString();
  return true;
}
function wrapLines(value, width, maxLines) {
  const input = clean(value); if (!input) return [];
  const inputWords = input.split(" "); const lines = []; let line = "";
  for (const word of inputWords) { const next = line ? `${line} ${word}` : word; if (next.length <= width || !line) line = next; else { lines.push(line); line = word; } if (lines.length >= maxLines) break; }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && input.length > lines.join(" ").length) lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, Math.max(1, width - 1))}…`;
  return lines.slice(0, maxLines);
}
function labelText(label, text) { const cleanLabel = clean(label); const cleanValue = clean(text); return cleanLabel && cleanValue ? `${cleanLabel}: ${cleanValue}` : cleanValue; }
function renderTranscriptLines(state, options = {}) { const started = Date.now(); const width = Number(options.width || 58); const previous = wrapLines(labelText(state.previousSpeakerLabel, state.previousFinal), width, 1); const current = wrapLines(labelText(state.currentSpeakerLabel, state.displayCurrent || state.currentFinal || state.currentPartial), width, 2); state.renderCount += 1; state.renderLatencyTotalMs += Date.now() - started; return { previous: previous[0] || "", current, lines: [...previous, ...current], averageRenderLatencyMs: state.renderCount ? state.renderLatencyTotalMs / state.renderCount : 0 }; }
function snapshot(state) { const rendered = renderTranscriptLines(state); return { previousFinal: state.previousFinal, previousSpeakerLabel: state.previousSpeakerLabel, currentFinal: state.currentFinal, currentPartial: state.currentPartial, currentSpeakerLabel: state.currentSpeakerLabel, displayCurrent: state.displayCurrent, language: state.language, updatedAt: state.updatedAt, droppedDuplicateUpdates: state.droppedDuplicateUpdates, averageRenderLatencyMs: rendered.averageRenderLatencyMs, displayLines: rendered.lines }; }
module.exports = { createTranscriptState, resetTranscriptState, applyPartial, applyFinal, renderTranscriptLines, snapshot };

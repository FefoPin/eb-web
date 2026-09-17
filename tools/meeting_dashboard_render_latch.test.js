"use strict";

// TRANSCRIPT_FREEZES_IN_A_BACKGROUND_TAB — 2026-09-10, EB-Web.
//
// The user's meeting "travou": at 10:34 elapsed the Meeting Assistant showed a
// single half-finished line while the engine held 8300 characters and was still
// transcribing. Measured in a live page at the time:
//
//     streamState.segments        18       <- the data had arrived
//     transcriptSegments          18       <- and reached the render layer
//     transcriptOriginalBox       0 chars  <- and was never painted
//     transcriptRenderQueued      true     <- latched, forever
//     document.hidden             true
//     requestAnimationFrame       did not fire within 3 s
//
// `renderTranscript()` raised the latch and scheduled a rAF to lower it. rAF is
// suspended in a hidden tab — and the dashboard tab is behind Meet or Teams for
// the whole meeting — so the latch stayed up and every later repaint returned
// at the guard.
//
// The scheduler is a closure inside meeting_dashboard.html, so this suite
// extracts it and runs it against a fake clock: a rAF that never fires (hidden
// tab) and a setTimeout that does.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "meeting_dashboard.html"), "utf8");

function loadRenderTranscript({ rafFires }) {
  const body = SOURCE.match(/function renderTranscript\(force\) \{[\s\S]*?\n        \}/);
  assert.ok(body, "renderTranscript could not be located in meeting_dashboard.html");

  const timers = [];
  const context = {
    transcriptRenderQueued: false,
    forceNextRender: false,
    painted: [],
    requestAnimationFrame(fn) { if (rafFires) fn(); },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    renderTranscriptNow(rebuild) { context.painted.push({ rebuild }); },
  };
  vm.createContext(context);
  vm.runInContext(body[0], context);
  return {
    context,
    render: (force) => vm.runInContext(`renderTranscript(${force ? "true" : "false"})`, context),
    runTimers: () => { const due = timers.splice(0); for (const t of due) t.fn(); },
  };
}

test("TRANSCRIPT_FREEZES_IN_A_BACKGROUND_TAB: a hidden tab still paints the transcript", () => {
  const h = loadRenderTranscript({ rafFires: false });

  h.render(false);
  assert.equal(h.context.painted.length, 0, "nothing paints synchronously");
  h.runTimers();
  assert.equal(h.context.painted.length, 1, "the transcript never painted while the tab was hidden");
  assert.equal(h.context.transcriptRenderQueued, false, "the latch must be lowered by whichever scheduler ran");
});

test("the latch does not stick, so later segments keep arriving on screen", () => {
  // This is the actual bug: not one lost frame, but every frame after it.
  const h = loadRenderTranscript({ rafFires: false });
  for (let i = 0; i < 5; i += 1) {
    h.render(false);
    h.runTimers();
  }
  assert.equal(h.context.painted.length, 5, "the panel froze after the first repaint");
});

test("a visible tab still paints on the animation frame, not a timer", () => {
  // The timer is a fallback, never a downgrade: when rAF works it wins, and the
  // transcript keeps its frame-accurate cadence.
  const h = loadRenderTranscript({ rafFires: true });
  h.render(false);
  assert.equal(h.context.painted.length, 1, "rAF should have painted immediately");
  h.runTimers();
  assert.equal(h.context.painted.length, 1, "the fallback must not paint a second time");
});

test("a forced rebuild survives the fallback path", () => {
  // setTranscriptTab / font changes / returning to the tab all pass force=true;
  // losing it would leave stale rows cached under their old keys.
  const h = loadRenderTranscript({ rafFires: false });
  h.render(true);
  h.runTimers();
  assert.deepEqual(h.context.painted, [{ rebuild: true }]);
  assert.equal(h.context.forceNextRender, false, "the force flag must be consumed, not left armed");
});

test("two repaints requested before either scheduler runs collapse into one", () => {
  const h = loadRenderTranscript({ rafFires: false });
  h.render(false);
  h.render(false);
  h.runTimers();
  assert.equal(h.context.painted.length, 1, "the coalescing guard was lost");
});

// Returning to the tab must flush, not rebuild. A forced rebuild empties the
// box and recreates every row, which resets scrollTop — so a reader who had
// scrolled up to an earlier passage, switched to Meet and came back would lose
// their place. Caught in review, not by the suite.
test("the visibility handler flushes without forcing a rebuild", () => {
  const handler = SOURCE.match(/document\.addEventListener\("visibilitychange"[\s\S]*?\n        \}\);/);
  assert.ok(handler, "the visibilitychange handler could not be located");
  assert.ok(/renderTranscript\(false\)/.test(handler[0]),
    "returning to the tab must flush the pending paint");
  assert.ok(!/renderTranscript\(true\)/.test(handler[0]),
    "a forced rebuild here throws away the reader's scroll position");
});

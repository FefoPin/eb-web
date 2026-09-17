const test = require("node:test");
const assert = require("node:assert/strict");
const { TranscriptStore, REASONS, SOURCES } = require("./transcript_store");

function store(options) {
  return new TranscriptStore(options).reset(1);
}

// ---------------------------------------------------------------------------
// Partial / final semantics (§13, §17, §18)
// ---------------------------------------------------------------------------

test("a partial only ever replaces the active partial", () => {
  const s = store();
  s.commitFinal("First committed sentence.", {});
  s.commitFinal("Second committed sentence.", {});
  const before = s.finalSegments.map((segment) => segment.text);

  s.applyPartial("and now I am saying");
  s.applyPartial("and now I am saying something else");

  assert.deepEqual(s.finalSegments.map((segment) => segment.text), before);
  assert.equal(s.activePartial.text, "and now I am saying something else");
});

test("P1..P3 then FINAL yields exactly one segment and no duplicates", () => {
  // §41 verbatim.
  const s = store();
  s.applyPartial("I need");
  s.applyPartial("I need to validate");
  s.applyPartial("I need to validate the rule");
  const result = s.commitFinal("I need to validate the rule.", {});

  assert.equal(result.committed, true);
  assert.deepEqual(s.finalSegments.map((segment) => segment.text), ["I need to validate the rule."]);
  assert.equal(s.activePartial, null);
  assert.equal(s.fullText(), "I need to validate the rule.");
});

test("a final clears only its own partial and never a previous final", () => {
  const s = store();
  s.commitFinal("Committed earlier.", {});
  s.applyPartial("in progress");
  s.commitFinal("Now finished.", {});
  assert.deepEqual(s.finalSegments.map((segment) => segment.text), ["Committed earlier.", "Now finished."]);
  assert.equal(s.activePartial, null);
});

test("rapid partial/partial/final/partial keeps every final", () => {
  const s = store();
  const script = [
    ["p", "one"], ["p", "one two"], ["f", "One two."],
    ["p", "three"], ["p", "three four"], ["f", "Three four."],
    ["p", "five"],
  ];
  for (const [kind, text] of script) {
    if (kind === "p") s.applyPartial(text);
    else s.commitFinal(text, {});
  }
  assert.deepEqual(s.finalSegments.map((segment) => segment.text), ["One two.", "Three four."]);
  assert.equal(s.activePartial.text, "five");
});

// ---------------------------------------------------------------------------
// Immutability (§14) — the core data-safety guarantee
// ---------------------------------------------------------------------------

test("a committed segment is never rewritten by later provider output", () => {
  const s = store();
  s.commitFinal("The merchant rule must be validated.", {});
  const committed = s.finalSegments[0];
  const original = committed.text;

  // Later hypotheses that contradict it, a conflicting final, more partials:
  s.applyPartial("The merchant rule must be");
  s.applyPartial("completely different words now");
  s.commitFinal("Something else entirely.", {});

  assert.equal(s.finalSegments[0].text, original);
  assert.equal(s.finalSegments[0].id, committed.id);
});

test("punctuation repair is allowed; a word change is not", () => {
  const s = store();
  const segment = s.commitFinal("we ship on friday", {}).segment;
  assert.equal(s.repairPunctuation(segment.id, "We ship on Friday."), true);
  assert.equal(s.finalSegments[0].text, "We ship on Friday.");
  assert.equal(s.finalSegments[0].revisions[0].reason, REASONS.REVISION_PUNCTUATION);
  // Same segment, different words — refused.
  assert.equal(s.repairPunctuation(segment.id, "We ship on Monday."), false);
  assert.equal(s.finalSegments[0].text, "We ship on Friday.");
});

// ---------------------------------------------------------------------------
// Long utterances (§15, §16) — the disappearing-text bug
// ---------------------------------------------------------------------------

test("a long utterance commits its stable prefix instead of waiting for an endpoint", () => {
  const s = store({ stablePrefixMinWords: 6, stablePrefixUpdates: 2, stablePrefixTailWords: 3 });
  const sentence = "first we need to validate the rule then compare the merchant configuration and after that".split(" ");
  for (let index = 4; index <= sentence.length; index += 1) {
    s.applyPartial(sentence.slice(0, index).join(" "));
  }
  // Words that survived repeated hypotheses are durable now, with an unstable
  // tail still in the mutable cell.
  assert.ok(s.finalSegments.length >= 1, "expected a stable-prefix commit");
  assert.equal(s.finalSegments[0].source, SOURCES.STABLE_PREFIX);
  const durable = s.fullText();
  assert.ok(durable.startsWith("first we need to validate"), durable);
  assert.ok(s.activePartial.text.length > 0, "an unstable tail remains mutable");
  // Nothing is both durable and pending — no duplicate words on screen.
  assert.equal(`${durable} ${s.activePartial.text}`.trim(), sentence.join(" "));
});

test("five minutes of continuous speech loses nothing and duplicates nothing", () => {
  // §38 TEST 3, at the store layer: one speaker, never pausing, provider never
  // endpointing until the very end.
  const s = store({ stablePrefixMinWords: 12, stablePrefixUpdates: 3, stablePrefixTailWords: 4 });
  const spoken = [];
  for (let i = 0; i < 750; i += 1) spoken.push(`word${i}`); // ~5 min at 150 wpm
  for (let index = 1; index <= spoken.length; index += 1) {
    s.applyPartial(spoken.slice(0, index).join(" "));
  }
  const finalText = spoken.join(" ");
  s.commitFinal(finalText, {});

  const rebuilt = s.fullText().split(" ");
  assert.deepEqual(rebuilt, spoken, "the transcript must equal exactly what was said");
  assert.equal(new Set(rebuilt).size, rebuilt.length, "no word may appear twice");
  assert.ok(s.finalSegments.length > 1, "a long turn should have become durable in pieces");
});

test("stable-prefix text stays put when the provider revises it", () => {
  const s = store({ stablePrefixMinWords: 4, stablePrefixUpdates: 2, stablePrefixTailWords: 2 });
  for (const text of [
    "the payment gateway needs review",
    "the payment gateway needs review today",
    "the payment gateway needs review today please",
    "the payment gateway needs review today please now",
  ]) s.applyPartial(text);
  const durableBefore = s.fullText();
  assert.ok(durableBefore.length > 0);

  // Provider comes back with different words for the part we already committed.
  s.commitFinal("the payment GATEWAY needed review today please now.", {});

  // Committed words survive; the revision is recorded, not silently applied.
  assert.ok(s.fullText().startsWith(durableBefore), "committed text must not be deleted");
  assert.equal(s.metrics.providerRevisedStablePrefix, 1);
  assert.ok(s.finalSegments.some((segment) => segment.revisions.some(
    (revision) => revision.reason === REASONS.REVISION_PROVIDER_REVISED_STABLE_PREFIX)));
});

test("delta-protocol partials are never stable-prefix chunked", () => {
  // Soniox partials carry only the unstable TAIL; its finalized tokens
  // accumulate separately and arrive as the final. The tail is therefore not a
  // prefix of the final, so chunking it and then committing the final would
  // put the same words in the transcript twice.
  const s = store({ stablePrefixMinWords: 3, stablePrefixUpdates: 2, stablePrefixTailWords: 0 });
  for (const tail of ["and after that", "and after that", "and after that"]) {
    s.applyPartial(tail, { cumulativePartials: false });
  }
  assert.equal(s.finalSegments.length, 0, "a delta tail must never be committed on its own");
  assert.equal(s.activePartial.text, "and after that");

  s.commitFinal("We validated the rule and after that we compared the config.", {});
  assert.equal(s.finalSegments.length, 1);
  assert.equal(s.fullText(), "We validated the rule and after that we compared the config.");
});

test("cumulative-protocol partials still get chunked", () => {
  // Deepgram / OpenAI realtime send a growing hypothesis for the whole
  // utterance, where the prefix subtraction is sound.
  const s = store({ stablePrefixMinWords: 3, stablePrefixUpdates: 2, stablePrefixTailWords: 0 });
  for (const text of ["we validated the rule", "we validated the rule", "we validated the rule"]) {
    s.applyPartial(text, { cumulativePartials: true });
  }
  assert.ok(s.finalSegments.length >= 1, "a cumulative hypothesis should chunk");
});

test("a stable-prefix commit is refused when the gate measured no speech", () => {
  const s = store({ stablePrefixMinWords: 3, stablePrefixUpdates: 2, stablePrefixTailWords: 0 });
  const noSpeech = { known: true, coverage: 0 };
  for (const text of ["hallo hallo hallo", "hallo hallo hallo", "hallo hallo hallo"]) {
    s.applyPartial(text, { cumulativePartials: true, speechEvidence: noSpeech });
  }
  assert.equal(s.finalSegments.length, 0, "chunking must not route text around the hallucination gate");
});

test("a final fully covered by stable-prefix commits does not duplicate it", () => {
  const s = store({ stablePrefixMinWords: 3, stablePrefixUpdates: 2, stablePrefixTailWords: 0 });
  for (const text of ["alpha beta gamma", "alpha beta gamma", "alpha beta gamma"]) s.applyPartial(text);
  const before = s.fullText();
  const result = s.commitFinal("alpha beta gamma", {});
  assert.equal(result.committed, false);
  assert.equal(result.reason, REASONS.DROP_ALREADY_COMMITTED_PREFIX);
  assert.equal(s.fullText(), before);
});

// ---------------------------------------------------------------------------
// Deduplication (§30)
// ---------------------------------------------------------------------------

test("a repeated provider segment id is dropped once", () => {
  const s = store();
  assert.equal(s.commitFinal("Same words.", { providerSegmentId: "abc" }).committed, true);
  const second = s.commitFinal("Same words.", { providerSegmentId: "abc" });
  assert.equal(second.committed, false);
  assert.equal(second.reason, REASONS.DROP_PROVIDER_DUPLICATE);
  assert.equal(s.finalSegments.length, 1);
});

test("a reconnect replay of the same time range is dropped", () => {
  const s = store();
  s.commitFinal("We should ship on Friday.", { startMs: 10000, endMs: 12000 });
  const replay = s.commitFinal("We should ship on Friday.", { startMs: 10000, endMs: 12000 });
  assert.equal(replay.committed, false);
  assert.equal(replay.reason, REASONS.DROP_RECONNECT_REPLAY);
  assert.equal(s.finalSegments.length, 1);
});

test("a speaker who genuinely repeats themselves gets both lines", () => {
  // §30: two similar consecutive sentences are NOT a duplicate.
  const s = store();
  s.commitFinal("No.", { startMs: 1000, endMs: 1400 });
  s.commitFinal("No.", { startMs: 3000, endMs: 3400 });
  s.commitFinal("I said no.", { startMs: 5000, endMs: 6000 });
  assert.equal(s.finalSegments.length, 3);
});

test("the same words far apart in time are both kept", () => {
  const s = store({ replayWindowMs: 5000 });
  s.commitFinal("Any questions?", { startMs: 1000, endMs: 2000, now: 1000 });
  const later = s.commitFinal("Any questions?", { startMs: 600000, endMs: 601000, now: 600000 });
  assert.equal(later.committed, true);
  assert.equal(s.finalSegments.length, 2);
});

// ---------------------------------------------------------------------------
// Read models and persistence
// ---------------------------------------------------------------------------

test("consecutive fragments from one speaker group into a readable paragraph", () => {
  const s = store();
  const fragments = [["Here.", 63000, 63180], ["So.", 63190, 63330], ["On.", 63340, 63480]];
  for (const [text, startMs, endMs] of fragments) {
    s.commitFinal(text, { startMs, endMs, speakerId: "person-1", elapsedMs: startMs });
  }
  const grouped = s.window();
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].text, "Here. So. On.");
  // Grouping is presentation only: the canonical atoms are untouched.
  assert.equal(s.finalSegments.length, 3);
  assert.deepEqual(grouped[0].segmentIds, s.finalSegments.map((segment) => segment.id));
});

test("a different speaker starts a new paragraph", () => {
  const s = store();
  s.commitFinal("Mine.", { startMs: 1000, endMs: 1200, speakerId: "person-1" });
  s.commitFinal("Yours.", { startMs: 1300, endMs: 1500, speakerId: "person-2" });
  assert.equal(s.window().length, 2);
});

test("the wire window is bounded but the canonical transcript is not", () => {
  const s = store({ segmentWindow: 50 });
  for (let i = 0; i < 500; i += 1) {
    s.commitFinal(`Sentence number ${i}.`, { speakerId: `person-${i % 7}`, startMs: i * 5000, endMs: i * 5000 + 2000 });
  }
  assert.equal(s.finalSegments.length, 500);
  assert.ok(s.window().length <= 50);
  // Everything ever committed is still retrievable for the export.
  assert.match(s.fullText(), /Sentence number 0\./);
  assert.match(s.fullText(), /Sentence number 499\./);
});

test("unpersisted segments are tracked so a crash costs only the tail", () => {
  const s = store();
  s.commitFinal("One.", {});
  s.commitFinal("Two.", {});
  assert.equal(s.unpersisted().length, 2);
  s.markPersisted(s.unpersisted().map((segment) => segment.id));
  assert.equal(s.unpersisted().length, 0);
  s.commitFinal("Three.", {});
  assert.equal(s.unpersisted().length, 1);
});

test("every declined commit carries a reason", () => {
  const s = store();
  assert.equal(s.commitFinal("", {}).reason, REASONS.DROP_EMPTY);
  s.commitFinal("Once.", { providerSegmentId: "x" });
  assert.equal(s.commitFinal("Once.", { providerSegmentId: "x" }).reason, REASONS.DROP_PROVIDER_DUPLICATE);
  assert.equal(s.commitFinal("Kept.", {}).reason, REASONS.KEEP_REAL_SPEECH);
});

test("memory stays proportional to speech across a long meeting", () => {
  const s = store();
  // A two-hour meeting with a partial update every 300 ms.
  for (let turn = 0; turn < 400; turn += 1) {
    for (let index = 1; index <= 20; index += 1) {
      s.applyPartial(Array.from({ length: index }, (_, i) => `t${turn}w${i}`).join(" "));
    }
    s.commitFinal(Array.from({ length: 20 }, (_, i) => `t${turn}w${i}`).join(" "), {});
  }
  // No per-partial accumulation: state is bounded by committed speech only.
  assert.ok(s.finalSegments.length < 400 * 4, `segments=${s.finalSegments.length}`);
  assert.equal(s.activePartial, null);
  assert.equal(s.utterance.previousWords.length, 0);
});

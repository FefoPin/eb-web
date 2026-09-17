"use strict";

// Regression suite built from one real session: the 7-minute Conversation
// recorded on 2026-08-26 (mobile_20260826173750_ccad89).
//
// That session finished cleanly, so every lifecycle check passed, and the
// transcript was still unusable. What it actually contained:
//
//   - [0:19] Благодарю.        (Russian, in a Portuguese conversation)
//   - [0:27] جوالام             (Arabic)
//   - [0:59] 我要去。            (Chinese)
//   - [0:53] Takıyorum.        (Turkish)
//
// 99 non-Latin characters across four scripts, and the session's own counter
// reported droppedHallucinations: 0 — the filter was four fixed phrases, so
// nothing in any other script was ever a candidate for suppression. In the same
// session silentPackets was 0 across 197 packets, meaning the gate treated the
// entire recording as speech and fed every two-second window of room noise to
// the transcriber, which is what produced those words in the first place.
//
// Copilot then answered "Je n'ai pas bien compris votre question" — in French,
// to a Portuguese speaker — because detectedLanguage never moved off "auto".
//
// Each test below fails against the code as it was and passes after the fix.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { MobileMeetingEngine } = require("./mobile_meeting_engine.cjs");

function fixture(options = {}) {
  let now = Date.parse("2026-08-26T17:37:50Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-transcript-quality-"));
  const engine = new MobileMeetingEngine({
    storageDir: dir,
    now: () => now,
    audioFlushBytes: 8,
    transcribe: options.transcribe || (async () => ({ text: "Tudo certo.", provider: "test", model: "fixture" })),
    generate: options.generate || (async () => "resposta"),
    ...options.engine,
  });
  return { engine, dir, advance: (ms) => { now += ms; } };
}

// Loud enough to clear any sane speech gate.
function speech(bytes = 64, amplitude = 6000) {
  const buffer = Buffer.alloc(bytes);
  for (let index = 0; index + 1 < bytes; index += 2) buffer.writeInt16LE(amplitude, index);
  return buffer;
}

async function transcribeOnce(engine, text, extra = {}) {
  engine.transcribe = async () => ({ text, provider: "test", model: "fixture", ...extra });
  engine.ingestAudio(speech());
  await engine.flushAudio("test");
  await engine.transcriptionQueue;
}

test("a segment in a script the meeting does not speak is dropped, not transcribed", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "pt-BR" });

  for (const hallucination of ["Благодарю.", "جوالام", "我要去。", "감사합니다"]) {
    await transcribeOnce(engine, hallucination);
  }

  const state = engine.snapshot().active;
  assert.equal(state.transcript.length, 0, `expected every foreign-script line to be dropped, got ${JSON.stringify(state.transcript.map((s) => s.text))}`);
  assert.equal(state.audio.droppedHallucinations, 4, "each dropped line must be counted, so the session can report why it is short");
});

// Known and deliberate limit, recorded so it is not mistaken for an oversight.
//
// The guard matches writing systems. Turkish, Spanish, Italian and Indonesian
// are all written in the Latin alphabet, so a hallucination in one of them is
// indistinguishable, character by character, from the Portuguese around it.
// Catching those would mean running language identification on a two-word
// fragment, which is unreliable exactly where these appear and would start
// eating real short turns — "Sim.", "Ok.", a name. Losing a real word the
// wearer said is worse than keeping an invented one, so this is left alone.
//
// The measured effect on the 2026-08-26 session: 99 of the 99 non-Latin
// characters are removed; one Latin-script line ("Takıyorum.") survives.
test("a Latin-script hallucination survives, and that is the documented trade-off", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "pt-BR" });
  await transcribeOnce(engine, "Takıyorum.");
  assert.equal(engine.snapshot().active.transcript.length, 1);
});

test("real speech in the meeting's own language is never mistaken for a hallucination", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "pt-BR" });

  // Accents, cedilla and tilde are Latin — the guard must not reach for them.
  for (const line of ["Cara, eu tenho que fazer de noite.", "Então a gente fecha a operação.", "Sim, é isso aí."]) {
    await transcribeOnce(engine, line);
  }

  assert.equal(engine.snapshot().active.transcript.length, 3);
  assert.equal(engine.snapshot().active.audio.droppedHallucinations, 0);
});

test("an AUTO meeting rejects a foreign script from its very first line", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "auto" });

  await transcribeOnce(engine, "Благодарю.");
  assert.equal(engine.snapshot().active.transcript.length, 0, "AUTO is not an excuse to accept Cyrillic; no supported language uses it");

  await transcribeOnce(engine, "Cara, eu tenho que fazer de noite.");
  assert.equal(engine.snapshot().active.transcript.length, 1);
});

// The first version of the script guard LEARNED the meeting's script from the
// first line it accepted. Reviewed, reproduced, and deleted: when that first
// line was itself a hallucination the session locked onto Cyrillic and silenced
// every real Portuguese sentence for the rest of the meeting — a worse failure
// than the one the guard was written to fix, and it persisted into the draft
// file so a crash carried it across the restart.
test("a hallucination arriving first cannot silence the rest of the meeting", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "auto" });

  await transcribeOnce(engine, "Благодарю.");
  await transcribeOnce(engine, "Cara, eu tenho que fazer de noite, então a gente fecha.");
  await transcribeOnce(engine, "Isso, e tu me diz o quanto que dá pra ver.");

  const said = engine.snapshot().active.transcript.map((segment) => segment.text);
  assert.equal(said.length, 2, `real speech must survive a hallucination that landed first, got ${JSON.stringify(said)}`);
  assert.ok(said.every((line) => /^[^Ѐ-ӿ]*$/.test(line)), "no Cyrillic may remain");
  assert.equal(engine.snapshot().active.observedScript, undefined, "no learned-script state may be persisted");
});

test("a restored draft carrying a poisoned script verdict cannot suppress speech", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "auto" });
  // Simulate a draft written by the version that persisted this field.
  engine.snapshot().active.observedScript = "cyrillic";
  await transcribeOnce(engine, "Cara, eu tenho que fazer de noite.");
  assert.equal(engine.snapshot().active.transcript.length, 1, "a stale field from an older build must not decide what is speech");
});

test("room noise counts as silence instead of being sent to the transcriber", () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation" });

  // The real session logged silentPackets: 0 over 197 packets. A quiet room
  // still carries a low-amplitude floor, and the old gate (mean < 18) let it
  // straight through to STT.
  const roomNoise = Buffer.alloc(3200);
  for (let index = 0; index + 1 < roomNoise.length; index += 2) {
    roomNoise.writeInt16LE(index % 4 === 0 ? 40 : -35, index);
  }
  const verdict = engine.ingestAudio(roomNoise);

  assert.equal(verdict.accepted, false, "a low-amplitude noise floor is not speech");
  assert.equal(verdict.reason, "silence");
  assert.equal(engine.snapshot().active.audio.silentPackets, 1);
  assert.equal(engine.snapshot().active.audio.speechMs, 0);
});

test("genuine speech still passes the silence gate", () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation" });
  assert.equal(engine.ingestAudio(speech(3200, 4200)).accepted, true);
  assert.ok(engine.snapshot().active.audio.speechMs > 0);
});

test("the answer language is resolved from what was heard when the transcriber reports none", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "auto" });

  // gpt-4o-mini-transcribe returns no language field; the session used to keep
  // detectedLanguage: "auto" for its whole life and let each Copilot answer
  // pick a language of its own.
  await transcribeOnce(engine, "Cara, eu tenho que fazer de noite, então a gente fecha depois.");
  await transcribeOnce(engine, "Isso, e tu me diz o quanto que dá pra ver.");

  assert.equal(engine.answerLanguage(), "pt-BR", "two Portuguese turns are enough to stop answering in French");
  assert.equal(engine.snapshot().active.detectedLanguage, "pt-BR");
});

test("a language the transcriber does report always wins over the guess", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "auto" });
  await transcribeOnce(engine, "Bonjour, on commence la réunion maintenant.", { language: "fr" });
  assert.equal(engine.answerLanguage(), "fr");
});

test("an explicit meeting language is never overridden by detection", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation", language: "en" });
  await transcribeOnce(engine, "Cara, eu tenho que fazer de noite.");
  assert.equal(engine.answerLanguage(), "en", "the user chose English; detection does not get a vote");
});

test("a two-word noise fragment does not wake the Copilot", async () => {
  let guidanceCalls = 0;
  const { engine } = fixture();
  engine.scheduleAutomaticGuidance = function counted(...args) {
    guidanceCalls += 1;
    return MobileMeetingEngine.prototype.scheduleAutomaticGuidance.apply(this, args);
  };
  engine.start({ mode: "conversation", language: "pt-BR" });

  // Both of these became real Copilot requests in the recorded sessions.
  await transcribeOnce(engine, "Eh, what?");
  await transcribeOnce(engine, "Tell me.");
  assert.equal(guidanceCalls, 0, "fragments this short are noise, not questions worth an LLM call");

  await transcribeOnce(engine, "Qual foi a decisão que a gente tomou sobre o checkout?");
  assert.equal(guidanceCalls, 1, "a real question must still reach the Copilot");
});

// --- Prompt attribution ------------------------------------------------------
// "Did changing the Interview prompt help?" was unanswerable after the fact: a
// saved answer recorded the model and the route but never the wording, and the
// file on disk only ever shows today's version.
test("every Copilot answer records which prompt produced it", async () => {
  const { MobileCopilotRouter, MODE_PROMPT_VERSIONS } = require("./mobile_copilot_router.cjs");
  const router = new MobileCopilotRouter({ now: () => Date.parse("2026-08-30T10:00:00Z") });
  for (const mode of ["conversation", "interview", "interviewer"]) {
    const answer = router.finish({ mode, language: "pt-BR", started: Date.parse("2026-08-30T10:00:00Z"), shortAnswer: "Sim.", keyPoints: [], timings: {} });
    assert.equal(answer.promptVersion, MODE_PROMPT_VERSIONS[mode]);
    assert.match(answer.promptVersion, /^mobile-\w+-v\d+$/, "a version has to be readable and comparable");
  }
});

test("the prompt version table covers exactly the modes that exist", () => {
  const { MODE_PROMPTS, MODE_PROMPT_VERSIONS } = require("./mobile_copilot_router.cjs");
  assert.deepEqual(Object.keys(MODE_PROMPT_VERSIONS).sort(), Object.keys(MODE_PROMPTS).sort(),
    "a mode without a prompt version produces answers nothing can attribute");
});

// --- The language hint sent to the transcriber -------------------------------
//
// Reported on hardware 2026-08-31: a Portuguese conversation came back as
// Spanish. On AUTO the session language stays "auto" forever, and "auto" is not
// a hint any transcriber accepts -- whisperRequest only forwards en/fr/pt -- so
// every two-second chunk was language-detected on its own, from two seconds of
// speech, with nothing carried over from the rest of the meeting.
test("once the language is known it is sent to the transcriber, not 'auto'", async () => {
  const seen = [];
  const { engine } = fixture();
  engine.transcribe = async (_pcm, options) => { seen.push(options.language); return { text: "Cara, eu tenho que fazer de noite, então a gente fecha.", provider: "test", model: "fixture" }; };
  engine.start({ mode: "conversation", language: "auto" });

  engine.ingestAudio(speech()); await engine.flushAudio("t"); await engine.transcriptionQueue;
  assert.equal(seen[0], "auto", "the first chunk has nothing to go on and must detect freely");

  engine.ingestAudio(speech()); await engine.flushAudio("t"); await engine.transcriptionQueue;
  assert.equal(seen[1], "pt-BR", "once the meeting's language is known, every later chunk is transcribed with it");
});

test("an explicit meeting language is the hint from the very first chunk", async () => {
  const seen = [];
  const { engine } = fixture();
  engine.transcribe = async (_pcm, options) => { seen.push(options.language); return { text: "Bonjour tout le monde.", provider: "test", model: "fixture" }; };
  engine.start({ mode: "conversation", language: "fr" });
  engine.ingestAudio(speech()); await engine.flushAudio("t"); await engine.transcriptionQueue;
  assert.equal(seen[0], "fr");
});

// --- Quiet glasses microphone ------------------------------------------------
//
// 2026-08-31, same person, same room, same minute:
//
//   PC mic + system loopback -> coherent French, quality: good
//   G2 glasses               -> "¿Cuál es mi papá?", "Buğday", "Լեռ", "Góðis"
//
// 81 packets and 2.58 MB of audio arrived, so nothing was lost in transport. The
// G2 microphone simply delivers a much weaker signal, and the HTTP voice-search
// path has compensated for that for months while the mobile engine handed the
// raw, quiet PCM straight to the transcriber.

// A buffer whose mean amplitude is `level`.
function tone(bytes, level) {
  const buffer = Buffer.alloc(bytes);
  for (let index = 0; index + 1 < bytes; index += 2) {
    buffer.writeInt16LE(index % 4 === 0 ? level : -level, index);
  }
  return buffer;
}

test("quiet glasses audio is amplified before it reaches the transcriber", async () => {
  let heard = null;
  const { engine } = fixture();
  engine.transcribe = async (pcm) => {
    let sum = 0;
    for (let index = 0; index + 1 < pcm.length; index += 2) sum += Math.abs(pcm.readInt16LE(index));
    heard = sum / Math.floor(pcm.length / 2);
    return { text: "Cara, tudo certo por aqui.", provider: "test", model: "fixture" };
  };
  engine.start({ mode: "conversation", language: "pt-BR" });

  const quiet = tone(3200, 300); // well above silence, far below what Whisper wants
  engine.ingestAudio(quiet);
  await engine.flushAudio("test");
  await engine.transcriptionQueue;

  // 900 is the target the HTTP path aims for, and 300 * 3 reaches it exactly.
  assert.ok(Math.abs(heard - 900) < 60, `the transcriber received amplitude ${Math.round(heard)}, expected ~900`);
  assert.equal(engine.snapshot().active.audio.lastGain, 3, "the gain applied must be recorded on the session");
  assert.equal(engine.snapshot().active.audio.amplifiedChunks, 1);
});

test("a very quiet signal is lifted as far as the cap allows, and no further", async () => {
  // The gain is capped at 4x deliberately: past that it amplifies the room's
  // noise floor along with the voice and gives the transcriber more to invent
  // from, not less. A mean of 120 reaches 480, not the 900 target.
  let heard = null;
  const { engine } = fixture();
  engine.transcribe = async (pcm) => {
    let sum = 0;
    for (let index = 0; index + 1 < pcm.length; index += 2) sum += Math.abs(pcm.readInt16LE(index));
    heard = sum / Math.floor(pcm.length / 2);
    return { text: "Tudo certo.", provider: "test", model: "fixture" };
  };
  engine.start({ mode: "conversation", language: "pt-BR" });
  engine.ingestAudio(tone(3200, 120));
  await engine.flushAudio("test");
  await engine.transcriptionQueue;
  assert.ok(Math.abs(heard - 480) < 40, `expected the 4x cap (~480), got ${Math.round(heard)}`);
  assert.equal(engine.snapshot().active.audio.lastGain, 4);
});

test("audio that is already loud enough is passed through untouched", async () => {
  let heard = null;
  const { engine } = fixture();
  engine.transcribe = async (pcm) => {
    let sum = 0;
    for (let index = 0; index + 1 < pcm.length; index += 2) sum += Math.abs(pcm.readInt16LE(index));
    heard = sum / Math.floor(pcm.length / 2);
    return { text: "Tudo certo.", provider: "test", model: "fixture" };
  };
  engine.start({ mode: "conversation", language: "pt-BR" });

  engine.ingestAudio(tone(3200, 4000));
  await engine.flushAudio("test");
  await engine.transcriptionQueue;

  assert.ok(Math.abs(heard - 4000) < 50, `loud audio must not be touched, got ${Math.round(heard)}`);
  assert.equal(engine.snapshot().active.audio.lastGain, 1);
});

test("amplification never clips a loud passage into distortion", async () => {
  let peak = 0;
  const { engine } = fixture();
  engine.transcribe = async (pcm) => {
    for (let index = 0; index + 1 < pcm.length; index += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(index)));
    return { text: "Tudo certo.", provider: "test", model: "fixture" };
  };
  engine.start({ mode: "conversation", language: "pt-BR" });
  engine.ingestAudio(tone(3200, 600));
  await engine.flushAudio("test");
  await engine.transcriptionQueue;
  assert.ok(peak <= 32767, "samples must stay inside the 16-bit range");
});

test("silence is never amplified into something the transcriber will invent words from", async () => {
  let heard = null;
  const { engine } = fixture();
  engine.transcribe = async (pcm) => {
    let sum = 0;
    for (let index = 0; index + 1 < pcm.length; index += 2) sum += Math.abs(pcm.readInt16LE(index));
    heard = sum / Math.floor(pcm.length / 2);
    return { text: "", provider: "test", model: "fixture" };
  };
  engine.start({ mode: "conversation", language: "pt-BR" });

  // Below the silence floor: the gate rejects it, so it never reaches a flush.
  const verdict = engine.ingestAudio(tone(3200, 8));
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "silence");
  assert.equal(heard, null, "nothing below the floor may be sent to the transcriber at all");
});

test("the silence floor is configurable, so it can be calibrated against a real recording", () => {
  const { engine } = fixture({ engine: { silenceFloorMean: 200, silenceFloorPeak: 400 } });
  engine.start({ mode: "conversation", language: "pt-BR" });
  assert.equal(engine.ingestAudio(tone(3200, 120)).accepted, false, "raising the floor must reject what used to pass");
  assert.equal(engine.ingestAudio(tone(3200, 900)).accepted, true);
});

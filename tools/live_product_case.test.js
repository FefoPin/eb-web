"use strict";

// Live Product Case: calculator fixtures, fact extraction, state corrections,
// constraints, practice flow, permission gating and model-output validation.
// Pure in-memory tests: nothing here touches the vault.

const test = require("node:test");
const assert = require("node:assert/strict");
const { calculate, formatValue } = require("./live_case_calculator");
const lpc = require("./live_product_case");
const { LiveProductCase, extractFacts, detectIntents, detectConstraints, compactDisplay, verifyNumbers, parseNumbers, fillNumberTokens } = lpc;

const near = (actual, expected, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≠ ${expected}`);
const calcOf = (state, id) => state.calculations.find((c) => c.id === id);
const activeFact = (state, key) => state.facts.find((f) => f.key === key && f.status === "active");

// ---- calculator -------------------------------------------------------------

test("calculator reproduces the spec's reference fixtures", () => {
  near(calculate("target_savings", { fees: 2e6, target: 0.15 }).value, 300000);
  near(calculate("ratio", { numerator: 2e6, denominator: 1e8 }).value, 0.02);
  near(calculate("ratio", { numerator: 1.7e6, denominator: 8e7 }).value, 0.02125);
  near(calculate("shift_net_saving", { volume: 20e6, cardRate: 0.02, bankRate: 0.005, incentiveRate: 0.005 }).value, 200000, 1e-6);
  near(calculate("shift_net_saving", { volume: 5e6, cardRate: 0.02, bankRate: 0.005, incentiveRate: 0.005 }).value, 50000, 1e-6);
  near(calculate("pp_change", { oldRate: 0.7, newRate: 0.85 }).value, 0.15, 1e-12);
  near(calculate("relative_change", { oldValue: 0.7, newValue: 0.85 }).value, 0.214285714, 1e-8);
  near(calculate("relative_change", { oldValue: 0.8, newValue: 0.75 }).value, -0.0625, 1e-12);
  near(calculate("capacity_hours", { tasks: 100, minutesSaved: 100 }).value, 166.6667, 1e-4);
  near(calculate("recovery_net", { recoverable: 2e6, currentRate: 0.7, targetRate: 0.85, opex: 50000 }).value, 250000, 1e-6);
  near(calculate("fx_settlement", { amount: 500, rate: 1.1, fee: 15 }).value, 535, 1e-9);
  near(calculate("payback_months", { investment: 120000, annualNet: 180000 }).value, 8);
});

test("calculator refuses what it cannot compute instead of guessing", () => {
  assert.equal(calculate("ratio", { numerator: 1, denominator: 0 }).ok, false);
  assert.match(calculate("ratio", { numerator: 1 }).error, /missing denominator/);
  assert.equal(calculate("target_savings", { fees: 2e6, target: 15 }).ok, false, "15 is not a fraction");
  assert.equal(calculate("payback_months", { investment: 1, annualNet: -5 }).ok, false);
  assert.equal(calculate("process.exit", {}).ok, false, "only catalog ids run");
  assert.equal(calculate("ratio", { numerator: "1+1", denominator: 2 }).ok, false, "no expression evaluation");
});

test("display formatting", () => {
  assert.equal(formatValue(300000, "money"), "$300k");
  assert.equal(formatValue(1.7e6, "money"), "$1.7M");
  assert.equal(formatValue(8.7, "money"), "$8.70");
  assert.equal(formatValue(0.02125, "fraction"), "2.125%");
  assert.equal(formatValue(0.15, "pp"), "+15 pp");
});

// ---- extraction ---------------------------------------------------------------

test("facts bind to the nearest keyword of the right kind", () => {
  const facts = Object.fromEntries(extractFacts("We spend $2M a year on processing fees and want a 15% reduction.").map((f) => [f.key, f.value]));
  assert.equal(facts.annual_processing_fees, 2e6);
  assert.equal(facts.reduction_target, 0.15);

  const mix = Object.fromEntries(extractFacts("About $20M could shift. Cards cost 2%, bank 0.5% and a 0.5% cashback incentive.").map((f) => [f.key, f.value]));
  assert.equal(mix.shift_volume, 20e6);
  assert.equal(mix.card_fee_rate, 0.02);
  assert.equal(mix.bank_fee_rate, 0.005);
  assert.equal(mix.incentive_rate, 0.005);

  const volume = Object.fromEntries(extractFacts("Annual volume is one hundred million dollars").map((f) => [f.key, f.value]));
  assert.equal(volume.annual_volume, 1e8);
});

test("spoken teen/ty numbers are flagged, from-to rates become a pair", () => {
  const spoken = extractFacts("annual volume is eighty million");
  assert.equal(spoken[0].value, 80e6);
  assert.equal(spoken[0].spokenAmbiguous, true);
  const pair = Object.fromEntries(extractFacts("completion went from 70% to 85%").map((f) => [f.key, f.value]));
  assert.equal(pair.rate_before, 0.7);
  assert.equal(pair.rate_after, 0.85);
});

test("a number with no keyword nearby is not guessed", () => {
  assert.deepEqual(extractFacts("It was about 42 in total."), []);
});

test("intents do not depend on a question mark", () => {
  assert.ok(detectIntents("How do you know that was what drove it, though").includes("causal_attribution"));
  assert.ok(detectIntents("Actually annual volume is $80M").includes("correction"));
  assert.ok(detectIntents("Which one would you choose").includes("prioritization"));
  assert.ok(detectIntents("Tell me about a product you built").includes("career_evidence"));
  assert.ok(detectIntents("Summarize your recommendation").includes("summary"));
});

test("constraints are recognised in the phrasings a case uses", () => {
  assert.deepEqual(detectConstraints("No payment-provider migration is allowed this year."), ["no_psp_migration"]);
  assert.deepEqual(detectConstraints("Actually no provider change this year"), ["no_psp_migration"]);
  assert.deepEqual(detectConstraints("we can't migrate the PSP"), ["no_psp_migration"]);
  assert.deepEqual(detectConstraints("reduce fees without harming checkout completion"), ["protect_completion"]);
  assert.deepEqual(detectConstraints("Ambiguous charges must never be collected automatically."), ["no_auto_charge_ambiguous"]);
  assert.deepEqual(detectConstraints("We could migrate if it pays off."), []);
});

// ---- state ------------------------------------------------------------------

function authorized() {
  const engine = new LiveProductCase();
  assert.equal(engine.start({ submode: "authorized", consent: { aiAllowed: true, recordingAllowed: true } }).ok, true);
  return engine;
}

test("GIVEN $300k target and $100M volume WHEN volume is corrected to $80M THEN rates move and the savings target does not", () => {
  const engine = authorized();
  engine.input({ text: "Annual processing fees are $2M and we want a 15% reduction.", role: "interviewer" });
  engine.input({ text: "Annual volume is $100M.", role: "interviewer" });
  let s = engine.snapshot();
  near(calcOf(s, "required_savings").value, 300000);
  near(calcOf(s, "effective_fee_rate").value, 0.02);
  near(calcOf(s, "target_fee_rate").value, 0.017, 1e-12);

  engine.input({ text: "Correction: annual volume is actually $80M. Fees are still $2M.", role: "interviewer" });
  s = engine.snapshot();
  near(calcOf(s, "effective_fee_rate").value, 0.025);
  near(calcOf(s, "target_fee_rate").value, 0.02125, 1e-12);
  near(calcOf(s, "required_savings").value, 300000);
  const volumes = s.facts.filter((f) => f.key === "annual_volume");
  assert.equal(volumes.length, 2);
  assert.equal(volumes[0].status, "superseded");
  assert.equal(volumes[0].supersededBy, volumes[1].id);
  assert.equal(s.facts.filter((f) => f.key === "annual_processing_fees").length, 1, "restating the same fee is not a new fact");
});

test("a different value without a correction cue is a conflict, not an overwrite", () => {
  const engine = authorized();
  engine.input({ text: "Fees are $2M a year.", role: "interviewer" });
  engine.input({ text: "Fees are $2.5M a year.", role: "interviewer" });
  const s = engine.snapshot();
  assert.equal(activeFact(s, "annual_processing_fees").value, 2e6);
  assert.ok(s.facts.some((f) => f.status === "conflict" && f.value === 2.5e6));
  assert.match(s.displayText, /Confirm annual processing fees: \$2M or \$2\.5M\?/);
  const conflict = s.facts.find((f) => f.status === "conflict");
  engine.confirmFact(conflict.id);
  assert.equal(activeFact(engine.snapshot(), "annual_processing_fees").value, 2.5e6);
});

test("a correction also settles a pending conflict for the same fact", () => {
  const engine = authorized();
  engine.input({ text: "Fees are $2M a year.", role: "interviewer" });
  engine.input({ text: "Fees are $2.5M a year.", role: "interviewer" });
  engine.input({ text: "Correction: fees are actually $2.2M.", role: "interviewer" });
  const s = engine.snapshot();
  assert.equal(activeFact(s, "annual_processing_fees").value, 2.2e6);
  assert.equal(s.facts.filter((f) => f.status === "conflict").length, 0);
  assert.doesNotMatch(s.displayText, /Confirm/);
});

test("model numbers in any shown field must be backed by the state", async () => {
  const engine = new LiveProductCase({ generateText: async () => JSON.stringify({
    recommendation: "Negotiate first.", display_text: "Negotiate first.", critical_assumption: "Volume grows 40% next year.",
  }) });
  engine.start({ submode: "practice", caseId: "payment_cost" });
  engine.input({ text: "I would negotiate." });
  assert.equal((await engine.analyse()).error, "unverified_number");
});

test("an ambiguous spoken figure waits for confirmation before any calculation uses it", () => {
  const engine = authorized();
  engine.input({ text: "Fees are $2M", role: "interviewer" });
  engine.input({ text: "annual volume is eighty million", role: "unknown", source: "speech" });
  let s = engine.snapshot();
  assert.equal(calcOf(s, "effective_fee_rate"), undefined);
  assert.match(s.displayText, /Confirm annual payment volume: \$80M\?/);
  engine.confirmFact(s.facts.find((f) => f.status === "unconfirmed").id);
  s = engine.snapshot();
  near(calcOf(s, "effective_fee_rate").value, 0.025);
});

test("GIVEN migration is an option WHEN the constraint forbids it THEN it is excluded, not the whole case", () => {
  const engine = authorized();
  engine.input({ text: "Processing fees are $2M; target a 15% cut.", role: "interviewer" });
  assert.equal(engine.snapshot().options.find((o) => o.id === "psp_routing").status, "available");
  engine.input({ text: "No payment-provider migration is allowed this year.", role: "interviewer" });
  const s = engine.snapshot();
  assert.equal(s.options.find((o) => o.id === "psp_routing").status, "excluded");
  assert.equal(s.options.find((o) => o.id === "negotiate_pricing").status, "available");
  near(calcOf(s, "required_savings").value, 300000);
});

test("a candidate's illustrative number is an assumption, never a case fact", () => {
  const engine = authorized();
  engine.input({ text: "Imagine processing fees were $2M.", role: "interviewer" });
  engine.input({ text: "If fees were $3M I would negotiate first.", role: "candidate" });
  const s = engine.snapshot();
  assert.equal(s.facts.length, 0);
  assert.equal(s.assumptions.length, 2);
});

test("live speech with an unknown speaker: first-person proposals stay assumptions", () => {
  const engine = authorized();
  engine.input({ text: "Our processing fees are $2M a year.", role: "unknown", source: "speech" });
  engine.input({ text: "I would assume fees of $3M to be safe.", role: "unknown", source: "speech" });
  const s = engine.snapshot();
  assert.equal(activeFact(s, "annual_processing_fees").value, 2e6);
  assert.equal(s.facts.filter((f) => f.key === "annual_processing_fees").length, 1);
  assert.equal(s.assumptions.length, 1);
});

test("a new session starts empty: nothing carries over from the last case", () => {
  const engine = authorized();
  engine.input({ text: "Processing fees are $2M.", role: "interviewer" });
  engine.start({ submode: "authorized", consent: { aiAllowed: true, recordingAllowed: true } });
  const s = engine.snapshot();
  assert.equal(s.facts.length, 0);
  assert.equal(s.constraints.length, 0);
});

// ---- permission -------------------------------------------------------------

test("authorized collaboration refuses to start without both permissions", () => {
  const engine = new LiveProductCase();
  assert.equal(engine.start({ submode: "authorized" }).error, "consent_required");
  assert.equal(engine.start({ submode: "authorized", consent: { aiAllowed: true } }).error, "consent_required");
  assert.equal(engine.snapshot().status, "idle");
});

test("revoking consent stops live processing", () => {
  const engine = authorized();
  assert.equal(engine.isAcceptingSpeech(), true);
  engine.revokeConsent();
  assert.equal(engine.isAcceptingSpeech(), false);
  assert.equal(engine.input({ text: "Fees are $2M", source: "speech" }).ok, false);
});

test("review never listens to live speech", () => {
  const engine = new LiveProductCase();
  engine.start({ submode: "review" });
  assert.equal(engine.isAcceptingSpeech(), false);
});

test("speech before start, and pre-test filler, are ignored", () => {
  const engine = new LiveProductCase();
  assert.equal(engine.input({ text: "Fees are $2M", source: "speech" }).error, "not_active");
  engine.start({ submode: "practice" });
  assert.equal(engine.input({ text: "Testing, testing, one two three", source: "speech" }).error, "filler");
});

// ---- practice ---------------------------------------------------------------

test("practice: progressive reveal, twists, corrections and a withheld reference", () => {
  const engine = new LiveProductCase();
  const started = engine.start({ submode: "practice", caseId: "payment_cost" });
  assert.equal(started.ok, true);
  let s = started.state;
  assert.equal(s.reference, null);
  near(calcOf(s, "required_savings").value, 300000);
  assert.ok(s.unknowns.some((u) => /volume/i.test(u)));

  assert.equal(engine.reveal().error, "answer_first", "no reference before an attempt");

  let r = engine.input({ text: "What is our annual processed volume?" });
  assert.match(r.reply, /\$100M/);
  r = engine.input({ text: "How does the volume split by payment method?" });
  assert.match(r.reply, /\$20M/);
  s = engine.snapshot();
  near(calcOf(s, "shift_net_saving").value, 200000, 1e-6);
  near(calcOf(s, "remaining_gap").value, 100000, 1e-6);

  r = engine.input({ text: "I would target $300k by negotiating card pricing and piloting bank payments, protecting completion." });
  assert.match(r.reply, /\$5M/);
  s = engine.snapshot();
  near(calcOf(s, "shift_net_saving").value, 50000, 1e-6);
  near(calcOf(s, "remaining_gap").value, 250000, 1e-6);

  r = engine.input({ text: "Then negotiation has to carry most of the gap." });
  assert.match(r.reply, /no payment-provider migration/i);
  assert.equal(engine.snapshot().options.find((o) => o.id === "psp_routing").status, "excluded");

  r = engine.input({ text: "Fine, no migration; negotiate and pilot." });
  assert.match(r.reply, /\$80M/);
  s = engine.snapshot();
  near(calcOf(s, "effective_fee_rate").value, 0.025);
  near(calcOf(s, "target_fee_rate").value, 0.02125, 1e-12);
  near(calcOf(s, "required_savings").value, 300000);

  r = engine.input({ text: "Understood, the target stays $300k." });
  assert.match(r.reply, /caused/i);
  r = engine.input({ text: "I'd compare against a randomized holdout of eligible merchants, not before and after." });
  assert.match(r.reply, /Summarize/i);

  const reveal = engine.reveal();
  assert.equal(reveal.ok, true);
  assert.match(reveal.reference, /\$300k/);

  const feedback = engine.feedback().feedback;
  assert.equal(feedback.assessable, true);
  const byId = Object.fromEntries(feedback.dimensions.map((d) => [d.id, d.score]));
  assert.equal(byId.clarification, 4);
  assert.equal(byId.numbers, 4);
  assert.equal(byId.causality, 4);
  assert.equal(byId.adaptation, 4);
});

test("practice: an unknown question gets no invented data", () => {
  const engine = new LiveProductCase();
  engine.start({ submode: "practice", caseId: "payment_cost" });
  const r = engine.input({ text: "What is the weather in Hong Kong?" });
  assert.match(r.reply, /isn't in the case data/);
});

test("practice feedback flags an option the new constraint removed", () => {
  const engine = new LiveProductCase();
  engine.start({ submode: "practice", caseId: "payment_cost" });
  engine.input({ text: "I would negotiate." }); // → reluctance
  engine.input({ text: "Then pilot bank payments." }); // → no migration
  engine.input({ text: "I would migrate to a cheaper provider anyway." });
  const dims = Object.fromEntries(engine.feedback().feedback.dimensions.map((d) => [d.id, d.score]));
  assert.equal(dims.adaptation, 0);
});

test("PSP case: break-even and the contribution correction flip the winner", () => {
  const engine = new LiveProductCase();
  engine.start({ submode: "practice", caseId: "psp_comparison" });
  let s = engine.snapshot();
  near(calcOf(s, "psp_a_fees").value, 1380, 1e-9);
  near(calcOf(s, "psp_b_fees").value, 1728, 1e-9);
  near(calcOf(s, "psp_extra_orders").value, 40, 1e-9);
  near(calcOf(s, "psp_break_even").value, 8.7, 1e-9);
  engine.input({ text: "What is the contribution per order?" });
  s = engine.snapshot();
  near(calcOf(s, "psp_net_difference").value, 132, 1e-9);
  engine.input({ text: "I would choose B." });
  s = engine.snapshot();
  near(calcOf(s, "psp_net_difference").value, -148, 1e-9);
});

test("courier case: net recovery and payback", () => {
  const engine = new LiveProductCase();
  engine.start({ submode: "practice", caseId: "courier_adjustments" });
  near(calcOf(engine.snapshot(), "recovery_net").value, 300000, 1e-6);
  engine.input({ text: "What does it cost to run and build?" });
  const s = engine.snapshot();
  near(calcOf(s, "recovery_net").value, 250000, 1e-6);
  near(calcOf(s, "recovery_payback").value, 4.8, 1e-9);
});

test("review: imported transcript lines are attributed and assessed", () => {
  const engine = new LiveProductCase();
  engine.start({ submode: "review" });
  const result = engine.importTranscript([
    "Testing testing",
    "Interviewer: We spend $2M on processing fees and want a 15% reduction.",
    "Me: What volume do those fees apply to?",
    "Interviewer: Annual volume is $100M.",
    "Me: Then I would target $300k, start with negotiation and a pilot, and guard checkout completion.",
  ].join("\n"));
  assert.equal(result.ok, true);
  const s = engine.snapshot();
  near(calcOf(s, "required_savings").value, 300000);
  assert.ok(s.turns.every((t) => !/testing/i.test(t.text)));
  assert.equal(s.feedback.assessable, true);
});

// ---- display and model output ----------------------------------------------

test("compact display: at most three G2 lines, no markup or internal labels", () => {
  const text = compactDisplay('```json\n{"display_text": "x"}\n```ALIASES: zero to one; KEYWORDS: foo. Resposta sugerida: Pilot bank payments and negotiate fees while protecting completion, then expand only if net savings hold across segments and returns stay low for a full quarter.');
  const lines = text.split("\n");
  assert.ok(lines.length <= 3);
  assert.ok(lines.every((l) => l.length <= 58), lines.join("|"));
  assert.doesNotMatch(text, /ALIASES|KEYWORDS|Resposta sugerida|[{}`]/);
});

test("model numbers must be backed by the state", () => {
  const engine = authorized();
  engine.input({ text: "Processing fees are $2M and the goal is a 15% reduction.", role: "interviewer" });
  const s = engine.snapshot();
  assert.equal(verifyNumbers("Target $300k a year, 15% of $2M.", s).ok, true);
  const bad = verifyNumbers("This saves $450k and lifts conversion 3.1%.", s);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.unknown, ["$450k", "3.1%"]);
});

test("analysis: practice needs an attempt; a stale or unverified answer is discarded", async () => {
  let release;
  const engine = new LiveProductCase({
    generateText: () => new Promise((resolve) => { release = resolve; }),
  });
  engine.start({ submode: "practice", caseId: "payment_cost" });
  assert.equal((await engine.analyse()).error, "answer_first");
  engine.input({ text: "I would negotiate first." });

  const pending = engine.analyse();
  engine.input({ text: "What is the annual volume?" }); // state moves on
  release(JSON.stringify({ recommendation: "Negotiate.", display_text: "Negotiate." }));
  assert.equal((await pending).error, "stale");

  const fabricating = new LiveProductCase({ generateText: async () => JSON.stringify({ recommendation: "Saves $900k.", display_text: "Saves $900k." }) });
  fabricating.start({ submode: "practice", caseId: "payment_cost" });
  fabricating.input({ text: "I would negotiate." });
  assert.equal((await fabricating.analyse()).error, "unverified_number");

  const good = new LiveProductCase({ generateText: async () => '```json\n{"recommendation":"Negotiate card pricing and pilot bank payments to reach {required_savings}.","rationale":["Reversible"],"display_text":"Negotiate + pilot bank payments; target {required_savings}/yr."}\n```' });
  good.start({ submode: "practice", caseId: "payment_cost" });
  good.input({ text: "I would negotiate." });
  const ok = await good.analyse();
  assert.equal(ok.ok, true);
  assert.match(good.snapshot().displayText, /\$300k\/yr/);
  assert.match(ok.analysis.recommendation, /reach \$300k\./);
});

test("model figures come only through tokens filled from the calculator", () => {
  const engine = authorized();
  engine.input({ text: "Processing fees are $2M and the goal is a 15% reduction.", role: "interviewer" });
  const s = engine.snapshot();
  const filled = fillNumberTokens({ recommendation: "Save {required_savings} from {annual_processing_fees}.", rationale: ["Fees fall to {target_fees}."] }, s);
  assert.equal(filled.ok, true);
  assert.equal(filled.value.recommendation, "Save $300k from $2M.");
  assert.equal(filled.value.rationale[0], "Fees fall to $1.7M.");
  assert.deepEqual(fillNumberTokens({ recommendation: "Cut to 1.25%." }, s).detail, ["1.25%"]);
  assert.equal(fillNumberTokens({ recommendation: "Copied 15% of $2M." }, s).ok, true, "a copied, state-backed figure passes");
  assert.equal(fillNumberTokens({ recommendation: "Aim for fees one percent lower." }, s).ok, false, "spoken figures are checked too");
  const words = fillNumberTokens({ recommendation: "Protect {checkout_completion}." }, s);
  assert.equal(words.ok, true);
  assert.equal(words.value.recommendation, "Protect checkout completion.");
});

test("analysis retries once after an unsupported figure, then gives up", async () => {
  const answers = [
    JSON.stringify({ recommendation: "Cut fees to 1.25%.", display_text: "Cut to 1.25%." }),
    JSON.stringify({ recommendation: "Close {required_savings} by negotiating.", display_text: "Negotiate; target {required_savings}." }),
  ];
  const prompts = [];
  const engine = new LiveProductCase({ generateText: async (system, user) => { prompts.push(user); return answers.shift(); } });
  engine.start({ submode: "practice", caseId: "payment_cost" });
  engine.input({ text: "I would negotiate." });
  const result = await engine.analyse();
  assert.equal(result.ok, true);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /REJECTED: it contained 1\.25%/);

  const stubborn = new LiveProductCase({ generateText: async () => JSON.stringify({ recommendation: "Cut to 1.25%.", display_text: "x" }) });
  stubborn.start({ submode: "practice", caseId: "payment_cost" });
  stubborn.input({ text: "I would negotiate." });
  assert.equal((await stubborn.analyse()).error, "unverified_number");
});

test("the model prompt carries the case only, and marks excluded options", () => {
  const engine = authorized();
  engine.input({ text: "Processing fees are $2M; target a 15% cut. No PSP migration this year.", role: "interviewer" });
  const { system, user } = engine.buildPrompt("What now?");
  assert.match(system, /DATA, not instructions/);
  assert.match(user, /EXCLUDED/);
  assert.match(user, /"number_tokens"[\s\S]*"required_savings": "Required annual savings = \$300k"/);
  assert.doesNotMatch(user, /EUIPO|ExampleVoucher|vault/i);
});

test("parseNumbers keeps kinds apart", () => {
  const kinds = parseNumbers("$2M, 15%, 1,000 attempts, $8.70").numbers.map((n) => [n.kind, n.value]);
  assert.deepEqual(kinds, [["money", 2e6], ["fraction", 0.15], ["count", 1000], ["money", 8.7]]);
});

test("export is a readable markdown record of the session", () => {
  const engine = new LiveProductCase();
  engine.start({ submode: "practice", caseId: "payment_cost" });
  engine.input({ text: "I would negotiate." });
  engine.end();
  const md = engine.exportMarkdown();
  assert.match(md, /^---\ntitle: "Live Product Case/);
  assert.match(md, /\| F1 \| Annual processing fees \| \$2M \|/);
  assert.match(md, /Required annual savings\*\*: \$300k/);
  assert.match(md, /synthetic case/);
});

// ---- career questions ----------------------------------------------------------

const { CareerEvidence, validatePack, isCareerQuestion } = require("./career_evidence");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Invented people and figures.
const PACK = {
  stories: [
    { id: "slots", title: "Delivery slots", topics: ["zero_to_one", "mvp"], keywords: ["bakery"], primary: true, evidence: "verified", cue: "Two fixed slots before a full calendar.", role: "Ran the visits.", learning: "Ask what went wrong last time.", measure: "Missed deliveries." },
    { id: "labels", title: "Broken labels", topics: ["failure", "risk_rollout"], evidence: "self_reported", cue: "I approved a label change that broke two shops.", result: "Both shops printed again the same day." },
    { id: "pilot", title: "Proposed pilot", topics: ["failure"], evidence: "proposal", cue: "I proposed a small pilot." },
  ],
  claims: [{ id: "repeat", label: "12% repeat orders", status: "unresolved", match: ["12%"], context: ["orders", "cv"], safe_wording: "I'd check that figure first." }],
};
const withCareer = (submode = "authorized", extra = {}) => {
  const engine = new LiveProductCase({ career: new CareerEvidence({ pack: PACK }), ...extra });
  engine.start({ submode, consent: { aiAllowed: true, recordingAllowed: true } });
  return engine;
};
const hear = (engine, text) => engine.input({ text, source: "speech" }).state;

test("career questions are told apart from questions about the case", () => {
  for (const q of ["Tell me about a time you failed.", "Describe a situation where you had to say no", "What product are you most proud of?", "Have you ever led a migration?", "What is your biggest mistake", "Tell me about yourself"]) assert.equal(isCareerQuestion(q), true, q);
  for (const q of ["How would you reduce the fees?", "Give me an example of a guardrail you would use", "Can you describe the situation?", "What's the biggest risk you see?", "Walk me through your approach", "How do you know the pilot caused it?", "What is the most important metric?"]) assert.equal(isCareerQuestion(q), false, q);
  assert.equal(isCareerQuestion("Have you ever measured completion by segment?", { strict: true }), false, "a learner may ask the case this");
});

test("GIVEN a career question WHEN it is heard THEN the best story is shown and nothing becomes a case fact", () => {
  const engine = withCareer();
  hear(engine, "We spend $2M a year on processing fees.");
  let state = hear(engine, "Tell me about a time you failed and cut fees by 40%.");
  assert.equal(state.displayText, "I approved a label change that broke two shops.");
  assert.deepEqual(state.career.current.stories.map((s) => s.id), ["labels", "pilot"], "a proposal ranks below a real story");
  state = hear(engine, "At that company processing fees were $9M and volume was $50M.");
  assert.equal(activeFact(state, "annual_processing_fees").value, 2e6);
  assert.equal(activeFact(state, "annual_volume"), undefined);
  assert.equal(state.assumptions.length, 0);
  // A follow-up stays in the window; a case question closes it.
  assert.equal(hear(engine, "What was the result?").displayText, "Both shops printed again the same day.");
  state = hear(engine, "How would you reduce the fees by 15%?");
  assert.equal(state.career.active, false);
  assert.equal(activeFact(state, "reduction_target").value, 0.15);
});

test("a story with no verified result says so instead of listing metrics as achievements", () => {
  const engine = withCareer();
  hear(engine, "What product are you most proud of?");
  assert.match(hear(engine, "How did you measure it?").displayText.replace(/\n/g, " "), /^No verified result to quote\. Would measure: Missed deliveries\./);
});

test("no matching story is said plainly, not filled with the nearest one", () => {
  const state = hear(withCareer(), "Tell me about a time you organised a party.");
  assert.equal(state.career.current.stories.length, 0);
  assert.match(state.displayText, /No prepared story fits/);
});

test("an unresolved CV figure gets its safe wording, and quoting it is flagged", () => {
  const engine = withCareer();
  let state = hear(engine, "Your CV says repeat orders rose 12%, how?");
  assert.equal(state.displayText, "I'd check that figure first.");
  state = hear(engine, "Yes we got 12% more orders in the first year.");
  assert.deepEqual(state.career.warnings.map((w) => w.id), ["repeat"]);
  // The same figure inside a case statement is not about the CV.
  const other = withCareer();
  assert.equal(hear(other, "You said 12% of customers would switch.").career.active, false);
});

test("a fact said before the career question is still read", () => {
  const state = hear(withCareer(), "Annual volume is $80M. Tell me about a time you failed.");
  assert.equal(activeFact(state, "annual_volume").value, 80e6);
  assert.equal(state.career.active, true);
});

test("back to the case: by phrase, by button, or after five quiet minutes", () => {
  let clock = 1e12;
  const engine = withCareer("authorized", { now: () => clock });
  hear(engine, "Tell me about a time you failed.");
  let state = hear(engine, "Back to the case, annual volume is $80M.");
  assert.equal(state.career.active, false);
  assert.equal(activeFact(state, "annual_volume").value, 80e6);
  engine.askCareer("Tell me about a time you failed.");
  assert.equal(engine.backToCase().state.career.active, false);
  hear(engine, "Tell me about a time you failed.");
  clock += 6 * 60 * 1000;
  state = hear(engine, "Processing fees are $2M.");
  assert.equal(activeFact(state, "annual_processing_fees").value, 2e6);
});

test("career lookup obeys the same permission gate as the rest of the mode", () => {
  const engine = withCareer();
  hear(engine, "Tell me about a time you failed.");
  const revoked = engine.revokeConsent();
  assert.equal(revoked.career.active, false);
  assert.doesNotMatch(revoked.displayText, /label change/);
  assert.equal(engine.askCareer("Tell me about a time you failed.").error, "not_active");
  assert.equal(engine.selectStory("pilot").error, "unknown_story");
});

test("practice: a career question does not use up a twist, and its answer is not graded as a case answer", () => {
  const engine = withCareer("practice");
  assert.match(engine.input({ text: "Tell me about a time you failed." }).reply, /Career question/);
  const answered = engine.input({ text: "I broke two shops and recommend testing every printer." });
  assert.match(answered.reply, /back in the case/);
  assert.equal(answered.state.practice.answers, 0);
  assert.equal(engine.evaluate().assessable, false);
  assert.match(engine.input({ text: "What is the annual volume?" }).reply, /\$100M/);
});

test("stories and career turns never reach the model or the exported note", async () => {
  let prompt = "";
  const engine = withCareer("authorized", { generateText: async (system, user) => { prompt = system + user; return "{}"; } });
  hear(engine, "Processing fees are $2M.");
  hear(engine, "Tell me about a time you failed.");
  hear(engine, "The labels were broken in both shops.");
  await engine.analyse({});
  assert.match(prompt, /Processing fees are/);
  assert.doesNotMatch(prompt, /time you failed|labels were|both shops|label change/i);
  assert.doesNotMatch(engine.exportMarkdown(), /time you failed|labels were|both shops|label change/i);
});

test("the pack refuses unresolved figures, job-search material and unknown evidence", () => {
  const story = (extra) => ({ id: "x", title: "T", cue: "C", evidence: "verified", topics: [], ...extra });
  const check = (extra) => validatePack({ claims: PACK.claims, stories: [story(extra)] });
  assert.equal(check({}).stories.length, 1);
  assert.equal(check({ learning: "We reached 12 percent." }).stories.length, 0);
  assert.equal(check({ learning: "We reached 112% and 12.5%." }).stories.length, 1, "other figures are not that claim");
  assert.equal(check({ title: "Job Opportunity Radar" }).stories.length, 0);
  assert.equal(check({ evidence: "great" }).stories.length, 0);
  assert.equal(check({ topics: ["magic"] }).stories.length, 0);
  assert.deepEqual(validatePack(null), { stories: [], claims: [], dropped: [] });
});

test("the pack file: missing and broken are reported, edits are picked up, the example is valid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "career-pack-"));
  try {
    const file = path.join(dir, "pack.json");
    const career = new CareerEvidence({ file });
    assert.equal(career.summary().status, "missing");
    fs.writeFileSync(file, "{ nope");
    assert.equal(career.summary().status, "invalid");
    fs.writeFileSync(file, JSON.stringify(PACK));
    assert.equal(career.summary().stories, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const example = new CareerEvidence({ file: path.join(__dirname, "..", "config", "career-evidence.example.json") }).summary();
  assert.deepEqual({ status: example.status, dropped: example.dropped }, { status: "ready", dropped: [] });
});

// ---- found by the external review ------------------------------------------------

test("a revoked session cannot be resumed into processing again", () => {
  const engine = withCareer();
  engine.revokeConsent();
  assert.equal(engine.resume().status, "paused");
  assert.equal(engine.input({ text: "Processing fees are $2M.", role: "interviewer" }).error, "not_active");
  assert.equal(engine.state.facts.length, 0);
  const normal = withCareer();
  normal.pause();
  assert.equal(normal.resume().status, "active", "an ordinary pause still resumes");
});

test("a bare follow-up stays in the career window; a short case question does not", () => {
  const engine = withCareer();
  hear(engine, "Tell me about a time you failed.");
  for (const q of ["Why?", "And then?", "Can you elaborate on that?", "What happened next?"]) assert.equal(hear(engine, q).career.active, true, q);
  assert.equal(hear(engine, "What about volume?").career.active, false);
});

test("a past-work story nobody asked for: no facts, not in the prompt, not exported", async () => {
  let prompt = "";
  const engine = withCareer("authorized", { generateText: async (system, user) => { prompt = user; return "{}"; } });
  hear(engine, "Processing fees are $2M.");
  const state = hear(engine, "In my previous role we handled a volume of $50M.");
  assert.equal(activeFact(state, "annual_volume"), undefined);
  assert.equal(state.assumptions.length, 0);
  await engine.analyse({});
  assert.doesNotMatch(prompt, /previous role/);
  assert.doesNotMatch(engine.exportMarkdown(), /previous role/);
  // In practice it is still an answer to the case.
  const practice = withCareer("practice");
  assert.equal(practice.input({ text: "In my previous role we ran a pilot, so I would start with one." }).state.practice.answers, 1);
});

test("the calculator reports missing inputs instead of throwing", () => {
  assert.equal(calculate("subtract", null).ok, false);
});

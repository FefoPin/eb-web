"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { buildPack, splitSections, extractQaPairs, searchPack, mergeEnrichment, contentHash } = require("./interview_prep_pack");

const SAMPLE_NOTE = `# Empresa
A TechCorp é uma fintech de pagamentos. Cultura de autonomia.

# Vaga
Business Analyst focado em APIs de checkout e vouchers.

## Por que essa vaga?
Quero combinar análise de negócio com product ownership em pagamentos.
Trabalhei 3 anos com checkout na ExampleCompany.

## STAR - Stakeholder difícil
Situation: Conflito de requisitos de voucher entre negócio e time de API.
Task: Alinhar o escopo antes da iteração.
Action: Organizei sessões com os dois times e documentei critérios de aceite.
Result: Escopo claro e testes definidos sem atraso.

# Perguntas para o entrevistador
- Como o sucesso é medido nos primeiros 6 meses?
- Qual o maior desafio do time hoje?

Why do you want this role?
I want a role where I combine business analysis with product ownership in payments.
`;

test("splitSections finds headed and unheaded sections with provenance", () => {
  const sections = splitSections(SAMPLE_NOTE);
  assert.ok(sections.length >= 5);
  const star = sections.find((s) => /STAR/.test(s.heading));
  assert.ok(star);
  assert.ok(star.startLine > 0 && star.endLine >= star.startLine);
});

test("buildPack classifies kinds, extracts QA pairs, STAR and questions to ask", () => {
  const pack = buildPack(SAMPLE_NOTE, { role: "BA", company: "TechCorp" });
  assert.ok(pack.sections.some((s) => s.kind === "company"));
  assert.ok(pack.sections.some((s) => s.kind === "star_story"));
  assert.ok(pack.starStories.length >= 1);
  assert.equal(pack.starStories[0].complete, true);
  assert.ok(pack.qaPairs.some((p) => /why do you want this role/i.test(p.question)));
  assert.ok(pack.questionsToAsk.some((q) => /6 meses/.test(q)));
  assert.equal(pack.sourceHash, contentHash(SAMPLE_NOTE));
});

test("searchPack finds the prepared answer for a semantically similar question", () => {
  const pack = buildPack(SAMPLE_NOTE);
  const { matches, latencyMs } = searchPack(pack, "why are you interested in this role");
  assert.ok(matches.length >= 1);
  assert.equal(matches[0].type, "qa_pair");
  assert.ok(/business analysis with product ownership/i.test(matches[0].answer));
  assert.ok(latencyMs < 300);
});

test("searchPack surfaces the STAR story for a behavioral query", () => {
  const pack = buildPack(SAMPLE_NOTE);
  const { matches } = searchPack(pack, "tell me about a difficult stakeholder conflict with requirements");
  assert.ok(matches.some((m) => m.type === "star" || (m.type === "section" && m.kind === "star_story")));
});

test("mergeEnrichment keeps only entries with valid section provenance", () => {
  const pack = buildPack(SAMPLE_NOTE);
  const merged = mergeEnrichment(pack, {
    likelyQuestions: [
      { question: "What do you know about TechCorp?", sectionId: pack.sections[0].id, answerHint: "Fintech de pagamentos." },
      { question: "Invented", sectionId: "sec-999", answerHint: "x" },
    ],
  });
  assert.equal(merged.likelyQuestions.length, 1);
  assert.equal(merged.likelyQuestions[0].sectionId, pack.sections[0].id);
});

test("empty note produces an empty but valid pack", () => {
  const pack = buildPack("");
  assert.deepEqual(pack.sections, []);
  const { matches } = searchPack(pack, "anything");
  assert.deepEqual(matches, []);
});

// ---------------------------------------------------------------------------
// Outline-style prep notes
// ---------------------------------------------------------------------------

// The candidate's real notes are an outline: the question is an h1, and the
// prepared answer lives under "### Spoken answer" one level down. The question
// heading's own body is therefore EMPTY, so the "heading ends in ?" rule found
// nothing — measured at 0 QA pairs from roughly 30 prepared answers, which
// killed the no-LLM fast path entirely.
const OUTLINE_NOTE = `# 3. How would you define a sprint goal?

### 3 key points

* One meaningful outcome
* Stories should contribute to that outcome
* Review behaviour, not ticket completion

### Spoken answer

> I would define the sprint goal around a meaningful capability or behaviour change.
>
> Then the stories selected for the sprint should clearly support that goal.

---

# 6. RAG vs large context window

### 3 key points

* Large context is simple for bounded cases
* RAG gives scalability and relevance

### Spoken answer

> I would not treat RAG and long context as mutually exclusive.
>
> For ExampleProduct I would use a hybrid approach.
`;

test("an outline note yields the prepared answers it contains", () => {
  const pack = buildPack(OUTLINE_NOTE, {});
  assert.strictEqual(pack.qaPairs.length, 2, "both prepared answers must be found");

  const sprint = pack.qaPairs.find((pair) => /sprint goal/i.test(pair.question));
  assert.ok(sprint, "the question heading becomes the question");
  // Blockquote markers are presentation, not speech.
  assert.ok(!sprint.answer.includes(">"), "quote markers must be stripped");
  assert.match(sprint.answer, /meaningful capability or behaviour change/);
  // The note's own cues, one per bullet rather than fused into one string.
  assert.deepEqual(sprint.keyPoints.slice(0, 2), [
    "One meaningful outcome",
    "Stories should contribute to that outcome",
  ]);
});

test("a numbered topic without a question mark is still a prepared answer", () => {
  // "# 6. RAG vs large context window" is a prepared answer with no "?".
  const pack = buildPack(OUTLINE_NOTE, {});
  const rag = pack.qaPairs.find((pair) => /RAG vs large context/i.test(pair.question));
  assert.ok(rag, "numbered topics must be picked up too");
  assert.equal(rag.question, "RAG vs large context window", "the list number is not part of the question");
  assert.match(rag.answer, /hybrid approach/);
});

test("a spoken variant of the question retrieves the prepared answer", () => {
  // This is what makes the ~2s target reachable: a strong match takes the
  // instant no-LLM path instead of a model round trip.
  const pack = buildPack(OUTLINE_NOTE, {});
  const result = searchPack(pack, "uh okay so how would you define the goal of a sprint?", { limit: 3 });
  const best = result.matches[0];
  assert.equal(best.type, "qa_pair");
  assert.ok(best.score >= 0.45, `score ${best.score} must clear prepared_answer_min_score`);
  assert.match(best.answer, /meaningful capability/);
});

// ---------------------------------------------------------------------------
// Prep notes as PLAIN TEXT — the form that actually reaches the parser
// ---------------------------------------------------------------------------

// Prep Notes are stored as a .txt and edited in a textarea, so every markdown
// marker is gone by the time the pack is built. A heading-based reader sees
// only untitled paragraph fragments, and the per-section scanner it falls back
// to swallowed the label lines into the answer and cut it at the first blank
// line. What shipped to the candidate's screen was:
//
//   "3 key points Classify by legal relevance, not recency Extract metadata
//    and critical facts Retrieve by workflow step Spoken answer I would
//    classify documents by legal and workflow relevance..."
//
// ...with the rest of the prepared answer missing.
const PLAIN_TEXT_NOTE = `How do you decide which documents should be remembered?
3 key points
Classify by legal relevance, not recency
Extract metadata and critical facts
Retrieve by workflow step
Spoken answer
I would classify documents by legal and workflow relevance rather than simply keeping the most recent ones.

First I would extract metadata: document type, date, sender and the legal issue.

Critical documents stay linked to the case state, duplicates are excluded.

What is the difference between RAG and a large context window?
3 key points
Large context: everything in the prompt
RAG: search first, send what is relevant
Spoken answer
The main difference is where the knowledge lives.

For ExampleProduct I would use a hybrid.
`;

test("a prep note stripped of markdown still yields clean pairs", () => {
  const pack = buildPack(PLAIN_TEXT_NOTE, {});
  const pair = pack.qaPairs.find((entry) => /which documents/i.test(entry.question));
  assert.ok(pair, "the question must be found without any markdown");

  // The labels are structure, not speech.
  assert.doesNotMatch(pair.answer, /3 key points/i, "the key-points label leaked into the answer");
  assert.doesNotMatch(pair.answer, /spoken answer/i, "the spoken-answer label leaked into the answer");

  // The whole answer, not just the sentence before the first blank line.
  assert.match(pair.answer, /^I would classify documents/);
  assert.match(pair.answer, /duplicates are excluded/, "the answer was truncated at a paragraph break");

  // Key points arrive as separate cues.
  assert.deepEqual(pair.keyPoints, [
    "Classify by legal relevance, not recency",
    "Extract metadata and critical facts",
    "Retrieve by workflow step",
  ]);
});

test("the answer stops at the next question, not at a blank line", () => {
  const pack = buildPack(PLAIN_TEXT_NOTE, {});
  const first = pack.qaPairs.find((entry) => /which documents/i.test(entry.question));
  assert.doesNotMatch(first.answer, /where the knowledge lives/, "bled into the following question's answer");

  const second = pack.qaPairs.find((entry) => /difference between RAG/i.test(entry.question));
  assert.ok(second);
  assert.match(second.answer, /where the knowledge lives/);
  assert.match(second.answer, /hybrid/);
});

test("markdown and plain text produce the same answer", () => {
  // The same note with markdown restored must parse identically, so the
  // behaviour does not depend on whether the markers survived the round trip.
  const withMarkdown = PLAIN_TEXT_NOTE
    .replace(/^(How do you decide.*|What is the difference.*)$/gm, "# $1")
    .replace(/^(3 key points|Spoken answer)$/gm, "### $1")
    .replace(/^(Classify by|Extract metadata|Retrieve by|Large context:|RAG: search)/gm, "* $&");
  const plain = buildPack(PLAIN_TEXT_NOTE, {}).qaPairs.find((e) => /which documents/i.test(e.question));
  const marked = buildPack(withMarkdown, {}).qaPairs.find((e) => /which documents/i.test(e.question));
  assert.equal(marked.answer, plain.answer);
  assert.deepEqual(marked.keyPoints, plain.keyPoints);
});

// ---------------------------------------------------------------------------
// Retrieval must match on the subject, not on question words
// ---------------------------------------------------------------------------

// Every interview question is built from "what", "how", "would", "have". Those
// were absent from the stopword list, so they dominated the score and almost
// any question matched almost any prepared answer above the fast-path
// threshold. Measured before the fix: "What did you have for breakfast?"
// scored 0.533 against the prioritisation note and served that answer.
const TOPIC_NOTE = `How would you reduce hallucinations?
Spoken answer
I would ground legal claims in controlled and versioned sources and allow the product to say it does not have enough information.

We have many ideas. How would you decide what to build first?
Spoken answer
I would translate each idea into a problem, the affected segment and the outcome we expect to improve.

What are the weaknesses of RAG?
Spoken answer
The generation can only be as good as the retrieval, and bad chunking removes the qualification that changes the meaning.
`;

function bestMatch(pack, query) {
  const match = searchPack(pack, query, { limit: 1 }).matches[0];
  return { score: match ? match.score : 0, question: match ? String(match.question || "") : "" };
}

test("an unrelated question does not match a prepared answer", () => {
  const pack = buildPack(TOPIC_NOTE, {});
  // 0.45 is prepared_answer_min_score — above it the answer is served verbatim
  // with no model call and high confidence, so a false match is expensive.
  for (const unrelated of [
    "What did you have for breakfast?",
    "What is your favourite programming language?",
    "Do you have any pets?",
    "How was your weekend?",
  ]) {
    const { score } = bestMatch(pack, unrelated);
    assert.ok(score < 0.45, `"${unrelated}" scored ${score.toFixed(3)} and would be answered from the notes`);
  }
});

test("the real questions still retrieve their own answer", () => {
  // The stopword list must not be so aggressive that it strips the subject too.
  const pack = buildPack(TOPIC_NOTE, {});
  const cases = [
    ["How would you reduce hallucinations?", /hallucinations/i],
    ["so what are the weaknesses of RAG", /weaknesses of RAG/i],
    ["We have many ideas. How would you decide what to build first?", /build first/i],
  ];
  for (const [query, expected] of cases) {
    const { score, question } = bestMatch(pack, query);
    assert.ok(score >= 0.45, `"${query}" scored only ${score.toFixed(3)}`);
    assert.match(question, expected, `"${query}" retrieved the wrong entry: ${question}`);
  }
});

test("question words alone cannot carry a match", () => {
  const pack = buildPack(TOPIC_NOTE, {});
  // Nothing but function words: there is no subject to match on.
  const { score } = bestMatch(pack, "And how would you do that, what do you have?");
  assert.ok(score < 0.45, `function words alone scored ${score.toFixed(3)}`);
});

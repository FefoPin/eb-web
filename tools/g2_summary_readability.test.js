"use strict";

// SUMMARY_READABILITY (2026-10-29): "the sumexamples are still bad to read and
// cut". Each glasses page spent two rows on a heading and a blank line and
// showed three lines of text in a body that holds six, so most sentences broke
// across a page; "In short" repeated the whole digest over eight pages before
// the first question, and a long chat was 113 pages with no way to skip.

const assert = require("node:assert/strict");
const test = require("node:test");
const core = require("./mobile_g2_display_core.cjs");

const LONG = "This answer is long enough to need several lines on the glasses, and it keeps going with real detail. "
  .repeat(4).trim();

const TOPIC = {
  title: "Message to the recruiter",
  provider: "claude",
  digest: {
    summary: "You drafted a message to the recruiter. You compared two openings. You picked the second one because it fits payments and APIs better. Then you asked about salary bands in Dublin. Finally you asked how to negotiate them without losing the referral. The last step was a reply to the hiring manager.",
    exchanges: [
      { question: "Draft a message to the recruiter.", answer: LONG },
      { question: "Which of the two openings fits better?", answer: "The second one." },
      { question: "What salary band should I expect?", answer: "Between 70 and 85k." },
    ],
    considerations: ["Ask the referrer which role to name.", "Apply before Friday."],
  },
};

const CONTEXT = {
  sumexamples: {
    day: { total: 1, projects: [{ project: "Jobs", count: 1, conversations: [TOPIC] }] },
    week: { total: 1, projects: [{ project: "Jobs", count: 1, conversations: [TOPIC] }] },
  },
};

function detailState(page = 0) {
  return core.normalizeState({
    route: "summary_detail",
    activePage: core.PAGE_INDEX.cockpit,
    summaryPeriod: "day",
    projectId: "Jobs",
    selectedItemIndex: 0,
    semanticPageIndex: page,
  });
}

test("a summary page is a heading and up to five lines of text, with no blank row", () => {
  const pages = core.summaryTopicPages(TOPIC);
  for (const page of pages) {
    const rows = page.text.split("\n");
    assert.ok(rows.length <= 6, `${rows.length} rows: ${page.text}`);
    assert.notEqual(rows[1], "", "the row under the heading is text, not a gap");
  }
  // Two-line sentences: four rows carry two whole sentences (the old layout
  // fitted three rows, so every page split one), and nothing is lost.
  const answer = pages.filter((page) => page.label === "A 1/3");
  assert.equal(answer[0].text.split("\n").length, 5);
  assert.match(answer[0].text, /real detail\.$/, "the page ends on a whole sentence");
  const text = answer.map((page) => page.text.split("\n").slice(1).join(" ")).join(" ");
  assert.equal(text, LONG);
});

test("In short is at most two pages of whole sentences, and says when there is more", () => {
  const pages = core.summaryTopicPages(TOPIC);
  const intro = pages.filter((page) => page.label === "IN SHORT");
  assert.ok(intro.length <= 2);
  assert.match(intro.map((page) => page.text).join(" "), /hiring manager\.$/, "a 6-sentence period summary is shown whole");
  assert.equal(pages[intro.length].label, "Q 1/3", "the first question comes straight after");

  const long = { ...TOPIC, digest: { ...TOPIC.digest, summary: `${TOPIC.digest.summary} ${TOPIC.digest.summary}` } };
  const longIntro = core.summaryTopicPages(long).filter((page) => page.label === "IN SHORT");
  assert.equal(longIntro.length, 2);
  const flat = longIntro.map((page) => page.text.split("\n").slice(1).join(" ")).join(" ");
  assert.match(flat, /\. …$/, "cut on a whole sentence, and says there is more");
});

test("Press jumps to the next question, then to the considerations, then stays", () => {
  const pages = core.summaryTopicPages(TOPIC);
  let state = detailState(0);
  const seen = [];
  for (let press = 0; press < 6; press += 1) {
    state = core.reduceGesture(state, "tap", CONTEXT).state;
    seen.push(pages[state.semanticPageIndex].label);
  }
  assert.deepEqual(seen, ["Q 1/3", "Q 2/3", "Q 3/3", "CONSIDERATION 1/2", "CONSIDERATION 1/2", "CONSIDERATION 1/2"]);
});

test("the footer offers Press only while there is a question to jump to", () => {
  const pages = core.summaryTopicPages(TOPIC);
  assert.match(core.renderG2Display(detailState(0), CONTEXT).footer, /Press next question/);
  const lastQuestion = pages.findIndex((page) => page.label === "A 3/3");
  assert.match(core.renderG2Display(detailState(lastQuestion), CONTEXT).footer, /Press considerations/);
  const last = pages.length - 1;
  assert.doesNotMatch(core.renderG2Display(detailState(last), CONTEXT).footer, /Press/);
});

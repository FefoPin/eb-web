"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { InterviewDetector } = require("./interview_detector");

test("an interview opening is recognised and the interviewer side is guessed", () => {
  const detector = new InterviewDetector();
  const lines = [
    "Hello, how are you doing?",
    "The goal of this interview is to understand your technical background and your experience.",
    "Then I might ask you one or two scenario-based questions.",
    "And at the end, do you have any questions for me?",
  ];
  const hits = lines.map((line) => detector.push(line, 1)).filter(Boolean);
  assert.equal(hits.length, 1, "suggests exactly once");
  assert.equal(hits[0].guess, "interviewer");
  assert.deepEqual(hits[0].suggestedModes, ["interviewer", "interview"]);
});

test("an ordinary work meeting is not mistaken for an interview", () => {
  const detector = new InterviewDetector();
  const lines = [
    "Can we add the region column to the monthly report?",
    "The deployment is planned for next sprint, the QA team will validate.",
    "I will send the minutes after this call.",
    "Your experience with this API would help here.",
  ];
  assert.equal(lines.map((line) => detector.push(line, 1)).filter(Boolean).length, 0);
});

test("dismissing silences the detector for the rest of the session only", () => {
  const detector = new InterviewDetector();
  const opening = [
    "This interview has two parts.",
    "Tell me a little bit about your background.",
    "Do you have any questions for me?",
  ];
  opening.forEach((line) => detector.push(line, 1));
  assert.ok(detector.current());
  detector.dismiss();
  assert.equal(detector.current(), null);
  assert.equal(detector.push("What are your salary expectations?", 1), null);
  // A new meeting asks again.
  const hits = opening.map((line) => detector.push(line, 2)).filter(Boolean);
  assert.equal(hits.length, 1);
});

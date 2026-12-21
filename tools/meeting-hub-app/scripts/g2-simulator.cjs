"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const appDir = path.resolve(__dirname, "..");
const workspaceDir = path.resolve(appDir, "..", "..");
const automated = process.argv.includes("--test");
const vitePort = Number(process.env.EVEN_BRAIN_SIM_VITE_PORT || 5197);
const providerPort = Number(process.env.EVEN_BRAIN_SIM_PROVIDER_PORT || 4112);
const mobileMeetingPort = Number(process.env.EVEN_BRAIN_SIM_MOBILE_MEETING_PORT || 4113);
const automationPort = Number(process.env.EVEN_BRAIN_SIM_AUTOMATION_PORT || 9998);
const appUrl = `http://127.0.0.1:${vitePort}`;
const automationUrl = `http://127.0.0.1:${automationPort}`;
const isWindows = process.platform === "win32";
const children = [];
let frameCursor = 0;

function start(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd || appDir,
    env: { ...process.env, ...(options.env || {}) },
    stdio: options.stdio || "inherit",
    shell: false,
    windowsHide: automated,
  });
  children.push(child);
  return child;
}

async function waitFor(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (response.ok) return response;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function input(action) {
  await new Promise((resolve) => setTimeout(resolve, 120));
  const response = await fetch(`${automationUrl}/api/input`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
  assert.equal(response.ok, true, `simulator rejected ${action}`);
  await new Promise((resolve) => setTimeout(resolve, 450));
}

async function consoleText() {
  const response = await fetch(`${automationUrl}/api/console`);
  const value = await response.json();
  return JSON.stringify(value);
}

async function consoleMessages() {
  const response = await fetch(`${automationUrl}/api/console`);
  const value = await response.json();
  return Array.isArray(value?.entries) ? value.entries.map((entry) => String(entry?.message || "")) : [];
}

async function waitForFrame(pattern, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let latest = "";
  let latestUseful = "";
  while (Date.now() < deadline) {
    const messages = await consoleMessages();
    // Frames are included: a suppressed gesture is only explainable next to the
    // render that consumed the cooldown right before it.
    latestUseful = messages.filter((line) => /\[EvenBrainG2\] (?:input|mobile command|frame)|uncaught|unhandled|error/i.test(line) && !/audioPcm/.test(line)).slice(-260).join("\n");
    const unread = messages.slice(frameCursor);
    latest = unread.slice(-30).join("\n");
    const matchedIndex = unread.findIndex((message) => { pattern.lastIndex = 0; return pattern.test(message); });
    if (matchedIndex >= 0) {
      frameCursor += matchedIndex + 1;
      return unread[matchedIndex];
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Frame not observed: ${pattern}\nSimulator console: ${(latestUseful || latest).slice(-24000)}`);
}


// One gesture and the frame it should produce. A swipe that lands inside the
// router's post-render cooldown (a background refresh just repainted) is
// suppressed by design; a person simply swipes again, and so does this.
async function step(action, pattern, timeoutMs = 8_000) {
  await input(action);
  try {
    return await waitForFrame(pattern, Math.min(2_500, timeoutMs));
  } catch {
    const recent = (await consoleMessages()).slice(-6).join(" | ");
    if (!/input suppressed/.test(recent)) return waitForFrame(pattern, timeoutMs);
    await input(action);
    return waitForFrame(pattern, timeoutMs);
  }
}

async function screenshot(name) {
  // The app traces the reduced frame before the simulator finishes applying
  // its serialized text-container upgrades. Capture only after that paint.
  await new Promise((resolve) => setTimeout(resolve, 900));
  const outputDir = path.join(appDir, "artifacts", "g2-simulator");
  fs.mkdirSync(outputDir, { recursive: true });
  const response = await fetch(`${automationUrl}/api/screenshot/glasses`);
  assert.equal(response.ok, true);
  const file = path.join(outputDir, `${name}.png`);
  const png = Buffer.from(await response.arrayBuffer());
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "simulator screenshot must be a PNG");
  assert.equal(png.readUInt32BE(16), 576, "G2 screenshot width must be 576px");
  assert.equal(png.readUInt32BE(20), 288, "G2 screenshot height must be 288px");
  fs.writeFileSync(file, png);
  return file;
}

/**
 * Double-press until the live meeting view is on screen. Double is "one level
 * up", and how many levels there are depends on where a screen was entered
 * from, so counting presses in the scenario makes it brittle for no benefit.
 */
async function backToLiveMeeting(maxSteps = 4) {
  for (let step = 0; step < maxSteps; step += 1) {
    const messages = await consoleMessages();
    const latest = messages.filter((line) => /\[EvenBrainG2\] frame route=/.test(line)).slice(-1)[0] || "";
    if (/frame route=mobile_meetings /.test(latest)) return latest;
    await input("double_click");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return waitForFrame(/route=mobile_meetings /, 8_000);
}

function stopChildren() {
  for (const child of children.reverse()) {
    if (child.exitCode == null) {
      try { child.kill(); } catch {}
    }
  }
}

// The live-meeting actions list is ordered by how often each item is needed,
// and that order is expected to change. Counting swipes baked today's positions
// into the harness, so the scenario broke the moment the list was reordered —
// and it broke by silently pressing the WRONG action, which is the worst way
// for a test to fail. Selecting by stable id survives reordering.
const g2core = require(path.join(workspaceDir, "tools", "mobile_g2_display_core.cjs"));
const SIM_MEETING = { id: "sim", phase: "LISTENING", status: "live" };

async function openMeetingActions() {
  await input("click");
  await waitForFrame(/route=mobile_meeting_menu/, 8_000);
}

async function chooseFrom(items, id, routePattern) {
  const index = items.findIndex((item) => item.id === id);
  assert.ok(index >= 0, `no entry with id ${id}`);
  for (let step = 0; step < index; step += 1) {
    await input("down");
    await waitForFrame(routePattern);
  }
  await input("click");
}

async function chooseMeetingAction(id, context = {}) {
  await chooseFrom(g2core.meetingMenuItems({ mobileMeeting: SIM_MEETING, ...context }), id, /route=mobile_meeting_menu/);
}

async function chooseMeetingSetting(id, context = {}) {
  await chooseFrom(g2core.meetingMoreItems({ mobileMeeting: SIM_MEETING, ...context }), id, /route=mobile_meeting_controls/);
}

async function main() {
  // Sets marked during the run go to a throwaway folder, never the real log.
  const simulatorSetLog = fs.mkdtempSync(path.join(os.tmpdir(), "even-simulator-sets-"));
  start(process.execPath, [path.join(workspaceDir, "tools", "g2_static_provider.js")], {
    cwd: workspaceDir,
    env: {
      G2_WORKOUT_SET_LOG_DIR: simulatorSetLog,
      G2_STATIC_HOST: "127.0.0.1",
      G2_STATIC_PORT: String(providerPort),
      G2_MEETING_SPAWN_CAPTURE: "0",
      G2_NOTEBOOKLM_FALLBACK_ENABLED: "false",
      G2_PROVIDER_BACKGROUND_JOBS: "0",
    },
  });
  await waitFor(`http://127.0.0.1:${providerPort}/health`);

  const simulatorMeetingStorage = automated ? fs.mkdtempSync(path.join(os.tmpdir(), "even-mobile-simulator-")) : undefined;
  start(process.execPath, [path.join(workspaceDir, "tools", "mobile-meetings", "mobile_meeting_server.cjs")], {
    cwd: workspaceDir,
    env: {
      MOBILE_MEETING_HOST: "127.0.0.1",
      MOBILE_MEETING_PORT: String(mobileMeetingPort),
      ...(simulatorMeetingStorage ? {
        MOBILE_MEETING_STORAGE_DIR: simulatorMeetingStorage,
        MOBILE_MEETING_TEST_STT_TEXT: "Simulator mobile transcript",
        MOBILE_MEETING_TEST_COPILOT_TEXT: "Use the existing FX rule first.\nIt already covers this scenario.\nNo API change is required.",
      } : {}),
    },
  });
  await waitFor(`http://127.0.0.1:${mobileMeetingPort}/health`);

  start(process.execPath, [path.join(appDir, "node_modules", "vite", "bin", "vite.js"), "--host", "127.0.0.1", "--port", String(vitePort), "--strictPort"], {
    env: {
      VITE_PROVIDER_HTTP_URL: `http://127.0.0.1:${providerPort}`,
      VITE_PROVIDER_WS_URL: `ws://127.0.0.1:${providerPort}/v1/meeting/stream`,
      VITE_MOBILE_MEETING_WS_URL: `ws://127.0.0.1:${mobileMeetingPort}/v1/mobile-meeting/stream`,
      VITE_G2_SIMULATOR_TRACE: "1",
    },
  });
  await waitFor(appUrl);

  start(process.execPath, [path.join(appDir, "node_modules", "@evenrealities", "evenhub-simulator", "bin", "index.js"), appUrl, "--automation-port", String(automationPort)], { stdio: automated ? "ignore" : "inherit" });
  await waitFor(`${automationUrl}/api/ping`);

  if (!automated) {
    process.stdout.write(`\nEven Brain simulator ready: ${appUrl}\nPress Ctrl+C here when finished.\n`);
    await new Promise(() => {});
  }

  // A cold provider builds the conversation sumexamples on first request; on a
  // loaded PC that has taken 10-20 s. This checks the screen, not the latency.
  const cockpit = await waitForFrame(/route=cockpit[^]*page=1\/7[^]*TODAY \d+ conversations[^]*WEEK \d+/, 60_000);
  assert.match(cockpit, /NEXT/);
  await screenshot("01-cockpit");
  await input("down");
  await waitForFrame(/route=search[^]*page=2\/7/);
  await screenshot("02-search");
  await input("click");
  const searchStart = await waitForFrame(/route=search[^]*header=.*(?:STARTING|LISTENING|ERROR)/, 8_000);
  assert.doesNotMatch(searchStart, /header=.*ERROR/, `Search could not open the microphone: ${searchStart}`);

  // The live query: while the microphone is open the user must be able to read
  // what the system thinks they are saying. The simulator's transcriber is
  // pinned to a fixture, so the words that come back are deterministic.
  const partialStartedAt = Date.now();
  const liveQuery = await waitForFrame(/route=search[^]*body="Simulator mobile transcript/, 20_000);
  process.stdout.write(`SEARCH FIRST PARTIAL: ${Date.now() - partialStartedAt} ms after the microphone opened\n`);
  assert.match(liveQuery, /header="SEARCH 2\/7 · LISTENING/);
  await screenshot("02b-search-live-query");

  // Cancelling must leave no trace of the abandoned query.
  await input("double_click");
  const afterCancel = await waitForFrame(/route=search[^]*header=.*IDLE/, 8_000);
  assert.doesNotMatch(afterCancel, /Simulator mobile transcript/, "a cancelled query left its partial on screen");

  // Starting again immediately must work — the reported "only once" symptom.
  await input("click");
  await waitForFrame(/route=search[^]*header=.*(?:STARTING|LISTENING)/, 8_000);
  // The exact regression reported on hardware: scrolling while the microphone
  // is active must cancel capture and leave Search immediately.
  await input("down");
  // The programme is the user's own and changes (six workouts until 2026-09-21,
  // a five-day plan since): check that it is listed, not what it contains.
  const workout = await waitForFrame(/route=workout[^]*page=3\/7[^]*(?:[1-9]\d* WORKOUTS?|TODAY ·)/, 15_000);
  assert.doesNotMatch(workout, /0 WORKOUTS|No workouts/i);
  await screenshot("03-workout");
  await input("down");
  // Health sits between Workout and System. Its content depends on whether an
  // Apple Health export was imported, so check the product, not the numbers.
  const healthRoot = await waitForFrame(/route=health [^]*page=4\/7[^]*header="HEALTH 4\/7/, 10_000);
  assert.doesNotMatch(healthRoot, /\[object Object\]|undefined|NaN/);
  await screenshot("03b-health");
  await input("down");
  await waitForFrame(/route=system[^]*page=5\/7/);
  await screenshot("04-system");
  await input("down");
  await waitForFrame(/route=mobile_meetings[^]*page=6\/7/);
  await screenshot("05-meetings");
  await input("click");
  await waitForFrame(/route=mobile_meeting_actions/);
  await input("click");
  // Elapsed is no longer in the status line — it has its own top-right
  // container so it sits in the same place on every screen.
  const liveHud = await waitForFrame(/route=mobile_meetings[^]*header[^]*AUTO[^]*PREP/, 8_000);
  assert.doesNotMatch(liveHud, /header="[^"]*\d+:\d\d/, "the clock must not be back in the status line");
  assert.doesNotMatch(liveHud, /Simulator mobile transcript/);
  // "COPILOT READY" used to be the standing background text of every meeting,
  // which is what the reported overlap landed on top of. It is a transient in
  // the footer now, so it must not be in the body of a live meeting.
  assert.doesNotMatch(liveHud, /body="COPILOT READY/);
  await screenshot("06-meetings-live");

  // --- Focus centering, captured for visual review -------------------------
  // Ask for an answer, then photograph the same hint in Focus and in Wide. The
  // Focus frame is the one that must be centred rather than left-indented, and
  // the only way to judge that is to look at the framebuffer.
  const focusTag = process.env.EVEN_BRAIN_SIM_FOCUS_TAG || "focus";
  await openMeetingActions();
  await chooseMeetingAction("ask");
  const answered = await waitForFrame(/route=mobile_meetings[^]*layout=focus/, 12_000);
  assert.match(answered, /layout=focus@/, "an active meeting in Focus must report a focus layout");
  const geometry = /layout=focus@(\d+),(\d+),(\d+)x(\d+)/.exec(answered);
  assert.ok(geometry, `no focus geometry in: ${answered}`);
  const [, fx, fy, fw, fh] = geometry.map(Number);
  // Since 07027e86 (2026-08-30) the TEXT is centred, not the box: the box is
  // rounded up to 32 px and the surplus sits to the right of the ink. Judging
  // the box centre failed for every long line. Ink width uses the same average
  // glyph advance (8.5 px) and padding (6 px) as focusBodyLayout.
  const bodyText = (/body="([^"]*)"/.exec(answered) || [, ""])[1].split("\\n");
  const longest = bodyText.reduce((max, line) => Math.max(max, line.trim().length), 1);
  const centreX = fx + (longest * 8.5 + 12) / 2;
  const centreY = fy + fh / 2;
  assert.ok(fw >= longest * 10, `focus box ${fw} px clips a ${longest}-character line`);
  assert.ok(Math.abs(centreX - 288) <= 16, `focus text is not horizontally centred: centre x = ${centreX}`);
  assert.ok(Math.abs(centreY - 144) <= 16, `focus block is not vertically centred: centre y = ${centreY}`);
  assert.ok(fx > 0, `focus container still starts at the left edge (x = ${fx})`);
  await screenshot(`20-${focusTag}-focus`);
  // Focus answer pagination (FOCUS_RESPONSE_TRUNCATED) is deliberately NOT
  // scripted here. Two reasons, both found by trying it:
  //   - the swipes needed to page an answer perturb the counted menu navigation
  //     the rest of this scenario depends on;
  //   - `waitForFrame(/route=mobile_meetings[^]*layout=focus/)` above matches
  //     the first focus frame, which may be the transcript rather than the
  //     answer, so it is not a sound anchor for an answer assertion.
  // tools/mobile_g2_focus_pagination.test.js covers losslessness, per-page ink
  // centring and gesture routing through the real reducer. The contextual menu
  // cannot be driven here at all: evenhub-simulator 0.8.0's automation API
  // exposes only up/down/click/double_click and predates menuItemClickEvent.

  // Wide is the contrasting layout: full width, status and footer present.
  await openMeetingActions();
  await chooseMeetingAction("more");
  await waitForFrame(/route=mobile_meeting_controls/, 8_000);
  await chooseMeetingSetting("display_mode");
  const wideFrame = await waitForFrame(/route=mobile_meetings[^]*layout=wide/, 10_000);
  assert.match(wideFrame, /layout=wide@0,56,576x190/, "Wide must be the full-width body");
  await screenshot(`21-${focusTag}-wide`);
  // Back to Focus for the rest of the scenario.
  await openMeetingActions();
  await chooseMeetingAction("more");
  await waitForFrame(/route=mobile_meeting_controls/, 8_000);
  await chooseMeetingSetting("display_mode", { mobileMeetingDisplayMode: "wide" });
  await waitForFrame(/route=mobile_meetings[^]*layout=focus/, 10_000);

  // --- The answer history, and the corner clock ----------------------------
  // Everything Copilot has said this session, by title, reachable without
  // touching the transcript that is still running underneath.
  await openMeetingActions();
  // "Answers · N" now sits below the four rows visible from the top of the
  // list, so it cannot be asserted on the opening frame. Scrolling to it by id
  // brings it into view, and the count is checked there — the earlier version
  // waited on `Answers · \d+` and then asserted `[1-9]`, which passed or failed
  // purely on whether the Copilot answer had landed yet.
  await chooseMeetingAction("answers");
  const answerList = await waitForFrame(/route=mobile_meeting_copilot/, 12_000);
  assert.match(answerList, /header="[^"]*ANSWERS · \d+\/[1-9]/, "the answer list should not be empty by now");
  assert.match(answerList, /header="[^"]*ANSWERS · \d+\/\d+/);
  await screenshot("22-answer-list");
  // The selected title, so the assertion is "opening a title shows THAT answer"
  // rather than "the first answer happens to be the stubbed one". Which answer
  // leads the list depends on how much transcript had accumulated when it was
  // requested, which is timing, not behaviour.
  const selectedTitle = (/body="&gt;?\s*([^\\"]+)/.exec(answerList) || /body="&gt;?\s*([^\\"]+)/.exec(answerList) || [])[1]
    || (/body="[>\s]*([^\\"]+)/.exec(answerList) || [])[1] || "";
  await input("click");
  const answerDetail = await waitForFrame(/route=mobile_meeting_answer/, 8_000);
  assert.match(answerDetail, /body="[^"]+/, "opening a title must show an answer body");
  const detailWords = selectedTitle.trim().split(/\s+/).filter((word) => word.length > 3).slice(0, 2);
  for (const word of detailWords) {
    assert.ok(answerDetail.includes(word), `the opened answer does not match the title that was selected (${selectedTitle})`);
  }
  await screenshot("23-answer-detail");
  // The clock runs in its own corner container the whole time.
  assert.match(answerDetail, /layout=/);
  await input("double_click");
  await waitForFrame(/route=mobile_meeting_copilot/, 8_000);
  // Back out to the live view without assuming how deep we are: Double is
  // "one level up" and the list can be entered from more than one place.
  await backToLiveMeeting();

  // --- Transcript display ON/OFF from the glasses --------------------------
  await openMeetingActions();
  await waitForFrame(/route=mobile_meeting_menu[^]*Transcript · OFF/, 8_000);
  await chooseMeetingAction("transcript_display");
  const transcriptOn = await waitForFrame(/route=mobile_meetings[^]*TRANSCRIPT ON/, 8_000);
  assert.match(transcriptOn, /TRANSCRIPT ON/);
  await screenshot("07-transcript-on");
  await openMeetingActions();
  await waitForFrame(/route=mobile_meeting_menu[^]*Transcript · ON/, 8_000);
  await chooseMeetingAction("transcript_display", { mobileMeetingTranscriptVisible: true });
  await waitForFrame(/route=mobile_meetings[^]*TRANSCRIPT OFF/, 8_000);

  // --- Pause, Resume, Finish: the three controls reported as unreliable -----
  await openMeetingActions();
  await chooseMeetingAction("pause");
  await waitForFrame(/route=mobile_meetings[^]*header="PAUSED/, 10_000);
  await screenshot("08-paused");
  await openMeetingActions();
  await chooseMeetingAction("pause", { mobileMeeting: { ...SIM_MEETING, phase: "PAUSED", status: "paused" } });
  await waitForFrame(/route=mobile_meetings[^]*header="CONV/, 10_000);

  // Finish is the FIRST item now: Press, Press, confirm.
  await openMeetingActions();
  await chooseMeetingAction("finish");
  await waitForFrame(/route=mobile_meeting_finish_confirm/, 8_000);
  await input("click");
  const afterFinish = await waitForFrame(/route=mobile_meetings[^]*page=6\/7[^]*(NO ACTIVE MEETING|NEXT ·)/, 12_000);
  assert.doesNotMatch(afterFinish, /header="(PAUSED|CONV) · \d+:\d\d/, "the meeting must actually be over");
  await screenshot("09-finished");

  const health = await (await fetch(`http://127.0.0.1:${mobileMeetingPort}/health`)).json();
  assert.equal(health.active, false, "no zombie session survives Finish");

  // --- Search must work more than once -------------------------------------
  // There is no microphone in the automated simulator, so every query ends in
  // the error state. That is exactly the case that used to be unrecoverable:
  // Double fell through to exit_app and the circuit breaker closed the app.
  await input("up");
  await waitForFrame(/route=system[^]*page=5\/7/);
  await input("up");
  await waitForFrame(/route=health [^]*page=4\/7/);
  await input("up");
  await waitForFrame(/route=workout[^]*page=3\/7/);
  await input("up");
  await waitForFrame(/route=search[^]*page=2\/7/);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await input("click");
    await waitForFrame(/route=search[^]*header=.*(?:STARTING|LISTENING|ERROR)/, 8_000);
    await input("double_click");
    const cleared = await waitForFrame(/route=search[^]*page=2\/7/, 8_000);
    assert.match(cleared, /route=search/, `Search left the screen on attempt ${attempt}`);
  }
  await screenshot("10-search-repeatable");

  // --- Cockpit sumexamples ----------------------------------------------------
  await input("up");
  await waitForFrame(/route=cockpit[^]*page=1\/7/);
  await input("click");
  const cockpitMenu = await waitForFrame(/route=cockpit_menu/);
  assert.match(cockpitMenu, /Daily summary · \d+/);
  assert.match(cockpitMenu, /Weekly summary · \d+/);
  await screenshot("11-cockpit-menu");
  // Week chart: the fourth Explore row opens a chart screen — a narrow text
  // column plus an image container — and the 288×144 greyscale PNG must be
  // accepted by the simulator's image pipeline (the same call the glasses get).
  // Each swipe waits for its own row: the same frame can be painted twice, and
  // matching the repeat would send one swipe too many.
  for (const row of ["Daily summary", "Weekly summary", "Week chart"]) await step("down", new RegExp(`frame route=cockpit_menu[^]*> ${row}`), 8_000);
  const weekChart = await step("click", /route=cockpit_chart[^]*layout=chart@0,56,284x190/, 10_000);
  assert.match(weekChart, /header="COCKPIT · WEEK"/);
  const chartSent = await waitForFrame(/\[EvenBrainG2\] chart kind=week bytes=\d+ result=/, 15_000);
  assert.match(chartSent, /result=success/, `the simulator rejected the chart image: ${chartSent}`);
  await screenshot("11b-cockpit-week-chart");
  await step("double_click", /route=cockpit_menu[^]*layout=wide@/, 10_000);
  // To do: the row after the chart opens the list of what is due and suggested.
  await step("down", /frame route=cockpit_menu[^]*> To do · /, 8_000);
  await step("click", /frame route=todo_list[^]*header="TO DO · /, 8_000);
  await screenshot("11c-todo-list");
  await step("double_click", /frame route=cockpit_menu/, 8_000);
  await input("double_click");
  await waitForFrame(/route=cockpit[^]*page=1\/7/);

  // --- Workout: plan with focus, exercise detail, swipe to the next exercise --
  await step("down", /route=search[^]*page=2\/7/);
  await step("down", /route=workout[^]*page=3\/7/);
  await step("click", /route=workout_list/);
  await step("click", /route=exercises/);
  const firstExercise = await step("click", /route=exercise_detail[^]*header="1\/\d+ · /, 8_000);
  assert.match(firstExercise, /body="\d+ × /, "the exercise detail must lead with sets × reps");
  await screenshot("13-exercise-detail");
  await step("down", /route=exercise_detail[^]*header="2\/\d+ · /, 8_000);
  // Press marks a set: the count and the prescribed rest appear at once.
  const setDone = await step("click", /route=exercise_detail[^]*SETS 1\/\d+ DONE · REST \d+:\d\d/, 8_000);
  assert.match(setDone, /header="2\/\d+ · /, "marking a set must not move off the exercise");
  await screenshot("13b-set-done");
  await step("double_click", /route=exercises/);
  await step("double_click", /route=workout_list/);
  await step("double_click", /route=workout[^]*page=3\/7/);
  await step("up", /route=search[^]*page=2\/7/);
  await step("up", /route=cockpit[^]*page=1\/7/);

  // --- Reader: one swipe up from Overview ----------------------------------
  const readerRoot = await step("up", /route=reader [^]*page=7\/7[^]*header="READER 7\/7"/, 10_000);
  assert.match(readerRoot, /DOCUMENTS? · \d+ PC CHATS/);
  await screenshot("14-reader");
  let library = await step("click", /route=reader_library/, 8_000);
  // Frames are logged more than once, so every move waits for the NEXT
  // selected index (or page), never just "a frame of this route".
  const selectedRow = (frame) => Number((/LIBRARY · (\d+)\//.exec(frame) || [])[1]);
  const nextRow = (frame) => new RegExp(`route=reader_library[^]*LIBRARY · ${selectedRow(frame) + 1}/`);
  // Walk the list to the interview guide by what is selected, not by position.
  for (let n = 0; n < 8 && !/(?:body="|\\n)> [^"\\]*Prep notes/.test(library); n += 1) {
    library = await step("down", nextRow(library), 8_000);
  }
  assert.match(library, /> [^"\\]*Prep notes/, `the interview guide is not in the library: ${library}`);
  await screenshot("15-reader-library");
  const pageFrame = /route=reader_page[^]*header="[^"]* · \d+\/\d+ · \d+%"/;
  const firstPage = await step("click", pageFrame, 15_000);
  assert.doesNotMatch(firstPage, /Opening|Could not open/);
  await screenshot("16-reader-page");
  const pageOf = (frame) => Number((/ · (\d+)\/\d+ · \d+%"/.exec(frame) || [])[1]);
  const startPage = pageOf(firstPage);
  const nextPage = await step("down", new RegExp(`route=reader_page[^]*header="[^"]* · ${startPage + 1}/\\d+ · \\d+%"`), 8_000);
  assert.equal(pageOf(nextPage), startPage + 1, "swipe must turn exactly one page");
  await input("click");
  let nextSection = await waitForFrame(pageFrame, 8_000);
  for (let n = 0; n < 6 && pageOf(nextSection) <= pageOf(nextPage); n += 1) nextSection = await waitForFrame(pageFrame, 8_000);
  assert.ok(pageOf(nextSection) > pageOf(nextPage), "Press must jump forward to the next section");
  // The run resumes wherever the last one stopped, so the section varies: a
  // title may carry "·" (folded headings), quotes or accents. What must hold is
  // that the page opens on a title line written in upper case.
  const sectionTitle = (/body="([^"\\]{4,}?)\\n/.exec(nextSection) || [])[1] || "";
  assert.ok(/[A-Z]/.test(sectionTitle) && sectionTitle === sectionTitle.toUpperCase(), `a section page opens on its upper-case title: ${nextSection}`);
  await screenshot("17-reader-next-section");
  library = await step("double_click", /route=reader_library[^]*> Continue: [^"\\]*Prep notes/, 8_000);
  // PC conversations: the last row of the library.
  for (let n = 0; n < 10 && !/> PC CONVERSATIONS/.test(library); n += 1) {
    library = await step("down", nextRow(library), 8_000);
  }
  await step("click", /route=reader_conversations[^]*header="PC CONVERSATIONS · 1\//, 15_000);
  await screenshot("18-reader-conversations");
  const chat = await step("click", /route=reader_page[^]*header="[^"]* · \d+\/\d+ · \d+%"[^]*body="(?:QUESTION|START)/, 20_000);
  assert.match(chat, /YOU: |[A-Z]+: /);
  await screenshot("19-reader-conversation");
  await step("double_click", /route=reader_conversations/);
  await step("double_click", /route=reader_library/);
  await step("double_click", /route=reader [^]*page=7\/7/);
  await step("down", /route=cockpit[^]*page=1\/7/);

  const consoleOutput = await consoleText();
  assert.doesNotMatch(consoleOutput, /\[uncaught\]|\[unhandledrejection\]/i);
  process.stdout.write("Official Even Hub simulator regression passed: 7/7 carousel, transcript ON/OFF, pause/resume/finish with no zombie, repeatable Search, sumexamples, Health, workout detail paging, and the Reader (document paging, next section, PC conversation).\n");
}

process.once("SIGINT", () => { stopChildren(); process.exit(130); });
process.once("SIGTERM", () => { stopChildren(); process.exit(143); });
main().then(() => { stopChildren(); }).catch((error) => {
  stopChildren();
  console.error(error);
  process.exitCode = 1;
});

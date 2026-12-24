"use strict";

// Pure product/navigation core used only by the iPhone/Even G2 client.
// It is intentionally separate from the frozen HTTP/browser simulator core.

const G2_CANVAS = Object.freeze({ width: 576, height: 288, aspectRatio: 2 });
const G2_PALETTE = Object.freeze(Array.from({ length: 16 }, (_, index) => index));
const G2_COLOR_ROLES = Object.freeze({ background: 0, muted: 7, text: 13, accent: 15, warning: 11, error: 9 });
const G2_CONTAINERS = Object.freeze({
  status: Object.freeze({ id: 3, name: "status", x: 0, y: 0, width: 576, height: 52, borderColor: 15, inputCapture: false }),
  body: Object.freeze({ id: 1, name: "transcript", x: 0, y: 56, width: 576, height: 190, borderColor: 13, inputCapture: true }),
  footer: Object.freeze({ id: 2, name: "qa", x: 0, y: 250, width: 576, height: 38, borderColor: 15, inputCapture: false }),
});
// Focus is a narrower measure AND a centred container; Wide is the full-width
// body. Both are the same single container, re-laid-out — never two overlapping
// containers, which is what used to put Copilot text on top of itself.
const FOCUS_WIDTH_CHARS = 26;
const WIDE_WIDTH_CHARS = 52;

// Measured from the firmware's own wrapping: the full 576 px body wraps at 58
// characters, so a glyph advance is 576/58 ≈ 9.93 px. Six wrapped lines fill the
// 190 px body, so a line box is ≈ 31 px.
const G2_GLYPH_WIDTH = 10;
const G2_LINE_HEIGHT = 31;
const G2_FOCUS_PADDING = 6;
// Quantising the width stops the container being rebuilt for every one-character
// change in the longest line, which would flicker.
const G2_FOCUS_WIDTH_STEP = 32;
// The box snaps on 32 px so it is rarely rebuilt. Its position has to snap too,
// and on a grid coarse enough not to undo that: every change to x is another
// rebuildPageContainer, which is a BLE round trip.
//
// Measured over a line growing from 4 to 60 characters, against a display centre
// of 288:
//
//   step   x moves   max offset   mean offset
//      8        30         4 px         2 px
//     16        15         8 px         4 px     <- chosen
//     32         7        16 px         8 px
//
// The box itself already moved 9 times over the same range, so 16 keeps the
// rebuild rate in the same order as it always was while holding the text within
// 8 px of centre. It was 22 px off for a two-line hint and 60 px for a short one
// before any of this. 8 was measurably prettier and roughly quadrupled the
// rebuilds, which is the wrong trade in a mode whose whole purpose is to sit
// still and be readable mid-meeting.
const G2_FOCUS_X_STEP = 16;
// G2_GLYPH_WIDTH (10) is the widest advance, and sizing the container with it is
// what guarantees a line never clips. It is the wrong number for CENTRING,
// because the firmware font is proportional: measured off simulator renders,
// "Use the existing" occupies 135 px across 16 characters and "FX rule first,"
// 103 px across 14 — 8.4 and 7.4 px per character, not 10. Centring on the
// widest-case estimate therefore left the ink systematically to the left, which
// is why the first attempt at this only moved the block from 22 px off to 14 px
// off. This average is used for position only; width still uses the maximum.
const G2_GLYPH_ADVANCE_AVG = 8.5;
const G2_FOCUS_MIN_WIDTH = 192;
const G2_FOCUS_MAX_WIDTH = 480;

const WIDE_BODY_LAYOUT = Object.freeze({ x: 0, y: 56, width: 576, height: 190 });
// Top-right corner. Present whenever a meeting is recording, in Focus and in
// Wide alike, so the elapsed time is always in the same place.
const TIMER_LAYOUT = Object.freeze({ id: 5, name: "timer", x: 462, y: 4, width: 110, height: 40 });
// The status bar gives up the corner rather than sitting underneath it.
const STATUS_WITH_TIMER_WIDTH = 452;

/**
 * The container box that puts `lines` in the middle of the 576x288 canvas.
 * Horizontal: the box is exactly as wide as the longest line needs, and centred,
 * so the text block's own centre is the display's centre.
 * Vertical: the box is centred on the canvas midline (y = 144), not on the
 * leftover space between the status bar and the footer — in Focus those are not
 * drawn at all.
 */
function focusBodyLayout(lines) {
  const rows = contextArray(lines).map((line) => clean(line));
  const longest = rows.reduce((max, line) => Math.max(max, line.length), 1);
  const desired = longest * G2_GLYPH_WIDTH + G2_FOCUS_PADDING * 2;
  const width = clamp(
    Math.ceil(desired / G2_FOCUS_WIDTH_STEP) * G2_FOCUS_WIDTH_STEP,
    G2_FOCUS_MIN_WIDTH,
    G2_FOCUS_MAX_WIDTH,
  );
  const height = clamp(
    Math.max(1, rows.length) * G2_LINE_HEIGHT + G2_FOCUS_PADDING * 2,
    G2_LINE_HEIGHT + G2_FOCUS_PADDING * 2,
    G2_CANVAS.height - 16,
  );
  // Centre the TEXT, not the box that holds it.
  //
  // `width` is rounded up to the next 32 px so a one-character change does not
  // rebuild the page. Centring the rounded box put every pixel of that rounding
  // on the right-hand side, because the firmware has no text alignment and a
  // line always starts at the container's left padding. Simulator screenshots
  // measured the result at 22 px left of centre for a two-line hint and 60 px
  // for a short one — visible, and exactly the complaint that Focus "is not
  // really centred".
  //
  // Positioning on `desired` (the width the glyphs actually occupy) puts the
  // ink's own midpoint on the display's midpoint and lets the surplus fall
  // outside the text on both sides. The box stays quantised, so the rebuild
  // behaviour that quantising was introduced for is unchanged; x is quantised
  // too, on a finer step, for the same reason.
  // Position on what the glyphs really occupy, not on the widest-case box.
  const inkWidth = longest * G2_GLYPH_ADVANCE_AVG + G2_FOCUS_PADDING * 2;
  const idealX = (G2_CANVAS.width - inkWidth) / 2;
  const x = clamp(
    Math.round(idealX / G2_FOCUS_X_STEP) * G2_FOCUS_X_STEP,
    0,
    Math.max(0, G2_CANVAS.width - width),
  );
  return {
    x,
    y: clamp(Math.round(G2_CANVAS.height / 2 - height / 2), 8, Math.max(8, G2_CANVAS.height - height - 8)),
    width,
    height,
  };
}

/**
 * Semantic wrapping for Focus. A hint reads as a decision followed by its
 * qualification, so breaking on sentence and clause boundaries is far easier to
 * take in at a glance than slicing at a fixed character count.
 */
// Re-breaks a greedily wrapped run so the lines come out close to equal
// length. Purely a line-break decision — no padding, no inserted whitespace.
function greedyRows(words, width) {
  const rows = [];
  let line = "";
  for (const word of words) {
    if (!line) line = word;
    else if ((line + " " + word).length <= width) line += " " + word;
    else { rows.push(line); line = word; }
  }
  if (line) rows.push(line);
  return rows;
}

function balanceLines(lines, width) {
  const words = lines.join(" ").split(/\s+/).filter(Boolean);
  if (words.length < 2) return lines;
  const target = greedyRows(words, width).length;
  if (target < 2) return lines;
  // The narrowest measure that still needs the same number of lines is the one
  // that spreads the words most evenly across them. No padding is involved —
  // this only moves where the breaks fall.
  const longestWord = words.reduce((max, word) => Math.max(max, word.length), 1);
  let best = greedyRows(words, width);
  for (let candidate = width; candidate >= longestWord; candidate -= 1) {
    const rows = greedyRows(words, candidate);
    if (rows.length !== target) break;
    best = rows;
  }
  return best;
}
function focusWrap(value, width = FOCUS_WIDTH_CHARS) {
  const text = clean(value);
  if (!text) return [];
  const chunks = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const piece = clean(sentence);
    if (!piece) continue;
    if (piece.length <= width) { chunks.push(piece); continue; }
    // Too long for one line: prefer a clause boundary before falling back to
    // word wrapping.
    let rest = piece;
    while (rest.length > width) {
      const window = rest.slice(0, width + 1);
      const comma = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" — "));
      const space = window.lastIndexOf(" ");
      const cut = comma > width * 0.45 ? comma + 1 : (space > 0 ? space : width);
      chunks.push(clean(rest.slice(0, cut)));
      rest = clean(rest.slice(cut));
    }
    if (rest) chunks.push(rest);
  }
  return balanceLines(chunks.filter(Boolean), width);
}
// The body must never be handed an empty string: it is the only container that
// captures touch input, and an empty capture container stops receiving
// gestures. This is the last line of defence for that invariant.
const BODY_NEVER_EMPTY = "Even Brain";

// Reader is last in the carousel so it sits one swipe *up* from Overview: the
// way back to the document you are reading is always a single gesture.
// Health sits next to Workout: training and recovery are read together.
const PAGE_IDS = Object.freeze(["cockpit", "search", "workout", "health", "system", "mobile_meetings", "reader"]);
const PAGE_TITLES = Object.freeze(["Overview", "Search", "Workout", "Health", "System", "Meetings", "Reader"]);
const PAGE_COUNT = PAGE_IDS.length;
const PAGE_INDEX = Object.freeze(Object.assign(Object.fromEntries(PAGE_IDS.map((id, index) => [id, index])), { home: 0, pesquisa: 1 }));
const PRIMARY_PAGE_IDS = PAGE_IDS;
const PRIMARY_PAGE_INDEXES = Object.freeze(PAGE_IDS.map((_, index) => index));
const PRIMARY_PAGE_COUNT = PRIMARY_PAGE_INDEXES.length;
const ROOT_ROUTES = PAGE_IDS;
const READER_ROUTES = Object.freeze(["reader", "reader_library", "reader_conversations", "reader_page"]);
// "COCKPIT 1/6": the position is derived, so adding a product never leaves a
// stale "/5" behind on some screen.
function productLabel(id) { return `${PAGE_INDEX[id] + 1}/${PRIMARY_PAGE_COUNT}`; }

const G2_CONTRACT = Object.freeze({
  version: 9,
  productRevision: "discreet-mobile-meeting-copilot-v1",
  navigationRevision: "direct-carousel-details-v4",
  canvas: G2_CANVAS,
  palette: G2_PALETTE,
  colorRoles: G2_COLOR_ROLES,
  containers: G2_CONTAINERS,
  limits: Object.freeze({ status: 116, body: 330, footer: 70, line: 58, visibleRows: 4 }),
  pages: Object.freeze(PAGE_IDS.map((id, index) => Object.freeze({ id, index, title: PAGE_TITLES[index], primary: true }))),
  primaryPages: PRIMARY_PAGE_IDS,
  gestures: Object.freeze({ press: "open/confirm", doublePress: "back one level; native exit on a product screen", swipeUp: "previous product at level zero; previous item in details", swipeDown: "next product at level zero; next item in details" }),
});

function safeObject(value) { return value && typeof value === "object" ? value : {}; }
function contextArray(value) { return Array.isArray(value) ? value : []; }
function clamp(value, min, max) { return Math.max(min, Math.min(max, Number(value) || 0)); }
const { toDisplayText, toDisplayLine, displayTextDiagnostics } = require("./mobile_text_safety.cjs");
// The final gate before every G2 line. An unexpected object renders as nothing
// and is counted, never as "[object Object]".
function clean(value, context = "g2") { return toDisplayLine(value, context); }
function trimLine(value, max = G2_CONTRACT.limits.line) {
  const text = clean(value);
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}
function wrapHudLine(value, width = G2_CONTRACT.limits.line) {
  const words = clean(value).split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines = [];
  let line = "";
  for (const word of words) {
    if (word.length > width) {
      if (line) { lines.push(line); line = ""; }
      for (let index = 0; index < word.length; index += width) lines.push(word.slice(index, index + width));
    } else if (!line) line = word;
    else if (`${line} ${word}`.length <= width) line += ` ${word}`;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines;
}

// --- Semantic pagination ----------------------------------------------------
//
// The rule the whole display now obeys: the canonical text is never sliced away.
// It is broken into pages, and every page is reachable. Cutting a long answer at
// a character count and discarding the tail is what made Search unusable for any
// question whose answer did not fit one screen.
//
// Boundaries are chosen in this order of preference:
//   1. blank-line paragraph breaks
//   2. sentence ends
//   3. the wrap point of a line
//
// Never mid-word: wrapHudLine already guarantees that.
const SENTENCE_END = /(?<=[.!?…])\s+/;

// A paragraph that would overflow the page is split at sentence ends, and only
// a single sentence longer than a whole page falls back to line packing.
function paragraphBlocks(text, width) {
  const paragraphs = String(text || "")
    .replace(/\r/g, "")
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  return paragraphs.map((paragraph) => ({
    sentences: paragraph.split(SENTENCE_END).map((s) => s.trim()).filter(Boolean),
    lines: paragraph.split("\n").flatMap((line) => wrapHudLine(line, width)),
  }));
}

/**
 * Break `text` into pages of at most `rows` wrapped lines of at most `width`
 * characters. Returns an array of page strings; never empty, never lossy.
 */
function paginateText(text, { width = WIDE_WIDTH_CHARS, rows = 4 } = {}) {
  // `clean` collapses every newline, which is the right gate for a one-line
  // status but destroys the paragraph structure the page boundaries are chosen
  // from. `toDisplayText` keeps the shape and still refuses to render an object.
  const value = toDisplayText(text, "g2.paginate").replace(/[ \t]+\n/g, "\n").trim();
  if (!value) return [""];
  const maxRows = Math.max(1, Number(rows) || 1);
  const blocks = paragraphBlocks(value, width);
  const pages = [];
  let current = [];
  const commit = () => { if (current.length) { pages.push(current.join("\n")); current = []; } };
  const pushLines = (lines) => {
    for (const line of lines) {
      if (current.length >= maxRows) commit();
      current.push(line);
    }
  };

  for (const block of blocks) {
    // A paragraph that fits whole on a fresh page starts one rather than being
    // straddled across a page break.
    if (block.lines.length <= maxRows) {
      if (current.length && current.length + block.lines.length > maxRows) commit();
      pushLines(block.lines);
      continue;
    }
    // Too tall for one page: pack sentence by sentence so a break lands between
    // sentences wherever the room allows.
    commit();
    for (const sentence of block.sentences) {
      const lines = wrapHudLine(sentence, width);
      if (lines.length <= maxRows && current.length && current.length + lines.length > maxRows) commit();
      pushLines(lines);
    }
  }
  commit();
  return pages.length ? pages : [""];
}

/**
 * Pages for a labelled section, with the label repeated on every page so a page
 * read on its own still says what it is. `1/3` is carried in the status line,
 * not stamped into the body, so it costs no reading room.
 */
function labelledPages(label, text, { width = WIDE_WIDTH_CHARS, rows = 4, gap = true } = {}) {
  const heading = clean(label).toUpperCase();
  // One row goes to the heading and, with `gap`, one to the blank line under it.
  const reserved = gap ? 2 : 1;
  const body = paginateText(text, { width, rows: Math.max(1, rows - reserved) });
  // A section that spills over repeats its heading — a page read on its own has
  // to say what it is — but NOT its counter. "CONSIDERATION 4/4" on two
  // consecutive pages reads as a counter that has stopped moving, when what
  // actually happened is that consideration four needed two pages.
  const continued = heading.replace(/\s+\d+\/\d+$/, "");
  return body.map((page, index) => {
    const shown = index === 0 ? heading : `${continued} (CONT.)`;
    return { label: heading, text: `${shown}${gap ? "\n\n" : "\n"}${page}` };
  });
}

function clampHudContent(containerID, content) {
  const originalLines = String(content || "").replace(/\r/g, "").split("\n");
  const lines = containerID === 1
    ? originalLines.flatMap((line) => wrapHudLine(line))
    : originalLines.map((line) => line.slice(0, G2_CONTRACT.limits.line));
  const text = lines.join("\n");
  const max = containerID === 3 ? G2_CONTRACT.limits.status : (containerID === 2 ? G2_CONTRACT.limits.footer : G2_CONTRACT.limits.body);
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function isPrimaryPage(index) { return PRIMARY_PAGE_INDEXES.includes(Number(index)); }
function primaryPagePosition(index) { return PRIMARY_PAGE_INDEXES.indexOf(Number(index)); }
function stepPrimaryPage(index, delta) {
  const position = primaryPagePosition(index);
  const start = position < 0 ? 0 : position;
  const next = (start + (delta >= 0 ? 1 : -1) + PRIMARY_PAGE_COUNT) % PRIMARY_PAGE_COUNT;
  return PRIMARY_PAGE_INDEXES[next];
}

function productIndexForRoute(route) {
  if (["search", "search_detail"].includes(route)) return PAGE_INDEX.search;
  if (["workout", "workouts", "workout_list", "exercises", "exercise_detail"].includes(route)) return PAGE_INDEX.workout;
  if (["system", "system_list", "service_detail"].includes(route)) return PAGE_INDEX.system;
  if (READER_ROUTES.includes(route)) return PAGE_INDEX.reader;
  if (["health", "health_pages", "health_chart"].includes(route)) return PAGE_INDEX.health;
  if (["mobile_meetings", "mobile_meeting_actions", "meeting_agenda", "mobile_meeting_detail", "mobile_meeting_menu", "mobile_meeting_transcript", "mobile_meeting_copilot", "mobile_meeting_prep", "mobile_meeting_info", "mobile_meeting_controls", "mobile_meeting_finish_confirm", "mobile_meeting_history", "mobile_meeting_answer"].includes(route)) return PAGE_INDEX.mobile_meetings;
  return PAGE_INDEX.cockpit;
}

function rootRouteForPage(index) {
  return ROOT_ROUTES[clamp(index, 0, ROOT_ROUTES.length - 1)] || "cockpit";
}

function historyEntry(state) {
  return {
    route: state.route,
    activePage: state.activePage,
    selectedItemIndex: state.selectedItemIndex,
    sectionIndex: state.sectionIndex,
    semanticPageIndex: state.semanticPageIndex,
    summaryPeriod: state.summaryPeriod,
    projectId: state.projectId,
    workoutCode: state.workoutCode,
    exerciseId: state.exerciseId,
    serviceId: state.serviceId,
    readerItemId: state.readerItemId,
    todoId: state.todoId,
    readerKind: state.readerKind,
  };
}

function readerKindOf(value) { return value === "conversation" ? "conversation" : "document"; }

function normalizeHistory(value) {
  return contextArray(value).slice(-8).map((item) => {
    const entry = safeObject(item);
    let route = clean(entry.route) || rootRouteForPage(entry.activePage);
    if (route === "root") route = rootRouteForPage(entry.activePage);
    return {
      route,
      activePage: productIndexForRoute(route),
      selectedItemIndex: Math.max(0, Number(entry.selectedItemIndex || 0)),
      sectionIndex: clamp(entry.sectionIndex, 0, 2),
      semanticPageIndex: Math.max(0, Number(entry.semanticPageIndex || 0)),
      summaryPeriod: entry.summaryPeriod === "week" ? "week" : "day",
      projectId: clean(entry.projectId),
      workoutCode: clean(entry.workoutCode),
      exerciseId: clean(entry.exerciseId),
      serviceId: clean(entry.serviceId),
      readerItemId: clean(entry.readerItemId),
      todoId: clean(entry.todoId),
      readerKind: readerKindOf(entry.readerKind),
    };
  });
}

function defaultState(overrides = {}) {
  return normalizeState({
    route: "cockpit",
    activePage: PAGE_INDEX.cockpit,
    history: [],
    selectedItemIndex: 0,
    sectionIndex: 0,
    semanticPageIndex: 0,
    summaryPeriod: "day",
    projectId: "",
    workoutCode: "",
    exerciseId: "",
    serviceId: "",
    searchStatus: "idle",
    searchRequestId: 0,
    voiceSearchListening: false,
    lastSearchQuestion: "",
    lastSearchAnswer: "",
    lastSearchShortAnswer: "",
    lastSearchSources: [],
    lastSearchRelated: [],
    lastSearchSourceType: "",
    lastSearchOrigin: "",
    lastSearchError: "",
    lastSearchPartial: "",
    lastGesture: "",
    revision: 0,
    ...overrides,
  });
}

function normalizeState(input = {}) {
  const source = safeObject(input);
  let route = clean(source.route);
  if (!route) route = rootRouteForPage(source.activePage);
  if (route === "root") route = rootRouteForPage(source.activePage);
  if (route === "workouts") route = "workout_list";
  if (route === "meetings") route = "meeting_agenda";
  const validRoutes = new Set(["cockpit", "cockpit_menu", "meeting_agenda", "meeting_detail", "summary_projects", "summary_topics", "summary_detail", "search", "search_detail", "workout", "workout_list", "exercises", "exercise_detail", "system", "system_list", "service_detail", "mobile_meetings", "mobile_meeting_actions", "mobile_meeting_detail", "mobile_meeting_menu", "mobile_meeting_transcript", "mobile_meeting_copilot", "mobile_meeting_prep", "mobile_meeting_info", "mobile_meeting_controls", "mobile_meeting_mode", "mobile_meeting_finish_confirm", "mobile_meeting_history", "mobile_meeting_answer", "meeting_reminder", ...READER_ROUTES, "health", "health_pages", "health_chart", "cockpit_chart", "todo_list", "todo_detail", "todo_options"]);
  if (!validRoutes.has(route)) route = rootRouteForPage(source.activePage);
  const state = {
    route,
    activePage: productIndexForRoute(route),
    history: normalizeHistory(source.history),
    selectedItemIndex: Math.max(0, Number(source.selectedItemIndex || 0)),
    sectionIndex: clamp(source.sectionIndex, 0, 2),
    semanticPageIndex: Math.max(0, Number(source.semanticPageIndex || 0)),
    summaryPeriod: source.summaryPeriod === "week" ? "week" : "day",
    projectId: clean(source.projectId),
    workoutCode: clean(source.workoutCode),
    exerciseId: clean(source.exerciseId),
    serviceId: clean(source.serviceId),
    readerItemId: clean(source.readerItemId),
    todoId: clean(source.todoId),
    readerKind: readerKindOf(source.readerKind),
    searchStatus: clean(source.searchStatus) || (source.voiceSearchListening ? "listening" : "idle"),
    searchRequestId: Math.max(0, Number(source.searchRequestId || 0)),
    voiceSearchListening: source.voiceSearchListening === true,
    lastSearchQuestion: String(source.lastSearchQuestion || ""),
    lastSearchAnswer: String(source.lastSearchAnswer || ""),
    lastSearchShortAnswer: String(source.lastSearchShortAnswer || ""),
    lastSearchSources: contextArray(source.lastSearchSources).slice(0, 8),
    // Earlier questions about this same subject. Never more than three: the
    // point is to connect, not to hand back a reading list.
    lastSearchRelated: contextArray(source.lastSearchRelated).slice(0, 3),
    lastSearchSourceType: clean(source.lastSearchSourceType),
    lastSearchOrigin: clean(source.lastSearchOrigin),
    lastSearchError: String(source.lastSearchError || ""),
    // What the user is saying *right now*, while the microphone is open. It is
    // query composition, not transcript history, and it is discarded the moment
    // the query is finalised.
    lastSearchPartial: clean(source.lastSearchPartial),
    lastGesture: clean(source.lastGesture),
    lastRenderAt: source.lastRenderAt || null,
    revision: Math.max(0, Number(source.revision || 0)),
    // Compatibility fields retained for existing provider/app envelopes.
    menuOpen: route !== rootRouteForPage(productIndexForRoute(route)),
    workoutSubMenu: route === "workout_list" ? "list" : (route === "exercises" ? "exercise_list" : (route === "exercise_detail" ? "exercise_detail" : "main")),
    workoutProfileSelected: source.workoutProfileSelected === "secondary" ? "secondary" : "primary",
  };
  if (ROOT_ROUTES.includes(route)) state.history = [];
  return state;
}

function normalizeGesture(input) {
  const raw = typeof input === "string" ? input : (input && (input.gesture || input.action || input.type));
  const value = String(raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["swipe_up", "scroll_up", "up", "arrow_up"].includes(value)) return "scroll_up";
  if (["swipe_down", "scroll_down", "down", "arrow_down"].includes(value)) return "scroll_down";
  if (["single_tap", "single_press", "tap", "press", "click", "enter", "space"].includes(value)) return "tap";
  if (["double_tap", "double_press", "double", "double_click", "d", "escape", "backspace"].includes(value)) return "double";
  return "other";
}

function pushRoute(state, route, values = {}) {
  const next = normalizeState({ ...state, route, ...values, history: [...state.history, historyEntry(state)], selectedItemIndex: values.selectedItemIndex || 0, semanticPageIndex: values.semanticPageIndex || 0 });
  next.activePage = productIndexForRoute(route);
  return next;
}

function goBack(state) {
  if (!state.history.length) return state;
  const history = [...state.history];
  const previous = history.pop();
  return normalizeState({ ...state, ...previous, history });
}

function meetings(context) {
  return contextArray(context.calendarEvents || safeObject(context.today).meetingsToday?.items).filter((item) => item && typeof item === "object");
}
function nextMeeting(context) {
  const direct = safeObject(safeObject(context.today).nextMeeting);
  if (direct.title) return direct;
  return meetings(context)[0] || null;
}

// --- To-do list -------------------------------------------------------------
// The provider's board (/v1/today `board`): what is due, what a conversation or
// a meeting suggested, then the rest. The wearer accepts, ignores or finishes
// an item here; nothing becomes a task without that. An item is always found
// by id: the list is re-sorted by every refresh, and a press on "Accept" must
// never land on the neighbour that slid into its place.
function todoBoard(context) { return safeObject(safeObject(safeObject(context).today).board); }
function todoItems(context) {
  const board = todoBoard(context);
  const actions = contextArray(board.actions).filter((item) => clean(safeObject(item).id));
  const due = actions.filter((item) => ["overdue", "today"].includes(item.when));
  return [...due, ...contextArray(board.suggestions).filter((item) => clean(safeObject(item).id)), ...actions.filter((item) => !due.includes(item))];
}
function todoItem(state, context) { return todoItems(context).find((item) => clean(item.id) === state.todoId) || null; }
function todoDateLabel(item, context) {
  const date = clean(item.date);
  if (!date) return "";
  const today = clean(todoBoard(context).date);
  return today && date < today ? "LATE" : date === today ? "TODAY" : compactDateLabel(date);
}
function todoRow(item, context) {
  const when = todoDateLabel(item, context);
  return `${item.type === "suggestion" ? "NEW · " : ""}${trimLine(item.title, item.type === "suggestion" ? 34 : 40)}${when ? ` · ${when}` : ""}`;
}
function todoPages(item) {
  const rows = wrapHudLine(item.title, WIDE_WIDTH_CHARS);
  if (clean(item.description)) rows.push(...wrapHudLine(item.description, WIDE_WIDTH_CHARS));
  const pages = [];
  for (let index = 0; index < rows.length && pages.length < 6; index += 4) pages.push(rows.slice(index, index + 4));
  return pages;
}
function todoOptions(item) {
  if (!item) return [];
  return item.type === "suggestion"
    ? [{ decision: "accept", label: "Accept" }, { decision: "done", label: "Already done" }, { decision: "ignore", label: "Ignore" }]
    : [{ decision: "complete", label: "Done" }, { decision: "tomorrow", label: "Move to tomorrow" }];
}
/** "TO DO 2 due · 3 new", or "" when there is nothing to say. */
function todoLine(context) {
  const counts = safeObject(todoBoard(context).counts);
  const parts = [];
  if (Number(counts.due)) parts.push(`${Number(counts.due)} due`);
  if (Number(counts.suggestions)) parts.push(`${Number(counts.suggestions)} new`);
  return parts.length ? `TO DO  ${parts.join(" · ")}` : "";
}

// --- Pre-meeting reminder ---------------------------------------------------
// Five minutes before a meeting the glasses open its recap by themselves: the
// last occurrence of the series, what was decided, what is still open. The
// recap comes from the provider (/v1/today nextMeeting.recap); a "Busy" block
// has none and is never announced. It never covers a recording, a voice search
// or a screen the wearer is in the middle of: there it is a footer line.
const REMINDER_LEAD_MIN = 5;

function meetingReminderKey(meeting) {
  const item = safeObject(meeting);
  return [item.id, item.date, item.startTime || item.start_time, item.title].map((value) => clean(value)).join("|");
}

function meetingReminderDue(inputContext, nowMs = Date.now(), shown = []) {
  const meeting = safeObject(safeObject(safeObject(inputContext).today).nextMeeting);
  const startMs = Number(meeting.startMs);
  if (!clean(meeting.title) || !Number.isFinite(startMs)) return null;
  if (!contextArray(safeObject(meeting.recap).lines).length) return null;
  const minutes = (startMs - nowMs) / 60000;
  if (minutes <= 0 || minutes > REMINDER_LEAD_MIN) return null;
  const key = meetingReminderKey(meeting);
  if ([...shown].includes(key)) return null;
  return { key, title: clean(meeting.title), minutes: Math.ceil(minutes) };
}

function reminderCanTakeOver(state, context) {
  if (context.recording || mobileMeeting(context).id || context.mobileMeetingStarting) return false;
  if (state.route === "search") return ["idle", "response", "error"].includes(state.searchStatus);
  return ROOT_ROUTES.includes(state.route) || state.route === "cockpit_menu";
}

/** The state with the reminder open, or null when it must not take the screen. */
function openMeetingReminder(inputState, inputContext = {}) {
  const state = normalizeState(inputState);
  if (!reminderCanTakeOver(state, safeObject(inputContext))) return null;
  const next = pushRoute(state, "meeting_reminder");
  next.revision = state.revision + 1;
  return next;
}

function reminderPages(meeting) {
  const item = safeObject(meeting);
  const rows = [trimLine(meetingTitle(item), WIDE_WIDTH_CHARS)];
  for (const line of contextArray(safeObject(item.recap).lines)) rows.push(...wrapHudLine(line, WIDE_WIDTH_CHARS));
  const pages = [];
  for (let index = 0; index < rows.length; index += 5) pages.push(rows.slice(index, index + 5));
  return pages;
}
function summaryFor(state, context) {
  const sumexamples = safeObject(context.conversationsSummary || context.sumexamples);
  return safeObject(sumexamples[state.summaryPeriod]);
}
function summaryProjects(state, context) { return contextArray(summaryFor(state, context).projects); }
function projectKey(project, index) { return clean(project.id || project.project || project.name || `project-${index}`); }
function currentProject(state, context) {
  const projects = summaryProjects(state, context);
  return projects.find((item, index) => projectKey(item, index) === state.projectId) || projects[clamp(state.selectedItemIndex, 0, Math.max(0, projects.length - 1))] || null;
}
function projectTopics(project) { return contextArray(safeObject(project).conversations || safeObject(project).topics); }
function workouts(context) { return contextArray(safeObject(context.workoutPlan).workouts).slice(0, 6); }
function workoutKey(workout, index) { return clean(workout.code || workout.id || `workout-${index}`); }
function currentWorkout(state, context) { return workouts(context).find((item, index) => workoutKey(item, index) === state.workoutCode) || null; }
function exercises(state, context) { return contextArray(safeObject(currentWorkout(state, context)).exercises); }
function exerciseKey(exercise, index) { return clean(exercise.id || exercise.code || exercise.name || `exercise-${index}`); }
function currentExercise(state, context) { return exercises(state, context).find((item, index) => exerciseKey(item, index) === state.exerciseId) || null; }
function systemServices(context) {
  const supplied = contextArray(safeObject(context.systemHealth).services);
  if (supplied.length) return supplied;
  return [
    { id: "g2", label: "G2", state: context.connectionPresence === "connected" ? "connected" : "attention", detail: context.connectionPresence || "Unknown" },
    { id: "backend", label: "Backend", state: "connected", detail: "Available" },
    { id: "obsidian", label: "Obsidian", state: safeObject(context.brainStatus).error ? "attention" : "connected", detail: context.lastSyncMinutesStr ? `Updated ${context.lastSyncMinutesStr}` : "Available" },
    { id: "notebooklm", label: "NotebookLM", state: context.notebookStatusReady ? "connected" : "attention", detail: clean(safeObject(context.lastNotebookStatus).reason) || (context.notebookStatusReady ? "Ready" : "Needs attention") },
  ];
}
function serviceKey(service, index) { return clean(service.id || service.label || `service-${index}`); }
// An optional integration nobody set up is not a fault, and calling it one for
// months is how a status screen teaches its reader to stop looking. The three
// states the wearer has to be able to tell apart get three different words.
function serviceStateLabel(service) {
  const state = clean(safeObject(service).state).toLowerCase();
  if (state === "not_configured") return "NOT SET UP";
  if (state === "connected") return "OK";
  return clean(service.tier) === "optional" ? "OPTIONAL · NEEDS ATTENTION" : "NEEDS ATTENTION";
}
// Counts only what Even Brain actually depends on. An unconfigured optional
// integration must never be part of "N services need attention".
function servicesNeedingAttention(services) {
  return contextArray(services).filter((item) => ["attention", "error", "degraded", "offline"].includes(clean(item.state).toLowerCase()));
}
function currentService(state, context) { return systemServices(context).find((item, index) => serviceKey(item, index) === state.serviceId) || null; }

function visibleRows(items, selectedIndex, formatter) {
  const count = items.length;
  if (!count) return [];
  const selected = clamp(selectedIndex, 0, count - 1);
  const maxRows = G2_CONTRACT.limits.visibleRows;
  const start = clamp(selected - Math.floor(maxRows / 2), 0, Math.max(0, count - maxRows));
  const rows = items.slice(start, start + maxRows).map((item, offset) => `${start + offset === selected ? ">" : " "} ${formatter(item, start + offset)}`);
  if (start > 0 && rows.length) rows[0] = `↑ ${rows[0].slice(2)}`;
  if (start + maxRows < count && rows.length) rows[rows.length - 1] = `↓ ${rows[rows.length - 1].slice(2)}`;
  return rows;
}

function meetingTime(item) { return clean(item.start_time || item.time || item.startTime || "--:--").slice(0, 5); }
function meetingTitle(item) { return clean(item.title || item.summary || item.name || "Untitled meeting"); }
function countLabel(index, total) { return total ? `${clamp(index, 0, total - 1) + 1}/${total}` : "0/0"; }
function plural(count, singular, pluralForm = `${singular}s`) { return `${count} ${Number(count) === 1 ? singular : pluralForm}`; }
function freshness(service) { return clean(service.freshness || service.detail || service.state || "Unknown"); }
function recordingPrefix(context) { return context.recording ? "REC · " : ""; }
const MONTH_LABELS = Object.freeze(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]);
function compactDateLabel(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(value));
  if (!match) return clean(value);
  return `${Number(match[3])} ${MONTH_LABELS[Number(match[2]) - 1] || match[2]}`;
}

function mobileMeeting(context) { return safeObject(context.mobileMeeting); }
// A meeting clock the wearer can read at a glance.
//
// It used to be minutes:seconds with no upper bound, which is fine for the
// first hour and unreadable after it — a stuck session rendered as "7190:30",
// a number nobody can parse as five days. Past an hour it rolls into
// h:mm:ss, and past a day it says so in words, because at that point the
// useful information is not the duration but that something is wrong.
function mobileMeetingElapsed(item) {
  const seconds = Math.max(0, Math.floor(Number(item.elapsedMs || 0) / 1000));
  const pad = (value) => String(value).padStart(2, "0");
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
  return `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
}
function mobileTranscript(item) { return contextArray(item.transcript); }
// Three different failures used to collapse into one word. A dropped relay
// link, a microphone that did not reopen, and a paused meeting are not the
// same situation and the wearer needs to tell them apart.
function mobileMeetingStatus(item, context) {
  if (!item.id) return clean(context.mobileMeetingConnection || "ready").toUpperCase();
  if (["PAUSED", "PAUSING"].includes(clean(item.phase)) || item.status === "paused") return "PAUSED";
  if (context.mobileMeetingConnection !== "online") return "NO LINK";
  if (clean(context.mobileMeetingAudioError)) return "AUDIO GAP";
  return clean(item.status || "live").toUpperCase();
}
function mobileLanguageLabel(item) {
  const manual = clean(item.language);
  const detected = ["en", "fr", "pt-BR"].includes(clean(item.detectedLanguage)) ? clean(item.detectedLanguage) : "";
  if (manual === "auto") return detected ? `AUTO · ${detected.toUpperCase()}` : "AUTO";
  return ["en", "fr", "pt-BR"].includes(manual) ? manual.toUpperCase() : "AUTO";
}
function currentMobileHint(item, context) {
  const hint = safeObject(item.currentHint);
  if (!hint.answer) return null;
  const now = Number(context.nowMs || Date.now());
  if (hint.expiresAt && Date.parse(hint.expiresAt) <= now) return null;
  return hint;
}
/** The answer waiting behind the one on screen, if there is one. */
function pendingMobileHint(item) {
  const hint = safeObject(item.pendingHint);
  return hint.answer ? hint : null;
}
// The three canonical mobile modes, with the compact identity the 576x288
// status line can carry. Reading an interviewer question as a candidate answer
// is the one confusion the glasses must never allow.
const MOBILE_MODE_ORDER = Object.freeze(["conversation", "interview", "interviewer"]);
const MOBILE_MODE_BADGES = Object.freeze({ conversation: "CONV", interview: "CAND", interviewer: "ASK" });
const MOBILE_MODE_SHORT = Object.freeze({ conversation: "Conversation", interview: "Candidate", interviewer: "Interviewer" });
const MOBILE_MODE_NAMES = Object.freeze({ conversation: "Normal Conversation", interview: "Interview — Candidate", interviewer: "Interview — Interviewer" });
const HINT_SOURCE_LABELS = Object.freeze({
  "prep-note": "PREP", "prep-guided": "PREP", mixed: "PREP+FACT", "current-fact": "FACT",
  "local-knowledge": "VAULT", transcript: "MEETING", model: "MODEL",
  unavailable: "NO SOURCE", "insufficient-evidence": "NO SOURCE", "needs-clarification": "NEED CONTEXT", "no-context": "NO CONTEXT",
});
function mobileMeetingMode(item) {
  const mode = clean(safeObject(item).mode);
  return MOBILE_MODE_ORDER.includes(mode) ? mode : "conversation";
}
function mobileModeBadge(item) { return MOBILE_MODE_BADGES[mobileMeetingMode(item)]; }
function mobileModeShortLabel(item) { return MOBILE_MODE_SHORT[mobileMeetingMode(item)]; }
function isInterviewerHint(hint) {
  const value = safeObject(hint);
  return clean(value.kind) === "interviewer_question" || clean(value.category).toUpperCase() === "INTERVIEWER_QUESTION";
}
// A hint counts as Conversation only when nothing marks it as interview work.
// mobileMeetingMode() normalises a missing mode to "conversation", so relying on
// it alone would strip the supporting point from any interview hint that reached
// the glasses without a mode: on replay, after a reconnect, or from a
// version-skewed client. Each signal below is set independently by the engine.
function isConversationHint(hint) {
  const value = safeObject(hint);
  if (isInterviewerHint(value)) return false;
  if (["interview", "interviewer"].includes(clean(value.mode))) return false;
  if (["candidate_answer", "interviewer_question"].includes(clean(value.kind))) return false;
  if (["INTERVIEW_HINT", "INTERVIEWER_HINT"].includes(clean(value.category).toUpperCase())) return false;
  return true;
}
function hintSourceLabel(hint) {
  const key = clean(safeObject(hint).sourceType).toLowerCase();
  return HINT_SOURCE_LABELS[key] || (key ? key.toUpperCase().slice(0, 14) : "");
}
function focusHintLines(hint) {
  if (!hint) return [];
  // Focus has no room for a header row, so the question marker rides the answer.
  const answer = clean(hint.answer);
  const lead = isInterviewerHint(hint) && answer ? `ASK: ${answer}` : answer;
  // Conversation is the "I asked, show me the answer" mode: the answer gets the
  // whole panel, the way the native Conversate screen reads. The supporting
  // point stays for the interview modes, where it is scaffolding the user is
  // actively working from — and Wide still shows the points in every mode.
  const supporting = isConversationHint(hint) ? [] : contextArray(hint.keyPoints).slice(0, 1).map((point) => clean(point));
  // Whole thoughts only: a hint cut mid-sentence is worse than a shorter one,
  // because the glance is spent working out what is missing.
  const lines = [];
  for (const paragraph of [lead, ...supporting].filter(Boolean)) {
    for (const sentence of clean(paragraph).split(/(?<=[.!?])\s+/)) {
      const wrapped = focusWrap(sentence);
      if (!wrapped.length) continue;
      if (lines.length && lines.length + wrapped.length > 6) return lines;
      for (const line of wrapped) if (lines.length < 6) lines.push(line);
    }
  }
  return lines.slice(0, 6);
}
/**
 * The WHOLE Copilot answer, broken into Focus-shaped pages.
 *
 * focusHintLines deliberately shows one glanceable page and stops. That is the
 * right first page and the wrong last one: everything past six lines — the key
 * points, the spoken answer — was discarded, so a longer answer could only be
 * read by leaving Focus for Wide, or by walking four screens into the answer
 * history. Focus is supposed to be the discreet view, not the lossy one.
 *
 * Page one is unchanged, so the glance the wearer already trusts still behaves
 * exactly as before. The pages after it are the part that used to be thrown
 * away. Each page is laid out by focusBodyLayout from its own lines, so page
 * three is centred on the glass exactly as page one is.
 */
function focusHintPages(hint) {
  if (!hint) return [];
  const first = focusHintLines(hint);
  if (!first.length) return [];
  const pages = [first];
  const seen = new Set(first.map((line) => line.trim()).filter(Boolean));

  const sections = [];
  for (const point of contextArray(hint.keyPoints).map((value) => clean(value)).filter(Boolean)) {
    sections.push(point);
  }
  const spoken = clean(hint.spokenAnswer);
  if (spoken && spoken !== clean(hint.answer)) sections.push(spoken);
  const details = clean(hint.details || hint.detail);
  if (details) sections.push(details);

  for (const section of sections) {
    // A key point already shown whole on page one is not worth a page of its
    // own; re-reading it is what makes people stop swiping.
    const wrapped = focusWrap(section);
    if (wrapped.length && wrapped.every((line) => seen.has(line.trim()))) continue;
    for (const page of paginateFocusSection(section)) {
      pages.push(page);
      for (const line of page) seen.add(line.trim());
    }
  }
  return pages;
}

// Focus pages are six lines of the narrow measure, broken on sentences.
function paginateFocusSection(text) {
  const pages = [];
  let current = [];
  for (const sentence of clean(text).split(/(?<=[.!?…])\s+/)) {
    const wrapped = focusWrap(sentence);
    if (!wrapped.length) continue;
    if (current.length && current.length + wrapped.length > 6) { pages.push(current); current = []; }
    for (const line of wrapped) {
      if (current.length >= 6) { pages.push(current); current = []; }
      current.push(line);
    }
  }
  if (current.length) pages.push(current);
  return pages;
}

/** The same walk for Wide, which was equally lossy at six rows. */
function wideHintPages(hint) {
  if (!hint) return [];
  const first = wideHintLines(hint);
  if (!first.length) return [];
  const pages = [first];
  const extras = [];
  const spoken = clean(hint.spokenAnswer);
  if (spoken && spoken !== clean(hint.answer)) extras.push(spoken);
  const details = clean(hint.details || hint.detail);
  if (details) extras.push(details);
  // Wide's first page already carries up to three key points; anything beyond
  // that, plus the spoken answer, is what used to vanish.
  for (const point of contextArray(hint.keyPoints).slice(3).map((value) => clean(value)).filter(Boolean)) {
    extras.push(`• ${point}`);
  }
  for (const extra of extras) {
    for (const page of paginateText(extra, { width: WIDE_WIDTH_CHARS, rows: 6 })) pages.push(page.split("\n"));
  }
  return pages;
}

/** How many pages the current hint occupies in the current display mode. */
function hintPages(hint, displayMode) {
  return displayMode === "wide" ? wideHintPages(hint) : focusHintPages(hint);
}

function wideHintLines(hint) {
  if (!hint) return [];
  const intent = isInterviewerHint(hint) ? "ASK" : (mobileMeetingMode(hint) === "interview" ? "SAY" : "");
  // One owner per fact. The status line already ends with hintSourceLabel(hint),
  // so repeating it here drew the same word twice --
  //
  //     CONV · AUTO · PT-BR · MODEL
  //     MODEL
  //     Use the existing FX rule first.
  //
  // -- and spent one of the body's six rows doing it. In Conversation there is
  // no intent to add either, so the whole header line was pure duplication and
  // the answer now starts on the first row. SAY and ASK stay: they say what to
  // DO with the text, which the status line does not carry.
  const header = intent;
  const values = [clean(hint.answer), ...contextArray(hint.keyPoints).slice(0, 3).map((point) => `• ${clean(point)}`)].filter(Boolean);
  const lines = values.flatMap((value) => wrapHudLine(value, 52));
  return (header ? [header, ...lines] : lines).slice(0, 6);
}
function prepNotePages(value) {
  const raw = String(value || "").replace(/\r/g, "").trim();
  if (!raw) return [["PREP NOT AVAILABLE", "Add Prep Notes on iPhone"]];
  const rows = [];
  for (const sourceLine of raw.split(/\n+/)) {
    const line = sourceLine.replace(/^\s*#{1,6}\s*/, "").replace(/^\s*[-*•]\s*/, "• ").trim();
    if (!line) continue;
    const header = /^([A-ZÀ-Ÿ][A-ZÀ-Ÿ\s_-]{2,24})\s*:?$/.test(line) || /^[^:]{2,24}:\s*$/.test(line);
    if (header) rows.push(line.replace(/:$/, "").toUpperCase());
    else rows.push(...wrapHudLine(line, 48));
  }
  const pages = [];
  for (let index = 0; index < rows.length; index += 5) pages.push(rows.slice(index, index + 5));
  return pages.length ? pages : [["PREP NOT AVAILABLE"]];
}

// One label per mode, used identically by the actions menu and the controls
// list so the same words appear wherever the action is offered.
function mobileAnswerActionLabel(item) {
  const mode = mobileMeetingMode(item);
  if (mode === "interviewer") return "Next question to ask";
  if (mode === "interview") return "Candidate answer";
  return "Answer this meeting";
}

// Starting from the glasses names the mode outright, so the user picks the
// product they want in one Press instead of starting a Conversation and then
// discovering they have to switch it afterwards.
function mobileStartActions(context) {
  const next = nextMeeting(context);
  return [
    { label: next ? `Start Conversation · ${meetingTime(next)}` : "Start Conversation", action: "start", mode: "conversation" },
    { label: "Start Interview · Candidate", action: "start", mode: "interview" },
    { label: "Start Interview · Interviewer", action: "start", mode: "interviewer" },
    { label: `Agenda · ${meetings(context).length} upcoming`, action: "agenda" },
    { label: `History · ${contextArray(context.mobileMeetingRecent).length} saved`, action: "history" },
  ];
}

function mobileStartModeLabel(context) {
  const mode = clean(safeObject(context).mobileMeetingStartingMode);
  return MOBILE_MODE_SHORT[MOBILE_MODE_ORDER.includes(mode) ? mode : "conversation"];
}

function mobileMeetingCopilotAction(item) {
  const mode = mobileMeetingMode(item);
  return mode === "interviewer" ? "interviewer_hint" : (mode === "interview" ? "interview_hint" : "answer");
}

// --- The touch menu for a live meeting --------------------------------------
//
// One list, ordered by how often the wearer actually needs each thing, with the
// two that matter during a real conversation — ending it and pausing it — at
// the top.
//
// It used to be eight entries whose seventh was a submenu called "Controls",
// and Finish was the fifth item inside that. Fourteen deliberate gestures, on a
// device you are wearing, in the middle of the conversation you are trying to
// end. Finish is now the first item: Press, Press, confirm.
//
// The rarely-used settings moved behind "More" rather than being deleted,
// because the OS contextual menu needs Even App 2.2.9 and nothing here may
// become unreachable on an older host. Menu and touch stay two routes to the
// same actions, never two different products.
function meetingMenuItems(context) {
  const active = mobileMeeting(context);
  const paused = ["PAUSED", "PAUSING"].includes(clean(active.phase)) || clean(active.status) === "paused";
  return [
    { id: "finish", label: "Finish conversation" },
    { id: "pause", label: paused ? "Resume conversation" : "Pause conversation" },
    { id: "transcript_display", label: `Transcript · ${transcriptVisible(context) ? "ON" : "OFF"}` },
    { id: "ask", label: mobileAnswerActionLabel(active) },
    { id: "answers", label: `Answers · ${answerHistory(context).length}` },
    { id: "prep", label: "Prep Notes" },
    { id: "more", label: "More settings" },
  ];
}

// Everything that is real but rare. Reached from "More", and from the OS menu's
// Meeting info entry.
function meetingMoreItems(context) {
  const active = mobileMeeting(context);
  const displayMode = clean(context.mobileMeetingDisplayMode) === "wide" ? "Wide" : "Focus";
  return [
    { id: "display_mode", label: `Display · ${displayMode}` },
    { id: "language", label: `Language · ${mobileLanguageLabel(active)}` },
    { id: "mode", label: `Mode · ${mobileModeShortLabel(mobileMeetingMode(active))}` },
    { id: "transcript_history", label: "Transcript history" },
    { id: "info", label: "Meeting info" },
  ];
}

// --- OS contextual menu -----------------------------------------------------
//
// Even Hub SDK 0.0.14 lets a page register a first-level action menu that the
// glasses OS opens on a sustained press (MenuContainerProperty -> `menuObject`
// on create/rebuild; selections arrive as `menuItemClickEvent.itemID`).
//
// This is the fix for the worst navigation cost in the product. Finishing a
// meeting used to be: Press, six swipes to "Controls", Press, four swipes to
// "Finish", Press, Press — fourteen deliberate gestures, on a screen the user
// is wearing during a conversation they are trying to end. It is now hold,
// pick, confirm.
//
// Protocol constraints enforced by the SDK, and therefore by this module:
//   - at most 10 first-level items
//   - itemName at most 32 UTF-8 bytes
//   - itemID a non-zero uint32, unique within the menu
//
// The ids are STABLE. They travel over the wire to firmware and come back on a
// click, so they are assigned once and never renumbered.
const MENU_ACTIONS = Object.freeze({
  MEETING_FINISH: 101,
  MEETING_PAUSE_RESUME: 102,
  MEETING_TRANSCRIPT_TOGGLE: 103,
  MEETING_DISPLAY_MODE: 104,
  MEETING_COPILOT: 105,
  MEETING_PREP: 106,
  MEETING_INFO: 107,
  SEARCH_ASK_AGAIN: 201,
  SEARCH_DETAILS: 202,
  SUMMARY_DAILY: 301,
  SUMMARY_WEEKLY: 302,
  HOME: 401,
  // "Go to …": one id per product, in PAGE_IDS order (cockpit … reader).
  GOTO_COCKPIT: 501,
  GOTO_SEARCH: 502,
  GOTO_WORKOUT: 503,
  GOTO_HEALTH: 504,
  GOTO_SYSTEM: 505,
  GOTO_MEETINGS: 506,
  GOTO_READER: 507,
  READER_AUTOSCROLL: 601,
  READER_LIBRARY: 602,
  WORKOUT_SET_DONE: 701,
  WORKOUT_UNDO_SET: 702,
  WORKOUT_SKIP_REST: 703,
  HEALTH_REFRESH: 801,
  TODO_LIST: 901,
});
const GOTO_IDS = Object.freeze([501, 502, 503, 504, 505, 506, 507]);

const MENU_NAME_MAX_BYTES = 32;
const MENU_MAX_ITEMS = 10;

function menuNameFits(name) {
  return utf8Length(name) <= MENU_NAME_MAX_BYTES;
}

function utf8Length(value) {
  const text = String(value || "");
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
  return Buffer.byteLength(text, "utf8");
}

/**
 * The contextual menu for the current screen and state.
 *
 * Labels are state-dependent, because a menu that offers "Pause" while the
 * meeting is already paused is worse than no menu: it makes the wearer verify
 * every action before trusting it. The SDK requires the whole menu to be
 * re-sent on rebuild to change a label, and the renderer does that.
 */
function contextualMenu(inputState, inputContext = {}) {
  const state = normalizeState(inputState);
  const context = safeObject(inputContext);
  const active = mobileMeeting(context);
  const items = [];
  const add = (id, name) => {
    if (items.length >= MENU_MAX_ITEMS) return;
    const label = clean(name);
    if (!label || !menuNameFits(label)) return;
    items.push({ id, name: label });
  };

  // A live meeting owns the menu wherever the wearer happens to be looking.
  // Leaving Meetings to glance at Search must not take the meeting controls
  // away — that was the whole reason Finish was hard to reach.
  if (active.id) {
    const paused = ["PAUSED", "PAUSING"].includes(clean(active.phase)) || clean(active.status) === "paused";
    add(MENU_ACTIONS.MEETING_FINISH, "Finish conversation");
    add(MENU_ACTIONS.MEETING_PAUSE_RESUME, paused ? "Resume conversation" : "Pause conversation");
    add(MENU_ACTIONS.MEETING_TRANSCRIPT_TOGGLE, transcriptVisible(context) ? "Hide transcript" : "Show transcript");
    add(MENU_ACTIONS.MEETING_DISPLAY_MODE, clean(context.mobileMeetingDisplayMode) === "wide" ? "Focus view" : "Wide view");
    add(MENU_ACTIONS.MEETING_COPILOT, mobileAnswerActionLabel(mobileMeetingMode(active)));
    if (clean(active.prepNotes)) add(MENU_ACTIONS.MEETING_PREP, "Prep notes");
    add(MENU_ACTIONS.MEETING_INFO, "Meeting info");
    return { items };
  }

  if (state.route === "search" || state.route === "search_detail") {
    if (state.searchStatus === "response") {
      add(MENU_ACTIONS.SEARCH_ASK_AGAIN, "Ask again");
      add(MENU_ACTIONS.SEARCH_DETAILS, "Answer details");
    } else {
      add(MENU_ACTIONS.SEARCH_ASK_AGAIN, "Ask Even Brain");
    }
  }
  // Screen actions first. Their labels do not depend on transient state (a
  // rest running, a set logged), because a changed label means a page rebuild.
  if (state.route === "exercise_detail") {
    add(MENU_ACTIONS.WORKOUT_SET_DONE, "Set done");
    add(MENU_ACTIONS.WORKOUT_UNDO_SET, "Undo last set");
    add(MENU_ACTIONS.WORKOUT_SKIP_REST, "Skip rest");
  }
  if (state.route === "reader_page") {
    add(MENU_ACTIONS.READER_AUTOSCROLL, context.readerAutoScroll ? "Stop auto-scroll" : "Auto-scroll pages");
    add(MENU_ACTIONS.READER_LIBRARY, "Reader library");
  }
  // Then "Go to" every product: with seven, the far one is three swipes away,
  // and a hold-and-pick is one gesture wherever the wearer is.
  //
  // All seven, including the one on screen, on purpose. A menu that changes
  // means a page rebuild, and a rebuild a second after every carousel swipe
  // swallowed the next swipe (measured: the simulator lost gestures on the
  // System → Health → Workout walk). With the same list everywhere, swiping
  // through the products never rebuilds; only entering a screen with its own
  // actions (exercise, reader page, Search answer) does. "Refresh health" is
  // left out for the same reason: Press on Health already refreshes.
  PAGE_IDS.forEach((_, index) => add(GOTO_IDS[index], `Go to ${PAGE_TITLES[index]}`));
  // With this one a product root holds exactly MENU_MAX_ITEMS.
  add(MENU_ACTIONS.TODO_LIST, "To-do list");
  add(MENU_ACTIONS.SUMMARY_DAILY, "Daily summary");
  add(MENU_ACTIONS.SUMMARY_WEEKLY, "Weekly summary");
  return { items };
}

/**
 * Apply a menu selection. Deliberately expressed in terms of the SAME effects
 * the touch reducer emits, so there is one implementation of every action and
 * the menu can never drift from the screens.
 *
 * Finish routes to the existing confirmation screen rather than firing
 * immediately: one more Press is cheap, and ending someone's meeting by
 * accident is not.
 */
function reduceMenuSelection(inputState, itemId, inputContext = {}) {
  let state = normalizeState(inputState);
  const context = safeObject(inputContext);
  const active = mobileMeeting(context);
  const id = Number(itemId);
  let effect = null;

  switch (id) {
    case MENU_ACTIONS.MEETING_FINISH:
      if (!active.id) break;
      state = normalizeState({ ...state, route: "mobile_meeting_finish_confirm", activePage: PAGE_INDEX.mobile_meetings, history: state.history, selectedItemIndex: 0, semanticPageIndex: 0 });
      break;
    case MENU_ACTIONS.MEETING_PAUSE_RESUME: {
      if (!active.id) break;
      const paused = ["PAUSED", "PAUSING"].includes(clean(active.phase)) || clean(active.status) === "paused";
      effect = { type: "mobile_meeting_command", action: paused ? "resume" : "pause" };
      break;
    }
    case MENU_ACTIONS.MEETING_TRANSCRIPT_TOGGLE:
      if (!active.id) break;
      effect = { type: "mobile_meeting_transcript_display", visible: !transcriptVisible(context) };
      break;
    case MENU_ACTIONS.MEETING_DISPLAY_MODE:
      if (!active.id) break;
      effect = { type: "mobile_meeting_display_mode", mode: clean(context.mobileMeetingDisplayMode) === "wide" ? "focus" : "wide" };
      break;
    case MENU_ACTIONS.MEETING_COPILOT:
      if (!active.id) break;
      effect = { type: "mobile_meeting_command", action: mobileMeetingCopilotAction(active) };
      break;
    case MENU_ACTIONS.MEETING_PREP:
      if (!active.id) break;
      state = normalizeState({ ...state, route: "mobile_meeting_prep", activePage: PAGE_INDEX.mobile_meetings, history: state.history, semanticPageIndex: 0, selectedItemIndex: 0 });
      break;
    case MENU_ACTIONS.MEETING_INFO:
      if (!active.id) break;
      state = normalizeState({ ...state, route: "mobile_meeting_info", activePage: PAGE_INDEX.mobile_meetings, history: state.history, selectedItemIndex: 0 });
      break;
    case MENU_ACTIONS.SEARCH_ASK_AGAIN:
      state = normalizeState({ ...state, route: "search", activePage: PAGE_INDEX.search, searchStatus: "starting", voiceSearchListening: true, semanticPageIndex: 0, lastSearchError: "", searchRequestId: state.searchRequestId + 1 });
      effect = { type: "voice_start", requestId: state.searchRequestId };
      break;
    case MENU_ACTIONS.SEARCH_DETAILS:
      if (state.searchStatus !== "response") break;
      state = pushRoute(normalizeState({ ...state, route: "search", activePage: PAGE_INDEX.search }), "search_detail");
      break;
    case MENU_ACTIONS.SUMMARY_DAILY:
    case MENU_ACTIONS.SUMMARY_WEEKLY: {
      const summaryPeriod = id === MENU_ACTIONS.SUMMARY_WEEKLY ? "week" : "day";
      const base = normalizeState({ ...state, route: "cockpit", activePage: PAGE_INDEX.cockpit, history: [], summaryPeriod, selectedItemIndex: 0, semanticPageIndex: 0 });
      state = summaryProjects(base, context).length ? pushRoute(base, "summary_projects", { summaryPeriod }) : base;
      break;
    }
    case MENU_ACTIONS.TODO_LIST:
      state = pushRoute(normalizeState({ ...state, route: "cockpit", activePage: PAGE_INDEX.cockpit, history: [], selectedItemIndex: 0, semanticPageIndex: 0 }), "todo_list");
      effect = { type: "todo_refresh" };
      break;
    case MENU_ACTIONS.HOME:
      state = normalizeState({ ...state, route: "cockpit", activePage: PAGE_INDEX.cockpit, history: [], selectedItemIndex: 0, semanticPageIndex: 0 });
      break;
    case MENU_ACTIONS.GOTO_COCKPIT:
    case MENU_ACTIONS.GOTO_SEARCH:
    case MENU_ACTIONS.GOTO_WORKOUT:
    case MENU_ACTIONS.GOTO_HEALTH:
    case MENU_ACTIONS.GOTO_SYSTEM:
    case MENU_ACTIONS.GOTO_MEETINGS:
    case MENU_ACTIONS.GOTO_READER: {
      const index = GOTO_IDS.indexOf(id);
      state = normalizeState({ ...state, route: rootRouteForPage(index), activePage: index, history: [], selectedItemIndex: 0, semanticPageIndex: 0 });
      if (PAGE_IDS[index] === "health") effect = { type: "health_refresh" };
      else if (PAGE_IDS[index] === "reader") effect = { type: "reader_refresh" };
      break;
    }
    case MENU_ACTIONS.READER_AUTOSCROLL:
      if (state.route !== "reader_page") break;
      effect = { type: "reader_autoscroll", on: !context.readerAutoScroll };
      break;
    case MENU_ACTIONS.READER_LIBRARY:
      if (!READER_ROUTES.includes(state.route)) break;
      state = normalizeState({ ...state, route: "reader_library", activePage: PAGE_INDEX.reader, history: [historyEntry(normalizeState({ ...state, route: "reader", activePage: PAGE_INDEX.reader, history: [], selectedItemIndex: 0, semanticPageIndex: 0 }))], selectedItemIndex: 0, semanticPageIndex: 0 });
      effect = { type: "reader_autoscroll", on: false };
      break;
    case MENU_ACTIONS.WORKOUT_SET_DONE:
    case MENU_ACTIONS.WORKOUT_UNDO_SET:
    case MENU_ACTIONS.WORKOUT_SKIP_REST: {
      if (state.route !== "exercise_detail") break;
      const exercise = currentExercise(state, context);
      if (!exercise) break;
      if (id === MENU_ACTIONS.WORKOUT_SET_DONE) effect = workoutSetEffect(state, context, exercise);
      else if (id === MENU_ACTIONS.WORKOUT_UNDO_SET) effect = { type: "workout_set_undo", workoutCode: state.workoutCode, exerciseId: state.exerciseId, exerciseName: clean(exercise.name) };
      else effect = { type: "workout_rest_skip" };
      break;
    }
    case MENU_ACTIONS.HEALTH_REFRESH:
      effect = { type: "health_refresh" };
      break;
    default:
      // An unknown id is a firmware or version mismatch, never a reason to
      // guess at an action on the user's behalf.
      return { state: normalizeState(inputState), effect: null, handled: false };
  }

  return { state: normalizeState({ ...state, revision: state.revision + 1 }), effect, handled: true };
}

// --- Transient status ------------------------------------------------------
// "Copilot ready", "Paused", "Saved", an error: short-lived confirmations that
// must appear, be readable, and then get out of the way. They render in the
// footer, which never owns core content, so a transient message can never sit
// on top of a Copilot hint or a transcript. Exactly one is visible at a time,
// chosen by priority, never stacked.
const TRANSIENT_PRIORITY = Object.freeze({ error: 40, confirmation: 30, action: 20, ready: 10 });
const TRANSIENT_DEFAULT_MS = 4000;

function transientPriority(kind) {
  return TRANSIENT_PRIORITY[clean(kind).toLowerCase()] || TRANSIENT_PRIORITY.ready;
}

class TransientStatusQueue {
  constructor(now = Date.now) { this.now = now; this.items = []; }
  // A newer message of equal or higher priority replaces the current one; a
  // lower-priority one waits its turn instead of being drawn on top.
  push(text, kind = "ready", ttlMs = TRANSIENT_DEFAULT_MS) {
    const value = clean(text);
    if (!value) return null;
    const now = this.now();
    const item = { text: value, kind: clean(kind) || "ready", priority: transientPriority(kind), at: now, expiresAt: now + Math.max(800, Number(ttlMs) || TRANSIENT_DEFAULT_MS) };
    this.items = this.items.filter((entry) => entry.expiresAt > now && entry.text !== item.text);
    this.items.push(item);
    this.items.sort((a, b) => (b.priority - a.priority) || (b.at - a.at));
    this.items = this.items.slice(0, 4);
    return item;
  }
  clear() { this.items = []; }
  current() {
    const now = this.now();
    this.items = this.items.filter((entry) => entry.expiresAt > now);
    return this.items[0] || null;
  }
  snapshot() { const item = this.current(); return item ? { text: item.text, kind: item.kind, expiresAt: new Date(item.expiresAt).toISOString() } : null; }
}

function activeTransient(context) {
  const value = safeObject(context.transientStatus);
  if (!clean(value.text)) return null;
  const now = Number(context.nowMs || Date.now());
  if (value.expiresAt && Date.parse(value.expiresAt) <= now) return null;
  return { text: clean(value.text), kind: clean(value.kind) || "ready" };
}

// --- Live transcript, shown only when the user asked for it -----------------
// Display-only: whatever this returns, the engine keeps transcribing, keeps
// storing final text and keeps feeding Copilot.
function transcriptVisible(context) { return safeObject(context).mobileMeetingTranscriptVisible === true; }

function liveTranscriptLines(item, width, maxLines, context = {}) {
  const segments = mobileTranscript(item).slice(-4).map((entry) => clean(entry.text)).filter(Boolean);
  const partial = clean(item.activePartial);
  const rows = [];
  for (const value of segments) rows.push(...wrapHudLine(value, width));
  if (partial) rows.push(...wrapHudLine(`> ${partial}`, width));
  if (rows.length) return rows.slice(-maxLines);
  // Nothing transcribed yet. A single fixed sentence here looks identical
  // whether the microphone is working or dead, which is why this read as
  // "stuck": it never changed. Say which of the two it actually is.
  const audio = safeObject(item.audio);
  const packets = Number(audio.packets || 0);
  const heard = Number(audio.speechMs || 0);
  if (!packets) {
    // Three different failures used to share one sentence, and the wearer had
    // no way to tell which one they were looking at.
    const capture = safeObject(context);
    if (capture.mobileMeetingMicRequested === false) return ["MICROPHONE NOT STARTED", "Press actions · Pause then Resume"];
    if (capture.mobileMeetingMicConfirmed === false) return ["Waiting for the glasses microphone", "The phone has asked; nothing has arrived"];
    // The phone IS hearing you and the engine is not receiving it. This is a
    // link problem, not a microphone problem.
    return ["EVEN BRAIN IS NOT RECEIVING", `The phone is hearing you · ${Number(capture.mobileMeetingAudioUnsent || 0)} batches unsent`];
  }
  if (!heard) return [`Microphone open · ${packets} packets`, "No speech detected yet"];
  return [`Heard ${Math.round(heard / 1000)}s of speech`, "Writing the first sentence…"];
}

// One short line that identifies an answer in a list: the question if there was
// one, otherwise the opening of the answer itself. This is what the user scans.
function answerTitle(item, index = 0) {
  const value = safeObject(item);
  const question = clean(value.question);
  if (question) return trimLine(question.replace(/\?+$/, ""), 40);
  const answer = clean(value.shortAnswer) || clean(value.answer) || contextArray(value.keyPoints).map((point) => clean(point)).find(Boolean) || "";
  if (answer) return trimLine(answer.split(/(?<=[.!?])\s/)[0] || answer, 40);
  return `Answer ${index + 1}`;
}

// Newest first: the thing you just heard is the thing you are most likely to
// want back.
function answerHistory(context) {
  const active = mobileMeeting(context);
  const mode = mobileMeetingMode(active);
  const items = contextArray(["interview", "interviewer"].includes(mode) ? active.interviewHints : active.copilotAnswers);
  return items.slice(0, 20);
}

// The full text of one stored answer, paginated for the body region.
function answerDetailPages(item, width = WIDE_WIDTH_CHARS) {
  const value = safeObject(item);
  const lead = clean(value.shortAnswer) || clean(value.answer);
  const points = contextArray(value.keyPoints).map((point) => clean(point)).filter(Boolean).slice(0, 3);
  const spoken = clean(value.spokenAnswer);
  const rows = [];
  if (clean(value.question)) rows.push(...wrapHudLine(`ASKED · ${clean(value.question)}`, width));
  if (lead) rows.push(...wrapHudLine(lead, width));
  for (const point of points) rows.push(...wrapHudLine(`• ${point}`, width));
  if (spoken && spoken !== lead) rows.push(...wrapHudLine(spoken, width));
  const pages = [];
  for (let index = 0; index < rows.length; index += 5) pages.push(rows.slice(index, index + 5).join("\n"));
  return pages.length ? pages : ["This answer has no text stored"];
}

function isProductRoot(route) { return ROOT_ROUTES.includes(route); }

function switchProduct(state, delta) {
  const activePage = stepPrimaryPage(state.activePage, delta);
  return normalizeState({
    ...state,
    route: rootRouteForPage(activePage),
    activePage,
    history: [],
    selectedItemIndex: 0,
    sectionIndex: 0,
    semanticPageIndex: 0,
    projectId: "",
    workoutCode: "",
    exerciseId: "",
    serviceId: "",
  });
}
function nextDateKey(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(dateKey));
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}
function meetingDayLabel(item, context) {
  const date = clean(item?.date || item?.start_date || item?.day);
  const today = clean(safeObject(context.today).dateKey || context.dateKey);
  if (!date) return "UPCOMING";
  if (date === today) return "TODAY";
  if (date === nextDateKey(today)) return `TOMORROW · ${compactDateLabel(date)}`;
  return compactDateLabel(date);
}
const SUMMARY_HEALTH_LABELS = Object.freeze({
  loading: "LOADING…",
  no_data: "NO CONVERSATIONS YET",
  stale: "SUMMARY OUTDATED",
  ingestion_error: "INGESTION PROBLEM",
  summary_error: "SUMMARY FAILED",
  connection_error: "EVEN BRAIN UNREACHABLE",
});

function summaryHealth(context) {
  const value = clean(safeObject(context).summaryHealth).toLowerCase();
  return value && value !== "ok" ? value : "";
}

function summaryHealthLine(context) {
  const health = summaryHealth(context);
  if (!health) return "";
  const detail = clean(safeObject(context).summaryStatusLine);
  return trimLine(detail || SUMMARY_HEALTH_LABELS[health] || health.toUpperCase(), 52);
}

function summaryPeriodLabel(summary, period) {
  if (period === "week") {
    const from = compactDateLabel(summary.from);
    const to = compactDateLabel(summary.to || summary.date);
    return from && to ? `${from}–${to}` : (from || to);
  }
  return compactDateLabel(summary.date || summary.day);
}

// 2026-10-29 ("bad to read, sumexamples cut"): every page spent two of its rows
// on a heading and a blank line and showed 3 lines of text in a body that holds
// 6, so most sentences broke across a page — one chat came to 113 pages. The
// heading now takes one row and the text five.
const SUMMARY_PAGE = Object.freeze({ rows: 6, gap: false });
const SUMMARY_TEXT_ROWS = SUMMARY_PAGE.rows - 1;

// "In short" is the way in, not a copy of the answers: at most two pages of
// whole sentences. The full digest summary repeats what the Q/A pages that
// follow carry in full, and used to fill 8 pages before the first question.
// Two, not one (2026-10-29): it is the "what happened in this period, and on
// top of what" view, and the digest now opens with a sentence of context.
const OVERVIEW_MAX_PAGES = 2;
function overviewPages(text, width = WIDE_WIDTH_CHARS) {
  const value = clean(text);
  if (!value) return [];
  const pagesFor = (candidate) => paginateText(candidate, { width, rows: SUMMARY_TEXT_ROWS });
  const fits = (candidate) => pagesFor(candidate).length <= OVERVIEW_MAX_PAGES;
  const sentences = value.split(SENTENCE_END).map((s) => s.trim()).filter(Boolean);
  const shown = [];
  for (const sentence of sentences) {
    if (!fits([...shown, sentence].join(" "))) break;
    shown.push(sentence);
  }
  let kept = shown.join(" ");
  // A first sentence longer than the pages: as many whole words as fit.
  if (!kept) kept = wrapHudLine(value, width).slice(0, SUMMARY_TEXT_ROWS * OVERVIEW_MAX_PAGES).join(" ");
  // Say there is more; the pages that follow carry it. Make room by dropping a
  // whole sentence, and only cut words when one sentence is all there is.
  if (kept.length < value.length) {
    while (shown.length > 1 && !fits(`${kept} …`)) {
      shown.pop();
      kept = shown.join(" ");
    }
    while (kept && !fits(`${kept} …`)) kept = kept.replace(/\s*\S+$/, "");
    kept = `${kept} …`;
  }
  return labelledPages("IN SHORT", kept, { width, ...SUMMARY_PAGE });
}

// Press on a summary page: the next question, or the considerations after the
// last one. A long chat is dozens of pages; swiping is for reading, Press is
// for skipping. -1 when there is nothing further to jump to.
function nextSummarySection(pages, current) {
  const starts = (index) => index > 0 && pages[index].label !== pages[index - 1].label;
  for (let index = current + 1; index < pages.length; index += 1) {
    if (starts(index) && /^Q\b/.test(pages[index].label)) return index;
  }
  for (let index = current + 1; index < pages.length; index += 1) {
    if (starts(index) && /^CONSIDERATION/.test(pages[index].label) && !/^CONSIDERATION/.test(pages[current].label)) return index;
  }
  return -1;
}

// One conversation from a Daily/Weekly summary, paginated for the glasses.
//
// EB-Web has always shown Perguntei / Resposta / Considerações. EB-Display used
// to show the first user question and then a field that does not exist, so a
// whole conversation collapsed to the question that started it. The digest is
// the canonical content (see SUMMARY_WEB_REFERENCE.md); this walks it.
function summaryTopicPages(topic) {
  const value = safeObject(topic);
  const digest = safeObject(value.digest);
  const asked = clean(digest.asked) || clean(value.firstQuestion || value.question);
  const answered = clean(digest.answered);
  const considerations = contextArray(digest.considerations).map((item) => clean(item)).filter(Boolean);
  // Digest v2 (2026-10-03): every question with its own answer, in order. The
  // glasses page through them ("Q 2/6", "A 2/6"); a v1 digest falls back to the
  // single Asked/Answer pair.
  const exchanges = contextArray(digest.exchanges)
    .map((item) => safeObject(item))
    .map((item) => ({ question: clean(item.question), answer: clean(item.answer) }))
    .filter((item) => item.question || item.answer);
  const pages = [];
  if (exchanges.length) {
    const total = exchanges.length;
    const overview = clean(digest.summary);
    if (total > 1) pages.push(...overviewPages(overview));
    exchanges.forEach((item, index) => {
      const n = total > 1 ? ` ${index + 1}/${total}` : "";
      if (item.question) pages.push(...labelledPages(`Q${n}`, item.question, SUMMARY_PAGE));
      if (item.answer) pages.push(...labelledPages(`A${n}`, item.answer, SUMMARY_PAGE));
    });
  } else {
    if (asked) pages.push(...labelledPages("Asked", asked, SUMMARY_PAGE));
    if (answered) pages.push(...labelledPages("Answer", answered, SUMMARY_PAGE));
  }
  if (considerations.length) {
    // One consideration per page keeps each one readable and gives the wearer a
    // real count in the status line instead of a wall of bullets.
    considerations.forEach((item, index) => {
      pages.push(...labelledPages(
        considerations.length > 1 ? `Consideration ${index + 1}/${considerations.length}` : "Consideration",
        item,
        SUMMARY_PAGE,
      ));
    });
  }
  if (!pages.length) {
    // Not "no summary": the conversation is captured, its digest simply has not
    // been written yet. Saying so is the difference between a pipeline the user
    // can wait for and one they think is broken.
    const provider = clean(value.provider);
    pages.push({
      label: "PENDING",
      text: `SUMMARY PENDING\n\nCaptured${provider ? ` from ${provider}` : ""}, not yet summarised`,
    });
  }
  return pages;
}

// Picks the text that actually answers the question. A "short answer" that is
// only the first line of a longer response, or that just introduces a list, is a
// label rather than an answer.
function bestAnswerText(state) {
  const short = clean(state.lastSearchShortAnswer);
  const full = clean(state.lastSearchAnswer);
  if (!short) return full || clean(state.lastSearchError) || "No answer yet";
  if (!full) return short;
  // A summary that happens to open the full text is still a summary — it ends
  // like a sentence. A truncation does not.
  const looksComplete = /[.!?]$/.test(short);
  const truncation = full.startsWith(short) && full.length > short.length + 2 && !looksComplete;
  const label = /[:\-–—]$/.test(short) || short.split(/\s+/).filter(Boolean).length <= 3;
  return (truncation || label) ? full : short;
}

// The full answer is canonical and is never sliced. It is paginated on
// paragraph and sentence boundaries, and every page is reachable by swiping on
// the answer screen. Before this the renderer showed pages[0] and nothing else
// could reach the rest.
function answerPages(state) {
  // bestAnswerText decides WHICH text answers the question; it returns a
  // flattened line because that is what its other callers need. Pagination
  // wants the same choice with its paragraphs intact, so the structured
  // original is recovered here rather than re-deciding.
  const chosen = clean(bestAnswerText(state));
  if (!chosen) return ["No answer yet"];
  const full = toDisplayText(state.lastSearchAnswer, "g2.answer");
  const short = toDisplayText(state.lastSearchShortAnswer, "g2.answer");
  const structured = clean(full) === chosen ? full : (clean(short) === chosen ? short : chosen);
  return paginateText(structured, { width: 52, rows: 4 });
}

// The Details walk: the complete question the wearer asked, the complete
// answer, how it was routed, and what it used. The question used to be pasted in
// raw and hard-clamped at the container limit, so a long spoken query was cut
// exactly where it was most interesting.
function searchDetailPages(state) {
  const question = clean(state.lastSearchQuestion);
  const sourceText = contextArray(state.lastSearchSources).slice(0, 2).map((source) => trimLine(source.title || source.ref || source, 42));
  const heard = question
    ? labelledPages("Heard", question, { rows: 5 }).map((page) => page.text)
    : ["HEARD\n\nNo voice transcript available"];
  // "You have been here before." Placed straight after the answer, because its
  // whole value is being seen while the new answer is still on the mind — a
  // link buried behind the routing explanation would never be read.
  const priorAsks = contextArray(state.lastSearchRelated).slice(0, 3);
  const askedBefore = priorAsks.length
    ? [`ASKED BEFORE · ${priorAsks.length}\n${priorAsks.map((item) => `${compactDateLabel(String(item.at || "").slice(0, 10))} ${trimLine(item.question, 40)}`).join("\n")}`]
    : [];

  return [
    ...heard,
    ...answerPages(state),
    ...askedBefore,
    `SEARCH ORDER\n1 Direct data\n2 Current meeting\n3 Obsidian/Vault\n4 NotebookLM\n5 General AI fallback`,
    sourceText.length
      ? `USED · ${searchSourceLabel(state.lastSearchSourceType)}\n${sourceText.join("\n")}`
      : `USED · ${searchSourceLabel(state.lastSearchSourceType)}\nFull answer on phone`,
  ];
}

function searchSourceLabel(value) {
  const labels = { person: "PEOPLE/Vault", workout: "WORKOUTS", calendar: "CALENDAR", meeting: "CURRENT MEETING", work: "WORK/Jira/Confluence", memory: "MEMORY", vault: "OBSIDIAN/VAULT", notebooklm: "NOTEBOOKLM", ai: "GENERAL AI FALLBACK", none: "NO RELIABLE SOURCE" };
  return labels[clean(value).toLowerCase()] || clean(value || "UNKNOWN SOURCE").toUpperCase();
}

// --- Workout labels ---------------------------------------------------------

function workoutRowLabel(workout, index) {
  const item = safeObject(workout);
  const code = clean(item.code) || (index >= 0 ? `${index + 1}` : "");
  const focus = clean(item.focus);
  const name = clean(item.name);
  // "T1 Quadríceps + panturrilha"; a plan without a focus keeps its name.
  return [code, focus || name || "Workout"].filter(Boolean).join(" ");
}

function restLabel(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return "";
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

// --- Sets done today ---------------------------------------------------------
// context.workoutLog = { date, exercises: { [exerciseId]: { sets: [...] } },
//   restEndsAt (epoch ms), last: { [nameKey]: { label: "20 kg × 12" } } }.
// The phone owns it (local first, synced to the PC); the core only reads it.
function exerciseNameKey(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function workoutLog(context) { return safeObject(safeObject(context).workoutLog); }
function exerciseProgress(state, context, exercise) {
  const log = workoutLog(context);
  const item = safeObject(exercise);
  const done = contextArray(safeObject(safeObject(log.exercises)[state.exerciseId]).sets).length;
  const total = Number(item.sets) > 0 ? Number(item.sets) : 0;
  const now = Number(safeObject(context).nowMs || Date.now());
  const restEndsAt = Number(log.restEndsAt) || 0;
  // The rest follows the wearer to the next exercise (that is when they rest
  // longest), and "rest over" stays up for a minute, then gets out of the way.
  const resting = restEndsAt > 0 && now < restEndsAt + 60000;
  const restLeft = resting ? Math.ceil((restEndsAt - now) / 1000) : null;
  const last = clean(safeObject(safeObject(log.last)[exerciseNameKey(item.name)]).label);
  return { done, total, restLeft, last };
}
function workoutSetEffect(state, context, exercise) {
  const item = safeObject(exercise);
  const rest = Number(item.rest_seconds);
  return {
    type: "workout_set_done",
    workoutCode: state.workoutCode,
    exerciseId: state.exerciseId,
    exerciseName: clean(item.name),
    sets: Number(item.sets) > 0 ? Number(item.sets) : null,
    restSeconds: Number.isFinite(rest) && rest > 0 ? rest : 90,
  };
}
function progressRow(progress) {
  if (!progress || (!progress.done && progress.restLeft === null)) return "";
  const of = progress.total ? `/${progress.total}` : "";
  const sets = `SETS ${progress.done}${of} DONE`;
  if (progress.total && progress.done >= progress.total && (progress.restLeft === null || progress.restLeft <= 0)) return `ALL ${progress.total} SETS DONE · SWIPE NEXT`;
  if (progress.restLeft !== null && progress.restLeft > 0) return `${sets} · REST ${restLabel(progress.restLeft)}`;
  if (progress.restLeft !== null) return `${sets} · REST OVER, GO`;
  return sets;
}

// Everything the wearer needs at the machine, in reading order, in six rows:
// prescription, rest (the full prescribed range, not just the timer value),
// what it works, and the protocol note. Long notes are cut to fit, never
// pushed onto a page nobody will page to mid-set.
function exerciseDetailBody(exercise, progress = null) {
  const item = safeObject(exercise);
  const rows = [];
  const sets = item.sets != null ? `${item.sets} × ${clean(item.reps) || "—"}` : clean(item.prescription || "Prescription unavailable");
  rows.push(item.rir != null ? `${sets}  ·  RIR ${clean(item.rir)}` : sets);
  // During a set the live line outranks everything but the prescription.
  const live = progressRow(progress);
  if (live) rows.push(live);
  const lastLabel = clean(item.last) || clean(safeObject(progress).last);
  const notes = clean(item.notes);
  const range = /descanso\s+(\d+(?:\s*-\s*\d+)?\s*s)/i.exec(notes);
  const rest = restLabel(item.rest_seconds);
  if (rest || range) rows.push(`Rest ${rest}${range ? ` (${range[1].replace(/\s+/g, "")})` : ""}`.replace("Rest  (", "Rest ("));
  if (clean(item.focus)) rows.push(...wrapHudLine(`Focus: ${clean(item.focus)}`, WIDE_WIDTH_CHARS));
  const protocol = notes.replace(/descanso\s+\d+(?:\s*-\s*\d+)?\s*s\.?\s*/i, "").trim();
  if (protocol) rows.push(...wrapHudLine(protocol, WIDE_WIDTH_CHARS));
  if (lastLabel) {
    // The last weight is what the wearer needs to load the bar: it keeps its
    // row even when the protocol note has to be cut for it.
    if (rows.length >= 6) rows.length = 5;
    rows.push(`Last: ${lastLabel}`);
  }
  if (rows.length > 6) {
    rows.length = 6;
    rows[5] = trimLine(`${rows[5]} …`, WIDE_WIDTH_CHARS);
  }
  return rows.join("\n");
}

// --- Reader -----------------------------------------------------------------
//
// Documents added on the phone and conversations captured on the PC, read
// page by page. The rules borrowed from the Even Teleprompt and from e-readers:
//   - resume where you stopped, per document;
//   - recent first;
//   - the page is the unit: swipe turns it, Press skips to the next section,
//     Double goes back to the library;
//   - a section always starts a page, and its title is never left alone at the
//     bottom of one.

const READER_PAGE_ROWS = 6;
const READER_WIDTH = WIDE_WIDTH_CHARS;
let readerPagesMemo = { key: "", pages: [] };

function readerContext(context) { return safeObject(safeObject(context).reader); }
function readerDocuments(context) { return contextArray(readerContext(context).documents).filter((item) => item && clean(item.id)); }
function readerConversations(context) { return contextArray(readerContext(context).conversations).filter((item) => item && clean(item.id)); }
function readerOpen(context) { return safeObject(readerContext(context).open); }
function readerPositionKey(kind, id) { return `${readerKindOf(kind)}:${clean(id)}`; }
function readerPosition(context, kind, id) {
  return safeObject(safeObject(readerContext(context).positions)[readerPositionKey(kind, id)]);
}
function readerPercent(page, total) {
  const count = Math.max(1, Number(total) || 1);
  return Math.round(((clamp(page, 0, count - 1) + 1) / count) * 100);
}

function readerPages(open) {
  const item = safeObject(open);
  const sections = contextArray(item.sections);
  const size = sections.reduce((sum, section) => sum + String(safeObject(section).text || "").length + String(safeObject(section).heading || "").length, 0);
  const key = `${readerKindOf(item.kind)}:${clean(item.id)}:${clean(item.updated_at)}:${sections.length}:${size}`;
  if (readerPagesMemo.key === key) return readerPagesMemo.pages;
  const pages = [];
  sections.forEach((raw, sectionIndex) => {
    const section = safeObject(raw);
    const heading = clean(section.heading);
    const lines = [];
    if (heading) for (const line of wrapHudLine(heading.toUpperCase(), READER_WIDTH)) lines.push({ text: line, heading: true });
    const paragraphs = toDisplayText(section.text, "g2.reader").replace(/\r/g, "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    paragraphs.forEach((paragraph, index) => {
      // A blank row between paragraphs, but never as the first or last row of
      // a page (that is decided below, where pages are cut).
      if (index > 0) lines.push({ text: "", blank: true });
      for (const part of paragraph.split("\n")) for (const line of wrapHudLine(part, READER_WIDTH)) lines.push({ text: line });
    });
    let current = [];
    const commit = () => {
      while (current.length && current[current.length - 1].blank) current.pop();
      if (current.length) pages.push({ text: current.map((line) => line.text).join("\n"), section: sectionIndex, heading });
      current = [];
    };
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.blank && !current.length) continue;
      if (current.length >= READER_PAGE_ROWS) commit();
      if (line.blank && !current.length) continue;
      // A heading must be followed on its page by at least one line of text.
      if (line.heading && current.length && current.length >= READER_PAGE_ROWS - 1) commit();
      current.push(line);
    }
    commit();
  });
  if (!pages.length) pages.push({ text: "No readable text in this item.", section: 0, heading: "" });
  readerPagesMemo = { key, pages };
  return pages;
}

function readerNextSection(pages, current) {
  for (let index = current + 1; index < pages.length; index += 1) {
    if (pages[index].section !== pages[current].section) return index;
  }
  return -1;
}

// The library: what to continue, then documents (recent first), then the
// entry into the PC conversation history.
function readerLibraryRows(context) {
  const docs = readerDocuments(context);
  const rows = docs.map((doc) => ({ type: "document", id: clean(doc.id), title: clean(doc.title) || "Document", doc }));
  rows.push({ type: "conversations", id: "__conversations__", title: "PC conversations" });
  return rows;
}

function readerLastItem(context) {
  const last = safeObject(readerContext(context).last);
  if (!clean(last.id)) return null;
  const kind = readerKindOf(last.kind);
  const known = kind === "document"
    ? readerDocuments(context).find((doc) => clean(doc.id) === clean(last.id))
    : readerConversations(context).find((item) => clean(item.id) === clean(last.id));
  return { kind, id: clean(last.id), title: clean((known && known.title) || last.title) || "Untitled" };
}

function conversationDateLabel(item) {
  const iso = clean(safeObject(item).updated_at);
  const day = /^\d{4}-\d{2}-\d{2}/.test(iso) ? compactDateLabel(iso.slice(0, 10)) : clean(safeObject(item).day);
  return day || "";
}

function renderReader(state, context, rec) {
  const reader = readerContext(context);
  const docs = readerDocuments(context);
  const chats = readerConversations(context);
  const chatTotal = Math.max(chats.length, Number(reader.conversationsTotal) || 0);
  if (state.route === "reader") {
    const last = readerLastItem(context);
    const position = last ? readerPosition(context, last.kind, last.id) : {};
    const lines = [];
    if (last) {
      lines.push(`CONTINUE · ${trimLine(last.title, 40)}`);
      lines.push(position.total ? `Page ${clamp(position.page, 0, position.total - 1) + 1}/${position.total} · ${readerPercent(position.page, position.total)}% read` : "Not started");
      lines.push("");
    }
    lines.push(`${plural(docs.length, "DOCUMENT").toUpperCase()} · ${chatTotal} PC CHATS`);
    if (!docs.length) lines.push("Add a PDF, DOCX or text in the phone app");
    else if (!last) lines.push(`Latest: ${trimLine(docs[0].title || "Document", 42)}`);
    if (clean(reader.status) === "offline" && !docs.length) lines.push("PC unreachable · documents sync when it is back");
    return { status: `${rec}READER ${productLabel("reader")}`, body: lines.join("\n"), footer: "Swipe apps · Press library · Double exit" };
  }
  if (state.route === "reader_library") {
    const rows = readerLibraryRows(context);
    const last = readerLastItem(context);
    const all = last ? [{ type: "continue", id: last.id, kind: last.kind, title: last.title }, ...rows] : rows;
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, all.length - 1);
    const body = visibleRows(all, state.selectedItemIndex, (row) => {
      if (row.type === "continue") return trimLine(`Continue: ${row.title}`, 48);
      if (row.type === "conversations") return `PC CONVERSATIONS (${chatTotal})`;
      const position = readerPosition(context, "document", row.id);
      const progress = position.total ? ` ${readerPercent(position.page, position.total)}%` : "";
      return `${trimLine(row.title, 46 - progress.length)}${progress}`;
    }).join("\n");
    return { status: `${rec}READER · LIBRARY · ${countLabel(state.selectedItemIndex, all.length)}`, body, footer: "Swipe choose · Press open · Double back" };
  }
  if (state.route === "reader_conversations") {
    if (!chats.length) {
      const loading = ["loading", "idle", ""].includes(clean(reader.conversationsStatus));
      return {
        status: `${rec}READER · PC CONVERSATIONS`,
        body: loading ? "Loading conversations from the PC…" : (clean(reader.conversationsStatus) === "offline" ? "PC unreachable\n\nConversation history lives on the PC.\nIt appears here when Even Brain is running." : "No captured conversations yet"),
        footer: "Double back",
      };
    }
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, chats.length - 1);
    const body = visibleRows(chats, state.selectedItemIndex, (item) => {
      const date = conversationDateLabel(item);
      return trimLine(`${date ? `${date} ` : ""}${clean(item.title) || "Untitled"}`, 48);
    }).join("\n");
    return { status: `${rec}PC CONVERSATIONS · ${countLabel(state.selectedItemIndex, chats.length)}`, body, footer: "Swipe choose · Press read · Double back" };
  }
  // reader_page
  const open = readerOpen(context);
  if (clean(open.id) !== state.readerItemId || readerKindOf(open.kind) !== state.readerKind || ["loading", "error"].includes(clean(open.status))) {
    const failed = clean(open.id) === state.readerItemId && clean(open.status) === "error";
    return {
      status: `${rec}READER`,
      body: failed ? `Could not open this item\n\n${trimLine(clean(open.error) || "Unavailable", 52)}` : `Opening…\n\n${trimLine(clean(open.title), 52)}`,
      footer: "Double back",
    };
  }
  const pages = readerPages(open);
  state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
  const page = pages[state.semanticPageIndex];
  const label = state.semanticPageIndex === 0 || !page.heading ? clean(open.title) : page.heading;
  const counter = `${state.semanticPageIndex + 1}/${pages.length} · ${readerPercent(state.semanticPageIndex, pages.length)}%`;
  const last = state.semanticPageIndex === pages.length - 1;
  const next = readerNextSection(pages, state.semanticPageIndex);
  const auto = context.readerAutoScroll && !last ? `AUTO ${Math.round(readerAutoAdvanceMs(state, context) / 1000)}s · ` : "";
  return {
    status: `${rec}${trimLine(label.toUpperCase(), Math.max(12, 52 - counter.length - 3))} · ${counter}`,
    body: page.text,
    footer: last ? "End of document · Double back" : `${auto}${next >= 0 ? "Swipe page · Press next section · Double back" : "Swipe page · Double back"}`,
  };
}

// Teleprompter mode: how long the current page stays up before the phone turns
// it, from its word count at a reading pace (context.readerWpm, default 200 —
// a comfortable pace for text floating in front of you, below the 250 of a
// printed page). Clamped so a heading-only page does not flash past and a
// dense one does not stall. 0 when auto-scroll does not apply.
const READER_DEFAULT_WPM = 200;
function readerAutoAdvanceMs(inputState, inputContext = {}) {
  const state = normalizeState(inputState);
  const context = safeObject(inputContext);
  if (state.route !== "reader_page" || !context.readerAutoScroll) return 0;
  const open = readerOpen(context);
  if (clean(open.id) !== state.readerItemId || readerKindOf(open.kind) !== state.readerKind || ["loading", "error"].includes(clean(open.status))) return 0;
  const pages = readerPages(open);
  const at = clamp(state.semanticPageIndex, 0, pages.length - 1);
  if (at >= pages.length - 1) return 0;
  const words = String(pages[at].text || "").split(/\s+/).filter(Boolean).length;
  const wpm = clamp(Number(context.readerWpm) || READER_DEFAULT_WPM, 80, 600);
  return Math.round(clamp((words / wpm) * 60000, 4000, 40000) / 1000) * 1000;
}

function reduceReader(inputState, gesture, delta, context) {
  let state = inputState;
  let effect = null;
  if (state.route === "reader") {
    if (gesture === "tap") {
      state = pushRoute(state, "reader_library");
      effect = { type: "reader_refresh" };
    }
  } else if (state.route === "reader_library") {
    const rows = readerLibraryRows(context);
    const last = readerLastItem(context);
    const all = last ? [{ type: "continue", id: last.id, kind: last.kind, title: last.title }, ...rows] : rows;
    if (delta) moveIndex(state, all.length, delta);
    else if (gesture === "tap" && all.length) {
      const row = all[clamp(state.selectedItemIndex, 0, all.length - 1)];
      if (row.type === "conversations") {
        state = pushRoute(state, "reader_conversations");
        effect = { type: "reader_conversations_refresh" };
      } else {
        const kind = row.type === "continue" ? row.kind : "document";
        const position = readerPosition(context, kind, row.id);
        // Whatever is opened becomes "Continue", the library's first row, so
        // Double must come back with the cursor there — not on whichever row
        // slid into the old index when that row appeared.
        state.selectedItemIndex = 0;
        state = pushRoute(state, "reader_page", { readerItemId: row.id, readerKind: kind, semanticPageIndex: Math.max(0, Number(position.page) || 0) });
        effect = { type: "reader_open", kind, id: row.id, title: row.title };
      }
    }
  } else if (state.route === "reader_conversations") {
    const chats = readerConversations(context);
    if (delta) moveIndex(state, chats.length, delta);
    else if (gesture === "tap" && chats.length) {
      const item = chats[clamp(state.selectedItemIndex, 0, chats.length - 1)];
      const position = readerPosition(context, "conversation", item.id);
      state = pushRoute(state, "reader_page", { readerItemId: clean(item.id), readerKind: "conversation", semanticPageIndex: Math.max(0, Number(position.page) || 0) });
      effect = { type: "reader_open", kind: "conversation", id: clean(item.id), title: clean(item.title) };
    }
  } else if (state.route === "reader_page") {
    const open = readerOpen(context);
    const ready = clean(open.id) === state.readerItemId && readerKindOf(open.kind) === state.readerKind && clean(open.status) !== "loading" && clean(open.status) !== "error";
    if (!ready) return { state, effect };
    const pages = readerPages(open);
    const before = clamp(state.semanticPageIndex, 0, pages.length - 1);
    if (delta) movePage(state, pages.length, delta);
    else if (gesture === "tap") {
      const next = readerNextSection(pages, before);
      if (next >= 0) state.semanticPageIndex = next;
    }
    if (state.semanticPageIndex !== before) {
      effect = { type: "reader_position", kind: state.readerKind, id: state.readerItemId, title: clean(open.title), page: state.semanticPageIndex, total: pages.length };
    }
  }
  return { state, effect };
}

// --- Health ------------------------------------------------------------------
// Apple Health, summarised on the PC (tools/health_data.js) and cached on the
// phone. The root is a glance: last night, today, heart, last workout. Press
// opens pages the wearer swipes through, the way the best Even Hub dashboards
// (Weather's nine screens) work: one idea per page, numbers first.
//
// Bars use only "█": the firmware font has it, and silently drops the shading
// ramp and the eighth-blocks. Bars sit at the END of a row so the numbers
// before them stay aligned in a proportional font.
const HEALTH_ROUTES = Object.freeze(["health", "health_pages", "health_chart"]);
const WEEKDAYS = Object.freeze(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

function healthSummary(context) { return safeObject(safeObject(context).health); }
function healthHasData(summary) { return Number(safeObject(summary.coverage).days) > 0 || contextArray(safeObject(summary.workouts).recent).length > 0; }
function hm(minutes) {
  const n = Number(minutes);
  if (minutes === null || minutes === undefined || !Number.isFinite(n)) return "—";
  const m = Math.round(n);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}
function shortMinutes(minutes) {
  const n = Math.round(Number(minutes));
  if (!Number.isFinite(n)) return "—";
  return n < 60 ? `${n}m` : hm(n);
}
function thousands(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : "—";
}
function kSteps(value) {
  const n = Number(value);
  if (value === null || value === undefined || !Number.isFinite(n)) return "—";
  return n >= 10000 ? `${Math.round(n / 1000)}k` : `${(n / 1000).toFixed(1)}k`;
}
function healthDayLabel(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(dateKey));
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return `${WEEKDAYS[date.getUTCDay()]} ${String(Number(match[3])).padStart(2, "0")}`;
}
function relativeDay(dateKey, today) {
  if (!dateKey) return "";
  if (dateKey === today) return "today";
  if (nextDateKey(dateKey) === today) return "yesterday";
  return healthDayLabel(dateKey);
}
function bar(value, perBlock, max = 12) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "";
  return "█".repeat(clamp(Math.round(n / perBlock), 1, max));
}
function signedNumber(delta, digits = 0) {
  const n = Number(delta);
  if (!Number.isFinite(n)) return "";
  const rounded = Number(n.toFixed(digits));
  if (rounded === 0) return "=";
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}`;
}

function healthRootBody(summary) {
  const night = safeObject(summary.last_night);
  const act = safeObject(summary.today_activity);
  const avg = safeObject(summary.averages);
  const lastWorkout = safeObject(contextArray(safeObject(summary.workouts).recent)[0]);
  const lines = [];
  if (night.asleep_min) {
    lines.push(trimLine(`SLEEP ${hm(night.asleep_min)}${night.start ? ` · ${night.start}-${night.end}` : ""}${avg.sleep_90 ? ` · avg ${hm(avg.sleep_90)}` : ""}`, 52));
    const stages = [night.deep_min ? `Deep ${hm(night.deep_min)}` : "", night.rem_min ? `REM ${hm(night.rem_min)}` : "", night.core_min ? `Core ${hm(night.core_min)}` : ""].filter(Boolean);
    if (stages.length) lines.push(stages.join(" · "));
  } else lines.push("SLEEP no data for last night");
  if (act.date) {
    const label = act.date === clean(summary.today) ? "TODAY" : "YESTERDAY";
    lines.push(trimLine(`${label} ${thousands(act.steps)} steps${act.exercise_min !== undefined ? ` · ${act.exercise_min} min exercise` : ""}`, 52));
  }
  const heart = [avg.resting_hr_7 ? `RESTING HR ${avg.resting_hr_7}${avg.resting_hr_90 ? ` (${signedNumber(avg.resting_hr_7 - avg.resting_hr_90)})` : ""}` : "", avg.hrv_7 ? `HRV ${avg.hrv_7} ms` : ""].filter(Boolean);
  if (heart.length) lines.push(heart.join(" · "));
  if (lastWorkout.type) lines.push(trimLine(`LAST ${lastWorkout.type} ${shortMinutes(lastWorkout.duration_min)} · ${relativeDay(clean(lastWorkout.date), clean(summary.today))}`, 52));
  const insight = safeObject(contextArray(summary.insights)[0]);
  if (lines.length < 6 && insight.text) lines.push(trimLine(`! ${insight.text}`, 52));
  return lines.slice(0, 6).join("\n");
}

/** Every page of the Health detail view: [{ title, text }], never empty. */
function healthPages(summary) {
  const pages = [];
  const avg = safeObject(summary.averages);
  const insights = contextArray(summary.insights).map((item) => clean(safeObject(item).text)).filter(Boolean);
  if (insights.length) {
    const rows = insights.flatMap((text) => wrapHudLine(`• ${text}`, 50));
    for (let i = 0; i < rows.length; i += 6) pages.push({ title: "INSIGHTS", text: rows.slice(i, i + 6).join("\n") });
  }
  const nights = contextArray(summary.nights).slice(0, 6);
  if (nights.some((n) => safeObject(n).asleep_min)) {
    pages.push({
      title: `SLEEP · AVG ${hm(avg.sleep_7)}${avg.sleep_90 ? ` · 90D ${hm(avg.sleep_90)}` : ""}`,
      text: nights.map((n) => {
        const night = safeObject(n);
        if (!night.asleep_min) return `${healthDayLabel(night.date)}  —`;
        return `${healthDayLabel(night.date)}  ${hm(night.asleep_min)}  ${night.start || "--:--"}-${night.end || "--:--"}  ${bar(night.asleep_min, 45, 12)}`;
      }).join("\n"),
    });
  }
  const night = safeObject(summary.last_night);
  if (night.asleep_min) {
    const efficiency = night.inbed_min ? Math.round((night.asleep_min / night.inbed_min) * 100) : null;
    const staged = night.deep_min || night.rem_min || night.core_min;
    const rows = staged
      ? [`Deep   ${hm(night.deep_min)}  ${bar(night.deep_min, 15, 8)}`, `REM    ${hm(night.rem_min)}  ${bar(night.rem_min, 15, 8)}`, `Core   ${hm(night.core_min)}  ${bar(night.core_min, 30, 10)}`, `Awake  ${hm(night.awake_min)}`]
      : [`Asleep ${hm(night.asleep_min)}`];
    rows.push(`In bed ${hm(night.inbed_min)}${efficiency ? ` · efficiency ${efficiency}%` : ""}`);
    rows.push(trimLine(`${night.start ? `Asleep ${night.start} · up ${night.end}` : ""}${avg.bedtime_14 ? ` · usual ${avg.bedtime_14}` : ""}`, 52));
    pages.push({ title: `LAST NIGHT · ${hm(night.asleep_min)}`, text: rows.filter(Boolean).slice(0, 6).join("\n") });
  }
  const days = contextArray(summary.activity_days).slice(0, 6);
  if (days.some((d) => safeObject(d).steps !== null && safeObject(d).steps !== undefined)) {
    pages.push({
      title: `ACTIVITY · AVG ${kSteps(avg.steps_7)} STEPS${avg.steps_90 ? ` · 90D ${kSteps(avg.steps_90)}` : ""}`,
      text: days.map((d) => {
        const day = safeObject(d);
        if (day.steps === null || day.steps === undefined) return `${healthDayLabel(day.date)}  —`;
        return `${healthDayLabel(day.date)}  ${thousands(day.steps)}${day.exercise_min !== null && day.exercise_min !== undefined ? `  ${day.exercise_min}m` : ""}  ${bar(day.steps, 1500, 10)}`;
      }).join("\n"),
    });
  }
  const body = safeObject(summary.body);
  const heartRows = [
    avg.resting_hr_7 ? `Resting HR  ${avg.resting_hr_7} bpm${avg.resting_hr_90 ? ` · 90-day ${avg.resting_hr_90}` : ""}` : "",
    avg.hrv_7 ? `HRV  ${avg.hrv_7} ms${avg.hrv_90 ? ` · 90-day ${avg.hrv_90}` : ""}` : "",
    body.vo2max ? `VO2 max  ${body.vo2max}` : "",
    body.weight_kg ? `Weight  ${body.weight_kg} kg${body.weight_change_90 ? ` · ${signedNumber(body.weight_change_90, 1)} in 90 days` : ""}` : "",
    avg.sleep_after_training && avg.sleep_after_rest ? `Sleep after training ${hm(avg.sleep_after_training)} · rest ${hm(avg.sleep_after_rest)}` : "",
  ].filter(Boolean);
  if (heartRows.length) pages.push({ title: "HEART & BODY", text: heartRows.map((row) => trimLine(row, 52)).join("\n") });
  const workouts = safeObject(summary.workouts);
  const recent = contextArray(workouts.recent).slice(0, 6);
  if (recent.length) {
    pages.push({
      title: `WORKOUTS · ${workouts.week_count || 0} THIS WEEK${workouts.weekly_avg_12 ? ` · AVG ${workouts.weekly_avg_12}` : ""}`,
      text: recent.map((w) => {
        const item = safeObject(w);
        const extra = [item.distance_km ? `${item.distance_km} km` : "", item.kcal ? `${item.kcal} kcal` : "", item.avg_hr ? `${item.avg_hr} bpm` : ""].filter(Boolean).slice(0, 2).join(" · ");
        return trimLine(`${healthDayLabel(item.date)}  ${item.type || "Workout"} ${shortMinutes(item.duration_min)}${extra ? ` · ${extra}` : ""}`, 52);
      }).join("\n"),
    });
  }
  const trend = contextArray(summary.trend).slice().reverse();
  const monthLabel = (m) => { const [y, mo] = clean(m.month).split("-"); return `${MONTHS[Number(mo) - 1] || "?"} ${String(y || "").slice(2)}`; };
  for (let i = 0; i < trend.length; i += 6) {
    const chunk = trend.slice(i, i + 6).map(safeObject);
    pages.push({
      title: `MONTHS · ${monthLabel(chunk[chunk.length - 1]).toUpperCase()} - ${monthLabel(chunk[0]).toUpperCase()}`,
      text: chunk.map((m) => trimLine(`${monthLabel(m)}  ${m.sleep_min ? hm(m.sleep_min) : "—"}  ${m.steps ? kSteps(m.steps) : "—"} steps${m.resting_hr ? `  RHR ${m.resting_hr}` : ""}  ${plural(m.workouts || 0, "workout")}`, 52)).join("\n"),
    });
  }
  return pages.length ? pages : [{ title: "HEALTH", text: "No health details yet" }];
}

// One Cockpit row for the body: how the night went, today's steps, and
// whether there was a workout today. Empty without health data, so a Cockpit
// for someone who never imported anything looks exactly as before.
function cockpitBodyLine(context) {
  const summary = healthSummary(context);
  if (!healthHasData(summary)) return "";
  const night = safeObject(summary.last_night);
  const act = safeObject(summary.today_activity);
  const today = clean(summary.today);
  const parts = [];
  if (night.asleep_min && (!today || night.date === today)) parts.push(`SLEEP ${hm(night.asleep_min)}`);
  if (act.date && act.date === today && act.steps !== null && act.steps !== undefined) parts.push(`${kSteps(act.steps)} steps`);
  const trained = contextArray(safeObject(summary.workouts).recent).some((w) => clean(safeObject(w).date) === today);
  const sets = Object.values(safeObject(workoutLog(context).exercises)).reduce((sum, item) => sum + contextArray(safeObject(item).sets).length, 0);
  if (trained || sets) parts.push(sets ? `${plural(sets, "set")} today` : "trained today");
  return parts.length ? trimLine(parts.join(" · "), 52) : "";
}

function batteryLabel(context) {
  const level = Number(safeObject(context).glassesBattery);
  if (safeObject(context).glassesBattery === null || safeObject(context).glassesBattery === undefined || !Number.isFinite(level)) return "";
  return ` · G2 ${clamp(Math.round(level), 0, 100)}%`;
}

// --- Charts (image container) -------------------------------------------------
// A chart screen is text on the left (CHART_TEXT_WIDTH characters) and a
// 288×144 image on the right; renderG2Display switches to that layout when a
// render carries `chart`. The spec is plain data and the phone draws it
// (g2_chart.cjs), so this module stays free of pixels and easy to test.
//
// Charts live only on screens the wearer chooses to enter (Health → Press,
// Cockpit → Week chart): a layout change is a page rebuild, and a rebuild on a
// carousel root would swallow the next swipe (see the contextual menu).
const CHART_TEXT_WIDTH = 24;
const CHART_TEXT_LAYOUT = Object.freeze({ x: 0, y: 56, width: 284, height: 190 });
const CHART_IMAGE_LAYOUT = Object.freeze({ id: 7, name: "chart", x: 288, y: 72, width: 288, height: 144 });

function sleepChartNights(summary) {
  return contextArray(safeObject(summary).nights).map(safeObject).filter((n) => clean(n.date)).slice(0, 14).reverse();
}

function renderSleepChart(summary, rec) {
  const nights = sleepChartNights(summary);
  const avg = safeObject(summary.averages);
  const night = safeObject(summary.last_night);
  const slept = nights.filter((n) => n.asleep_min);
  const short = slept.filter((n) => n.asleep_min < 420).length;
  const rows = [
    `Last night ${hm(night.asleep_min)}`,
    `7-day avg ${hm(avg.sleep_7)}`,
    avg.sleep_90 ? `90-day avg ${hm(avg.sleep_90)}` : "",
    avg.bedtime_14 ? `Bedtime ~${avg.bedtime_14}` : "",
    slept.length ? `Under 7h: ${short} of ${slept.length}` : "",
    "Dashes = 7h goal",
  ].filter(Boolean).slice(0, 6);
  return {
    status: `${rec}HEALTH · SLEEP · ${nights.length} NIGHTS`,
    body: rows.map((row) => trimLine(row, CHART_TEXT_WIDTH)).join("\n"),
    footer: "Swipe details · Double back",
    chart: { kind: "sleep", targetMin: 420, nights: nights.map((n) => ({ date: clean(n.date), minutes: Number(n.asleep_min) || 0 })) },
  };
}

function previousDateKey(dateKey) {
  const d = new Date(`${dateKey}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function weekChartDays(context) {
  const summary = healthSummary(context);
  const log = workoutLog(context);
  const today = clean(summary.today) || clean(log.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return [];
  const nights = new Map(contextArray(summary.nights).map(safeObject).map((n) => [clean(n.date), Number(n.asleep_min) || 0]));
  const steps = new Map(contextArray(summary.activity_days).map(safeObject).map((d) => [clean(d.date), Number(d.steps) || 0]));
  const trained = new Set(contextArray(safeObject(summary.workouts).recent).map((w) => clean(safeObject(w).date)));
  if (clean(log.date) && Object.values(safeObject(log.exercises)).some((item) => contextArray(safeObject(item).sets).length)) trained.add(clean(log.date));
  const days = [];
  let date = today;
  for (let i = 0; i < 7; i += 1) {
    days.unshift({ date, sleepMin: nights.get(date) || 0, steps: steps.get(date) || 0, trained: trained.has(date) });
    date = previousDateKey(date);
  }
  return days;
}

function renderWeekChart(context, rec) {
  const days = weekChartDays(context);
  if (!days.length) return { status: `${rec}COCKPIT · WEEK`, body: "No health data yet\nImport it on the phone", footer: "Double back", chart: null };
  const avg = (key) => {
    const values = days.map((d) => d[key]).filter((v) => v > 0);
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  };
  return {
    status: `${rec}COCKPIT · WEEK`,
    // The renderer collapses runs of spaces, so no column alignment here.
    body: [
      "SLEEP (bars up)",
      `avg ${hm(avg("sleepMin"))}`,
      "STEPS (bars down)",
      `avg ${kSteps(avg("steps"))}`,
      `TRAINED ${days.filter((d) => d.trained).length}/7 (dots)`,
    ].join("\n"),
    footer: "Press refresh · Double back",
    chart: { kind: "week", days },
  };
}

function healthEmptyBody(summary) {
  const job = safeObject(summary.import);
  if (job.running) return `IMPORTING ${trimLine(clean(job.file) || "export", 40)}\n${Number(job.progress_mb) ? `${job.progress_mb} MB read so far` : "Starting…"}\n\nA full export takes a few minutes.`;
  if (clean(summary.status) === "offline") return "PC UNREACHABLE\n\nHealth data lives on the PC.\nIt appears here when Even Brain is running.";
  if (clean(summary.status) === "loading") return "Loading health data…";
  return "NO HEALTH DATA YET\niPhone: Health › photo › Export All Health Data\nSave export.zip to OneDrive in\nPersonalCommandCenter/07_Health/inbox\nThe phone app's Health tab shows how";
}

function renderHealth(state, context, rec) {
  const summary = healthSummary(context);
  if (state.route === "health_chart") return renderSleepChart(summary, rec);
  if (state.route === "health") {
    if (!healthHasData(summary)) return { status: `${rec}HEALTH ${productLabel("health")}`, body: healthEmptyBody(summary), footer: "Swipe apps · Double exit" };
    const coverage = safeObject(summary.coverage);
    const through = coverage.last_day ? ` · DATA TO ${healthDayLabel(coverage.last_day).toUpperCase()}` : "";
    return { status: `${rec}HEALTH ${productLabel("health")}${through}`, body: healthRootBody(summary), footer: "Swipe apps · Press details · Double exit" };
  }
  const pages = healthPages(summary);
  state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
  const page = pages[state.semanticPageIndex];
  const counter = `${state.semanticPageIndex + 1}/${pages.length}`;
  return {
    status: `${rec}${trimLine(page.title, 52 - counter.length - 3)} · ${counter}`,
    body: page.text,
    footer: state.semanticPageIndex === pages.length - 1 ? "Last page · Press first · Double back" : "Swipe page · Press next · Double back",
  };
}

function reduceHealth(inputState, gesture, delta, context) {
  let state = inputState;
  let effect = null;
  if (state.route === "health") {
    if (gesture === "tap") {
      const summary = healthSummary(context);
      // The chart comes first: it is the one view text cannot give.
      if (healthHasData(summary)) state = pushRoute(state, sleepChartNights(summary).filter((n) => n.asleep_min).length >= 2 ? "health_chart" : "health_pages");
      effect = { type: "health_refresh" };
    }
  } else if (state.route === "health_chart") {
    // Swipe down or Press continues into the text pages. The chart and the
    // pages REPLACE each other, so Double from either returns to the root.
    if (delta > 0 || gesture === "tap") state = normalizeState({ ...state, route: "health_pages", semanticPageIndex: 0 });
  } else if (state.route === "health_pages") {
    const pages = healthPages(healthSummary(context));
    const chartAvailable = sleepChartNights(healthSummary(context)).filter((n) => n.asleep_min).length >= 2;
    if (delta < 0 && state.semanticPageIndex === 0 && chartAvailable) state = normalizeState({ ...state, route: "health_chart", semanticPageIndex: 0 });
    else if (delta) movePage(state, pages.length, delta);
    else if (gesture === "tap") state.semanticPageIndex = state.semanticPageIndex >= pages.length - 1 ? 0 : state.semanticPageIndex + 1;
  }
  return { state, effect };
}

function renderState(inputState, inputContext = {}) {
  const state = normalizeState(inputState);
  const context = safeObject(inputContext);
  const rec = recordingPrefix(context);
  let status = `${rec}EVEN BRAIN`;
  let body = "";
  let footer = "Swipe move · Press open · Double back";
  let chart = null;

  if (state.route === "cockpit") {
    const meeting = nextMeeting(context);
    const day = meeting ? meetingDayLabel(meeting, context) : "";
    const daily = safeObject(safeObject(context.conversationsSummary || context.sumexamples).day);
    const weekly = safeObject(safeObject(context.conversationsSummary || context.sumexamples).week);
    status = `${rec}COCKPIT ${productLabel("cockpit")}${batteryLabel(context)}`;
    const health = summaryHealthLine(context);
    const summaryRows = health
      ? health
      : `TODAY  ${plural(Number(daily.total || 0), "conversation")}\nWEEK   ${Number(weekly.total || 0)} · ${plural(contextArray(weekly.projects).length, "group")}`;
    const bodyRow = cockpitBodyLine(context);
    const todoRowLine = todoLine(context);
    body = meeting
      ? `NEXT · ${day}\n${meetingTime(meeting)}  ${trimLine(meetingTitle(meeting), 43)}\n${summaryRows}`
      : `NEXT · NOT AVAILABLE\n${summaryRows}`;
    // What needs an answer today outranks the count of the week's chats; the
    // screen keeps its five lines.
    if (todoRowLine) body = !health && bodyRow && meeting ? body.replace(/\nWEEK .*$/, `\n${todoRowLine}`) : `${body}\n${todoRowLine}`;
    if (bodyRow) body = `${body}\n${bodyRow}`;
    footer = "Swipe apps · Press explore · Double exit";
  } else if (state.route === "cockpit_menu") {
    const meeting = nextMeeting(context);
    const sumexamples = safeObject(context.conversationsSummary || context.sumexamples);
    const daily = safeObject(sumexamples.day);
    const weekly = safeObject(sumexamples.week);
    const health = summaryHealth(context);
    const summarySuffix = health ? ` · ${SUMMARY_HEALTH_LABELS[health] || health.toUpperCase()}` : "";
    const sections = [
      { label: `Upcoming · ${meeting ? `${meetingDayLabel(meeting, context)} ${meetingTime(meeting)}` : "Not available"}` },
      { label: `Daily summary · ${Number(daily.total || 0)}${summarySuffix}` },
      { label: `Weekly summary · ${Number(weekly.total || 0)}${summarySuffix}` },
      { label: "Week chart · sleep, steps, training" },
      { label: `To do · ${todoLine(context).replace(/^TO DO\s+/, "") || "nothing due"}` },
    ];
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, sections.length - 1);
    status = `${rec}COCKPIT · EXPLORE`;
    body = visibleRows(sections, state.selectedItemIndex, (item) => item.label).join("\n");
    footer = "Swipe choose · Press open · Double back";
  } else if (state.route === "cockpit_chart") {
    ({ status, body, footer, chart } = renderWeekChart(context, rec));
  } else if (state.route === "todo_list") {
    const items = todoItems(context);
    const counts = safeObject(todoBoard(context).counts);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `${rec}TO DO · ${countLabel(state.selectedItemIndex, items.length)}${Number(counts.suggestions) ? ` · ${Number(counts.suggestions)} NEW` : ""}`;
    body = items.length ? visibleRows(items, state.selectedItemIndex, (item) => todoRow(item, context)).join("\n") : "Nothing to do and nothing suggested";
    footer = items.length ? "Swipe choose · Press open · Double back" : "Double back";
  } else if (state.route === "todo_detail") {
    const item = todoItem(state, context);
    if (!item) {
      status = `${rec}TO DO`;
      body = "This item is no longer on the list";
      footer = "Double back";
    } else {
      const pages = todoPages(item);
      state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
      const when = todoDateLabel(item, context);
      status = `${rec}${item.type === "suggestion" ? "SUGGESTED" : item.kind === "reminder" ? "REMINDER" : "TO DO"}${when ? ` · ${when}` : ""}${clean(item.priority) ? ` · ${clean(item.priority)}` : ""}${pages.length > 1 ? ` · ${state.semanticPageIndex + 1}/${pages.length}` : ""}`;
      body = pages[state.semanticPageIndex].join("\n");
      footer = pages.length > 1 ? "Press choose · Swipe pages · Double back" : "Press choose · Double back";
    }
  } else if (state.route === "todo_options") {
    const item = todoItem(state, context);
    const options = todoOptions(item);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, options.length - 1));
    status = `${rec}${item ? trimLine(item.title, 44) : "TO DO"}`;
    body = options.length ? visibleRows(options, state.selectedItemIndex, (option) => option.label).join("\n") : "This item is no longer on the list";
    footer = options.length ? "Swipe choose · Press confirm · Double back" : "Double back";
  } else if (state.route === "meeting_agenda") {
    const items = meetings(context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `${rec}COCKPIT · ${clean(context.meetingListLabel || "AGENDA").toUpperCase()} · ${countLabel(state.selectedItemIndex, items.length)}`;
    body = items.length ? visibleRows(items, state.selectedItemIndex, (item) => `${meetingTime(item)} ${trimLine(meetingTitle(item), 39)}`).join("\n") : "No meetings on this date";
    footer = items.length ? "Swipe choose · Press details · Double back" : "Double back";
  } else if (state.route === "meeting_detail") {
    const item = meetings(context)[clamp(state.selectedItemIndex, 0, Math.max(0, meetings(context).length - 1))] || {};
    const endTime = clean(item.end_time || item.endTime).slice(0, 5);
    const participants = item.participants_count ?? item.attendeeCount;
    const prepReady = item.prep_available ?? item.prepAvailable;
    status = `${rec}MEETING · DETAIL`;
    body = `${trimLine(meetingTitle(item), 54)}\n\n${meetingTime(item)}${endTime ? `–${endTime}` : ""}\n${participants != null ? `${participants} participants\n` : ""}Prep notes: ${prepReady ? "Ready" : "Not available"}`;
    footer = context.recording ? "Recording active · Double back" : "Press start · Double back";
  } else if (state.route === "meeting_reminder") {
    const meeting = safeObject(safeObject(context.today).nextMeeting);
    const pages = reminderPages(meeting);
    state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
    const startMs = Number(meeting.startMs);
    const minutes = Number.isFinite(startMs) ? Math.ceil((startMs - Number(context.nowMs || Date.now())) / 60000) : 0;
    status = `${rec}${minutes > 0 ? `IN ${minutes} MIN` : "STARTING"} · ${meetingTime(meeting)}${pages.length > 1 ? ` · ${state.semanticPageIndex + 1}/${pages.length}` : ""}`;
    body = pages[state.semanticPageIndex].join("\n");
    footer = mobileMeeting(context).id || context.recording
      ? (pages.length > 1 ? "Swipe pages · Double back" : "Double back")
      : (pages.length > 1 ? "Press record · Swipe pages · Double back" : "Press record · Double back");
  } else if (state.route === "summary_projects") {
    const projects = summaryProjects(state, context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, projects.length - 1));
    status = `${rec}${state.summaryPeriod === "week" ? "WEEKLY" : "DAILY"} SUMMARY · GROUPS`;
    body = projects.length
      ? visibleRows(projects, state.selectedItemIndex, (project) => `${trimLine(project.project || project.name || "Other", 34).toUpperCase()} ${Number(project.count || project.conversations?.length || 0)}`).join("\n")
      : (summaryHealthLine(context) || "No conversations in this period");
    footer = projects.length ? "Swipe choose · Press topics · Double back" : "Double back";
  } else if (state.route === "summary_topics") {
    const project = currentProject(state, context) || {};
    const topics = projectTopics(project);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, topics.length - 1));
    status = `${rec}${trimLine(project.project || project.name || "SUMMARY", 32).toUpperCase()} · ${countLabel(state.selectedItemIndex, topics.length)}`;
    // A topic whose digest has not been written yet is marked, so the wearer
    // knows before opening it that there is only a question behind it.
    body = topics.length
      ? visibleRows(topics, state.selectedItemIndex, (topic) => {
        const pending = !clean(safeObject(topic.digest).answered);
        return `${trimLine(topic.title || topic.name || topic.firstQuestion || "Topic", pending ? 45 : 48)}${pending ? " ·" : ""}`;
      }).join("\n")
      : "No topics in this group";
    footer = topics.length ? "Swipe choose · Press summary · Double back" : "Double back";
  } else if (state.route === "summary_detail") {
    const project = currentProject(state, context) || {};
    const topic = projectTopics(project)[clamp(state.selectedItemIndex, 0, Math.max(0, projectTopics(project).length - 1))] || {};
    const pages = summaryTopicPages(topic);
    state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
    status = `${rec}${trimLine(topic.title || "TOPIC", 34).toUpperCase()} · ${state.semanticPageIndex + 1}/${pages.length}`;
    body = pages[state.semanticPageIndex].text;
    const jump = nextSummarySection(pages, state.semanticPageIndex);
    footer = jump >= 0
      ? `Swipe pages · Press ${/^Q\b/.test(pages[jump].label) ? "next question" : "considerations"} · Double back`
      : (pages.length > 1 ? "Swipe pages · Double back" : "Double back");
  } else if (state.route === "search") {
    status = `${rec}SEARCH ${productLabel("search")} · ${state.searchStatus.toUpperCase()}`;
    // Reading your own words back is the whole point of the listening screen:
    // it is the only confidence you get before committing the query.
    const spoken = clean(state.lastSearchPartial);
    // The live window is a WINDOW, not a truncation: `lastSearchPartial` keeps
    // the complete hypothesis and the final query is built from the audio, not
    // from this. But a bare tail slice made it look as though Search had stopped
    // listening halfway through a long question — the earlier words simply
    // vanished with nothing to say they still existed. The leading ellipsis is
    // that missing signal.
    const spokenAll = spoken ? wrapHudLine(spoken, 52) : [];
    const spokenLines = spokenAll.length
      ? (spokenAll.length > 3 ? ["…", ...spokenAll.slice(-3)] : spokenAll).join("\n")
      : "";
    const messages = {
      // "Microphone off" said the same thing as "Press to speak" and as the
      // footer. One instruction is enough.
      idle: "ASK EVEN BRAIN\n\nPress to speak",
      starting: "Listening…\n\nStart speaking",
      // The header already says LISTENING. Repeating it in the body costs a
      // line and buys nothing; the words themselves are the content.
      listening: spoken ? spokenLines : "Speak now\n\nPress when done",
      stopping: spoken ? spokenLines : "Stopping microphone…",
      transcribing: spoken ? `${spokenLines}\n\nWriting it down…` : "Converting speech to text…",
      // The heard query is confirmation that Search understood the whole
      // question; clipping it to one line was the moment the wearer lost that
      // confidence. Three lines of it, and the complete text stays reachable
      // under Details once the answer lands.
      searching: state.lastSearchQuestion
        ? `HEARD\n${wrapHudLine(state.lastSearchQuestion, 52).slice(0, 3).join("\n")}${wrapHudLine(state.lastSearchQuestion, 52).length > 3 ? "…" : ""}\n\nSearching…`
        : "Searching your knowledge…",
      error: `${clean(state.lastSearchError || "Search unavailable")}\n\nPress to ask again`,
    };
    if (state.searchStatus === "response") {
      const pages = answerPages(state);
      state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
      const multi = pages.length > 1;
      // The page count belongs in the status line: the wearer has to be able to
      // see that there IS more before deciding whether to keep reading. Showing
      // page one with no indicator is what made a long answer look truncated.
      status = `${rec}SEARCH ${productLabel("search")} · ANSWER${multi ? ` ${state.semanticPageIndex + 1}/${pages.length}` : ""}`;
      // The answer leads; the provenance is a single trailing word, not a
      // banner above the thing the user asked for. On a paged answer the source
      // line moves to the last page so it never steals a line of the answer.
      const last = state.semanticPageIndex === pages.length - 1;
      // One word on the last page when this ground has been covered before.
      // Enough to make the wearer press Details; not enough to compete with
      // the answer they asked for.
      const priorAsks = contextArray(state.lastSearchRelated).length;
      const provenance = `· ${searchSourceLabel(state.lastSearchSourceType)}${priorAsks ? ` · ASKED BEFORE ${priorAsks}` : ""}`;
      body = `${pages[state.semanticPageIndex]}${last ? `\n\n${provenance}` : ""}`;
      // Double used to fall through to exit_app here, so an answer on screen
      // was a dead end: there was no gesture left that started a second query.
      footer = multi
        ? "Swipe pages · Press details · Double ask again"
        : "Press details · Double ask again · Swipe apps";
    } else {
      body = messages[state.searchStatus] || messages.idle;
      footer = ["starting", "listening", "stopping", "transcribing", "searching"].includes(state.searchStatus) ? "Press stop · Swipe cancel/switch · Double cancel" : "Swipe apps · Press start · Double exit";
    }
  } else if (state.route === "search_detail") {
    const details = searchDetailPages(state);
    state.semanticPageIndex = clamp(state.semanticPageIndex, 0, details.length - 1);
    status = `${rec}SEARCH · DETAILS · ${state.semanticPageIndex + 1}/${details.length}`;
    body = details[state.semanticPageIndex];
    footer = state.semanticPageIndex === details.length - 1 ? "Press full answer on phone · Double back" : "Swipe pages · Double back";
  } else if (state.route === "workout") {
    const items = workouts(context);
    const today = safeObject(context.todayWorkout);
    status = `${rec}WORKOUT ${productLabel("workout")}`;
    // One row per workout with its focus: "T1 Quadríceps + panturrilha" says
    // which day is which, "Treino 1 · Treino 2" said nothing.
    if (items.length) {
      const header = today.name
        ? `TODAY · ${trimLine(workoutRowLabel(today, -1), 44)}`
        : (items.length <= 5 ? plural(items.length, "WORKOUT").toUpperCase() : "");
      const room = 6 - (header ? 1 : 0);
      const rows = items.map((item, index) => trimLine(workoutRowLabel(item, index), 52));
      const shown = rows.length > room ? [...rows.slice(0, room - 1), `+${rows.length - room + 1} more · Press to choose`] : rows;
      body = [header, ...shown].filter(Boolean).join("\n");
    } else {
      body = "WORKOUTS NOT AVAILABLE\n\nReconnect to refresh your plan";
    }
    footer = "Swipe apps · Press choose · Double exit";
  } else if (state.route === "workout_list") {
    const items = workouts(context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `${rec}WORKOUT · CHOOSE · ${countLabel(state.selectedItemIndex, items.length)}`;
    body = items.length ? visibleRows(items, state.selectedItemIndex, (workout, index) => trimLine(workoutRowLabel(workout, index), 48)).join("\n") : "Workouts unavailable";
    footer = items.length ? "Swipe choose · Press open · Double back" : "Double back";
  } else if (state.route === "exercises") {
    const workout = currentWorkout(state, context) || {};
    const items = exercises(state, context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `${rec}${trimLine(workout.name || workout.code || "WORKOUT", 34).toUpperCase()} · ${countLabel(state.selectedItemIndex, items.length)}`;
    body = items.length ? visibleRows(items, state.selectedItemIndex, (exercise, index) => `${index + 1} ${trimLine(exercise.name || "Exercise", 43)}`).join("\n") : "No exercises available";
    footer = items.length ? "Swipe choose · Press details · Double back" : "Double back";
  } else if (state.route === "exercise_detail") {
    const items = exercises(state, context);
    const at = Math.max(0, items.findIndex((item, index) => exerciseKey(item, index) === state.exerciseId));
    const exercise = currentExercise(state, context) || {};
    status = `${rec}${at + 1}/${items.length || 1} · ${trimLine(exercise.name || "EXERCISE", 44).toUpperCase()}`;
    body = exerciseDetailBody(exercise, exerciseProgress(state, context, exercise));
    footer = items.length > 1 ? "Press set done · Swipe next exercise · Double back" : "Press set done · Double back";
  } else if (READER_ROUTES.includes(state.route)) {
    ({ status, body, footer } = renderReader(state, context, rec));
  } else if (HEALTH_ROUTES.includes(state.route)) {
    ({ status, body, footer, chart = null } = renderHealth(state, context, rec));
  } else if (state.route === "mobile_meetings") {
    const active = mobileMeeting(context);
    const recent = contextArray(context.mobileMeetingRecent);
    if (active.id) {
      const hint = currentMobileHint(active, context);
      const displayMode = context.mobileMeetingDisplayMode === "wide" ? "wide" : "focus";
      const prep = clean(active.prepNotes) ? "PREP ✓" : "PREP —";
      // Conversation may now answer from the model's own knowledge, so while
      // an answer is on screen the wearer must be able to tell that apart from
      // one grounded in their Prep Notes, Vault or a looked-up fact: they may
      // be about to read it out loud. The router already decides this, the
      // status line just stops hiding it, and it costs no body line.
      const provenance = hint ? hintSourceLabel(hint) : "";
      const paused = ["PAUSED", "PAUSING"].includes(active.phase) || active.status === "paused";
      // A session the engine has stopped confirming is NOT a recording session,
      // and must never be drawn as one. The wearer used to see a timer climbing
      // past a hundred hours on a meeting that no longer existed anywhere but
      // in this client's memory.
      const unconfirmed = active.stateUnconfirmed === true;
      const prefix = unconfirmed
        ? "NO LINK · "
        : (["PAUSED", "PAUSING"].includes(active.phase) ? `${active.phase} · ` : (active.phase === "STOPPING" ? "SAVING · " : ""));
      status = `${prefix}${mobileModeBadge(active)} · ${mobileLanguageLabel(active)} · ${provenance || prep}`;
      // One owner for the body region, one composition rule. Copilot keeps
      // priority; the transcript fills whatever is left, and only when the user
      // has turned it on. "Copilot ready" is a transient in the footer now, not
      // the standing background of the whole meeting.
      const width = displayMode === "focus" ? FOCUS_WIDTH_CHARS : WIDE_WIDTH_CHARS;
      const showTranscript = transcriptVisible(context);
      // The whole answer, not the first screenful of it. Page one is the same
      // glance it always was; the pages after it are what used to be discarded
      // at the six-line cap.
      const pages = hint ? hintPages(hint, displayMode) : [];
      const answerPaged = pages.length > 1 && !showTranscript;
      if (answerPaged) state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
      else state.semanticPageIndex = 0;
      const hintLines = pages.length ? pages[answerPaged ? state.semanticPageIndex : 0] : [];
      const maxRows = 6;
      let rows;
      if (hintLines.length && showTranscript) {
        rows = hintLines.slice(0, displayMode === "focus" ? 3 : 4);
        const room = maxRows - rows.length - 1;
        if (room > 0) rows = [...rows, "· · ·", ...liveTranscriptLines(active, width, room, context)];
      } else if (hintLines.length) {
        rows = hintLines;
      } else if (showTranscript) {
        rows = liveTranscriptLines(active, width, maxRows, context);
      } else {
        rows = unconfirmed
          ? ["NO LINK TO EVEN BRAIN", "This meeting cannot be confirmed", "Press actions to finish it"]
          : (paused ? ["PAUSED", "Nothing is being captured"] : ["Listening", "Answer Assistant is on standby"]);
      }
      body = rows.join("\n");
      // The page counter goes in the status line, never in the body: Focus's
      // whole value is that the body is nothing but the answer, centred.
      if (answerPaged) status = `${status} · ${state.semanticPageIndex + 1}/${pages.length}`;
      // TRANSCRIPT ON/OFF is standing state the wearer just changed and needs
      // confirmed; it stays whatever else the footer has to say. Only "Press
      // actions" gives way to the paging hint, because Press means the same
      // thing on every screen while swipe-to-page is new here.
      // A newer answer waits instead of replacing this one. Say so, and say
      // how to reach it, on the page from which a swipe does reach it.
      const waiting = hint ? pendingMobileHint(active) : null;
      const lastPage = !answerPaged || state.semanticPageIndex === pages.length - 1;
      footer = waiting
        ? `NEXT · ${trimLine(clean(waiting.question) || clean(waiting.answer), 22)} · ${lastPage ? "Swipe down to show" : "Swipe pages"}`
        : answerPaged
        ? `${displayMode.toUpperCase()} · TRANSCRIPT ${showTranscript ? "ON" : "OFF"} · Swipe pages · Double exit`
        : `${displayMode.toUpperCase()} · TRANSCRIPT ${showTranscript ? "ON" : "OFF"} · Press actions · Double exit`;
    } else if (context.mobileMeetingStarting) {
      // A press that reaches the engine over a slow link must still show that
      // something happened. Silence here reads as a dead button.
      status = `MEETINGS ${productLabel("mobile_meetings")} · STARTING`;
      body = `STARTING ${mobileStartModeLabel(context).toUpperCase()}…\nAsking the mobile engine\nAUDIO · G2 GLASSES`;
      footer = "Double cancel";
    } else if (clean(context.mobileMeetingError)) {
      status = `MEETINGS ${productLabel("mobile_meetings")} · NOT STARTED`;
      body = `COULD NOT START\n${trimLine(clean(context.mobileMeetingError), 52)}\nPress to try again`;
      footer = "Press retry · Swipe apps · Double exit";
    } else {
      const next = nextMeeting(context);
      status = `MEETINGS ${productLabel("mobile_meetings")} · ${mobileMeetingStatus(active, context)}`;
      body = next
        ? `NEXT · ${meetingDayLabel(next, context)} ${meetingTime(next)}\n${trimLine(meetingTitle(next), 48)}\n\n${plural(recent.length, "saved meeting")}`
        : `NO ACTIVE MEETING\n\nPress to start one\n${plural(recent.length, "saved meeting")}`;
      footer = "Swipe apps · Press open · Double exit";
    }
  } else if (state.route === "mobile_meeting_actions") {
    const actions = mobileStartActions(context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, actions.length - 1);
    status = "MEETINGS · ACTIONS";
    body = visibleRows(actions, state.selectedItemIndex, (item) => item.label).join("\n");
    footer = "Swipe choose · Press open · Double back";
  } else if (state.route === "mobile_meeting_menu") {
    const active = mobileMeeting(context);
    const labels = meetingMenuItems(context).map((item) => item.label);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, labels.length - 1);
    status = `${mobileModeBadge(active)} · ${mobileLanguageLabel(active)} · ACTIONS ${state.selectedItemIndex + 1}/${labels.length}`;
    body = visibleRows(labels, state.selectedItemIndex, (item) => item).join("\n");
    footer = "Swipe choose · Press open · Double back";
  } else if (state.route === "mobile_meeting_transcript") {
    const active = mobileMeeting(context); const items = mobileTranscript(active);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    const selected = items[state.selectedItemIndex] || null;
    status = `TRANSCRIPT · ${countLabel(state.selectedItemIndex, items.length)}`;
    const isLatest = state.selectedItemIndex >= items.length - 1;
    const partial = isLatest && clean(active.activePartial) ? `\n${clean(active.activePartial)}` : "";
    body = selected ? `${mobileMeetingElapsed(selected)}\n${clean(selected.text)}${partial}` : `No final transcript yet${clean(active.activePartial) ? `\n\n${clean(active.activePartial)}` : ""}`;
    footer = "Swipe history · Double return live";
  } else if (state.route === "mobile_meeting_copilot") {
    // The answer list. Titles only, newest first — you scan it, you do not read
    // it. Pressing one opens the full answer.
    const active = mobileMeeting(context);
    const items = answerHistory(context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `${mobileModeBadge(active)} · ANSWERS · ${countLabel(state.selectedItemIndex, items.length)}`;
    body = items.length
      ? visibleRows(items, state.selectedItemIndex, (item, index) => answerTitle(item, index)).join("\n")
      : "No answers yet\n\nAsk for one from Actions";
    footer = items.length ? "Swipe choose · Press open · Double back" : "Double back";
  } else if (state.route === "mobile_meeting_answer") {
    const items = answerHistory(context);
    const item = items[clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1))] || null;
    const pages = answerDetailPages(item);
    state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
    const source = item ? hintSourceLabel(item) : "";
    status = `${trimLine(answerTitle(item, state.selectedItemIndex), 34).toUpperCase()}${source ? ` · ${source}` : ""}`;
    body = pages[state.semanticPageIndex];
    footer = pages.length > 1 ? "Swipe pages · Double back" : "Double back";
  } else if (state.route === "mobile_meeting_prep") {
    const active = mobileMeeting(context); const pages = prepNotePages(active.prepNotes);
    state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
    status = `PREP · ${state.semanticPageIndex + 1}/${pages.length}`;
    body = pages[state.semanticPageIndex].join("\n"); footer = "Swipe sections · Double return live";
  } else if (state.route === "mobile_meeting_info") {
    const active = mobileMeeting(context);
    status = `MEETING · INFO · ${mobileMeetingStatus(active, context)}`;
    body = `MOBILE/G2 ENGINE\n${clean(active.audio?.source || "G2 glasses")} · 16 kHz PCM\nSTT · ${clean(active.stt?.provider || "waiting")} ${clean(active.stt?.model)}\nHTTP meeting state · independent`;
    footer = "Double back";
  } else if (state.route === "mobile_meeting_controls") {
    const active = mobileMeeting(context);
    const controls = meetingMoreItems(context).map((item) => item.label);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, controls.length - 1);
    status = `${mobileModeBadge(active)} · SETTINGS ${state.selectedItemIndex + 1}/${controls.length}`;
    body = visibleRows(controls, state.selectedItemIndex, (item) => item).join("\n"); footer = "Swipe choose · Press action · Double back";
  } else if (state.route === "mobile_meeting_mode") {
    const active = mobileMeeting(context); const current = mobileMeetingMode(active);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, MOBILE_MODE_ORDER.length - 1);
    status = `MEETING · MODE · ${MOBILE_MODE_BADGES[current]}`;
    body = visibleRows(MOBILE_MODE_ORDER, state.selectedItemIndex, (mode) => `${mode === current ? "✓" : "·"} ${MOBILE_MODE_NAMES[mode]}`).join("\n");
    footer = "Swipe choose · Press apply · Double back";
  } else if (state.route === "mobile_meeting_finish_confirm") {
    status = "FINISH MOBILE MEETING?"; body = "Save transcript and end this mobile/G2 session?\n\nHTTP Meetings will not be affected."; footer = "Press confirm · Double cancel";
  } else if (state.route === "mobile_meeting_history") {
    const items = contextArray(context.mobileMeetingRecent);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `MOBILE HISTORY · ${countLabel(state.selectedItemIndex, items.length)}`;
    body = items.length ? visibleRows(items, state.selectedItemIndex, (item) => `${trimLine(item.title || "Meeting", 40)} · ${mobileMeetingElapsed(item)}`).join("\n") : "No saved mobile meetings";
    footer = "Swipe history · Double back";
  } else if (state.route === "system") {
    const services = systemServices(context);
    const overall = clean(safeObject(context.systemHealth).status || (services.some((item) => item.state === "attention") ? "Needs attention" : "Healthy"));
    const unhealthy = servicesNeedingAttention(services);
    status = `${rec}SYSTEM ${productLabel("system")} · ${overall.toUpperCase()}`;
    // Naming what is broken beats counting it. "2 SERVICES NEED ATTENTION" made
    // the wearer walk two more screens to learn which two, every single time.
    body = unhealthy.length
      ? [
        `${unhealthy.length} NEED${unhealthy.length === 1 ? "S" : ""} ATTENTION`,
        ...unhealthy.slice(0, 3).map((service) => `${trimLine(service.label || service.id || "Service", 18)}  ${trimLine(clean(service.reason || service.detail) || "unknown", 31)}`),
      ].join("\n")
      : `ALL SERVICES READY\n${services.slice(0, 3).map((service) => `${trimLine(service.label || service.id || "Service", 22)}  ${trimLine(freshness(service), 27)}`).join("\n")}`;
    footer = "Swipe apps · Press services · Double exit";
  } else if (state.route === "system_list") {
    const services = systemServices(context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, services.length - 1));
    const overall = clean(safeObject(context.systemHealth).status || (services.some((item) => item.state === "attention") ? "Needs attention" : "Healthy"));
    status = `${rec}SYSTEM · SERVICES · ${overall.toUpperCase()}`;
    // The list is for triage, so each row carries the reason rather than a
    // freshness label that says nothing about why a service is unhappy.
    body = services.length
      ? visibleRows(services, state.selectedItemIndex, (service) => {
        const unhealthy = ["attention", "error", "degraded", "offline"].includes(clean(service.state).toLowerCase());
        const right = unhealthy ? clean(service.reason || service.detail) : (clean(service.state).toLowerCase() === "not_configured" ? "not set up" : freshness(service));
        return `${trimLine(service.label || service.id || "Service", 24)}  ${trimLine(right || "unknown", 25)}`;
      }).join("\n")
      : "Status unavailable";
    footer = services.length ? "Swipe services · Press details · Double back" : "Double back";
  } else if (state.route === "service_detail") {
    const service = currentService(state, context) || {};
    status = `${rec}${trimLine(service.label || service.id || "SERVICE", 34).toUpperCase()} · ${serviceStateLabel(service)}`;
    // WHY, then WHAT TO DO. A state word on its own told the wearer a service
    // was unhappy and left them to work out which one of five things it meant.
    const reason = clean(service.reason || service.detail) || "Status unavailable";
    const remedy = clean(service.remedy);
    const rows = [...wrapHudLine(reason, 52).slice(0, 2)];
    if (service.freshness) rows.push(clean(service.freshness));
    if (remedy) rows.push("", `→ ${trimLine(remedy, 50)}`);
    else if (!service.lastError && service.state === "connected") rows.push("", "No current errors");
    body = rows.join("\n");
    footer = service.action ? "Press action on phone · Double back" : "Double back";
  }

  // One transient at a time, in the footer, where it cannot cover the body.
  const transient = activeTransient(context);
  if (transient) footer = transient.text;
  // The body container is the only one that captures touch input. Handing it an
  // empty string is how the touchpad went dead mid-meeting.
  if (!clean(body)) body = BODY_NEVER_EMPTY;
  return { state, status, body, footer, chart };
}

function renderG2Display(inputState, context = {}) {
  const rendered = renderState(inputState, context);
  const header = clampHudContent(3, rendered.status);
  const body = clampHudContent(1, rendered.body);
  const footer = clampHudContent(2, rendered.footer.replace(/\s*\n\s*/g, " · "));
  // Focus is only the live-meeting Copilot surface: menus and lists always use
  // the full-width body so their rows stay scannable.
  const focus = rendered.state.route === "mobile_meetings" && Boolean(mobileMeeting(context).id) && context.mobileMeetingDisplayMode !== "wide";
  // The elapsed clock lives in the top-right corner for the whole recording,
  // in every mode and on every meeting screen, so it is always in the same
  // place. It is its own container because the firmware has no way to
  // right-align text inside one.
  const meeting = mobileMeeting(context);
  const recording = Boolean(meeting.id) && !["COMPLETED", "STOPPING"].includes(clean(meeting.phase));
  const timerText = recording ? mobileMeetingElapsed(meeting) : "";
  const containers = focus ? { 1: body } : { 1: body, 2: footer, 3: header };
  if (recording) containers[TIMER_LAYOUT.id] = timerText;
  // A chart screen: narrow text column on the left, the image on the right.
  // The key changes only when what is drawn changes, so the phone sends the
  // image once per change, never on every repaint.
  const chartSpec = !focus && rendered.chart ? rendered.chart : null;
  const chart = chartSpec ? { spec: chartSpec, key: `${chartSpec.kind}:${JSON.stringify(chartSpec)}`, container: { ...CHART_IMAGE_LAYOUT } } : null;
  return {
    canvas: G2_CANVAS,
    palette: G2_PALETTE,
    colorRoles: G2_COLOR_ROLES,
    containerContract: G2_CONTAINERS,
    header,
    body,
    footer,
    timer: timerText,
    presentationMode: focus ? "focus" : "wide",
    // In Focus the status bar and footer are not drawn at all: the request is a
    // single centred hint with almost no surrounding chrome, and every pixel of
    // label is eye movement away from it.
    chart,
    layout: {
      mode: focus ? "focus" : (chart ? "chart" : "wide"),
      body: focus ? focusBodyLayout(body.split("\n")) : (chart ? { ...CHART_TEXT_LAYOUT } : { ...WIDE_BODY_LAYOUT }),
      image: chart ? { ...CHART_IMAGE_LAYOUT } : null,
      showStatus: !focus,
      showFooter: !focus,
      // The status bar yields the corner rather than sitting underneath the
      // clock: overlapping containers are what put text on top of itself before.
      status: { x: G2_CONTAINERS.status.x, y: G2_CONTAINERS.status.y, width: recording ? STATUS_WITH_TIMER_WIDTH : G2_CONTAINERS.status.width, height: G2_CONTAINERS.status.height },
      timer: recording ? { ...TIMER_LAYOUT } : null,
    },
    containers,
    overflow: { header: rendered.status.length > G2_CONTRACT.limits.status, body: rendered.body.length > G2_CONTRACT.limits.body, footer: rendered.footer.length > G2_CONTRACT.limits.footer },
    page: {
      id: PAGE_IDS[rendered.state.activePage],
      index: rendered.state.activePage,
      title: PAGE_TITLES[rendered.state.activePage],
      route: rendered.state.route,
      selectedItemIndex: rendered.state.selectedItemIndex,
      sectionIndex: rendered.state.sectionIndex,
      semanticPageIndex: rendered.state.semanticPageIndex,
      summaryPeriod: rendered.state.summaryPeriod,
      projectId: rendered.state.projectId,
      workoutCode: rendered.state.workoutCode,
      exerciseId: rendered.state.exerciseId,
      serviceId: rendered.state.serviceId,
      readerItemId: rendered.state.readerItemId,
      todoId: rendered.state.todoId,
      readerKind: rendered.state.readerKind,
      history: rendered.state.history,
      menuOpen: rendered.state.menuOpen,
      workoutSubMenu: rendered.state.workoutSubMenu,
      workoutProfileSelected: rendered.state.workoutProfileSelected,
      searchStatus: rendered.state.searchStatus,
      searchRequestId: rendered.state.searchRequestId,
      voiceSearchListening: rendered.state.voiceSearchListening,
      revision: rendered.state.revision,
    },
    rendered_at: new Date().toISOString(),
  };
}

function moveIndex(state, total, delta) {
  state.selectedItemIndex = clamp(state.selectedItemIndex + delta, 0, Math.max(0, total - 1));
}
function movePage(state, total, delta) {
  state.semanticPageIndex = clamp(state.semanticPageIndex + delta, 0, Math.max(0, total - 1));
}

function reduceGesture(inputState, gestureInput, inputContext = {}) {
  let state = normalizeState(inputState);
  const context = safeObject(inputContext);
  const gesture = normalizeGesture(gestureInput);
  let effect = null;
  if (gesture === "other") return { state, effect, gesture };
  state = normalizeState({ ...state, revision: state.revision + 1, lastGesture: gesture });
  const delta = gesture === "scroll_down" ? 1 : (gesture === "scroll_up" ? -1 : 0);

  if (gesture === "double") {
    // Cancelling a start that is still in flight must not also exit the app.
    if (state.route === "mobile_meetings" && context.mobileMeetingStarting) {
      return { state: normalizeState(state), effect: { type: "mobile_meeting_start_cancel" }, gesture };
    }
    if (state.route === "search" && !["idle", "response", "error"].includes(state.searchStatus)) {
      state.searchStatus = "idle";
      state.voiceSearchListening = false;
      state.semanticPageIndex = 0;
      effect = { type: "voice_cancel", requestId: state.searchRequestId };
    } else if (state.route === "search" && ["response", "error"].includes(state.searchStatus)) {
      // Clearing the answer is what returns Search to a state that can ask
      // again. Only once it is already clear does Double mean "leave".
      state = normalizeState({ ...state, searchStatus: "idle", voiceSearchListening: false, semanticPageIndex: 0, lastSearchAnswer: "", lastSearchShortAnswer: "", lastSearchQuestion: "", lastSearchSources: [], lastSearchRelated: [], lastSearchSourceType: "", lastSearchError: "" });
      effect = { type: "search_reset", requestId: state.searchRequestId };
    } else if (isProductRoot(state.route)) effect = { type: "exit_app", mode: 1 };
    else state = goBack(state);
    return { state: normalizeState(state), effect, gesture };
  }

  // A multi-page answer owns the swipe: reading the rest of it is the only
  // thing the wearer can want here, and switching product would throw the
  // answer away. A one-page answer has nothing to page, so swipe keeps its
  // usual meaning and the footer says which of the two is in force.
  const pagingAnswer = state.route === "search"
    && state.searchStatus === "response"
    && delta
    && answerPages(state).length > 1;

  // The same rule during a meeting: while a multi-page Copilot answer is on
  // screen, swipe reads it. Reading the answer is the reason the wearer is
  // looking at the glasses at all, and Focus used to throw everything past the
  // sixth line away rather than let them reach it.
  const meetingHintPages = (state.route === "mobile_meetings" && delta && mobileMeeting(context).id && !transcriptVisible(context))
    ? hintPages(currentMobileHint(mobileMeeting(context), context), clean(context.mobileMeetingDisplayMode) === "wide" ? "wide" : "focus")
    : [];
  const pagingHint = meetingHintPages.length > 1;
  // Past the last page there is one more thing to read: the answer that waits.
  const toNextHint = state.route === "mobile_meetings" && delta > 0
    && Boolean(currentMobileHint(mobileMeeting(context), context))
    && Boolean(pendingMobileHint(mobileMeeting(context)))
    && (!pagingHint || state.semanticPageIndex >= meetingHintPages.length - 1);

  if (pagingAnswer) {
    movePage(state, answerPages(state).length, delta);
  } else if (toNextHint) {
    state = normalizeState({ ...state, semanticPageIndex: 0 });
    effect = { type: "mobile_meeting_command", action: "next_hint" };
  } else if (pagingHint) {
    movePage(state, meetingHintPages.length, delta);
  } else if (isProductRoot(state.route) && delta) {
    const cancellingVoice = state.route === "search" && !["idle", "response", "error"].includes(state.searchStatus);
    const requestId = state.searchRequestId;
    state = switchProduct(state, delta);
    if (cancellingVoice) effect = { type: "voice_cancel", requestId };
  } else if (state.route === "cockpit") {
    if (gesture === "tap") state = pushRoute(state, "cockpit_menu");
  } else if (state.route === "cockpit_menu") {
    if (delta) moveIndex(state, 5, delta);
    else if (gesture === "tap") {
      if (state.selectedItemIndex === 0 && meetings(context).length) state = pushRoute(state, "meeting_agenda");
      else if (state.selectedItemIndex >= 4) {
        state = pushRoute(state, "todo_list");
        effect = { type: "todo_refresh" };
      }
      else if (state.selectedItemIndex === 3) {
        state = pushRoute(state, "cockpit_chart");
        effect = { type: "health_refresh" };
      } else if (state.selectedItemIndex > 0) {
        const summaryPeriod = state.selectedItemIndex === 1 ? "day" : "week";
        if (summaryProjects({ ...state, summaryPeriod }, context).length) state = pushRoute(state, "summary_projects", { summaryPeriod });
      }
    }
  } else if (state.route === "cockpit_chart") {
    if (gesture === "tap") effect = { type: "health_refresh" };
  } else if (state.route === "todo_list") {
    const items = todoItems(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) state = pushRoute(state, "todo_detail", { todoId: clean(items[clamp(state.selectedItemIndex, 0, items.length - 1)].id) });
  } else if (state.route === "todo_detail") {
    const item = todoItem(state, context);
    if (item && delta) movePage(state, todoPages(item).length, delta);
    else if (item && gesture === "tap") state = pushRoute(state, "todo_options");
  } else if (state.route === "todo_options") {
    const item = todoItem(state, context);
    const options = todoOptions(item);
    if (delta) moveIndex(state, options.length, delta);
    else if (gesture === "tap" && options.length) {
      const option = options[clamp(state.selectedItemIndex, 0, options.length - 1)];
      effect = { type: "todo_decide", id: clean(item.id), itemType: clean(item.type), decision: option.decision, title: clean(item.title) };
      // Back to the list, past the detail of an item that is now settled.
      while (state.route !== "todo_list" && state.history.length) state = goBack(state);
    }
  } else if (state.route === "meeting_agenda") {
    if (delta) moveIndex(state, meetings(context).length, delta);
    else if (gesture === "tap" && meetings(context).length) state = pushRoute(state, "meeting_detail", { selectedItemIndex: state.selectedItemIndex });
  } else if (state.route === "meeting_detail") {
    if (gesture === "tap" && !mobileMeeting(context).id) effect = { type: "mobile_meeting_start", calendarEvent: meetings(context)[state.selectedItemIndex] || nextMeeting(context) };
  } else if (state.route === "meeting_reminder") {
    if (delta) movePage(state, reminderPages(safeObject(safeObject(context.today).nextMeeting)).length, delta);
    else if (gesture === "tap" && !mobileMeeting(context).id && !context.recording && !context.mobileMeetingStarting) {
      // The recap the wearer just read becomes the meeting's prep notes, so it
      // is one press away (Actions › Prep) for the whole meeting.
      const recap = contextArray(safeObject(safeObject(safeObject(context.today).nextMeeting).recap).lines);
      effect = { type: "mobile_meeting_start", calendarEvent: nextMeeting(context), ...(recap.length ? { prepNotes: recap.map((line) => `- ${clean(line)}`).join("\n") } : {}) };
    }
  } else if (state.route === "summary_projects") {
    const projects = summaryProjects(state, context);
    if (delta) moveIndex(state, projects.length, delta);
    else if (gesture === "tap" && projects.length) {
      // The index has to be clamped BEFORE it is used, both to index the array
      // and to build the fallback key. The list length changes underneath the
      // selection whenever the data refreshes — a project can disappear, and
      // System's list literally grows and shrinks as optional integrations come
      // and go — and an out-of-range Press used to throw inside the event
      // handler, which on the glasses looks exactly like the touchpad dying.
      const at = clamp(state.selectedItemIndex, 0, projects.length - 1);
      state = pushRoute(state, "summary_topics", { projectId: projectKey(projects[at], at) });
    }
  } else if (state.route === "summary_topics") {
    const topics = projectTopics(currentProject(state, context));
    if (delta) moveIndex(state, topics.length, delta);
    else if (gesture === "tap" && topics.length) state = pushRoute(state, "summary_detail", { selectedItemIndex: state.selectedItemIndex });
  } else if (state.route === "summary_detail") {
    // Was hardcoded to 2, which was exactly right for "question, then summary"
    // and exactly wrong once a conversation became Asked + Answer + N
    // considerations: every page past the second was unreachable.
    const project = currentProject(state, context) || {};
    const topics = projectTopics(project);
    const topic = topics[clamp(state.selectedItemIndex, 0, Math.max(0, topics.length - 1))] || {};
    const pages = summaryTopicPages(topic);
    if (delta) movePage(state, pages.length, delta);
    else if (gesture === "tap") {
      const at = nextSummarySection(pages, clamp(state.semanticPageIndex, 0, pages.length - 1));
      if (at >= 0) state.semanticPageIndex = at;
    }
  } else if (state.route === "search") {
    if (gesture === "tap") {
      if (["idle", "error"].includes(state.searchStatus)) {
        state.searchRequestId += 1;
        state.searchStatus = "starting";
        state.voiceSearchListening = true;
        state.lastSearchError = "";
        effect = { type: "voice_start", requestId: state.searchRequestId };
      } else if (["starting", "listening"].includes(state.searchStatus)) {
        state.searchStatus = "stopping";
        state.voiceSearchListening = false;
        effect = { type: "voice_send", requestId: state.searchRequestId };
      } else if (state.searchStatus === "response") state = pushRoute(state, "search_detail");
    }
  } else if (state.route === "search_detail") {
    const total = searchDetailPages(state).length;
    if (delta) movePage(state, total, delta);
    else if (gesture === "tap" && state.semanticPageIndex === total - 1) effect = { type: "open_phone_answer" };
  } else if (state.route === "workout") {
    if (gesture === "tap" && workouts(context).length) state = pushRoute(state, "workout_list");
  } else if (state.route === "workout_list") {
    const items = workouts(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) { const at = clamp(state.selectedItemIndex, 0, items.length - 1); state = pushRoute(state, "exercises", { workoutCode: workoutKey(items[at], at) }); }
  } else if (state.route === "exercises") {
    const items = exercises(state, context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) { const at = clamp(state.selectedItemIndex, 0, items.length - 1); state = pushRoute(state, "exercise_detail", { exerciseId: exerciseKey(items[at], at) }); }
  } else if (state.route === "exercise_detail") {
    // In the gym the next thing after one exercise is the next exercise, not
    // the list: swipe walks the workout, and Double returns to the list on the
    // exercise you reached.
    const items = exercises(state, context);
    if (delta && items.length) {
      const current = Math.max(0, items.findIndex((item, index) => exerciseKey(item, index) === state.exerciseId));
      const next = clamp(current + delta, 0, items.length - 1);
      state.exerciseId = exerciseKey(items[next], next);
      const parent = state.history[state.history.length - 1];
      if (parent && parent.route === "exercises") parent.selectedItemIndex = next;
    } else if (gesture === "tap" && items.length) {
      const exercise = currentExercise(state, context);
      if (exercise) effect = workoutSetEffect(state, context, exercise);
    }
  } else if (READER_ROUTES.includes(state.route)) {
    ({ state, effect } = reduceReader(state, gesture, delta, context));
  } else if (HEALTH_ROUTES.includes(state.route)) {
    ({ state, effect } = reduceHealth(state, gesture, delta, context));
  } else if (state.route === "mobile_meetings") {
    if (gesture === "tap") {
      // While a start is in flight, a second Press must not queue a second
      // meeting; after a failure, Press is the retry the user expects.
      if (context.mobileMeetingStarting) effect = null;
      else if (mobileMeeting(context).id) state = pushRoute(state, "mobile_meeting_menu");
      else if (clean(context.mobileMeetingError)) effect = { type: "mobile_meeting_start", retry: true, mode: clean(context.mobileMeetingStartingMode) || "conversation", calendarEvent: nextMeeting(context) };
      else state = pushRoute(state, "mobile_meeting_actions");
    }
  } else if (state.route === "mobile_meeting_actions") {
    const actions = mobileStartActions(context);
    if (delta) moveIndex(state, actions.length, delta);
    else if (gesture === "tap") {
      const chosen = actions[clamp(state.selectedItemIndex, 0, actions.length - 1)];
      if (chosen.action === "start") effect = { type: "mobile_meeting_start", mode: chosen.mode, calendarEvent: nextMeeting(context) };
      else if (chosen.action === "agenda") state = pushRoute(state, "meeting_agenda");
      else state = pushRoute(state, "mobile_meeting_history");
    }
  } else if (state.route === "mobile_meeting_menu") {
    const items = meetingMenuItems(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap") {
      const active = mobileMeeting(context);
      const go = (route, extra = {}) => normalizeState({ ...state, route, history: state.history, selectedItemIndex: 0, semanticPageIndex: 0, ...extra });
      // An action taken from this list must show its result. Pausing and
      // leaving the wearer staring at the same menu row reads as a press that
      // did nothing, so anything that changes the meeting returns to the live
      // view where the new state is actually visible.
      const act = (payload) => { effect = payload; state = normalizeState({ ...state, route: "mobile_meetings", history: [], selectedItemIndex: 0, semanticPageIndex: 0 }); };
      switch (items[clamp(state.selectedItemIndex, 0, items.length - 1)].id) {
        // Never fires the command directly: ending someone's meeting by
        // accident is not a recoverable mistake.
        case "finish": state = go("mobile_meeting_finish_confirm"); break;
        case "pause": act({ type: "mobile_meeting_command", action: (["PAUSED", "PAUSING"].includes(clean(active.phase)) || clean(active.status) === "paused") ? "resume" : "pause" }); break;
        // Display only. Transcription, storage and Copilot grounding are
        // untouched by this switch.
        case "transcript_display": act({ type: "mobile_meeting_transcript_display", visible: !transcriptVisible(context) }); break;
        case "ask": act({ type: "mobile_meeting_command", action: mobileMeetingCopilotAction(active) }); break;
        // Opening the answer list is pure navigation: no request, no effect on
        // capture, and the transcript keeps running behind it.
        case "answers": state = go("mobile_meeting_copilot"); break;
        case "prep": state = go("mobile_meeting_prep"); break;
        default: state = go("mobile_meeting_controls"); break;
      }
    }
  } else if (state.route === "mobile_meeting_transcript") {
    if (delta) moveIndex(state, mobileTranscript(mobileMeeting(context)).length, delta);
  } else if (state.route === "mobile_meeting_copilot") {
    const items = answerHistory(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) state = pushRoute(state, "mobile_meeting_answer", { selectedItemIndex: state.selectedItemIndex });
  } else if (state.route === "mobile_meeting_answer") {
    const items = answerHistory(context);
    const pages = answerDetailPages(items[clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1))] || null);
    if (delta) movePage(state, pages.length, delta);
  } else if (state.route === "mobile_meeting_prep") {
    const total = prepNotePages(mobileMeeting(context).prepNotes).length;
    if (delta) movePage(state, total, delta);
  } else if (state.route === "mobile_meeting_controls") {
    const items = meetingMoreItems(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap") {
      const active = mobileMeeting(context);
      // Same rule as the actions list: a setting that changes the meeting shows
      // its result on the live view rather than leaving the wearer in a menu.
      const act = (payload) => { effect = payload; state = normalizeState({ ...state, route: "mobile_meetings", history: [], selectedItemIndex: 0, semanticPageIndex: 0 }); };
      switch (items[clamp(state.selectedItemIndex, 0, items.length - 1)].id) {
        case "display_mode": act({ type: "mobile_meeting_display_mode", mode: clean(context.mobileMeetingDisplayMode) === "wide" ? "focus" : "wide" }); break;
        case "language": act({ type: "mobile_meeting_command", action: "language", language: active.language === "auto" ? "en" : (active.language === "en" ? "fr" : (active.language === "fr" ? "pt-BR" : "auto")) }); break;
        case "mode": state = pushRoute(state, "mobile_meeting_mode", { selectedItemIndex: Math.max(0, MOBILE_MODE_ORDER.indexOf(mobileMeetingMode(active))) }); break;
        case "transcript_history": state = normalizeState({ ...state, route: "mobile_meeting_transcript", history: state.history, selectedItemIndex: Math.max(0, mobileTranscript(active).length - 1) }); break;
        default: state = normalizeState({ ...state, route: "mobile_meeting_info", history: state.history, selectedItemIndex: 0 }); break;
      }
    }
  } else if (state.route === "mobile_meeting_mode") {
    if (delta) moveIndex(state, MOBILE_MODE_ORDER.length, delta);
    else if (gesture === "tap") {
      // Naming the three modes beats cycling blindly: the user sees exactly
      // which one is active and picks the one they want in a single Press.
      effect = { type: "mobile_meeting_command", action: "mode", mode: MOBILE_MODE_ORDER[clamp(state.selectedItemIndex, 0, MOBILE_MODE_ORDER.length - 1)] };
      state = goBack(state);
    }
  } else if (state.route === "mobile_meeting_finish_confirm") {
    if (gesture === "tap") effect = { type: "mobile_meeting_command", action: "finish" };
  } else if (state.route === "mobile_meeting_history") {
    if (delta) moveIndex(state, contextArray(context.mobileMeetingRecent).length, delta);
  } else if (state.route === "system") {
    if (gesture === "tap" && systemServices(context).length) state = pushRoute(state, "system_list");
  } else if (state.route === "system_list") {
    const items = systemServices(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) { const at = clamp(state.selectedItemIndex, 0, items.length - 1); state = pushRoute(state, "service_detail", { serviceId: serviceKey(items[at], at) }); }
  } else if (state.route === "service_detail" && gesture === "tap") {
    const service = currentService(state, context);
    if (service?.action) effect = { type: "open_phone_service", serviceId: serviceKey(service, 0) };
  }
  return { state: normalizeState(state), effect, gesture };
}

function applySearchResult(inputState, result = {}, requestId = null) {
  let state = normalizeState(inputState);
  if (requestId != null && Number(requestId) < Number(state.searchRequestId || 0)) return state;
  if (requestId != null) state.searchRequestId = Number(requestId);
  state.route = "search";
  state.activePage = PAGE_INDEX.search;
  state.voiceSearchListening = false;
  state.semanticPageIndex = 0;
  state.lastSearchQuestion = String(result.question || state.lastSearchQuestion || "");
  state.lastSearchAnswer = String(result.answer || result.response || "");
  state.lastSearchShortAnswer = String(result.shortAnswer || result.answer || result.response || "").slice(0, 1200);
  state.lastSearchSources = contextArray(result.sources).slice(0, 8);
  state.lastSearchSourceType = clean(result.sourceType || result.origin || (result.ok === false ? "error" : "none"));
  state.lastSearchOrigin = clean(result.origin || state.lastSearchSourceType || "none");
  state.lastSearchError = result.ok === false ? String(result.error || result.reason || state.lastSearchAnswer || "Search unavailable") : "";
  state.searchStatus = result.ok === false ? "error" : "response";
  return normalizeState(state);
}

function localizeHudText(value) { return String(value || ""); }

// Interview helpers remain exported because the meeting/interview pipeline uses
// them independently of the four-screen navigation core.
const INTERVIEW_WIDTHS = Object.freeze({ narrow: 30, medium: 44, wide: 58 });
function interviewWidthChars(width) { return INTERVIEW_WIDTHS[String(width || "").toLowerCase()] || INTERVIEW_WIDTHS.narrow; }
function renderInterviewHintBody(hint, width = "narrow") {
  const chars = interviewWidthChars(width);
  const maxLines = width === "wide" ? 5 : (width === "medium" ? 5 : 6);
  const lines = [];
  const push = (text) => { for (const line of wrapHudLine(text, chars)) if (lines.length < maxLines) lines.push(line); };
  contextArray(hint.keyPoints).slice(0, 3).forEach((point, index) => push(`${index + 1}. ${point}`));
  if (hint.shortAnswer && lines.length < maxLines) push(hint.shortAnswer);
  if (!lines.length && hint.note) push(hint.note);
  return { lines, body: lines.join("\n"), widthChars: chars };
}
function renderInterviewerHintBody(hint, width = "narrow") {
  const chars = interviewWidthChars(width);
  const maxLines = width === "wide" ? 5 : (width === "medium" ? 5 : 6);
  const lines = [];
  const push = (text) => { for (const line of wrapHudLine(text, chars)) if (lines.length < maxLines) lines.push(line); };
  push(hint.primaryQuestion || hint.shortAnswer || "");
  if (hint.optionalFollowUp) push(`Follow-up: ${hint.optionalFollowUp}`);
  if (!lines.length && hint.reason) push(hint.reason);
  return { lines, body: lines.join("\n"), widthChars: chars };
}

module.exports = {
  G2_CANVAS, G2_PALETTE, G2_COLOR_ROLES, G2_CONTAINERS, G2_CONTRACT,
  PAGE_COUNT, PAGE_IDS, PAGE_TITLES, PAGE_INDEX,
  PRIMARY_PAGE_IDS, PRIMARY_PAGE_INDEXES, PRIMARY_PAGE_COUNT,
  isPrimaryPage, stepPrimaryPage, primaryPagePosition, rootRouteForPage,
  defaultState, normalizeState, normalizeGesture, clampHudContent,
  renderG2Display, reduceGesture, applySearchResult, localizeHudText,
  mobileLanguageLabel, focusHintLines, wideHintLines, prepNotePages,
  MOBILE_MODE_ORDER, MOBILE_MODE_BADGES, MOBILE_MODE_NAMES, MOBILE_MODE_SHORT,
  mobileMeetingMode, mobileModeBadge, mobileModeShortLabel, mobileAnswerActionLabel,
  mobileMeetingCopilotAction, isInterviewerHint, hintSourceLabel,
  mobileStartActions, mobileStartModeLabel, bestAnswerText,
  TransientStatusQueue, TRANSIENT_PRIORITY, activeTransient,
  REMINDER_LEAD_MIN, meetingReminderKey, meetingReminderDue, openMeetingReminder, reminderPages,
  displayTextDiagnostics, toDisplayText, toDisplayLine,
  SUMMARY_HEALTH_LABELS, summaryHealth, summaryHealthLine,
  FOCUS_WIDTH_CHARS, WIDE_WIDTH_CHARS, BODY_NEVER_EMPTY,
  focusBodyLayout, focusWrap, WIDE_BODY_LAYOUT, G2_GLYPH_WIDTH, G2_GLYPH_ADVANCE_AVG, G2_LINE_HEIGHT,
  TIMER_LAYOUT, answerTitle, answerHistory, answerDetailPages,
  paginateText, labelledPages, summaryTopicPages, answerPages, searchDetailPages,
  todoItems, MENU_ACTIONS, MENU_MAX_ITEMS, MENU_NAME_MAX_BYTES, contextualMenu, reduceMenuSelection,
  meetingMenuItems, meetingMoreItems,
  focusHintPages, wideHintPages, hintPages,
  serviceStateLabel, servicesNeedingAttention,
  transcriptVisible, liveTranscriptLines,
  INTERVIEW_WIDTHS, interviewWidthChars, renderInterviewHintBody, renderInterviewerHintBody,
  HEALTH_ROUTES, healthPages, healthRootBody,
  READER_ROUTES, READER_PAGE_ROWS, readerPages, readerNextSection, readerLibraryRows, exerciseDetailBody, workoutRowLabel, readerAutoAdvanceMs, exerciseProgress, exerciseKey, cockpitBodyLine, batteryLabel, GOTO_IDS, sleepChartNights, weekChartDays, CHART_IMAGE_LAYOUT, CHART_TEXT_LAYOUT,
};

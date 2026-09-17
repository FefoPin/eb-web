"use strict";

// Pure, browser-safe product/navigation core shared by the HTTP simulator and
// the physical Even Hub client. No I/O belongs here.

const G2_CANVAS = Object.freeze({ width: 576, height: 288, aspectRatio: 2 });
const G2_PALETTE = Object.freeze(Array.from({ length: 16 }, (_, index) => index));
const G2_COLOR_ROLES = Object.freeze({ background: 0, muted: 7, text: 13, accent: 15, warning: 11, error: 9 });
const G2_CONTAINERS = Object.freeze({
  status: Object.freeze({ id: 3, name: "status", x: 0, y: 0, width: 576, height: 52, borderColor: 15, inputCapture: false }),
  body: Object.freeze({ id: 1, name: "transcript", x: 0, y: 56, width: 576, height: 190, borderColor: 13, inputCapture: true }),
  footer: Object.freeze({ id: 2, name: "qa", x: 0, y: 250, width: 576, height: 38, borderColor: 15, inputCapture: false }),
});

const PAGE_IDS = Object.freeze(["cockpit", "search", "workout", "system"]);
const PAGE_TITLES = Object.freeze(["Cockpit", "Search", "Workout", "System"]);
const PAGE_COUNT = PAGE_IDS.length;
const PAGE_INDEX = Object.freeze({ cockpit: 0, home: 0, search: 1, pesquisa: 1, workout: 2, system: 3 });
const PRIMARY_PAGE_IDS = PAGE_IDS;
const PRIMARY_PAGE_INDEXES = Object.freeze([0, 1, 2, 3]);
const PRIMARY_PAGE_COUNT = 4;
const ROOT_ROUTES = Object.freeze(["cockpit", "search", "workout", "system"]);

const G2_CONTRACT = Object.freeze({
  version: 7,
  productRevision: "four-glanceable-screens-v2",
  navigationRevision: "direct-carousel-details-v2",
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
function clean(value) { return String(value == null ? "" : value).replace(/\s+/g, " ").trim(); }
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
  };
}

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
    lastSearchSourceType: "",
    lastSearchOrigin: "",
    lastSearchError: "",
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
  const validRoutes = new Set(["cockpit", "cockpit_menu", "meetings", "meeting_detail", "summary_projects", "summary_topics", "summary_detail", "search", "search_detail", "workout", "workout_list", "exercises", "exercise_detail", "system", "system_list", "service_detail"]);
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
    searchStatus: clean(source.searchStatus) || (source.voiceSearchListening ? "listening" : "idle"),
    searchRequestId: Math.max(0, Number(source.searchRequestId || 0)),
    voiceSearchListening: source.voiceSearchListening === true,
    lastSearchQuestion: String(source.lastSearchQuestion || ""),
    lastSearchAnswer: String(source.lastSearchAnswer || ""),
    lastSearchShortAnswer: String(source.lastSearchShortAnswer || ""),
    lastSearchSources: contextArray(source.lastSearchSources).slice(0, 8),
    lastSearchSourceType: clean(source.lastSearchSourceType),
    lastSearchOrigin: clean(source.lastSearchOrigin),
    lastSearchError: String(source.lastSearchError || ""),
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
function freshness(service) { return clean(service.freshness || service.detail || service.state || "Unknown"); }
function recordingPrefix(context) { return context.recording ? "REC · " : ""; }
const MONTH_LABELS = Object.freeze(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]);
function compactDateLabel(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(value));
  if (!match) return clean(value);
  return `${Number(match[3])} ${MONTH_LABELS[Number(match[2]) - 1] || match[2]}`;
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
function summaryPeriodLabel(summary, period) {
  if (period === "week") {
    const from = compactDateLabel(summary.from);
    const to = compactDateLabel(summary.to || summary.date);
    return from && to ? `${from}–${to}` : (from || to);
  }
  return compactDateLabel(summary.date || summary.day);
}

function answerPages(state) {
  const answer = clean(state.lastSearchShortAnswer || state.lastSearchAnswer || state.lastSearchError || "No answer yet");
  const lines = wrapHudLine(answer, 52);
  const pages = [];
  for (let index = 0; index < lines.length; index += 4) pages.push(lines.slice(index, index + 4).join("\n"));
  return pages.length ? pages : ["No answer yet"];
}

function searchSourceLabel(value) {
  const labels = { person: "PEOPLE/Vault", workout: "WORKOUTS", calendar: "CALENDAR", meeting: "CURRENT MEETING", work: "WORK/Jira/Confluence", memory: "MEMORY", vault: "OBSIDIAN/VAULT", notebooklm: "NOTEBOOKLM", ai: "GENERAL AI FALLBACK", none: "NO RELIABLE SOURCE" };
  return labels[clean(value).toLowerCase()] || clean(value || "UNKNOWN SOURCE").toUpperCase();
}

function renderState(inputState, inputContext = {}) {
  const state = normalizeState(inputState);
  const context = safeObject(inputContext);
  const rec = recordingPrefix(context);
  let status = `${rec}EVEN BRAIN`;
  let body = "";
  let footer = "Swipe move · Press open · Double back";

  if (state.route === "cockpit") {
    const meeting = nextMeeting(context);
    const day = meeting ? meetingDayLabel(meeting, context) : "";
    const daily = safeObject(safeObject(context.conversationsSummary || context.sumexamples).day);
    const weekly = safeObject(safeObject(context.conversationsSummary || context.sumexamples).week);
    status = `${rec}COCKPIT 1/4`;
    body = meeting
      ? `NEXT · ${day}\n${meetingTime(meeting)}  ${trimLine(meetingTitle(meeting), 43)}\nTODAY  ${Number(daily.total || 0)} conversations\nWEEK   ${Number(weekly.total || 0)} · ${contextArray(weekly.projects).length} groups`
      : `NEXT · NOT AVAILABLE\nTODAY  ${Number(daily.total || 0)} conversations\nWEEK   ${Number(weekly.total || 0)} · ${contextArray(weekly.projects).length} groups`;
    footer = "Swipe apps · Press explore · Double exit";
  } else if (state.route === "cockpit_menu") {
    const meeting = nextMeeting(context);
    const sumexamples = safeObject(context.conversationsSummary || context.sumexamples);
    const daily = safeObject(sumexamples.day);
    const weekly = safeObject(sumexamples.week);
    const sections = [
      { label: `Upcoming · ${meeting ? `${meetingDayLabel(meeting, context)} ${meetingTime(meeting)}` : "Not available"}` },
      { label: `Daily summary · ${Number(daily.total || 0)}` },
      { label: `Weekly summary · ${Number(weekly.total || 0)}` },
    ];
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, sections.length - 1);
    status = `${rec}COCKPIT · EXPLORE`;
    body = visibleRows(sections, state.selectedItemIndex, (item) => item.label).join("\n");
    footer = "Swipe choose · Press open · Double back";
  } else if (state.route === "meetings") {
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
  } else if (state.route === "summary_projects") {
    const projects = summaryProjects(state, context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, projects.length - 1));
    status = `${rec}${state.summaryPeriod === "week" ? "WEEKLY" : "DAILY"} SUMMARY · GROUPS`;
    body = projects.length ? visibleRows(projects, state.selectedItemIndex, (project) => `${trimLine(project.project || project.name || "Other", 34).toUpperCase()} ${Number(project.count || project.conversations?.length || 0)}`).join("\n") : "Summary not available yet";
    footer = projects.length ? "Swipe choose · Press topics · Double back" : "Double back";
  } else if (state.route === "summary_topics") {
    const project = currentProject(state, context) || {};
    const topics = projectTopics(project);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, topics.length - 1));
    status = `${rec}${trimLine(project.project || project.name || "SUMMARY", 32).toUpperCase()} · ${countLabel(state.selectedItemIndex, topics.length)}`;
    body = topics.length ? visibleRows(topics, state.selectedItemIndex, (topic) => trimLine(topic.title || topic.name || topic.firstQuestion || "Topic", 48)).join("\n") : "No topics in this group";
    footer = topics.length ? "Swipe choose · Press summary · Double back" : "Double back";
  } else if (state.route === "summary_detail") {
    const project = currentProject(state, context) || {};
    const topic = projectTopics(project)[clamp(state.selectedItemIndex, 0, Math.max(0, projectTopics(project).length - 1))] || {};
    const pages = [clean(topic.firstQuestion || topic.question || topic.title || "No question available"), clean(topic.summary || topic.shortAnswer || `${topic.provider ? `Source: ${topic.provider}` : "No additional summary"}`)];
    state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
    status = `${rec}${trimLine(topic.title || "TOPIC", 38).toUpperCase()} · ${state.semanticPageIndex + 1}/${pages.length}`;
    body = `${state.semanticPageIndex === 0 ? "QUESTION" : "SUMMARY"}\n\n${pages[state.semanticPageIndex]}`;
    footer = "Swipe pages · Double back";
  } else if (state.route === "search") {
    status = `${rec}SEARCH 2/4 · ${state.searchStatus.toUpperCase()}`;
    const messages = {
      idle: "ASK EVEN BRAIN\n\nMicrophone off\nPress to speak",
      starting: "Preparing microphone…",
      listening: "Speak now\n\nPress when done",
      stopping: "Stopping microphone…",
      transcribing: "Converting speech to text…",
      searching: state.lastSearchQuestion ? `HEARD\n${trimLine(state.lastSearchQuestion, 52)}\n\nSearching Even Brain…` : "Searching Even Brain…",
      error: `${clean(state.lastSearchError || "Search unavailable")}\n\nAudio is off`,
    };
    if (state.searchStatus === "response") {
      const pages = answerPages(state);
      state.semanticPageIndex = clamp(state.semanticPageIndex, 0, pages.length - 1);
      status = `${rec}SEARCH 2/4 · ANSWER`;
      body = `${state.lastSearchQuestion ? `HEARD\n${trimLine(state.lastSearchQuestion, 52)}\n` : ""}SOURCE · ${searchSourceLabel(state.lastSearchSourceType)}\n\n${pages[0]}`;
      footer = "Swipe apps · Press details · Double exit";
    } else {
      body = messages[state.searchStatus] || messages.idle;
      footer = ["starting", "listening", "stopping", "transcribing", "searching"].includes(state.searchStatus) ? "Press stop · Swipe cancel/switch · Double cancel" : "Swipe apps · Press start · Double exit";
    }
  } else if (state.route === "search_detail") {
    const pages = answerPages(state);
    const sourceText = contextArray(state.lastSearchSources).slice(0, 2).map((source) => trimLine(source.title || source.ref || source, 42));
    const details = [
      state.lastSearchQuestion ? `HEARD\n${state.lastSearchQuestion}` : "No voice transcript available",
      ...pages,
      `SEARCH ORDER\n1 Direct data\n2 Current meeting\n3 Obsidian/Vault\n4 NotebookLM\n5 General AI fallback`,
      sourceText.length ? `USED · ${searchSourceLabel(state.lastSearchSourceType)}\n${sourceText.join("\n")}` : `USED · ${searchSourceLabel(state.lastSearchSourceType)}\nFull answer on phone`,
    ];
    state.semanticPageIndex = clamp(state.semanticPageIndex, 0, details.length - 1);
    status = `${rec}SEARCH · DETAILS · ${state.semanticPageIndex + 1}/${details.length}`;
    body = details[state.semanticPageIndex];
    footer = state.semanticPageIndex === details.length - 1 ? "Press full answer on phone · Double back" : "Swipe pages · Double back";
  } else if (state.route === "workout") {
    const items = workouts(context);
    const today = safeObject(context.todayWorkout);
    const names = items.map((item) => clean(item.name || item.code || "Workout"));
    status = `${rec}WORKOUT 3/4`;
    body = items.length
      ? `${today.name ? `TODAY · ${trimLine(today.name, 42)}\n` : ""}${items.length} WORKOUTS\n${names.slice(0, 3).join(" · ")}\n${names.slice(3, 6).join(" · ")}`
      : "WORKOUTS NOT AVAILABLE\n\nReconnect to refresh your plan";
    footer = "Swipe apps · Press choose · Double exit";
  } else if (state.route === "workout_list") {
    const items = workouts(context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `${rec}WORKOUT · CHOOSE · ${countLabel(state.selectedItemIndex, items.length)}`;
    body = items.length ? visibleRows(items, state.selectedItemIndex, (workout, index) => `${String.fromCharCode(65 + index)} ${trimLine(workout.name || workout.code || "Workout", 42).toUpperCase()}`).join("\n") : "Workouts unavailable";
    footer = items.length ? "Swipe choose · Press open · Double back" : "Double back";
  } else if (state.route === "exercises") {
    const workout = currentWorkout(state, context) || {};
    const items = exercises(state, context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, items.length - 1));
    status = `${rec}${trimLine(workout.name || workout.code || "WORKOUT", 34).toUpperCase()} · ${countLabel(state.selectedItemIndex, items.length)}`;
    body = items.length ? visibleRows(items, state.selectedItemIndex, (exercise, index) => `${index + 1} ${trimLine(exercise.name || "Exercise", 43)}`).join("\n") : "No exercises available";
    footer = items.length ? "Swipe choose · Press details · Double back" : "Double back";
  } else if (state.route === "exercise_detail") {
    const exercise = currentExercise(state, context) || {};
    const sets = exercise.sets != null ? `${exercise.sets} × ${exercise.reps || "—"}` : clean(exercise.prescription || "Prescription unavailable");
    status = `${rec}${trimLine(exercise.name || "EXERCISE", 48).toUpperCase()}`;
    body = `${sets}\n${exercise.rir != null ? `RIR ${exercise.rir}\n` : ""}${exercise.rest_seconds != null ? `Rest ${Math.floor(Number(exercise.rest_seconds) / 60)}:${String(Number(exercise.rest_seconds) % 60).padStart(2, "0")}` : ""}${exercise.last ? `\nLast: ${clean(exercise.last)}` : ""}`;
    footer = "Double back";
  } else if (state.route === "system") {
    const services = systemServices(context);
    const overall = clean(safeObject(context.systemHealth).status || (services.some((item) => item.state === "attention") ? "Needs attention" : "Healthy"));
    const attention = services.filter((item) => ["attention", "error", "degraded", "offline"].includes(clean(item.state).toLowerCase())).length;
    status = `${rec}SYSTEM 4/4 · ${overall.toUpperCase()}`;
    body = `${attention ? `${attention} SERVICES NEED ATTENTION` : "ALL SERVICES READY"}\n${services.slice(0, 3).map((service) => `${trimLine(service.label || service.id || "Service", 22)}  ${trimLine(freshness(service), 27)}`).join("\n")}`;
    footer = "Swipe apps · Press services · Double exit";
  } else if (state.route === "system_list") {
    const services = systemServices(context);
    state.selectedItemIndex = clamp(state.selectedItemIndex, 0, Math.max(0, services.length - 1));
    const overall = clean(safeObject(context.systemHealth).status || (services.some((item) => item.state === "attention") ? "Needs attention" : "Healthy"));
    status = `${rec}SYSTEM · SERVICES · ${overall.toUpperCase()}`;
    body = services.length ? visibleRows(services, state.selectedItemIndex, (service) => `${trimLine(service.label || service.id || "Service", 24)}  ${trimLine(freshness(service), 25)}`).join("\n") : "Status unavailable";
    footer = services.length ? "Swipe services · Press details · Double back" : "Double back";
  } else if (state.route === "service_detail") {
    const service = currentService(state, context) || {};
    status = `${rec}${trimLine(service.label || service.id || "SERVICE", 40).toUpperCase()} · ${clean(service.state || "UNKNOWN").toUpperCase()}`;
    body = `${clean(service.detail || "Status unavailable")}\n${service.freshness ? `\n${clean(service.freshness)}` : ""}${service.lastError ? `\n${trimLine(service.lastError, 52)}` : "\nNo current errors"}`;
    footer = service.action ? "Press action on phone · Double back" : "Double back";
  }

  return { state, status, body, footer };
}

function renderG2Display(inputState, context = {}) {
  const rendered = renderState(inputState, context);
  const header = clampHudContent(3, rendered.status);
  const body = clampHudContent(1, rendered.body);
  const footer = clampHudContent(2, rendered.footer.replace(/\s*\n\s*/g, " · "));
  return {
    canvas: G2_CANVAS,
    palette: G2_PALETTE,
    colorRoles: G2_COLOR_ROLES,
    layout: G2_CONTAINERS,
    header,
    body,
    footer,
    containers: { 1: body, 2: footer, 3: header },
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
    if (state.route === "search" && !["idle", "response", "error"].includes(state.searchStatus)) {
      state.searchStatus = "idle";
      state.voiceSearchListening = false;
      state.semanticPageIndex = 0;
      effect = { type: "voice_cancel", requestId: state.searchRequestId };
    } else if (isProductRoot(state.route)) effect = { type: "exit_app", mode: 1 };
    else state = goBack(state);
    return { state: normalizeState(state), effect, gesture };
  }

  if (isProductRoot(state.route) && delta) {
    const cancellingVoice = state.route === "search" && !["idle", "response", "error"].includes(state.searchStatus);
    const requestId = state.searchRequestId;
    state = switchProduct(state, delta);
    if (cancellingVoice) effect = { type: "voice_cancel", requestId };
  } else if (state.route === "cockpit") {
    if (gesture === "tap") state = pushRoute(state, "cockpit_menu");
  } else if (state.route === "cockpit_menu") {
    if (delta) moveIndex(state, 3, delta);
    else if (gesture === "tap") {
      if (state.selectedItemIndex === 0 && meetings(context).length) state = pushRoute(state, "meetings");
      else if (state.selectedItemIndex > 0) {
        const summaryPeriod = state.selectedItemIndex === 1 ? "day" : "week";
        if (summaryProjects({ ...state, summaryPeriod }, context).length) state = pushRoute(state, "summary_projects", { summaryPeriod });
      }
    }
  } else if (state.route === "meetings") {
    if (delta) moveIndex(state, meetings(context).length, delta);
    else if (gesture === "tap" && meetings(context).length) state = pushRoute(state, "meeting_detail", { selectedItemIndex: state.selectedItemIndex });
  } else if (state.route === "meeting_detail") {
    if (gesture === "tap" && !context.recording) effect = { type: "meeting_control", action: "start" };
  } else if (state.route === "summary_projects") {
    const projects = summaryProjects(state, context);
    if (delta) moveIndex(state, projects.length, delta);
    else if (gesture === "tap" && projects.length) {
      const project = projects[state.selectedItemIndex];
      state = pushRoute(state, "summary_topics", { projectId: projectKey(project, state.selectedItemIndex) });
    }
  } else if (state.route === "summary_topics") {
    const topics = projectTopics(currentProject(state, context));
    if (delta) moveIndex(state, topics.length, delta);
    else if (gesture === "tap" && topics.length) state = pushRoute(state, "summary_detail", { selectedItemIndex: state.selectedItemIndex });
  } else if (state.route === "summary_detail") {
    if (delta) movePage(state, 2, delta);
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
    const total = answerPages(state).length + 3; // heard + answer page(s) + search order + used source
    if (delta) movePage(state, total, delta);
    else if (gesture === "tap" && state.semanticPageIndex === total - 1) effect = { type: "open_phone_answer" };
  } else if (state.route === "workout") {
    if (gesture === "tap" && workouts(context).length) state = pushRoute(state, "workout_list");
  } else if (state.route === "workout_list") {
    const items = workouts(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) state = pushRoute(state, "exercises", { workoutCode: workoutKey(items[state.selectedItemIndex], state.selectedItemIndex) });
  } else if (state.route === "exercises") {
    const items = exercises(state, context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) state = pushRoute(state, "exercise_detail", { exerciseId: exerciseKey(items[state.selectedItemIndex], state.selectedItemIndex) });
  } else if (state.route === "system") {
    if (gesture === "tap" && systemServices(context).length) state = pushRoute(state, "system_list");
  } else if (state.route === "system_list") {
    const items = systemServices(context);
    if (delta) moveIndex(state, items.length, delta);
    else if (gesture === "tap" && items.length) state = pushRoute(state, "service_detail", { serviceId: serviceKey(items[state.selectedItemIndex], state.selectedItemIndex) });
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
  INTERVIEW_WIDTHS, interviewWidthChars, renderInterviewHintBody, renderInterviewerHintBody,
};

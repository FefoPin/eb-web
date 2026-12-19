const assert = require("node:assert/strict");
const test = require("node:test");
const g2 = require("./mobile_g2_display_core.cjs");
const health = require("./health_data");

const NOW = new Date(2026, 10, 17, 9, 0, 0);
const TODAY = health.localDateKey(NOW);

function store() {
  const s = health.emptyStore();
  for (let i = 0; i < 760; i += 1) {
    const date = health.addDays(TODAY, -i);
    s.days[date] = {
      steps: 6000 + (i % 7) * 900, exercise_min: 20 + (i % 5) * 9, active_kcal: 480, resting_hr: i < 7 ? 58 : 54, hrv_ms: 48,
      weight_kg: 80 - i / 400, vo2max: 44.1,
      sleep: { asleep_min: 400 + (i % 4) * 20, deep_min: 62, rem_min: 98, core_min: 250, awake_min: 14, inbed_min: 450, start: "23:4" + (i % 9), end: "07:02", source: "Watch" },
    };
    if (i % 2 === 1) s.workouts.push({ start: `${date} 19:00`, date, type: i % 4 === 1 ? "Strength" : "Functional strength", duration_min: 52, kcal: 310, avg_hr: 121 });
  }
  s.workouts.sort((a, b) => a.start.localeCompare(b.start));
  return s;
}
const summary = health.summarise(store(), { now: NOW });
const context = (extra = {}) => ({ health: { ...summary, ...extra } });

// Pixel-ish width: "█" is about twice an average character on the lens font.
function lensWidth(row) { return [...row].reduce((n, ch) => n + (ch === "█" ? 2 : 1), 0); }
function assertFits(text, label) {
  const rows = text.split("\n");
  assert.ok(rows.length <= 6, `${label}: ${rows.length} rows`);
  for (const row of rows) assert.ok(lensWidth(row) <= 54, `${label}: too wide (${lensWidth(row)}): ${row}`);
  assert.ok(!/[░▒▓▁▂▃▄▅▆▇]/.test(text), `${label}: glyph the firmware font lacks`);
}

test("Health is product 4/7, between Workout and System", () => {
  let state = g2.defaultState({ route: "workout" });
  state = g2.reduceGesture(state, "scroll_down", context()).state;
  assert.equal(state.route, "health");
  const display = g2.renderG2Display(state, context());
  assert.match(display.header, /^HEALTH 4\/7 · DATA TO /);
  assertFits(display.body, "root");
  assert.match(display.body, /^SLEEP \dh\d\d · 23:4\d-07:02 · avg \dh\d\d\nDeep 1h02 · REM 1h38 · Core 4h10/);
  assert.match(display.body, /RESTING HR 58 \(\+\d\) · HRV 48 ms/);
  assert.match(display.body, /LAST (Strength|Functional strength) 52m · /);
  assert.equal(g2.reduceGesture(state, "scroll_down", context()).state.route, "system");
});

test("Press opens the sleep chart, then swipeable pages; every page fits the lens; Double returns", () => {
  let state = g2.defaultState({ route: "health" });
  const opened = g2.reduceGesture(state, "tap", context());
  assert.equal(opened.state.route, "health_chart", "the chart comes first (health_sync_charts.test.js covers it)");
  assert.deepEqual(opened.effect, { type: "health_refresh" });
  state = g2.reduceGesture(opened.state, "scroll_down", context()).state;
  assert.equal(state.route, "health_pages");
  const pages = g2.healthPages(summary);
  const titles = pages.map((p) => p.title.split(" · ")[0]);
  for (const t of ["INSIGHTS", "SLEEP", "LAST NIGHT", "ACTIVITY", "HEART & BODY", "WORKOUTS", "MONTHS"]) assert.ok(titles.includes(t), `missing ${t}: ${titles}`);
  // Two years of months, six per page.
  assert.equal(titles.filter((t) => t === "MONTHS").length, 4);
  for (let i = 0; i < pages.length; i += 1) {
    const display = g2.renderG2Display(state, context());
    assert.match(display.header, new RegExp(` · ${i + 1}/${pages.length}$`));
    assertFits(display.body, pages[i].title);
    state = g2.reduceGesture(state, "scroll_down", context()).state;
  }
  // Swipe stops at the last page; Press wraps to the first.
  assert.equal(state.semanticPageIndex, pages.length - 1);
  state = g2.reduceGesture(state, "tap", context()).state;
  assert.equal(state.semanticPageIndex, 0);
  assert.equal(g2.reduceGesture(state, "double", context()).state.route, "health");
});

test("sleep page is a week of nights with bars at the end of the row", () => {
  const page = g2.healthPages(summary).find((p) => p.title.startsWith("SLEEP"));
  const rows = page.text.split("\n");
  assert.equal(rows.length, 6);
  assert.match(rows[0], /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d\d {2}\dh\d\d {2}23:4\d-07:02 {2}█+$/);
});

test("no data explains exactly how to get it; an import in progress says so", () => {
  const empty = { health: { coverage: { days: 0 }, workouts: { recent: [] } } };
  const state = g2.defaultState({ route: "health" });
  const display = g2.renderG2Display(state, empty);
  assert.match(display.body, /^NO HEALTH DATA YET\niPhone: Health › photo › Export All Health Data\nSave export.zip/);
  assert.equal(g2.reduceGesture(state, "tap", empty).state.route, "health", "nothing to open yet");
  const importing = { health: { ...empty.health, import: { running: true, file: "export.zip", progress_mb: 310 } } };
  assert.match(g2.renderG2Display(state, importing).body, /^IMPORTING export.zip\n310 MB read so far/);
  assert.match(g2.renderG2Display(state, { health: { status: "offline" } }).body, /^PC UNREACHABLE/);
});

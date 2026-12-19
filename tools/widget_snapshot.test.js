const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  MAX_CARD_BYTES,
  MAX_EXPANDED_BYTES,
  clipUtf8,
  buildWidgetSnapshot,
  readSyncedSnapshot,
  writeSyncedSnapshot,
} = require("./widget_snapshot");

test("buildWidgetSnapshot composes calendar summary, daily workout, and last 3-4 summarized chats", () => {
  const snap = buildWidgetSnapshot({
    today: {
      nextMeeting: {
        id: "m2",
        title: "AIIA Training for Americas",
        date: "2026-12-07",
        startTime: "16:00",
        endTime: "17:00",
        calendar: "Outlook",
        startMs: Date.parse("2026-12-07T15:00:00.000Z"),
      },
      meetingsToday: {
        total: 4,
        items: [
          { id: "m0", title: "Busy", startTime: "12:00", calendar: "Outlook", startMs: Date.parse("2026-12-07T11:00:00.000Z") },
          { id: "m1", title: "Daily", startTime: "09:45", calendar: "Outlook", startMs: Date.parse("2026-12-07T08:45:00.000Z") },
          { id: "m2", title: "AIIA Training for Americas", startTime: "16:00", endTime: "17:00", calendar: "Outlook", startMs: Date.parse("2026-12-07T15:00:00.000Z") },
          { id: "m3", title: "POD Blueprint", startTime: "17:00", calendar: "Outlook", startMs: Date.parse("2026-12-07T16:00:00.000Z") },
          { id: "m4", title: "Jantar", startTime: "20:00", calendar: "Hotmail", startMs: Date.parse("2026-12-07T19:00:00.000Z") },
        ],
      },
      workoutPreview: {
        restDay: false,
        name: "Treino 1",
        code: "T1",
        exerciseCount: 5,
        muscleGroups: ["Peito", "Triceps"],
      },
      systemSummary: { freshness: "2 min ago" },
    },
    prep: {
      sources: 3,
      text: "Objetivo provável da reunião:\n- Alinhar rollout de AI-POM na equipe Americas.",
    },
    sumexamples: {
      day: {
        projects: [
          {
            project: "Even G2",
            conversations: [
              { conversation_id: "c1", title: "Widget no Even Hub", updated_at: "2026-12-07T12:00:00Z", provider: "antigravity" },
              { conversation_id: "c2", title: "Even Glass desconectado", updated_at: "2026-12-07T09:45:00Z", provider: "claude_code" },
            ],
          },
          {
            project: "Secondary",
            conversations: [
              { conversation_id: "c3", title: "Email ao pediatra", updated_at: "2026-12-06T18:37:00Z", provider: "chatgpt" },
            ],
          },
        ],
      },
      week: {
        projects: [
          {
            project: "Trabalho",
            conversations: [
              { conversation_id: "c4", title: "API cards review", updated_at: "2026-12-05T14:00:00Z", provider: "claude" },
              { conversation_id: "c1", title: "Widget no Even Hub", updated_at: "2026-12-07T12:00:00Z", provider: "antigravity" },
            ],
          },
        ],
      },
    },
  }, { now: new Date("2026-12-07T14:00:00.000Z"), source: "local" });

  assert.equal(snap.ok, true);
  assert.match(snap.card_header, /Treino 1 \(T1\)/);
  assert.match(snap.card_calendar, /Hoje \(4\): Próx 16:00/); // Busy excluded (4 real meetings)
  assert.match(snap.card_calendar, /Alinhar rollout/);
  assert.match(snap.card_chats, /Últimos chats \(4\)/);
  assert.match(snap.card_chats, /Widget no Even Hub/);
  assert.match(snap.exp_calendar, /Outlook\/Hotmail/);
  assert.match(snap.exp_calendar, /Depois: 17:00 POD Blueprint · 20:00 Jantar/);
  assert.match(snap.exp_chats, /1\. Widget no Even Hub \(Even G2\)/);
  assert.match(snap.exp_chats, /4\. API cards review \(Trabalho\)/);
  assert.match(snap.exp_workout, /Treino 1 \(T1\)/);
  assert.match(snap.exp_workout, /5 ex\. · Peito, Triceps/);
  assert.doesNotMatch(snap.exp_chats, /172 prio/);

  for (const key of ["card_header", "card_calendar", "card_chats", "exp_workout"]) {
    assert.ok(Buffer.byteLength(snap[key], "utf8") <= MAX_CARD_BYTES);
  }
  for (const key of ["exp_header", "exp_calendar", "exp_chats"]) {
    assert.ok(Buffer.byteLength(snap[key], "utf8") <= MAX_EXPANDED_BYTES);
  }
});

test("buildWidgetSnapshot handles rest day and empty inputs safely", () => {
  const snap = buildWidgetSnapshot({
    today: { workoutPreview: { restDay: true, name: "Descanso" } },
  }, { now: new Date("2026-12-07T14:00:00.000Z") });
  assert.equal(snap.ok, true);
  assert.match(snap.card_header, /Descanso/);
  assert.match(snap.card_calendar, /agenda livre/);
  assert.match(snap.exp_chats, /Nenhuma conversa resumida recente/);
  assert.ok(Buffer.byteLength(clipUtf8("é".repeat(300), 50), "utf8") <= 50);
});

test("writeSyncedSnapshot and readSyncedSnapshot reject old schema and round-trip new schema", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eb-widget-"));
  try {
    const oldFile = path.join(tmpDir, "old.json");
    fs.writeFileSync(oldFile, JSON.stringify({ card_header: "x", card_meeting: "y" }), "utf8");
    assert.equal(readSyncedSnapshot(oldFile), null);

    const file = path.join(tmpDir, "widget-snapshot.json");
    const snap = buildWidgetSnapshot({}, { source: "digitalocean_sync" });
    writeSyncedSnapshot(file, snap);
    const loaded = readSyncedSnapshot(file);
    assert.equal(loaded.card_calendar, snap.card_calendar);
    assert.equal(loaded.source, "digitalocean_sync");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_CARD_BYTES = 260;
const MAX_EXPANDED_BYTES = 460;

function cleanLine(value) {
  return String(value || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^\*+|\*+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clipUtf8(value, maxBytes = MAX_EXPANDED_BYTES) {
  const str = String(value || "").trim();
  if (!str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const suffix = "...";
  const budget = Math.max(4, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let out = "";
  let used = 0;
  for (const ch of str) {
    const len = Buffer.byteLength(ch, "utf8");
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return `${out.trimEnd()}${suffix}`;
}

function extractPrepLines(prep, recap, maxLines = 2) {
  const lines = [];
  if (prep && typeof prep.text === "string" && prep.text.trim()) {
    const rawLines = prep.text.split(/\r?\n/);
    for (const raw of rawLines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (/^Fontes\s*\(/i.test(trimmed)) break;
      if (/^<<<|^---+$|^#+\s/.test(trimmed)) continue;
      const cleaned = cleanLine(trimmed.replace(/^[-•]\s*/, ""));
      if (!cleaned) continue;
      if (/^(Objetivo provável|O que você já sabe|Pontos em aberto|Perguntas para fazer|Reuniões anteriores|Onde você já falou|Reuni[ãa]o:|Hoje:)/i.test(cleaned)) {
        continue;
      }
      if (/^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2}(?:-\d{2}:\d{2})?)?$/.test(cleaned)) {
        continue;
      }
      lines.push(cleaned);
      if (lines.length >= maxLines) break;
    }
  }
  if (!lines.length && recap && Array.isArray(recap.lines)) {
    for (const l of recap.lines) {
      const cleaned = cleanLine(String(l || "").replace(/^[-•]\s*/, ""));
      if (cleaned) lines.push(cleaned);
      if (lines.length >= maxLines) break;
    }
  }
  return lines;
}

function isPlaceholderMeeting(meeting) {
  const title = cleanLine(meeting?.title || "");
  return !title || /^(busy|tentative|ocupado|out of office|ausente)$/i.test(title);
}

function summarizeCalendar(today, prep, now) {
  const rawItems = Array.isArray(today?.meetingsToday?.items) ? today.meetingsToday.items : [];
  const realToday = rawItems.filter((m) => !isPlaceholderMeeting(m));
  const next = today?.nextMeeting && !isPlaceholderMeeting(today.nextMeeting)
    ? today.nextMeeting
    : realToday.find((m) => (m.startMs ?? 0) >= now.getTime() - 5 * 60 * 1000) || null;
  const prepLines = extractPrepLines(prep, next?.recap, 2);

  const upcomingAfterNext = realToday
    .filter((m) => {
      if (!next) return (m.startMs ?? 0) >= now.getTime();
      return (m.startMs ?? 0) > (next.startMs ?? 0) || (m.id && next.id && m.id !== next.id && (m.startMs ?? 0) >= (next.startMs ?? 0));
    })
    .slice(0, 2)
    .map((m) => `${cleanLine(m.startTime || "")} ${clipUtf8(cleanLine(m.title), 28)}`.trim());

  const calendars = [...new Set(realToday.map((m) => cleanLine(m.calendar || "")).filter(Boolean))];
  return {
    today_count: realToday.length,
    calendars,
    next: next
      ? {
          title: cleanLine(next.title),
          start_time: cleanLine(next.startTime || next.raw?.start_time || ""),
          end_time: cleanLine(next.endTime || next.raw?.end_time || ""),
          calendar: cleanLine(next.calendar || ""),
          prep_lines: prepLines,
        }
      : null,
    upcoming_after_next: upcomingAfterNext,
  };
}

function summarizeWorkout(today) {
  const wp = today?.workoutPreview && typeof today.workoutPreview === "object"
    ? today.workoutPreview
    : null;
  if (!wp) {
    return {
      rest_day: false,
      name: "Treino indisponível",
      code: "",
      exercise_count: 0,
      muscle_groups: [],
      short_label: "Sem treino",
    };
  }
  if (wp.restDay) {
    return {
      rest_day: true,
      name: cleanLine(wp.name || "Descanso"),
      code: cleanLine(wp.code || ""),
      exercise_count: 0,
      muscle_groups: [],
      short_label: "Descanso",
    };
  }
  const name = cleanLine(wp.name || "Treino");
  const code = cleanLine(wp.code || "");
  const count = Number(wp.exerciseCount || 0) || 0;
  const groups = Array.isArray(wp.muscleGroups) ? wp.muscleGroups.map(cleanLine).filter(Boolean) : [];
  const shortLabel = code ? `${name} (${code})` : name;
  return {
    rest_day: false,
    name,
    code,
    exercise_count: count,
    muscle_groups: groups,
    short_label: shortLabel,
  };
}

function collectRecentChats(sumexamples, maxChats = 4) {
  const buckets = [];
  for (const periodObj of [sumexamples?.day, sumexamples?.week]) {
    const projects = Array.isArray(periodObj?.projects) ? periodObj.projects : [];
    for (const proj of projects) {
      const projectName = cleanLine(proj?.project || proj?.name || "");
      const convs = Array.isArray(proj?.conversations) ? proj.conversations : [];
      for (const c of convs) {
        const title = cleanLine(c?.title || c?.asked || "");
        if (!title) continue;
        const id = cleanLine(c?.conversation_id || c?.note_base || title.toLowerCase());
        const ts = Date.parse(c?.updated_at || "") || 0;
        const summary = cleanLine(c?.summary || c?.answered || "");
        buckets.push({
          id,
          title,
          project: projectName,
          provider: cleanLine(c?.provider || ""),
          summary,
          updated_at: c?.updated_at || "",
          ts,
        });
      }
    }
  }
  buckets.sort((a, b) => b.ts - a.ts);
  const seen = new Set();
  const recent = [];
  for (const item of buckets) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    recent.push(item);
    if (recent.length >= maxChats) break;
  }
  return recent;
}

function formatSyncTime(iso, fallbackFreshness) {
  if (fallbackFreshness && typeof fallbackFreshness === "string") return cleanLine(fallbackFreshness);
  if (!iso) return "s/ sync";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "s/ sync";
  return new Date(ms).toISOString().slice(11, 16);
}

function buildWidgetSnapshot(input = {}, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const source = options.source || input.source || "local";
  const today = input.today && typeof input.today === "object" ? input.today : {};
  const sumexamples = input.sumexamples && typeof input.sumexamples === "object" ? input.sumexamples : {};
  const prep = input.prep && typeof input.prep === "object" ? input.prep : null;

  const cal = summarizeCalendar(today, prep, now);
  const workout = summarizeWorkout(today);
  const chats = collectRecentChats(sumexamples, 4);
  const freshness = formatSyncTime(
    today?.systemSummary?.lastObsidianSync || today?.generatedAt,
    today?.systemSummary?.freshness
  );

  // Card View (352 x 288)
  const cardHeader = clipUtf8(`Even Brain · ${workout.short_label}`, 80);

  let cardCalendar = `Hoje: ${cal.today_count} reun. · agenda livre`;
  if (cal.next) {
    const line1 = `Hoje (${cal.today_count}): Próx ${cal.next.start_time || ""}`.trim();
    const line2 = clipUtf8(cal.next.title, 72);
    const line3 = cal.next.prep_lines[0]
      ? `Prep: ${clipUtf8(cal.next.prep_lines[0], 78)}`
      : (cal.upcoming_after_next[0] ? `Depois: ${clipUtf8(cal.upcoming_after_next[0], 72)}` : "Prep: sem notas");
    cardCalendar = clipUtf8([line1, line2, line3].join("\n"), MAX_CARD_BYTES);
  }

  const cardChatLines = [`Últimos chats (${chats.length}):`];
  if (chats.length) {
    chats.slice(0, 2).forEach((c) => {
      const label = c.project ? `${c.title} (${c.project})` : c.title;
      cardChatLines.push(`• ${clipUtf8(label, 68)}`);
    });
  } else {
    cardChatLines.push("• Nenhum chat recente");
  }
  const cardChats = clipUtf8(cardChatLines.join("\n"), MAX_CARD_BYTES);

  // Expanded View (576 x 288)
  const expHeader = clipUtf8(`Even Brain · ${workout.short_label} · ${cal.today_count} reun.`, 120);

  let expCalendar = `Calendários (${cal.today_count} hoje): nenhuma reunião próxima.`;
  if (cal.next) {
    const timeRange = cal.next.start_time && cal.next.end_time
      ? `${cal.next.start_time}-${cal.next.end_time}`
      : cal.next.start_time;
    const calTag = cal.calendars.length ? ` [${cal.calendars.join("/")}]` : "";
    const line1 = `Calendários (${cal.today_count} hoje${calTag}): Próx ${timeRange} ${clipUtf8(cal.next.title, 80)}`.trim();
    const line2 = cal.next.prep_lines[0]
      ? `Prep: ${clipUtf8(cal.next.prep_lines[0], 130)}`
      : "Prep: sem notas em cache";
    const line3 = cal.upcoming_after_next.length
      ? `Depois: ${clipUtf8(cal.upcoming_after_next.join(" · "), 120)}`
      : "Sem outras reuniões hoje.";
    expCalendar = clipUtf8([line1, line2, line3].join("\n"), MAX_EXPANDED_BYTES);
  }

  const expChatLines = ["Últimos chats:"];
  if (chats.length) {
    chats.slice(0, 4).forEach((c, idx) => {
      const tag = c.project ? ` (${c.project})` : "";
      expChatLines.push(`${idx + 1}. ${clipUtf8(`${c.title}${tag}`, 76)}`);
    });
  } else {
    expChatLines.push("Nenhuma conversa resumida recente.");
  }
  const expChats = clipUtf8(expChatLines.join("\n"), MAX_EXPANDED_BYTES);

  const workoutLines = ["Treino do dia:", workout.short_label];
  if (!workout.rest_day) {
    const details = [
      workout.exercise_count ? `${workout.exercise_count} ex.` : "",
      workout.muscle_groups.length ? workout.muscle_groups.slice(0, 2).join(", ") : "",
    ].filter(Boolean).join(" · ");
    if (details) workoutLines.push(clipUtf8(details, 56));
  }
  workoutLines.push(`Sync: ${freshness}`);
  const expWorkout = clipUtf8(workoutLines.join("\n"), MAX_CARD_BYTES);

  return {
    ok: true,
    generated_at: now.toISOString(),
    source,
    card_header: cardHeader,
    card_calendar: cardCalendar,
    card_chats: cardChats,
    exp_header: expHeader,
    exp_calendar: expCalendar,
    exp_chats: expChats,
    exp_workout: expWorkout,
    sections: {
      calendar: cal,
      workout,
      chats,
      freshness,
    },
  };
}

function readSyncedSnapshot(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.card_calendar || !parsed.card_chats) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeSyncedSnapshot(filePath, snapshot) {
  if (!filePath) throw new Error("snapshot filePath is required");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
  return filePath;
}

module.exports = {
  MAX_CARD_BYTES,
  MAX_EXPANDED_BYTES,
  clipUtf8,
  extractPrepLines,
  buildWidgetSnapshot,
  readSyncedSnapshot,
  writeSyncedSnapshot,
};

/**
 * capture_alerts.js — "something in conversation capture stopped working".
 *
 * Pure: the capture server gathers the raw inputs (userscript telemetry, the
 * newest synced conversation per provider, the local pollers, the queue) and
 * this module turns them into alerts. The Conversas tab shows every alert; the
 * Even Brain health only counts `warn` and `error` (an `info` is a nudge, e.g.
 * a userscript update that Tampermonkey has not picked up yet today).
 *
 * Why it exists: the claude.ai sweep listed 0 conversations for a month
 * (2026-11-02 → 2026-12-02) with no error, and every health surface stayed
 * green because "Claude ingestion" only asked whether anything had EVER synced.
 */

"use strict";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

const LABELS = {
  chatgpt: "ChatGPT",
  claude: "Claude (claude.ai)",
  antigravity: "Antigravity",
  claude_code: "Claude Code",
};

const SITES = { chatgpt: "chatgpt.com", claude: "claude.ai" };

function ms(iso) {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
}

function hoursAgo(atMs, now) {
  return Math.max(0, Math.round((now - atMs) / HOUR));
}

function daysAgo(atMs, now) {
  return Math.max(0, Math.round((now - atMs) / DAY));
}

/** -1 / 0 / 1 for dotted numeric versions ("0.12.0" < "0.12.1"). */
function compareVersions(a, b) {
  const pa = String(a || "").split(".").map((x) => Number(x) || 0);
  const pb = String(b || "").split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * @param {object} input
 * @param {object} input.telemetry        userscript telemetry providers map
 * @param {object} input.newestSync       { provider: ISO of newest last_synced_at }
 * @param {object} input.pollers          { antigravity: runtime, claude_code: runtime } (+ interval_ms)
 * @param {number} input.queueDepth
 * @param {string} input.servedVersion    @version of the userscript being served
 * @param {number} input.servedSinceMs    when that file last changed
 * @param {string[]} input.userscriptProviders  web providers that are switched on
 * @param {number} input.now
 */
function computeCaptureAlerts(input = {}) {
  const now = Number(input.now) || Date.now();
  const telemetry = input.telemetry || {};
  const newestSync = input.newestSync || {};
  const pollers = input.pollers || {};
  const alerts = [];
  const add = (severity, code, provider, params = {}) => alerts.push({ severity, code, provider, params });

  for (const p of input.userscriptProviders || ["chatgpt", "claude"]) {
    const t = telemetry[p];
    if (!t) {
      add("warn", "never_reported", p);
      continue;
    }
    const seen = ms(t.last_seen_at);
    const sweepAt = ms(t.last_sweep_at);
    const err = t.last_sweep_error;
    const errCurrent = err && ms(err.at) != null && ms(err.at) >= (sweepAt || 0);
    const synced = ms(newestSync[p]);

    if (seen == null || now - seen > 36 * HOUR) {
      add("warn", "not_seen", p, { hours: seen == null ? null : hoursAgo(seen, now) });
    }
    if (errCurrent && err.error === "policy_gate") {
      add("warn", "policy_gate", p);
    } else if (errCurrent) {
      add("error", "sweep_error", p, { error: String(err.error || "").slice(0, 160) });
    } else if (sweepAt != null && Number(t.last_sweep_scanned) === 0 && (synced == null || now - synced > 3 * DAY)) {
      // The month-long claude.ai failure looked exactly like this.
      add("error", "sweep_empty", p, { days: synced == null ? null : daysAgo(synced, now) });
    } else if (seen != null && now - seen <= 36 * HOUR && synced != null && now - synced > 7 * DAY) {
      add("warn", "stale_sync", p, { days: daysAgo(synced, now) });
    }

    if (input.servedVersion && t.script_version && compareVersions(t.script_version, input.servedVersion) < 0) {
      // Tampermonkey checks for updates about once a day; give it that long.
      const late = Number(input.servedSinceMs) > 0 && now - Number(input.servedSinceMs) > 26 * HOUR;
      add(late ? "warn" : "info", "outdated_script", p, { have: t.script_version, want: input.servedVersion });
    }
  }

  for (const p of ["antigravity", "claude_code"]) {
    const r = pollers[p];
    if (!r || !r.enabled) continue;
    if (r.error) {
      add("error", "poller_error", p, { error: String(r.error).slice(0, 160) });
      continue;
    }
    const last = ms(r.last_run_at);
    const allowed = Math.max(30 * 60000, 3 * (Number(r.interval_ms) || 5 * 60000));
    const startedAt = Number(input.startedAtMs) || 0;
    // Right after a restart nothing has run yet; that is not a stall.
    if (last == null ? now - startedAt > allowed : now - last > allowed) {
      add("warn", "poller_stalled", p, { minutes: last == null ? null : Math.round((now - last) / 60000) });
    }
  }

  if (Number(input.queueDepth) > 25) add("warn", "queue_backlog", null, { count: Number(input.queueDepth) });

  const rank = { error: 0, warn: 1, info: 2 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return alerts;
}

const TEXT = {
  never_reported: {
    pt: (a) => [`${a.label}: o script do Tampermonkey nunca deu sinal`, `Abra ${a.site} no Chrome e confira se o script "Even Brain" está ativo no Tampermonkey.`],
    en: (a) => [`${a.label}: the Tampermonkey script never reported`, `Open ${a.site} in Chrome and check the "Even Brain" script is enabled in Tampermonkey.`],
    fr: (a) => [`${a.label} : le script Tampermonkey n'a jamais répondu`, `Ouvrez ${a.site} dans Chrome et vérifiez que le script « Even Brain » est actif.`],
  },
  not_seen: {
    pt: (a) => [`${a.label}: sem sinal do Tampermonkey há ${a.params.hours ?? "?"} h`, `Abra ${a.site} no Chrome. Se continuar, confira se o Tampermonkey e o script estão ligados.`],
    en: (a) => [`${a.label}: no signal from Tampermonkey for ${a.params.hours ?? "?"} h`, `Open ${a.site} in Chrome. If it persists, check Tampermonkey and the script are on.`],
    fr: (a) => [`${a.label} : aucun signal de Tampermonkey depuis ${a.params.hours ?? "?"} h`, `Ouvrez ${a.site} dans Chrome. Sinon, vérifiez Tampermonkey et le script.`],
  },
  policy_gate: {
    pt: (a) => [`${a.label}: bloqueado pela página de aviso da empresa`, `Abra ${a.site} e aceite o aviso; o sync perdido roda sozinho depois.`],
    en: (a) => [`${a.label}: blocked by the company notice page`, `Open ${a.site} and accept the notice; the missed sync then runs on its own.`],
    fr: (a) => [`${a.label} : bloqué par la page d'avertissement de l'entreprise`, `Ouvrez ${a.site} et acceptez l'avertissement ; la synchro manquée se relance seule.`],
  },
  sweep_error: {
    pt: (a) => [`${a.label}: o sync falhou (${a.params.error})`, `Abra ${a.site} e recarregue a página. Se persistir, o site pode ter mudado e o script precisa de ajuste.`],
    en: (a) => [`${a.label}: the sync failed (${a.params.error})`, `Open ${a.site} and reload. If it persists the site changed and the script needs a fix.`],
    fr: (a) => [`${a.label} : la synchro a échoué (${a.params.error})`, `Ouvrez ${a.site} et rechargez. Si cela persiste, le site a changé et le script doit être corrigé.`],
  },
  sweep_empty: {
    pt: (a) => [`${a.label}: o sync não encontra nenhuma conversa${a.params.days != null ? ` (nada novo há ${a.params.days} dias)` : ""}`, `O script roda mas a lista volta vazia — o site provavelmente mudou. Atualize o script no Tampermonkey; se continuar, o script precisa de ajuste.`],
    en: (a) => [`${a.label}: the sync finds no conversations${a.params.days != null ? ` (nothing new for ${a.params.days} days)` : ""}`, `The script runs but the list comes back empty — the site probably changed. Update the script in Tampermonkey; if it persists, the script needs a fix.`],
    fr: (a) => [`${a.label} : la synchro ne trouve aucune conversation${a.params.days != null ? ` (rien de nouveau depuis ${a.params.days} jours)` : ""}`, `Le script tourne mais la liste revient vide — le site a sans doute changé. Mettez à jour le script ; sinon il faut le corriger.`],
  },
  stale_sync: {
    pt: (a) => [`${a.label}: nenhuma conversa nova há ${a.params.days} dias`, `Se você usou ${a.site} nesse período, a captura parou: abra o site e veja o painel de saúde abaixo.`],
    en: (a) => [`${a.label}: no new conversation for ${a.params.days} days`, `If you used ${a.site} in that time, capture stopped: open the site and check the health panel below.`],
    fr: (a) => [`${a.label} : aucune nouvelle conversation depuis ${a.params.days} jours`, `Si vous avez utilisé ${a.site}, la capture s'est arrêtée : ouvrez le site et voyez le panneau santé.`],
  },
  outdated_script: {
    pt: (a) => [`${a.label}: script desatualizado (${a.params.have}, atual ${a.params.want})`, `Clique em "Atualizar script" e confirme "Atualizar" no Tampermonkey.`],
    en: (a) => [`${a.label}: script out of date (${a.params.have}, current ${a.params.want})`, `Click "Update script" and confirm "Update" in Tampermonkey.`],
    fr: (a) => [`${a.label} : script obsolète (${a.params.have}, actuel ${a.params.want})`, `Cliquez « Mettre à jour le script » puis confirmez dans Tampermonkey.`],
  },
  poller_error: {
    pt: (a) => [`${a.label}: a importação local falhou (${a.params.error})`, `Reinicie o Even Brain; se continuar, veja 99_Config/logs.`],
    en: (a) => [`${a.label}: local import failed (${a.params.error})`, `Restart Even Brain; if it persists, check 99_Config/logs.`],
    fr: (a) => [`${a.label} : l'import local a échoué (${a.params.error})`, `Redémarrez Even Brain ; sinon consultez 99_Config/logs.`],
  },
  poller_stalled: {
    pt: (a) => [`${a.label}: a importação local não roda há ${a.params.minutes ?? "?"} min`, `Reinicie o Even Brain.`],
    en: (a) => [`${a.label}: local import has not run for ${a.params.minutes ?? "?"} min`, `Restart Even Brain.`],
    fr: (a) => [`${a.label} : l'import local n'a pas tourné depuis ${a.params.minutes ?? "?"} min`, `Redémarrez Even Brain.`],
  },
  queue_backlog: {
    pt: (a) => [`${a.params.count} conversas presas na fila de gravação`, `Reinicie o Even Brain; se continuar, veja 99_Config/logs.`],
    en: (a) => [`${a.params.count} conversations stuck in the write queue`, `Restart Even Brain; if it persists, check 99_Config/logs.`],
    fr: (a) => [`${a.params.count} conversations bloquées dans la file d'écriture`, `Redémarrez Even Brain ; sinon consultez 99_Config/logs.`],
  },
};

/** Adds `title` and `remedy` in the requested language (pt/en/fr). */
function describe(alert, lang = "pt") {
  const l = ["pt", "en", "fr"].includes(lang) ? lang : "pt";
  const ctx = { ...alert, label: LABELS[alert.provider] || "Captura", site: SITES[alert.provider] || "" };
  const fn = TEXT[alert.code]?.[l];
  const [title, remedy] = fn ? fn(ctx) : [alert.code, ""];
  return { ...alert, label: ctx.label, title, remedy };
}

module.exports = { computeCaptureAlerts, describe, compareVersions, LABELS };

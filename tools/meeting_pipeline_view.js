/*
 * Pipeline view renderer: capture -> voice gate -> STT -> filters -> transcript
 * -> copilot, drawn as an n8n-style canvas from GET /v1/meeting/pipeline.
 *
 * Used twice: inside the Meeting Assistant's bottom sheet, and by the standalone
 * page (/v1/meeting/pipeline/view). Everything is built with createElement /
 * textContent — event details and transcript quotes are user data and must
 * never be parsed as HTML.
 *
 * window.EBPipeline.mount(container) -> { start(), stop(), refresh() }
 */
(function () {
  "use strict";

  const SVGNS = "http://www.w3.org/2000/svg";
  const ICONS = { capture: "🎙️", gate: "🔊", stt: "📝", filters: "🧹", transcript: "📄", copilot: "💡" };
  const PROVIDER_NAMES = { soniox: "Soniox", deepgram: "Deepgram", "openai-realtime": "OpenAI RT" };
  const PROVIDER_COLORS = { soniox: "#27e08a", deepgram: "#88a4e6", "openai-realtime": "#c49bf2" };
  const X = { capture: 40, gate: 240, stt: 440, filters: 640, transcript: 840, copilot: 1040 };
  const NODE_W = 150, NODE_H = 132, Y = 96;

  // Chrome strings. [pt, en, fr]
  const S = {
    healthy: ["saudável", "healthy", "sain"],
    warn: ["atenção", "attention", "attention"],
    error: ["problema", "problem", "problème"],
    idle: ["parado", "idle", "inactif"],
    flowing: ["linha verde animada = dados passando agora · clique num nó para ver os detalhes", "animated green line = data flowing now · click a node for details", "ligne verte animée = données en cours · cliquez sur un nœud pour les détails"],
    tabNode: ["Desta etapa", "This stage", "Cette étape"],
    tabAll: ["Todos", "All", "Tous"],
    tabProblems: ["Só problemas", "Problems only", "Problèmes"],
    noEvents: ["Nenhum evento ainda.", "No events yet.", "Aucun événement."],
    state: ["Estado", "State", "État"],
    detail: ["Detalhe", "Detail", "Détail"],
    recording: ["Gravando", "Recording", "Enregistrement"],
    stopped: ["Parado", "Stopped", "Arrêté"],
    offline: ["O provider não respondeu. A tela volta sozinha quando ele estiver no ar.", "The provider did not answer. This view recovers on its own when it is back.", "Le provider ne répond pas. La vue se rétablit dès son retour."],
    updated: ["atualizado", "updated", "mis à jour"],
    provider: ["Provedor", "Provider", "Fournisseur"],
    words: ["Palavras", "Words", "Mots"],
    segments: ["Trechos", "Segments", "Segments"],
    suppressed: ["Descartados", "Suppressed", "Écartés"],
    switches: ["Trocas de provedor", "Provider switches", "Changements"],
    problems: ["Problemas (10 min)", "Problems (10 min)", "Problèmes (10 min)"],
    elapsed: ["Tempo", "Elapsed", "Durée"],
    last5: ["últimos 5 min", "last 5 min", "5 dernières min"],
    last10: ["Últimos 10 minutos", "Last 10 minutes", "10 dernières minutes"],
    now: ["agora", "now", "maintenant"],
    lastText: ["Último texto", "Last text", "Dernier texte"],
    mic: ["mic", "mic", "micro"],
    remote: ["remoto", "remote", "distant"],
    events: ["Eventos", "Events", "Événements"],
    whatIs: ["O que é", "What this is", "Ce que c’est"],
    whatToDo: ["O que fazer", "What to do", "Que faire"],
    introPurpose: ["Para que serve", "What it is for", "À quoi ça sert"],
    introPurposeText: [
      "Mostra, ao vivo, cada etapa do caminho da sua voz e da voz dos outros até virar texto: captura → filtro de voz → transcrição → filtros de texto → transcrição salva → Assistente de Respostas. A etapa vermelha ou amarela é onde está o problema.",
      "Shows, live, every step your voice and the others' voices take to become text: capture → voice gate → speech-to-text → text filters → saved transcript → Answer Assistant. The red or yellow stage is where the problem is.",
      "Montre, en direct, chaque étape que votre voix et celle des autres suivent pour devenir du texte : capture → filtre vocal → transcription → filtres de texte → transcription enregistrée → Assistant de réponses. L’étape rouge ou jaune est celle qui pose problème.",
    ],
    introHow: ["Como usar", "How to use it", "Comment l’utiliser"],
    introHowText: [
      "Clique numa etapa para ver o que ela é, o que fazer e os eventos dela. Na Captura de áudio há uma verificação passo a passo (microfone, som dos outros, saídas, fone Bluetooth). Na Transcrição (STT) você pode trocar de provedor na hora, sem perder o que já foi transcrito. Nada aqui precisa de configuração.",
      "Click a stage to see what it is, what to do and its events. Audio capture has a step-by-step check (microphone, the others' sound, outputs, Bluetooth headset). Speech-to-text lets you switch provider on the spot without losing what was already transcribed. Nothing here needs configuring.",
      "Cliquez sur une étape pour voir ce qu’elle est, que faire et ses événements. La Capture audio propose une vérification pas à pas (micro, son des autres, sorties, casque Bluetooth). La Transcription permet de changer de fournisseur sur-le-champ sans perdre ce qui est déjà transcrit. Rien à configurer ici.",
    ],
    checks: ["Verificação passo a passo — a primeira linha vermelha é onde o som se perde", "Step-by-step check — the first red line is where the sound is lost", "Vérification pas à pas — la première ligne rouge indique où le son se perd"],
    manual: ["Controle manual da transcrição", "Manual transcription control", "Contrôle manuel de la transcription"],
    auto: ["Automático", "Automatic", "Automatique"],
    use: ["Usar", "Use", "Utiliser"],
    reconnect: ["Reconectar", "Reconnect", "Reconnecter"],
    modeAuto: ["Modo automático: o sistema escolhe e troca sozinho.", "Automatic: the system picks and switches by itself.", "Automatique : le système choisit et change seul."],
    modePinned: ["Fixado por você em", "Pinned by you on", "Fixé par vous sur"],
    switching: ["Trocando…", "Switching…", "Changement…"],
    switched: ["Pronto.", "Done.", "Fait."],
    failed: ["Não foi possível:", "Could not switch:", "Impossible :"],
    onlyRecording: ["Os botões funcionam durante uma gravação.", "The buttons work while recording.", "Les boutons fonctionnent pendant un enregistrement."],
    noLoss: ["A troca abre o novo provedor antes de fechar o atual: nada do que já foi dito se perde.", "The new provider opens before the current one closes: nothing already said is lost.", "Le nouveau fournisseur s’ouvre avant la fermeture de l’actuel : rien n’est perdu."],
    fix: ["Resolver", "Fix", "Résoudre"],
    technical: ["técnico", "technical", "technique"],
    stageNames: [
      { capture: "Captura", gate: "Filtro de voz", stt: "STT", filters: "Filtros", transcript: "Transcrição", copilot: "Assistente de Respostas" },
      { capture: "Capture", gate: "Voice gate", stt: "STT", filters: "Filters", transcript: "Transcript", copilot: "Answer Assistant" },
      { capture: "Capture", gate: "Filtre vocal", stt: "STT", filters: "Filtres", transcript: "Transcription", copilot: "Assistant de réponses" },
    ],
  };
  const LANG = { pt: 0, en: 1, fr: 2 };

  const STYLE = `
  .pl { color: var(--foreground); font-family: var(--font-sans); font-size: 14px; display: flex; flex-direction: column; gap: 12px; min-height: 0; }
  .pl * { box-sizing: border-box; }
  .pl-summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; }
  .pl-kpi { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 8px 12px; min-width: 0; }
  .pl-kpi .k { font-size: 11px; color: var(--subtle-foreground); text-transform: uppercase; letter-spacing: .04em; }
  .pl-kpi .v { font-size: 18px; font-weight: 600; margin-top: 2px; font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pl-kpi .v.live { color: var(--primary); }
  .pl-kpi .v.bad { color: var(--destructive); }
  .pl-alerts { display: flex; gap: 8px; flex-wrap: wrap; }
  .pl-alert { border-radius: var(--radius-md); padding: 7px 12px; font-size: 13px; cursor: pointer; border: 1px solid transparent; background: none; font: inherit; text-align: left; }
  .pl-alert.warn { background: rgba(232,184,74,0.1); border-color: rgba(232,184,74,0.35); color: var(--warning); }
  .pl-alert.error { background: rgba(228,107,107,0.1); border-color: rgba(228,107,107,0.4); color: var(--destructive); }
  .pl-offline { padding: 10px 12px; border-radius: var(--radius-md); background: rgba(228,107,107,0.1); color: var(--destructive); font-size: 13px; }
  .pl-main { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 12px; min-height: 0; }
  @media (max-width: 1000px) { .pl-main { grid-template-columns: 1fr; } }
  .pl-canvas { border-radius: var(--radius-lg); background-color: var(--background); border: 1px solid var(--border);
    background-image: radial-gradient(rgba(255,255,255,0.08) 1px, transparent 1px); background-size: 20px 20px; padding: 4px; min-width: 0; }
  .pl svg { display: block; width: 100%; height: auto; }
  .pl .edge { fill: none; stroke: var(--border-strong); stroke-width: 2; }
  .pl .edge.flow { stroke: var(--primary); stroke-dasharray: 7 6; animation: plflow .7s linear infinite; }
  @keyframes plflow { to { stroke-dashoffset: -13; } }
  .pl .port { fill: var(--subtle-foreground); }
  .pl .tool-edge { fill: none; stroke: var(--subtle-foreground); stroke-width: 1.5; stroke-dasharray: 4 4; }
  .pl .tool-edge.active { stroke: var(--primary); }
  .pl .node { cursor: pointer; outline: none; }
  .pl .node rect.box { fill: var(--panel); stroke: var(--border-strong); stroke-width: 2; }
  .pl .node:hover rect.box, .pl .node:focus rect.box { fill: var(--panel-hover); }
  .pl .node.selected rect.box { stroke-width: 3.5; }
  .pl .node.ok rect.box { stroke: var(--primary-muted); }
  .pl .node.warn rect.box { stroke: var(--warning); }
  .pl .node.error rect.box { stroke: var(--destructive); }
  .pl .node .glow { fill: none; stroke-width: 10; opacity: .12; }
  .pl .node.warn .glow { stroke: var(--warning); } .pl .node.error .glow { stroke: var(--destructive); } .pl .node.ok .glow, .pl .node.idle .glow { stroke: none; }
  .pl .node .icon { font-size: 30px; }
  .pl .node .kpi { fill: var(--foreground); font-size: 13px; font-family: var(--font-mono); font-weight: 500; }
  .pl .node .title { fill: var(--foreground); font-size: 15px; font-weight: 600; }
  .pl .node .sub { fill: var(--subtle-foreground); font-size: 12px; }
  .pl .spark { fill: rgba(39,224,138,0.18); stroke: var(--primary-muted); stroke-width: 1.5; }
  .pl .node.warn .spark { fill: rgba(232,184,74,0.15); stroke: var(--warning); }
  .pl .node.error .spark { fill: rgba(228,107,107,0.15); stroke: var(--destructive); }
  .pl .lvl-bg { fill: rgba(255,255,255,0.07); } .pl .lvl-mic { fill: var(--primary); } .pl .lvl-loop { fill: var(--info); }
  .pl .lvl-label { fill: var(--subtle-foreground); font-size: 10px; }
  .pl .dot.ok { fill: var(--primary); } .pl .dot.warn { fill: var(--warning); } .pl .dot.error { fill: var(--destructive); } .pl .dot.idle { fill: var(--subtle-foreground); }
  .pl .dot.pulse { animation: plpulse 1.2s ease-in-out infinite; transform-box: fill-box; transform-origin: center; }
  @keyframes plpulse { 50% { opacity: .35; } }
  @media (prefers-reduced-motion: reduce) { .pl .edge.flow, .pl .dot.pulse { animation: none; } }
  .pl .prov circle { fill: var(--panel); stroke: var(--border-strong); stroke-width: 2; }
  .pl .prov.active circle { stroke: var(--primary); fill: rgba(39,224,138,0.12); }
  .pl .prov.cooldown circle { stroke: var(--warning); }
  .pl .prov.missing_key circle { stroke: var(--destructive); }
  .pl .prov text { fill: var(--muted-foreground); font-size: 12px; }
  .pl .prov .pname { fill: var(--foreground); font-size: 13px; font-weight: 500; }
  .pl .tl-axis { fill: var(--subtle-foreground); font-size: 11px; }
  .pl .tl-line { stroke: var(--border-strong); stroke-width: 1; }
  .pl .tl-title { fill: var(--muted-foreground); font-size: 12px; font-weight: 500; }
  .pl .tl-mark.warn { fill: var(--warning); } .pl .tl-mark.error { fill: var(--destructive); }
  .pl-legend { display: flex; gap: 14px; flex-wrap: wrap; color: var(--subtle-foreground); font-size: 12px; padding: 6px 4px 0; }
  .pl-legend i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 5px; vertical-align: -1px; }
  .pl-side { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 14px; display: flex; flex-direction: column; gap: 12px; min-width: 0; min-height: 0; }
  .pl-side h2 { font-size: 15px; font-weight: 600; display: flex; align-items: center; gap: 8px; margin: 0; }
  .pl-pill { font-size: 11px; padding: 2px 8px; border-radius: var(--radius-full); background: rgba(255,255,255,0.06); color: var(--muted-foreground); font-weight: 500; }
  .pl-pill.ok { color: var(--primary); background: rgba(39,224,138,0.1); } .pl-pill.warn { color: var(--warning); background: rgba(232,184,74,0.1); } .pl-pill.error { color: var(--destructive); background: rgba(228,107,107,0.1); }
  .pl-reason { font-size: 13px; padding: 8px 10px; border-radius: var(--radius-md); }
  .pl-reason.warn { color: var(--warning); background: rgba(232,184,74,0.08); } .pl-reason.error { color: var(--destructive); background: rgba(228,107,107,0.08); }
  .pl-quote { font-size: 13px; line-height: 1.5; color: var(--muted-foreground); border-left: 3px solid var(--primary-muted); padding: 4px 10px; font-style: italic; overflow-wrap: anywhere; }
  .pl-caption { font-size: 11px; color: var(--subtle-foreground); }
  .pl table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .pl td { padding: 5px 0; border-bottom: 1px solid var(--border); vertical-align: top; }
  .pl td:last-child { text-align: right; font-family: var(--font-mono); color: var(--foreground); overflow-wrap: anywhere; padding-left: 10px; }
  .pl td:first-child { color: var(--muted-foreground); }
  .pl-tabs { display: flex; gap: 4px; background: rgba(255,255,255,0.04); padding: 3px; border-radius: var(--radius-md); }
  .pl-tabs button { flex: 1; background: none; border: 0; color: var(--muted-foreground); padding: 6px; border-radius: var(--radius-sm); cursor: pointer; font: inherit; font-size: 12.5px; }
  .pl-tabs button.active { background: var(--panel-hover); color: var(--foreground); }
  .pl-events { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; overflow-y: auto; max-height: 40vh; }
  .pl-events li { padding: 7px 8px; border-radius: var(--radius-sm); font-size: 12px; border-left: 3px solid var(--border-strong); background: rgba(255,255,255,0.02); }
  .pl-events li.warn { border-left-color: var(--warning); } .pl-events li.error { border-left-color: var(--destructive); }
  .pl-ev-head { display: flex; gap: 8px; align-items: baseline; }
  .pl-ev-time { color: var(--subtle-foreground); font-family: var(--font-mono); }
  .pl-ev-name { font-weight: 500; }
  .pl-ev-stage { margin-left: auto; color: var(--subtle-foreground); font-size: 11px; }
  .pl-ev-detail { color: var(--muted-foreground); font-family: var(--font-mono); font-size: 11px; margin-top: 3px; overflow-wrap: anywhere; }
  .pl-explain { font-size: 13px; line-height: 1.5; color: var(--muted-foreground); }
  .pl-explain b, .pl-advice b { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--subtle-foreground); margin-bottom: 2px; font-weight: 600; }
  .pl-intro { display: flex; flex-wrap: wrap; gap: 8px 18px; font-size: 12.5px; line-height: 1.5; color: var(--muted-foreground); padding: 8px 10px; border-radius: var(--radius-md); border: 1px solid var(--border); background: rgba(255,255,255,0.02); }
  .pl-intro > div { flex: 1 1 320px; min-width: 0; }
  .pl-intro b { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--subtle-foreground); font-weight: 600; }
  .pl-checks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .pl-checks-title { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--subtle-foreground); font-weight: 600; }
  .pl-checks li { display: grid; grid-template-columns: 14px 1fr; gap: 2px 8px; font-size: 13px; line-height: 1.45; }
  .pl-checks .dot { width: 10px; height: 10px; border-radius: 50%; margin-top: 4px; background: var(--subtle-foreground); }
  .pl-checks li.ok .dot { background: var(--success, #5fbf8f); }
  .pl-checks li.warn .dot { background: var(--warning); }
  .pl-checks li.error .dot { background: var(--destructive); }
  .pl-checks .lbl { font-weight: 600; }
  .pl-checks .det { grid-column: 2; color: var(--muted-foreground); font-size: 12.5px; overflow-wrap: anywhere; }
  .pl-checks .fix { grid-column: 2; font-size: 12.5px; padding: 6px 8px; border-radius: var(--radius-sm); background: rgba(136,164,230,0.08); border: 1px solid rgba(136,164,230,0.25); }
  .pl-advice { font-size: 13px; line-height: 1.5; padding: 8px 10px; border-radius: var(--radius-md); background: rgba(136,164,230,0.08); border: 1px solid rgba(136,164,230,0.25); }
  .pl-controls { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: var(--radius-md); border: 1px solid var(--border-strong); background: rgba(255,255,255,0.02); }
  .pl-controls .row { display: flex; flex-wrap: wrap; gap: 6px; }
  .pl-controls button { font: inherit; font-size: 12.5px; padding: 6px 10px; border-radius: var(--radius-sm); border: 1px solid var(--border-strong); background: var(--panel-hover); color: var(--foreground); cursor: pointer; }
  .pl-controls button:hover:not(:disabled) { border-color: var(--primary-muted); }
  .pl-controls button.on { border-color: var(--primary); color: var(--primary); }
  .pl-controls button:disabled { opacity: .5; cursor: default; }
  .pl-controls .note { font-size: 12px; color: var(--subtle-foreground); }
  .pl-controls .msg { font-size: 12.5px; }
  .pl-controls .msg.bad { color: var(--destructive); }
  .pl-ev-plain { font-size: 12.5px; color: var(--foreground); }
  .pl-ev-tech { color: var(--subtle-foreground); font-family: var(--font-mono); font-size: 10.5px; }
  .pl-alert .fix { margin-left: 8px; text-decoration: underline; }
  .pl-empty { color: var(--subtle-foreground); font-size: 13px; padding: 6px 0; border: 0 !important; background: none !important; }
  `;

  function el(tag, attrs = {}, parent) {
    const node = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (parent) parent.appendChild(node);
    return node;
  }
  function svgText(parent, x, y, value, cls, anchor = "middle") {
    const t = el("text", { x, y, class: cls, "text-anchor": anchor }, parent);
    t.textContent = value;
    return t;
  }
  function h(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  const clip = (value, n) => { const s = String(value || ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  const hhmmss = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour12: false });

  function sparkPath(series, x, y, w, hgt) {
    const max = Math.max(1, ...series);
    const step = w / (series.length - 1 || 1);
    let d = `M${x},${y + hgt}`;
    series.forEach((value, i) => { d += ` L${(x + i * step).toFixed(1)},${(y + hgt - (value / max) * hgt).toFixed(1)}`; });
    return `${d} L${x + w},${y + hgt} Z`;
  }

  function mount(container, options = {}) {
    if (!document.getElementById("pl-style")) {
      const style = document.createElement("style");
      style.id = "pl-style";
      style.textContent = STYLE;
      document.head.appendChild(style);
    }
    const root = h("div", "pl");
    container.replaceChildren(root);

    const intro = h("div", "pl-intro");
    const summary = h("div", "pl-summary");
    const offline = h("div", "pl-offline"); offline.hidden = true;
    const alerts = h("div", "pl-alerts");
    const main = h("div", "pl-main");
    const left = h("div");
    const canvasWrap = h("div", "pl-canvas");
    const svg = el("svg", { viewBox: "0 0 1240 470", role: "img" });
    const timeline = el("svg", { viewBox: "0 0 1240 96", role: "img" });
    canvasWrap.append(svg, timeline);
    const legend = h("div", "pl-legend");
    left.append(canvasWrap, legend);
    const side = h("aside", "pl-side");
    main.append(left, side);
    root.append(intro, summary, offline, alerts, main);

    let last = null;
    let selected = null;
    let scope = "node";
    let timer = null;
    let L = (key) => S[key][0];

    function render(data) {
      const li = LANG[data.language] ?? 0;
      L = (key) => S[key][li];
      const purpose = h("div"); purpose.append(h("b", null, L("introPurpose")), document.createTextNode(L("introPurposeText")));
      const how = h("div"); how.append(h("b", null, L("introHow")), document.createTextNode(L("introHowText")));
      intro.replaceChildren(purpose, how);
      renderSummary(data);
      renderAlerts(data);
      if (!selected) {
        const troubled = data.nodes.find((n) => n.status === "error") || data.nodes.find((n) => n.status === "warn");
        selected = troubled ? troubled.id : "stt";
      }
      renderCanvas(data);
      renderTimeline(data);
      renderLegend();
      renderSide(data);
    }

    function kpi(label, value, cls = "") {
      const card = h("div", "pl-kpi");
      card.append(h("div", "k", label), h("div", `v ${cls}`, value));
      return card;
    }

    function renderSummary(data) {
      const s = data.summary || {};
      let elapsed = "—";
      if (data.recording && data.startedAt) {
        const secs = Math.max(0, Math.floor((Date.now() - Date.parse(data.startedAt)) / 1000));
        elapsed = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
      }
      summary.replaceChildren(
        kpi(data.recording ? L("recording") : L("stopped"), elapsed, data.recording ? "live" : ""),
        kpi(L("provider"), s.provider ? (PROVIDER_NAMES[s.provider] || s.provider) : "—", s.provider ? "live" : ""),
        kpi(L("words"), String(s.words ?? 0)),
        kpi(L("segments"), String(s.segments ?? 0)),
        kpi(L("suppressed"), String(s.suppressed ?? 0)),
        kpi(L("switches"), String(s.switches ?? 0)),
        kpi(L("problems"), String(s.problems ?? 0), s.problems ? "bad" : ""),
      );
    }

    function renderAlerts(data) {
      alerts.replaceChildren();
      const names = S.stageNames[LANG[data.language] ?? 0];
      for (const a of data.alerts) {
        const b = h("button", `pl-alert ${a.level}`, `${ICONS[a.stage] || ""} ${names[a.stage] || a.stage}: ${a.text}`);
        b.appendChild(h("span", "fix", `${L("fix")} →`));
        b.addEventListener("click", () => { selected = a.stage; scope = "node"; render(last); });
        alerts.appendChild(b);
      }
    }

    function renderCanvas(data) {
      svg.replaceChildren();
      const byId = Object.fromEntries(data.nodes.map((n) => [n.id, n]));
      for (const edge of data.edges) {
        const x1 = X[edge.from] + NODE_W, x2 = X[edge.to], y = Y + NODE_H / 2;
        const mid = (x1 + x2) / 2;
        el("path", { d: `M${x1},${y} C${mid},${y} ${mid},${y} ${x2 - 8},${y}`, class: `edge${edge.flowing ? " flow" : ""}` }, svg);
        el("path", { d: `M${x2 - 9},${y - 6} L${x2},${y} L${x2 - 9},${y + 6} Z`, class: "port" }, svg);
      }

      const providers = (byId.stt && byId.stt.providers) || [];
      providers.forEach((p, i) => {
        const cx = X.stt + NODE_W / 2 + (i - (providers.length - 1) / 2) * 120;
        const cy = 392;
        const sx = X.stt + NODE_W / 2 + (i - (providers.length - 1) / 2) * 34;
        el("path", { d: `M${sx},${Y + NODE_H} C${sx},${Y + NODE_H + 60} ${cx},${cy - 90} ${cx},${cy - 32}`, class: `tool-edge${p.active ? " active" : ""}` }, svg);
        const g = el("g", { class: `prov ${p.state}` }, svg);
        el("circle", { cx, cy, r: 30 }, g);
        const glyph = { active: "●", cooldown: "⏸", missing_key: "✕", standby: "○" }[p.state] || "○";
        svgText(g, cx, cy + 5, glyph, "pname");
        svgText(g, cx, cy + 50, PROVIDER_NAMES[p.id] || p.id, "pname");
        svgText(g, cx, cy + 66, clip(p.detail || p.label || p.state, 26));
      });

      for (const node of data.nodes) {
        const x = X[node.id];
        const g = el("g", { class: `node ${node.status}${selected === node.id ? " selected" : ""}`, tabindex: 0, role: "button", "aria-label": `${node.title}: ${node.reason || node.status}` }, svg);
        el("rect", { x: x - 4, y: Y - 4, width: NODE_W + 8, height: NODE_H + 8, rx: 22, class: "glow" }, g);
        el("rect", { x, y: Y, width: NODE_W, height: NODE_H, rx: 18, class: "box" }, g);
        svgText(g, x + NODE_W / 2, Y + 42, ICONS[node.id] || "•", "icon");
        svgText(g, x + NODE_W / 2, Y + 70, clip(node.kpi || "", 20), "kpi");
        if (node.levels) {
          // Two live level bars: the local mic and the far end (loopback).
          const bw = NODE_W - 50;
          [["mic", node.levels.mic, "lvl-mic", L("mic")], ["loop", node.levels.loop, "lvl-loop", L("remote")]].forEach(([, value, cls, label], row) => {
            const by = Y + 86 + row * 16;
            svgText(g, x + 12, by + 7, label, "lvl-label", "start");
            el("rect", { x: x + 44, y: by, width: bw, height: 7, rx: 3.5, class: "lvl-bg" }, g);
            el("rect", { x: x + 44, y: by, width: Math.max(0, Math.min(1, value * 4)) * bw, height: 7, rx: 3.5, class: cls }, g);
          });
        } else if (node.series) {
          el("path", { d: sparkPath(node.series, x + 14, Y + 84, NODE_W - 28, 32), class: "spark" }, g);
        }
        el("circle", { cx: x + NODE_W - 14, cy: Y + 14, r: 6, class: `dot ${node.status}${node.status === "ok" && data.recording ? " pulse" : ""}` }, g);
        svgText(g, x + NODE_W / 2, Y + NODE_H + 24, node.title, "title");
        svgText(g, x + NODE_W / 2, Y + NODE_H + 42, clip(node.subtitle || "", 28), "sub");
        const title = el("title", {}, g); title.textContent = node.reason || node.subtitle || node.title;
        const choose = () => { selected = node.id; scope = "node"; render(last); };
        g.addEventListener("click", choose);
        g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(); } });
      }
    }

    function renderTimeline(data) {
      timeline.replaceChildren();
      const tl = data.timeline;
      if (!tl) return;
      const x0 = 40, x1 = 1200, span = tl.end - tl.start;
      const px = (at) => x0 + ((at - tl.start) / span) * (x1 - x0);
      svgText(timeline, x0, 14, L("last10"), "tl-title", "start");
      el("line", { x1: x0, y1: 70, x2: x1, y2: 70, class: "tl-line" }, timeline);
      for (let m = 10; m >= 0; m -= 2) {
        const x = px(tl.end - m * 60_000);
        el("line", { x1: x, y1: 66, x2: x, y2: 74, class: "tl-line" }, timeline);
        svgText(timeline, x, 88, m === 0 ? L("now") : `-${m}m`, "tl-axis");
      }
      for (const band of tl.providers || []) {
        const r = el("rect", { x: px(band.start), y: 24, width: Math.max(2, px(band.end) - px(band.start)), height: 12, rx: 3,
          fill: PROVIDER_COLORS[band.provider] || "#888", opacity: 0.55 }, timeline);
        const t = el("title", {}, r); t.textContent = PROVIDER_NAMES[band.provider] || band.provider;
      }
      for (const mark of tl.marks || []) {
        const c = el("circle", { cx: px(mark.at), cy: 52, r: 5, class: `tl-mark ${mark.level}` }, timeline);
        const t = el("title", {}, c); t.textContent = `${hhmmss(mark.at)} · ${mark.name}`;
        c.style.cursor = "pointer";
        c.addEventListener("click", () => { selected = mark.stage; scope = "node"; render(last); });
      }
    }

    function renderLegend() {
      legend.replaceChildren();
      [["var(--primary)", L("healthy")], ["var(--warning)", L("warn")], ["var(--destructive)", L("error")], ["var(--subtle-foreground)", L("idle")]].forEach(([color, label]) => {
        const span = h("span"); const i = h("i"); i.style.background = color; span.append(i, label); legend.appendChild(span);
      });
      Object.entries(PROVIDER_COLORS).forEach(([id, color]) => {
        const span = h("span"); const i = h("i"); i.style.background = color; i.style.opacity = "0.6"; span.append(i, PROVIDER_NAMES[id]); legend.appendChild(span);
      });
      legend.appendChild(h("span", null, L("flowing")));
    }

    // Manual STT control. The state survives re-renders (the panel is rebuilt
    // every second), so a pending switch keeps showing "Switching…".
    let controlMessage = null;
    let switching = null;
    function renderControls(controls) {
      const box = h("div", "pl-controls");
      box.appendChild(h("b", null, L("manual")));
      box.appendChild(h("div", "note", controls.pin ? `${L("modePinned")} ${(controls.options.find((o) => o.id === controls.pin) || {}).name || controls.pin}.` : L("modeAuto")));
      const row = h("div", "row");
      const autoBtn = h("button", controls.pin ? "" : "on", L("auto"));
      autoBtn.disabled = !controls.recording || !!switching;
      autoBtn.addEventListener("click", () => doSwitch("auto"));
      row.appendChild(autoBtn);
      for (const option of controls.options) {
        const isCurrent = controls.current === option.id;
        const label = isCurrent ? `${L("reconnect")} ${option.name}` : `${L("use")} ${option.name}`;
        const b = h("button", isCurrent && controls.pin === option.id ? "on" : "", label);
        b.title = option.detail || option.label || "";
        b.disabled = !controls.recording || !!switching || option.state === "missing_key";
        b.addEventListener("click", () => doSwitch(option.id));
        row.appendChild(b);
      }
      box.appendChild(row);
      if (!controls.recording) box.appendChild(h("div", "note", L("onlyRecording")));
      else box.appendChild(h("div", "note", L("noLoss")));
      if (switching) box.appendChild(h("div", "msg", L("switching")));
      else if (controlMessage) box.appendChild(h("div", `msg ${controlMessage.ok ? "" : "bad"}`, controlMessage.text));
      return box;
    }
    async function doSwitch(provider) {
      switching = provider;
      controlMessage = null;
      if (last) render(last);
      try {
        const response = await fetch("/v1/meeting/stt/switch", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider }),
        });
        const result = await response.json();
        controlMessage = result.ok ? { ok: true, text: L("switched") } : { ok: false, text: `${L("failed")} ${result.error || response.status}` };
      } catch (error) {
        controlMessage = { ok: false, text: `${L("failed")} ${error.message}` };
      } finally {
        switching = null;
        refresh();
      }
    }

    function renderSide(data) {
      const node = data.nodes.find((n) => n.id === selected) || data.nodes[0];
      const statusLabel = { ok: L("healthy"), warn: L("warn"), error: L("error"), idle: L("idle") }[node.status] || node.status;
      const head = h("h2");
      head.append(h("span", null, `${ICONS[node.id]} ${node.title}`), h("span", `pl-pill ${node.status}`, statusLabel));
      const parts = [head];
      if (node.reason) parts.push(h("div", `pl-reason ${node.status}`, node.reason));
      if (node.advice) {
        const advice = h("div", "pl-advice");
        advice.append(h("b", null, L("whatToDo")), document.createTextNode(node.advice));
        parts.push(advice);
      }
      if (node.checks && node.checks.length) {
        parts.push(h("div", "pl-checks-title", L("checks")));
        const list = h("ol", "pl-checks");
        for (const check of node.checks) {
          const item = h("li", check.status);
          item.append(h("span", "dot"), h("span", "lbl", check.label));
          if (check.detail) item.appendChild(h("span", "det", check.detail));
          if (check.fix) item.appendChild(h("span", "fix", check.fix));
          list.appendChild(item);
        }
        parts.push(list);
      }
      if (node.controls) parts.push(renderControls(node.controls));
      if (node.explain) {
        const explain = h("div", "pl-explain");
        explain.append(h("b", null, L("whatIs")), document.createTextNode(node.explain));
        parts.push(explain);
      }
      if (node.series) {
        const box = h("div");
        const s = el("svg", { viewBox: "0 0 300 60", role: "img" });
        el("path", { d: sparkPath(node.series, 0, 4, 300, 52), class: "spark" }, s);
        const wrapper = h("div", `node ${node.status}`); wrapper.appendChild(s);
        box.append(wrapper, h("div", "pl-caption", L("last5")));
        parts.push(box);
      }
      if (node.quote) {
        parts.push(h("div", "pl-caption", L("lastText")));
        parts.push(h("div", "pl-quote", node.quote));
      }
      const table = h("table");
      for (const [label, value] of [[L("state"), statusLabel], [L("detail"), node.subtitle || "—"], ...node.metrics]) {
        const tr = h("tr"); tr.append(h("td", null, label), h("td", null, value)); table.appendChild(tr);
      }
      parts.push(table);

      const tabs = h("div", "pl-tabs");
      [["node", L("tabNode")], ["all", L("tabAll")], ["problems", L("tabProblems")]].forEach(([id, label]) => {
        const b = h("button", scope === id ? "active" : "", label);
        b.addEventListener("click", () => { scope = id; render(last); });
        tabs.appendChild(b);
      });
      parts.push(tabs);

      const names = S.stageNames[LANG[data.language] ?? 0];
      const list = h("ul", "pl-events");
      const events = data.events.filter((e) => scope === "all" || (scope === "problems" ? e.level !== "info" : e.stage === node.id));
      if (!events.length) list.appendChild(h("li", "pl-empty", L("noEvents")));
      for (const e of events.slice(0, 150)) {
        const item = h("li", e.level);
        const head2 = h("div", "pl-ev-head");
        head2.append(h("span", "pl-ev-time", hhmmss(e.at)), h("span", "pl-ev-name", e.name), h("span", "pl-ev-stage", names[e.stage] || e.stage));
        item.appendChild(head2);
        if (e.plain) item.appendChild(h("div", "pl-ev-plain", e.plain));
        if (e.detail) item.appendChild(h("div", "pl-ev-detail", e.detail));
        list.appendChild(item);
      }
      parts.push(list);
      side.replaceChildren(...parts);
    }

    async function refresh() {
      try {
        const response = await fetch("/v1/meeting/pipeline", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        last = await response.json();
        offline.hidden = true;
        render(last);
        if (options.onUpdate) options.onUpdate(last);
      } catch {
        offline.textContent = L("offline");
        offline.hidden = false;
      }
    }

    // Polls only while visible. The history lives on the server, so coming
    // back to a hidden tab shows everything that happened meanwhile.
    function tick() { if (document.visibilityState === "visible") refresh(); }
    function start() { stop(); refresh(); timer = setInterval(tick, 1000); }
    function stop() { if (timer) clearInterval(timer); timer = null; }

    function select(stage) { selected = stage; scope = "node"; if (last) render(last); }

    return { start, stop, refresh, select };
  }

  window.EBPipeline = { mount };
}());

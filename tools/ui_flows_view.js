/*
 * Renders GET /v1/flows: for each EB-Web menu, the path its information takes
 * from source to screen. Cards are HTML (so text wraps), arrows are an SVG
 * overlay measured from the cards' real positions.
 *
 * window.EBFlows.mount(container, { tab }) -> { refresh(), select(tab) }
 * All text goes through textContent — status messages quote provider errors.
 */
(function () {
  "use strict";

  const KIND_ICON = { source: "📥", process: "⚙️", store: "🗄️", api: "🔌", screen: "🖥️" };
  const UI = {
    pt: { tech: "Técnico", status: "Estado agora", fix: "Como resolver", none: "Sem problema conhecido.", click: "Clique num cartão para ver os detalhes técnicos.", offline: "O servidor local não respondeu.", pipeline: "Ao vivo, etapa por etapa: abra o 🧭 Pipeline dentro de Reuniões." },
    en: { tech: "Technical", status: "Status now", fix: "How to fix", none: "No known problem.", click: "Click a card for the technical details.", offline: "The local server did not answer.", pipeline: "Live, stage by stage: open the 🧭 Pipeline inside Meetings." },
    fr: { tech: "Technique", status: "État actuel", fix: "Comment corriger", none: "Aucun problème connu.", click: "Cliquez sur une carte pour les détails techniques.", offline: "Le serveur local n’a pas répondu.", pipeline: "En direct, étape par étape : ouvrez le 🧭 Pipeline dans Réunions." },
  };

  const STYLE = `
  .fl { color: var(--foreground); font-family: var(--font-sans); display: flex; flex-direction: column; gap: 12px; }
  .fl * { box-sizing: border-box; }
  .fl-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .fl-tabs button { font: inherit; font-size: 13px; padding: 6px 12px; border-radius: var(--radius-full); border: 1px solid var(--border-strong); background: var(--panel); color: var(--muted-foreground); cursor: pointer; }
  .fl-tabs button.active { color: var(--primary-foreground); background: var(--primary); border-color: var(--primary); font-weight: 600; }
  .fl-tabs button .bad { color: var(--destructive); margin-left: 4px; }
  .fl-tabs button.active .bad { color: #6b0f0f; }
  .fl-summary { font-size: 14px; color: var(--muted-foreground); line-height: 1.5; max-width: 900px; }
  .fl-note { font-size: 12.5px; color: var(--subtle-foreground); }
  .fl-main { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 12px; }
  @media (max-width: 1000px) { .fl-main { grid-template-columns: 1fr; } }
  .fl-canvas { position: relative; overflow-x: auto; border-radius: var(--radius-lg); border: 1px solid var(--border); padding: 14px;
    background-color: var(--background); background-image: radial-gradient(rgba(255,255,255,0.08) 1px, transparent 1px); background-size: 20px 20px; }
  .fl-cols { position: relative; display: grid; grid-template-columns: repeat(5, minmax(150px, 1fr)); gap: 30px; min-width: 860px; z-index: 1; }
  .fl-col { display: flex; flex-direction: column; gap: 14px; justify-content: center; }
  .fl-colhead { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: var(--subtle-foreground); text-align: center; margin-bottom: 2px; }
  .fl-card { position: relative; background: var(--panel); border: 2px solid var(--border-strong); border-radius: 14px; padding: 10px 12px; cursor: pointer; text-align: left; font: inherit; color: inherit; }
  .fl-card:hover, .fl-card:focus { background: var(--panel-hover); outline: none; }
  .fl-card.selected { border-width: 3px; }
  .fl-card.ok { border-color: var(--primary-muted); } .fl-card.warn { border-color: var(--warning); } .fl-card.error { border-color: var(--destructive); } .fl-card.off { border-color: var(--subtle-foreground); border-style: dashed; }
  .fl-card .h { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 14px; }
  .fl-card .h .dot { margin-left: auto; width: 9px; height: 9px; border-radius: 50%; flex: none; }
  .fl-card.ok .dot { background: var(--primary); } .fl-card.warn .dot { background: var(--warning); } .fl-card.error .dot { background: var(--destructive); } .fl-card.off .dot { background: var(--subtle-foreground); }
  .fl-card .x { font-size: 12.5px; color: var(--muted-foreground); line-height: 1.4; margin-top: 4px; }
  .fl-card .s { font-size: 11.5px; margin-top: 6px; line-height: 1.35; }
  .fl-card.warn .s { color: var(--warning); } .fl-card.error .s { color: var(--destructive); } .fl-card.ok .s { color: var(--primary-soft); } .fl-card.off .s { color: var(--subtle-foreground); }
  .fl-svg { position: absolute; inset: 0; pointer-events: none; z-index: 0; overflow: visible; }
  .fl-svg path.e { fill: none; stroke: var(--border-strong); stroke-width: 2; }
  .fl-svg path.a { fill: var(--subtle-foreground); }
  .fl-side { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 14px; display: flex; flex-direction: column; gap: 10px; align-self: start; }
  .fl-side h3 { margin: 0; font-size: 15px; }
  .fl-side .lbl { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--subtle-foreground); }
  .fl-side .tech { font-family: var(--font-mono); font-size: 12px; color: var(--foreground); overflow-wrap: anywhere; background: rgba(255,255,255,0.03); border-radius: var(--radius-sm); padding: 6px 8px; }
  .fl-side .fix { font-size: 13px; padding: 8px 10px; border-radius: var(--radius-md); background: rgba(136,164,230,0.08); border: 1px solid rgba(136,164,230,0.25); }
  .fl-offline { padding: 10px 12px; border-radius: var(--radius-md); background: rgba(228,107,107,0.1); color: var(--destructive); font-size: 13px; }
  `;

  function h(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function mount(container, options = {}) {
    if (!document.getElementById("fl-style")) {
      const style = h("style"); style.id = "fl-style"; style.textContent = STYLE; document.head.appendChild(style);
    }
    const root = h("div", "fl");
    container.replaceChildren(root);
    let data = null;
    let current = options.tab || null;
    let selected = null;

    const ui = () => UI[(data && data.language) || "pt"] || UI.pt;

    function flow() {
      if (!data) return null;
      return data.flows.find((f) => f.tab === current || f.id === current) || data.flows[0];
    }

    function render() {
      root.replaceChildren();
      if (!data) return;
      const active = flow();
      current = active.tab;

      const tabs = h("div", "fl-tabs");
      for (const f of data.flows) {
        const bad = f.steps.filter((s) => s.status && (s.status.state === "error" || s.status.state === "warn")).length;
        const b = h("button", f.id === active.id ? "active" : "", f.title);
        if (bad) b.appendChild(h("span", "bad", `● ${bad}`));
        b.addEventListener("click", () => { current = f.tab; selected = null; render(); });
        tabs.appendChild(b);
      }
      root.append(tabs, h("div", "fl-summary", active.summary));
      if (active.id === "meetings") root.appendChild(h("div", "fl-note", ui().pipeline));

      const main = h("div", "fl-main");
      const canvas = h("div", "fl-canvas");
      const cols = h("div", "fl-cols");
      const cards = {};
      for (const kind of data.kinds) {
        const col = h("div", "fl-col");
        col.appendChild(h("div", "fl-colhead", kind.label));
        for (const step of active.steps.filter((s) => s.kind === kind.id)) {
          const state = step.status ? step.status.state : "";
          const card = h("button", `fl-card ${state}${selected === step.id ? " selected" : ""}`);
          const head = h("div", "h");
          head.append(h("span", null, KIND_ICON[step.kind] || "•"), h("span", null, step.title));
          if (state) head.appendChild(h("span", "dot"));
          card.append(head, h("div", "x", step.text));
          if (step.status && step.status.message) card.appendChild(h("div", "s", step.status.message));
          card.addEventListener("click", () => { selected = step.id; render(); });
          cards[step.id] = card;
          col.appendChild(card);
        }
        cols.appendChild(col);
      }
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "fl-svg");
      canvas.append(svg, cols);
      main.appendChild(canvas);
      main.appendChild(side(active));
      root.appendChild(main);
      requestAnimationFrame(() => drawEdges(svg, canvas, cards, active.edges));
    }

    function drawEdges(svg, canvas, cards, edges) {
      svg.replaceChildren();
      const base = canvas.getBoundingClientRect();
      const sx = canvas.scrollLeft;
      svg.setAttribute("width", canvas.scrollWidth);
      svg.setAttribute("height", canvas.scrollHeight);
      for (const [from, to] of edges) {
        const a = cards[from], b = cards[to];
        if (!a || !b) continue;
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        const forward = rb.left >= ra.right - 2;
        let x1, y1, x2, y2;
        if (forward) { x1 = ra.right; x2 = rb.left; y1 = ra.top + ra.height / 2; y2 = rb.top + rb.height / 2; }
        else { x1 = ra.left + ra.width / 2; x2 = rb.left + rb.width / 2; y1 = ra.top; y2 = rb.bottom; if (rb.left === ra.left && rb.top > ra.top) { y1 = ra.bottom; y2 = rb.top; } }
        x1 += sx - base.left; x2 += sx - base.left; y1 -= base.top; y2 -= base.top;
        const mid = (x1 + x2) / 2;
        const d = forward ? `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2 - 7},${y2}` : `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`;
        const path = document.createElementNS(svg.namespaceURI, "path"); path.setAttribute("d", d); path.setAttribute("class", "e"); svg.appendChild(path);
        if (forward) {
          const arrow = document.createElementNS(svg.namespaceURI, "path");
          arrow.setAttribute("d", `M${x2 - 8},${y2 - 5} L${x2},${y2} L${x2 - 8},${y2 + 5} Z`); arrow.setAttribute("class", "a"); svg.appendChild(arrow);
        }
      }
    }

    function side(active) {
      const box = h("aside", "fl-side");
      const step = active.steps.find((s) => s.id === selected);
      if (!step) { box.appendChild(h("div", "fl-note", ui().click)); return box; }
      box.appendChild(h("h3", null, `${KIND_ICON[step.kind] || ""} ${step.title}`));
      box.appendChild(h("div", null, step.text));
      box.appendChild(h("div", "lbl", ui().status));
      box.appendChild(h("div", null, step.status ? step.status.message : ui().none));
      if (step.status && step.status.fix) { box.appendChild(h("div", "lbl", ui().fix)); box.appendChild(h("div", "fix", step.status.fix)); }
      box.appendChild(h("div", "lbl", ui().tech));
      box.appendChild(h("div", "tech", step.tech));
      return box;
    }

    async function refresh() {
      try {
        const response = await fetch("/v1/flows", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        data = await response.json();
        render();
      } catch {
        root.replaceChildren(h("div", "fl-offline", ui().offline));
      }
    }

    window.addEventListener("resize", () => { if (data) render(); });
    return { refresh, select(tab) { current = tab; selected = null; render(); } };
  }

  window.EBFlows = { mount };
}());

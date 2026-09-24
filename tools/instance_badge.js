/*
 * Which installation is this? A visible answer on every page.
 *
 * The owner runs two copies side by side: his own Even Brain (port 4011, his
 * real vault) and a test copy of the published EB-Web from GitHub (port 4111,
 * an empty vault). Both look identical, and a meeting recorded in the wrong one
 * lands in the wrong vault. The launcher of each copy names it through
 * EB_INSTANCE_KIND / EB_INSTANCE_LABEL (served at /v1/instance); this script
 * turns that into:
 *
 *   test      an orange stripe across the top, a labelled badge, "[TEST]" in the tab title
 *   personal  a small green "Personal" chip
 *   (unset)   nothing — a normal installation is not decorated
 *
 * Inside an iframe it only prefixes nothing and draws nothing: the cockpit
 * around it already shows the badge once.
 */
(function () {
  "use strict";
  if (window.top !== window) return;

  const TEXT = {
    test: { pt: "TESTE · versão do GitHub", en: "TEST · GitHub version", fr: "TEST · version GitHub" },
    personal: { pt: "Pessoal", en: "Personal", fr: "Personnel" },
    prefix: { pt: "[TESTE] ", en: "[TEST] ", fr: "[TEST] " },
  };

  function draw(info, language) {
    const lang = ["pt", "en", "fr"].includes(language) ? language : "en";
    const kind = info.kind;
    if (kind !== "test" && kind !== "personal") return;
    const color = info.color || (kind === "test" ? "#f08c2a" : "#27e08a");
    const label = info.label || TEXT[kind][lang];

    const badge = document.createElement("div");
    badge.setAttribute("role", "status");
    badge.setAttribute("aria-label", label);
    badge.textContent = kind === "test" ? `⚠ ${label} · :${location.port}` : `● ${label}`;
    badge.title = kind === "test"
      ? { pt: "Esta é a cópia de TESTE do EB-Web do GitHub. As reuniões gravadas aqui ficam no vault de teste, não no seu.", en: "This is the TEST copy of EB-Web from GitHub. Meetings recorded here go to the test vault, not yours.", fr: "Ceci est la copie de TEST d’EB-Web depuis GitHub. Les réunions enregistrées ici vont dans le coffre de test." }[lang]
      : { pt: "Seu Even Brain pessoal.", en: "Your personal Even Brain.", fr: "Votre Even Brain personnel." }[lang];
    Object.assign(badge.style, {
      position: "fixed", zIndex: "2147483000", pointerEvents: "auto",
      // Bottom, not top: at the top it covered the cockpit's menu.
      top: "auto", bottom: "10px",
      left: kind === "test" ? "50%" : "12px", transform: kind === "test" ? "translateX(-50%)" : "none",
      background: kind === "test" ? color : "rgba(39,224,138,0.12)",
      color: kind === "test" ? "#1a0d00" : color,
      border: `1px solid ${color}`, borderRadius: "999px",
      padding: kind === "test" ? "3px 12px" : "2px 9px",
      font: "600 11.5px 'JetBrains Mono', ui-monospace, monospace", letterSpacing: ".02em",
      boxShadow: kind === "test" ? "0 4px 18px rgba(240,140,42,.35)" : "none",
    });
    document.body.appendChild(badge);

    if (kind === "test") {
      const stripe = document.createElement("div");
      Object.assign(stripe.style, { position: "fixed", top: "0", left: "0", right: "0", height: "4px", background: color, zIndex: "2147483000", pointerEvents: "none" });
      document.body.appendChild(stripe);
      const prefix = TEXT.prefix[lang];
      const apply = () => { if (!document.title.startsWith(prefix)) document.title = prefix + document.title; };
      apply();
      // Pages that retitle themselves keep the prefix.
      const titleEl = document.querySelector("title");
      if (titleEl) new MutationObserver(apply).observe(titleEl, { childList: true, characterData: true, subtree: true });
    }
  }

  async function init() {
    try {
      const [info, ui] = await Promise.all([
        fetch("/v1/instance", { cache: "no-store" }).then((r) => r.json()),
        fetch("/v1/settings/ui", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
      ]);
      draw(info, ui.language);
    } catch {
      // An older provider without /v1/instance: draw nothing.
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
}());

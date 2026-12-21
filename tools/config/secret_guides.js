/*
 * What each credential in System → Secrets is for, whether it can be had for
 * free, and where to create it — shown next to the field itself, in the
 * interface language (pt / en / fr).
 *
 * Free-tier facts change. Every claim here was checked on 2026-09-24 against the
 * provider's own pages; the UI shows that date so nobody mistakes it for a
 * guarantee. When an offer changes, update FREE_CHECKED_ON and the entry.
 *
 * Browser: <script src="/v1/configuration/secret-guides.js"> → window.EBSecretGuides
 * Node: require()d by the tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.EBSecretGuides = api;
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const FREE_CHECKED_ON = "2026-09-24";

  // free: "free" (no card, stays free within limits), "credit" (free starting
  // credit, then paid), "paid", "n/a" (not a paid service — a token you make).
  const GUIDES = {
    "ai.gemini.api_key": {
      free: "free", recommended: true, url: "https://aistudio.google.com/apikey",
      purpose: ["IA do Copilot, resumos das reuniões, tradução e respostas da Pesquisa.", "AI for the Copilot, meeting summaries, translation and Search answers.", "IA du Copilot, résumés de réunion, traduction et réponses de la Recherche."],
      freeText: ["Grátis, sem cartão: faixa gratuita do Google AI Studio com os modelos Flash/Flash-Lite (limites por minuto e por dia). No plano grátis o Google pode usar o conteúdo para melhorar produtos — use conversas fictícias no primeiro teste.", "Free, no card: Google AI Studio free tier with the Flash/Flash-Lite models (per-minute and per-day limits). On the free tier Google may use content to improve its products — test with made-up conversations first.", "Gratuit, sans carte : palier gratuit de Google AI Studio avec les modèles Flash/Flash-Lite (limites par minute et par jour). Google peut utiliser le contenu gratuit pour améliorer ses produits — testez d’abord avec des conversations fictives."],
      how: ["Entre com sua conta Google em aistudio.google.com → “Get API key” → “Create API key”. Copie e cole aqui.", "Sign in at aistudio.google.com → “Get API key” → “Create API key”. Copy and paste it here.", "Connectez-vous sur aistudio.google.com → « Get API key » → « Create API key ». Copiez-la ici."],
    },
    "transcription.deepgram.api_key": {
      free: "credit", recommended: true, url: "https://console.deepgram.com/signup",
      purpose: ["Transcrição ao vivo (voz → texto enquanto a reunião acontece).", "Live transcription (voice → text while the meeting happens).", "Transcription en direct (voix → texte pendant la réunion)."],
      freeText: ["US$ 200 de crédito inicial, sem cartão — algumas centenas de horas de reunião. Depois disso passa a ser pago por uso.", "US$200 starting credit, no card — a few hundred hours of meetings. After that it is pay-as-you-go.", "200 US$ de crédit initial, sans carte — quelques centaines d’heures de réunion. Ensuite, paiement à l’usage."],
      how: ["Crie a conta em console.deepgram.com → API Keys → “Create a New API Key” (permissão Member basta). Copie a chave na hora: ela só aparece uma vez.", "Sign up at console.deepgram.com → API Keys → “Create a New API Key” (Member permission is enough). Copy it immediately: it is shown only once.", "Inscrivez-vous sur console.deepgram.com → API Keys → « Create a New API Key » (droit Member suffisant). Copiez-la tout de suite : elle ne s’affiche qu’une fois."],
    },
    "ai.groq.api_key": {
      free: "free", recommended: true, url: "https://console.groq.com/keys",
      purpose: ["Transcrição em blocos (Whisper) — o plano B quando a transcrição ao vivo não está disponível.", "Chunked transcription (Whisper) — the backup when live transcription is unavailable.", "Transcription par blocs (Whisper) — la solution de secours quand le direct est indisponible."],
      freeText: ["Grátis, sem cartão, com limites (várias horas de áudio por dia). Algumas redes de empresa bloqueiam o Groq.", "Free, no card, with limits (several hours of audio per day). Some company networks block Groq.", "Gratuit, sans carte, avec limites (plusieurs heures d’audio par jour). Certains réseaux d’entreprise bloquent Groq."],
      how: ["Entre em console.groq.com → API Keys → “Create API Key”.", "Sign in at console.groq.com → API Keys → “Create API Key”.", "Connectez-vous sur console.groq.com → API Keys → « Create API Key »."],
    },
    "transcription.soniox.api_key": {
      free: "paid", url: "https://console.soniox.com/",
      purpose: ["Transcrição ao vivo de alta qualidade, com vários idiomas na mesma conversa.", "High-quality live transcription, several languages in one conversation.", "Transcription en direct de haute qualité, plusieurs langues dans une même conversation."],
      freeText: ["Não tem mais crédito grátis para contas novas (desde out/2025). É pago por uso e barato (por volta de US$ 0,12 por hora ao vivo). Para começar sem pagar, use o Deepgram.", "No free credit for new accounts any more (since Oct 2025). Pay-as-you-go and cheap (around US$0.12 per live hour). To start without paying, use Deepgram.", "Plus de crédit gratuit pour les nouveaux comptes (depuis oct. 2025). Paiement à l’usage, peu cher (environ 0,12 US$ par heure en direct). Pour commencer sans payer, utilisez Deepgram."],
      how: ["Crie a conta em console.soniox.com, adicione saldo e gere uma API key com permissão de transcrição.", "Create an account at console.soniox.com, add balance and generate an API key with transcription permission.", "Créez un compte sur console.soniox.com, ajoutez du crédit et générez une clé avec le droit de transcription."],
    },
    "ai.openai.api_key": {
      free: "paid", url: "https://platform.openai.com/api-keys",
      purpose: ["IA (respostas, resumos, tradução) e transcrição de reserva. Opcional se você já tem o Gemini.", "AI (answers, summaries, translation) and backup transcription. Optional if you already have Gemini.", "IA (réponses, résumés, traduction) et transcription de secours. Facultatif si vous avez Gemini."],
      freeText: ["Pago: créditos pré-pagos. A assinatura do ChatGPT não inclui API.", "Paid: prepaid credits. A ChatGPT subscription does not include the API.", "Payant : crédits prépayés. L’abonnement ChatGPT n’inclut pas l’API."],
      how: ["platform.openai.com → Billing (adicione créditos) → API keys → “Create new secret key”.", "platform.openai.com → Billing (add credits) → API keys → “Create new secret key”.", "platform.openai.com → Billing (ajoutez des crédits) → API keys → « Create new secret key »."],
    },
    "ai.anthropic.api_key": {
      free: "paid", url: "https://console.anthropic.com/settings/keys",
      purpose: ["IA Claude para o Copilot e as entrevistas. Opcional.", "Claude AI for the Copilot and interviews. Optional.", "IA Claude pour le Copilot et les entretiens. Facultatif."],
      freeText: ["Pago: créditos pré-pagos. A assinatura do Claude.ai não inclui API.", "Paid: prepaid credits. A Claude.ai subscription does not include the API.", "Payant : crédits prépayés. L’abonnement Claude.ai n’inclut pas l’API."],
      how: ["Claude Console → Settings → API keys → “Create key”.", "Claude Console → Settings → API keys → “Create key”.", "Claude Console → Settings → API keys → « Create key »."],
    },
    "ai.glm.api_key": {
      free: "paid", url: "https://docs.z.ai/guides/overview/quick-start",
      purpose: ["IA alternativa (GLM / Z.AI) para texto e Copilot. Opcional.", "Alternative AI (GLM / Z.AI) for text and the Copilot. Optional.", "IA alternative (GLM / Z.AI) pour le texte et le Copilot. Facultatif."],
      freeText: ["Pago; um “Coding Plan” não equivale a créditos desta API.", "Paid; a “Coding Plan” is not the same as credits for this API.", "Payant ; un « Coding Plan » n’équivaut pas à des crédits pour cette API."],
      how: ["Crie a chave na plataforma Z.AI seguindo o guia oficial.", "Create the key on the Z.AI platform following the official guide.", "Créez la clé sur la plateforme Z.AI selon le guide officiel."],
    },
    "integrations.todoist.api_token": {
      free: "free", url: "https://app.todoist.com/app/settings/integrations/developer",
      purpose: ["Sincroniza as ações das reuniões com o seu Todoist. Opcional.", "Syncs meeting actions with your Todoist. Optional.", "Synchronise les actions des réunions avec votre Todoist. Facultatif."],
      freeText: ["Grátis: o plano Free do Todoist tem o token de API.", "Free: Todoist’s Free plan includes the API token.", "Gratuit : le plan Free de Todoist inclut le jeton d’API."],
      how: ["Todoist → Configurações → Integrações → Desenvolvedor → copie o “API token”.", "Todoist → Settings → Integrations → Developer → copy the “API token”.", "Todoist → Paramètres → Intégrations → Développeur → copiez le « API token »."],
    },
    "integrations.notion.api_token": {
      free: "free", url: "https://www.notion.so/profile/integrations",
      purpose: ["Copia reuniões e ações para o seu Notion, para acompanhar pelo celular. Opcional.", "Mirrors meetings and actions into your Notion, to follow them on the phone. Optional.", "Copie réunions et actions dans votre Notion, pour les suivre sur le téléphone. Facultatif."],
      freeText: ["Grátis: integrações internas existem no plano Free do Notion.", "Free: internal integrations exist on Notion’s Free plan.", "Gratuit : les intégrations internes existent dans le plan Free de Notion."],
      how: ["Notion → Integrações → Nova integração (Interna) → copie o “Internal Integration Secret”. Depois, na página “Even Brain”, ⋯ → Conexões → adicione a integração.", "Notion → Integrations → New integration (Internal) → copy the “Internal Integration Secret”. Then on the “Even Brain” page, ⋯ → Connections → add the integration.", "Notion → Intégrations → Nouvelle intégration (Interne) → copiez le « Internal Integration Secret ». Puis, sur la page « Even Brain », ⋯ → Connexions → ajoutez l’intégration."],
    },
    "integrations.google.client_secret": {
      free: "free", url: "https://console.cloud.google.com/apis/credentials",
      purpose: ["Parte da conexão com o Google Agenda (junto com o Client ID em Integrações). Opcional.", "Part of the Google Calendar connection (with the Client ID under Integrations). Optional.", "Partie de la connexion Google Agenda (avec le Client ID dans Intégrations). Facultatif."],
      freeText: ["Grátis: a API do Google Calendar não exige faturamento.", "Free: the Google Calendar API needs no billing.", "Gratuit : l’API Google Calendar ne demande pas de facturation."],
      how: ["Mais fácil: em Integrações → Google Calendar, importe o arquivo client_secret_….json baixado do Google Cloud (projeto → ative a Calendar API → credenciais OAuth “Desktop”).", "Easiest: in Integrations → Google Calendar, import the client_secret_….json from Google Cloud (project → enable Calendar API → OAuth “Desktop” credentials).", "Le plus simple : dans Intégrations → Google Agenda, importez le client_secret_….json de Google Cloud (projet → activer Calendar API → identifiants OAuth « Desktop »)."],
    },
    "integrations.google.access_token": {
      free: "n/a",
      purpose: ["Acesso temporário à sua agenda Google. Preenchido sozinho quando você conecta o Google.", "Temporary access to your Google calendar. Filled in by itself when you connect Google.", "Accès temporaire à votre agenda Google. Rempli tout seul quand vous connectez Google."],
      how: ["Não crie à mão: use “Connect / Reconnect Google” em Integrações.", "Do not create it by hand: use “Connect / Reconnect Google” under Integrations.", "Ne le créez pas à la main : utilisez « Connect / Reconnect Google » dans Intégrations."],
    },
    "integrations.google.refresh_token": {
      free: "n/a",
      purpose: ["Renova o acesso à agenda sem pedir login toda vez. Preenchido sozinho ao conectar o Google.", "Renews calendar access without asking you to log in each time. Filled in when you connect Google.", "Renouvelle l’accès à l’agenda sans reconnexion. Rempli quand vous connectez Google."],
      how: ["Use “Connect / Reconnect Google” em Integrações. Se a agenda parar com erro 401, é só reconectar.", "Use “Connect / Reconnect Google” under Integrations. If the calendar stops with a 401 error, just reconnect.", "Utilisez « Connect / Reconnect Google » dans Intégrations. En cas d’erreur 401, reconnectez-vous."],
    },
    "integrations.outlook.calendar_url": {
      free: "free", url: "https://support.microsoft.com/en-us/office/share-your-calendar-in-outlook-com-0fc1cb48-569d-4d1e-ac20-da9b21b5a3ba",
      purpose: ["Lê sua agenda do Outlook pelo link publicado (ICS). Opcional.", "Reads your Outlook calendar through its published link (ICS). Optional.", "Lit votre agenda Outlook via son lien publié (ICS). Facultatif."],
      freeText: ["Grátis.", "Free.", "Gratuit."],
      how: ["Outlook → Configurações → Calendário → Calendários compartilhados → Publicar → copie o link ICS (não o HTML). Quem tiver o link lê a agenda: guarde só aqui.", "Outlook → Settings → Calendar → Shared calendars → Publish → copy the ICS link (not HTML). Anyone with it can read the calendar: keep it only here.", "Outlook → Paramètres → Calendrier → Calendriers partagés → Publier → copiez le lien ICS (pas HTML). Quiconque l’a peut lire l’agenda : gardez-le ici seulement."],
    },
    "integrations.jira.api_token": {
      free: "free", url: "https://id.atlassian.com/manage-profile/security/api-tokens",
      purpose: ["Consulta o Jira no Business Workspace. Opcional.", "Reads Jira in the Business Workspace. Optional.", "Consulte Jira dans le Business Workspace. Facultatif."],
      freeText: ["O token é grátis; o acesso depende da sua conta Atlassian.", "The token is free; access depends on your Atlassian account.", "Le jeton est gratuit ; l’accès dépend de votre compte Atlassian."],
      how: ["id.atlassian.com → Segurança → API tokens → “Create API token”. Configure também a URL e o e-mail em Integrações.", "id.atlassian.com → Security → API tokens → “Create API token”. Also set the URL and e-mail under Integrations.", "id.atlassian.com → Sécurité → API tokens → « Create API token ». Renseignez aussi l’URL et l’e-mail dans Intégrations."],
    },
    "integrations.confluence.api_token": {
      free: "free", url: "https://id.atlassian.com/manage-profile/security/api-tokens",
      purpose: ["Consulta páginas do Confluence no Business Workspace. Opcional.", "Reads Confluence pages in the Business Workspace. Optional.", "Consulte les pages Confluence dans le Business Workspace. Facultatif."],
      freeText: ["O token é grátis (pode ser o mesmo do Jira).", "The token is free (it can be the same as Jira’s).", "Le jeton est gratuit (peut être le même que Jira)."],
      how: ["Mesma página de tokens da Atlassian.", "Same Atlassian token page.", "Même page de jetons Atlassian."],
    },
    "integrations.notebooklm.session": {
      free: "n/a",
      purpose: ["Sessão da ponte opcional do NotebookLM (perguntas ao seu caderno). Deixe vazio se não usa.", "Session for the optional NotebookLM bridge (questions to your notebook). Leave empty if unused.", "Session du pont NotebookLM optionnel. Laissez vide si inutilisé."],
      how: ["Não é uma chave de IA: vem do login da própria ponte NotebookLM.", "Not an AI key: it comes from logging in to the NotebookLM bridge itself.", "Ce n’est pas une clé d’IA : elle vient de la connexion au pont NotebookLM."],
    },
    "capture.shared_token": {
      free: "n/a",
      purpose: ["Senha entre a extensão do navegador e o EB-Web para salvar conversas do ChatGPT/Claude. Opcional.", "Shared password between the browser script and EB-Web to save ChatGPT/Claude conversations. Optional.", "Mot de passe partagé entre le script du navigateur et EB-Web pour enregistrer les conversations. Facultatif."],
      how: ["Invente um texto aleatório longo, salve aqui e use o mesmo no script de captura.", "Make up a long random text, save it here and use the same in the capture script.", "Inventez un long texte aléatoire, enregistrez-le ici et utilisez le même dans le script."],
    },
  };

  // Everything else (relays, agents, deployment) is for advanced setups.
  const ADVANCED = {
    purpose: ["Só para instalações avançadas (óculos remotos, relays, agentes, publicação). Deixe vazio se não sabe o que é.", "Only for advanced setups (remote glasses, relays, agents, deployment). Leave empty if unsure.", "Uniquement pour les installations avancées (lunettes à distance, relais, agents, déploiement). Laissez vide en cas de doute."],
  };

  const START_FREE = {
    title: ["Começar sem pagar", "Start without paying", "Commencer sans payer"],
    intro: ["Com três chaves grátis o EB-Web já transcreve reuniões ao vivo e usa IA — ninguém precisa de cartão no primeiro teste:", "With three free keys EB-Web transcribes meetings live and uses AI — nobody needs a card for the first test:", "Avec trois clés gratuites, EB-Web transcrit en direct et utilise l’IA — pas besoin de carte pour le premier essai :"],
    steps: [
      ["transcription.deepgram.api_key", ["Deepgram — transcrição ao vivo (US$ 200 grátis)", "Deepgram — live transcription (US$200 free)", "Deepgram — transcription en direct (200 US$ offerts)"]],
      ["ai.gemini.api_key", ["Gemini — IA do Copilot, resumos e tradução (grátis)", "Gemini — AI for Copilot, summaries and translation (free)", "Gemini — IA du Copilot, résumés et traduction (gratuit)"]],
      ["ai.groq.api_key", ["Groq — transcrição de reserva (grátis, opcional)", "Groq — backup transcription (free, optional)", "Groq — transcription de secours (gratuit, facultatif)"]],
    ],
    // A saved key is read on the next recording — no restart (the provider
    // drops its 30 s key cache whenever a secret is saved).
    after: ["Depois: salve as chaves e faça uma conversa de teste de 2 minutos — vale na próxima gravação, sem reiniciar. Nenhuma outra chave é necessária.", "Then: save the keys and try a 2-minute test conversation — they apply to the next recording, no restart. No other key is needed.", "Ensuite : enregistrez les clés et faites un test de 2 minutes — elles s’appliquent au prochain enregistrement, sans redémarrer. Aucune autre clé n’est nécessaire."],
    checked: ["Condições verificadas em", "Terms checked on", "Conditions vérifiées le"],
  };

  const LABELS = {
    purpose: ["Para que serve", "What it is for", "À quoi ça sert"],
    free: ["Custo", "Cost", "Coût"],
    how: ["Como conseguir", "How to get it", "Comment l’obtenir"],
    create: ["Criar chave ↗", "Create key ↗", "Créer la clé ↗"],
    badge: { free: ["GRÁTIS", "FREE", "GRATUIT"], credit: ["CRÉDITO GRÁTIS", "FREE CREDIT", "CRÉDIT OFFERT"], paid: ["PAGO", "PAID", "PAYANT"], "n/a": ["AUTOMÁTICO", "AUTOMATIC", "AUTOMATIQUE"] },
    recommended: ["RECOMENDADO PARA COMEÇAR", "RECOMMENDED TO START", "RECOMMANDÉ POUR COMMENCER"],
  };

  const INDEX = { pt: 0, en: 1, fr: 2 };
  function pick(lang, triple) { return Array.isArray(triple) ? triple[INDEX[lang] ?? 1] : triple; }

  /** The guide for one secret id, localised. Never null: advanced ids get the generic line. */
  function guideFor(id, lang = "en") {
    const g = GUIDES[id];
    if (!g) return { id, free: null, purpose: pick(lang, ADVANCED.purpose), advanced: true };
    return {
      id, free: g.free, recommended: !!g.recommended, url: g.url || null,
      purpose: pick(lang, g.purpose), freeText: g.freeText ? pick(lang, g.freeText) : null, how: g.how ? pick(lang, g.how) : null,
      badge: pick(lang, LABELS.badge[g.free] || LABELS.badge.paid),
    };
  }

  function startFree(lang = "en") {
    return {
      title: pick(lang, START_FREE.title), intro: pick(lang, START_FREE.intro), after: pick(lang, START_FREE.after),
      checked: `${pick(lang, START_FREE.checked)} ${FREE_CHECKED_ON}`,
      steps: START_FREE.steps.map(([id, label]) => ({ id, label: pick(lang, label), url: GUIDES[id].url })),
    };
  }

  function labels(lang = "en") {
    return { purpose: pick(lang, LABELS.purpose), free: pick(lang, LABELS.free), how: pick(lang, LABELS.how), create: pick(lang, LABELS.create), recommended: pick(lang, LABELS.recommended) };
  }

  // What happened to a key, in words. `saved` says whether this follows a save;
  // `result` is POST /v1/config/test/<id> {online:true}, or null while testing.
  const KEY_TEXT = {
    saving: ["Salvando…", "Saving…", "Enregistrement…"],
    testing: ["Testando com o serviço…", "Testing with the service…", "Test auprès du service…"],
    saved: ["✓ Salva.", "✓ Saved.", "✓ Enregistrée."],
    live: ["✓ Funcionando: o serviço aceitou a chave.", "✓ Working: the service accepted the key.", "✓ Fonctionne : le service a accepté la clé."],
    credit: ["O teste não mostra o saldo da conta.", "The test does not show the account balance.", "Le test n’indique pas le solde du compte."],
    limited: ["⚠ A chave existe, mas com permissões limitadas. Crie outra com acesso total (“All”).", "⚠ The key exists but has limited permissions. Create one with full access (“All”).", "⚠ La clé existe, mais avec des droits limités. Créez-en une avec accès complet (« All »)."],
    rejected: ["✕ O serviço recusou a chave. Confira se copiou inteira ou crie outra.", "✕ The service refused the key. Check that you copied all of it, or create another.", "✕ Le service a refusé la clé. Vérifiez que vous l’avez copiée en entier, ou créez-en une autre."],
    blocked: ["⚠ Esta rede bloqueia o serviço, então não deu para testar. Tente em outra rede.", "⚠ This network blocks the service, so it could not be tested. Try another network.", "⚠ Ce réseau bloque le service : test impossible. Essayez un autre réseau."],
    unknown: ["⚠ Não deu para confirmar agora: sem internet, serviço fora do ar ou uma rede de empresa que o bloqueia. Teste de novo mais tarde ou em outra rede.", "⚠ Could not confirm right now: offline, service down, or a company network blocking it. Test again later or on another network.", "⚠ Impossible de confirmer : hors ligne, service indisponible ou réseau d’entreprise qui le bloque. Réessayez plus tard ou sur un autre réseau."],
    missing: ["Nenhuma chave salva. Cole a chave e clique em Salvar.", "No key saved. Paste the key and click Save.", "Aucune clé enregistrée. Collez la clé et cliquez sur Enregistrer."],
    untestable: ["Esta não tem teste automático.", "There is no automatic test for this one.", "Pas de test automatique pour celle-ci."],
    typed: ["Falta clicar em Salvar.", "Now click Save.", "Il reste à cliquer sur Enregistrer."],
    shadowed: ["⚠ Este computador tem a variável {name}, que tem prioridade: é ela que está em uso, não a chave salva aqui. Apague essa variável no sistema e reinicie o Even Brain.", "⚠ This computer has the variable {name}, which takes priority: it is in use, not the key saved here. Delete that variable in the system and restart Even Brain.", "⚠ Cet ordinateur a la variable {name}, qui est prioritaire : c’est elle qui est utilisée, pas la clé enregistrée ici. Supprimez-la du système et redémarrez Even Brain."],
    empty: ["Cole a chave antes de salvar.", "Paste the key before saving.", "Collez la clé avant d’enregistrer."],
    failed: ["✕ Não foi salva:", "✕ Not saved:", "✕ Non enregistrée :"],
    test: ["Testar", "Test", "Tester"],
    paste: ["Cole a chave aqui", "Paste the key here", "Collez la clé ici"],
    save: ["Salvar", "Save", "Enregistrer"],
    replace: ["Trocar", "Replace", "Remplacer"],
    remove: ["Remover", "Remove", "Supprimer"],
    removed: ["Chave removida.", "Key removed.", "Clé supprimée."],
    badgeSaved: ["SALVA", "SAVED", "ENREGISTRÉE"],
    badgeEmpty: ["SEM CHAVE", "NO KEY", "AUCUNE CLÉ"],
    savedOn: ["salva em", "saved on", "enregistrée le"],
  };
  function keyText(name, lang = "en") { return pick(lang, KEY_TEXT[name]); }

  /** { kind: "ok" | "warn" | "bad", text } for a finished test. */
  function keyResult(result, lang = "en", { saved = false } = {}) {
    const state = KEY_TEXT[result?.state] ? result.state : "unknown";
    const kind = { live: "ok", untestable: saved ? "ok" : "warn", rejected: "bad", missing: "warn" }[state] || "warn";
    const parts = [];
    if (saved) parts.push(keyText("saved", lang));
    parts.push(keyText(state, lang));
    if (state === "live" && GUIDES[result.id] && ["paid", "credit"].includes(GUIDES[result.id].free)) parts.push(keyText("credit", lang));
    if (result?.testedTyped && state === "live") parts.push(keyText("typed", lang));
    if (result?.shadowedBy) return { kind: "warn", text: [...parts, keyText("shadowed", lang).replace("{name}", result.shadowedBy)].join(" ") };
    return { kind, text: parts.join(" ") };
  }

  // What the meeting assistant still lacks. Transcription runs on any live
  // engine (Soniox, Deepgram) or a chunked one (Groq, OpenAI Whisper); tips and
  // sumexamples run on any AI key, Groq included (it is generateText's last
  // resort). `secrets` is /v1/config/public's `secrets` — status only, no values.
  const STARTER_NEEDS = Object.freeze({
    transcription: Object.freeze(["transcription.soniox.api_key", "transcription.deepgram.api_key", "ai.groq.api_key", "ai.openai.api_key"]),
    ai: Object.freeze(["ai.gemini.api_key", "ai.openai.api_key", "ai.anthropic.api_key", "ai.glm.api_key", "ai.groq.api_key"]),
  });
  function missingStarterKeys(secrets) {
    const configured = new Set((Array.isArray(secrets) ? secrets : []).filter((s) => s && s.configured).map((s) => s.id));
    const lacks = (ids) => !ids.some((id) => configured.has(id));
    const result = { transcription: lacks(STARTER_NEEDS.transcription), ai: lacks(STARTER_NEEDS.ai) };
    result.any = result.transcription || result.ai;
    return result;
  }

  return { GUIDES, FREE_CHECKED_ON, guideFor, startFree, labels, keyText, keyResult, missingStarterKeys, STARTER_NEEDS };
}));

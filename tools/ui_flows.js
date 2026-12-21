"use strict";

// "How does this screen get its data?" — one flow per EB-Web menu.
//
// Each flow is the path an item of information takes, left to right:
//
//   source (outside world / your files)  →  processing  →  storage  →  API  →  screen
//
// Every step has a plain-language title and sentence (what it is, for someone
// who never read the code) and the technical names (module, file, endpoint)
// for when it is needed. Steps that depend on something that can break — a
// login that expires, a sync that failed — carry a live status taken from the
// provider's own state, so the flow also answers "why is this screen empty?".
//
// Strings are [pt, en, fr].

const LANG = { pt: 0, en: 1, fr: 2 };
const t = (lang, triple) => (Array.isArray(triple) ? triple[LANG[lang] ?? 0] : triple);

// Step kinds, drawn as columns.
const KINDS = ["source", "process", "store", "api", "screen"];

const FLOWS = [
  {
    id: "cockpit",
    tab: "Cockpit",
    title: ["Resumo", "Overview", "Aperçu"],
    summary: ["O painel inicial junta num só lugar ações abertas, a agenda de hoje, reuniões recentes e o estado dos serviços.", "The home panel brings together open actions, today’s calendar, recent meetings and service health.", "Le tableau d’accueil réunit actions ouvertes, agenda du jour, réunions récentes et état des services."],
    steps: [
      { id: "vault", kind: "source", title: ["Suas notas", "Your notes", "Vos notes"], text: ["Arquivos .md do vault (reuniões, ações, conhecimento).", "The vault’s .md files (meetings, actions, knowledge).", "Les fichiers .md du coffre (réunions, actions, connaissances)."], tech: "vault/*.md" },
      { id: "todoist", kind: "source", live: "todoist", title: ["Todoist", "Todoist", "Todoist"], text: ["Suas tarefas no Todoist.", "Your Todoist tasks.", "Vos tâches Todoist."], tech: "api.todoist.com" },
      { id: "calendar", kind: "source", live: "calendar", title: ["Google Agenda + Outlook", "Google Calendar + Outlook", "Google Agenda + Outlook"], text: ["Seus compromissos.", "Your events.", "Vos rendez-vous."], tech: "Google Calendar API · Outlook ICS" },
      { id: "brainsync", kind: "process", live: "brain", title: ["Brain Sync", "Brain Sync", "Brain Sync"], text: ["Tarefa agendada (a cada ~6 h) que organiza notas, cria ações das reuniões e atualiza caches.", "Scheduled job (every ~6 h) that tidies notes, turns meetings into actions and refreshes caches.", "Tâche planifiée (~6 h) qui range les notes, crée les actions des réunions et met à jour les caches."], tech: "brain_sync.js · tarefa \"Even G2 Brain Sync\"" },
      { id: "caches", kind: "store", title: ["Caches no vault", "Caches in the vault", "Caches dans le coffre"], text: ["Cópias locais para a tela abrir rápido, sem esperar a internet.", "Local copies so the screen opens fast, without waiting for the internet.", "Copies locales pour ouvrir l’écran vite, sans attendre Internet."], tech: "99_Config/*.json · 20_Trabalho/Reunioes/_sessions.json" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Seu navegador pede tudo de uma vez ao abrir e depois de cada ação.", "Your browser asks for everything at once on open and after each action.", "Votre navigateur demande tout d’un coup à l’ouverture et après chaque action."], tech: "/v1/brain/status · /v1/actions · /v1/calendar/events · /v1/todoist/cache · /v1/meeting/sessions · /v1/config/doctor" },
      { id: "screen", kind: "screen", title: ["Resumo", "Overview", "Aperçu"], text: ["Cartões de ações abertas, agenda de hoje, histórico e o chip de serviços.", "Cards for open actions, today’s calendar, history and the services chip.", "Cartes actions, agenda du jour, historique et puce des services."], tech: "brain_dashboard.html · refreshAll()" },
    ],
    edges: [["vault", "brainsync"], ["todoist", "brainsync"], ["calendar", "brainsync"], ["brainsync", "caches"], ["vault", "caches"], ["caches", "api"], ["api", "screen"]],
  },
  {
    id: "meetings",
    tab: "Reuniões",
    title: ["Reuniões", "Meetings", "Réunions"],
    summary: ["Do som da chamada até a nota salva com resumo e ações. O Pipeline mostra a parte ao vivo em detalhe.", "From the call’s sound to the saved note with summary and actions. The Pipeline shows the live part in detail.", "Du son de l’appel à la note enregistrée avec résumé et actions. Le Pipeline montre la partie en direct."],
    steps: [
      { id: "audio", kind: "source", title: ["Microfone + som do PC", "Microphone + PC sound", "Micro + son du PC"], text: ["Você e a outra pessoa da chamada.", "You and the other side of the call.", "Vous et l’autre côté de l’appel."], tech: "meeting_audio_capture.py (WASAPI)" },
      { id: "live", kind: "process", live: "meeting", title: ["Transcrição ao vivo", "Live transcription", "Transcription en direct"], text: ["Filtro de voz → serviço de voz para texto → filtros. Veja o Pipeline para cada etapa.", "Voice gate → speech-to-text service → filters. Open the Pipeline for each stage.", "Filtre vocal → service parole-texte → filtres. Voir le Pipeline pour chaque étape."], tech: "meeting_vad.js · Soniox/Deepgram/OpenAI · transcript_hygiene.js" },
      { id: "copilot", kind: "process", title: ["Assistente de Respostas", "Answer Assistant", "Assistant de réponses"], text: ["A IA lê o texto já gravado e sugere respostas ou perguntas.", "The AI reads the committed text and suggests answers or questions.", "L’IA lit le texte enregistré et suggère réponses ou questions."], tech: "meeting_qa_engine.js · interviewer_hints.js · interview_copilot.js" },
      { id: "note", kind: "store", title: ["Nota da reunião", "Meeting note", "Note de réunion"], text: ["Ao salvar: a transcrição vira uma nota, com o diagnóstico ao lado.", "On save: the transcript becomes a note, with its diagnostics beside it.", "À l’enregistrement : la transcription devient une note, avec son diagnostic."], tech: "20_Trabalho/Reunioes/<data>-<assunto>.md · .diagnostics.json · _sessions.json" },
      { id: "post", kind: "process", title: ["Resumo por IA", "AI summary", "Résumé par IA"], text: ["Em segundo plano: título, resumo, decisões e ações; as ações viram notas próprias.", "In the background: title, summary, decisions and actions; actions become their own notes.", "En arrière-plan : titre, résumé, décisions et actions ; les actions deviennent des notes."], tech: "meeting_postprocess.js → 80_Acoes/" },
      { id: "autosave", kind: "store", title: ["Histórico (git)", "History (git)", "Historique (git)"], text: ["A reunião é salva no histórico sozinha, sem botão de commit.", "The meeting is saved to history on its own, no commit button.", "La réunion est enregistrée dans l’historique toute seule."], tech: "vault_autosave.js" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Texto chega ao vivo por uma conexão aberta; o histórico vem sob pedido.", "Text arrives live over an open connection; history is fetched on demand.", "Le texte arrive en direct par une connexion ouverte ; l’historique à la demande."], tech: "WS /v1/meeting/stream · /v1/meeting/status · /v1/meeting/sessions · /v1/meeting/pipeline" },
      { id: "screen", kind: "screen", title: ["Assistente de reunião", "Meeting Assistant", "Assistant de réunion"], text: ["Transcrição, Assistente de Respostas, Histórico, Diagnóstico e Pipeline.", "Transcript, Answer Assistant, History, Diagnostics and Pipeline.", "Transcription, Assistant de réponses, Historique, Diagnostic et Pipeline."], tech: "meeting_dashboard.html" },
    ],
    edges: [["audio", "live"], ["live", "copilot"], ["live", "api"], ["copilot", "api"], ["live", "note"], ["note", "post"], ["post", "autosave"], ["note", "autosave"], ["note", "api"], ["api", "screen"]],
  },
  {
    id: "actions",
    tab: "Ações",
    title: ["Ações", "Actions", "Actions"],
    summary: ["Suas tarefas vêm de reuniões, de conversas com IA e do que você cria; cada uma é uma nota, espelhada no Todoist.", "Your tasks come from meetings, AI conversations and what you create; each is a note, mirrored to Todoist.", "Vos tâches viennent des réunions, des conversations IA et de vous ; chacune est une note, reflétée dans Todoist."],
    steps: [
      { id: "frommeet", kind: "source", title: ["Reuniões", "Meetings", "Réunions"], text: ["O resumo por IA sugere o que você ficou de fazer; o dos outros fica na nota.", "The AI summary suggests what you agreed to do; other people's stay in the note.", "Le résumé IA suggère ce que vous devez faire ; le reste est dans la note."], tech: "meeting_postprocess.js" },
      { id: "fromchat", kind: "source", title: ["Conversas ChatGPT/Claude", "ChatGPT/Claude chats", "Conversations ChatGPT/Claude"], text: ["Viram sugestões, e fecham sozinhas o que você diz que já fez.", "They become suggestions, and close by themselves what you say you did.", "Elles deviennent des suggestions et ferment ce que vous dites avoir fait."], tech: "suggestion_engine.js" },
      { id: "manual", kind: "source", title: ["Você", "You", "Vous"], text: ["Ações criadas na tela ou no Assistente de Respostas.", "Actions created on screen or from the Answer Assistant.", "Actions créées à l’écran ou depuis l’Assistant de réponses."], tech: "POST /v1/actions" },
      { id: "files", kind: "store", title: ["Notas de ação", "Action notes", "Notes d’action"], text: ["Uma nota por ação, com status, prazo e projeto.", "One note per action, with status, due date and project.", "Une note par action, avec statut, échéance et projet."], tech: "80_Acoes/*.md · actions_manager.js" },
      { id: "todoist", kind: "process", live: "todoist", title: ["Sincronização Todoist", "Todoist sync", "Synchro Todoist"], text: ["Envia e atualiza as ações no Todoist, e traz de volta o que você concluiu lá.", "Pushes actions to Todoist and brings back what you completed there.", "Envoie les actions à Todoist et rapporte ce que vous y avez terminé."], tech: "todoist_manager.js · api.todoist.com" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Lista com filtros; concluir, reabrir, sincronizar.", "Filtered list; complete, reopen, sync.", "Liste filtrée ; terminer, rouvrir, synchroniser."], tech: "/v1/actions · /v1/actions/:id/complete|reopen|sync" },
      { id: "screen", kind: "screen", title: ["Ações", "Actions", "Actions"], text: ["A lista que você vê e marca como feita.", "The list you see and tick off.", "La liste que vous voyez et cochez."], tech: "brain_dashboard.html (aba Ações)" },
    ],
    edges: [["frommeet", "files"], ["fromchat", "files"], ["manual", "files"], ["files", "todoist"], ["todoist", "files"], ["files", "api"], ["api", "screen"]],
  },
  {
    id: "calendar",
    tab: "Agenda",
    title: ["Agenda", "Calendar", "Agenda"],
    summary: ["A agenda junta o Google Agenda e o Outlook, atualizada a cada 15 minutos (nunca durante uma gravação).", "The calendar merges Google Calendar and Outlook, refreshed every 15 minutes (never while recording).", "L’agenda fusionne Google Agenda et Outlook, mise à jour toutes les 15 minutes (jamais pendant un enregistrement)."],
    steps: [
      { id: "google", kind: "source", live: "google", title: ["Google Agenda", "Google Calendar", "Google Agenda"], text: ["Lido com a sua autorização do Google (OAuth).", "Read with your Google authorisation (OAuth).", "Lu avec votre autorisation Google (OAuth)."], tech: "google_calendar_sync.js · ~/.openclaw/google-*.txt" },
      { id: "outlook", kind: "source", live: "outlook", title: ["Outlook", "Outlook", "Outlook"], text: ["Lido pelo link de calendário publicado (ICS).", "Read through the published calendar link (ICS).", "Lu via le lien de calendrier publié (ICS)."], tech: "sync_outlook_calendar.js" },
      { id: "sync", kind: "process", live: "calendar", title: ["Sincronização a cada 15 min", "Sync every 15 min", "Synchro toutes les 15 min"], text: ["Busca os eventos, remove duplicados e guarda os nomes reais.", "Fetches events, removes duplicates and keeps the real names.", "Récupère les événements, retire les doublons et garde les vrais noms."], tech: "refreshCalendarCache() · G2_CALENDAR_REFRESH_MS" },
      { id: "store", kind: "store", title: ["Cópia local da agenda", "Local calendar copy", "Copie locale de l’agenda"], text: ["Os próximos 7 dias ficam salvos no vault.", "The next 7 days are kept in the vault.", "Les 7 prochains jours sont gardés dans le coffre."], tech: "99_Config/google-calendar-events.json · 99_Config/meetings.json" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Entrega os eventos já juntos e ordenados.", "Serves the merged, sorted events.", "Fournit les événements fusionnés et triés."], tech: "/v1/calendar/events · /v1/calendar/refresh · calendar_manager.js" },
      { id: "screen", kind: "screen", title: ["Agenda, Resumo e Reuniões", "Calendar, Overview and Meetings", "Agenda, Aperçu et Réunions"], text: ["A mesma lista aparece nos três lugares; em Reuniões serve para vincular a gravação.", "The same list shows in all three; in Meetings it links the recording.", "La même liste apparaît aux trois endroits ; dans Réunions elle lie l’enregistrement."], tech: "brain_dashboard.html · meeting_dashboard.html" },
    ],
    edges: [["google", "sync"], ["outlook", "sync"], ["sync", "store"], ["store", "api"], ["api", "screen"]],
  },
  {
    id: "search",
    tab: "Pesquisa",
    title: ["Pesquisar", "Search", "Recherche"],
    summary: ["Sua pergunta é respondida a partir das suas próprias notas, com as fontes; o NotebookLM é opcional.", "Your question is answered from your own notes, with sources; NotebookLM is optional.", "Votre question est répondue à partir de vos notes, avec les sources ; NotebookLM est optionnel."],
    steps: [
      { id: "question", kind: "source", title: ["Sua pergunta", "Your question", "Votre question"], text: ["Digitada aqui ou falada nos óculos.", "Typed here or spoken into the glasses.", "Tapée ici ou dite aux lunettes."], tech: "POST /v1/brain/search" },
      { id: "index", kind: "store", title: ["Índice das notas", "Notes index", "Index des notes"], text: ["Todas as notas .md, indexadas em memória e reindexadas quando mudam.", "Every .md note, indexed in memory and re-indexed when it changes.", "Toutes les notes .md, indexées en mémoire et réindexées si elles changent."], tech: "knowledge_vault.js" },
      { id: "rank", kind: "process", title: ["Busca e ordenação", "Search and ranking", "Recherche et classement"], text: ["Acha as notas que falam do assunto e dá preferência às mais recentes.", "Finds the notes about the subject and prefers the most recent.", "Trouve les notes sur le sujet et privilégie les plus récentes."], tech: "knowledge_vault.js (recency rerank)" },
      { id: "notebook", kind: "source", live: "notebooklm", title: ["NotebookLM (opcional)", "NotebookLM (optional)", "NotebookLM (optionnel)"], text: ["Pergunta também ao seu caderno no Google NotebookLM.", "Also asks your Google NotebookLM notebook.", "Interroge aussi votre carnet Google NotebookLM."], tech: "notebooklm_manager.js · notebooklm_bridge.py · /v1/notebooklm/ask" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Devolve a resposta com as notas de origem.", "Returns the answer with the source notes.", "Renvoie la réponse avec les notes sources."], tech: "/v1/brain/search" },
      { id: "screen", kind: "screen", title: ["Pesquisar", "Search", "Recherche"], text: ["Resposta e links para as notas.", "Answer and links to the notes.", "Réponse et liens vers les notes."], tech: "brain_dashboard.html (aba Pesquisa)" },
    ],
    edges: [["question", "rank"], ["index", "rank"], ["rank", "api"], ["question", "notebook"], ["notebook", "api"], ["api", "screen"]],
  },
  {
    id: "conversations",
    tab: "Conversas",
    title: ["Conversas", "Conversations", "Conversations"],
    summary: ["O que você conversa com o ChatGPT e o Claude no navegador vira nota no vault, com um resumo diário.", "What you discuss with ChatGPT and Claude in the browser becomes a vault note, with a daily summary.", "Vos échanges avec ChatGPT et Claude dans le navigateur deviennent des notes, avec un résumé quotidien."],
    steps: [
      { id: "browser", kind: "source", title: ["ChatGPT e Claude no navegador", "ChatGPT and Claude in the browser", "ChatGPT et Claude dans le navigateur"], text: ["As conversas que você abre.", "The conversations you open.", "Les conversations que vous ouvrez."], tech: "chatgpt.com · claude.ai" },
      { id: "userscript", kind: "process", title: ["Extensão Tampermonkey", "Tampermonkey script", "Script Tampermonkey"], text: ["Copia a conversa e manda só para o seu computador.", "Copies the conversation and sends it only to your computer.", "Copie la conversation et l’envoie seulement à votre ordinateur."], tech: "even-capture.user.js → http://127.0.0.1:4025" },
      { id: "server", kind: "process", live: "capture", title: ["Servidor de captura", "Capture server", "Serveur de capture"], text: ["Recebe, limpa e grava cada conversa.", "Receives, cleans and writes each conversation.", "Reçoit, nettoie et écrit chaque conversation."], tech: "conversation_capture_server.js (:4025) · conversation_capture_writer.js" },
      { id: "notes", kind: "store", title: ["Notas das conversas", "Conversation notes", "Notes de conversation"], text: ["Uma nota por conversa; pedidos seus viram ações.", "One note per conversation; your requests become actions.", "Une note par conversation ; vos demandes deviennent des actions."], tech: "90_Imports/ChatGPT|Claude/processed/*.md · 80_Acoes/cap-*" },
      { id: "digest", kind: "process", title: ["Resumo diário por IA", "Daily AI digest", "Résumé quotidien IA"], text: ["Resume o dia de conversas (janela de 36 h).", "Summarises the day’s conversations (36 h window).", "Résume les conversations du jour (fenêtre de 36 h)."], tech: "conversation_capture_summary.js · 99_Config/capture-digests/digests.json" },
      { id: "screen", kind: "screen", title: ["Conversas", "Conversations", "Conversations"], text: ["Lista, resumo do dia e arquivo.", "List, daily summary and archive.", "Liste, résumé du jour et archives."], tech: "capture_dashboard.html (/v1/capture/dashboard)" },
    ],
    edges: [["browser", "userscript"], ["userscript", "server"], ["server", "notes"], ["notes", "digest"], ["digest", "screen"], ["notes", "screen"]],
  },
  {
    id: "workout",
    tab: "Treino",
    title: ["Treino", "Workout", "Entraînement"],
    summary: ["O treino do dia vem de planos salvos no vault e o que você registra volta para lá.", "The day’s workout comes from plans saved in the vault, and what you log goes back there.", "La séance du jour vient des plans du coffre, et ce que vous notez y retourne."],
    steps: [
      { id: "plans", kind: "store", title: ["Planos de treino", "Workout plans", "Plans d’entraînement"], text: ["Seus treinos e histórico, por perfil.", "Your workouts and history, per profile.", "Vos séances et historique, par profil."], tech: "PersonalCommandCenter/02_Workouts/" },
      { id: "service", kind: "process", title: ["Motor de treino", "Workout engine", "Moteur d’entraînement"], text: ["Escolhe o treino de hoje e registra séries e cargas.", "Picks today’s workout and records sets and loads.", "Choisit la séance du jour et enregistre séries et charges."], tech: "workout_manager.js · workout/service.js · workout/store.js" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Serve a página do treino e recebe o que você marca.", "Serves the workout page and receives what you tick.", "Sert la page de séance et reçoit ce que vous cochez."], tech: "/v1/workout/app · /v1/workout/*" },
      { id: "screen", kind: "screen", title: ["Treino", "Workout", "Entraînement"], text: ["O treino de hoje, expandido.", "Today’s workout, expanded.", "La séance du jour, dépliée."], tech: "workout_app.html" },
    ],
    edges: [["plans", "service"], ["service", "plans"], ["service", "api"], ["api", "screen"]],
  },
  {
    id: "g2",
    tab: "G2 Simulator",
    title: ["Simulador G2", "G2 Simulator", "Simulateur G2"],
    summary: ["Mostra na tela exatamente o que os óculos Even G2 mostrariam, usando o mesmo código de exibição.", "Shows on screen exactly what the Even G2 glasses would display, using the same display code.", "Affiche exactement ce que les lunettes Even G2 montreraient, avec le même code d’affichage."],
    steps: [
      { id: "state", kind: "source", title: ["Reunião, busca e ações", "Meeting, search and actions", "Réunion, recherche et actions"], text: ["O mesmo conteúdo que iria para os óculos.", "The same content that would go to the glasses.", "Le même contenu qui irait aux lunettes."], tech: "meetingSession · /v1/brain/search" },
      { id: "core", kind: "process", title: ["Motor de exibição dos óculos", "Glasses display engine", "Moteur d’affichage des lunettes"], text: ["Corta o texto no tamanho da lente e cuida das páginas e gestos.", "Fits the text to the lens and handles pages and gestures.", "Adapte le texte à la lentille et gère pages et gestes."], tech: "g2_display_core.cjs (compartilhado com o app .ehpk)" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Recebe os gestos simulados e devolve a tela.", "Receives simulated gestures and returns the screen.", "Reçoit les gestes simulés et renvoie l’écran."], tech: "/v1/g2/simulator · /gesture · /search · /page" },
      { id: "screen", kind: "screen", title: ["Simulador G2", "G2 Simulator", "Simulateur G2"], text: ["A lente desenhada na tela, com os botões de gesto.", "The lens drawn on screen, with gesture buttons.", "La lentille dessinée à l’écran, avec les boutons de geste."], tech: "brain_dashboard.html (aba G2 Simulator)" },
    ],
    edges: [["state", "core"], ["core", "api"], ["api", "screen"]],
  },
  {
    id: "system",
    tab: "Sistema",
    title: ["Sistema", "System", "Système"],
    summary: ["Configurações, chaves e a verificação de saúde de cada serviço.", "Settings, keys and the health check of every service.", "Réglages, clés et vérification de santé de chaque service."],
    steps: [
      { id: "settings", kind: "store", title: ["Configurações", "Settings", "Réglages"], text: ["Preferências, pastas e portas, fora do vault.", "Preferences, folders and ports, outside the vault.", "Préférences, dossiers et ports, hors du coffre."], tech: "%LOCALAPPDATA%\\EvenBrain\\config\\settings.json · config_service.js" },
      { id: "secrets", kind: "store", title: ["Chaves de API", "API keys", "Clés d’API"], text: ["Guardadas criptografadas pelo Windows; nunca aparecem na tela.", "Stored encrypted by Windows; never shown on screen.", "Chiffrées par Windows ; jamais affichées."], tech: "secret_store.js (DPAPI)" },
      { id: "doctor", kind: "process", title: ["Verificação de saúde", "Health check", "Vérification de santé"], text: ["Testa se cada serviço está configurado e respondendo.", "Tests whether each service is configured and answering.", "Vérifie que chaque service est configuré et répond."], tech: "config/doctor.js · provider_health.js" },
      { id: "arch", kind: "process", title: ["Arquitetura viva", "Live architecture", "Architecture vivante"], text: ["Lê o próprio código para desenhar como o sistema está hoje.", "Reads the code itself to draw how the system is today.", "Lit le code lui-même pour dessiner le système actuel."], tech: "generate_architecture.js · /v1/architecture" },
      { id: "api", kind: "api", title: ["Servidor local", "Local server", "Serveur local"], text: ["Mostra e altera configurações; chaves só entram, nunca saem.", "Shows and changes settings; keys only go in, never out.", "Affiche et modifie les réglages ; les clés entrent, ne sortent jamais."], tech: "/v1/configuration · /v1/config/doctor · /v1/config/public" },
      { id: "screen", kind: "screen", title: ["Sistema", "System", "Système"], text: ["Configuração, integrações, dispositivos e arquitetura.", "Configuration, integrations, devices and architecture.", "Configuration, intégrations, appareils et architecture."], tech: "configuration_app.js · architecture.html" },
    ],
    edges: [["settings", "doctor"], ["secrets", "doctor"], ["settings", "api"], ["secrets", "api"], ["doctor", "api"], ["arch", "api"], ["api", "screen"]],
  },
];

// Plain status words.
const WORDS = {
  ok: ["funcionando", "working", "opérationnel"],
  warn: ["atenção", "attention", "attention"],
  error: ["com problema", "failing", "en échec"],
  off: ["desligado", "off", "désactivé"],
  lastOk: ["último sucesso", "last success", "dernier succès"],
  never: ["nunca", "never", "jamais"],
  ago: [(s) => `há ${s}`, (s) => `${s} ago`, (s) => `il y a ${s}`],
};

function ago(lang, iso, now) {
  const at = Date.parse(iso || "");
  if (!Number.isFinite(at)) return t(lang, WORDS.never);
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  const span = minutes < 90 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} d`;
  return t(lang, WORDS.ago)(span);
}

/** Live status for a step, from provider state. null when nothing is known. */
function statusFor(key, live, lang, now) {
  const fail = (state, message, fix) => ({ state, message, fix: fix || null });
  switch (key) {
    case "calendar": {
      const c = live.calendar || {};
      if (c.lastError && (!c.lastSuccessAt || Date.parse(c.lastErrorAt || c.lastAttemptAt || 0) >= Date.parse(c.lastSuccessAt))) {
        return fail("warn", `${t(lang, WORDS.lastOk)}: ${ago(lang, c.lastSuccessAt, now)} · ${String(c.lastError).slice(0, 120)}`);
      }
      return c.lastSuccessAt ? fail("ok", `${t(lang, WORDS.lastOk)}: ${ago(lang, c.lastSuccessAt, now)}`) : null;
    }
    case "google":
    case "outlook": {
      const c = (live.calendar || {})[key] || {};
      const brainGoogle = key === "google" ? live.brainGoogle : null;
      const error = c.lastError || (brainGoogle && brainGoogle.synced === false ? brainGoogle.reason : null);
      if (error) {
        const expired = /401|invalid_grant|unauthor|expired|revoked/i.test(String(error));
        return fail("error", expired
          ? t(lang, ["A autorização do Google expirou.", "The Google authorisation expired.", "L’autorisation Google a expiré."])
          : String(error).slice(0, 140),
        expired ? t(lang, ["Reconecte o Google em Sistema → Integrações.", "Reconnect Google in System → Integrations.", "Reconnectez Google dans Système → Intégrations."]) : null);
      }
      return c.lastSuccessAt ? fail("ok", `${t(lang, WORDS.lastOk)}: ${ago(lang, c.lastSuccessAt, now)} · ${c.meetings || 0}`) : null;
    }
    case "todoist": {
      const td = live.todoist || {};
      if (!td.configured) return fail("off", t(lang, ["Sem chave do Todoist.", "No Todoist key.", "Pas de clé Todoist."]));
      if (td.status !== "connected" || td.stale) return fail("warn", `${td.status || "?"} · ${t(lang, WORDS.lastOk)}: ${ago(lang, td.last_successful_sync_at, now)}`);
      return fail("ok", `${t(lang, WORDS.lastOk)}: ${ago(lang, td.last_successful_sync_at, now)}`);
    }
    case "brain": {
      const b = live.brain || {};
      if (!b.last_run_at) return null;
      const hours = (now - Date.parse(b.last_run_at)) / 3600000;
      const state = b.last_status !== "ok" ? "error" : hours > 13 ? "warn" : "ok";
      return fail(state, `${t(lang, ["última execução", "last run", "dernière exécution"])}: ${ago(lang, b.last_run_at, now)} · ${b.last_status || "?"}`);
    }
    case "notebooklm": {
      const n = live.notebooklm || {};
      if (n.ready) return fail("ok", t(lang, WORDS.ok));
      const auth = /auth/i.test(String(n.reason || n.error || ""));
      return fail(auth ? "error" : "off", auth
        ? t(lang, ["O login do Google no NotebookLM expirou.", "The Google login for NotebookLM expired.", "La connexion Google de NotebookLM a expiré."])
        : t(lang, ["Não está rodando.", "Not running.", "Non démarré."]),
      auth ? t(lang, ["Faça login de novo no NotebookLM (ponte notebooklm).", "Log in to NotebookLM again (notebooklm bridge).", "Reconnectez-vous à NotebookLM (pont notebooklm)."]) : null);
    }
    case "capture":
      return live.captureUp == null ? null
        : live.captureUp ? fail("ok", t(lang, WORDS.ok))
          : fail("error", t(lang, ["O servidor de captura (porta 4025) não responde.", "The capture server (port 4025) is not answering.", "Le serveur de capture (port 4025) ne répond pas."]),
            t(lang, ["Reinicie o Even Brain pelo atalho; ele religa a captura.", "Restart Even Brain from its shortcut; it restarts capture.", "Redémarrez Even Brain via son raccourci ; il relance la capture."]));
    case "meeting":
      return live.recording ? fail("ok", t(lang, ["gravando agora — abra o Pipeline para detalhes", "recording now — open the Pipeline for details", "enregistrement en cours — ouvrez le Pipeline"])) : null;
    default:
      return null;
  }
}

/** All flows, localised, with live status where known. */
function buildFlows({ language = "pt", live = {}, now = Date.now() } = {}) {
  const lang = LANG[language] != null ? language : "pt";
  return {
    ok: true,
    language: lang,
    kinds: KINDS.map((kind) => ({
      id: kind,
      label: t(lang, {
        source: ["De onde vem", "Where it comes from", "D’où ça vient"],
        process: ["O que acontece", "What happens", "Ce qui se passe"],
        store: ["Onde fica guardado", "Where it is kept", "Où c’est gardé"],
        api: ["Como chega ao navegador", "How it reaches the browser", "Comment ça arrive au navigateur"],
        screen: ["O que você vê", "What you see", "Ce que vous voyez"],
      }[kind]),
    })),
    flows: FLOWS.map((flow) => ({
      id: flow.id,
      tab: flow.tab,
      title: t(lang, flow.title),
      summary: t(lang, flow.summary),
      steps: flow.steps.map((step) => ({
        id: step.id,
        kind: step.kind,
        title: t(lang, step.title),
        text: t(lang, step.text),
        tech: step.tech,
        status: step.live ? statusFor(step.live, live, lang, now) : null,
      })),
      edges: flow.edges,
    })),
  };
}

module.exports = { buildFlows, FLOWS, KINDS };

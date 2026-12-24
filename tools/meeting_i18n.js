/*
 * Meeting Assistant localisation.
 *
 * The Meeting Assistant page was written in English and grew to ~2,500 lines of
 * UI built by hand in JavaScript. The cockpit around it follows the language
 * picked in its top bar (pt / en / fr, stored in /v1/settings/ui), but this page
 * did not: with the cockpit in Portuguese, Diagnostics, History and every status
 * label stayed in English.
 *
 * Rewriting every render function to call t() would touch hundreds of lines of
 * working meeting code. Instead this module translates what is ON SCREEN: it
 * walks the DOM, replaces known English UI strings (exact phrases, then a few
 * patterns for text with numbers in it), and keeps watching with a
 * MutationObserver so text rendered later is translated too. The English
 * original is remembered per node, so switching language back works and the
 * page's own code never sees translated text it did not write.
 *
 * User content is never touched: transcript, Copilot answers, meeting titles and
 * anything inside [data-i18n-skip] are skipped.
 *
 * Browser: loaded as a plain <script>, exposes window.EBI18n.
 * Node: require()d by the tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.EBI18n = api;
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // English UI string -> [Portuguese, French].
  const PHRASES = {
    // header / controls
    "← Overview": ["← Resumo", "← Aperçu"],
    "Meeting Assistant": ["Assistente de reunião", "Assistant de réunion"],
    "— Dashboard": ["— Painel", "— Tableau de bord"],
    "Checking systems…": ["Verificando sistemas…", "Vérification des systèmes…"],
    "Idle": ["Parado", "Inactif"],
    "Recording": ["Gravando", "Enregistrement"],
    "Paused": ["Pausado", "En pause"],
    // mini window (meeting_mini.html)
    "⧉ Mini window": ["⧉ Mini janela", "⧉ Mini-fenêtre"],
    "Transcript and tips in a small window that stays on top of the call": ["Transcrição e dicas numa janela pequena que fica por cima da chamada", "Transcription et conseils dans une petite fenêtre au-dessus de l'appel"],
    "The browser blocked the mini window. Allow pop-ups for this page and try again.": ["O navegador bloqueou a mini janela. Permita pop-ups nesta página e tente de novo.", "Le navigateur a bloqué la mini-fenêtre. Autorisez les fenêtres pop-up pour cette page et réessayez."],
    "Tips": ["Dicas", "Conseils"],
    "Reconnecting…": ["Reconectando…", "Reconnexion…"],
    "Smaller text": ["Texto menor", "Texte plus petit"],
    "Larger text": ["Texto maior", "Texte plus grand"],
    "Tips above or beside the transcript": ["Dicas acima ou ao lado da transcrição", "Conseils au-dessus ou à côté de la transcription"],
    "Open the full Meeting Assistant": ["Abrir o Assistente de reunião completo", "Ouvrir l'assistant de réunion complet"],
    "Collapse the tips": ["Recolher as dicas", "Réduire les conseils"],
    "Drag to resize · double-click to reset": ["Arraste para redimensionar · duplo clique para restaurar", "Glisser pour redimensionner · double-clic pour réinitialiser"],
    "↓ Live": ["↓ Ao vivo", "↓ En direct"],
    "Start the meeting in Even Brain and tips appear here.": ["Inicie a reunião no Even Brain e as dicas aparecem aqui.", "Démarrez la réunion dans Even Brain et les conseils apparaîtront ici."],
    "The model returned no readable answer.": ["O modelo não devolveu uma resposta legível.", "Le modèle n'a renvoyé aucune réponse lisible."],
    "held": ["mantida", "conservée"],
    "💡 Tip": ["💡 Dica", "💡 Conseil"],
    "❔ Question": ["❔ Pergunta", "❔ Question"],
    "✳ Technical term": ["✳ Termo técnico", "✳ Terme technique"],
    "ℹ Context": ["ℹ Contexto", "ℹ Contexte"],
    "⚖ Decision": ["⚖ Decisão", "⚖ Décision"],
    "⚠ Contradiction": ["⚠ Contradição", "⚠ Contradiction"],
    "⚠ Risk": ["⚠ Risco", "⚠ Risque"],
    "☑ Action": ["☑ Ação", "☑ Action"],
    "⏰ Deadline": ["⏰ Prazo", "⏰ Échéance"],
    "🔗 Dependency": ["🔗 Dependência", "🔗 Dépendance"],
    "☑ Requirement": ["☑ Requisito", "☑ Exigence"],
    // in-browser meeting reader (history drawer)
    "👁 View": ["👁 Ver", "👁 Voir"],
    "Read the summary here, without downloading": ["Ler o resumo aqui, sem baixar", "Lire le résumé ici, sans télécharger"],
    "⧉ Copy": ["⧉ Copiar", "⧉ Copier"],
    "Loading…": ["Carregando…", "Chargement…"],
    "Could not load this section.": ["Não foi possível carregar esta seção.", "Impossible de charger cette section."],
    "Nothing saved for this section.": ["Nada salvo nesta seção.", "Rien d'enregistré dans cette section."],
    "Not recording": ["Sem gravar", "Pas d’enregistrement"],
    "Live": ["Ao vivo", "En direct"],
    "Normal Conversation": ["Conversa normal", "Conversation normale"],
    "Interview — Candidate": ["Entrevista — Candidato", "Entretien — Candidat"],
    "Interview — Interviewer": ["Entrevista — Entrevistador", "Entretien — Recruteur"],
    "Auto": ["Auto", "Auto"],
    "STT —": ["STT —", "STT —"],
    "elapsed": ["decorrido", "écoulé"],
    "▶ Start recording": ["▶ Iniciar gravação", "▶ Démarrer l’enregistrement"],
    "⏸ Pause": ["⏸ Pausar", "⏸ Pause"],
    "▶ Resume": ["▶ Retomar", "▶ Reprendre"],
    "💾 Save & finish": ["💾 Salvar e encerrar", "💾 Enregistrer et terminer"],
    "⤢ Fit panels to screen": ["⤢ Ajustar painéis à tela", "⤢ Ajuster les panneaux à l’écran"],
    "↑ Transcript to top of page": ["↑ Transcrição no topo da página", "↑ Transcription en haut de page"],
    "Meeting history": ["Histórico de reuniões", "Historique des réunions"],
    "Diagnostics": ["Diagnóstico", "Diagnostic"],
    "Export transcript": ["Exportar transcrição", "Exporter la transcription"],
    "↺ Reset session": ["↺ Reiniciar sessão", "↺ Réinitialiser la session"],
    "Language": ["Idioma", "Langue"],
    "Translation": ["Tradução", "Traduction"],
    "Off": ["Desligada", "Désactivée"],
    "On": ["Ligada", "Activée"],
    "Mode": ["Modo", "Mode"],
    "Conversation": ["Conversa", "Conversation"],
    "Calendar": ["Agenda", "Agenda"],
    "Standalone": ["Avulsa", "Autonome"],
    "Meeting setup": ["Configurar reunião", "Configurer la réunion"],
    "Hide setup": ["Ocultar configuração", "Masquer la configuration"],
    "Meeting configuration": ["Configuração da reunião", "Configuration de la réunion"],
    "applies to this session": ["vale para esta sessão", "s’applique à cette session"],
    "Input language": ["Idioma de entrada", "Langue d’entrée"],
    "Auto-detect": ["Detectar automaticamente", "Détection automatique"],
    "Detecting": ["Detectando", "Détection"],
    "Calendar link": ["Vínculo com a agenda", "Lien avec l’agenda"],
    "— No link — standalone recording —": ["— Sem vínculo — gravação avulsa —", "— Aucun lien — enregistrement autonome —"],
    "Standalone recording — no calendar link.": ["Gravação avulsa — sem vínculo com a agenda.", "Enregistrement autonome — aucun lien avec l’agenda."],
    "↻ Agenda": ["↻ Agenda", "↻ Agenda"],
    "Syncing with Google Calendar...": ["Sincronizando com o Google Agenda...", "Synchronisation avec Google Agenda..."],
    "Preparation notes": ["Notas de preparação", "Notes de préparation"],
    "Candidate context": ["Contexto do candidato", "Contexte du candidat"],
    "context for the Answer Assistant": ["contexto para o Assistente de Respostas", "contexte pour l’Assistant de réponses"],
    "CV · role · criteria": ["CV · vaga · critérios", "CV · poste · critères"],
    "Save notes": ["Salvar notas", "Enregistrer les notes"],
    "📎 Attach": ["📎 Anexar", "📎 Joindre"],
    "Clear": ["Limpar", "Effacer"],
    "Up to 5 files · TXT, PDF, Word": ["Até 5 arquivos · TXT, PDF, Word", "Jusqu’à 5 fichiers · TXT, PDF, Word"],
    "No preparation notes added for this session.": ["Nenhuma nota de preparação nesta sessão.", "Aucune note de préparation pour cette session."],
    "Not saved yet": ["Ainda não salvas", "Pas encore enregistrées"],
    "Saved.": ["Salvo.", "Enregistré."],
    "Saving…": ["Salvando…", "Enregistrement…"],
    "Cleared.": ["Limpo.", "Effacé."],
    "Include automatic prep from my conversations": ["Incluir prep automático das minhas conversas", "Inclure la préparation automatique de mes conversations"],
    "↻ Regenerate": ["↻ Gerar de novo", "↻ Régénérer"],
    "Prep history": ["Histórico de prep notes", "Historique des préparations"],
    "Use": ["Usar", "Utiliser"],
    "No archived prep yet.": ["Nenhuma prep arquivada ainda.", "Aucune préparation archivée."],
    "Pick a calendar meeting to get its automatic prep.": ["Escolha uma reunião da agenda para ter o prep automático.", "Choisissez une réunion de l’agenda pour sa préparation automatique."],
    "Building prep from your conversations…": ["Montando o prep a partir das suas conversas…", "Préparation à partir de vos conversations…"],
    "Loaded from history — Save notes to use it.": ["Carregado do histórico — clique em Salvar notas para usar.", "Chargé depuis l’historique — enregistrez pour l’utiliser."],
    "Prep notes are archived when the meeting is saved, and the next meeting starts empty.": ["As prep notes vão para o histórico quando a reunião é salva, e a próxima reunião começa vazia.", "Les notes sont archivées à l’enregistrement de la réunion ; la suivante commence vide."],
    "Maximum 5 files at a time.": ["No máximo 5 arquivos por vez.", "5 fichiers maximum à la fois."],
    "Failed to attach file(s).": ["Falha ao anexar arquivo(s).", "Échec de l’ajout du ou des fichiers."],
    "Empty": ["Vazio", "Vide"],
    "Failed": ["Falhou", "Échec"],
    "Status unavailable": ["Status indisponível", "Statut indisponible"],
    "✓ Copied": ["✓ Copiado", "✓ Copié"],
    "✓ Saved": ["✓ Salvo", "✓ Enregistré"],
    "Copy failed": ["Falha ao copiar", "Échec de la copie"],
    // transcript panel
    "Transcript": ["Transcrição", "Transcription"],
    "Original": ["Original", "Original"],
    "Split": ["Lado a lado", "Côte à côte"],
    "Column": ["Coluna", "Colonne"],
    "Wide": ["Larga", "Large"],
    "◧ Side": ["◧ Lado", "◧ Côté"],
    "⬓ Stacked": ["⬓ Empilhado", "⬓ Empilé"],
    "Auto-scroll": ["Rolagem automática", "Défilement auto"],
    "⤢ Focus": ["⤢ Foco", "⤢ Focus"],
    "Nothing captured yet": ["Nada capturado ainda", "Rien de capturé pour l’instant"],
    "Transcription appears here as soon as the meeting starts.": ["A transcrição aparece aqui assim que a reunião começar.", "La transcription apparaît ici dès le début de la réunion."],
    "↓ Return to live": ["↓ Voltar ao ao vivo", "↓ Revenir au direct"],
    // copilot
    "Answer Assistant": ["Assistente de Respostas", "Assistant de réponses"],
    "Interview Answer Assistant": ["Assistente de Respostas (entrevista)", "Assistant de réponses (entretien)"],
    "Interviewer Answer Assistant": ["Assistente de Respostas (entrevistador)", "Assistant de réponses (recruteur)"],
    "Answer": ["Responder", "Répondre"],
    "Listening": ["Ouvindo", "À l’écoute"],
    "Generating": ["Gerando", "Génération"],
    "Ready": ["Pronto", "Prêt"],
    "Held": ["Retido", "Retenu"],
    "Keeping this answer while you use it. The next one waits below.": ["Esta resposta fica enquanto você a usa. A próxima espera embaixo.", "Cette réponse reste tant que vous l'utilisez. La suivante attend en dessous."],
    "Next:": ["Próxima:", "Suivante :"],
    "Keep": ["Fixar", "Garder"],
    "Release": ["Soltar", "Libérer"],
    "Show now": ["Mostrar agora", "Afficher"],
    "Previous answer": ["Resposta anterior", "Réponse précédente"],
    "Previous answer (← key)": ["Resposta anterior (tecla ←)", "Réponse précédente (touche ←)"],
    "Keep this answer until you release it": ["Manter esta resposta até você soltar", "Garder cette réponse jusqu'à ce que vous la libériez"],
    "Keep this answer until you release it (P key)": ["Manter esta resposta até você soltar (tecla P)", "Garder cette réponse jusqu'à ce que vous la libériez (touche P)"],
    "Show the next answer now": ["Mostrar a próxima resposta agora", "Afficher la réponse suivante"],
    "Show the next answer now (→ key)": ["Mostrar a próxima resposta agora (tecla →)", "Afficher la réponse suivante (touche →)"],
    "Waiting until you release this answer": ["Esperando você soltar esta resposta", "En attente : libérez cette réponse"],
    "Enters when you finish speaking": ["Entra quando você terminar de falar", "Arrive quand vous aurez fini de parler"],
    "Enters after you have had time to read": ["Entra depois do tempo de leitura", "Arrive après le temps de lecture"],
    "This answer stays until you release it": ["Esta resposta fica até você soltar", "Cette réponse reste jusqu'à ce que vous la libériez"],
    "Question": ["Pergunta", "Question"],
    "Technical term": ["Termo técnico", "Terme technique"],
    "Decision": ["Decisão", "Décision"],
    "Contradiction": ["Contradição", "Contradiction"],
    "Risk": ["Risco", "Risque"],
    "Action": ["Tarefa", "Action"],
    "Deadline": ["Prazo", "Échéance"],
    "Dependency": ["Dependência", "Dépendance"],
    "Requirement": ["Requisito", "Exigence"],
    "Open question": ["Pergunta em aberto", "Question ouverte"],
    "Decisions, tasks and deadlines": ["Decisões, tarefas e prazos", "Décisions, tâches et échéances"],
    "Answer held": ["Resposta retida", "Réponse retenue"],
    "Error": ["Erro", "Erreur"],
    "Need context": ["Precisa de contexto", "Contexte nécessaire"],
    "Waiting for context": ["Aguardando contexto", "En attente de contexte"],
    "Question detected": ["Pergunta detectada", "Question détectée"],
    "Answer Assistant off": ["Assistente de Respostas desligado", "Assistant de réponses désactivé"],
    "Answer Assistant unavailable": ["Assistente de Respostas indisponível", "Assistant de réponses indisponible"],
    "No active suggestion": ["Nenhuma sugestão ativa", "Aucune suggestion active"],
    "Listening for the question to suggest an answer…": ["Ouvindo a pergunta para sugerir uma resposta…", "À l’écoute de la question pour suggérer une réponse…"],
    "Watching for questions, decisions, risks and actions.": ["Atento a perguntas, decisões, riscos e ações.", "À l’affût des questions, décisions, risques et actions."],
    "Current": ["Atual", "Actuel"],
    "Recent": ["Recentes", "Récents"],
    "Context": ["Contexto", "Contexte"],
    "Ask this": ["Pergunte isto", "Posez ceci"],
    "Suggested answer": ["Resposta sugerida", "Réponse suggérée"],
    "Next question": ["Próxima pergunta", "Question suivante"],
    "Follow-up": ["Continuação", "Relance"],
    "More detail": ["Mais detalhes", "Plus de détails"],
    "Why": ["Por quê", "Pourquoi"],
    "Interviewer": ["Entrevistador", "Recruteur"],
    "Candidate": ["Candidato", "Candidat"],
    "Save decision": ["Salvar decisão", "Enregistrer la décision"],
    "Create action": ["Criar ação", "Créer une action"],
    "Marked useful.": ["Marcado como útil.", "Marqué comme utile."],
    "Marked not useful.": ["Marcado como não útil.", "Marqué comme inutile."],
    "Dismissed.": ["Descartado.", "Ignoré."],
    "Draft kept for later review.": ["Rascunho guardado para revisar depois.", "Brouillon conservé pour plus tard."],
    "Preparation source": ["Fonte da preparação", "Source de préparation"],
    "Linked meeting": ["Reunião vinculada", "Réunion liée"],
    "This looks like an interview. Switch the mode so the Answer Assistant suggests the right questions:": ["Parece uma entrevista. Troque o modo para o Assistente de Respostas sugerir as perguntas certas:", "On dirait un entretien. Changez de mode pour que l’Assistant de réponses propose les bonnes questions :"],
    "I am the interviewer": ["Sou o entrevistador", "Je suis le recruteur"],
    "I am the candidate": ["Sou o candidato", "Je suis le candidat"],
    "Dismiss": ["Ignorar", "Ignorer"],
    // pipeline sheet
    "Pipeline": ["Pipeline", "Pipeline"],
    "What happens to the audio at each stage, live.": ["O que acontece com o áudio em cada etapa, ao vivo.", "Ce qui arrive à l’audio à chaque étape, en direct."],
    "↗ New window": ["↗ Nova janela", "↗ Nouvelle fenêtre"],
    "Open in a separate window (second monitor)": ["Abrir numa janela separada (segundo monitor)", "Ouvrir dans une fenêtre séparée (second écran)"],
    "See every stage of the transcription, live": ["Ver cada etapa da transcrição ao vivo", "Voir chaque étape de la transcription en direct"],
    "Drag to resize": ["Arraste para redimensionar", "Glissez pour redimensionner"],
    "Close": ["Fechar", "Fermer"],
    // footer / drawers
    "🕘 History": ["🕘 Histórico", "🕘 Historique"],
    "📟 Diagnostics": ["📟 Diagnóstico", "📟 Diagnostic"],
    "🧭 Pipeline": ["🧭 Pipeline", "🧭 Pipeline"],
    "Capture idle": ["Captura parada", "Capture inactive"],
    "Live pipeline state, plus the shareable story of what happened to this conversation.": ["Estado do pipeline ao vivo e o relatório compartilhável do que aconteceu nesta conversa.", "État du pipeline en direct et le rapport partageable de ce qui est arrivé à cette conversation."],
    "📋 Copy report": ["📋 Copiar relatório", "📋 Copier le rapport"],
    "⬇ Download .md": ["⬇ Baixar .md", "⬇ Télécharger .md"],
    "Search saved sessions and transcripts.": ["Busque sessões e transcrições salvas.", "Recherchez les sessions et transcriptions enregistrées."],
    "Reset this session?": ["Reiniciar esta sessão?", "Réinitialiser cette session ?"],
    "The current transcript, translation and Answer Assistant hints will be discarded. Saved meetings are not affected.": ["A transcrição, a tradução e as dicas do Assistente de Respostas atuais serão descartadas. Reuniões salvas não são afetadas.", "La transcription, la traduction et les suggestions de l’Assistant de réponses en cours seront supprimées. Les réunions enregistrées ne sont pas touchées."],
    "Cancel": ["Cancelar", "Annuler"],
    "Reset session": ["Reiniciar sessão", "Réinitialiser la session"],
    "Full": ["Completa", "Complète"],
    "PDF": ["PDF", "PDF"],
    "Summary": ["Resumo", "Résumé"],
    "📋 Diagnostic": ["📋 Diagnóstico", "📋 Diagnostic"],
    // system status popover
    "All systems operational": ["Todos os sistemas operando", "Tous les systèmes opérationnels"],
    "Open full system status →": ["Abrir status completo do sistema →", "Ouvrir l’état complet du système →"],
    "OK": ["OK", "OK"],
    "medium": ["médio", "moyen"],
    "low": ["baixo", "faible"],
    "high": ["alto", "élevé"],
    "Vault index": ["Índice do vault", "Index du coffre"],
    "Transcription key": ["Chave de transcrição", "Clé de transcription"],
    "AI key": ["Chave de IA", "Clé d’IA"],
    "Missing": ["Faltando", "Manquante"],
    "Gmail alerts": ["Alertas do Gmail", "Alertes Gmail"],
    "Cloudflare risk": ["Risco Cloudflare", "Risque Cloudflare"],
    // diagnostics groups / rows
    "Healthy": ["Saudável", "Sain"],
    "Degraded": ["Degradado", "Dégradé"],
    "Provider share": ["Uso por provedor", "Répartition par fournisseur"],
    "Session": ["Sessão", "Session"],
    "Meeting ID": ["ID da reunião", "ID de réunion"],
    "Session #": ["Sessão nº", "Session n°"],
    "State": ["Estado", "État"],
    "Duration": ["Duração", "Durée"],
    "Audio input": ["Entrada de áudio", "Entrée audio"],
    "Source": ["Fonte", "Source"],
    "Capture running": ["Captura rodando", "Capture en cours"],
    "Yes": ["Sim", "Oui"],
    "No": ["Não", "Non"],
    "Last audio chunk": ["Último bloco de áudio", "Dernier bloc audio"],
    "Buffered chunks": ["Blocos em buffer", "Blocs en tampon"],
    "Level": ["Nível", "Niveau"],
    "Speech to text": ["Fala para texto", "Parole vers texte"],
    "Engine": ["Motor", "Moteur"],
    "Provider / model": ["Provedor / modelo", "Fournisseur / modèle"],
    "Socket": ["Conexão", "Connexion"],
    "Last partial": ["Último parcial", "Dernier partiel"],
    "Last final": ["Último final", "Dernier final"],
    "Partial → final": ["Parcial → final", "Partiel → final"],
    "Final chunks": ["Trechos finais", "Segments finaux"],
    "Reconnects": ["Reconexões", "Reconnexions"],
    "Fallback reason": ["Motivo do fallback", "Raison du repli"],
    "Segments": ["Trechos", "Segments"],
    "Last commit": ["Último trecho gravado", "Dernier segment enregistré"],
    "Characters": ["Caracteres", "Caractères"],
    "Rendered rows": ["Linhas na tela", "Lignes affichées"],
    "Phase": ["Fase", "Phase"],
    "Queue depth": ["Fila", "File d’attente"],
    "Last answer age": ["Idade da última resposta", "Âge de la dernière réponse"],
    "Last answer latency": ["Latência da última resposta", "Latence de la dernière réponse"],
    "Parse repairs": ["Reparos de parsing", "Réparations d’analyse"],
    "Fragments buffered": ["Fragmentos em buffer", "Fragments en tampon"],
    "Stale skipped": ["Antigas ignoradas", "Obsolètes ignorées"],
    "Superseded": ["Substituídas", "Remplacées"],
    "Last parse error": ["Último erro de parsing", "Dernière erreur d’analyse"],
    "Transport": ["Transporte", "Transport"],
    "Dashboard socket": ["Conexão do painel", "Connexion du tableau de bord"],
    "Server WS clients": ["Clientes WS do servidor", "Clients WS du serveur"],
    "Audio sockets": ["Conexões de áudio", "Connexions audio"],
    "Status poll": ["Consulta de status", "Interrogation du statut"],
    "Recent errors": ["Erros recentes", "Erreurs récentes"],
    "Errors": ["Erros", "Erreurs"],
    "none": ["nenhum", "aucun"],
    "connected": ["conectado", "connecté"],
    "disconnected": ["desconectado", "déconnecté"],
    "idle": ["parado", "inactif"],
    "listening": ["ouvindo", "à l’écoute"],
    "conversation": ["conversa", "conversation"],
    "streaming": ["streaming", "streaming"],
    "ready": ["pronto", "prêt"],
    "· ready": ["· pronto", "· prêt"],
    // tooltips / placeholders
    "Untitled meeting": ["Reunião sem título", "Réunion sans titre"],
    "Speech-to-text provider": ["Provedor de fala para texto", "Fournisseur de parole vers texte"],
    "Speech-to-text provider — click for the Pipeline and manual switch": ["Provedor de fala para texto — clique para ver o Pipeline e trocar manualmente", "Fournisseur de parole vers texte — cliquez pour le Pipeline et le changement manuel"],
    "More options": ["Mais opções", "Plus d’options"],
    "Add observations, documents or context the Answer Assistant should use…": ["Adicione observações, documentos ou contexto para o Assistente de Respostas usar…", "Ajoutez des observations, documents ou contexte pour l’Assistant de réponses…"],
    "Text size": ["Tamanho do texto", "Taille du texte"],
    "Answer text size": ["Tamanho do texto da resposta", "Taille du texte de la réponse"],
    "Reading column width": ["Largura da coluna de leitura", "Largeur de la colonne de lecture"],
    "Panel layout": ["Layout dos painéis", "Disposition des panneaux"],
    "Follow the live text automatically": ["Acompanhar o texto ao vivo automaticamente", "Suivre le texte en direct automatiquement"],
    "Give the transcript the whole assistant": ["Dar o assistente inteiro à transcrição", "Donner tout l’assistant à la transcription"],
    "Give the Answer Assistant the whole screen": ["Dar a tela inteira ao Assistente de Respostas", "Donner tout l’écran à l’Assistant de réponses"],
    "Show the Answer Assistant again": ["Mostrar o Assistente de Respostas de novo", "Réafficher l’Assistant de réponses"],
    "Show the transcript again": ["Mostrar a transcrição de novo", "Réafficher la transcription"],
    "Collapse the transcript": ["Recolher a transcrição", "Replier la transcription"],
    "Expand the transcript": ["Expandir a transcrição", "Déplier la transcription"],
    "Collapse the Answer Assistant": ["Recolher o Assistente de Respostas", "Replier l’Assistant de réponses"],
    "Expand the Answer Assistant": ["Expandir o Assistente de Respostas", "Déplier l’Assistant de réponses"],
    "Drag to resize · double-click to fit the screen": ["Arraste para redimensionar · clique duplo para ajustar à tela", "Glissez pour redimensionner · double-clic pour ajuster à l’écran"],
    "Copy the full report to the clipboard": ["Copiar o relatório completo", "Copier le rapport complet"],
    "Download the report as Markdown": ["Baixar o relatório em Markdown", "Télécharger le rapport en Markdown"],
    "Search meetings…": ["Buscar reuniões…", "Rechercher des réunions…"],
    "Full transcript, plain text": ["Transcrição completa, texto simples", "Transcription complète, texte brut"],
    "Full transcript as PDF": ["Transcrição completa em PDF", "Transcription complète en PDF"],
    "Even Brain summary only": ["Só o resumo do Even Brain", "Résumé Even Brain uniquement"],
    "Translated text only, if this session had translation on": ["Só o texto traduzido, se a sessão teve tradução", "Texte traduit uniquement, si la traduction était active"],
    "Copy this conversation's transcription diagnostic": ["Copiar o diagnóstico de transcrição desta conversa", "Copier le diagnostic de transcription de cette conversation"],
    "Today": ["Hoje", "Aujourd’hui"],
  };

  // Text with numbers or names in it. Each entry: regex on the English text,
  // then [pt, fr] builders receiving the match.
  const PATTERNS = [
    [/^(\d+) services? need attention$/, [(m) => `${m[1]} serviço${m[1] === "1" ? "" : "s"} precisa${m[1] === "1" ? "" : "m"} de atenção`, (m) => `${m[1]} service${m[1] === "1" ? "" : "s"} à vérifier`]],
    [/^Recent · (\d+)$/, [(m) => `Recentes · ${m[1]}`, (m) => `Récents · ${m[1]}`]],
    [/^(\d+) meetings \(7d\) · sync (.+)$/, [(m) => `${m[1]} reuniões (7d) · sinc. ${m[2]}`, (m) => `${m[1]} réunions (7j) · synchro ${m[2]}`]],
    [/^(\d+) meetings \(7d\)$/, [(m) => `${m[1]} reuniões (7d)`, (m) => `${m[1]} réunions (7j)`]],
    [/^Today (\d\d:\d\d) · (.+)$/, [(m) => `Hoje ${m[1]} · ${m[2]}`, (m) => `Aujourd’hui ${m[1]} · ${m[2]}`]],
    [/^Transcription · (Healthy|Degraded|Idle|Bad) · ([\d.]+)% connected · (\d+) switch\(es\)$/, [
      (m) => `Transcrição · ${{ Healthy: "Saudável", Degraded: "Degradada", Idle: "Parada", Bad: "Ruim" }[m[1]]} · ${m[2]}% conectada · ${m[3]} troca(s)`,
      (m) => `Transcription · ${{ Healthy: "Saine", Degraded: "Dégradée", Idle: "Inactive", Bad: "Mauvaise" }[m[1]]} · ${m[2]}% connectée · ${m[3]} changement(s)`,
    ]],
    [/^([\d.]+)% · (\d+) conn · (\d+) fail · (\d+) seg$/, [(m) => `${m[1]}% · ${m[2]} conexões · ${m[3]} falhas · ${m[4]} trechos`, (m) => `${m[1]}% · ${m[2]} connexions · ${m[3]} échecs · ${m[4]} segments`]],
    [/^Auto \((DETECTING|[A-Z]{2})\)$/, [(m) => `Auto (${m[1] === "DETECTING" ? "DETECTANDO" : m[1]})`, (m) => `Auto (${m[1] === "DETECTING" ? "DÉTECTION" : m[1]})`]],
    [/^Original · Auto \((DETECTING|[A-Z]{2})\)$/, [(m) => `Original · Auto (${m[1] === "DETECTING" ? "DETECTANDO" : m[1]})`, (m) => `Original · Auto (${m[1] === "DETECTING" ? "DÉTECTION" : m[1]})`]],
    [/^(.+) · (ready|connecting|streaming|fallback|idle)$/, [(m) => `${m[1]} · ${{ ready: "pronto", connecting: "conectando", streaming: "streaming", fallback: "fallback", idle: "parado" }[m[2]]}`, (m) => `${m[1]} · ${{ ready: "prêt", connecting: "connexion", streaming: "streaming", fallback: "repli", idle: "inactif" }[m[2]]}`]],
    [/^(\d+) min$/, [(m) => `${m[1]} min`, (m) => `${m[1]} min`]],
    [/^Reading (\d+) file\(s\)\.\.\.$/, [(m) => `Lendo ${m[1]} arquivo(s)...`, (m) => `Lecture de ${m[1]} fichier(s)...`]],
    [/^Attached: (.+)$/, [(m) => `Anexado: ${m[1]}`, (m) => `Joint : ${m[1]}`]],
    [/^Saved at (.+)$/, [(m) => `Salvas às ${m[1]}`, (m) => `Enregistrées à ${m[1]}`]],
    [/^Not saved: (.+)$/, [(m) => `Não foram salvas: ${m[1]}`, (m) => `Non enregistrées : ${m[1]}`]],
    [/^Could not save: (.+)$/, [(m) => `Não foi possível salvar: ${m[1]}`, (m) => `Impossible d’enregistrer : ${m[1]}`]],
    [/^Agenda unavailable: (.*)$/, [(m) => `Agenda indisponível: ${m[1]}`, (m) => `Agenda indisponible : ${m[1]}`]],
    [/^Error: (.*)$/, [(m) => `Erro: ${m[1]}`, (m) => `Erreur : ${m[1]}`]],
    [/^Capture (idle|running|stopped)(.*)$/, [
      (m) => `Captura ${{ idle: "parada", running: "rodando", stopped: "parada" }[m[1]]}${m[2]}`,
      (m) => `Capture ${{ idle: "inactive", running: "en cours", stopped: "arrêtée" }[m[1]]}${m[2]}`,
    ]],
  ];

  // Containers that hold the user's own words or data. Never translated.
  const SKIP_SELECTOR = [
    "[data-i18n-skip]",
    // Transcript rows (the empty state around them is UI and IS translated).
    ".seg",
    ".qs-body", ".hist-item .t", "#prepNotesText", "#calendarEventInfo",
    ".pl-ev-detail", ".pl-quote",
    "script", "style", "textarea",
  ].join(",");

  const ATTRS = ["title", "placeholder", "aria-label"];
  const INDEX = { pt: 0, fr: 1 };

  let language = "en";
  const originals = new WeakMap(); // text node -> { source, rendered }

  function translatePhrase(text, lang = language) {
    if (lang === "en" || !(lang in INDEX)) return text;
    const i = INDEX[lang];
    if (Object.prototype.hasOwnProperty.call(PHRASES, text)) return PHRASES[text][i];
    for (const [pattern, builders] of PATTERNS) {
      const match = pattern.exec(text);
      if (match) return builders[i](match);
    }
    return null;
  }

  /** Translate one string, keeping surrounding whitespace. null when unknown. */
  function t(text, lang = language) {
    const raw = String(text == null ? "" : text);
    const trimmed = raw.replace(/\s+/g, " ").trim();
    if (!trimmed) return raw;
    const out = translatePhrase(trimmed, lang);
    if (out == null) return lang === "en" ? raw : null;
    const lead = /^\s*/.exec(raw)[0];
    const trail = /\s*$/.exec(raw)[0];
    return lang === "en" ? raw : `${lead}${out}${trail}`;
  }

  function skipped(element) {
    return !element || (element.closest && element.closest(SKIP_SELECTOR));
  }

  function localizeTextNode(node) {
    const parent = node.parentElement;
    if (skipped(parent)) return;
    const memo = originals.get(node);
    // The page rewrote this node since we last translated it: its new value is
    // the new English source.
    const source = memo && node.nodeValue === memo.rendered ? memo.source : node.nodeValue;
    if (language === "en") {
      if (memo && node.nodeValue === memo.rendered && memo.rendered !== memo.source) {
        memo.rendered = memo.source;
        node.nodeValue = memo.source;
      }
      return;
    }
    const translated = t(source);
    if (translated == null) { originals.delete(node); return; }
    if (node.nodeValue !== translated) node.nodeValue = translated;
    originals.set(node, { source, rendered: translated });
  }

  function localizeAttributes(element) {
    if (skipped(element)) return;
    for (const attr of ATTRS) {
      if (!element.hasAttribute(attr)) continue;
      const key = `i18nSrc${attr.replace(/-./g, (s) => s[1].toUpperCase()).replace(/^./, (s) => s.toUpperCase())}`;
      const current = element.getAttribute(attr);
      const lastRendered = element.dataset[`${key}Out`];
      const source = lastRendered != null && current === lastRendered ? element.dataset[key] : current;
      const out = language === "en" ? source : t(source);
      if (out == null) continue;
      element.dataset[key] = source;
      element.dataset[`${key}Out`] = out;
      if (current !== out) element.setAttribute(attr, out);
    }
  }

  function localizeTree(root) {
    if (!root) return;
    if (root.nodeType === 3) { localizeTextNode(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    const doc = root.ownerDocument || root;
    const walker = doc.createTreeWalker(root, 1 | 4); // elements + text
    let node = root.nodeType === 1 ? root : walker.nextNode();
    while (node) {
      if (node.nodeType === 1) {
        if (skipped(node)) { node = nextOutside(walker, node); continue; }
        localizeAttributes(node);
      } else if (node.nodeType === 3) {
        localizeTextNode(node);
      }
      node = walker.nextNode();
    }
  }

  function nextOutside(walker, element) {
    let next = walker.nextNode();
    while (next && element.contains(next)) next = walker.nextNode();
    return next;
  }

  let observer = null;

  // Mutation observer callbacks run as a microtask after the page's own script,
  // BEFORE the browser paints. Translating right there means English written by
  // a render loop (some labels are rewritten every second) never reaches the
  // screen. A setTimeout here painted the English first and made it flicker.
  function handle(records) {
    const pending = new Set();
    for (const record of records) {
      if (record.type === "childList") record.addedNodes.forEach((n) => pending.add(n));
      else pending.add(record.target);
    }
    for (const node of pending) localizeTree(node);
    // Our own writes queued records of their own; drop them rather than
    // re-reading text we just produced.
    if (observer) observer.takeRecords();
  }

  function observe(doc) {
    if (observer || typeof MutationObserver === "undefined") return;
    observer = new MutationObserver(handle);
    observer.observe(doc.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }

  function setLanguage(lang, doc = typeof document !== "undefined" ? document : null) {
    language = ["pt", "en", "fr"].includes(lang) ? lang : "en";
    if (!doc) return language;
    doc.documentElement.lang = { pt: "pt-BR", en: "en", fr: "fr" }[language];
    localizeTree(doc.body);
    if (observer) observer.takeRecords();
    observe(doc);
    return language;
  }

  function getLanguage() { return language; }

  /**
   * Browser bootstrap: read the cockpit's language, apply it, and follow
   * changes the cockpit announces (postMessage from the parent frame) or that
   * another tab saves.
   */
  async function init() {
    if (typeof document === "undefined") return;
    const apply = (lang) => setLanguage(lang);
    try {
      const response = await fetch("/v1/settings/ui", { cache: "no-store" });
      const data = await response.json();
      apply((data.settings || data).language);
    } catch { apply("en"); }
    window.addEventListener("message", (event) => {
      if (event.origin !== window.location.origin) return;
      if (event.data && event.data.type === "eb-ui-language") apply(event.data.language);
    });
    document.addEventListener("visibilitychange", async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const data = await (await fetch("/v1/settings/ui", { cache: "no-store" })).json();
        const lang = (data.settings || data).language;
        if (lang && lang !== language) apply(lang);
      } catch {}
    });
  }

  return { t, setLanguage, getLanguage, init, localizeTree, PHRASES, PATTERNS };
}));

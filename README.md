# EB-Web

**O teu assistente de reuniões: acompanha a conversa, traduz e ajuda-te a responder.**

O centro do EB-Web é o menu **Meetings (Reuniões)**. Prepara o contexto,
acompanha a transcrição, lê a tradução e consulta as sugestões do Copilot
na mesma interface. No fim, guarda a conversa e encontra os resumos,
decisões e próximos passos no histórico.

Tem **quatro modos**: conversa normal, caso de produto, entrevista como candidato e entrevista
como entrevistador. A agenda ajuda a preparar e iniciar as sessões; pesquisa,
notas, tarefas e outras integrações complementam o assistente.

A aplicação corre localmente no navegador, com caminhos de captura para
**Windows e Mac**. Também tem **suporte opcional para óculos inteligentes
Even Realities G2**, através dos módulos EB-Glasses e EB-Mobile.

[Reuniões](#reuniões) · [Três modos](#os-três-modos) · [O que é um vault?](#o-que-é-um-vault) ·
[Adicionais](#funcionalidades-adicionais) · [Todas as funcionalidades](#catálogo-de-funcionalidades) ·
[Chaves e teste gratuito](#chaves-para-que-servem-e-onde-conseguir) ·
[Windows](#começar-no-windows) · [Mac](#começar-no-mac)

![Conversa em inglês, tradução para português e sugestão do Copilot](docs/screenshots/meeting-copilot-translation.png)

**Na imagem:** a equipa discute um problema no pagamento antes de uma entrega.
O original em inglês aparece à esquerda, a tradução portuguesa à direita e,
em baixo, o Copilot sugere uma prioridade e uma pergunta para definir o responsável.

> Capturas da interface real com **conteúdo fictício de demonstração**:
> transcrições, traduções e sugestões foram preparadas para ilustrar o uso.
> Não são reuniões pessoais nem respostas produzidas por um modelo nesta captura.
> Os serviços de áudio/IA estão desligados nesta demonstração, por isso aparecem
> avisos de ligação. Numa instalação real, é necessário configurar os provedores.

## Reuniões

### Antes: preparar

1. Abrir **Meetings**, definir o título e escolher um dos quatro modos.
2. Associar o evento da agenda, se existir.
3. Escolher deteção automática de idioma, português, inglês ou francês.
4. Ativar a tradução se necessária e escolher o idioma de destino.
5. Guardar notas e anexar até cinco documentos de contexto (TXT, PDF ou Word).
   Para entrevistas, incluir CV, descrição da vaga e objetivos.

### Durante: acompanhar e participar

- Captura do **microfone e áudio do computador** no Windows, incluindo ambos
  os lados de uma chamada, através do auxiliar Python.
- No **Mac**, captura pelo navegador: microfone + áudio da aba da chamada,
  só microfone para conversas presenciais, ou microfone + entrada virtual
  para chamadas em aplicações desktop. Não precisa de Python para este caminho.
- Transcrição com identificação de falantes quando o provedor fornece essa
  informação, deteção de idioma e tradução opcional.
- Visualização do original, da tradução ou dos dois em conjunto.
- Copilot contextual para o modo escolhido. No modo normal, **Answer**
  permite pedir uma resposta a uma pergunta da conversa.
- **A resposta que estás a ler não sai sozinha.** Se surgir outra pergunta, a
  resposta seguinte espera em baixo ("Próxima: …") e entra quando acabas de
  falar, depois de um tempo mínimo que depende do tamanho do texto. **→**
  mostra-a já, **←** volta à anterior e **📌** (tecla P) segura a atual.
  Decisões, tarefas e prazos vão para uma lista à parte. Funciona melhor com
  auscultadores: com altifalantes, ou com todos na mesma sala, a aplicação não
  distingue a tua voz e usa só o tempo e as pausas da conversa.
- Ajustes de tamanho de texto, largura de leitura, disposição dos painéis,
  foco na transcrição ou no Copilot e deslocamento automático.
- Início, pausa e finalização; diagnóstico de captura, áudio, transcrição,
  tradução, filas e estado dos provedores.
- **Pipeline** ao vivo: um painel que sobe da parte de baixo e mostra cada
  etapa — captura, filtro de voz, transcrição, filtros de texto, transcrição
  guardada e Copilot — com cor por estado, fluxo animado, níveis do microfone
  e do áudio remoto, mini-gráficos dos últimos 5 minutos, a linha do tempo
  dos últimos 10 minutos com o provedor ativo, e os eventos de cada etapa.
  Serve para perceber *onde* a transcrição travou enquanto a reunião decorre.
  Cada etapa explica, em linguagem simples, o que é e o que fazer quando não
  está verde. Na etapa de transcrição podes **trocar o provedor à mão**
  (Soniox, Deepgram, OpenAI) ou reconectar, sem perder o que já foi transcrito.
- A interface da reunião segue o idioma escolhido no topo (português,
  inglês ou francês), incluindo o Diagnóstico, o Histórico e o Pipeline.
- Recuperação de interrupções e alternância entre provedores configurados,
  conforme a disponibilidade. Falhas de rede, limites ou falta de créditos
  ainda podem impedir o funcionamento.
- **Mini janela** (**⧉ Mini window**): só a transcrição e as dicas do
  Copilot numa janela pequena que fica **por cima** da chamada — dá para a
  pôr em cima do vídeo de quem está a falar. No Chrome e no Edge abre como
  Picture-in-Picture (sempre visível); noutros navegadores, como janela
  pop-up. Tem tamanho de letra (A−/A+), dicas acima ou ao lado da
  transcrição, divisória arrastável e o botão **Answer**. Também abre
  diretamente em `/v1/meeting/mini`.

No exemplo acima, o Copilot ajuda a transformar a conversa numa decisão prática.
Podes copiar a resposta, pedir outra sugestão ou criar uma ação a partir dela.

### Depois: guardar e encontrar

- Guardar a sessão e a transcrição em Markdown no vault pessoal.
- Pós-processamento com IA para resumo, decisões e ações, quando o provedor
  estiver configurado e houver transcrição suficiente.
- Pesquisar sessões pelo título em **History**.
- **👁 Ver** abre a reunião no próprio navegador, sem descarregar: o bloco
  completo do Even Brain (resumo, ações, decisões, riscos, próximos passos,
  rascunho de follow-up), com abas para a transcrição e a tradução, e botões
  para copiar ou descarregar em TXT/PDF.
- Descarregar a reunião completa em texto ou PDF, o resumo ou a tradução,
  quando esses conteúdos existirem.
- Consultar, copiar ou descarregar o diagnóstico da conversa.
- Encontrar o conteúdo guardado através da pesquisa do conhecimento local.

### Só reuniões (instalação simples)

Para quem só quer transcrição e dicas, sem o resto do EB-Web:

```bash
npm run start:meetings
```

A escolha fica guardada. O menu mostra apenas **Reuniões** e **Sistema**
(onde se põem as chaves), o endereço principal abre logo o assistente de
reunião, o estado do sistema só mostra o que interessa às reuniões, e os
serviços de fundo das outras áreas (Todoist, Saúde, captura de conversas)
não arrancam. Para voltar a ter tudo: `npm run start:full`. Nada se perde
ao trocar — é a mesma instalação.

## Os quatro modos

O modo altera o objetivo do Copilot. Agenda, transcrição e controles da
reunião continuam a fazer parte do mesmo fluxo.

| Modo na interface | Quando usar | Papel do Copilot | Contexto útil |
| --- | --- | --- | --- |
| **Normal Conversation** | Reuniões, alinhamentos e conversas | Respostas, perguntas de seguimento, explicações e observações pertinentes | Pauta, projeto, documentos e decisões anteriores |
| **Interview — Candidate** | Quando tu és o candidato | Sugerir respostas naturais na primeira pessoa, orientadas pela tua preparação | O teu CV, experiência, exemplos e descrição da vaga |
| **Interview — Interviewer** | Quando tu conduzes a entrevista | Sugerir a próxima pergunta e aprofundamentos a partir das respostas do candidato | CV do candidato, vaga e critérios da entrevista |
| **Live Product Case** | Treinar casos de produto, rever um caso, ou colaborar ao vivo com autorização | Guardar os factos do caso, recalcular os números a cada correção e mostrar o que uma restrição elimina | Os factos do caso e, se quiseres, as tuas histórias de carreira |

Os resultados de IA devem ser revistos. O contexto orienta as sugestões,
mas não constitui garantia de exatidão.

Se uma **Conversa normal** se revelar uma entrevista, o Copilot propõe mudar
de modo ("Sou o entrevistador" / "Sou o candidato"). É apenas uma sugestão: a
mudança só acontece com o teu clique.

### 1. Conversa normal

O exemplo de abertura mostra este modo: o Copilot acompanha um alinhamento,
sugere uma resposta e identifica o que falta esclarecer.

### 2. Entrevista como candidato

A pergunta aparece ligada à sugestão de resposta, construída a partir da
preparação. Este exemplo fictício mostra como explicar uma decisão sob um prazo curto.

![Entrevista com transcrição, tradução e resposta sugerida ao candidato](docs/screenshots/mode-candidate.png)

### 3. Entrevista como entrevistador

O Copilot sugere a próxima pergunta e um aprofundamento com base na resposta
do candidato. Aqui, ajuda a explorar como o resultado foi medido e que escolha foi feita.

![Entrevista com a próxima pergunta e um aprofundamento sugeridos pelo Copilot](docs/screenshots/mode-interviewer.png)

### 4. Live Product Case

Escolhe **Live Product Case** em *Mode* e abre o **case workspace**. Por omissão é
treino com um caso inventado: só recebes dados quando os pedes, e cada resposta
traz uma mudança (uma correção, uma restrição, uma pergunta sobre causalidade).

- Os números vêm de um catálogo fixo de fórmulas, nunca do modelo.
- O uso ao vivo só arranca se confirmares que a **IA** e a **gravação** são
  permitidas, e podes revogar a qualquer momento.
- Perguntas do tipo "tell me about a time…" mostram uma história tua, de um ficheiro
  local que preenches a partir de `config/career-evidence.example.json`. As
  histórias não são enviadas a nenhum modelo.

Detalhes, API e limites: [docs/LIVE_PRODUCT_CASE.md](docs/LIVE_PRODUCT_CASE.md).

## O que é um vault?

**Vault é o nome usado para a tua pasta pessoal de conhecimento.** É uma pasta
no teu computador onde o EB-Web guarda notas, transcrições, resumos e outros
conteúdos em ficheiros, sobretudo Markdown (texto que podes abrir e editar).
Também pode ser utilizada com o Obsidian.

Cada pessoa tem a sua própria pasta, configurações e contas. Partilhar ou
instalar o EB-Web não dá acesso à pasta de outra pessoa. Este repositório
contém o código e exemplos fictícios; os teus conteúdos ficam fora dele.
A IA e a transcrição podem enviar o conteúdo necessário aos serviços que configurares.

## Funcionalidades adicionais

As reuniões são o fluxo principal. Os módulos abaixo ajudam a preparar as
sessões, organizar o que ficou decidido e consultar o teu conhecimento.

### Agenda

A agenda serve de ponto de partida para a reunião:

- Consultar os próximos compromissos, agrupados por dia, com início, fim,
  calendário de origem e participantes quando disponíveis.
- Ver os eventos de hoje e os próximos sete dias no **Cockpit**.
- Sincronizar **Google Calendar** por OAuth e **Outlook** por um endereço
  privado de calendário ICS, depois de configurar cada integração.
- Iniciar uma gravação a partir do evento com **Gravar**.
- Associar uma sessão em **Meeting setup → Calendar link**, ou fazer uma
  gravação independente.
- Atualizar os eventos pelo botão **Agenda**. Os eventos sincronizados ficam
  disponíveis no cache local.

![Agenda com compromissos fictícios](docs/screenshots/agenda.png)

As horas aparecem no fuso horário de **System → Configuration → Timezone**, que
numa instalação nova é o do computador. Se o computador estiver noutro fuso (uma
viagem, por exemplo), um aviso no topo do **Cockpit** e da **Agenda** diz qual é
cada um e troca com um clique.

O EB-Web consulta os calendários configurados. Para criar eventos ou enviar
convites, utiliza a tua aplicação de calendário.


### Como funciona

O botão **🧭 Como funciona**, no topo, mostra para cada menu de onde vem cada
informação e o caminho até ao ecrã — agenda, ações, pesquisa, conversas,
treino, sistema — e marca a vermelho a fonte que está a falhar (por exemplo,
um login do Google expirado), com o que fazer para resolver.

### Sugestões de atividades

Nada vira tarefa sozinho. O que surge nas reuniões e nas conversas capturadas
aparece em **Sugestões para você**, no Cockpit e em **Ações**, para aceitares ou
ignorares. Cada sugestão traz uma data: a que foi dita ou, quando ninguém disse
nenhuma, uma proposta marcada como **Data sugerida**, que podes mudar antes de aceitar.

### Cockpit, pesquisa e organização

O **Cockpit** reúne agenda e atalhos. **Ações** acompanha tarefas e próximos
passos; **Pesquisa / Iris Chat Copilot** ajuda a consultar o conhecimento guardado.
Notas, importação de conversas, integrações de trabalho e treino completam
os módulos disponíveis, conforme a configuração de cada pessoa.

![Cockpit com agenda e atalhos adicionais](docs/screenshots/cockpit.png)

## Catálogo de funcionalidades

As integrações opcionais precisam de ser ativadas e configuradas. Ter um
botão ou conector disponível não significa que o serviço já esteja ligado.

| Área | O que inclui | Dependências / ativação |
| --- | --- | --- |
| **Cockpit** | Agenda de hoje, próximos dias, atalhos e notas rápidas | Aplicação local; calendário configurado para obter eventos |
| **Agenda** | Google/Outlook, horários, participantes, origem e ligação à gravação | Google OAuth ou Outlook ICS |
| **Reuniões** | Preparação (manual e automática a partir das tuas conversas), anexos, quatro modos, captura, transcrição, tradução e Copilot | Auxiliar no Windows ou captura pelo navegador no Mac; provedores próprios de transcrição/IA |
| **Histórico** | Sessões, pesquisa por título, TXT/PDF, resumo, tradução e diagnósticos | Vault; IA para gerar resumos |
| **Ações** | Tarefas locais, estado, prioridade, filtros e acompanhamento de sincronização | Vault; Todoist opcional |
| **Pesquisa / Iris Chat Copilot** | Perguntas sobre conhecimento, pesquisa no vault, opção de consulta só local e escopo de projeto | Índice local; IA para respostas assistidas; NotebookLM opcional |
| **Notas e conhecimento** | Notas rápidas, Markdown, organização de pastas e vault compatível com Obsidian | Pasta pessoal externa ao código |
| **Conversas** | Ingestão de conversas ChatGPT, Claude, Antigravity e Claude Code, pesquisa entre elas e alertas quando a captura para | Ingestão ativada, serviço de captura e userscript |
| **NotebookLM** | Consulta por bridge, seleção de contexto e verificação de estado | Bridge e sessão próprios; configuração separada |
| **Business** | Consulta de trabalho e conectores Jira/Confluence | Business Workspace ativado e contas autorizadas |
| **Treino** | Rotinas e acompanhamento de sessões de treino | Módulo opcional, inicialmente desativado |
| **Idiomas e leitura** | Inglês, português e francês; transcrição/tradução e ajustes dos painéis | Configuração da interface e da sessão |
| **Configuração de IA** | Presets Fast, Balanced, Best Quality e Advanced; prioridade de provedores e funções dos modelos | Contas nos provedores escolhidos |
| **Transcrição** | Soniox, Deepgram, OpenAI Realtime e alternativas por lotes Groq/OpenAI | Chaves, disponibilidade e créditos |
| **System** | Guided Setup, configuração, segredos, integrações, armazenamento e dispositivos | Configuração local por instalação |
| **Manutenção** | Doctor, estado dos serviços, diagnósticos, importação/exportação de configuração e migração/rollback | Ferramentas locais; exportação de configuração não inclui valores secretos |
| **EB-Glasses** | HUD, controles e simulador G2 | Óculos compatíveis e ativação explícita em Devices |
| **EB-Mobile** | Companion para ligação aos óculos e fluxos móveis | G2 e companion ativados, app, emparelhamento e conexão próprios |

## Chaves: para que servem e onde conseguir

Uma **chave de API** é uma credencial que permite ao EB-Web utilizar um serviço
na tua conta. Cada pessoa cria as suas chaves e acompanha o próprio consumo.
**Não precisas de preencher todas:** para uma reunião com IA, começa por um
serviço de transcrição (áudio → texto) e um de IA (respostas, tradução e resumos).
A mesma chave OpenAI pode cobrir ambas as funções, com faturação própria.

1. Cria uma conta no serviço escolhido e gera uma chave no painel indicado abaixo.
2. No EB-Web, abre **System → Secrets**, escolhe o serviço e guarda a chave. O
   EB-Web pergunta logo ao serviço se a chave funciona e escreve o resultado ao
   lado dela: a funcionar, recusada, ou guardada mas sem conseguir confirmar agora.
   O botão **Testar** repete a verificação quando quiseres; é gratuita.
3. Configura o provedor/modelo em **System** e reinicia quando solicitado.
4. Faz uma conversa curta de teste e confirma a transcrição, a tradução e o Copilot.

Os nomes em código abaixo são as variáveis de ambiente equivalentes, para quem
prefere configurar pelo terminal. Não coloques valores no README, GitHub ou imagens.
Ter uma assinatura de um chat não garante créditos de API: confirma a faturação
no painel de programadores do serviço.

### IA e transcrição: as chaves para reuniões

| Campo / variável | O que faz no EB-Web | Como conseguir |
| --- | --- | --- |
| **Gemini** — `GEMINI_API_KEY` | Copilot, tradução e geração de texto, conforme o modelo/roteamento configurado. Não é o capturador de áudio desta versão. | Cria uma chave no [Google AI Studio](https://aistudio.google.com/api-keys); segue o [guia de chaves](https://ai.google.dev/gemini-api/docs/api-key). Usa uma chave nova do projeto pessoal. |
| **Groq** — `GROQ_API_KEY` | Transcreve blocos de áudio com Whisper. Nesta versão, Groq é usado para transcrição, não como provedor de respostas do Copilot. | Cria conta no [Groq Console](https://console.groq.com/keys), abre API Keys e cria uma chave. [Guia](https://console.groq.com/docs/quickstart). |
| **Deepgram** — `DEEPGRAM_API_KEY` | Transcrição em streaming, para acompanhar a fala durante a reunião. | Cria uma conta/projeto na [Deepgram](https://console.deepgram.com/) e uma API key com acesso à transcrição. [Primeiro pedido](https://developers.deepgram.com/guides/fundamentals/make-your-first-api-request). |
| **Soniox** — `SONIOX_API_KEY` | Outra opção de transcrição em streaming; idioma e falantes conforme a resposta do serviço. | Cria uma chave no [Soniox Console](https://console.soniox.com/), com [permissões de transcrição](https://soniox.com/docs/guides/api-key-permissions). |
| **OpenAI** — `OPENAI_API_KEY` | Respostas, tradução e resumos; também transcrição Realtime ou por blocos, conforme a configuração. | Cria uma chave de projeto no [painel de API](https://platform.openai.com/api-keys) e verifica saldo, modelos e limites desse projeto. |
| **Anthropic / Claude** — `ANTHROPIC_API_KEY` | Sugestões do Copilot e entrevistas, tradução e outras tarefas de texto. | No Claude Console, Settings → API keys → Create key. [Guia oficial](https://platform.claude.com/docs/en/manage-claude/authentication). |
| **GLM / Z.AI** — `GLM_API_KEY` | Alternativa de IA para texto e Copilot, quando disponível no roteamento. | Cria uma chave na plataforma Z.AI seguindo o [guia oficial](https://docs.z.ai/guides/overview/quick-start). O endpoint padrão do EB-Web é o de API geral; um Coding Plan pode exigir outro endpoint e não equivale automaticamente a créditos desta API. |

### Começar sem pagar

Dá para usar o EB-Web **sem cartão de crédito** no primeiro teste. Em
**System → Secrets**, o cartão **“Começar sem pagar”** mostra estas três chaves,
com o link para criar cada uma, e cada campo explica para que serve e quanto custa.
Condições verificadas em **24/09/2026** — confirma no site de cada serviço.

| Chave | Para que serve | Custo |
| --- | --- | --- |
| **Deepgram** | Transcrição ao vivo durante a reunião. | **US$ 200 de crédito inicial, sem cartão** (algumas centenas de horas). Depois, pago por uso. [Criar conta](https://console.deepgram.com/signup) |
| **Gemini** | IA do Copilot, resumos, tradução e respostas da Pesquisa. | **Grátis, sem cartão**, na faixa gratuita do Google AI Studio (modelos Flash/Flash-Lite, com limites por minuto e por dia). No plano grátis o Google pode usar o conteúdo para melhorar produtos: testa primeiro com conversas fictícias. [Criar chave](https://aistudio.google.com/apikey) |
| **Groq** *(opcional)* | Transcrição de reserva (em blocos) quando a transcrição ao vivo falha. | **Grátis, sem cartão**, com limites (várias horas de áudio por dia). Algumas redes de empresa bloqueiam o Groq. [Criar chave](https://console.groq.com/keys) |

Os modelos Gemini padrão já são os da faixa gratuita (`gemini-3.1-flash-lite` e
`gemini-3.5-flash`): basta guardar a chave, não é preciso mudar modelos.

1. Cria as chaves acima e guarda-as em **System → Secrets**.
2. Reinicia o EB-Web.
3. Faz uma conversa fictícia de 2–5 minutos no modo normal e confirma a
   transcrição, o **Answer** do Copilot e, depois, a tradução.

**Soniox** transcreve muito bem, mas **deixou de dar crédito grátis a contas novas**
(desde outubro de 2025); é pago por uso e barato. **OpenAI** e **Anthropic** também
são pagos (créditos pré-pagos; a assinatura do ChatGPT ou do Claude não inclui API).
Cada pessoa usa as suas próprias chaves: o projeto não inclui chaves partilhadas.

### Agenda, tarefas e conhecimento: opcionais

| Campo / variável | Para que serve | Como conseguir |
| --- | --- | --- |
| **Todoist** — `TODOIST_API_TOKEN` | Sincronizar tarefas com a tua conta. | Todoist → Settings → Integrations → Developer → API token. [Documentação](https://developer.todoist.com/). |
| **Jira** — `JIRA_API_TOKEN` | Consultar o Jira configurado no Business Workspace. | Cria um [token Atlassian](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account). Configura também URL e email. O tipo de token/endpoint deve ser compatível com o conector. |
| **Confluence** — `CONFLUENCE_API_TOKEN` | Consultar páginas do Confluence no Business Workspace. | Cria um token na mesma página Atlassian e configura URL/email do Confluence. Permissões da conta continuam a aplicar-se. |
| **Google client secret** — `GOOGLE_CLIENT_SECRET` | Identifica o cliente OAuth que pede acesso à agenda; usado com o Client ID. | Cria um projeto, ativa Calendar API e configura consentimento/cliente OAuth no Google Cloud. [Guia Google](https://developers.google.com/workspace/calendar/api/quickstart/nodejs). Configura Client ID em Integrations e o secret em Secrets. |
| **Google access token** — `GOOGLE_CALENDAR_ACCESS_TOKEN` | Credencial temporária para ler o calendário autorizado. | Obtido pelo fluxo OAuth após iniciares sessão e autorizares a agenda; não é uma chave Gemini. |
| **Google refresh token** — `GOOGLE_REFRESH_TOKEN` | Renova o acesso à agenda sem repetir o login em cada sincronização. | Obtido pelo mesmo fluxo OAuth com acesso offline. O auxiliar `node tools/google_oauth_setup.js start` guarda os tokens localmente; configura antes o cliente OAuth e o redirect URI usado pelo auxiliar. |
| **Outlook private calendar URL** — `OUTLOOK_CALENDAR_URL` | Lê um calendário publicado como ICS. | Nas opções de partilha/publicação do Outlook, obtém o endereço **ICS**, não HTML. [Guia Microsoft](https://support.microsoft.com/en-us/outlook/sharing/share-an-outlook-calendar-as-view-only-with-others). Quem tiver esse link pode ler o calendário publicado; mantém-no privado. A organização pode impedir a publicação. |
| **NotebookLM session** — `G2_NOTEBOOKLM_SESSION` | Credencial de sessão da integração/bridge NotebookLM opcional. | Configura o teu bridge e autentica a tua própria sessão segundo as instruções dele. Não é uma API key de IA nem uma chave criada no AI Studio; deixa em branco se não usares esse bridge. |

<details>
<summary>Chaves avançadas: captura, agentes, óculos e publicação</summary>

Estas credenciais não são necessárias para experimentar o menu de reuniões local.
Os nomes constam do catálogo de configuração; a presença do campo não significa
que o respetivo serviço esteja instalado ou ativo.

| Campo / variável | Para que serve | Como conseguir |
| --- | --- | --- |
| **Conversation capture** — `EVEN_CAPTURE_TOKEN` | Autentica o envio de conversas importadas ao serviço local. | Define um segredo aleatório teu na configuração do serviço e associa o mesmo valor ao cliente/userscript. |
| **Even Brain agent** — `EVEN_BRAIN_AGENT_TOKEN` (alias `G2_AGENT_TOKEN`) | Autentica a integração com o agente Even Brain. | Obtém/define o token na instalação do teu agente e configura o cliente correspondente. |
| **G2 bridge** — `G2_BRIDGE_TOKEN` | Autentica o bridge dos dispositivos. | Define na instalação do teu bridge e usa o valor correspondente no cliente autorizado. |
| **HTTP relay client** — `VITE_HTTP_RELAY_TOKEN` | Credencial do cliente do relay HTTP. | Cria/configura no teu relay e no companion; usa um token de cliente separado do segredo do agente. |
| **HTTP relay agent** — `EVEN_TERMINAL_RELAY_AGENT_SECRET` | Autentica o agente que se liga ao relay HTTP. | Define um segredo próprio no relay e no agente; não o coloques no companion. |
| **Meeting relay client** — `VITE_MEETING_RELAY_TOKEN` | Autoriza o cliente do relay de reuniões. | Configura no teu relay de reuniões e no companion. |
| **Meeting relay agent** — `G2_MEETING_RELAY_AGENT_SECRET` | Autoriza o agente do relay de reuniões. | Define no relay e no agente, separado do token do cliente. |
| **OcuClaw relay** — `OCUCLAW_RELAY_TOKEN` | Credencial do cliente da integração OcuClaw. | Obtém/configura na tua instalação OcuClaw e no cliente correspondente. |
| **OcuClaw relay agent** — `OCUCLAW_RELAY_AGENT_SECRET` | Credencial do agente dessa integração. | Define no teu relay OcuClaw e no agente correspondente. |
| **OpenClaw gateway** — `OPENCLAW_GATEWAY_TOKEN` | Autentica acesso ao teu gateway OpenClaw. | Obtém na configuração do gateway que instalaste; não é uma chave de um modelo de IA. |
| **ngrok** — `NGROK_AUTHTOKEN` | Autentica túneis ngrok para acesso remoto opcional. | Obtém o authtoken no [painel ngrok](https://dashboard.ngrok.com/get-started/your-authtoken). Não é necessário para localhost. |
| **Cloudflare** — `CLOUDFLARE_API_TOKEN` | Ferramentas de publicação/administração Cloudflare. | Cria um [API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) apenas com as permissões dos recursos que pretendes gerir. |
| **GitHub** — `GITHUB_TOKEN` / `GH_TOKEN` | Ferramentas GitHub e publicação do código. Não alimenta o Copilot das reuniões. | Usa login do GitHub CLI ou cria um [personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) restrito aos repositórios necessários. |

Para serviços que tu próprio administras, podes gerar um segredo aleatório local
com `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
Guarda-o no serviço e no cliente correspondente, nunca no Git. Um valor aleatório
local não substitui uma API key emitida por Google, Groq ou outro provedor.

</details>

## Começar no Mac

Instala **Node.js 24 ou superior** e abre o Terminal na pasta deste repositório:

```bash
npm install
npm start
```

O launcher reconhece o macOS e seleciona automaticamente **Browser audio**.
Abre o endereço local mostrado no Terminal em **Chrome ou Edge** e configura
o teu vault e as tuas chaves em **System**.

Para uma chamada no navegador:

1. Abre a chamada numa aba do Chrome/Edge.
2. No EB-Web, abre **Meetings** ou escolhe **Gravar** na agenda.
3. Na janela de gravação, escolhe **Microphone + shared meeting tab**.
4. Clica em **Start recording**, escolhe a aba da chamada e ativa
   **Share tab audio**. Autoriza também o microfone.
5. Mantém a janela de gravação aberta. Usa **Pause** ou **Save & finish**.

Os quatro modos do Copilot usam a mesma transcrição, independentemente da
origem do áudio. Só o áudio é enviado para o EB-Web; o vídeo da partilha
não é enviado nem guardado. A disponibilidade do áudio partilhado varia
consoante o navegador e a superfície escolhida; por isso a aplicação verifica
se recebeu uma faixa de áudio antes de iniciar. [Documentação do Chrome](https://developer.chrome.com/docs/web-platform/screen-sharing-controls).

**Zoom/Teams desktop:** usa a opção de entrada virtual, depois de configurar
o encaminhamento de áudio no Mac. **Conversa presencial:** escolhe explicitamente
microfone apenas. Safari/Firefox não são o caminho recomendado para áudio de aba.

Vê o [guia completo do Mac](docs/MACOS.md), com configuração de chamadas desktop,
permissões, limitações e resolução de problemas.

## Começar no Windows

Instala **Node.js 24 ou superior** e abre o PowerShell nesta pasta:

```powershell
npm install
npm start
```

Abre o endereço mostrado pelo launcher, normalmente
<http://127.0.0.1:4011/v1/dashboard>.

1. Em **System → Guided Setup**, escolhe o vault e os serviços.
2. Em **System → Secrets**, adiciona as credenciais dos teus provedores.
3. Em **System → Integrations**, ativa as integrações que pretendes usar.
4. Para transcrever reuniões, instala também o auxiliar de áudio abaixo.

O launcher cria um vault pessoal fora do código. Para escolher outra pasta:

```powershell
$env:G2_KNOWLEDGE_VAULT = Join-Path $env:USERPROFILE 'Documents\My-EB-Vault'
npm start
```

### Áudio das reuniões

Instala **Python 3.11 ou superior** e as dependências:

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-audio.txt
```

A pasta `.venv` é local e excluída do Git. O caminho Windows usa **WASAPI**;
o caminho Mac usa a captura pelo navegador descrita acima. Transcrição,
tradução e IA exigem serviços próprios configurados e podem ter custos
cobrados pelos provedores.

**Auscultadores Bluetooth no Windows.** Quando o Teams usa o microfone de uns
auscultadores Bluetooth, o Windows muda-os para o perfil *Hands-Free* e cria um
dispositivo novo ("Headset … Hands-Free"). A captura deteta o dispositivo novo e
reinicia-se sozinha em poucos segundos para o incluir. Se o áudio dos outros
participantes deixar mesmo de chegar, o painel mostra **"Áudio do sistema
(Teams/Meet) sem sinal há N s"**; o teu microfone continua a ser transcrito. O
mais fiável é escolher no Teams o microfone do computador ou da câmara, para os
auscultadores ficarem no perfil estéreo.

**Quando a transcrição falha:** abre **🧭 Pipeline → Captura de áudio**. A
"verificação passo a passo" testa, por ordem, a captura, o teu microfone, o som
dos outros, as saídas de som e o modo Hands-Free; a primeira linha vermelha é
onde o som se perde, com o que fazer por baixo. Cada aba do painel tem também
uma barra curta a explicar para que serve e como se configura.

### Captura opcional de conversas (ChatGPT e Claude)

Guarda automaticamente as tuas conversas do chatgpt.com e do claude.ai no vault,
para depois as pesquisares, resumires e veres no G2. Fica **desligada** até a
ativares, e envia dados apenas para o teu próprio computador (`127.0.0.1`).

1. Em **System → Integrations**, ativa a ingestão de conversas e o(s)
   provedor(es) que queres (ChatGPT, Claude).
2. Inicia o serviço de captura:

   ```powershell
   npm run start:capture
   ```

3. No Chrome ou Edge, instala a extensão **Tampermonkey**. Em
   `chrome://extensions`, liga o **Modo de programador** (sem isso o
   Tampermonkey não corre userscripts).
4. Abre `http://127.0.0.1:4025/even-capture.user.js` e aceita a instalação.
   Se mudaste a porta da captura na configuração, usa essa porta: o serviço
   entrega o script já apontado para ela. A ligação ao serviço é automática.
5. Recarrega (F5) os separadores do ChatGPT e do Claude.

Aparece uma bolinha no canto inferior direito que funciona como semáforo:

| Cor | Significa |
|---|---|
| 🟢 **Em dia** | Ligado ao serviço e sincronizado nas últimas 26 h |
| 🔵 **Salvando… / Sincronizando** | A trabalhar neste momento |
| 🟠 **Desatualizado** | Ligado, mas nada sincroniza há mais de 26 h |
| 🔴 **Brain desligado, Faça login, Bloqueado (política)…** | Precisa de ti; o cartão diz o que fazer |

Clica nela para ver se a conversa aberta já está guardada, quando foi a última
sincronização e a próxima automática (todos os dias às 22:30, com um separador do
site aberto). Os botões são **Salvar esta conversa**, **Sincronizar agora
(últimas 36h)**, **Sincronizar tudo (2 meses)** e, quando algo falha, **Tentar de novo**.

O script lê as conversas pela API do próprio site, com a tua sessão, e não pelo
texto da página, por isso continua a funcionar quando o ChatGPT ou o Claude mudam
o visual. As conversas ficam no vault externo, em `90_Imports/`. O código está em
[`even-capture.user.js`](tools/conversation-capture/even-capture.user.js).

## Suporte para óculos inteligentes

O separador **G2 Simulator** corre o mesmo motor de exibição que vai dentro da
app dos óculos (EB-Glasses), com os dados reais do EB-Web: dá para navegar pelas
cinco páginas, abrir o menu contextual, pesquisar por texto e ver uma reunião de
demonstração nas vistas Focus e Wide, mesmo sem óculos.

O EB-Web pode ser ligado aos **óculos inteligentes Even Realities G2** para
aceder aos recursos de HUD e controles compatíveis. **EB-Glasses** e o
companion **EB-Mobile** acrescentam essa integração à experiência de reuniões.
Os módulos são opcionais e ficam desativados até serem configurados.

Se tens óculos **Even Realities G2** compatíveis, ativa G2 e companion em
**System → Devices** e configura a tua ligação. O código do companion está
em [`tools/meeting-hub-app`](tools/meeting-hub-app).

```powershell
npm run app:install
npm run app:build
npm run start:mobile
```

Para desenvolvimento, usa `npm run app:dev`. Emparelhamento, relays e acesso
remoto dependem dos teus dispositivos e contas. Ativar o módulo não configura
automaticamente esses serviços.

## Dados pessoais e partilha

- **Código partilhado; vault individual.** Notas, transcrições, conversas,
  diagnósticos e preferências ficam fora deste repositório.
- Credenciais ficam no armazenamento local de segredos; no Windows, o backend
  utiliza DPAPI. No Mac, esta versão utiliza um ficheiro local com permissões
  restritas, ainda sem integração com o Keychain. Nunca coloques valores
  secretos em ficheiros versionados.
- A interface corre localmente, mas IA, transcrição e integrações enviam os
  dados necessários aos serviços configurados. Vault local não significa
  processamento de todos os pedidos offline.
- **Perfil opcional.** Uma instalação nova não assume a profissão, a empresa
  nem os projetos de ninguém. Se quiseres que o copiloto conheça o teu contexto,
  preenche em **Configuração** os campos *Your role* e *Work context*; ficam no
  ficheiro de definições local, nunca no repositório.
- Partilhar este repositório privado partilha o código e imagens fictícias,
  não os dados de uma instalação. Cada pessoa configura o seu vault.
- Para dar acesso à tua esposa: **Settings → Collaborators → Add people**,
  mantendo a visibilidade **Private**. O convite dá acesso ao repositório;
  não instala nem abre a aplicação no computador dela.

## Desenvolvimento e validação

```powershell
npm test
npm run gates
npm run scan
```

`npm run check` reúne essas verificações. Testes adicionais dos dispositivos:
`npm run test:mobile`.

Para contribuir (branches, pull requests e como não sobrescrever o trabalho de
outra pessoa), lê [CONTRIBUTING.md](CONTRIBUTING.md).

Esta base foi exportada por uma allowlist explícita. O manifesto regista os
ficheiros da exportação inicial; o processo verifica imports, procura
credenciais e identificadores privados e executa testes e gates na cópia.
Documentação e capturas posteriores são versionadas normalmente neste
repositório independente.

Não ligues a este repositório o histórico Git de uma pasta que contém um
vault pessoal.

# EB-Web

**Agenda, reuniões e conhecimento pessoal numa interface local no navegador.**

O EB-Web reúne preparação de reuniões, transcrição, tradução, assistência de IA,
histórico, pesquisa e ações. Funciona sem óculos: **EB-Glasses e EB-Mobile são
opcionais**, para quem tem os dispositivos compatíveis.

Cada pessoa utiliza **o seu próprio vault**, as suas configurações e contas.
Este repositório contém código, testes sintéticos e exemplos. Não contém o
vault original, conversas pessoais, gravações, credenciais ou o histórico Git
do vault.

[Agenda](#agenda) · [Reuniões](#reuniões) · [Três modos](#os-três-modos) ·
[Funcionalidades](#catálogo-de-funcionalidades) · [Windows](#começar-no-windows) · [Mac](#começar-no-mac) ·
[Óculos opcionais](#eb-glasses-e-eb-mobile-opcionais)

![Cockpit com agenda e atalhos](docs/screenshots/cockpit.png)

> Capturas da aplicação real com **dados fictícios de demonstração**. Não são
> reuniões pessoais, gravações reais nem respostas geradas por um provedor de
> IA. A interface está em inglês; há opções de inglês, português e francês,
> embora alguns rótulos ainda se misturem.

## Agenda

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

O EB-Web consulta os calendários configurados. Para criar eventos ou enviar
convites, utiliza a tua aplicação de calendário.

## Reuniões

### Antes: preparar

1. Abrir **Meetings**, definir o título e escolher um dos três modos.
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
- Ajustes de tamanho de texto, largura de leitura, disposição dos painéis,
  foco na transcrição ou no Copilot e deslocamento automático.
- Início, pausa e finalização; diagnóstico de captura, áudio, transcrição,
  tradução, filas e estado dos provedores.
- Recuperação de interrupções e alternância entre provedores configurados,
  conforme a disponibilidade. Falhas de rede, limites ou falta de créditos
  ainda podem impedir o funcionamento.

![Reunião com transcrição fictícia de demonstração](docs/screenshots/meeting-transcript.png)

### Depois: guardar e encontrar

- Guardar a sessão e a transcrição em Markdown no vault pessoal.
- Pós-processamento com IA para resumo, decisões e ações, quando o provedor
  estiver configurado e houver transcrição suficiente.
- Pesquisar sessões pelo título em **History**.
- Descarregar a reunião completa em texto ou PDF, o resumo ou a tradução,
  quando esses conteúdos existirem.
- Consultar, copiar ou descarregar o diagnóstico da conversa.
- Encontrar o conteúdo guardado através da pesquisa do conhecimento local.

## Os três modos

O modo altera o objetivo do Copilot. Agenda, transcrição e controles da
reunião continuam a fazer parte do mesmo fluxo.

| Modo na interface | Quando usar | Papel do Copilot | Contexto útil |
| --- | --- | --- | --- |
| **Normal Conversation** | Reuniões, alinhamentos e conversas | Respostas, perguntas de seguimento, explicações e observações pertinentes | Pauta, projeto, documentos e decisões anteriores |
| **Interview — Candidate** | Quando tu és o candidato | Sugerir respostas naturais na primeira pessoa, orientadas pela tua preparação | O teu CV, experiência, exemplos e descrição da vaga |
| **Interview — Interviewer** | Quando tu conduzes a entrevista | Sugerir a próxima pergunta e aprofundamentos a partir das respostas do candidato | CV do candidato, vaga e critérios da entrevista |

Os resultados de IA devem ser revistos. O contexto orienta as sugestões,
mas não constitui garantia de exatidão.

### 1. Conversa normal

![Modo normal com pauta fictícia](docs/screenshots/mode-conversation.png)

### 2. Entrevista como candidato

![Modo candidato com preparação fictícia](docs/screenshots/mode-candidate.png)

### 3. Entrevista como entrevistador

![Modo entrevistador com contexto fictício](docs/screenshots/mode-interviewer.png)

## Catálogo de funcionalidades

As integrações opcionais precisam de ser ativadas e configuradas. Ter um
botão ou conector disponível não significa que o serviço já esteja ligado.

| Área | O que inclui | Dependências / ativação |
| --- | --- | --- |
| **Cockpit** | Agenda de hoje, próximos dias, atalhos e notas rápidas | Aplicação local; calendário configurado para obter eventos |
| **Agenda** | Google/Outlook, horários, participantes, origem e ligação à gravação | Google OAuth ou Outlook ICS |
| **Reuniões** | Preparação, anexos, três modos, captura, transcrição, tradução e Copilot | Auxiliar no Windows ou captura pelo navegador no Mac; provedores próprios de transcrição/IA |
| **Histórico** | Sessões, pesquisa por título, TXT/PDF, resumo, tradução e diagnósticos | Vault; IA para gerar resumos |
| **Ações** | Tarefas locais, estado, prioridade, filtros e acompanhamento de sincronização | Vault; Todoist opcional |
| **Pesquisa / Iris Chat Copilot** | Perguntas sobre conhecimento, pesquisa no vault, opção de consulta só local e escopo de projeto | Índice local; IA para respostas assistidas; NotebookLM opcional |
| **Notas e conhecimento** | Notas rápidas, Markdown, organização de pastas e vault compatível com Obsidian | Pasta pessoal externa ao código |
| **Conversas** | Ingestão de conversas ChatGPT/Claude e integração no conhecimento | Ingestão ativada, serviço de captura e userscript |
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

Os três modos do Copilot usam a mesma transcrição, independentemente da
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

### Captura opcional de conversas

Ativa a ingestão e os provedores em **System → Integrations**:

```powershell
npm run start:capture
```

Instala e associa ao teu serviço local o userscript
[`even-capture.user.js`](tools/conversation-capture/even-capture.user.js).
As conversas importadas ficam no vault externo. Esta integração permanece
desligada até ser ativada.

## EB-Glasses e EB-Mobile opcionais

Quem utiliza só o EB-Web não precisa de Even SDK, iPhone, relay nem óculos.
Os dispositivos ficam desativados numa instalação nova.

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

Esta base foi exportada por uma allowlist explícita. O manifesto regista os
ficheiros da exportação inicial; o processo verifica imports, procura
credenciais e identificadores privados e executa testes e gates na cópia.
Documentação e capturas posteriores são versionadas normalmente neste
repositório independente.

Não ligues a este repositório o histórico Git de uma pasta que contém um
vault pessoal.

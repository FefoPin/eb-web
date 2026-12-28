import {
  waitForEvenAppBridge,
  TextContainerProperty,
  TextContainerUpgrade,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  OsEventTypeList,
  AudioInputSource,
  MenuContainerProperty,
  MenuItemProperty,
  validateEvenHubPageContainerMenu,
  ImageContainerProperty,
  ImageRawDataUpdate,
} from '@evenrealities/even_hub_sdk'
import { AgentCircuitBreaker, type AgentMode } from './agentResilience'
import { G2GestureRouter, type G2Gesture } from './g2GestureRouter'
import { cacheFreshnessLabel, readCacheDomain, writeCacheDomain } from './mobileCache'
// A mobile-only reducer/renderer powers the iPhone and physical G2 client.
// The frozen HTTP simulator keeps its separate legacy core.
// @ts-ignore -- the mobile runtime is intentionally JavaScript/CJS.
import g2DisplayCore from '../../mobile_g2_display_core.cjs'
// @ts-ignore -- same shared-CJS arrangement as the display core above.
import audioFrame from '../../mobile_audio_frame.cjs'
// @ts-ignore -- the Reader text pipeline, shared with the provider.
import readerText from '../../reader_text.cjs'
// @ts-ignore -- chart drawing + PNG encoding, shared with the Node tests.
import g2Chart from '../../g2_chart.cjs'
import { MAX_FILE_BYTES, ReaderStore, readerErrorMessage, type ReaderKind } from './readerStore'
import { HealthStore, HEALTH_MAX_UPLOAD_BYTES, minutesLabel } from './healthStore'
import { WorkoutLog } from './workoutLog'

// --- Where the meeting provider lives ---------------------------------------
const DEFAULT_PROVIDER_HTTP_URL =
  ((import.meta as any).env?.VITE_PROVIDER_HTTP_URL || 'https://even-brain-http-relay.example.workers.dev/api').replace(/\/$/, '')
const DEFAULT_PROVIDER_WS_URL =
  (import.meta as any).env?.VITE_PROVIDER_WS_URL ||
  'wss://even-g2-meeting-relay.example.workers.dev/v1/meeting/stream'
const DEFAULT_MEETING_RELAY_STATUS_URL = 'https://even-g2-meeting-relay.example.workers.dev'
const DEFAULT_MOBILE_MEETING_WS_URL =
  (import.meta as any).env?.VITE_MOBILE_MEETING_WS_URL ||
  'wss://even-brain-mobile-meetings.example.workers.dev/v1/mobile-meeting/stream'
const DEFAULT_VM_RELAY_HTTP_URL =
  ((import.meta as any).env?.VITE_VM_RELAY_HTTP_URL || 'https://YOUR-VM-RELAY.example.workers.dev/api').replace(/\/$/, '')
const APP_VERSION = '0.12.27'
const SEARCH_SOURCE_ORDER = [
  '1. Dados diretos: pessoas, treinos e calendario',
  '2. Reuniao atual ou recente',
  '3. Obsidian/Vault (inclui ChatGPT e Claude ingeridos)',
  '4. NotebookLM, quando o projeto e o tempo permitem',
  '5. IA geral, somente como fallback',
]

function perfMark(name: string, detail?: Record<string, unknown>) {
  try { performance.mark(`even-brain:${name}`, detail ? { detail } : undefined) } catch { /* optional diagnostics only */ }
}
perfMark('module-start')

// Zero-touch pairing: the relay client tokens are compiled into this build
// from tools/meeting-hub-app/.env (VITE_HTTP_RELAY_TOKEN / VITE_MEETING_RELAY_TOKEN,
// gitignored, generated locally -- never pasted by hand, never committed).
// This trades the "secrets aren't bundled in the .ehpk" property for a build
// that works the instant it's installed. If a token is ever rotated, the app
// keeps reading from these build-in defaults until Settings is explicitly
// used to override them, so a rebuild+reinstall is the only step needed.
const BUILTIN_HTTP_RELAY_TOKEN = String((import.meta as any).env?.VITE_HTTP_RELAY_TOKEN || '').trim()
const BUILTIN_MEETING_RELAY_TOKEN = String((import.meta as any).env?.VITE_MEETING_RELAY_TOKEN || '').trim()
const BUILTIN_VM_RELAY_TOKEN = String((import.meta as any).env?.VITE_VM_RELAY_TOKEN || '').trim()

function readLocalSetting(key: string) {
  try { return localStorage.getItem(key) || '' } catch { return '' }
}

function writeLocalSetting(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* noop */ }
}

function readHttpRelayToken() {
  const saved = readLocalSetting('evenBrainRemoteToken').trim()
  return saved || BUILTIN_HTTP_RELAY_TOKEN
}

function readVmRelayToken() {
  const saved = readLocalSetting('evenBrainVmRelayToken').trim()
  return saved || BUILTIN_VM_RELAY_TOKEN
}

function readMeetingRelayToken() {
  const saved = readLocalSetting('evenBrainMeetingRelayToken').trim()
  return saved || BUILTIN_MEETING_RELAY_TOKEN
}

function buildMeetingRelayWsUrl() {
  const token = readMeetingRelayToken()
  if (!token) return DEFAULT_PROVIDER_WS_URL
  const separator = DEFAULT_PROVIDER_WS_URL.includes('?') ? '&' : '?'
  return `${DEFAULT_PROVIDER_WS_URL}${separator}token=${encodeURIComponent(token)}`
}

function buildMobileMeetingWsUrl() {
  const token = readMeetingRelayToken()
  if (!token) return DEFAULT_MOBILE_MEETING_WS_URL
  const separator = DEFAULT_MOBILE_MEETING_WS_URL.includes('?') ? '&' : '?'
  return `${DEFAULT_MOBILE_MEETING_WS_URL}${separator}token=${encodeURIComponent(token)}`
}

function readProviderHttpUrl() {
  try {
    return (readLocalSetting('evenBrainProviderHttpUrl') || DEFAULT_PROVIDER_HTTP_URL).replace(/\/$/, '')
  } catch {
    return DEFAULT_PROVIDER_HTTP_URL
  }
}

let PROVIDER_HTTP_URL = readProviderHttpUrl()
let PROVIDER_WS_URL = buildMeetingRelayWsUrl()
let MOBILE_MEETING_WS_URL = buildMobileMeetingWsUrl()

const HINT = 'Toque = selecionar\nDuplo-toque = voltar'

const app = document.getElementById('app')!
app.innerHTML = `
  <div class="shell">
    <header>
      <div class="logo-row">
        <div class="logo-badge">EB</div>
        <h1>Even Brain</h1>
      </div>
      <div class="top-actions">
        <button class="ghost" id="back" type="button" disabled>Voltar</button>
        <button class="ghost" id="refresh" type="button" style="border-color:var(--accent); color:var(--accent);">Atualizar</button>
      </div>
    </header>
    
    <main>
      <!-- VIEW: MEETING -->
      <section class="view active" data-view="meeting">
        <div class="mobile-product" id="mobileCockpit" aria-live="polite">
          <div class="product-loading">Loading Overview…</div>
        </div>
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:6px;">
          <div style="font-weight:700; font-size:15px; color:#eef4f1;">Hoje</div>
          <span style="margin-left:auto; display:inline-flex; align-items:center; gap:5px; font-size:10px; color:var(--accent); border:1px solid rgba(39,224,138,.25); border-radius:20px; padding:3px 8px;" id="phoneBridgeBadge">
            <span class="dot-pill" style="background:var(--accent)"></span>Online relay
          </span>
        </div>

        <!-- G2 glasses HUD Preview -->
        <div class="panel" style="border-color: #16936a; background: rgba(39, 224, 138, 0.01); margin-bottom: 12px; padding: 10px;">
          <div class="panel-title" style="margin-bottom: 6px;">
            <div class="panel-label" style="color: var(--accent); font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em;">Visualização do Display G2</div>
            <span class="pill ok" style="font-size: 8.5px; padding: 2px 6px; font-weight: bold;">AO VIVO</span>
          </div>
          <div id="g2PreviewCanvas" style="background: #04120a; border: 1.5px solid #16936a; border-radius: 6px; padding: 10px 12px; font-family: var(--font-mono); min-height: 100px; display: flex; flex-direction: column; gap: 6px; box-shadow: inset 0 0 10px rgba(39, 224, 138, 0.08);">
            <div id="g2PreviewHeader" style="color: #27e08a; font-size: 9.5px; border-bottom: 1px dashed rgba(39, 224, 138, 0.15); padding-bottom: 3px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em;">CONECTANDO...</div>
            <div id="g2PreviewBody" style="color: #eef4f1; font-size: 11.5px; line-height: 1.35; white-space: pre-wrap; flex: 1; min-height: 54px;">Aguardando sinal dos óculos...</div>
            <div id="g2PreviewFooter" style="color: #27e08a; font-size: 8.5px; border-top: 1px dashed rgba(39, 224, 138, 0.15); padding-top: 3px; letter-spacing: 0.02em;">Toque: Selecionar | Scroll ▼: Agenda</div>
          </div>
        </div>

        <!-- Recording Active View -->
        <div id="meetingActiveContainer" style="display: none; flex-direction: column; gap: 14px; flex: 1; margin: 10px 0;">
          <div style="text-align:center; padding:10px 0;">
            <div class="rec-timer" id="phoneDuration">0:00</div>
            <div style="display:inline-flex; align-items:center; gap:6px; font-size:10px; color:var(--error); border:1px solid rgba(215,114,114,.3); border-radius:20px; padding:3px 8px; margin-top:6px;" id="phoneRecStatus">
              <span class="dot-pill" style="background:var(--error)"></span>REC
            </div>
          </div>
          <div class="visualizer" id="phoneVisualizer">
            <div class="vis-bar"></div>
            <div class="vis-bar"></div>
            <div class="vis-bar"></div>
            <div class="vis-bar"></div>
            <div class="vis-bar"></div>
            <div class="vis-bar"></div>
            <div class="vis-bar"></div>
            <div class="vis-bar"></div>
          </div>
          <div class="panel" style="flex:1; min-height: 100px; display:flex; flex-direction:column; gap:6px;">
            <div style="font-family:var(--font-mono); font-size:10px; color:var(--muted)">ÚLTIMA FRASE · PT-BR</div>
            <div style="font-size:13.5px; line-height:1.5; color:var(--text); flex:1; overflow-y:auto;" id="phoneLastSentence">Aguardando fala...</div>
            <div style="font-size:11px; color:var(--accent)" id="phoneExtractedBadge">✓ trechos: 0</div>
          </div>
        </div>

        <!-- Recording Idle View -->
        <div id="meetingIdleContainer" class="record-container">
          <!-- Recommended Prep Note -->
          <div id="phoneRecommendedNote" style="display:none; font-size:12.5px; color:var(--accent); text-align:center; margin-bottom:12px; border:1px solid rgba(39,224,138,.2); padding:8px 12px; border-radius:6px; background:rgba(39,224,138,.03); width: 100%;">
            Doc recomendado:<br>
            <strong id="phoneRecDocTitle" style="color:#eef4f1;">-</strong>
          </div>
          
          <div style="font-size:12px; color:var(--muted); text-align:center; line-height:1.5;" id="phoneNextMeeting">
            Carregando próxima reunião...
          </div>
          <div class="record-btn-wrapper" id="phoneRecordBtn">
            <div class="record-btn-core">Gravar</div>
          </div>
          <div style="display:flex; align-items:center; justify-content:center; gap:8px; margin-top:4px;">
            <span style="font-family:var(--font-mono); font-size:11px; color:var(--muted)" id="phoneProviderInfo">
              provider Whisper
            </span>
            <select id="meetingLang" style="padding:3px 6px; font-size:11px; border-radius:4px; border:1px solid var(--line); background:#07100c; color:var(--text);">
              <option value="auto" selected>Auto-detect</option>
              <option value="pt">Português</option>
              <option value="en">English</option>
              <option value="fr">Français</option>
            </select>
          </div>
        </div>

        <!-- Controls panel -->
        <div class="grid" style="margin-top:auto; display:none;" id="meetingControlsPanel">
          <button id="phoneBtnPause" type="button">Pausar</button>
          <button class="destructive" id="phoneBtnStop" type="button">Salvar</button>
        </div>

        <!-- Conversate-style live AI cues -->
        <div class="panel" style="margin-top: 10px;">
          <div class="panel-title" style="margin-bottom: 6px;">
            <div class="panel-label">Dicas em Tempo Real</div>
            <span class="pill ok" id="phoneCueCount">0</span>
          </div>
          <div class="list" id="phoneCuesList" style="display:flex; flex-direction:column; gap:6px;">
            Aguardando conversa...
          </div>
        </div>

        <!-- Prep Notes (Mobile) -->
        <div class="panel" style="margin-top: 10px;">
          <div class="panel-label" id="phonePrepNotesLabel" style="margin-bottom: 6px;">Prep Notes Rápido</div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            <textarea id="phonePrepNotesText" placeholder="Digite observações de contexto para a reunião..." rows="2" style="width:100%; padding:6px 8px; font-size:12px; border-radius:4px; border:1px solid var(--line); background:rgba(0,0,0,.2); color:var(--text); resize:none;"></textarea>
            <button class="primary" id="phonePrepNotesSubmit" type="button" style="min-height:32px; font-size:11px; padding:4px 10px;">Salvar Prep Notes</button>
          </div>
        </div>
        <div class="panel" style="margin-top:10px;">
          <div class="panel-title"><div class="panel-label">Abrir</div></div>
          <div class="grid">
            <button class="ghost" data-goto="calendar" type="button">Agenda</button>
            <button class="ghost" data-goto="actions" type="button">Ações</button>
            <button class="ghost" data-goto="history" type="button">Histórico</button>
          </div>
        </div>
      </section>

      <!-- VIEW: MOBILE/G2 MEETINGS — independent from the HTTP meeting runtime. -->
      <section class="view" data-view="mobile-meetings">
        <div class="mobile-product" id="mobileMeetings" aria-live="polite">
          <div class="product-loading">Connecting to Mobile Meetings…</div>
        </div>
      </section>

      <!-- Secondary screens: no longer tabs, reached from Hoje and Sistema. -->
      <!-- VIEW: HISTORY -->
      <section class="view" data-view="history">
        <div style="font-weight:700; font-size:15px; color:#eef4f1; margin-bottom:6px;">Histórico de Reuniões</div>
        <div class="list" id="phoneMeetingsHistory">Carregando histórico...</div>
      </section>
      
      <!-- VIEW: PESQUISA — one search across meetings, notes, actions and
           captured ChatGPT/Claude conversations. -->
      <section class="view" data-view="search">
        <div class="mobile-product" id="mobileSearch" aria-live="polite">
          <div class="product-loading">Microphone off · Loading Search…</div>
        </div>
        <div style="font-weight:700; font-size:15px; color:#eef4f1; margin-bottom:8px;">Pesquisa</div>
        <input id="searchInput" type="search" autocomplete="off" placeholder="Buscar reuniões, notas, conversas e decisões"
               style="width:100%; box-sizing:border-box; background:#101614; border:1px solid rgba(255,255,255,.14); border-radius:11px; color:#eef4f1; padding:12px 13px; font-size:15px; outline:none; margin-bottom:8px;" />
        <div id="searchFilters" style="display:flex; gap:6px; overflow-x:auto; margin-bottom:10px;"></div>
        <div class="list" id="searchResults">Digite uma pergunta ou termo de busca.</div>
      </section>

      <!-- VIEW: MEETING DETAILS -->
      <section class="view" data-view="meeting-details">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <h3 id="phoneDetailTitle" style="margin:0; font-size:15px; font-weight:700; color:var(--accent);">Título</h3>
        </div>
        <div style="display:flex; gap:6px; margin-bottom:8px; overflow-x:auto;">
          <button class="ghost" id="btnPhoneTabTranscript" type="button" style="min-height:30px; font-size:11px; padding:4px 8px;">Transcrição</button>
          <button class="ghost" id="btnPhoneTabSummary" type="button" style="min-height:30px; font-size:11px; padding:4px 8px;">Resumo</button>
        </div>
        <div class="panel" style="flex:1; overflow-y:auto; font-size:12.5px; line-height:1.5; color:#c4ccc7; white-space:pre-wrap; max-height: 350px;" id="phoneDetailContent">
          Carregando...
        </div>
      </section>

      <!-- VIEW: ACTIONS -->
      <section class="view" data-view="actions">
        <div class="panel">
          <div class="panel-title">
            <div class="panel-label">Ações abertas</div>
            <span class="pill ok" id="actionsCount">0</span>
          </div>
          <div class="list" id="actions">Carregando...</div>
        </div>
        <div class="panel">
          <div class="panel-title"><div class="panel-label">Quick Actions</div></div>
          <div class="grid" id="quickActions">Carregando...</div>
        </div>
      </section>

      <!-- VIEW: CALENDAR -->
      <section class="view" data-view="calendar">
        <div class="panel">
          <div class="panel-title">
            <div class="panel-label">Agenda</div>
            <span class="pill ok" id="calendarCount">0</span>
          </div>
          <div class="list" id="calendar">Carregando...</div>
        </div>
      </section>

      <!-- VIEW: READER -->
      <section class="view" data-view="reader">
        <div class="mobile-product">
          <div class="product-heading"><div><div class="product-kicker">Even Brain</div><h2>Reader</h2></div><div class="product-freshness" id="readerFreshness"></div></div>
          <div class="product-muted">Leia PDFs, documentos e o histórico de conversas do PC no G2. Swipe vira a página, Press pula para a próxima seção, Double volta.</div>
          <div id="readerMirror"></div>
          <div class="product-section reader-add">
            <div class="product-section-label">Adicionar</div>
            <label class="reader-file-button" for="readerFile">Escolher PDF, DOCX ou TXT</label>
            <input type="file" id="readerFile" class="reader-file-input" accept=".pdf,.docx,.txt,.md,application/pdf,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document">
            <input type="text" id="readerTitle" class="reader-input" placeholder="Título (opcional)" maxlength="120">
            <details id="readerPasteBox">
              <summary>Colar texto</summary>
              <textarea id="readerPaste" class="reader-input" rows="7" placeholder="Cole aqui o texto: notas, roteiro, treino…"></textarea>
              <button id="readerPasteSave" class="primary" type="button">Salvar texto</button>
            </details>
            <div id="readerUploadStatus" aria-live="polite"></div>
          </div>
          <div class="product-section">
            <div class="product-section-label">Documentos</div>
            <div id="readerLibrary"></div>
          </div>
          <div class="product-section">
            <div class="product-section-label">Conversas do PC</div>
            <input type="search" id="readerChatQuery" class="reader-input" placeholder="Buscar conversa…">
            <div id="readerChats"></div>
          </div>
        </div>
      </section>

      <!-- VIEW: HEALTH -->
      <section class="view" data-view="health">
        <div class="mobile-product">
          <div class="product-heading"><div><div class="product-kicker">Even Brain</div><h2>Health</h2></div><div class="product-freshness" id="healthFreshness"></div></div>
          <div class="product-muted">Sono, atividade, coração e treinos do Apple Health — os últimos 2 anos e o dia de hoje. No G2: Health é o app 4, Press abre as páginas, Swipe passa, Double volta.</div>
          <div id="healthBody"><div class="product-loading">Carregando…</div></div>
          <div class="product-section health-setup">
            <div class="product-section-label">Importar do iPhone</div>
            <label class="reader-file-button" for="healthFile">Enviar export.zip ou JSON</label>
            <input type="file" id="healthFile" class="reader-file-input" accept=".zip,.xml,.json,application/zip,application/json,text/xml">
            <div id="healthUploadStatus" aria-live="polite"></div>
            <details id="healthHowTo">
              <summary>Como exportar (2 minutos)</summary>
              <ol class="health-steps">
                <li>No iPhone, abra <b>Saúde</b> → toque na sua foto (canto superior) → <b>Exportar Todos os Dados de Saúde</b> → Exportar.</li>
                <li>Quando terminar, volte aqui e toque em <b>Enviar export.zip</b> acima. O arquivo vai direto para o PC pelo relay, sem passar pelo OneDrive.</li>
                <li>Alternativa: compartilhar → <b>Salvar em Arquivos</b> → OneDrive → <code>Documents/Even G2/PersonalCommandCenter/07_Health/inbox</code>. O PC importa sozinho e tira o arquivo do OneDrive.</li>
              </ol>
              <div class="product-muted">Os dados ficam numa pasta local do PC (fora do OneDrive e do Git) e nunca vão para um serviço de IA externo.</div>
            </details>
            <details id="healthAutoSync">
              <summary>Sincronização automática (sem exportar)</summary>
              <div class="health-sync-status" id="healthSyncStatus"></div>
              <div class="health-sync-field"><span>Endereço</span><code id="healthIngestUrl"></code><button type="button" class="ghost" data-health-copy="url">Copiar</button></div>
              <div class="health-sync-field"><span>Cabeçalho</span><code id="healthIngestHeader">Authorization: Bearer ••••••</code><button type="button" class="ghost" data-health-copy="token">Copiar token</button><button type="button" class="ghost" data-health-copy="reveal">Mostrar</button></div>
              <div class="product-muted">O token dá acesso ao seu Even Brain: cole só no app que vai enviar os dados, nunca em mensagens.</div>
              <h4>Opção A · Health Auto Export (recomendada, envia tudo sozinho)</h4>
              <ol class="health-steps">
                <li>Instale <b>Health Auto Export – JSON+CSV</b> na App Store. As automações exigem a assinatura Premium do app.</li>
                <li>Automations → <b>+</b> → <b>REST API</b>. URL: o endereço acima. Headers: <code>Authorization</code> = <code>Bearer</code> + espaço + o token.</li>
                <li>Data: <b>Health Metrics</b> (passos, sono, frequência de repouso, HRV, peso, energia ativa, exercício) e <b>Workouts</b>. Export format <b>JSON</b>, “Summarize data” <b>ligado</b>, Date range <b>Since last sync</b>, Sync cadence <b>a cada 1 hora</b>.</li>
                <li>Toque em “Manual export” uma vez para testar: o status acima muda para “agora há pouco”.</li>
              </ol>
              <h4>Opção B · Atalhos do iPhone (grátis, básico: passos e sono)</h4>
              <ol class="health-steps">
                <li>Atalhos → <b>Automação</b> → Nova → <b>Hora do Dia</b> 23:50, Diariamente, <b>Executar Imediatamente</b>.</li>
                <li><b>Encontrar Amostras de Saúde</b>: Tipo Passos, Data de Início <i>hoje</i> → <b>Calcular Estatísticas</b>: Soma.</li>
                <li><b>Encontrar Amostras de Saúde</b>: Tipo Análise do Sono, Valor <i>Dormindo</i>, Data de Início nos últimos 1 dia → <b>Obter Detalhes</b>: Duração → <b>Calcular Estatísticas</b>: Soma (em minutos).</li>
                <li><b>Formatar Data</b>: Data Atual, personalizado <code>yyyy-MM-dd</code>.</li>
                <li><b>Obter Conteúdo do URL</b>: o endereço acima, Método POST, Cabeçalho <code>Authorization</code> = <code>Bearer</code> + token, Corpo JSON com <code>date</code> (a data), <code>steps</code> (a soma de passos) e <code>sleep_min</code> (a soma do sono). Também aceita <code>sleep_hours</code>, <code>resting_hr</code>, <code>hrv</code>, <code>weight_kg</code>, <code>active_kcal</code> e <code>exercise_min</code>.</li>
              </ol>
            </details>
            <div class="health-actions"><button id="healthImportNow" type="button">Procurar arquivos no PC</button><button id="healthOpenG2" class="primary" type="button">Mostrar no G2</button></div>
          </div>
        </div>
      </section>

      <!-- VIEW: SYSTEM -->
      <section class="view" data-view="system">
        <div class="mobile-product" id="mobileSystem" aria-live="polite">
          <div class="product-loading">Loading system status…</div>
        </div>
        <div class="panel">
          <div class="panel-title"><div class="panel-label">Brain Sync & limits</div></div>
          <div class="status" style="margin-bottom:10px;">
            <span class="pill" id="notebook">NotebookLM...</span>
            <span class="pill">v0.6.0</span>
          </div>
          <div style="font-size:11.5px; color:var(--muted); margin-bottom:10px;" id="phoneNextSyncTime">
            Próximo sync: -
          </div>
          <div style="font-size:12px; color:var(--muted); margin-bottom:4px;">Cloudflare DO Usage</div>
          <div style="height:6px; background:rgba(255,255,255,.06); border-radius:3px; overflow:hidden;"><div id="phoneCfBar" style="width:12%; height:100%; background:var(--accent);"></div></div>
        </div>
        <div class="panel" style="font-family:var(--font-mono); font-size:12px; display:flex; flex-direction:column; gap:5px;">
          <div style="font-family:var(--font-sans); font-size:11px; color:var(--muted); font-weight:700; text-transform:uppercase; margin-bottom:4px;">G2 Agent Credentials</div>
          <div>Name: <span style="color:var(--accent)">Even Brain</span></div>
          <div style="display:flex; align-items:center; gap:6px;">
            <span>URL: <span style="color:var(--accent)" id="phoneG2Url">https://even-brain-http-relay.example.workers.dev/api/v1</span></span>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <span>Relay token: <span style="color:var(--accent)" id="phoneG2Token">sem token no app</span></span>
          </div>
        </div>
        <div class="panel" style="font-family:var(--font-sans); font-size:12px; display:flex; flex-direction:column; gap:8px;">
          <div style="font-size:11px; color:var(--muted); font-weight:700; text-transform:uppercase;">Conexão online / Óculos</div>
          <input id="providerUrlInput" value="https://even-brain-http-relay.example.workers.dev/api" style="width:100%; padding:7px 8px; font-size:12px; border-radius:4px; border:1px solid var(--line); background:rgba(0,0,0,.2); color:var(--text);" />
          <input id="remoteHttpTokenInput" type="password" autocomplete="off" placeholder="Token HTTP do relay Even Brain (fica so neste app)" style="width:100%; padding:7px 8px; font-size:12px; border-radius:4px; border:1px solid var(--line); background:rgba(0,0,0,.2); color:var(--text);" />
          <input id="meetingRelayTokenInput" type="password" autocomplete="off" placeholder="Token do meeting relay (fica so neste app)" style="width:100%; padding:7px 8px; font-size:12px; border-radius:4px; border:1px solid var(--line); background:rgba(0,0,0,.2); color:var(--text);" />
          <div class="grid">
            <button class="primary" id="providerSaveBtn" type="button">Salvar</button>
            <button id="providerTestBtn" type="button">Testar</button>
          </div>
          <div id="providerConnectionStatus" style="font-family:var(--font-mono); color:var(--muted); line-height:1.35;">Reunião usa relay fixo: even-g2-meeting-relay.</div>
        </div>

        <div class="panel" style="font-family:var(--font-sans); font-size:12px; display:flex; flex-direction:column; gap:8px;">
          <div style="font-size:11px; color:var(--muted); font-weight:700; text-transform:uppercase;">Even AI Listen</div>
          <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
            <input id="evenAiListenToggle" type="checkbox" disabled />
            <span>Pesquisa por voz começa somente após toque explícito</span>
          </label>
          <label style="display:flex; flex-direction:column; gap:5px;">
            <span style="font-size:11px; color:var(--muted);">Modo do assistente</span>
            <select id="voiceAgentMode" style="width:100%; padding:7px 8px; border-radius:4px; border:1px solid var(--line); background:#07100c; color:var(--text);">
              <option value="automatic">Automatic · Even Brain → Even AI</option>
              <option value="even_brain_only">Even Brain only</option>
              <option value="even_ai_only">Even AI only</option>
            </select>
          </label>
          <div id="voiceAgentStatus" style="font-size:11px; color:var(--muted); line-height:1.35;">Even Brain principal · fallback pronto.</div>
          <div style="font-size:11px; color:var(--muted); line-height:1.35;">Em modo automático, duas falhas de rede devolvem o controle dos óculos ao Even AI nativo. A plataforma não permite reenviar a pergunta automaticamente ao assistente nativo.</div>
          <button class="primary" id="voiceSettingsSaveBtn" type="button">Salvar Even AI Listen</button>
        </div>

        <div class="panel">
          <div style="font-family:var(--font-sans); font-size:11px; color:var(--muted); font-weight:700; text-transform:uppercase; margin-bottom:8px;">Criar Nota Rápida</div>
          <form id="phoneNoteForm" onsubmit="event.preventDefault();" style="display:flex; flex-direction:column; gap:8px;">
            <input id="phoneNoteTitle" placeholder="Título da nota" required style="width:100%; padding:6px 8px; font-size:12.5px; border-radius:4px; border:1px solid var(--line); background:rgba(0,0,0,.2); color:var(--text);" />
            <textarea id="phoneNoteContent" placeholder="Conteúdo da nota..." rows="3" required style="width:100%; padding:6px 8px; font-size:12.5px; border-radius:4px; border:1px solid var(--line); background:rgba(0,0,0,.2); color:var(--text); resize:none;"></textarea>
            <button class="primary" id="phoneNoteSubmit" type="button" style="font-size:12px; padding:6px 12px; width:100%; border:none; border-radius:4px; background:var(--accent); color:#04130c; font-weight:600; cursor:pointer;">Criar Nota</button>
          </form>
        </div>

        <div class="panel">
          <div class="panel-title"><div class="panel-label">Quick Actions</div></div>
          <div class="grid" id="systemQuickActions">Carregando...</div>
        </div>
      </section>

      <!-- VIEW: WORKOUT -->
      <section class="view" data-view="workout">
        <div class="mobile-product" id="mobileWorkout" aria-live="polite">
          <div class="product-loading">Loading workouts…</div>
        </div>
        <div style="font-weight:700; font-size:15px; color:#eef4f1; margin-bottom:6px;">Treino de Hoje e Semana</div>
        
        <!-- Profile Selector -->
        <div style="display: flex; gap: 8px; margin-bottom: 12px; background: rgba(255,255,255,0.02); border: 1px solid var(--line); padding: 4px; border-radius: 6px;">
          <button id="btnProfilePrimary" type="button" class="primary" style="flex: 1; min-height: 32px; font-size: 11px; padding: 4px 8px; border: none; border-radius: 4px;">Primary (Eu)</button>
          <button id="btnProfileSecondary" type="button" class="ghost" style="flex: 1; min-height: 32px; font-size: 11px; padding: 4px 8px; border: none; border-radius: 4px;">Secondary</button>
        </div>
        
        <!-- Active Workout Session Card -->
        <div class="panel" id="phoneActiveWorkoutCard" style="border-color: var(--accent); background: rgba(39, 224, 138, 0.01); display: none; margin-bottom: 10px;">
          <div class="panel-title" style="margin-bottom: 8px;">
            <div class="panel-label" style="color: var(--accent); font-weight: bold;" id="phoneWorkoutActiveTitle">Treino Ativo</div>
            <span class="pill ok" style="font-size: 8.5px; padding: 2px 6px;">EM ANDAMENTO</span>
          </div>
          <div style="font-size: 13px; line-height: 1.5; color: var(--text);">
            <div>Exercício Atual: <strong id="phoneWorkoutExerciseName">-</strong></div>
            <div style="margin-top: 4px; font-size: 11px; color: var(--muted);" id="phoneWorkoutPrescription"></div>
            <div style="margin-top: 8px; display: inline-flex; align-items: center; gap: 8px;" id="phoneWorkoutRestTimer">
              <span class="status-dot-sm dot-warn" style="background: var(--warn); display: inline-block; width: 6px; height: 6px; border-radius: 50%;"></span>
              <span id="phoneWorkoutRestLabel" style="font-size: 12px; color: var(--warn); font-family: var(--font-mono);">Descanso: inativo</span>
            </div>
          </div>
          
          <!-- Workout controls -->
          <div class="grid" style="margin-top: 12px; display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
            <button class="primary" id="phoneWorkoutBtnNext" type="button" style="min-height:36px; font-size: 11.5px; font-weight: 600;">Concluir Exercício</button>
            <button id="phoneWorkoutBtnRest" type="button" style="min-height:36px; font-size: 11.5px; font-weight: 600;">Iniciar Descanso</button>
          </div>
          <button class="destructive" id="phoneWorkoutBtnEnd" type="button" style="margin-top: 8px; width: 100%; min-height:36px; font-size: 11.5px; font-weight: 600;">Encerrar Treino</button>
        </div>

        <!-- Workout Exercise List -->
        <div class="panel" id="phoneWorkoutExercisesPanel" style="margin-bottom: 10px;">
          <div class="panel-title" style="margin-bottom: 8px;">
            <div class="panel-label">Exercícios</div>
            <span class="pill ok" id="phoneWorkoutExerciseCount" style="font-size: 8.5px; padding: 2px 6px;">0</span>
          </div>
          <div class="list" id="phoneWorkoutExercises" style="display: flex; flex-direction: column; gap: 6px;">
            Carregando exercícios...
          </div>
        </div>

        <!-- Scheduled/Weekly Workouts -->
        <div class="panel" style="margin-bottom: 10px;">
          <div class="panel-title" style="margin-bottom: 8px;">
            <div class="panel-label">Programação Semanal</div>
          </div>
          <div class="list" id="phoneWeeklyWorkouts" style="display: flex; flex-direction: column; gap: 6px;">
            Carregando agenda de treinos...
          </div>
        </div>
        
        <!-- Quick Actions to Start -->
        <div class="panel" id="phoneStartWorkoutOptions">
          <div class="panel-title" style="margin-bottom: 8px;">
            <div class="panel-label">Iniciar Outro Treino</div>
          </div>
          <div class="grid" id="phoneStartWorkoutGrid" style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
            Carregando opções...
          </div>
        </div>
      </section>
    </main>

    <!-- Bottom tab bar navigation -->
    <nav class="tabs" aria-label="Areas">
      <button class="tab active" id="tab-meeting" data-tab="meeting" type="button">Overview</button>
      <button class="tab" id="tab-search" data-tab="search" type="button">Search</button>
      <button class="tab" id="tab-workout" data-tab="workout" type="button">Workout</button>
      <button class="tab" id="tab-health" data-tab="health" type="button">Health</button>
      <button class="tab" id="tab-system" data-tab="system" type="button">System</button>
      <button class="tab" id="tab-mobile-meetings" data-tab="mobile-meetings" type="button">Meetings</button>
      <button class="tab" id="tab-reader" data-tab="reader" type="button">Reader</button>
    </nav>

    <!-- Sync status/provider line positioned above nav -->
    <div class="phone-status" id="phoneStatus">Inicializando...</div>

    <!-- Phone-side STOP confirmation overlay -->
    <div class="confirm-overlay" id="confirmOverlay" style="display: none;">
      <div class="confirm-title">PARAR E SALVAR A REUNIÃO?</div>
      <div class="confirm-message">
        Deseja encerrar e extrair ações?<br>
        A transcrição será gravada na pasta de reuniões do Obsidian vault e tarefas serão enviadas ao Todoist.
      </div>
      <div class="confirm-buttons">
        <button class="primary" id="confirmYes">Sim, Salvar</button>
        <button class="destructive" id="confirmNo">Cancelar</button>
      </div>
    </div>
  </div>
`

const viewHistory: string[] = []
let currentView = 'meeting'

function setView(view: string, push = true) {
  if (view === currentView) {
    if (push) {
      if (view === 'meeting') mobileCockpitRoute = 'root'
      if (view === 'workout') mobileWorkoutCode = ''
      if (view === 'system') mobileServiceId = ''
      renderMobileProducts()
      void refreshMobileProduct(view)
      window.scrollTo(0, 0)
    }
    return
  }
  if (currentView === 'search' && view !== 'search' && voiceSearchCaptureActive()) void finishVoiceSearch(false)
  if (push) viewHistory.push(currentView)
  currentView = view
  document.querySelectorAll('[data-view]').forEach((node) => {
    node.classList.toggle('active', (node as HTMLElement).dataset.view === view)
  })
  document.querySelectorAll('[data-tab]').forEach((node) => {
    node.classList.toggle('active', (node as HTMLElement).dataset.tab === view)
  })
  const back = document.getElementById('back') as HTMLButtonElement | null
  if (back) {
    if (viewHistory.length === 0) {
      back.setAttribute('disabled', 'true')
    } else {
      back.removeAttribute('disabled')
    }
  }
  void refreshMobileProduct(view)
  window.scrollTo(0, 0)
}

// Shortcuts from Hoje/Sistema into the screens that are no longer tabs.
document.querySelectorAll('[data-goto]').forEach((button) => {
  button.addEventListener('click', () => setView((button as HTMLElement).dataset.goto || 'meeting'))
})

// --- Pesquisa -------------------------------------------------------------
// Debounced, with stale-response cancellation so an older query can never
// overwrite a newer one's results.
const SEARCH_SOURCES = [
  { id: 'all', label: 'Tudo' },
  { id: 'meetings', label: 'Reuniões' },
  { id: 'notes', label: 'Notas' },
  { id: 'actions', label: 'Ações' },
  { id: 'conversations', label: 'Conversas' },
  { id: 'workouts', label: 'Treinos' },
]
let searchSource = 'all'
let searchSequence = 0
let searchDebounce: any = null

function renderSearchFilters() {
  const host = document.getElementById('searchFilters')
  if (!host) return
  host.innerHTML = SEARCH_SOURCES.map((source) => {
    const on = source.id === searchSource
    const style = on
      ? 'border-color:var(--accent); color:var(--accent); background:rgba(39,224,138,.1);'
      : 'border-color:rgba(255,255,255,.14); color:var(--muted);'
    return `<button class="ghost" data-source="${source.id}" type="button" style="min-height:30px; font-size:11px; padding:4px 10px; white-space:nowrap; ${style}">${source.label}</button>`
  }).join('')
  host.querySelectorAll('[data-source]').forEach((button) => {
    button.addEventListener('click', () => {
      searchSource = (button as HTMLElement).dataset.source || 'all'
      renderSearchFilters()
      void runSearch()
    })
  })
}

async function runSearch() {
  const input = document.getElementById('searchInput') as HTMLInputElement | null
  const host = document.getElementById('searchResults')
  if (!input || !host) return
  const query = String(input.value || '').trim()
  if (query.length < 2) {
    host.textContent = 'Digite uma pergunta ou termo de busca.'
    return
  }
  const sequence = ++searchSequence
  host.textContent = 'Buscando...'
  try {
    const data = await api('/v1/search/unified', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, source: searchSource, limit: 20 }),
    })
    if (sequence !== searchSequence) return // a newer search already won
    const results = Array.isArray(data?.results) ? data.results : []
    if (!results.length) {
      host.textContent = 'Nenhum resultado encontrado.'
      return
    }
    host.innerHTML = results.map((row: any) => {
      const meta = [row.project, row.date ? String(row.date).slice(0, 10) : ''].filter(Boolean).join(' · ')
      return `<div class="list-item" style="display:block; padding:9px 0;">`
        + `<div style="font-size:12.5px; color:#eef4f1;">${escapeHtml(row.sourceIcon || '')} ${escapeHtml(row.title || '')}</div>`
        + `<div style="font-size:11px; color:var(--muted); line-height:1.45; margin-top:3px;">${escapeHtml(row.excerpt || '')}</div>`
        + (meta ? `<div style="font-size:10px; color:var(--muted); margin-top:3px;">${escapeHtml(meta)}</div>` : '')
        + `</div>`
    }).join('')
  } catch (error: any) {
    if (sequence !== searchSequence) return
    host.textContent = `Busca falhou: ${error?.message || error}`
  }
}

document.getElementById('searchInput')?.addEventListener('input', () => {
  if (searchDebounce) clearTimeout(searchDebounce)
  searchDebounce = setTimeout(() => void runSearch(), 280)
})
document.getElementById('searchInput')?.addEventListener('keydown', (event: any) => {
  if (event.key === 'Enter') void runSearch()
})
renderSearchFilters()

document.querySelectorAll('[data-tab]').forEach((button) => {
  button.addEventListener('click', () => {
    const view = (button as HTMLElement).dataset.tab || 'meeting'
    // Primary tabs are peers, not child routes. Switching tabs starts that
    // product's local stack instead of making Back replay prior tabs.
    viewHistory.length = 0
    if (view === currentView) {
      if (view === 'meeting') mobileCockpitRoute = 'root'
      if (view === 'workout') mobileWorkoutCode = ''
      if (view === 'system') mobileServiceId = ''
      renderMobileProducts()
      void refreshMobileProduct(view)
      window.scrollTo(0, 0)
      document.getElementById('back')?.setAttribute('disabled', 'true')
      return
    }
    setView(view, false)
  })
})
document.getElementById('back')?.addEventListener('click', () => {
  const previous = viewHistory.pop()
  if (previous) setView(previous, false)
})
setView('meeting', false)

async function api(path: string, options?: RequestInit) {
  const headers = new Headers(options?.headers || {})
  const token = readHttpRelayToken()
  if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
  const signal = options?.signal || (typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(12000) : undefined)
  const res = await fetch(`${PROVIDER_HTTP_URL}${path}`, { ...options, headers, signal })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

function tokenStatusLabel(saved: string, builtin: string) {
  if (saved) return 'ok (salvo)'
  if (builtin) return 'ok (padrao do app)'
  return 'sem token'
}

function refreshProviderLabels() {
  setText('phoneG2Url', `${PROVIDER_HTTP_URL}/v1`)
  const httpLabel = tokenStatusLabel(readLocalSetting('evenBrainRemoteToken').trim(), BUILTIN_HTTP_RELAY_TOKEN)
  const meetingLabel = tokenStatusLabel(readLocalSetting('evenBrainMeetingRelayToken').trim(), BUILTIN_MEETING_RELAY_TOKEN)
  setText('phoneG2Token', `HTTP ${httpLabel} | meeting ${meetingLabel}`)
  const input = document.getElementById('providerUrlInput') as HTMLInputElement | null
  if (input && input.value !== PROVIDER_HTTP_URL) input.value = PROVIDER_HTTP_URL
  // Inputs only ever show a value the user typed and saved themselves -- never
  // the compiled-in default, so a glance at Settings can't leak it.
  const remoteHttpTokenInput = document.getElementById('remoteHttpTokenInput') as HTMLInputElement | null
  if (remoteHttpTokenInput) remoteHttpTokenInput.value = readLocalSetting('evenBrainRemoteToken')
  const relayTokenInput = document.getElementById('meetingRelayTokenInput') as HTMLInputElement | null
  if (relayTokenInput) relayTokenInput.value = readLocalSetting('evenBrainMeetingRelayToken')
}

function setProviderUrl(url: string) {
  const clean = String(url || '').trim().replace(/\/$/, '')
  if (!/^https:\/\//i.test(clean)) throw new Error('Use uma URL HTTPS online')
  PROVIDER_HTTP_URL = clean
  writeLocalSetting('evenBrainProviderHttpUrl', PROVIDER_HTTP_URL)
  refreshProviderLabels()
}

function wsStateLabel() {
  if (!ws) return 'sem socket'
  if (ws.readyState === WebSocket.OPEN) return 'aberto'
  if (ws.readyState === WebSocket.CONNECTING) return 'conectando'
  if (ws.readyState === WebSocket.CLOSING) return 'fechando'
  return 'fechado'
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 4500) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function saveConnectionSettingsFromInputs() {
  const input = document.getElementById('providerUrlInput') as HTMLInputElement | null
  setProviderUrl(input?.value || PROVIDER_HTTP_URL)

  const relayTokenInput = document.getElementById('meetingRelayTokenInput') as HTMLInputElement | null
  const remoteHttpTokenInput = document.getElementById('remoteHttpTokenInput') as HTMLInputElement | null
  if (remoteHttpTokenInput) writeLocalSetting('evenBrainRemoteToken', remoteHttpTokenInput.value.trim())
  if (relayTokenInput) writeLocalSetting('evenBrainMeetingRelayToken', relayTokenInput.value.trim())
  PROVIDER_WS_URL = buildMeetingRelayWsUrl()
  refreshProviderLabels()
}

async function testProviderConnection() {
  const node = document.getElementById('providerConnectionStatus')
  if (node) node.textContent = 'Testando HTTP remoto, relay online e WebSocket...'
  const started = Date.now()

  let httpLabel = 'HTTP cockpit: falhou'
  try {
    const health = await api('/health')
    httpLabel = `HTTP cockpit: OK ${health.service || 'provider'}`
  } catch (error: any) {
    const message = String(error?.message || error)
    const hasToken = !!readHttpRelayToken()
    if (/unauthorized/i.test(message)) {
      httpLabel = hasToken
        ? 'HTTP cockpit: Unauthorized (token nao bate com o relay -- rebuild do app necessario apos rotacionar)'
        : 'HTTP cockpit: Unauthorized (SEM TOKEN -- cole o Token HTTP do relay abaixo)'
    } else {
      httpLabel = `HTTP cockpit: ${message}`
    }
  }

  try {
    const relay = await fetchJsonWithTimeout(DEFAULT_MEETING_RELAY_STATUS_URL)
    const relayLabel = `relay: OK agent=${relay.agent ? 'sim' : 'nao'} clients=${Number(relay.clients || 0)}`
    if (node) {
      node.textContent = `OK ${Date.now() - started}ms | ${relayLabel} | ws=${wsStateLabel()} | ${httpLabel}`
    }
    return true
  } catch (error: any) {
    if (node) {
      node.textContent = `Relay falhou: ${error?.message || error} | ws=${wsStateLabel()} | ${httpLabel}`
    }
    return false
  }
}

function setText(id: string, text: unknown) {
  const node = document.getElementById(id)
  // textContent would coerce an object to "[object Object]" just as readily as
  // innerHTML does, so it goes through the same gate.
  if (node) node.textContent = safeText(text, `setText:${id}`)
}

function notebookLabel(notebook: any, uppercase = false) {
  const value = notebook?.ready ? 'pronto' : (notebook?.reason || 'offline')
  return uppercase ? String(value).toUpperCase() : value
}

// Two jobs, in this order: refuse anything that is not really text, then make
// it safe for innerHTML. The first half is what stops "[object Object]" — the
// old version was String(value || ''), which happily rendered any object.
function escapeHtml(value: unknown) {
  return String(g2DisplayCore.toDisplayText(value, 'iphone')).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;',
  }[ch] as string))
}

// For the handful of places that write text into a node directly rather than
// through an innerHTML template.
function safeText(value: unknown, context = 'iphone') {
  return String(g2DisplayCore.toDisplayText(value, context))
}

function renderList(id: string, items: any[], empty: string, render: (item: any) => string) {
  const node = document.getElementById(id)
  if (!node) return
  node.innerHTML = items.length ? items.slice(0, 8).map(render).join('') : `<div class="item muted">${empty}</div>`
}

function bindQuickButtons(selector: string) {
  document.querySelectorAll(selector).forEach((button) => {
    button.addEventListener('click', () => executeQuick((button as HTMLElement).dataset.quick || ''))
  })
}

// Cockpit state variables
let activePage = 0
// Page identity comes from the provider's shared contract (see
// resolveG2Pages below, which runs once the contract has been fetched).
// This literal is only the cold-start fallback and must stay in step with
// g2_display_core.cjs PAGE_IDS.
const G2_PAGE_FALLBACK_IDS = ['cockpit', 'search', 'workout', 'health', 'system', 'mobile_meetings', 'reader']
const G2_PAGE_FALLBACK_TITLES = ['Overview', 'Search', 'Workout', 'Health', 'System', 'Meetings', 'Reader']
let G2_PAGE_IDS: string[] = [...G2_PAGE_FALLBACK_IDS]
let G2_PAGE_INDEX: Record<string, number> = Object.fromEntries(G2_PAGE_FALLBACK_IDS.map((id, i) => [id, i]))
let selectedItemIndex = 0
let g2Route = 'cockpit'
let g2History: any[] = []
let g2SearchStatus = 'idle'
let g2SearchRequestId = 0
let g2SectionIndex = 0
let g2SemanticPageIndex = 0
let g2SummaryPeriod: 'day' | 'week' = 'day'
let g2ProjectId = ''
let g2WorkoutCode = ''
let g2ExerciseId = ''
let g2ServiceId = ''
let g2ReaderItemId = ''
let g2TodoId = ''
let g2ReaderKind: ReaderKind = 'document'
// Reader: documents and PC conversations for the G2. Declared before anything
// can render, because localG2Context() reads it on the very first frame.
let readerRenderQueued = false
const readerStore = new ReaderStore({
  storage: (() => { try { return localStorage } catch { return null } })(),
  api: (path, options) => api(path, options),
  normalize: (text, options) => readerText.normalizePlainText(text, options),
  onChange: () => {
    // Many store updates can land in one tick (refresh + open); draw once.
    if (readerRenderQueued) return
    readerRenderQueued = true
    queueMicrotask(() => {
      readerRenderQueued = false
      renderMobileReader()
      if (String(g2Route).startsWith('reader') && !ui.recording) {
        renderOptimisticG2Page()
        // A document arriving must never eat the page-turn the wearer is
        // already making (same rule as every other background data render).
        g2GestureRouter?.armImmediateSwipe()
      }
    })
  },
})
// Health: the PC's Apple Health summary, cached on the phone for offline use.
let healthRenderQueued = false
const healthStore = new HealthStore({
  storage: (() => { try { return localStorage } catch { return null } })(),
  api: (path, options) => api(path, options),
  onChange: () => {
    if (healthRenderQueued) return
    healthRenderQueued = true
    queueMicrotask(() => {
      healthRenderQueued = false
      renderMobileHealth()
      // The Cockpit week chart is drawn from the same data.
      if (g2LayoutReady && (String(g2Route).startsWith('health') || String(g2Route) === 'cockpit_chart') && !ui.recording) {
        renderOptimisticG2Page()
        g2GestureRouter?.armImmediateSwipe()
      }
    })
  },
})
let g2Revision = 0
const g2SessionId = (() => {
  const key = 'evenBrainG2RuntimeSession'
  try {
    const existing = sessionStorage.getItem(key)
    if (existing) return existing
    const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `g2-${crypto.randomUUID()}`
      : `g2-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    sessionStorage.setItem(key, id)
    return id
  } catch {
    return `g2-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  }
})()

let lastMeetingSentence = ''
let meetingTranscriptState: any = null
let meetingTranslationEnabled = false
let meetingTranslationLang = 'pt'
let meetingDetectedLanguage = 'auto'
let lastQaMessage = ''
// Latest capture/STT health from the backend state machine (data.health on the
// status broadcast). Drives the health-aware REC glyph + Audio/STT indicators.
let meetingHealth: any = null
let calendarEvents: any[] = []
let meetingCues: any[] = []
let latestCue: any = null
let latestInterviewHint: { g2: any, ttlMs: number, at: number, strategy?: string } | null = null
let activeMeetingMode = 'conversation'
let lastApiErrors: string[] = []
let lastGestureDebug = ''
let lastSearchAnswer = ''
let lastSearchOrigin = ''
let lastSearchQuestion = ''
let lastSearchSourceType = ''
let lastSearchShortAnswer = ''
let lastSearchSources: any[] = []
let lastSearchRelated: any[] = []
let voiceSearchListening = false
let voiceSearchStarting = false
let voiceSearchGeneration = 0
let voiceSearchChunks: Uint8Array[] = []
// Live query composition. Entirely separate from the meeting transcript: it is
// never stored, never becomes a segment, and is cleared on every finalisation.
let voiceSearchPartial = ''
let voiceSearchPartialSeq = 0
let voiceSearchPartialApplied = 0
let voiceSearchPartialInFlight = false
let voiceSearchPartialTimer: ReturnType<typeof setInterval> | null = null
let voiceSearchPartialBytesAt = 0
// The reason the *client* could not run a search, in the user's terms. Distinct
// from an error the provider returned.
let searchLocalError = ''
// Stage timings, kept separately so Search latency can be reported per stage
// rather than as one opaque total.
let searchMicRequestedAt = 0
let searchFirstPartialAt = 0
let searchStoppedAt = 0
let searchFinalQueryAt = 0
let searchAnswerAt = 0
let searchLastTimings: Record<string, number> = {}
let voiceSearchPackets = 0
let voiceSearchBytes = 0
let voiceSearchPeakLevel = 0
let voiceSearchDiagnostics: any = null
let voiceSearchTimer: ReturnType<typeof setTimeout> | null = null
let voiceSearchStartedAt = 0
let meetingAudioRequested = false
let meetingAudioStarting = false
let meetingAudioActive = false
let meetingAudioChunks: Uint8Array[] = []
let meetingAudioQueuedBytes = 0
let meetingAudioQueuedPackets = 0
let meetingAudioPackets = 0
let meetingAudioBytesSent = 0
let meetingAudioBatches = 0
let meetingAudioLastPacketAt = 0
let meetingAudioLevel = 0
let meetingAudioLastError = ''
let meetingAudioFlushTimer: ReturnType<typeof setInterval> | null = null
let meetingAudioStateTimer: ReturnType<typeof setInterval> | null = null
let meetingAudioLastStateSentAt = 0
let workoutSession: any = null
let currentExerciseName = ''
let restRemainingSeconds = 0
let workoutProfileSelected: 'primary' | 'secondary' = 'primary'
let workoutSubMenu: 'main' | 'select_workout' = 'main'
let glassesBattery: number | null = null
let isWearingGlasses = false
let phoneProfileSelected: 'primary' | 'secondary' = 'primary'
// Sets marked on the G2 (Press on an exercise) or on the phone, plus the rest
// countdown. Local first, synced to the PC's /v1/workout/sets.
// False until the G2 page plumbing below has run: a store that loads during the
// startup await must not repaint the glasses before appliedG2Layout exists.
let g2LayoutReady = false
let workoutLogRenderQueued = false
const workoutLog = new WorkoutLog({
  storage: (() => { try { return localStorage } catch { return null } })(),
  api: (path, options) => api(path, options),
  profile: () => phoneProfileSelected,
  onChange: () => {
    if (workoutLogRenderQueued) return
    workoutLogRenderQueued = true
    queueMicrotask(() => {
      workoutLogRenderQueued = false
      if (currentView === 'workout') renderMobileWorkout()
      const route = String(g2Route)
      if (g2LayoutReady && !ui.recording && (route === 'exercise_detail' || route === 'cockpit')) {
        renderOptimisticG2Page()
        g2GestureRouter?.armImmediateSwipe()
      }
    })
  },
})
// Reader teleprompter: the phone turns the glasses' page on a reading pace.
let readerAutoScroll = false
let readerAutoPageKey = ''
let readerAutoPageAt = 0
const READER_WPM_KEY = 'evenBrainReader:wpm:v1'
let readerWpm = (() => { try { return Number(localStorage.getItem(READER_WPM_KEY)) || 200 } catch { return 200 } })()
let voiceSettings: any = {
  max_capture_seconds: 7,
  auto_start_on_glasses_launch: false,
  even_ai_listen: false,
  agent_mode: 'automatic',
  agent_timeout_ms: 6000,
}
const agentCircuit = new AgentCircuitBreaker('automatic')
let agentRecoveryTimer: ReturnType<typeof setTimeout> | null = null
let searchAckTimer: ReturnType<typeof setTimeout> | null = null
let pendingVoiceSearch: { requestId: string; payload: any; attempts: number } | null = null
const completedSearchRequestIds = new Set<string>()
let voiceSearchRequestSequence = 0

function voiceSearchCaptureActive() {
  return voiceSearchStarting || voiceSearchListening
}

/**
 * Is some OTHER capture still holding the glasses microphone?
 *
 * There are three consumers — the HTTP meeting, a mobile meeting, and voice
 * Search — and exactly one microphone. Every one of them used to decide on its
 * own whether it was safe to call audioControl(false), and all three checks
 * named only the HTTP flags. A mobile meeting was therefore invisible to them:
 * any Search teardown that ran while one was recording would close the
 * microphone underneath it, and the transcript would simply stop with nothing
 * in the logs to say why. That is the shape of "I changed menus and came back
 * and it had frozen".
 *
 * One predicate, so a future consumer cannot forget one of the others.
 */
function microphoneOwnedElsewhere(exclude: 'search' | 'http_meeting' | 'mobile_meeting' | 'none' = 'none') {
  if (exclude !== 'http_meeting' && (meetingAudioRequested || meetingAudioActive || meetingAudioStarting)) return true
  if (exclude !== 'mobile_meeting' && (mobileMeetingAudioRequested || mobileMeetingAudioConfirmed)) return true
  if (exclude !== 'search' && voiceSearchCaptureActive()) return true
  return false
}
let g2GestureRouter: G2GestureRouter | null = null
let startupAttempted = false
let exitDialoguePending = false
let ws: WebSocket | null = null
let mobileMeetingWs: WebSocket | null = null
let mobileMeetingReconnectTimer: ReturnType<typeof setTimeout> | null = null
let mobileMeetingState: any = { active: null, recent: [], independentFromHttp: true }
let mobileMeetingConnection = 'connecting'
// Audio health is tracked separately from link health. Writing a microphone
// failure into mobileMeetingConnection made the glasses report "AUDIO GAP" for
// the rest of the meeting -- including after a Resume that had worked -- and
// nothing ever set it back.
let mobileMeetingAudioError = ''
let mobileMeetingAudioRetryAt = 0
// null until the relay says so: an older relay never reports it, and that must
// keep behaving exactly as before rather than claiming the engine is missing.
let mobileMeetingEngineAttached: boolean | null = null
let mobileMeetingDetail: 'home' | 'start' | 'transcript' | 'copilot' | 'prep' | 'info' = 'home'
type MobileMeetingDisplayMode = 'focus' | 'wide'
// Transcript visibility is display-only: STT, storage and Copilot grounding
// all keep running when it is off. The choice is remembered between meetings,
// which is what the user asked for, so it lives in localStorage as well as in
// the engine's presentation state.
const MOBILE_MEETING_TRANSCRIPT_KEY = 'evenBrainMobileMeetingTranscriptVisible'
let mobileMeetingTranscriptVisible = readLocalSetting(MOBILE_MEETING_TRANSCRIPT_KEY) === 'on'
// One transient message at a time, in the footer, so a status line can never
// end up sitting on top of a Copilot hint.
const transientStatus = new g2DisplayCore.TransientStatusQueue(() => Date.now())
function showTransient(text: string, kind: 'error' | 'confirmation' | 'action' | 'ready' = 'ready', ttlMs = 4000) {
  transientStatus.push(text, kind, ttlMs)
  renderOptimisticG2Page()
}
const MOBILE_MEETING_DISPLAY_MODE_KEY = 'evenBrainMobileMeetingDisplayMode'
let mobileMeetingDisplayMode: MobileMeetingDisplayMode = readLocalSetting(MOBILE_MEETING_DISPLAY_MODE_KEY) === 'wide' ? 'wide' : 'focus'
let mobilePrepEditorDraft: string | null = null
let mobilePrepTitleDraft: string | null = null
let mobileMeetingRequestSequence = 0
let mobileMeetingStartPending: Record<string, unknown> | null = null
let mobileMeetingStartTimer: ReturnType<typeof setTimeout> | null = null
let mobileMeetingCommandError = ''
const MOBILE_MEETING_START_TIMEOUT_MS = 9000
const MOBILE_MEETING_MODE_KEY = 'evenBrainMobileMeetingMode'
let mobileMeetingPreferredMode = ['conversation', 'interview', 'interviewer'].includes(readLocalSetting(MOBILE_MEETING_MODE_KEY))
  ? readLocalSetting(MOBILE_MEETING_MODE_KEY)
  : 'conversation'
let mobilePresentationAppliedVersion = -1
// The engine merges a presentation patch into its full state and broadcasts all
// of it, so a message about, say, transcript visibility still carries whatever
// activeScreen was last set. Re-applying that screen on every unrelated update
// teleported the glasses back to a screen the user had already left. Only an
// actual *change* of screen is navigation.
let mobileAppliedActiveScreen = ''
// Identity of the Copilot answer currently paginated on the glasses, so a new
// answer can reset the page index instead of inheriting the previous one's.
let lastRenderedHintKey = ''
let mobileMeetingAudioRequested = false
let mobileMeetingAudioConfirmed = false
let mobileMeetingAudioGeneration = 0
let mobileMeetingAudioChunks: Uint8Array[] = []
let mobileMeetingAudioBytes = 0
let mobileMeetingLastPacketAt = 0
let mobileMeetingAudioSequence = 0
const mobileMeetingPendingAudio = new Map<string, { pcmBase64: string; sentAt: number; attempts: number; speakerRole: string }>()
let mobileMeetingSpeakerCounts = { self: 0, other: 0 }

const ui = {
  recording: false,
  audioConnected: false,
  chunks: 0,
  captureRunning: true,
  audioLevel: 0,
  meetingTitle: '',
  audioSource: '',
  g2AudioPackets: 0,
  g2AudioBytes: 0,
}

// Local duration tracking variables
let durationSec = 0
let startedAtTime: number | null = null
let durationInterval: any = null

function updateTimer() {
  if (!startedAtTime) {
    durationSec = 0
  } else {
    durationSec = Math.max(0, Math.round((Date.now() - startedAtTime) / 1000))
  }
  const mins = Math.floor(durationSec / 60)
  const secs = durationSec % 60
  setText('phoneDuration', `${mins}:${String(secs).padStart(2, '0')}`)
}

// Bind Mobile Note Form
document.getElementById('phoneNoteSubmit')?.addEventListener('click', async () => {
  const titleEl = document.getElementById('phoneNoteTitle') as HTMLInputElement | null;
  const contentEl = document.getElementById('phoneNoteContent') as HTMLTextAreaElement | null;
  if (!titleEl || !contentEl || !titleEl.value.trim() || !contentEl.value.trim()) return;
  
  setText('phoneStatus', 'Criando nota...');
  try {
    await api('/v1/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: titleEl.value, content: contentEl.value })
    });
    titleEl.value = '';
    contentEl.value = '';
    setText('phoneStatus', 'Nota criada com sucesso!');
    await refreshPhone();
  } catch (e: any) {
    setText('phoneStatus', `Erro ao criar nota: ${e.message || e}`);
  }
});

// Bind Phone Prep Notes Form
document.getElementById('phonePrepNotesSubmit')?.addEventListener('click', async () => {
  const textEl = document.getElementById('phonePrepNotesText') as HTMLTextAreaElement | null;
  if (!textEl || !textEl.value.trim()) return;
  
  setText('phoneStatus', 'Salvando prep notes...');
  try {
    await api('/v1/meeting/prep-notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: textEl.value,
        replace: true,
        perspective: activeMeetingMode === 'interviewer' ? 'interviewer' : 'candidate',
      })
    });
    textEl.value = '';
    setText('phoneStatus', 'Prep notes salvas!');
    await refreshPhone();
  } catch (e: any) {
    setText('phoneStatus', `Erro ao salvar: ${e.message || e}`);
  }
});

let phoneCurrentDetailData: any = {};

(window as any).openPhoneMeetingDetail = async function(file: string) {
  (window as any).phoneCurrentFile = file;
  setView('meeting-details');
  const contentEl = document.getElementById('phoneDetailContent');
  if (contentEl) contentEl.textContent = 'Carregando detalhes...';
  
  try {
    const [transcript, summary] = await Promise.all([
      fetch(`${PROVIDER_HTTP_URL}/v1/meeting/download?file=${encodeURIComponent(file)}&section=transcript`).then(r => r.text()),
      fetch(`${PROVIDER_HTTP_URL}/v1/meeting/download?file=${encodeURIComponent(file)}&section=summary`).then(r => r.text()),
    ]);
    phoneCurrentDetailData = { transcript, summary };
    (window as any).setPhoneDetailTab('transcript');
  } catch (err: any) {
    if (contentEl) contentEl.textContent = 'Erro ao carregar: ' + err.message;
  }
};

(window as any).setPhoneDetailTab = function(tab: string) {
  const contentEl = document.getElementById('phoneDetailContent');
  if (!contentEl) return;
  
  if (tab === 'transcript') {
    contentEl.textContent = phoneCurrentDetailData.transcript || '(sem transcrição)';
    document.getElementById('btnPhoneTabTranscript')?.classList.add('primary');
    document.getElementById('btnPhoneTabSummary')?.classList.remove('primary');
  } else {
    contentEl.textContent = phoneCurrentDetailData.summary || '(sem resumo)';
    document.getElementById('btnPhoneTabSummary')?.classList.add('primary');
    document.getElementById('btnPhoneTabTranscript')?.classList.remove('primary');
  }
};



// Add event listeners for the phone details tabs
document.getElementById('btnPhoneTabTranscript')?.addEventListener('click', () => (window as any).setPhoneDetailTab('transcript'));
document.getElementById('btnPhoneTabSummary')?.addEventListener('click', () => (window as any).setPhoneDetailTab('summary'));

// --- Four-screen iPhone product experience ---------------------------------
type MobileCockpitRoute = 'root' | 'meetings' | 'daily' | 'weekly' | 'summary-project' | 'summary-topic'
let mobileToday: any = null
let mobileSumexamples: any = null
let mobileWorkoutPlan: any = null
let mobileSystemHealth: any = null
let widgetRefreshState: { busy: boolean; status: string; preview: string } = { busy: false, status: '', preview: '' }

async function refreshEvenHubWidget() {
  if (widgetRefreshState.busy) return
  widgetRefreshState = { ...widgetRefreshState, busy: true, status: 'Atualizando snapshot do widget...' }
  renderMobileSystem()
  const vmToken = readVmRelayToken()
  if (bridgeAvailable && typeof (bridge as any).setLocalStorage === 'function' && vmToken) {
    try { await (bridge as any).setLocalStorage('evenBrainVmRelayToken', vmToken) } catch { /* noop */ }
  }
  try {
    const res = await api('/v1/widget/refresh', {
      method: 'POST',
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(25000) : undefined,
    })
    const snap = res?.snapshot || res
    const preview = [snap?.card_header, snap?.card_calendar, snap?.card_chats].filter(Boolean).join('\n')
    widgetRefreshState = {
      busy: false,
      status: res?.vm_synced ? 'Widget atualizado (PC + DigitalOcean).' : 'Widget atualizado no PC (sync VM pendente).',
      preview,
    }
    setText('phoneStatus', widgetRefreshState.status)
  } catch {
    if (!vmToken) {
      widgetRefreshState = { busy: false, status: 'PC offline e token VM ausente.', preview: widgetRefreshState.preview }
    } else {
      try {
        const vmRes = await fetch(`${DEFAULT_VM_RELAY_HTTP_URL}/v1/widget/snapshot`, {
          headers: { authorization: `Bearer ${vmToken}` },
          signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(12000) : undefined,
        })
        if (!vmRes.ok) throw new Error(`HTTP ${vmRes.status}`)
        const snap = await vmRes.json()
        const preview = [snap?.card_header, snap?.card_calendar, snap?.card_chats].filter(Boolean).join('\n')
        widgetRefreshState = {
          busy: false,
          status: 'Snapshot carregado da DigitalOcean (PC offline).',
          preview,
        }
        setText('phoneStatus', widgetRefreshState.status)
      } catch (vmErr: any) {
        widgetRefreshState = {
          busy: false,
          status: `Falha ao atualizar widget: ${String(vmErr?.message || vmErr || 'erro').slice(0, 80)}`,
          preview: widgetRefreshState.preview,
        }
      }
    }
  }
  renderMobileSystem()
}
let mobileCockpitRoute: MobileCockpitRoute = 'root'
let mobileSummaryPeriod: 'day' | 'week' = 'day'
let mobileSummaryProjectIndex = 0
let mobileSummaryTopicIndex = 0
let mobileWorkoutCode = ''
let mobileServiceId = ''
let mobileTypedResults: any[] = []
type SummaryHealth = 'ok' | 'no_data' | 'stale' | 'ingestion_error' | 'summary_error' | 'connection_error' | 'loading'
let mobileSummaryHealth: SummaryHealth = 'loading'
let mobileSummaryDetail = ''
let mobileSummaryFetchedAt = 0
let mobileSummaryFreshness: any = null
let mobileTypedSearchState: 'idle' | 'searching' | 'error' = 'idle'
const mobileRefreshGeneration: Record<'today' | 'sumexamples' | 'workouts' | 'system', number> = {
  today: 0,
  sumexamples: 0,
  workouts: 0,
  system: 0,
}

function mobileLanguage() {
  return String(readLocalSetting('evenBrainPresentationLanguage') || 'en')
}

function mobileCacheRead(domain: 'today' | 'sumexamples' | 'workouts' | 'system') {
  return readCacheDomain<any>(localStorage, phoneProfileSelected, mobileLanguage(), domain)
}

function loadMobileCache() {
  mobileToday = mobileCacheRead('today').data
  mobileSumexamples = mobileCacheRead('sumexamples').data
  mobileWorkoutPlan = mobileCacheRead('workouts').data
  mobileSystemHealth = mobileCacheRead('system').data
  renderMobileProducts()
}

function mobileFreshness(domain: 'today' | 'sumexamples' | 'workouts' | 'system') {
  return cacheFreshnessLabel(mobileCacheRead(domain))
}

function meetingRelativeLabel(meeting: any) {
  if (!meeting) return ''
  if (meeting.relative || meeting.freshness) return String(meeting.relative || meeting.freshness)
  const stamp = new Date(`${meeting.date || ''}T${meeting.startTime || meeting.start_time || '00:00'}:00`).getTime()
  if (!Number.isFinite(stamp)) return ''
  const minutes = Math.round((stamp - Date.now()) / 60000)
  if (minutes > 0 && minutes < 120) return `in ${minutes} min`
  return meeting.date ? String(meeting.date) : ''
}

function mobileMeetingDayLabel(meeting: any) {
  const date = String(meeting?.date || '')
  const today = String(mobileToday?.dateKey || '')
  if (!date) return meetingRelativeLabel(meeting) || 'Upcoming'
  if (date === today) return 'Today'
  if (today) {
    const stamp = new Date(`${today}T12:00:00Z`).getTime()
    const tomorrow = Number.isFinite(stamp) ? new Date(stamp + 86400000).toISOString().slice(0, 10) : ''
    if (date === tomorrow) return 'Tomorrow'
  }
  return date
}

function mobileAgendaItems() {
  const todayItems = Array.isArray(mobileToday?.meetingsToday?.items)
    ? mobileToday.meetingsToday.items
    : (Array.isArray(mobileToday?.meetings) ? mobileToday.meetings : calendarEvents)
  const next = mobileToday?.nextMeeting
  if (next?.date && mobileToday?.dateKey && next.date !== mobileToday.dateKey) return [next]
  return todayItems.length ? todayItems : (next ? [next] : [])
}

function meetingStartLabel(meeting: any) {
  return String(meeting?.startTime || meeting?.start_time || meeting?.time || '--:--')
}

function meetingParticipantCount(meeting: any) {
  const count = meeting?.attendeeCount ?? meeting?.participants_count
  return count == null ? '' : `${Number(count)} participants`
}

function meetingDetailFile(meeting: any) {
  return String(meeting?.file || meeting?.raw?.file || meeting?.raw?.transcript_file || '')
}

function relativeSince(iso: string) {
  const at = Date.parse(String(iso || ''))
  if (!Number.isFinite(at)) return 'never'
  const minutes = Math.round((Date.now() - at) / 60000)
  if (minutes < 2) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 36) return `${hours} h ago`
  return `${Math.round(hours / 24)} days ago`
}

// One sentence per state, phrased as what the user should do about it.
// How many conversations in the period still have no asked/answered/considerations
// block. A conversation is captured the moment it is written; its digest is
// produced by a later (possibly LLM-backed) pass. Those are different failures
// and the user needs to be able to tell "nothing happened today" from "the
// summariser has not caught up yet".
function summaryDigestPending() {
  let pending = 0
  let total = 0
  for (const period of ['day', 'week'] as const) {
    const coverage = mobileSumexamples?.[period]?.digest_coverage
    if (!coverage) continue
    pending = Math.max(pending, Number(coverage.pending || 0))
    total = Math.max(total, Number(coverage.total || 0))
  }
  return { pending, total }
}

function summaryStatusLine() {
  const captured = mobileSummaryFreshness?.lastCaptureAt
  switch (mobileSummaryHealth) {
    case 'ok': {
      const { pending, total } = summaryDigestPending()
      if (!pending) return ''
      return pending === total
        ? 'Conversations captured — summaries still being written.'
        : `${pending} of ${total} conversations still being summarised.`
    }
    case 'loading': return 'Loading summaries…'
    case 'no_data': return 'No AI conversations captured yet — nothing to summarise.'
    case 'stale': return `Summary outdated · last capture ${relativeSince(captured)}`
    case 'ingestion_error': return `Ingestion problem — ChatGPT/Claude capture is not writing notes${mobileSummaryDetail ? ` (${mobileSummaryDetail})` : ''}`
    case 'summary_error': return `Summary generation failed${mobileSummaryDetail ? ` — ${mobileSummaryDetail}` : ''}`
    case 'connection_error': return `Cannot reach Even Brain${mobileSummaryFetchedAt ? ` · last good data ${relativeSince(new Date(mobileSummaryFetchedAt).toISOString())}` : ''}`
    default: return ''
  }
}

function summaryStatusMarkup() {
  const line = summaryStatusLine()
  if (!line) return ''
  const tone = ['ingestion_error', 'summary_error', 'connection_error'].includes(mobileSummaryHealth) ? 'product-error' : 'product-muted'
  return `<div class="${tone}">${escapeHtml(line)}</div>`
}

function summaryChips(summary: any) {
  const projects = Array.isArray(summary?.projects) ? summary.projects : []
  return projects.slice(0, 4).map((project: any) =>
    `<span class="summary-chip">${escapeHtml(project.project || project.name || 'Other')} ${Number(project.count || project.conversations?.length || 0)}</span>`,
  ).join('')
}

// The canonical per-conversation digest: what was asked, what came back, and
// what to keep in mind. EB-Web has rendered these three since the digest
// pipeline shipped; EB-Mobile read `topic.summary` and `topic.shortAnswer`,
// neither of which is a field the summary payload has ever carried, so it fell
// through to the first question every time. See SUMMARY_WEB_REFERENCE.md.
function summaryDigest(topic: any) {
  const digest = topic?.digest && typeof topic.digest === 'object' ? topic.digest : {}
  // Digest v2 (2026-10-03): every question with its own answer. A v1 digest
  // has no `exchanges`, so the single asked/answered pair is shown instead.
  const exchanges = Array.isArray(digest.exchanges)
    ? digest.exchanges
      .filter((e: any) => e && (e.question || e.answer))
      .map((e: any) => ({ question: String(e.question || ''), answer: String(e.answer || '') }))
    : []
  return {
    asked: String(digest.asked || topic?.firstQuestion || topic?.question || ''),
    answered: String(digest.answered || ''),
    summary: String(digest.summary || ''),
    exchanges,
    considerations: Array.isArray(digest.considerations) ? digest.considerations.filter(Boolean) : [],
    mode: String(digest.mode || ''),
  }
}

// One line under a topic in the list. Preferring the answer over the question
// is the whole point: the list is for deciding what to re-read, and every row
// used to open with the question, which is the part the user already knows.
function summaryRowSubtitle(topic: any) {
  const digest = summaryDigest(topic)
  if (digest.exchanges.length > 1) return `${digest.exchanges.length} questions · ${digest.summary || digest.exchanges[0].answer}`
  if (digest.answered) return digest.answered
  if (digest.asked) return digest.asked
  return String(topic?.provider || 'Summary pending')
}

function summaryTopicMarkup(topic: any) {
  const digest = summaryDigest(topic)
  const meta = [
    topic?.provider ? `Source: ${topic.provider}` : '',
    topic?.message_count ? `${Number(topic.message_count)} messages` : '',
    topic?.time || '',
    digest.mode === 'extractive' ? 'offline summary' : '',
  ].filter(Boolean).join(' · ')

  if (!digest.asked && !digest.answered) {
    // Captured but not yet digested. Saying which is the difference between a
    // pipeline the user can wait for and one they assume is broken.
    return `<div class="answer-block"><div class="product-section-label">Summary pending</div>This conversation is captured but has not been summarised yet. It will fill in on the next summary run.${meta ? `<div class="product-muted">${escapeHtml(meta)}</div>` : ''}</div>`
  }

  const section = (label: string, body: string) => body
    ? `<div class="product-section-label" style="margin-top:18px">${escapeHtml(label)}</div>${escapeHtml(body)}`
    : ''
  const considerations = digest.considerations.length
    ? `<div class="product-section-label" style="margin-top:18px">Considerations</div><ul class="summary-considerations">${digest.considerations.map((item: any) => `<li>${escapeHtml(String(item))}</li>`).join('')}</ul>`
    : ''

  const metaLine = meta ? `<div class="product-muted" style="margin-top:18px">${escapeHtml(meta)}</div>` : ''
  if (digest.exchanges.length) {
    const many = digest.exchanges.length > 1
    const overview = many && digest.summary ? `${section('In short', digest.summary)}` : ''
    const pairs = digest.exchanges.map((e: any, index: number) =>
      `${section(many ? `Question ${index + 1} of ${digest.exchanges.length}` : 'Asked', e.question || '—')}${section('Answer', e.answer)}`,
    ).join('')
    return `<div class="answer-block">${overview}${pairs}${considerations}${metaLine}</div>`
  }
  return `<div class="answer-block"><div class="product-section-label">Asked</div>${escapeHtml(digest.asked || '—')}${section('Answer', digest.answered)}${considerations}${metaLine}</div>`
}

function mobileHeader(kicker: string, title: string, freshness = '') {
  return `<div class="product-heading"><div><div class="product-kicker">${escapeHtml(kicker)}</div><h2>${escapeHtml(title)}</h2></div>${freshness ? `<div class="product-freshness">${escapeHtml(freshness)}</div>` : ''}</div>`
}

// Anything degraded, on the screen the user actually opens.
//
// A revoked Groq API key sat in the SecretStore for weeks. Every transcription
// tried it, got 401 and fell back, and the only trace was a line in a log file.
// The System screen had the truth one tap away and nobody taps System when
// nothing looks wrong — so the Cockpit now says when something is.
//
// Deliberately quiet when healthy: a banner that is always there is furniture,
// and the next real problem hides behind it. "unknown" is not shown either,
// because a provider we could not reach is missing information, not a fault.
function healthAlertMarkup() {
  const attention = Array.isArray(mobileSystemHealth?.attention) ? mobileSystemHealth.attention : []
  if (!attention.length) return ''
  const named = attention
    .map((service: any) => String(service.label || service.id || '').trim())
    .filter(Boolean)
  if (!named.length) return ''
  const headline = named.length === 1
    ? `${named[0]} needs attention`
    : `${named.length} services need attention`
  // The detail of the first one is usually the actionable sentence
  // ("Groq rejected the API key"), so it is worth the second line.
  const detail = String(attention[0]?.lastError || attention[0]?.detail || '').trim()
  return `<button class="health-banner" data-goto="mobile-system" type="button">`
    + `<span class="health-banner-title">⚠ ${escapeHtml(headline)}</span>`
    + (detail ? `<span class="health-banner-detail">${escapeHtml(detail)}</span>` : '')
    + `<span class="health-banner-more">${escapeHtml(named.join(' · '))} › System</span>`
    + `</button>`
}

function todoMarkup() {
  const board = mobileToday?.board
  if (!board) return ''
  const day = (item: any) => !item.date ? '' : item.date < board.date ? 'Late' : item.date === board.date ? 'Today' : String(item.date).split('-').reverse().slice(0, 2).join('/')
  const row = (item: any, buttons: string[][]) => `<div class="product-row" style="display:block"><span class="product-row-title">${escapeHtml(item.title)}</span><span class="product-row-sub">${escapeHtml([day(item), item.kind === 'reminder' ? 'Reminder' : '', item.description].filter(Boolean).join(' · ').slice(0, 180))}</span><div class="product-actions" style="margin-top:8px">${buttons.map(([decision, label]) => `<button data-todo="${escapeHtml(item.id)}" data-todo-decision="${decision}" type="button">${label}</button>`).join('')}</div></div>`
  const due = (board.actions || []).filter((item: any) => ['overdue', 'today'].includes(item.when)).slice(0, 6)
  const suggestions = (board.suggestions || []).slice(0, 6)
  if (!due.length && !suggestions.length) return ''
  return (due.length ? `<div class="product-section"><div class="product-section-label">To do today</div>${due.map((item: any) => row(item, [['complete', 'Done'], ['tomorrow', 'Tomorrow']])).join('')}</div>` : '')
    + (suggestions.length ? `<div class="product-section"><div class="product-section-label">Suggested from your conversations</div>${suggestions.map((item: any) => row(item, [['accept', 'Accept'], ['done', 'Already done'], ['ignore', 'Ignore']])).join('')}</div>` : '')
}

function renderMobileCockpit() {
  const host = document.getElementById('mobileCockpit')
  if (!host) return
  const next = mobileToday?.nextMeeting || null
  const agendaItems = mobileAgendaItems()
  const agendaDay = agendaItems[0] ? mobileMeetingDayLabel(agendaItems[0]) : 'Upcoming'
  const agendaTitle = ['Today', 'Tomorrow'].includes(agendaDay) ? `${agendaDay}'s meetings` : `Meetings · ${agendaDay}`
  const day = mobileSumexamples?.day || null
  const week = mobileSumexamples?.week || null
  const rec = mobileMeetingState?.active ? `<div class="recording-banner">● Mobile meeting ${escapeHtml(mobileMeetingState.active.status || 'live')}. It continues while you navigate.</div>` : ''
  // Shown on every Cockpit route, above the content, so a degraded service
  // is visible wherever the user happens to be.
  const alertBanner = healthAlertMarkup()

  if (mobileCockpitRoute === 'meetings') {
    host.innerHTML = `${mobileHeader('Overview', agendaTitle, mobileFreshness('today'))}${rec}${alertBanner}<div class="product-section">${agendaItems.length ? agendaItems.map((meeting: any, index: number) => `
      <button class="product-row" data-mobile-meeting="${index}" type="button"><span class="product-row-main"><span class="product-row-title">${escapeHtml(meetingStartLabel(meeting))} · ${escapeHtml(meeting.title || 'Untitled meeting')}</span><span class="product-row-sub">${escapeHtml([meeting.durationLabel || meeting.duration_label, meetingParticipantCount(meeting)].filter(Boolean).join(' · '))}</span></span><span class="product-row-value">›</span></button>`).join('') : '<div class="product-empty">No upcoming meetings.</div>'}</div><div class="product-actions"><button data-mobile-cockpit-back type="button">Back to Overview</button></div>`
  } else if (mobileCockpitRoute === 'daily' || mobileCockpitRoute === 'weekly') {
    const period = mobileCockpitRoute === 'weekly' ? 'week' : 'day'
    const summary = mobileSumexamples?.[period]
    const projects = Array.isArray(summary?.projects) ? summary.projects : []
    host.innerHTML = `${mobileHeader('Overview', period === 'week' ? 'Weekly summary' : 'Daily summary', mobileFreshness('sumexamples'))}${rec}${alertBanner}<div class="hero-block"><div class="hero-time">${Number(summary?.total || 0)}</div><div class="hero-title">conversations</div><div class="summary-chips">${summaryChips(summary)}</div></div><div class="product-section"><div class="product-section-label">Projects & topics</div>${summaryStatusMarkup()}${mobileSummaryFreshness?.lastCaptureAt ? `<div class="product-muted">Last capture ${escapeHtml(relativeSince(mobileSummaryFreshness.lastCaptureAt))} · timezone ${escapeHtml(String(mobileSummaryFreshness.timezone || 'Europe/Paris'))}</div>` : ''}${projects.length ? projects.map((project: any, index: number) => `<button class="product-row" data-mobile-summary-project="${period}:${index}" type="button"><span class="product-row-main"><span class="product-row-title">${escapeHtml(project.project || project.name || 'Other')}</span><span class="product-row-sub">${Number(project.count || project.conversations?.length || 0)} topics</span></span><span class="product-row-value">›</span></button>`).join('') : `<div class="product-empty">${escapeHtml(mobileSummaryHealth === 'ok' || mobileSummaryHealth === 'no_data' ? 'No conversations in this period.' : summaryStatusLine() || 'Summary not available yet.')}</div>`}</div><div class="product-actions"><button data-mobile-cockpit-back type="button">Back to Overview</button></div>`
  } else if (mobileCockpitRoute === 'summary-project') {
    const projects = Array.isArray(mobileSumexamples?.[mobileSummaryPeriod]?.projects) ? mobileSumexamples[mobileSummaryPeriod].projects : []
    const project = projects[mobileSummaryProjectIndex] || {}
    const topics = Array.isArray(project.conversations) ? project.conversations : (Array.isArray(project.topics) ? project.topics : [])
    host.innerHTML = `${mobileHeader(mobileSummaryPeriod === 'week' ? 'Weekly summary' : 'Daily summary', project.project || project.name || 'Topics')}<div class="product-section">${topics.length ? topics.map((topic: any, index: number) => `<button class="product-row" data-mobile-summary-topic="${index}" type="button"><span class="product-row-main"><span class="product-row-title">${escapeHtml(topic.title || topic.name || 'Topic')}</span><span class="product-row-sub">${escapeHtml(summaryRowSubtitle(topic))}</span></span><span class="product-row-value">›</span></button>`).join('') : '<div class="product-empty">No topics in this group.</div>'}</div><div class="product-actions"><button data-mobile-summary-parent type="button">Back to summary</button></div>`
  } else if (mobileCockpitRoute === 'summary-topic') {
    const project = mobileSumexamples?.[mobileSummaryPeriod]?.projects?.[mobileSummaryProjectIndex] || {}
    const topics = Array.isArray(project.conversations) ? project.conversations : (Array.isArray(project.topics) ? project.topics : [])
    const topic = topics[mobileSummaryTopicIndex] || {}
    host.innerHTML = `${mobileHeader(project.project || project.name || 'Summary', topic.title || topic.name || 'Topic')}${summaryTopicMarkup(topic)}<div class="product-actions"><button data-mobile-summary-project-back type="button">Back to topics</button></div>`
  } else {
    host.innerHTML = `${mobileHeader('Even Brain', 'Overview', mobileFreshness('today'))}${rec}${alertBanner}<div class="hero-block"><div class="product-section-label">Next meeting · ${escapeHtml(next ? mobileMeetingDayLabel(next) : 'Upcoming')}</div>${next ? `<div class="hero-time">${escapeHtml(meetingStartLabel(next))}</div><div class="hero-title">${escapeHtml(next.title || 'Untitled meeting')}</div><div class="hero-meta">${escapeHtml([meetingRelativeLabel(next), next.durationLabel || next.duration_label, meetingParticipantCount(next)].filter(Boolean).join(' · '))}</div><button class="product-link" data-mobile-cockpit="meetings" type="button">View ${escapeHtml(mobileMeetingDayLabel(next).toLowerCase())}’s meetings →</button>` : '<div class="hero-title">No upcoming meetings</div>'}</div>${todoMarkup()}<div class="product-section"><div class="product-section-label">Today</div>${summaryStatusMarkup()}<button class="product-row" data-mobile-cockpit="daily" type="button"><span class="product-row-main"><span class="product-row-title">Daily summary</span><span class="product-row-sub">${Number(day?.total || 0)} conversations</span><span class="summary-chips">${summaryChips(day)}</span></span><span class="product-row-value">›</span></button></div><div class="product-section"><div class="product-section-label">This week</div>${summaryStatusMarkup()}<button class="product-row" data-mobile-cockpit="weekly" type="button"><span class="product-row-main"><span class="product-row-title">Weekly summary</span><span class="product-row-sub">${Number(week?.total || 0)} conversations</span><span class="summary-chips">${summaryChips(week)}</span></span><span class="product-row-value">›</span></button></div><div class="product-actions"><button data-goto="mobile-meetings" type="button">Open Mobile Meetings</button></div>`
  }
}

function phoneSearchStage() {
  if (lastSearchOrigin === 'starting') return 'starting'
  if (lastSearchOrigin === 'stopping') return 'stopping'
  if (voiceSearchListening) return 'listening'
  if (pendingVoiceSearch) return 'processing'
  if (lastSearchAnswer) return 'answer'
  return 'idle'
}

function searchSourceLabel(value: string) {
  const labels: Record<string, string> = {
    person: 'Pessoas no Vault', workout: 'Treinos', calendar: 'Calendario', meeting: 'Reuniao atual',
    work: 'Trabalho/Jira/Confluence', memory: 'Memoria', vault: 'Obsidian/Vault', notebooklm: 'NotebookLM',
    ai: 'IA geral (fallback)', none: 'Nenhuma fonte confiavel', error: 'Erro', voice: 'Audio dos G2',
  }
  return labels[String(value || '').toLowerCase()] || String(value || 'desconhecida')
}

let mobileTypedQuery = ''


// "You asked something like this before." Shown next to the new answer, where
// it can actually change what the user does with it.
function relatedAsksMarkup() {
  if (!lastSearchRelated.length) return ''
  const rows = lastSearchRelated.map((item: any) => {
    const when = item.at ? new Date(item.at).toLocaleDateString() : ''
    const times = Number(item.askedCount || 1) > 1 ? ` · asked ${Number(item.askedCount)}×` : ''
    return `<div class="product-row"><span class="product-row-main"><span class="product-row-title">${escapeHtml(String(item.question || ''))}</span><span class="product-row-sub">${escapeHtml(String(item.answer || ''))}</span></span><span class="product-row-value">${escapeHtml(when + times)}</span></div>`
  }).join('')
  return `<div class="product-section"><div class="product-section-label">You asked this before</div>${rows}</div>`
}

// Everything ever asked through Search, newest first.
let mobileSearchHistory: any[] = []
function searchHistoryMarkup() {
  if (!mobileSearchHistory.length) return ''
  const rows = mobileSearchHistory.slice(0, 25).map((item: any) => {
    const when = item.at ? new Date(item.at).toLocaleDateString() : ''
    return `<div class="product-row"><span class="product-row-main"><span class="product-row-title">${escapeHtml(String(item.question || ''))}</span><span class="product-row-sub">${escapeHtml(String(item.shortAnswer || item.answer || ''))}</span></span><span class="product-row-value">${escapeHtml(when)}</span></div>`
  }).join('')
  return `<div class="product-section"><div class="product-section-label">Search history · ${mobileSearchHistory.length}</div>${rows}</div>`
}

async function refreshSearchHistory() {
  try {
    const data = await api('/v1/search/history?limit=25')
    mobileSearchHistory = Array.isArray(data?.entries) ? data.entries : []
  } catch { /* history is a convenience; Search works without it */ }
}

function renderMobileSearch() {
  const host = document.getElementById('mobileSearch')
  if (!host) return
  // Never rebuild the panel out from under the box the user is typing into.
  const typing = (document.activeElement as HTMLElement | null)?.id === 'mobileTypedSearch' && host.contains(document.activeElement)
  if (typing) {
    mobileTypedQuery = (document.activeElement as HTMLInputElement).value
    return
  }
  const stage = phoneSearchStage()
  const label = stage === 'starting' ? 'Starting…' : (stage === 'stopping' ? 'Stopping…' : (stage === 'listening' ? 'Listening' : (stage === 'processing' ? 'Processing' : (stage === 'answer' ? 'Ask again' : 'Tap to speak'))))
  const help = stage === 'starting' ? 'Opening the G2 microphone.' : (stage === 'stopping' ? 'Closing the microphone before search begins.' : (stage === 'listening' ? 'Speak now. Tap again when done.' : (stage === 'processing' ? 'Transcribing and searching…' : 'Microphone is off until you tap.')))
  const voiceBusy = stage === 'starting' || stage === 'stopping' || stage === 'processing'
  const audioStatus = voiceSearchDiagnostics
    ? `${Math.round(Number(voiceSearchDiagnostics.bytes || 0) / 1024)} KB · ${Number(voiceSearchDiagnostics.durationMs || 0) / 1000}s · ganho ${Number(voiceSearchDiagnostics.gainApplied || 1)}x · idioma ${voiceSearchDiagnostics.sttLanguage || 'auto'}`
    : voiceSearchPackets
    ? `${voiceSearchPackets} pacotes · ${Math.round(voiceSearchBytes / 1024)} KB · nivel ${Math.round(voiceSearchPeakLevel * 100)}%`
    : 'Nenhum pacote recebido nesta pesquisa.'
  // While the microphone is open the live words take the slot; once the query
  // is finalised the normalized question replaces them. Never both at once.
  const live = voiceSearchPartial && (stage === 'listening' || stage === 'starting' || stage === 'stopping')
    ? `<div class="product-section"><div class="product-section-label">Ouvindo você agora</div><div class="answer-block live-query">${escapeHtml(voiceSearchPartial)}<span class="live-caret">▌</span></div></div>`
    : ''
  const understood = !live && lastSearchQuestion ? `<div class="product-section"><div class="product-section-label">Pergunta final</div><div class="answer-block">${escapeHtml(lastSearchQuestion)}</div></div>` : ''
  const usedSource = lastSearchSourceType ? `<div class="product-muted">Fonte que respondeu: ${escapeHtml(searchSourceLabel(lastSearchSourceType))}</div>` : ''
  host.innerHTML = `${mobileHeader('Even Brain', 'Search')}<div class="voice-panel"><button class="voice-button ${stage === 'listening' ? 'listening' : ''}" id="mobileVoiceButton" type="button" ${voiceBusy ? 'disabled' : ''}>${escapeHtml(label)}</button><div class="voice-state">${escapeHtml(stage)}</div><div class="product-muted">${escapeHtml(help)}</div><div class="product-muted">Audio G2: ${escapeHtml(audioStatus)}</div></div><div class="typed-search"><input id="mobileTypedSearch" type="search" autocomplete="off" placeholder="Type a question or search term" value="${escapeHtml(mobileTypedQuery)}"><button id="mobileTypedSearchButton" type="button">Search</button></div>${live}${understood}${lastSearchAnswer ? `<div class="product-section"><div class="product-section-label">Answer</div><div class="answer-block">${escapeHtml(lastSearchAnswer)}</div>${usedSource}${lastSearchSources.length ? `<div class="product-muted">${lastSearchSources.map((source: any) => escapeHtml(source.title || source.ref || '')).filter(Boolean).join(' · ')}</div>` : ''}</div>` : ''}${relatedAsksMarkup()}${searchHistoryMarkup()}<div class="product-section"><div class="product-section-label">Ordem da pesquisa</div>${SEARCH_SOURCE_ORDER.map((item) => `<div class="product-muted" style="margin:6px 0">${escapeHtml(item)}</div>`).join('')}</div>${mobileTypedSearchState === 'searching' ? '<div class="product-loading">Searching…</div>' : ''}${mobileTypedSearchState === 'error' ? '<div class="product-error">Search is unavailable. Try again.</div>' : ''}${mobileTypedResults.length ? `<div class="product-section"><div class="product-section-label">Results</div>${mobileTypedResults.map((row: any) => `<div class="product-row"><span class="product-row-main"><span class="product-row-title">${escapeHtml(row.title || 'Untitled')}</span><span class="product-row-sub">${escapeHtml(row.excerpt || '')}</span></span><span class="product-row-value">${escapeHtml(row.source || '')}</span></div>`).join('')}</div>` : ''}`
  document.getElementById('mobileVoiceButton')?.addEventListener('click', async () => {
    if (voiceSearchListening) await finishVoiceSearch(true)
    else await startVoiceSearch()
    renderMobileSearch()
  })
  document.getElementById('mobileTypedSearchButton')?.addEventListener('click', () => void runMobileTypedSearch())
  document.getElementById('mobileTypedSearch')?.addEventListener('input', (event) => {
    mobileTypedQuery = (event.target as HTMLInputElement).value
  })
  document.getElementById('mobileTypedSearch')?.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') void runMobileTypedSearch()
  })
}

async function runMobileTypedSearch() {
  const input = document.getElementById('mobileTypedSearch') as HTMLInputElement | null
  const query = String(input?.value ?? mobileTypedQuery).trim()
  mobileTypedQuery = query
  if (query.length < 2) return
  input?.blur()
  const generation = ++searchSequence
  mobileTypedSearchState = 'searching'
  mobileTypedResults = []
  renderMobileSearch()
  try {
    const data = await api('/v1/search/unified', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, source: 'all', limit: 12 }) })
    if (generation !== searchSequence) return
    mobileTypedResults = Array.isArray(data.results) ? data.results : []
    mobileTypedSearchState = 'idle'
  } catch {
    if (generation !== searchSequence) return
    mobileTypedSearchState = 'error'
  }
  renderMobileSearch()
}

function workoutPrescription(exercise: any) {
  return [exercise.sets != null ? `${exercise.sets} sets` : '', exercise.reps != null ? `${exercise.reps} reps` : '', exercise.rir != null ? `RIR ${exercise.rir}` : '', exercise.rest_seconds != null ? `${exercise.rest_seconds}s rest` : ''].filter(Boolean).join(' · ')
}

// Same exercise key as the glasses (display core), so a set marked on either
// surface is the same set on both.
function workoutExerciseId(exercise: any, index: number) {
  return String(g2DisplayCore.exerciseKey(exercise, index))
}

function workoutSetCount(exercise: any, index: number) {
  const done = workoutLog.setsDone(workoutExerciseId(exercise, index))
  if (!done) return ''
  return `${done}${Number(exercise.sets) > 0 ? `/${exercise.sets}` : ''}`
}

function workoutSetControls(workout: any, exercise: any, index: number) {
  const id = workoutExerciseId(exercise, index)
  const day = workoutLog.context()
  const sets = day.exercises[id]?.sets || []
  const lastSet = sets[sets.length - 1]
  const last = day.last[String(exercise.name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()]?.label
  const attrs = `data-workout-code="${escapeHtml(String(workout.code || workout.id || ''))}" data-exercise-id="${escapeHtml(id)}" data-exercise-index="${index}"`
  return `<span class="workout-sets">
    <button type="button" class="primary" data-set-done ${attrs}>+ Série</button>
    ${sets.length ? `<button type="button" class="ghost" data-set-undo ${attrs}>Desfazer</button>
    <input type="number" inputmode="decimal" min="0" step="0.5" placeholder="kg" value="${lastSet?.weightKg ?? ''}" data-set-kg ${attrs} aria-label="Carga da última série (kg)">
    <input type="number" inputmode="numeric" min="0" step="1" placeholder="reps" value="${lastSet?.reps ?? ''}" data-set-reps ${attrs} aria-label="Repetições da última série">` : ''}
    ${last ? `<span class="product-row-sub">Última vez: ${escapeHtml(last)}</span>` : ''}
  </span>`
}

function workoutRestBanner() {
  if (!workoutLog.restVisible()) return ''
  const left = workoutLog.restLeftSeconds() || 0
  const label = left > 0 ? `Descanso ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Descanso terminado — próxima série'
  return `<div class="recording-banner workout-rest">${label} <button type="button" class="ghost" data-rest-skip>Pular</button></div>`
}

function workoutExerciseFrom(target: HTMLElement) {
  const workouts = Array.isArray(mobileWorkoutPlan?.workouts) ? mobileWorkoutPlan.workouts : []
  const workout = workouts.find((item: any) => String(item.code || item.id || '') === target.dataset.workoutCode)
  const index = Number(target.dataset.exerciseIndex)
  const exercise = Array.isArray(workout?.exercises) ? workout.exercises[index] : null
  return exercise ? { workout, exercise, id: String(target.dataset.exerciseId || '') } : null
}

function renderMobileWorkout() {
  const host = document.getElementById('mobileWorkout')
  if (!host) return
  const workouts = Array.isArray(mobileWorkoutPlan?.workouts) ? mobileWorkoutPlan.workouts.slice(0, 12) : []
  const selected = workouts.find((workout: any) => String(workout.code || workout.id) === mobileWorkoutCode)
  if (selected) {
    const exercises = Array.isArray(selected.exercises) ? selected.exercises : []
    host.innerHTML = `${mobileHeader('My workouts', selected.name || selected.code || 'Workout', mobileFreshness('workouts'))}<div class="product-muted">${escapeHtml(selected.focus || '')}</div><div class="product-section"><div class="product-section-label">Exercises</div>${exercises.length ? exercises.map((exercise: any, index: number) => `<div class="product-row"><span class="workout-letter">${index + 1}</span><span class="product-row-main"><span class="product-row-title">${escapeHtml(exercise.name || 'Exercise')}</span><span class="product-row-sub">${escapeHtml([workoutPrescription(exercise), exercise.focus ? `Foco: ${exercise.focus}` : ''].filter(Boolean).join(' · ') || 'View only')}</span>${exercise.notes ? `<span class="product-row-sub">${escapeHtml(exercise.notes)}</span>` : ''}${workoutSetControls(selected, exercise, index)}</span><span class="product-row-value">${workoutSetCount(exercise, index)}</span></div>`).join('') : '<div class="product-empty">No exercises available.</div>'}</div>${workoutRestBanner()}<div class="product-actions"><button id="mobileWorkoutBack" type="button">All workouts</button><button id="mobileWorkoutAdvanced" class="ghost" type="button">Session controls</button></div>`
  } else {
    host.innerHTML = `${mobileHeader('Even Brain', 'My workouts', mobileFreshness('workouts'))}${workoutSession?.active ? `<div class="recording-banner">Active: ${escapeHtml(workoutSession.workout_name || 'Workout')} · ${escapeHtml(currentExerciseName || '')}</div>` : ''}<div class="product-section">${workouts.length ? workouts.map((workout: any, index: number) => `<button class="product-row workout-row" data-mobile-workout="${escapeHtml(workout.code || workout.id || '')}" type="button"><span class="workout-letter">${escapeHtml(workout.code || String(index + 1))}</span><span class="product-row-main"><span class="product-row-title">${escapeHtml(workout.name || workout.code || 'Workout')}</span><span class="product-row-sub">${escapeHtml(workout.focus || `${workout.exercises?.length || 0} exercises`)}</span></span><span class="product-row-value">›</span></button>`).join('') : '<div class="product-empty">Workouts are unavailable right now. No workout data was invented.</div>'}</div><div class="product-actions"><button id="mobileWorkoutAdvanced" class="ghost" type="button">Session controls</button></div>`
  }
}

let mobileRebuildState: { period: 'day' | 'week'; status: 'running' | 'done' | 'error'; detail: string } | null = null

async function rebuildSummary(period: 'day' | 'week') {
  mobileRebuildState = { period, status: 'running', detail: 'Rebuilding…' }
  renderMobileSystem()
  try {
    const data = await api(`/v1/mobile/sumexamples/rebuild?period=${period}`, { method: 'POST', signal: AbortSignal.timeout(30000) })
    mobileRebuildState = data?.ok === false
      ? { period, status: 'error', detail: String(data.error || 'rebuild failed') }
      : { period, status: 'done', detail: `${Number(data.total || 0)} conversations · ${escapeHtml(String(data.note || ''))}` }
  } catch (error: any) {
    mobileRebuildState = { period, status: 'error', detail: String(error?.message || error).slice(0, 200) }
  }
  renderMobileSystem()
  await refreshMobileProduct('meeting', true)
}

function diagnosticsMarkup() {
  const active = mobileMeetingState?.active
  const lifecycle = mobileMeetingState?.lifecycle || {}
  const fresh = mobileSummaryFreshness || {}
  const circuit = agentCircuit.snapshot()
  const row = (label: string, value: string, sub = '') =>
    `<div class="product-row"><span class="product-row-main"><span class="product-row-title">${escapeHtml(label)}</span>${sub ? `<span class="product-row-sub">${escapeHtml(sub)}</span>` : ''}</span><span class="product-row-value">${escapeHtml(value)}</span></div>`

  const meeting = active
    ? [
        row('State', String(active.phase || active.status || 'unknown'), `started ${new Date(active.startedAt).toLocaleTimeString()}`),
        row('Elapsed', mobileElapsed(liveElapsedMs(active))),
        row('STT', String(active.stt?.provider || 'waiting'), String(active.stt?.model || active.stt?.lastError || '')),
        row('Audio', mobileMeetingAudioError ? 'unavailable' : (mobileMeetingAudioConfirmed ? 'receiving' : 'waiting'), mobileMeetingAudioError || `${Number(active.audio?.packets || 0)} packets`),
        row('Watchdog', String(lifecycle.abandonReason || 'session healthy'), lifecycle.ownerStaleMs != null ? `last heartbeat ${Math.round(Number(lifecycle.ownerStaleMs) / 1000)}s ago` : 'no heartbeat recorded yet'),
        // "It cut what I said" has two possible answers — the microphone never
        // heard it, or the phone heard it and could not deliver it. Only this
        // row can tell them apart.
        // Assumed 16000 vs measured. A mismatch here explains transcripts that
        // are fluent but wrong, which no other diagnostic can distinguish from
        // a genuinely difficult recording.
        row('Sample rate',
          measuredSampleRate() ? `${measuredSampleRate()} Hz measured` : 'measuring…',
          measuredSampleRate() && Math.abs((measuredSampleRate() as number) - 16000) > 1600
            ? 'DOES NOT MATCH the 16000 Hz sent to STT — recognition will be wrong'
            : 'assumed 16000 Hz mono 16-bit'),
        row('Audio delivered',
          `${mobileMeetingPendingAudio.size} awaiting ack`,
          mobileAudioLoss.batches
            ? `dropped ~${Math.round(mobileAudioLoss.approxBytes / 32000)}s in ${mobileAudioLoss.batches} batch(es) — ${mobileAudioLoss.reason}`
            : 'no audio dropped this session'),
      ].join('')
    : row('State', 'Idle', `${Array.isArray(mobileMeetingState?.recent) ? mobileMeetingState.recent.length : 0} saved sessions`)

  const search = [
    row('State', phoneSearchStage()),
    row('Even Brain agent', circuit.state === 'closed' ? 'primary' : (circuit.state === 'half_open' ? 'recovering' : 'fallback to Even AI'), circuit.reason || ''),
    row('Last query', lastSearchQuestion || '—', lastSearchSourceType ? `answered by ${searchSourceLabel(lastSearchSourceType)}` : ''),
    row('Live query', voiceSearchPartial || '—', searchLocalError ? `last problem: ${searchLocalError}` : ''),
    // Per-stage, not one opaque total: a slow answer and a slow microphone are
    // different problems.
    row('Stage timings', Object.keys(searchLastTimings).length
      ? `first word ${searchLastTimings.micToFirstPartialMs} ms · transcript ${searchLastTimings.finalTranscriptMs} ms · search ${searchLastTimings.searchMs} ms`
      : 'no query yet'),
    // A non-zero count here means something upstream handed the UI a value that
    // is not text. It is the counter that would have caught "[object Object]".
    (() => {
      const safety = g2DisplayCore.displayTextDiagnostics()
      return row('Rejected non-text values', String(safety.rejected),
        safety.rejected ? `last: ${safety.lastReason} at ${safety.lastContext}` : 'nothing rejected')
    })(),
  ].join('')

  const sumexamples = [
    row('Status', mobileSummaryHealth, summaryStatusLine() || 'up to date'),
    row('Last ingestion', fresh.lastCaptureAt ? relativeSince(fresh.lastCaptureAt) : 'unknown', Object.entries(fresh.providers || {}).map(([name, item]: any) => `${name}: ${item.conversations} · ${item.lastCaptureAt ? relativeSince(item.lastCaptureAt) : 'never'}`).join(' | ')),
    row('Last daily note', fresh.lastDailyNote?.name || 'none', fresh.lastDailyNote?.at ? relativeSince(fresh.lastDailyNote.at) : ''),
    row('Last weekly note', fresh.lastWeeklyNote?.name || 'none', fresh.lastWeeklyNote?.at ? relativeSince(fresh.lastWeeklyNote.at) : ''),
    row('Next scheduled run', fresh.nextRun ? `${fresh.nextRun.date} ${fresh.nextRun.at}` : 'unknown', fresh.schedule ? `${fresh.schedule.task} · daily ${fresh.schedule.dailyAt} ${fresh.schedule.timezone}${fresh.nextRun?.includesWeekly ? ' · weekly included' : ` · weekly on ${fresh.schedule.weeklyOn}`}` : ''),
  ].join('')

  const g2 = [
    row('Current view', String(g2Route), `page ${activePage + 1}/${G2_PAGE_IDS.length}`),
    row('Transcript display', mobileMeetingTranscriptVisible ? 'ON' : 'OFF'),
    row('Answer Assistant layout', mobileMeetingDisplayMode === 'wide' ? 'Wide' : 'Focus'),
    row('Relay link', mobileMeetingConnection, mobileMeetingEngineAttached === false ? 'engine not attached' : ''),
  ].join('')

  const rebuild = mobileRebuildState
    ? `<div class="${mobileRebuildState.status === 'error' ? 'product-error' : 'product-muted'}">${escapeHtml(mobileRebuildState.period === 'week' ? 'Weekly' : 'Daily')} rebuild: ${escapeHtml(mobileRebuildState.status)} — ${mobileRebuildState.detail}</div>`
    : ''

  return `<div class="product-section"><div class="product-section-label">Diagnostics · Meeting</div>${meeting}</div>
<div class="product-section"><div class="product-section-label">Diagnostics · Search</div>${search}</div>
<div class="product-section"><div class="product-section-label">Diagnostics · Summaries</div>${sumexamples}${rebuild}<div class="product-actions"><button class="ghost" data-mobile-rebuild="day" type="button">Rebuild daily summary</button><button class="ghost" data-mobile-rebuild="week" type="button">Rebuild weekly summary</button></div></div>
<div class="product-section"><div class="product-section-label">Diagnostics · G2</div>${g2}</div>`
}

function renderMobileSystem() {
  const host = document.getElementById('mobileSystem')
  if (!host) return
  const services = Array.isArray(mobileSystemHealth?.services) ? mobileSystemHealth.services : []
  const selected = services.find((service: any) => String(service.id) === mobileServiceId)
  if (selected) {
    host.innerHTML = `${mobileHeader('System', selected.label || selected.id || 'Service', mobileFreshness('system'))}<div class="hero-block"><div class="hero-title">${escapeHtml(selected.state === 'connected' ? 'Connected' : (selected.state === 'attention' ? 'Needs attention' : 'Not configured'))}</div><div class="hero-meta">${escapeHtml(selected.detail || selected.freshness || 'Status unavailable')}</div></div><div class="product-section"><div class="product-row"><span class="product-row-main"><span class="product-row-title">Last successful sync</span><span class="product-row-sub">${escapeHtml(selected.freshness || selected.lastSuccessAt || 'Unknown')}</span></span></div>${selected.lastError ? `<div class="product-error">${escapeHtml(selected.lastError)}</div>` : '<div class="product-muted">No current errors.</div>'}</div><div class="product-actions"><button id="mobileSystemBack" type="button">Back to System</button></div>`
  } else {
    const overall = String(mobileSystemHealth?.status || 'unknown')
    const widgetPreviewHtml = widgetRefreshState.preview
      ? `<pre class="reader-mirror-body" style="min-height:auto;margin-top:8px">${escapeHtml(widgetRefreshState.preview)}</pre>`
      : ''
    host.innerHTML = `${mobileHeader('Even Brain', 'System', mobileFreshness('system'))}<div class="hero-block"><div class="product-section-label">Overall</div><div class="hero-title">${escapeHtml(overall === 'healthy' ? 'Healthy' : (overall === 'degraded' ? 'Needs attention' : (overall === 'offline' ? 'Offline' : 'Status unavailable')))}</div><div class="hero-meta">${Number(mobileSystemHealth?.attentionCount || 0)} services need attention</div></div><div class="panel"><div class="panel-title"><span class="panel-label">Widget do Dashboard G2</span></div><div class="product-muted">${escapeHtml(widgetRefreshState.status || 'Calendários, treino do dia e últimos chats (DigitalOcean 24/7).')}</div>${widgetPreviewHtml}<div class="product-actions" style="margin-top:10px"><button id="mobileRefreshWidget" class="primary" type="button" ${widgetRefreshState.busy ? 'disabled' : ''}>${widgetRefreshState.busy ? 'Atualizando...' : 'Atualizar Widget'}</button></div></div><div class="product-section">${services.length ? services.map((service: any) => `<button class="product-row system-row" data-mobile-service="${escapeHtml(service.id || '')}" type="button"><span class="status-dot ${escapeHtml(service.state || 'offline')}"></span><span class="product-row-main"><span class="product-row-title">${escapeHtml(service.label || service.id || 'Service')}</span><span class="product-row-sub">${escapeHtml(service.freshness || service.detail || 'Status unavailable')}</span></span><span class="product-row-value ${service.state === 'attention' ? 'warn' : ''}">${service.state === 'connected' ? 'Ready' : '›'}</span></button>`).join('') : '<div class="product-empty">System status is unavailable. The rest of the phone app remains usable.</div>'}</div>${diagnosticsMarkup()}<div class="product-actions"><button id="mobileSystemAdvanced" class="ghost" type="button">Settings & advanced</button></div>`
  }
}

function mobileElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function mobileEffectiveLanguage(active: any) {
  const manual = String(active?.language || 'auto')
  const detected = ['en', 'fr', 'pt-BR'].includes(String(active?.detectedLanguage || '')) ? String(active.detectedLanguage) : ''
  if (manual === 'auto') return detected ? `AUTO · ${detected.toUpperCase()}` : 'AUTO'
  return ['en', 'fr', 'pt-BR'].includes(manual) ? manual.toUpperCase() : 'AUTO'
}

function mobileCurrentHint(active: any) {
  const hint = active?.currentHint
  if (!hint?.answer) return null
  if (hint.expiresAt && Date.parse(hint.expiresAt) <= Date.now()) return null
  return hint
}

// Lifecycle commands are worth retrying; a Prep Note save or a display toggle
// is not -- replaying those after a reconnect would fight the user's newer
// choice. Only the two that stop capture are queued.
const RETRYABLE_MOBILE_COMMANDS = new Set(['pause', 'resume', 'finish'])
const mobileMeetingPendingCommands = new Map<string, { payload: Record<string, unknown>; attempts: number }>()

function flushMobileMeetingCommands() {
  if (!mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) return
  for (const [requestId, entry] of mobileMeetingPendingCommands) {
    entry.attempts += 1
    if (entry.attempts > 6) { mobileMeetingPendingCommands.delete(requestId); continue }
    try { mobileMeetingWs.send(JSON.stringify(entry.payload)) } catch { /* retried on the next tick */ }
  }
}

function sendMobileMeetingCommand(action: string, values: Record<string, unknown> = {}) {
  mobileMeetingRequestSequence += 1
  const requestId = `mm-${mobileMeetingRequestSequence}`
  const payload = { type: 'mobile_meeting_command', action, requestId, ...values }
  // Capture stops locally before the slow part, exactly as it does engine-side:
  // no late PCM can enter a paused or finished session even if the command
  // itself has to wait for the link to come back.
  if (action === 'pause' || action === 'finish') void suspendMobileMeetingAudio(action)
  if (RETRYABLE_MOBILE_COMMANDS.has(action)) mobileMeetingPendingCommands.set(requestId, { payload, attempts: 0 })
  if (!mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) {
    mobileMeetingConnection = 'offline'
    // A dropped command used to be invisible on the glasses: the user pressed
    // the button and nothing whatsoever happened.
    if (action !== 'start') {
      mobileMeetingCommandError = RETRYABLE_MOBILE_COMMANDS.has(action)
        ? `Mobile engine offline — ${action} will be delivered when it reconnects`
        : 'Mobile engine offline'
      showTransient(mobileMeetingCommandError, 'error', 5000)
    }
    renderMobileMeetings()
    renderOptimisticG2Page()
    return RETRYABLE_MOBILE_COMMANDS.has(action)
  }
  mobileMeetingWs.send(JSON.stringify(payload))
  return true
}

// Starting is the one command that must survive a cold or slow link: it is how
// the user gets into a meeting at all. It is held, retried on reconnect, and
// always visible on the glasses until it succeeds or truthfully fails.
function requestMobileMeetingStart(values: Record<string, unknown>) {
  mobileMeetingCommandError = ''
  // The relay accepts this phone whether or not the desktop agent is attached,
  // so a reachable link says nothing about a reachable engine. When the relay
  // has already told us there is none, say it now instead of holding the user
  // on a spinner for the full start timeout and then blaming the engine.
  if (mobileMeetingEngineAttached === false) {
    failMobileMeetingStart()
    return false
  }
  mobileMeetingStartPending = { language: 'auto', audioSource: 'g2-glasses', ...values }
  if (mobileMeetingStartTimer) clearTimeout(mobileMeetingStartTimer)
  mobileMeetingStartTimer = setTimeout(() => {
    if (!mobileMeetingStartPending) return
    mobileMeetingStartPending = null
    mobileMeetingCommandError = mobileMeetingConnection !== 'online' ? 'Mobile engine unreachable' : (mobileMeetingEngineAttached === false ? MOBILE_ENGINE_OFFLINE_MESSAGE : 'The mobile engine did not answer')
    renderMobileMeetings()
    renderOptimisticG2Page()
  }, MOBILE_MEETING_START_TIMEOUT_MS)
  renderMobileMeetings()
  renderOptimisticG2Page()
  if (!flushMobileMeetingStart()) connectMobileMeeting()
  return true
}

function flushMobileMeetingStart() {
  if (!mobileMeetingStartPending) return true
  if (!mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) return false
  // The request is kept until the engine reports an active session, so a
  // reconnect mid-flight retries instead of losing the meeting.
  sendMobileMeetingCommand('start', mobileMeetingStartPending)
  return true
}

const MOBILE_ENGINE_OFFLINE_MESSAGE = 'Mobile engine offline — start Even Brain on the desktop'

// onopen flushes a held start before the relay's first status frame arrives, so
// a start can already be in flight when we learn there is no engine behind the
// relay. Settling it here is what keeps the user off a spinner that can only
// end in the timeout.
function failMobileMeetingStart() {
  if (mobileMeetingStartTimer) clearTimeout(mobileMeetingStartTimer)
  mobileMeetingStartTimer = null
  mobileMeetingStartPending = null
  mobileMeetingCommandError = MOBILE_ENGINE_OFFLINE_MESSAGE
  renderMobileMeetings()
  renderOptimisticG2Page()
}

function cancelMobileMeetingStart() {
  if (mobileMeetingStartTimer) clearTimeout(mobileMeetingStartTimer)
  mobileMeetingStartTimer = null
  mobileMeetingStartPending = null
  mobileMeetingCommandError = ''
  renderMobileMeetings()
  renderOptimisticG2Page()
}

function settleMobileMeetingStart(state: any) {
  if (state?.active?.id) {
    const wasPending = Boolean(mobileMeetingStartPending)
    if (mobileMeetingStartTimer) clearTimeout(mobileMeetingStartTimer)
    mobileMeetingStartTimer = null
    mobileMeetingStartPending = null
    mobileMeetingCommandError = ''
    // Announced once, briefly, in the transient layer. It used to be the
    // permanent background text of the entire meeting.
    if (wasPending) transientStatus.push('COPILOT READY', 'ready', 4000)
  }
}

function mobileMeetingModeLabel(mode: string) {
  if (mode === 'interview') return 'Interview — Candidate'
  if (mode === 'interviewer') return 'Interview — Interviewer'
  return 'Normal Conversation'
}

// The engine's presentation state is the single source of truth for this, so
// both surfaces converge on one value. The monotonic version already in that
// protocol is what stops the two of them from echoing each other forever.
function setTranscriptVisible(visible: boolean, origin = 'iphone') {
  const next = Boolean(visible)
  if (next === mobileMeetingTranscriptVisible) return
  mobileMeetingTranscriptVisible = next
  writeLocalSetting(MOBILE_MEETING_TRANSCRIPT_KEY, next ? 'on' : 'off')
  sendMobilePresentation({ transcriptVisible: next }, origin)
  showTransient(next ? 'Transcript ON' : 'Transcript OFF', 'action', 2500)
  renderMobileMeetings()
  renderOptimisticG2Page()
}

function sendMobilePresentation(patch: Record<string, unknown>, origin = 'iphone') {
  const current = mobileMeetingState?.presentation || {}
  sendMobileMeetingCommand('presentation', {
    presentation: patch,
    version: Number(current.version || 0) + 1,
    origin,
    eventId: `${origin}-${Date.now()}-${mobileMeetingRequestSequence + 1}`,
  })
}

function prepLibraryMarkup(active: any) {
  const library = mobileMeetingState?.prepLibrary || {}
  const notes = Array.isArray(library.notes) ? library.notes : []
  const selected = library.selected || null
  const body = mobilePrepEditorDraft ?? active?.prepNotes ?? selected?.body ?? ''
  const title = mobilePrepTitleDraft ?? (selected?.title || active?.title || 'Meeting Prep Notes')
  return `<div class="product-section"><div class="product-section-label">Prep Notes library · ${notes.length} saved</div>${notes.length ? notes.map((note: any) => `<button class="product-row" data-mm-prep-select="${escapeHtml(note.id)}" type="button"><span class="product-row-main"><span class="product-row-title">${escapeHtml(note.title)}</span><span class="product-row-sub">v${Number(note.version || 1)} · ${Number(note.chars || 0).toLocaleString()} characters · saved ${escapeHtml(note.updatedAt ? new Date(note.updatedAt).toLocaleString() : '')}</span></span><span class="product-row-value">${note.selected ? '✓' : '›'}</span></button>`).join('') : '<div class="product-empty">No saved Prep Notes yet.</div>'}</div><div class="product-section"><label class="product-section-label" for="mobilePrepTitle">Title</label><input id="mobilePrepTitle" value="${escapeHtml(title)}" style="width:100%;box-sizing:border-box;padding:10px;background:#101614;color:#eef4f1;border:1px solid rgba(255,255,255,.14);border-radius:9px"><label class="product-section-label" for="mobileActivePrep">Editor · large paste supported</label><textarea id="mobileActivePrep" rows="16" style="width:100%;box-sizing:border-box;padding:10px;background:#101614;color:#eef4f1;border:1px solid rgba(255,255,255,.14);border-radius:9px">${escapeHtml(body)}</textarea><div class="product-muted">${String(body).length.toLocaleString()} / 500,000 characters · versioned, atomic save${selected?.updatedAt ? ` · last saved ${escapeHtml(new Date(selected.updatedAt).toLocaleString())}` : ''}</div></div><div class="product-actions"><button data-mm-action="save-prep-library" type="button">Save version</button><button class="ghost" data-mm-action="clear-prep-editor" type="button">Clear editor</button><button class="ghost" data-mm-view="${active ? 'home' : 'home'}" type="button">Cancel / Done</button></div>`
}

const MOBILE_MEETING_MODES = ['conversation', 'interview', 'interviewer'] as const
const MOBILE_MODE_HELP: Record<string, string> = {
  conversation: 'Grounded answers for this meeting, from your Prep Notes, Even Brain and the mobile transcript.',
  interview: 'A first-person answer you can say out loud, grounded in your Prep Notes. Never invented experience.',
  interviewer: 'The next question to ASK the candidate, built on their latest answer. Never an answer for them.',
}
const MOBILE_EVIDENCE_KINDS: Record<string, string> = { prep: 'PREP', transcript: 'MEETING', local: 'VAULT', web: 'WEB', model: 'MODEL', none: 'NO SOURCE' }

function mobileModeShortLabel(mode: string) {
  if (mode === 'interview') return 'Candidate'
  if (mode === 'interviewer') return 'Interviewer'
  return 'Conversation'
}

function mobileAnswerActionLabel(mode: string) {
  if (mode === 'interviewer') return 'Next question to ask'
  if (mode === 'interview') return 'Candidate answer'
  return 'Answer this meeting'
}

function mobileManualPrompt(mode: string) {
  if (mode === 'interviewer') return 'What did the candidate just say? (leave empty to use the latest transcript)'
  if (mode === 'interview') return 'Which interview question should I answer as you?'
  return 'What should Answer Assistant answer for this meeting?'
}

// Source chips make the routing visible: the user can see whether an answer
// came from their Prep Note, the meeting, the Vault, the web or only a model.
function mobileEvidenceChips(item: any) {
  const evidence = Array.isArray(item?.evidence) ? item.evidence : []
  if (!evidence.length) return ''
  const chips = evidence.slice(0, 4).map((chip: any) => {
    const kind = MOBILE_EVIDENCE_KINDS[String(chip?.kind || '')] || String(chip?.kind || 'SOURCE').toUpperCase()
    const score = Number(chip?.score || 0)
    return `<span class="summary-chip" title="${escapeHtml(String(chip?.detail || ''))}">${escapeHtml(kind)} · ${escapeHtml(String(chip?.label || ''))}${score ? ` · ${score.toFixed(2)}` : ''}</span>`
  })
  return `<div class="summary-chips">${chips.join('')}</div>`
}

function mobileWhyBlock(item: any) {
  const flags = [
    item?.ambiguous ? 'two Prep sections matched closely' : '',
    item?.timedOut ? 'source timed out' : '',
    item?.degraded && !item?.timedOut ? 'degraded answer' : '',
  ].filter(Boolean)
  return `<div class="product-muted"><strong>Why this answer</strong> · ${escapeHtml(String(item?.why || 'No explanation recorded.'))}<br>route ${escapeHtml(String(item?.route || 'unknown'))} · source ${escapeHtml(String(item?.sourceType || 'unknown'))} · ${Number(item?.latency?.totalMs || 0)} ms · ${escapeHtml(String(item?.language || 'auto').toUpperCase())}${flags.length ? ` · ${escapeHtml(flags.join(' · '))}` : ''}</div>`
}

function mobileAnswerCard(item: any, mode: string) {
  const interviewer = mode === 'interviewer'
  const candidate = mode === 'interview'
  const heading = interviewer
    ? `They said · ${String(item?.question || 'latest answer')}`
    : String(item?.question || 'Answer')
  const primaryLabel = interviewer ? 'Question to ask' : (candidate ? 'Say this' : 'Short answer')
  const pointsLabel = interviewer ? 'Listen for' : (candidate ? '3 supporting points' : '3 key points')
  const spokenLabel = interviewer ? 'Ask it out loud' : (candidate ? 'Full spoken answer' : 'Spoken answer')
  const detailsLabel = interviewer ? 'Why this question now' : (candidate ? 'If they dig deeper' : 'Details')
  const points = (Array.isArray(item?.keyPoints) ? item.keyPoints.slice(0, 3) : []).map((point: string) => `• ${escapeHtml(point)}`).join('<br>')
  return `<div class="product-row"><span class="product-row-main"><span class="product-row-title">${escapeHtml(heading)}</span><span class="product-row-sub"><strong>${primaryLabel}</strong><br>${escapeHtml(String(item?.shortAnswer || item?.answer || ''))}<br><br><strong>${pointsLabel}</strong><br>${points}<br><br><strong>${spokenLabel}</strong><br>${escapeHtml(String(item?.spokenAnswer || item?.answer || ''))}${item?.details ? `<br><br><strong>${detailsLabel}</strong><br>${escapeHtml(String(item.details))}` : ''}</span>${mobileEvidenceChips(item)}${mobileWhyBlock(item)}</span></div>`
}

function mobileModeSwitcher(active: any) {
  const current = MOBILE_MEETING_MODES.includes(active?.mode) ? String(active.mode) : 'conversation'
  const buttons = MOBILE_MEETING_MODES.map((mode) => `<button class="${mode === current ? '' : 'ghost'}" data-mm-mode="${mode}" type="button">${escapeHtml(mobileMeetingModeLabel(mode))}</button>`).join('')
  return `<div class="product-section"><div class="product-section-label">Mode · ${escapeHtml(mobileMeetingModeLabel(current))}</div><div class="product-muted">${escapeHtml(MOBILE_MODE_HELP[current])}</div><div class="product-actions">${buttons}</div></div>`
}

function renderMobileMeetings() {
  const host = document.getElementById('mobileMeetings')
  if (!host) return
  if (['mobileActivePrep', 'mobilePrepTitle'].includes((document.activeElement as HTMLElement | null)?.id || '') && host.contains(document.activeElement)) return
  const active = mobileMeetingState?.active
  const next = mobileToday?.nextMeeting
  const recent = Array.isArray(mobileMeetingState?.recent) ? mobileMeetingState.recent.slice(0, 5) : []
  const audioFresh = mobileMeetingAudioConfirmed && Date.now() - mobileMeetingLastPacketAt < 4500
  const connection = mobileMeetingConnection === 'online'
    ? (mobileMeetingEngineAttached === false
      ? 'Relay online · engine offline'
      : (active?.status === 'live'
        ? (mobileMeetingAudioError ? `Microphone unavailable: ${mobileMeetingAudioError}` : (audioFresh ? 'G2 audio live' : 'Waiting for G2 audio'))
        : 'Mobile engine online'))
    : (mobileMeetingConnection === 'connecting' ? 'Connecting…' : 'Mobile engine offline · audio gap')
  if (mobileMeetingDetail === 'prep' && !active) {
    host.innerHTML = `${mobileHeader('Even Brain', 'Prep Notes', connection)}${prepLibraryMarkup(null)}`
    return
  }
  if (!active && (mobileMeetingStartPending || mobileMeetingCommandError)) {
    const startingMode = String(mobileMeetingStartPending?.mode || mobileMeetingPreferredMode)
    const banner = mobileMeetingStartPending
      ? `<div class="recording-banner">● Starting ${escapeHtml(mobileMeetingModeLabel(startingMode))}… waiting for the mobile engine.</div>`
      : `<div class="product-error">Could not start: ${escapeHtml(mobileMeetingCommandError)}</div>`
    host.innerHTML = `${mobileHeader('Even Brain', 'Meetings', connection)}${banner}<div class="product-section"><div class="product-section-label">Mobile engine</div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Link</span><span class="product-row-sub">${escapeHtml(MOBILE_MEETING_WS_URL)}</span></span><span class="product-row-value">${escapeHtml(mobileMeetingConnection)}</span></div></div><div class="product-actions">${mobileMeetingStartPending ? '<button class="ghost" data-mm-action="cancel-start" type="button">Cancel</button>' : `<button data-mm-action="retry-start" type="button">Try again</button><button class="ghost" data-mm-action="dismiss-error" type="button">Dismiss</button>`}</div>`
    return
  }
  if (mobileMeetingDetail === 'start' && !active) {
    const selectedPrep = mobileMeetingState?.prepLibrary?.selected?.body || ''
    host.innerHTML = `${mobileHeader('Even Brain', 'Start mobile meeting', connection)}<div class="product-section"><label class="product-section-label" for="mobileMeetingTitle">Meeting title</label><input id="mobileMeetingTitle" value="${escapeHtml(next?.title || '')}" placeholder="Meeting title" style="width:100%;box-sizing:border-box;padding:11px;background:#101614;color:#eef4f1;border:1px solid rgba(255,255,255,.14);border-radius:9px"><label class="product-section-label" for="mobileMeetingLanguage">Language</label><select id="mobileMeetingLanguage" style="width:100%;padding:10px;background:#101614;color:#eef4f1;border:1px solid rgba(255,255,255,.14);border-radius:9px"><option value="auto">Automatic · EN/FR/PT-BR</option><option value="en">English</option><option value="fr">French</option><option value="pt-BR">Portuguese (Brazil)</option></select><label class="product-section-label" for="mobileMeetingMode">Mode</label><select id="mobileMeetingMode" style="width:100%;padding:10px;background:#101614;color:#eef4f1;border:1px solid rgba(255,255,255,.14);border-radius:9px"><option value="conversation">Normal Conversation</option><option value="interview">Interview — Candidate</option><option value="interviewer">Interview — Interviewer</option></select><label class="product-section-label" for="mobileMeetingPrep">Prep Notes · optional</label><textarea id="mobileMeetingPrep" rows="9" placeholder="Context, goals and examples" style="width:100%;box-sizing:border-box;padding:10px;background:#101614;color:#eef4f1;border:1px solid rgba(255,255,255,.14);border-radius:9px">${escapeHtml(selectedPrep)}</textarea><div class="product-muted">${String(selectedPrep).length.toLocaleString()} characters loaded from the selected note.</div></div><div class="product-actions"><button data-mm-action="start" type="button">Start mobile meeting</button><button class="ghost" data-mm-view="prep" type="button">Open Prep library</button><button class="ghost" data-mm-view="home" type="button">Cancel</button></div>`
    return
  }
  if (active) {
    const transcript = Array.isArray(active.transcript) ? active.transcript : []
    const answers = Array.isArray(active.copilotAnswers) ? active.copilotAnswers : []
    const hints = Array.isArray(active.interviewHints) ? active.interviewHints : []
    const currentHint = mobileCurrentHint(active)
    const nav = `<div class="product-actions"><button class="ghost" data-mm-view="home" type="button">G2 Display</button><button class="ghost" data-mm-view="transcript" type="button">Transcript</button><button class="ghost" data-mm-view="copilot" type="button">${escapeHtml(mobileModeShortLabel(active.mode))}</button><button class="ghost" data-mm-view="prep" type="button">Prep Notes</button><button class="ghost" data-mm-view="info" type="button">Info</button></div>`
    let content = ''
    if (mobileMeetingDetail === 'copilot') {
      const items = ['interview', 'interviewer'].includes(active.mode) ? hints : answers
      const empty = active.mode === 'interviewer'
        ? 'No follow-up questions yet. One appears automatically after the candidate gives a substantive answer.'
        : (active.mode === 'interview' ? 'No candidate answers yet. One appears automatically when a question is detected.' : 'No answers yet. One appears automatically when a question is detected.')
      content = `${mobileModeSwitcher(active)}<div class="product-section"><div class="product-section-label">${escapeHtml(mobileMeetingModeLabel(active.mode))} · ${items.length} in this session</div>${items.length ? items.map((item: any) => mobileAnswerCard(item, String(active.mode || 'conversation'))).join('') : `<div class="product-empty">${escapeHtml(empty)}</div>`}</div><div class="product-actions"><button data-mm-action="answer" type="button">${escapeHtml(mobileAnswerActionLabel(active.mode))}</button></div>`
    } else if (mobileMeetingDetail === 'prep') {
      content = prepLibraryMarkup(active)
    } else if (mobileMeetingDetail === 'info') {
      content = `<div class="product-section"><div class="product-row"><span class="product-row-main"><span class="product-row-title">Independent runtime</span><span class="product-row-sub">Mobile/G2 only · does not use HTTP meeting state</span></span><span class="product-row-value">Yes</span></div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Audio source</span><span class="product-row-sub">${escapeHtml(active.audio?.source || 'G2 glasses')}</span></span><span class="product-row-value">16 kHz</span></div><div class="product-row"><span class="product-row-main"><span class="product-row-title">STT</span><span class="product-row-sub">${escapeHtml([active.stt?.provider, active.stt?.model].filter(Boolean).join(' · ') || 'Waiting for speech')}</span></span></div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Language</span></span><span class="product-row-value">${escapeHtml(active.detectedLanguage || active.language)}</span></div></div>`
    } else if (mobileMeetingDetail === 'transcript') {
      content = `<div class="product-section"><div class="product-section-label">Mobile transcript ${mobileMeetingTranscriptVisible ? '' : '· hidden on G2'}</div>${transcript.length ? transcript.slice(-20).map((item: any) => `<div class="product-row"><span class="workout-letter">${mobileElapsed(item.elapsedMs)}</span><span class="product-row-main"><span class="product-row-title">${escapeHtml(item.text)}</span></span></div>`).join('') : '<div class="product-empty">Listening for the first final sentence…</div>'}${active.activePartial ? `<div class="product-muted">${escapeHtml(active.activePartial)}</div>` : ''}</div>`
    } else {
      const hintIntent = currentHint?.kind === 'interviewer_question' ? 'ASK THIS' : (currentHint?.kind === 'candidate_answer' ? 'SAY THIS' : 'ANSWER')
      const hintText = currentHint
        ? `<div class="answer-block"><strong>${hintIntent}</strong><br>${escapeHtml(currentHint.answer)}${Array.isArray(currentHint.keyPoints) && currentHint.keyPoints.length ? `<br><br>${currentHint.keyPoints.map((point: string) => `• ${escapeHtml(point)}`).join('<br>')}` : ''}</div><div class="product-muted">${escapeHtml(currentHint.category || 'COPILOT')} · ${escapeHtml(currentHint.manual ? 'manual' : 'automatic')} · ${escapeHtml(String(currentHint.sourceType || 'unknown'))} · stable until ${escapeHtml(new Date(currentHint.minVisibleUntil || currentHint.expiresAt).toLocaleTimeString())}${currentHint.why ? `<br>${escapeHtml(String(currentHint.why))}` : ''}</div>`
        : '<div class="product-empty">Listening in the background. A useful Answer Assistant hint will appear automatically.</div>'
      // A newer answer waits until the wearer has finished with this one.
      const waitingHint = currentHint && active.pendingHint?.answer ? active.pendingHint : null
      const waitingRow = waitingHint
        ? `<div class="product-row"><span class="product-row-main"><span class="product-row-title">Next: ${escapeHtml(String(waitingHint.question || waitingHint.answer))}</span><span class="product-row-sub">Appears when you finish speaking</span></span></div><div class="product-actions"><button class="ghost" data-mm-action="next-hint" type="button">Show now</button></div>`
        : ''
      content = `<div class="product-section"><div class="product-section-label">G2 DISPLAY</div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Mode</span><span class="product-row-sub">Focus is narrow and discreet; Wide shows more context.</span></span><span class="product-row-value">${escapeHtml(mobileMeetingDisplayMode === 'focus' ? 'Focus' : 'Wide')}</span></div><div class="product-actions"><button class="${mobileMeetingDisplayMode === 'focus' ? '' : 'ghost'}" data-mm-display-mode="focus" type="button">Focus</button><button class="${mobileMeetingDisplayMode === 'wide' ? '' : 'ghost'}" data-mm-display-mode="wide" type="button">Wide</button></div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Transcript display</span><span class="product-row-sub">Display only — speech recognition, saving and Answer Assistant keep running either way.</span></span><span class="product-row-value">${mobileMeetingTranscriptVisible ? 'ON' : 'OFF'}</span></div><div class="product-actions"><button class="${mobileMeetingTranscriptVisible ? '' : 'ghost'}" data-mm-transcript="on" type="button">Transcript ON</button><button class="${mobileMeetingTranscriptVisible ? 'ghost' : ''}" data-mm-transcript="off" type="button">Transcript OFF</button></div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Prep Notes</span></span><span class="product-row-value">${active.prepNotes ? 'Available' : 'Not set'}</span></div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Language</span></span><span class="product-row-value">${escapeHtml(mobileEffectiveLanguage(active))}</span></div><div class="product-row"><span class="product-row-main"><span class="product-row-title">Elapsed</span></span><span class="product-row-value">${mobileElapsed(active.elapsedMs)}</span></div></div><div class="product-section"><div class="product-section-label">Current hint</div>${hintText}${waitingRow}</div>${mobileModeSwitcher(active)}<div class="product-actions"><button data-mm-action="answer" type="button">${escapeHtml(mobileAnswerActionLabel(active.mode))}</button></div>`
    }
    host.innerHTML = `${mobileHeader('Meetings', active.title || 'Mobile meeting', connection)}<div class="recording-banner">● ${escapeHtml(String(active.phase || active.status || 'LISTENING'))} · ${mobileElapsed(active.elapsedMs)} · ${escapeHtml(mobileEffectiveLanguage(active))} · ${escapeHtml(mobileMeetingModeLabel(active.mode))}</div>${nav}${content}<div class="product-actions">${['PAUSED', 'PAUSING'].includes(active.phase) ? '<button data-mm-action="resume" type="button">Resume</button>' : '<button data-mm-action="pause" type="button">Pause</button>'}<button class="destructive" data-mm-action="finish" type="button">Save & Finish</button></div>`
    return
  }
  mobileMeetingDetail = 'home'
  host.innerHTML = `${mobileHeader('Even Brain', 'Meetings', connection)}<div class="hero-block"><div class="product-section-label">Current mobile meeting</div><div class="hero-title">No active meeting</div><div class="hero-meta">HTTP Meetings remains independent.</div><button class="product-link" data-mm-view="start" type="button">Start Meeting →</button></div><div class="product-actions"><button class="ghost" data-mm-view="prep" type="button">Prep Notes library</button></div><div class="product-section"><div class="product-section-label">Next meeting</div>${next ? `<button class="product-row" data-mm-view="start" type="button"><span class="product-row-main"><span class="product-row-title">${escapeHtml(meetingStartLabel(next))} · ${escapeHtml(next.title || 'Untitled meeting')}</span><span class="product-row-sub">${escapeHtml(mobileMeetingDayLabel(next))}</span></span><span class="product-row-value">Start ›</span></button>` : '<div class="product-empty">No upcoming meeting.</div>'}</div><div class="product-section"><div class="product-section-label">Recent mobile meetings</div>${recent.length ? recent.map((item: any) => `<div class="product-row"><span class="product-row-main"><span class="product-row-title">${escapeHtml(item.title || 'Meeting')}</span><span class="product-row-sub">${escapeHtml(new Date(item.startedAt).toLocaleString())} · ${mobileElapsed(item.elapsedMs)}</span></span></div>`).join('') : '<div class="product-empty">No mobile meetings saved yet.</div>'}</div>`
}

// --- Reader (phone) ---------------------------------------------------------

let readerUpload: { busy: boolean; fraction: number; label: string; result?: string; warnings?: string[]; error?: string } = { busy: false, fraction: 0, label: '' }
let readerRemoveArmed = ''
let readerRemoveTimer: any = null
let readerChatQuery = ''
let readerChatQueryTimer: any = null

function readerKindLabel(kind: string) {
  return ({ pdf: 'PDF', docx: 'DOCX', txt: 'Texto' } as Record<string, string>)[kind] || kind.toUpperCase()
}

function readerProgressLabel(kind: ReaderKind, id: string) {
  const position = readerStore.positionOf(kind, id)
  if (!position) return ''
  const pct = Math.round(((Math.min(position.page, position.total - 1) + 1) / Math.max(1, position.total)) * 100)
  return pct >= 100 ? 'lido' : `${pct}% lido`
}

function readerReadingOnGlasses() {
  return g2Route === 'reader_page' && readerStore.open && readerStore.open.id === g2ReaderItemId ? readerStore.open : null
}

// Opens an item straight on the glasses at its saved page, with Double going
// back to the list it belongs to — exactly as if it had been opened there.
function openReaderOnGlasses(kind: ReaderKind, id: string, title: string) {
  const position = readerStore.positionOf(kind, id)
  activePage = G2_PAGE_INDEX.reader ?? 5
  g2History = [
    { route: 'reader', activePage },
    { route: kind === 'conversation' ? 'reader_conversations' : 'reader_library', activePage },
  ]
  g2Route = 'reader_page'
  g2ReaderItemId = id
  g2ReaderKind = kind
  g2SemanticPageIndex = position?.page || 0
  selectedItemIndex = 0
  g2Revision += 1
  readerStore.setPosition(kind, id, position?.page || 0, position?.total || 1, title)
  void readerStore.openItem(kind, id, title)
  renderOptimisticG2Page()
  sendG2State('phone_reader_open')
  renderMobileReader()
}

// The phone buttons drive the glasses through the same reducer as the
// touchpad, so the page shown on both can never disagree.
async function readerPhoneGesture(gesture: 'scroll_down' | 'scroll_up' | 'tap') {
  if (!readerReadingOnGlasses()) return
  const { effect } = applyLocalG2Gesture(gesture)
  sendG2State(`phone_reader_${gesture}`)
  await applyG2Effect(effect)
  renderMobileReader()
}

function renderReaderMirror() {
  const host = document.getElementById('readerMirror')
  if (!host) return
  const open = readerReadingOnGlasses()
  if (!open) { host.innerHTML = ''; return }
  if (open.status !== 'ready') {
    host.innerHTML = `<div class="reader-mirror"><div class="reader-mirror-status">${escapeHtml(open.title || 'Abrindo…')}</div><div class="reader-mirror-body">${open.status === 'error' ? `Não foi possível abrir: ${escapeHtml(open.error || '')}` : 'Abrindo…'}</div></div>`
    return
  }
  const render = g2DisplayCore.renderG2Display(localG2State(), localG2Context())
  const pages = g2DisplayCore.readerPages(open)
  const at = Math.min(g2SemanticPageIndex, pages.length - 1)
  const hasNextSection = g2DisplayCore.readerNextSection(pages, at) >= 0
  host.innerHTML = `<div class="reader-mirror" aria-label="O que está no G2 agora">
    <div class="reader-mirror-kicker">No G2 agora</div>
    <div class="reader-mirror-status">${escapeHtml(render.header)}</div>
    <pre class="reader-mirror-body">${escapeHtml(render.body)}</pre>
    <div class="reader-mirror-footer">${escapeHtml(render.footer)}</div>
    <div class="reader-mirror-controls">
      <button type="button" data-reader-gesture="scroll_up" ${at <= 0 ? 'disabled' : ''}>‹ Anterior</button>
      <button type="button" data-reader-gesture="tap" ${hasNextSection ? '' : 'disabled'}>Próxima seção</button>
      <button type="button" class="primary" data-reader-gesture="scroll_down" ${at >= pages.length - 1 ? 'disabled' : ''}>Próxima ›</button>
    </div>
    <input type="range" class="reader-mirror-seek" min="1" max="${pages.length}" value="${at + 1}" aria-label="Ir para a página">
    <div class="reader-mirror-auto">
      <button type="button" data-reader-auto="${readerAutoScroll ? 'off' : 'on'}" class="${readerAutoScroll ? 'primary' : 'ghost'}">${readerAutoScroll ? 'Parar rolagem' : 'Rolagem automática'}</button>
      <label>Ritmo <select data-reader-wpm aria-label="Palavras por minuto">${[140, 170, 200, 240, 280, 340].map((wpm) => `<option value="${wpm}" ${wpm === readerWpm ? 'selected' : ''}>${wpm} ppm</option>`).join('')}</select></label>
    </div>
  </div>`
}

function renderMobileReader() {
  const freshness = document.getElementById('readerFreshness')
  if (freshness) freshness.textContent = readerStore.status === 'offline' ? 'PC offline · cópias locais' : (readerStore.status === 'loading' ? 'Atualizando…' : '')
  renderReaderMirror()
  const status = document.getElementById('readerUploadStatus')
  if (status) {
    status.innerHTML = readerUpload.busy
      ? `<div class="reader-progress"><div class="reader-progress-bar" style="width:${Math.round(readerUpload.fraction * 100)}%"></div></div><div class="product-muted">${escapeHtml(readerUpload.label)}</div>`
      : readerUpload.error
        ? `<div class="product-error">${escapeHtml(readerUpload.error)}</div>`
        : readerUpload.result
          ? `<div class="reader-result">✓ ${escapeHtml(readerUpload.result)}</div>${(readerUpload.warnings || []).map((w) => `<div class="product-muted">⚠ ${escapeHtml(w)}</div>`).join('')}`
          : '<div class="product-muted">PDFs com texto selecionável funcionam melhor. Até 15 MB.</div>'
  }
  const library = document.getElementById('readerLibrary')
  if (library) {
    const docs = readerStore.documents
    library.innerHTML = docs.length
      ? docs.map((doc) => {
        const stats = doc.stats || {}
        const sub = [readerKindLabel(doc.kind), stats.sections ? `${stats.sections} seções` : '', stats.readingMinutes ? `~${stats.readingMinutes} min` : '', readerProgressLabel('document', doc.id), doc.localOnly ? 'só no celular' : ''].filter(Boolean).join(' · ')
        const reading = readerReadingOnGlasses()?.id === doc.id
        return `<div class="product-row reader-row${reading ? ' reading' : ''}">
          <span class="product-row-main"><span class="product-row-title">${escapeHtml(doc.title)}</span><span class="product-row-sub">${escapeHtml(sub)}</span></span>
          <span class="reader-row-actions">
            <button type="button" class="primary" data-reader-open="document" data-reader-id="${escapeHtml(doc.id)}">${reading ? 'Lendo' : 'Ler no G2'}</button>
            <button type="button" class="ghost${readerRemoveArmed === doc.id ? ' destructive' : ''}" data-reader-remove="${escapeHtml(doc.id)}">${readerRemoveArmed === doc.id ? 'Confirmar' : 'Remover'}</button>
          </span>
        </div>`
      }).join('')
      : `<div class="product-empty">${readerStore.status === 'offline' ? 'PC offline e nenhum documento salvo no celular ainda.' : 'Nenhum documento ainda. Adicione um PDF ou cole um texto acima.'}</div>`
  }
  const chats = document.getElementById('readerChats')
  if (chats) {
    const list = readerStore.conversations.slice(0, 40)
    chats.innerHTML = list.length
      ? `${list.map((item) => {
        const date = item.updated_at ? new Date(item.updated_at).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }) : (item.day || '')
        const sub = [date, item.provider === 'claude' ? 'Claude' : (item.provider === 'chatgpt' ? 'ChatGPT' : item.provider || ''), item.message_count ? `${item.message_count} msgs` : '', readerProgressLabel('conversation', item.id)].filter(Boolean).join(' · ')
        const reading = readerReadingOnGlasses()?.id === item.id
        return `<div class="product-row reader-row${reading ? ' reading' : ''}"><span class="product-row-main"><span class="product-row-title">${escapeHtml(item.title)}</span><span class="product-row-sub">${escapeHtml(sub)}</span></span><span class="reader-row-actions"><button type="button" class="primary" data-reader-open="conversation" data-reader-id="${escapeHtml(item.id)}">${reading ? 'Lendo' : 'Ler no G2'}</button></span></div>`
      }).join('')}${readerStore.conversationsTotal > list.length ? `<div class="product-muted">${list.length} de ${readerStore.conversationsTotal} · use a busca para achar as outras</div>` : ''}`
      : `<div class="product-empty">${readerStore.conversationsStatus === 'offline' ? 'O histórico de conversas fica no PC. Abra o Even Brain no PC para ver aqui.' : (readerStore.conversationsStatus === 'loading' ? 'Carregando conversas…' : 'Nenhuma conversa encontrada.')}</div>`
  }
}

function readerTitleInput() {
  return (document.getElementById('readerTitle') as HTMLInputElement | null)?.value.trim() || ''
}

function readerUploadDone(meta: { title: string; stats?: any; warnings?: { message: string }[] }, suffix = '') {
  const stats = meta.stats || {}
  readerUpload = {
    busy: false,
    fraction: 1,
    label: '',
    result: `${meta.title}${stats.sections ? ` · ${stats.sections} seções` : ''}${stats.readingMinutes ? ` · ~${stats.readingMinutes} min` : ''}${suffix}`,
    warnings: (meta.warnings || []).map((w) => w.message),
  }
  const title = document.getElementById('readerTitle') as HTMLInputElement | null
  if (title) title.value = ''
  renderMobileReader()
}

document.getElementById('readerFile')?.addEventListener('change', async (event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || readerUpload.busy) return
  if (file.size > MAX_FILE_BYTES) {
    readerUpload = { busy: false, fraction: 0, label: '', error: `Arquivo grande demais (${Math.round(file.size / 1024 / 1024)} MB, máximo ${MAX_FILE_BYTES / 1024 / 1024} MB).` }
    renderMobileReader()
    return
  }
  readerUpload = { busy: true, fraction: 0, label: `Enviando ${file.name}…` }
  renderMobileReader()
  try {
    const meta = await readerStore.addFile(file, readerTitleInput(), (fraction, label) => {
      readerUpload = { busy: true, fraction, label }
      renderMobileReader()
    })
    readerUploadDone(meta)
  } catch (error) {
    // A plain-text file can still be read when the PC is unreachable.
    if (/\.(txt|md|markdown)$/i.test(file.name) && readerErrorMessage(error) === 'PC fora de alcance') {
      try {
        const saved = await readerStore.addText(readerTitleInput() || file.name.replace(/\.[^.]+$/, ''), await file.text())
        readerUploadDone(saved.meta, ' · salvo no celular, sincroniza com o PC depois')
        return
      } catch { /* fall through to the error */ }
    }
    readerUpload = { busy: false, fraction: 0, label: '', error: `Não foi possível adicionar ${file.name}: ${readerErrorMessage(error)}` }
    renderMobileReader()
  }
})

document.getElementById('readerPasteSave')?.addEventListener('click', async () => {
  const area = document.getElementById('readerPaste') as HTMLTextAreaElement | null
  const text = area?.value || ''
  if (!text.trim() || readerUpload.busy) return
  readerUpload = { busy: true, fraction: 0.5, label: 'Salvando texto…' }
  renderMobileReader()
  try {
    const saved = await readerStore.addText(readerTitleInput(), text)
    if (area) area.value = ''
    ;(document.getElementById('readerPasteBox') as HTMLDetailsElement | null)?.removeAttribute('open')
    readerUploadDone(saved.meta, saved.offline ? ' · salvo no celular, sincroniza com o PC depois' : '')
  } catch (error) {
    readerUpload = { busy: false, fraction: 0, label: '', error: `Não foi possível salvar: ${readerErrorMessage(error)}` }
    renderMobileReader()
  }
})

document.getElementById('readerChatQuery')?.addEventListener('input', (event) => {
  readerChatQuery = (event.target as HTMLInputElement).value.trim()
  clearTimeout(readerChatQueryTimer)
  readerChatQueryTimer = setTimeout(() => void readerStore.refreshConversations(readerChatQuery), 350)
})

document.querySelector('[data-view="reader"]')?.addEventListener('click', async (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-reader-open],[data-reader-remove],[data-reader-gesture]')
  if (!target) return
  if (target.dataset.readerGesture) {
    await readerPhoneGesture(target.dataset.readerGesture as 'scroll_down' | 'scroll_up' | 'tap')
    return
  }
  if (target.dataset.readerOpen) {
    const kind: ReaderKind = target.dataset.readerOpen === 'conversation' ? 'conversation' : 'document'
    const id = target.dataset.readerId || ''
    const meta = kind === 'document' ? readerStore.documents.find((doc) => doc.id === id) : readerStore.conversations.find((item) => item.id === id)
    openReaderOnGlasses(kind, id, meta?.title || '')
    window.scrollTo({ top: 0, behavior: 'smooth' })
    return
  }
  const removeId = target.dataset.readerRemove || ''
  if (removeId) {
    // Two taps: the first arms the button for four seconds.
    if (readerRemoveArmed !== removeId) {
      readerRemoveArmed = removeId
      clearTimeout(readerRemoveTimer)
      readerRemoveTimer = setTimeout(() => { readerRemoveArmed = ''; renderMobileReader() }, 4000)
      renderMobileReader()
      return
    }
    readerRemoveArmed = ''
    try {
      await readerStore.remove(removeId)
    } catch (error) {
      readerUpload = { busy: false, fraction: 0, label: '', error: `Não foi possível remover: ${readerErrorMessage(error)}` }
    }
    renderMobileReader()
  }
})

document.querySelector('[data-view="reader"]')?.addEventListener('click', (event) => {
  const auto = (event.target as HTMLElement).closest<HTMLElement>('[data-reader-auto]')
  if (!auto) return
  void applyG2Effect({ type: 'reader_autoscroll', on: auto.dataset.readerAuto === 'on' })
})

document.querySelector('[data-view="reader"]')?.addEventListener('change', (event) => {
  const wpm = (event.target as HTMLElement).closest<HTMLSelectElement>('[data-reader-wpm]')
  if (wpm) {
    readerWpm = Math.max(80, Math.min(600, Number(wpm.value) || 200))
    try { localStorage.setItem(READER_WPM_KEY, String(readerWpm)) } catch { /* memory only */ }
    readerAutoPageKey = ''
    renderOptimisticG2Page()
    renderMobileReader()
    return
  }
  const seek = (event.target as HTMLElement).closest<HTMLInputElement>('.reader-mirror-seek')
  const open = readerReadingOnGlasses()
  if (!seek || !open) return
  const pages = g2DisplayCore.readerPages(open)
  g2SemanticPageIndex = Math.max(0, Math.min(pages.length - 1, Number(seek.value) - 1))
  g2Revision += 1
  readerStore.setPosition(g2ReaderKind, g2ReaderItemId, g2SemanticPageIndex, pages.length, open.title)
  renderOptimisticG2Page()
  sendG2State('phone_reader_seek')
  renderMobileReader()
})

function renderMobileProducts() {
  renderMobileCockpit()
  renderMobileSearch()
  renderMobileWorkout()
  renderMobileSystem()
  renderMobileMeetings()
  renderMobileReader()
  renderMobileHealth()
}

// --- Health (phone) ---------------------------------------------------------
function healthEscape(value: any) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string))
}
const HEALTH_WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb']
function healthDay(date: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''))
  if (!m) return ''
  return `${HEALTH_WEEKDAYS[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()]} ${+m[3]}`
}
function healthNumber(value: any) {
  const n = Number(value)
  return value === null || value === undefined || !Number.isFinite(n) ? '—' : Math.round(n).toLocaleString('pt-BR')
}
function healthBars(rows: { label: string; value: number | null; text: string }[], max: number) {
  return `<div class="health-bars">${rows.map((row) => {
    const width = row.value && max ? Math.max(3, Math.min(100, (row.value / max) * 100)) : 0
    return `<div class="health-bar-row"><span class="health-bar-label">${healthEscape(row.label)}</span><span class="health-bar-track"><span class="health-bar-fill" style="width:${width.toFixed(1)}%"></span></span><span class="health-bar-value">${healthEscape(row.text)}</span></div>`
  }).join('')}</div>`
}
function healthSparkline(values: (number | null)[], label: string) {
  const points = values.map((v, i) => [i, v]).filter(([, v]) => v !== null && Number.isFinite(Number(v))) as [number, number][]
  if (points.length < 2) return ''
  const min = Math.min(...points.map(([, v]) => v)); const max = Math.max(...points.map(([, v]) => v))
  const span = max - min || 1
  const w = 300; const h = 54; const step = w / Math.max(1, values.length - 1)
  const d = points.map(([i, v], k) => `${k ? 'L' : 'M'}${(i * step).toFixed(1)},${(h - 4 - ((v - min) / span) * (h - 8)).toFixed(1)}`).join(' ')
  return `<svg class="health-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${healthEscape(label)}"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`
}
function renderMobileHealth() {
  const host = document.getElementById('healthBody')
  if (!host) return
  const summary = healthStore.summary || {}
  const freshness = document.getElementById('healthFreshness')
  if (freshness) {
    const age = healthStore.fetchedAt ? new Date(healthStore.fetchedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''
    freshness.textContent = healthStore.status === 'loading' ? 'Atualizando…' : (healthStore.status === 'offline' ? (age ? `PC offline · cópia de ${age}` : 'PC offline') : (summary.coverage?.last_day ? `dados até ${healthDay(summary.coverage.last_day)}` : ''))
  }
  const ingest = document.getElementById('healthIngestUrl')
  if (ingest) ingest.textContent = `${PROVIDER_HTTP_URL}/v1/health/ingest`
  const syncStatus = document.getElementById('healthSyncStatus')
  if (syncStatus) syncStatus.innerHTML = healthSyncLine(summary)
  const job = summary.import || {}
  const importing = job.running ? `<div class="health-card health-importing">Importando <b>${healthEscape(job.file)}</b>${job.progress_mb ? ` · ${job.progress_mb} MB lidos` : ''}… pode levar alguns minutos.</div>` : ''
  const lastResult = job.last && job.last.ok === false ? `<div class="product-error">A última importação falhou: ${healthEscape(job.last.error)}</div>` : ''
  if (!healthStore.hasData()) {
    host.innerHTML = importing + lastResult + `<div class="product-empty">${healthStore.status === 'offline' ? 'O PC não respondeu e ainda não há uma cópia no celular.' : 'Ainda não há dados de saúde. Exporte do app Saúde do iPhone e envie abaixo — leva 2 minutos.'}</div>`
    const how = document.getElementById('healthHowTo') as HTMLDetailsElement | null
    if (how && !how.dataset.touched) how.open = true
    return
  }
  const night = summary.last_night || {}
  const avg = summary.averages || {}
  const act = summary.today_activity || {}
  const body = summary.body || {}
  const workouts = summary.workouts || {}
  const insights = (summary.insights || []).map((i: any) => `<li class="health-insight ${healthEscape(i.tone)}">${healthEscape(i.text)}</li>`).join('')
  const stageTotal = (night.deep_min || 0) + (night.core_min || 0) + (night.rem_min || 0) + (night.awake_min || 0)
  const stage = (key: string, label: string) => stageTotal && night[key] ? `<span class="health-stage ${key}" style="flex:${night[key]}" title="${label} ${minutesLabel(night[key])}"></span>` : ''
  const nights = (summary.nights || []).slice(0, 7).reverse()
  const days = (summary.activity_days || []).slice().reverse()
  const trend = summary.trend || []
  const delta = (a: any, b: any, unit = '') => (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.round(a - b) !== 0 ? ` <span class="health-delta">${a - b > 0 ? '+' : '−'}${Math.abs(Math.round(a - b))}${unit}</span>` : '')
  host.innerHTML = importing + lastResult + `
    ${insights ? `<ul class="health-insights">${insights}</ul>` : ''}
    <div class="health-grid">
      <div class="health-card"><div class="health-kicker">Última noite</div><div class="health-big">${minutesLabel(night.asleep_min)}</div><div class="product-muted">${night.start ? `${healthEscape(night.start)}–${healthEscape(night.end)} · ` : ''}média 90d ${minutesLabel(avg.sleep_90)}</div>
        ${stageTotal ? `<div class="health-stages">${stage('deep_min', 'Profundo')}${stage('core_min', 'Leve')}${stage('rem_min', 'REM')}${stage('awake_min', 'Acordado')}</div><div class="health-legend"><span class="deep_min">Profundo ${minutesLabel(night.deep_min)}</span><span class="core_min">Leve ${minutesLabel(night.core_min)}</span><span class="rem_min">REM ${minutesLabel(night.rem_min)}</span></div>` : ''}</div>
      <div class="health-card"><div class="health-kicker">${act.date === summary.today ? 'Hoje' : 'Ontem'}</div><div class="health-big">${healthNumber(act.steps)}</div><div class="product-muted">passos · ${healthNumber(act.exercise_min)} min exercício · ${healthNumber(act.active_kcal)} kcal</div></div>
      <div class="health-card"><div class="health-kicker">Coração</div><div class="health-big">${healthNumber(avg.resting_hr_7)}<small> bpm</small></div><div class="product-muted">FC de repouso 7d${delta(avg.resting_hr_7, avg.resting_hr_90)} · VFC ${healthNumber(avg.hrv_7)} ms${body.vo2max ? ` · VO₂ ${body.vo2max}` : ''}</div></div>
      <div class="health-card"><div class="health-kicker">Treinos</div><div class="health-big">${healthNumber(workouts.week_count)}<small> nesta semana</small></div><div class="product-muted">média ${workouts.weekly_avg_12 ?? '—'}/semana${body.weight_kg ? ` · peso ${body.weight_kg} kg` : ''}</div></div>
    </div>
    <div class="product-section"><div class="product-section-label">Sono · 7 noites</div>${healthBars(nights.map((n: any) => ({ label: healthDay(n.date), value: n.asleep_min, text: minutesLabel(n.asleep_min) })), 600)}</div>
    <div class="product-section"><div class="product-section-label">Passos · 7 dias</div>${healthBars(days.map((d: any) => ({ label: healthDay(d.date), value: d.steps, text: healthNumber(d.steps) })), Math.max(12000, ...days.map((d: any) => Number(d.steps) || 0)))}</div>
    <div class="product-section"><div class="product-section-label">Últimos treinos</div>${(workouts.recent || []).slice(0, 8).map((w: any) => `<div class="health-row"><span>${healthDay(w.date)}</span><b>${healthEscape(w.type)}</b><span>${minutesLabel(w.duration_min)}${w.kcal ? ` · ${w.kcal} kcal` : ''}${w.avg_hr ? ` · ${w.avg_hr} bpm` : ''}</span></div>`).join('') || '<div class="product-muted">Nenhum treino registrado.</div>'}</div>
    ${trend.length > 1 ? `<div class="product-section"><div class="product-section-label">${trend.length} meses</div>
      <div class="health-trend"><div><span>Sono médio</span>${healthSparkline(trend.map((m: any) => m.sleep_min), 'Sono médio por mês')}</div><div><span>Passos/dia</span>${healthSparkline(trend.map((m: any) => m.steps), 'Passos por mês')}</div><div><span>FC repouso</span>${healthSparkline(trend.map((m: any) => m.resting_hr), 'FC de repouso por mês')}</div></div>
      <div class="product-muted">${healthEscape(trend[0].month)} → ${healthEscape(trend[trend.length - 1].month)} · ${healthNumber(summary.coverage?.days)} dias · ${healthNumber(summary.coverage?.workouts)} treinos</div></div>` : ''}
  `
}

function openHealthOnGlasses() {
  activePage = G2_PAGE_INDEX.health ?? 3
  g2History = []
  g2Route = 'health'
  g2SemanticPageIndex = 0
  selectedItemIndex = 0
  g2Revision += 1
  renderOptimisticG2Page()
  sendG2State('phone_health_open')
}

document.getElementById('healthHowTo')?.addEventListener('toggle', (event) => {
  (event.currentTarget as HTMLElement).dataset.touched = '1'
})

// "Última sincronização: há 12 min · Health Auto Export" — or a warning when the
// automatic sync has gone quiet, which is otherwise invisible until the numbers
// on the glasses are days old.
function healthSyncLine(summary: any) {
  const coverage = summary?.coverage || {}
  const at = coverage.last_import_at ? Date.parse(coverage.last_import_at) : NaN
  const sources: Record<string, string> = { health_auto_export_rest: 'Health Auto Export', ios_shortcut: 'Atalhos do iPhone', apple_health_export: 'exportação do app Saúde', health_auto_export: 'Health Auto Export (arquivo)' }
  const source = sources[String(coverage.last_import_source || '')] || String(coverage.last_import_source || '')
  if (!Number.isFinite(at)) return '<span class="product-muted">Nenhuma sincronização ainda.</span>'
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
  const ago = minutes < 2 ? 'agora há pouco' : minutes < 90 ? `há ${minutes} min` : minutes < 48 * 60 ? `há ${Math.round(minutes / 60)} h` : `há ${Math.round(minutes / 1440)} dias`
  const automatic = ['health_auto_export_rest', 'ios_shortcut'].includes(String(coverage.last_import_source || ''))
  const stale = automatic && minutes > 36 * 60
  return `<span class="${stale ? 'product-error' : 'product-muted'}">Última sincronização: ${ago} · ${healthEscape(source)}${stale ? ' — a automação parou de enviar; abra o app no iPhone e confira.' : ''}</span>`
}

document.getElementById('healthAutoSync')?.addEventListener('click', async (event) => {
  const button = (event.target as HTMLElement).closest<HTMLElement>('[data-health-copy]')
  if (!button) return
  const kind = button.dataset.healthCopy
  const token = readHttpRelayToken()
  if (kind === 'reveal') {
    const header = document.getElementById('healthIngestHeader')
    const shown = button.textContent === 'Ocultar'
    if (header) header.textContent = shown ? 'Authorization: Bearer ••••••' : `Authorization: Bearer ${token || '(sem token configurado)'}`
    button.textContent = shown ? 'Mostrar' : 'Ocultar'
    return
  }
  const text = kind === 'url' ? `${PROVIDER_HTTP_URL}/v1/health/ingest` : token
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = 'Copiado'
  } catch {
    // Some WebViews refuse the clipboard: show the value so it can be selected.
    button.textContent = 'Use Mostrar'
  }
  setTimeout(() => { button.textContent = kind === 'url' ? 'Copiar' : 'Copiar token' }, 2500)
})
document.getElementById('healthOpenG2')?.addEventListener('click', () => openHealthOnGlasses())
document.getElementById('healthImportNow')?.addEventListener('click', async () => {
  const status = document.getElementById('healthUploadStatus')
  try {
    const result = await healthStore.importInbox()
    if (status) status.textContent = result?.started ? `Importando ${result.file || 'arquivo'}…` : (result?.running ? 'Uma importação já está em andamento.' : 'Nenhum arquivo novo na pasta 07_Health/inbox.')
  } catch (error: any) {
    if (status) status.textContent = `PC não respondeu: ${String(error?.message || error).slice(0, 120)}`
  }
})
document.getElementById('healthFile')?.addEventListener('change', async (event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const status = document.getElementById('healthUploadStatus')
  if (!file || !status) return
  if (file.size > HEALTH_MAX_UPLOAD_BYTES) { status.textContent = 'Arquivo grande demais para enviar pelo celular. Use a pasta do OneDrive.'; return }
  try {
    await healthStore.upload(file, (fraction, label) => {
      status.innerHTML = `<div class="reader-progress"><div class="reader-progress-bar" style="width:${Math.round(fraction * 100)}%"></div></div>${healthEscape(label)}`
    })
  } catch (error: any) {
    status.textContent = `Falhou: ${String(error?.message || error).slice(0, 160)}`
  }
})

document.getElementById('mobileMeetings')?.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-mm-view],[data-mm-action],[data-mm-display-mode],[data-mm-transcript],[data-mm-prep-select]')
  if (!target) return
  if (target.dataset.mmTranscript) {
    setTranscriptVisible(target.dataset.mmTranscript === 'on', 'iphone')
    return
  }
  if (target.dataset.mmDisplayMode) {
    mobileMeetingDisplayMode = target.dataset.mmDisplayMode === 'wide' ? 'wide' : 'focus'
    writeLocalSetting(MOBILE_MEETING_DISPLAY_MODE_KEY, mobileMeetingDisplayMode)
    sendMobilePresentation({ displayMode: mobileMeetingDisplayMode })
    renderMobileMeetings()
    renderOptimisticG2Page()
    return
  }
  if (target.dataset.mmView) {
    if (target.dataset.mmView === 'prep') { mobilePrepEditorDraft = null; mobilePrepTitleDraft = null }
    mobileMeetingDetail = target.dataset.mmView as typeof mobileMeetingDetail
    sendMobilePresentation({ activeScreen: mobileMeetingDetail })
    renderMobileMeetings()
    return
  }
  if (target.dataset.mmPrepSelect) {
    mobilePrepEditorDraft = null; mobilePrepTitleDraft = null
    sendMobileMeetingCommand('prep_select', { id: target.dataset.mmPrepSelect })
    return
  }
  if (target.dataset.mmMode) {
    const mode = target.dataset.mmMode
    if (mode !== mobileMeetingState?.active?.mode) sendMobileMeetingCommand('mode', { mode })
    return
  }
  const action = target.dataset.mmAction || ''
  if (action === 'start') {
    const title = (document.getElementById('mobileMeetingTitle') as HTMLInputElement | null)?.value || 'New mobile meeting'
    const language = (document.getElementById('mobileMeetingLanguage') as HTMLSelectElement | null)?.value || 'auto'
    const mode = (document.getElementById('mobileMeetingMode') as HTMLSelectElement | null)?.value || 'conversation'
    const prepNotes = (document.getElementById('mobileMeetingPrep') as HTMLTextAreaElement | null)?.value || ''
    if (sendMobileMeetingCommand('start', { title, language, mode, prepNotes, audioSource: 'g2-glasses', calendarEvent: mobileToday?.nextMeeting || null })) mobileMeetingDetail = 'home'
  } else if (action === 'cancel-start') {
    cancelMobileMeetingStart()
  } else if (action === 'dismiss-error') {
    mobileMeetingCommandError = ''
    renderMobileMeetings()
    renderOptimisticG2Page()
  } else if (action === 'retry-start') {
    requestMobileMeetingStart({ title: mobileToday?.nextMeeting?.title || 'New mobile meeting', calendarEvent: mobileToday?.nextMeeting || null, mode: mobileMeetingPreferredMode })
  } else if (action === 'finish') {
    if (window.confirm('Save and finish this MOBILE meeting? The HTTP meeting will not be affected.')) sendMobileMeetingCommand('finish')
  } else if (action === 'save-prep' || action === 'save-prep-library') {
    const body = (document.getElementById('mobileActivePrep') as HTMLTextAreaElement | null)?.value || ''
    const title = (document.getElementById('mobilePrepTitle') as HTMLInputElement | null)?.value || mobileMeetingState?.active?.title || 'Meeting Prep Notes'
    sendMobileMeetingCommand('prep_save', { id: mobileMeetingState?.prepLibrary?.selectedId || null, title, body, select: true, applyToMeeting: Boolean(mobileMeetingState?.active) })
    mobilePrepEditorDraft = body; mobilePrepTitleDraft = title
  } else if (action === 'clear-prep-editor') {
    const editor = document.getElementById('mobileActivePrep') as HTMLTextAreaElement | null
    if (editor) editor.value = ''
    mobilePrepEditorDraft = ''
  } else if (action === 'next-hint') {
    sendMobileMeetingCommand('next_hint')
  } else if (action === 'answer') {
    const mode = String(mobileMeetingState?.active?.mode || 'conversation')
    const question = window.prompt(mobileManualPrompt(mode)) ?? null
    // Interviewer mode can run on the captured candidate turn alone, so an
    // empty box is a valid request there and a cancelled prompt is not.
    if (question !== null && (question.trim() || mode === 'interviewer')) {
      sendMobileMeetingCommand(mode === 'interviewer' ? 'interviewer_hint' : (mode === 'interview' ? 'interview_hint' : 'answer'), { question: question.trim() })
    }
  } else sendMobileMeetingCommand(action)
  renderMobileMeetings()
})

document.getElementById('mobileMeetings')?.addEventListener('input', (event) => {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement
  if (target.id === 'mobileActivePrep') mobilePrepEditorDraft = target.value
  if (target.id === 'mobilePrepTitle') mobilePrepTitleDraft = target.value
})

document.getElementById('mobileCockpit')?.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-mobile-cockpit],[data-mobile-cockpit-back],[data-mobile-summary-project],[data-mobile-summary-topic],[data-mobile-summary-parent],[data-mobile-summary-project-back],[data-mobile-meeting],[data-mobile-meeting-action],[data-todo],#mobileCockpitAdvanced')
  if (!target) return
  if (target.dataset.todo) {
    void decideTodo(target.dataset.todo, String(target.dataset.todoDecision || ''), 'phone')
    return
  }
  if (target.id === 'mobileCockpitAdvanced') {
    document.querySelector<HTMLElement>('[data-view="meeting"]')?.classList.toggle('show-legacy')
  } else if (target.dataset.mobileMeetingAction) {
    const action = target.dataset.mobileMeetingAction
    if (action === 'stop') {
      const overlay = document.getElementById('confirmOverlay')
      if (overlay) overlay.style.display = 'flex'
    } else {
      void executeMeetingControl(action)
    }
  } else if (target.hasAttribute('data-mobile-cockpit-back')) mobileCockpitRoute = 'root'
  else if (target.hasAttribute('data-mobile-summary-parent')) mobileCockpitRoute = mobileSummaryPeriod === 'week' ? 'weekly' : 'daily'
  else if (target.hasAttribute('data-mobile-summary-project-back')) mobileCockpitRoute = 'summary-project'
  else if (target.dataset.mobileCockpit) mobileCockpitRoute = target.dataset.mobileCockpit as MobileCockpitRoute
  else if (target.dataset.mobileSummaryProject) {
    const [period, index] = target.dataset.mobileSummaryProject.split(':')
    mobileSummaryPeriod = period === 'week' ? 'week' : 'day'
    mobileSummaryProjectIndex = Number(index || 0)
    mobileCockpitRoute = 'summary-project'
  } else if (target.dataset.mobileSummaryTopic) {
    mobileSummaryTopicIndex = Number(target.dataset.mobileSummaryTopic || 0)
    mobileCockpitRoute = 'summary-topic'
  } else if (target.dataset.mobileMeeting) {
    const meeting = mobileAgendaItems()[Number(target.dataset.mobileMeeting)]
    const file = meetingDetailFile(meeting)
    if (file) void (window as any).openPhoneMeetingDetail(file)
  }
  renderMobileCockpit()
})

// Weight and reps are saved on change (blur / Enter), not per keystroke: a
// save re-renders the list, which would steal the field from a typing thumb.
document.getElementById('mobileWorkout')?.addEventListener('change', (event) => {
  const input = (event.target as HTMLElement).closest<HTMLInputElement>('[data-set-kg],[data-set-reps]')
  if (!input) return
  const row = input.closest('.workout-sets')
  const kg = row?.querySelector<HTMLInputElement>('[data-set-kg]')?.value || ''
  const reps = row?.querySelector<HTMLInputElement>('[data-set-reps]')?.value || ''
  workoutLog.setWeight(String(input.dataset.exerciseId || ''), kg ? Number(kg.replace(',', '.')) : null, reps ? Number(reps) : null)
})

document.getElementById('mobileWorkout')?.addEventListener('click', (event) => {
  const setButton = (event.target as HTMLElement).closest<HTMLElement>('[data-set-done],[data-set-undo],[data-rest-skip]')
  if (setButton) {
    if (setButton.hasAttribute('data-rest-skip')) { workoutLog.skipRest(); renderMobileWorkout(); return }
    const found = workoutExerciseFrom(setButton)
    if (!found) return
    if (setButton.hasAttribute('data-set-undo')) workoutLog.undo(found.id)
    else workoutLog.markSet({ workoutCode: String(found.workout.code || ''), exerciseId: found.id, exerciseName: String(found.exercise.name || ''), restSeconds: Number(found.exercise.rest_seconds) || 90, source: 'phone' })
    return
  }
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-mobile-workout],#mobileWorkoutBack,#mobileWorkoutAdvanced')
  if (!target) return
  if (target.id === 'mobileWorkoutBack') mobileWorkoutCode = ''
  else if (target.id === 'mobileWorkoutAdvanced') document.querySelector<HTMLElement>('[data-view="workout"]')?.classList.toggle('show-legacy')
  else mobileWorkoutCode = target.dataset.mobileWorkout || ''
  renderMobileWorkout()
})

document.getElementById('mobileSystem')?.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-mobile-service],[data-mobile-rebuild],#mobileRefreshWidget,#mobileSystemBack,#mobileSystemAdvanced')
  if (!target) return
  if (target.id === 'mobileRefreshWidget') {
    void refreshEvenHubWidget()
    return
  }
  if (target.dataset.mobileRebuild) {
    void rebuildSummary(target.dataset.mobileRebuild === 'week' ? 'week' : 'day')
    return
  }
  if (target.id === 'mobileSystemBack') mobileServiceId = ''
  else if (target.id === 'mobileSystemAdvanced') document.querySelector<HTMLElement>('[data-view="system"]')?.classList.toggle('show-legacy')
  else mobileServiceId = target.dataset.mobileService || ''
  renderMobileSystem()
})

async function refreshMobileProduct(view = currentView, force = false) {
  type MobileDomain = 'today' | 'sumexamples' | 'workouts' | 'system'
  const run = (domain: MobileDomain, request: Promise<any>) => {
    const generation = ++mobileRefreshGeneration[domain]
    return request.then((value) => commit(domain, generation, value)).catch((error) => {
      // A failed refresh is information, not silence. The cached value is still
      // shown, but it is now labelled with why it stopped updating.
      if (domain === 'sumexamples' && generation === mobileRefreshGeneration.sumexamples) {
        mobileSummaryHealth = 'connection_error'
        mobileSummaryDetail = String(error?.message || error || 'request failed').slice(0, 160)
      }
      renderMobileProducts()
    })
  }
  const commit = (domain: MobileDomain, generation: number, value: any) => {
    if (generation !== mobileRefreshGeneration[domain]) return
    // Several canonical endpoints deliberately return HTTP 200 + ok:false when
    // a dependency is degraded. Keep the last good cache in that case.
    if (value == null || value?.ok === false) return
    if (domain === 'today' && (!value.meetingsToday || !Object.prototype.hasOwnProperty.call(value, 'nextMeeting'))) return
    if (domain === 'sumexamples') {
      mobileSummaryFreshness = value.freshness || null
      const reported = String(value.freshness?.status || '')
      if (value.error || value.day?.error || value.week?.error) {
        mobileSummaryHealth = 'summary_error'
        mobileSummaryDetail = String(value.error || value.day?.error || value.week?.error).slice(0, 160)
        renderMobileProducts()
        return
      }
      if (!value.day || !value.week) {
        mobileSummaryHealth = 'summary_error'
        mobileSummaryDetail = 'the summary service returned an incomplete answer'
        renderMobileProducts()
        return
      }
      mobileSummaryHealth = (['no_data', 'stale', 'ingestion_error', 'summary_error'].includes(reported) ? reported : 'ok') as SummaryHealth
      mobileSummaryDetail = String(value.freshness?.error || '').slice(0, 160)
      mobileSummaryFetchedAt = Date.now()
    }
    const normalized = domain === 'workouts' ? (value.plan || value) : value
    // Any non-empty plan is valid. This used to demand exactly six workouts, so
    // the 5-day plan (since 2026-09-21) was silently discarded on every refresh.
    if (domain === 'workouts' && (!Array.isArray(normalized?.workouts) || !normalized.workouts.length)) return
    if (domain === 'system' && !Array.isArray(value.services)) return
    if (domain === 'today') mobileToday = normalized
    else if (domain === 'sumexamples') mobileSumexamples = normalized
    else if (domain === 'workouts') mobileWorkoutPlan = normalized
    else mobileSystemHealth = value
    writeCacheDomain(localStorage, phoneProfileSelected, mobileLanguage(), domain, normalized)
    sharedFramesByPage.clear()
    renderMobileProducts()
    if (!ui.recording) {
      renderOptimisticG2Page()
      // A background data arrival must never eat the user's next intentional
      // swipe merely because it caused a text render a few milliseconds ago.
      g2GestureRouter?.armImmediateSwipe()
    }
  }
  const tasks: Promise<any>[] = []
  if (force || view === 'meeting' || !mobileToday) {
    tasks.push(run('today', api(`/v1/today?profile=${phoneProfileSelected}`)))
    tasks.push(run('sumexamples', api('/v1/mobile/sumexamples')))
  }
  if (force || view === 'workout' || !Array.isArray(mobileWorkoutPlan?.workouts) || !mobileWorkoutPlan.workouts.length) {
    tasks.push(run('workouts', api(`/v1/brain/workout?profile=${phoneProfileSelected}`)))
  }
  // Today's sets and last weights; any queued offline sets go first.
  if (force || view === 'workout' || view === 'cockpit') tasks.push(workoutLog.refresh())
  if (force || view === 'system' || !mobileSystemHealth) {
    tasks.push(run('system', api('/v1/system/health')))
  }
  // The Search panel carries its own history; it is small, read-only, and has
  // no cache domain of its own because a stale question list is useless.
  if (force || view === 'search') tasks.push(refreshSearchHistory().then(() => renderMobileSearch()))
  if (force || view === 'reader' || readerStore.status === 'idle') tasks.push(readerStore.refresh())
  // While an import runs the summary is re-read so its progress shows.
  if (force || view === 'health' || healthStore.status === 'idle' || healthStore.importing()) tasks.push(healthStore.refresh())
  await Promise.allSettled(tasks)
}

let refreshPhoneInFlight = false
let lastPhoneRefreshAt = 0
const refreshTabId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID()
  : `tab-${Date.now()}`
function claimRefreshLeadership() {
  const key = 'evenBrainRefreshLeader'
  const now = Date.now()
  try {
    const current = JSON.parse(localStorage.getItem(key) || 'null')
    if (current?.id && current.id !== refreshTabId && Number(current.expiresAt || 0) > now) return false
    localStorage.setItem(key, JSON.stringify({ id: refreshTabId, expiresAt: now + 70000 }))
  } catch { /* localStorage unavailable: this tab remains eligible */ }
  return true
}
async function refreshPhone(force = false) {
  if (refreshPhoneInFlight) return
  if (!force && typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  if (!force && !claimRefreshLeadership()) return
  refreshPhoneInFlight = true
  try {
    const snapshot = await api(`/v1/dashboard/snapshot?profile=${phoneProfileSelected}`)
    const actions = snapshot.actions || { actions: [] }
    const calendar = snapshot.calendar || { meetings: [], status: 'unavailable' }
    const quickActions = snapshot.quickActions || { quick_actions: [] }
    const notebook = snapshot.notebook || { ready: false, reason: 'offline' }
    const brain = snapshot.brain || { state: {}, cloudflare: {}, g2_agent: null }
    const meetingStatus = snapshot.meetingStatus || {}
    const history = snapshot.history || { sessions: [] }
    const workoutData = snapshot.workoutData || { session: null, plan: null }
    const voiceConfig = snapshot.voiceConfig || { settings: voiceSettings }
    const cues = snapshot.cues || { cues: [], latest: null }
    lastPhoneRefreshAt = Date.now()

    // Update meeting/product state used by the richer legacy controls.
    meetingCues = cues.cues || meetingStatus.cues || []
    latestCue = cues.latest || meetingStatus.latestCue || meetingCues[0] || null
    meetingTranslationEnabled = meetingStatus.translationEnabled === true
    meetingTranslationLang = meetingStatus.translationLang || 'pt'
    meetingDetectedLanguage = meetingStatus.detectedLanguage || meetingStatus.language || 'auto'
    // Sync the language dropdown to reflect the server's canonical state
    const langSel = document.getElementById('meetingLang') as HTMLSelectElement | null
    if (langSel && document.activeElement !== langSel) {
      const expected = meetingStatus.languageMode === 'manual' ? meetingStatus.selectedLanguage : 'auto'
      if (expected && langSel.value !== expected) langSel.value = expected
    }
    renderPhoneCues()
    
    calendarEvents = calendar.meetings || []
    
    workoutSession = workoutData.session
    if (workoutData.plan) {
      mobileWorkoutPlan = workoutData.plan
      writeCacheDomain(localStorage, phoneProfileSelected, mobileLanguage(), 'workouts', mobileWorkoutPlan)
    }
    currentExerciseName = workoutData.currentExercise ? workoutData.currentExercise.name : ''
    restRemainingSeconds = workoutData.restRemaining || 0
    if (voiceConfig?.settings) {
      // Search capture is always explicit in the mobile/G2 product. Preserve
      // backend settings for compatibility, but never enable launch/keyword
      // auto-listening in this client.
      voiceSettings = { ...voiceConfig.settings, auto_start_on_glasses_launch: false, even_ai_listen: false }
      agentCircuit.setMode(selectedAgentMode())
      const listenToggle = document.getElementById('evenAiListenToggle') as HTMLInputElement | null
      if (listenToggle) listenToggle.checked = false
      refreshAgentStatus()
    }

    // Render Quick Actions
    renderList('quickActions', quickActions.quick_actions || [], 'Nenhuma acao rapida.', (action) => `
      <button data-quick="${escapeHtml(action.id)}" type="button">${escapeHtml(action.label)}</button>
    `)
    renderList('systemQuickActions', quickActions.quick_actions || [], 'Nenhuma acao rapida.', (action) => `
      <button data-quick="${escapeHtml(action.id)}" type="button">${escapeHtml(action.label)}</button>
    `)

    // Group and Render Actions / Tasks
    const actionsNode = document.getElementById('actions')
    if (actionsNode) {
      const list = actions.actions || []
      if (!list.length) {
        actionsNode.innerHTML = '<div class="item muted">Nenhuma ação aberta.</div>'
      } else {
        const vaultTasks = list.filter((a: any) => a.metadata.source === 'vault_task')
        const fileActions = list.filter((a: any) => a.metadata.source !== 'vault_task')
        
        let html = ''
        if (vaultTasks.length > 0) {
          html += `<div style="font-size: 11px; color: var(--accent); font-weight: bold; margin: 6px 0; text-transform: uppercase;">Tarefas no Vault (#action) <span style="color:var(--muted);font-weight:normal;text-transform:none;">· sem sync Todoist</span></div>`
          html += vaultTasks.map((action: any) => {
            const priorityBadge = action.metadata.priority === 'high' ? '🔺 URGENTE' : '⏳ NORMAL'
            const dueStr = action.metadata.due ? ` 📅 ${action.metadata.due}` : ''
            return `
              <div class="item" style="border-left: 3px solid ${action.metadata.priority === 'high' ? 'var(--error)' : 'var(--accent-dim)'};">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <strong>${escapeHtml(action.title)}</strong>
                  <button class="ghost" style="min-height:28px; font-size:10px; padding:2px 6px; border-color:var(--accent);" onclick="completeActionById('${escapeHtml(action.metadata.id)}')">Concluir</button>
                </div>
                <div class="item-badge-row">
                  <span class="source-tag">⬡ ${escapeHtml(action.metadata.project || 'sem projeto')}</span>
                  <span class="source-tag">${priorityBadge}${dueStr}</span>
                </div>
              </div>
            `
          }).join('')
        }
        
        if (fileActions.length > 0) {
          html += `<div style="font-size: 11px; color: var(--muted); font-weight: bold; margin: 10px 0 6px; text-transform: uppercase;">Arquivos 80_Acoes</div>`
          html += fileActions.map((action: any) => {
            const dueStr = action.metadata.due ? ` 📅 ${action.metadata.due}` : ''
            return `
              <div class="item">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <strong>${escapeHtml(action.title)}</strong>
                  <button class="ghost" style="min-height:28px; font-size:10px; padding:2px 6px;" onclick="completeActionById('${escapeHtml(action.file)}')">Concluir</button>
                </div>
                <div class="item-badge-row">
                  <span class="source-tag">⬡ ${escapeHtml(action.metadata.project || 'sem projeto')}</span>
                  <span class="source-tag">◆ ${escapeHtml(action.metadata.source || 'vault')}${dueStr}</span>
                </div>
              </div>
            `
          }).join('')
        }
        actionsNode.innerHTML = html
      }
    }

    renderList('calendar', calendar.meetings || [], 'Nenhum evento carregado.', (meeting) => `
      <div class="item">
        <strong>${escapeHtml(meeting.start_time)} ${escapeHtml(meeting.title)}</strong>
        <span class="muted" style="font-size:11px;">${escapeHtml(meeting.date)} · ${escapeHtml(meeting.calendar_id || meeting.source || 'calendar')}</span>
      </div>
    `)
    
    // Render History list
    const meetingHistory = Array.isArray(history) ? history : (history.sessions || [])
    const histNode = document.getElementById('phoneMeetingsHistory')
    if (histNode) {
      if (!meetingHistory || meetingHistory.length === 0) {
        histNode.innerHTML = `<div class="item muted">Nenhuma reunião encontrada.</div>`
      } else {
        histNode.innerHTML = meetingHistory.map((m: any) => `
          <div class="item" style="cursor:pointer;" onclick="openPhoneMeetingDetail('${escapeHtml(m.file)}')">
            <strong>${escapeHtml(m.title || "Reunião Sem Título")}</strong>
            <span class="muted" style="font-size:11px;">${new Date(m.startedAt).toLocaleDateString('pt-BR')} · trechos: ${m.chunks || 0}</span>
          </div>
        `).join('')
      }
    }

    bindQuickButtons('[data-quick]')
    setText('actionsCount', String((actions.actions || []).length))
    setText('calendarCount', String((calendar.meetings || []).length))
    setText('notebook', `NotebookLM ${notebookLabel(notebook)}`)
    
    // Cloudflare limits progress
    const cfRisk = brain.cloudflare?.durable_object_risk || 'low'
    const cfPercent = brain.cloudflare?.durable_object_usage_percent || (cfRisk === 'high' ? 90 : (cfRisk === 'medium' ? 68 : 12))
    const cfBar = document.getElementById('phoneCfBar')
    if (cfBar) {
      cfBar.style.width = `${cfPercent}%`
      cfBar.style.background = cfRisk === 'high' ? 'var(--error)' : (cfRisk === 'medium' ? 'var(--warn)' : 'var(--accent)')
    }

    // Update next sync time
    if (brain.state?.last_run_at) {
      const lastSync = new Date(brain.state.last_run_at)
      const nextSync = new Date(lastSync.getTime() + 6 * 60 * 60 * 1000)
      setText('phoneNextSyncTime', `Próximo sync: ${nextSync.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} ${nextSync.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}`)
    }

    // Update G2 Agent settings
    if (brain.g2_agent) {
      setText('phoneG2Url', brain.g2_agent.url || 'http://127.0.0.1:4011/v1')
      setText('phoneG2Token', brain.g2_agent.token_preview || brain.g2_agent.token || '[not configured]')
    }

    // Update recommended doc
    const recBadge = document.getElementById('phoneRecommendedNote')
    if (recBadge) {
      if (meetingStatus.recommendedNote) {
        recBadge.style.display = 'block'
        setText('phoneRecDocTitle', meetingStatus.recommendedNote.title)
      } else {
        recBadge.style.display = 'none'
      }
    }

    // Set next meeting info
    const upcoming = (calendar.meetings || []).find((m: any) => {
      const dStr = m.date + 'T' + (m.start_time || '00:00') + ':00'
      return new Date(dStr).getTime() > Date.now()
    })
    if (upcoming) {
      document.getElementById('phoneNextMeeting')!.innerHTML = `
        Próxima reunião:<br>
        <strong>${escapeHtml(upcoming.title)}</strong><br>
        <span style="color:var(--accent); font-size:11px;">${escapeHtml(upcoming.start_time)} · ${escapeHtml(upcoming.date)}</span>
      `
    } else {
      setText('phoneNextMeeting', 'Sem próximas reuniões agendadas.')
    }

    // Update Workout Section on Phone
    const WEEK_DAYS: Record<string, string> = {
      seg: 'Segunda-feira',
      ter: 'Terça-feira',
      qua: 'Quarta-feira',
      qui: 'Quinta-feira',
      sex: 'Sexta-feira',
      sab: 'Sábado',
      dom: 'Domingo'
    }

    const activeCard = document.getElementById('phoneActiveWorkoutCard')
    if (activeCard) {
      if (workoutSession && workoutSession.active) {
        activeCard.style.display = 'block'
        setText('phoneWorkoutActiveTitle', `Treino Ativo: ${workoutSession.workout_name}`)
        setText('phoneWorkoutExerciseName', currentExerciseName || 'a confirmar')
        
        let prescription = ''
        if (workoutData.currentExercise) {
          const ex = workoutData.currentExercise
          const parts = []
          if (ex.sets != null) parts.push(`${ex.sets} séries`)
          if (ex.reps != null) parts.push(`${ex.reps} reps`)
          if (ex.rir != null) parts.push(`RIR ${ex.rir}`)
          if (ex.rest_seconds != null) parts.push(`descanso ${ex.rest_seconds}s`)
          prescription = parts.join(' | ')
        }
        setText('phoneWorkoutPrescription', prescription || 'Carregando detalhes do exercício.')
        
        const timerLabel = document.getElementById('phoneWorkoutRestLabel')
        if (timerLabel) {
          timerLabel.textContent = restRemainingSeconds > 0 
            ? `Descanso: ${restRemainingSeconds}s` 
            : 'Descanso: inativo'
        }
      } else {
        activeCard.style.display = 'none'
      }
    }

    const exerciseListNode = document.getElementById('phoneWorkoutExercises')
    const exerciseCountNode = document.getElementById('phoneWorkoutExerciseCount')
    if (exerciseListNode && workoutData.plan) {
      const workouts = workoutData.plan.workouts || []
      const selectedWorkout = workoutData.activeWorkout
        || workoutData.todayWorkout
        || workouts.find((w: any) => w.code === workoutSession?.workout_code)
        || workouts[0]
      const exercises = selectedWorkout?.exercises || []
      if (exerciseCountNode) exerciseCountNode.textContent = String(exercises.length)
      if (!selectedWorkout) {
        exerciseListNode.innerHTML = '<div class="item muted">Nenhum treino carregado.</div>'
      } else if (!exercises.length) {
        exerciseListNode.innerHTML = `<div class="item muted">Sem exercícios cadastrados para ${escapeHtml(selectedWorkout.name)}.</div>`
      } else {
        exerciseListNode.innerHTML = `
          <div class="item" style="border-color: var(--accent); background: rgba(39,224,138,.02);">
            <strong>${escapeHtml(selectedWorkout.name)}</strong>
            <span class="muted" style="font-size:11px;">${escapeHtml(selectedWorkout.focus || 'sem foco informado')}</span>
          </div>
          ${exercises.map((ex: any, idx: number) => {
            const parts = []
            if (ex.sets != null) parts.push(`${ex.sets} séries`)
            if (ex.reps != null) parts.push(`${ex.reps} reps`)
            if (ex.rir != null) parts.push(`RIR ${ex.rir}`)
            if (ex.rest_seconds != null) parts.push(`${ex.rest_seconds}s descanso`)
            const prescription = parts.length ? parts.join(' · ') : (ex.equipment_label || ex.equipment || 'sem prescrição')
            const isCurrent = workoutSession?.active && idx === workoutSession.current_exercise_index
            return `
              <div class="item" style="${isCurrent ? 'border-color: var(--accent); background: rgba(39,224,138,.03);' : ''}">
                <strong>${isCurrent ? '▶ ' : ''}${escapeHtml(ex.order || idx + 1)}. ${escapeHtml(ex.name)}</strong>
                <span class="muted" style="font-size:11px;">${escapeHtml(prescription)}</span>
                ${ex.notes ? `<span class="muted" style="font-size:10.5px;">${escapeHtml(ex.notes)}</span>` : ''}
              </div>
            `
          }).join('')}
        `
      }
    }

    const weeklyNode = document.getElementById('phoneWeeklyWorkouts')
    if (weeklyNode && workoutData.plan) {
      const schedule = workoutData.plan.weekly_schedule || {}
      const workouts = workoutData.plan.workouts || []
      
      const html = Object.entries(schedule).map(([dayKey, entry]: [string, any]) => {
        const workout = workouts.find((w: any) => w.id === entry.workout_id)
        const name = workout ? workout.name : 'a confirmar'
        const focus = workout ? `· ${workout.focus}` : ''
        const code = workout ? ` [Treino ${workout.code}]` : ''
        
        // Mark if this day is today
        const isTodayDay = workoutSession?.workout_code === workout?.code
        const todayStyle = isTodayDay ? 'border-color: var(--accent); background: rgba(39, 224, 138, 0.02);' : ''
        const todayBadge = isTodayDay ? ' <span class="pill ok" style="font-size: 8px; padding: 1px 4px; margin-left: 5px;">HOJE</span>' : ''

        return `
          <div class="item" style="${todayStyle}">
            <div style="display:flex; align-items:center;">
              <strong style="font-size: 12.5px;">${WEEK_DAYS[dayKey] || dayKey}: ${name}${code}</strong>
              ${todayBadge}
            </div>
            <span class="muted" style="font-size:11px;">${focus}</span>
          </div>
        `
      }).join('')
      weeklyNode.innerHTML = html || '<div class="item muted">Nenhuma programação semanal encontrada.</div>'
    }

    const startGridNode = document.getElementById('phoneStartWorkoutGrid')
    if (startGridNode && workoutData.plan) {
      const workouts = workoutData.plan.workouts || []
      startGridNode.innerHTML = workouts.map((w: any) => `
        <button data-workout-start="${escapeHtml(w.code)}" type="button" style="min-height:36px; font-size: 11.5px; font-weight: 600;">
          Treino ${escapeHtml(w.code)} (${escapeHtml(w.name.split(' - ').pop() || w.name)})
        </button>
      `).join('')
      
      document.querySelectorAll('[data-workout-start]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const code = (btn as HTMLElement).dataset.workoutStart
          executeWorkoutAction('start', code)
        })
      })
    }

    setText('phoneStatus', `Conectado · NotebookLM ${notebookLabel(notebook)}`)
    renderMobileProducts()
    
    if (!ui.recording) {
      updateGlassesHUD()
    }
  } catch (e: any) {
    recordAgentFailure(e)
    setText('phoneStatus', `Provider HTTP indisponivel: ${e.message || e}`)
  } finally {
    refreshPhoneInFlight = false
  }
}

async function executeQuick(id: string) {
  setText('phoneStatus', `Executando ${id}...`)
  try {
    const result = await api('/v1/quick-actions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, source: 'even_hub_app' }),
    })
    setText('phoneStatus', result.run ? `Sync ${result.run.status}` : 'Quick Action executada')
    await refreshPhone()
  } catch (e: any) {
    setText('phoneStatus', `Quick Action falhou: ${e.message || e}`)
  }
}

document.getElementById('refresh')?.addEventListener('click', () => {
  void Promise.allSettled([refreshPhone(true), refreshMobileProduct(currentView, true)])
})
refreshProviderLabels()
document.getElementById('providerSaveBtn')?.addEventListener('click', () => {
  try {
    saveConnectionSettingsFromInputs()
    setText('providerConnectionStatus', 'Configuracao salva. Reconectando relay online...')
    connect()
    setTimeout(() => { void testProviderConnection() }, 900)
  } catch (error: any) {
    setText('providerConnectionStatus', `Configuracao invalida: ${error?.message || error}`)
  }
})
document.getElementById('providerTestBtn')?.addEventListener('click', () => {
  try {
    saveConnectionSettingsFromInputs()
    connect()
    setTimeout(() => { void testProviderConnection() }, 900)
  } catch (error: any) {
    setText('providerConnectionStatus', `Configuracao invalida: ${error?.message || error}`)
  }
})
document.getElementById('voiceSettingsSaveBtn')?.addEventListener('click', async () => {
  const mode = document.getElementById('voiceAgentMode') as HTMLSelectElement | null
  try {
    const result = await api('/v1/voice/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: {
        agent_mode: mode?.value || 'automatic',
        agent_timeout_ms: 6000,
      } }),
    })
    voiceSettings = { ...(result.settings || voiceSettings), auto_start_on_glasses_launch: false, even_ai_listen: false }
    agentCircuit.setMode(selectedAgentMode())
    refreshAgentStatus()
    if (selectedAgentMode() === 'even_ai_only') scheduleAgentRecovery()
    setText('phoneStatus', `Pesquisa por voz explícita · ${selectedAgentMode()}.`)
  } catch (error: any) {
    setText('phoneStatus', `Falha ao salvar Even AI Listen: ${error?.message || error}`)
  }
})

let meetingControlPending: Promise<void> | null = null
async function executeMeetingControl(action: string) {
  // A slow provider must not turn repeated taps or HTTP→WebSocket fallback into
  // duplicate Pause/Stop actions. The server also enforces this invariant.
  if (meetingControlPending) return meetingControlPending
  meetingControlPending = executeMeetingControlOnce(action)
  try { await meetingControlPending } finally { meetingControlPending = null }
}

async function executeMeetingControlOnce(action: string) {
  try {
    if (action === 'pause' || action === 'stop' || action === 'reset') {
      flushMeetingAudio(`before_${action}`)
    }
    const status = await api('/v1/meeting/control', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, language: (document.getElementById('meetingLang') as HTMLSelectElement | null)?.value || 'auto' }),
    })
    ui.recording = !!status.recording
    ui.chunks = status.totalChunks || 0
    if (typeof status.audioConnected === 'boolean') ui.audioConnected = status.audioConnected
    if (typeof status.audioSource === 'string') ui.audioSource = status.audioSource
    if (typeof status.audioLevel === 'number') ui.audioLevel = status.audioLevel
    if (typeof status.g2Audio?.packets === 'number') ui.g2AudioPackets = status.g2Audio.packets
    if (typeof status.g2Audio?.bytes === 'number') ui.g2AudioBytes = status.g2Audio.bytes
    if (status.health) meetingHealth = status.health
    meetingTranslationEnabled = status.translationEnabled === true
    meetingTranslationLang = status.translationLang || meetingTranslationLang
    meetingDetectedLanguage = status.detectedLanguage || status.language || meetingDetectedLanguage
    if (status.recording && status.startedAt) {
      startedAtTime = new Date(status.startedAt).getTime()
    } else {
      startedAtTime = null
    }
    renderStatus()
    await syncMeetingAudioCapture()
  } catch (error: any) {
    // A timeout is ambiguous: the server may still complete the command. Do not
    // send the same destructive transition again over WebSocket.
    const ambiguousTimeout = /timeout|timed out|aborted/i.test(String(error?.message || error))
    if (ws?.readyState === WebSocket.OPEN && !ambiguousTimeout) {
      send({ type: 'gesture', action })
      setText('phoneStatus', `HTTP falhou; comando ${action} enviado pelo WebSocket fallback`)
    } else if (ambiguousTimeout) {
      setText('phoneStatus', `Even Brain ainda está concluindo ${action}. Não toque novamente.`)
    } else {
      setText('phoneStatus', `Comando de reuniao falhou: ${error?.message || error}`)
    }
  }
}

// Language selector: persist changes via the dedicated endpoint immediately
document.getElementById('meetingLang')?.addEventListener('change', async () => {
  const value = (document.getElementById('meetingLang') as HTMLSelectElement | null)?.value || 'auto'
  try {
    await api('/v1/meetings/language', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: value }),
    })
  } catch (error: any) {
    setText('phoneStatus', `Falha ao mudar idioma: ${error?.message || error}`)
  }
})

// Bind Record buttons
document.getElementById('phoneRecordBtn')?.addEventListener('click', () => {
  executeMeetingControl('start')
})
document.getElementById('phoneBtnPause')?.addEventListener('click', () => {
  executeMeetingControl('pause')
})
document.getElementById('phoneBtnStop')?.addEventListener('click', () => {
  // Show save confirmation modal
  const overlay = document.getElementById('confirmOverlay');
  if (overlay) overlay.style.display = 'flex';
})

// Confirmation buttons
document.getElementById('confirmYes')?.addEventListener('click', () => {
  const overlay = document.getElementById('confirmOverlay');
  if (overlay) overlay.style.display = 'none';
  executeMeetingControl('stop')
})
document.getElementById('confirmNo')?.addEventListener('click', () => {
  const overlay = document.getElementById('confirmOverlay');
  if (overlay) overlay.style.display = 'none';
})

// Profile switchers
document.getElementById('btnProfilePrimary')?.addEventListener('click', () => {
  phoneProfileSelected = 'primary'
  mobileWorkoutCode = ''
  loadMobileCache()
  document.getElementById('btnProfilePrimary')?.classList.remove('ghost')
  document.getElementById('btnProfilePrimary')?.classList.add('primary')
  document.getElementById('btnProfileSecondary')?.classList.remove('primary')
  document.getElementById('btnProfileSecondary')?.classList.add('ghost')
  refreshPhone()
})

document.getElementById('btnProfileSecondary')?.addEventListener('click', () => {
  phoneProfileSelected = 'secondary'
  mobileWorkoutCode = ''
  loadMobileCache()
  document.getElementById('btnProfileSecondary')?.classList.remove('ghost')
  document.getElementById('btnProfileSecondary')?.classList.add('primary')
  document.getElementById('btnProfilePrimary')?.classList.remove('primary')
  document.getElementById('btnProfilePrimary')?.classList.add('ghost')
  refreshPhone()
})

// Workout active controls
document.getElementById('phoneWorkoutBtnNext')?.addEventListener('click', () => {
  executeWorkoutAction('next')
})
document.getElementById('phoneWorkoutBtnRest')?.addEventListener('click', () => {
  executeWorkoutAction('rest-start')
})
document.getElementById('phoneWorkoutBtnEnd')?.addEventListener('click', () => {
  executeWorkoutAction('end')
})

// Start workout buttons
document.querySelectorAll('[data-workout-start]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const code = (btn as HTMLElement).dataset.workoutStart
    executeWorkoutAction('start', code)
  })
})

async function executeWorkoutAction(action: string, workoutCode?: string) {
  setText('phoneStatus', `Enviando comando de treino: ${action}...`)
  try {
    const res = await api('/v1/brain/workout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, workoutCode, profile: phoneProfileSelected })
    })
    setText('phoneStatus', res.message || 'Treino atualizado!')
    await refreshPhone()
  } catch (e: any) {
    setText('phoneStatus', `Erro no treino: ${e.message || e}`)
  }
}

async function refreshTodoBoard() {
  try {
    mobileToday = await api(`/v1/today?profile=${phoneProfileSelected}`)
    writeCacheDomain(localStorage, phoneProfileSelected, mobileLanguage(), 'today', mobileToday)
    renderMobileCockpit()
    if (!mobileMeetingState?.active) renderOptimisticG2Page()
  } catch { /* the board already on screen stays */ }
}

const TODO_DECISIONS: Record<string, string> = {
  accept: 'Accepted', done: 'Marked as done', ignore: 'Ignored', complete: 'Done', tomorrow: 'Moved to tomorrow',
}

/** The one place that answers a suggestion or finishes an action, for the phone and the glasses. */
async function decideTodo(id: string, decision: string, source: 'g2' | 'phone') {
  if (!id || !TODO_DECISIONS[decision]) return
  const board = mobileToday?.board
  const post = (path: string, method = 'POST', body: any = {}) => api(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const item = encodeURIComponent(id)
  // It leaves the screen at once. If the PC cannot be reached, the refresh
  // below (or the next one) brings it back, and the message says so.
  if (board) {
    const leaves = (entry: any) => entry?.id !== id
    const suggestions = (board.suggestions || []).filter(leaves)
    const actions = (board.actions || []).filter(leaves)
    mobileToday = { ...mobileToday, board: { ...board, suggestions, actions, counts: { ...board.counts, suggestions: suggestions.length, due: actions.filter((entry: any) => ['overdue', 'today'].includes(entry.when)).length } } }
  }
  renderMobileCockpit()
  if (source === 'g2') renderOptimisticG2Page()
  try {
    if (decision === 'complete') await post(`/v1/actions/${item}/complete`)
    else if (decision === 'tomorrow') {
      const base = String(board?.date || new Date().toISOString().slice(0, 10))
      await post(`/v1/actions/${item}`, 'PATCH', { dueDate: new Date(Date.parse(`${base}T12:00:00Z`) + 86400000).toISOString().slice(0, 10) })
    } else await post(`/v1/suggestions/${item}/${decision}`)
    transientStatus.push(TODO_DECISIONS[decision], 'confirmation', 2500)
  } catch {
    transientStatus.push('Not saved · PC unreachable', 'confirmation', 4000)
    setText('phoneStatus', 'Could not save that: the Even Brain PC did not answer.')
    if (board) mobileToday = { ...mobileToday, board }
  }
  await refreshTodoBoard()
}

async function completeActionRemote(fileOrId: string, id = '') {
  setText('phoneStatus', `Concluindo tarefa...`)
  await api('/v1/actions/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file: fileOrId, id: id || fileOrId })
  })
  setText('phoneStatus', 'Tarefa concluída!')
  await refreshPhone()
}

(window as any).completeActionById = async function(fileOrId: string) {
  try {
    await completeActionRemote(fileOrId)
  } catch (e: any) {
    setText('phoneStatus', `Erro ao concluir: ${e.message || e}`)
  }
}

loadMobileCache()
perfMark('cache-rendered')
void refreshMobileProduct('meeting', true)
setTimeout(() => { void refreshPhone() }, 750)

// Wait for the Even Hub SDK bridge, but never hang the whole app on it.
// If the bridge does not appear (plain browser, WebView injection delay, or
// Even Hub runtime issue) we fall back to a no-op bridge: the phone UI and the
// online relay WebSocket still work; only glasses rendering/audio is disabled.
function makeNoopBridge(): any {
  return {
    __noop: true,
    onLaunchSource() { /* noop */ },
    createStartUpPageContainer() { return Promise.resolve(-1) },
    rebuildPageContainer() { return Promise.resolve(false) },
    shutDownPageContainer() { return Promise.resolve(false) },
    textContainerUpgrade() { /* noop */ },
    audioControl() { return Promise.resolve() },
    onEvenHubEvent() { return () => { /* noop */ } },
    onDeviceStatusChanged() { /* noop */ },
    getDeviceInfo() { return Promise.resolve(null) },
  }
}

async function waitForBridgeWithTimeout(timeoutMs = 10000) {
  try {
    const winner = await Promise.race([
      waitForEvenAppBridge(),
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ])
    if (winner) return winner
  } catch (error: any) {
    lastApiErrors = [`bridge: ${error?.message || error}`, ...lastApiErrors].slice(0, 6)
  }
  setText('phoneStatus', 'Ponte Even Hub indisponível: modo telefone (sem display G2).')
  return makeNoopBridge()
}

const bridge = await waitForBridgeWithTimeout()
const bridgeAvailable = !(bridge as any).__noop
perfMark('bridge-ready', { available: bridgeAvailable })
if (bridgeAvailable && typeof (bridge as any).setLocalStorage === 'function') {
  const vmToken = readVmRelayToken()
  if (vmToken) {
    void (bridge as any).setLocalStorage('evenBrainVmRelayToken', vmToken).catch(() => { /* noop */ })
  }
}
g2GestureRouter = new G2GestureRouter({
  click: Number(OsEventTypeList.CLICK_EVENT),
  doublePress: Number(OsEventTypeList.DOUBLE_CLICK_EVENT),
  swipeUp: Number(OsEventTypeList.SCROLL_TOP_EVENT),
  swipeDown: Number(OsEventTypeList.SCROLL_BOTTOM_EVENT),
  // Present from Even App 2.2.9 / SDK 0.0.14. The literal fallbacks keep the
  // fix working if an older SDK build is ever bundled, and an older host
  // simply never emits them.
  longPress: Number((OsEventTypeList as any).LONG_PRESS_EVENT ?? 9),
  longPressRelease: Number((OsEventTypeList as any).LONG_PRESS_RELEASE_EVENT ?? 10),
})
bridge.onLaunchSource((source: any) => {
  if (source === 'glassesMenu') {
    setText('phoneStatus', 'Aberto pelos oculos. Deslize entre Overview, Search, Workout, System e Meetings.')
  } else if (source === 'appMenu') {
    setText('phoneStatus', 'Aberto pelo app.')
  }
})

// Four stable containers on the 576×288 green canvas. The narrow focus body is
// a real centered region; the wide body remains the single input capture.
const sharedG2Contract = {
  canvas: { width: 576, height: 288 },
  containers: {
    status: { id: 3, name: 'status', x: 0, y: 0, width: 576, height: 52, borderColor: 5 },
    body: { id: 1, name: 'transcript', x: 0, y: 56, width: 576, height: 190, borderColor: 5 },
    footer: { id: 2, name: 'qa', x: 0, y: 250, width: 576, height: 38, borderColor: 5 },
  },
  pages: G2_PAGE_FALLBACK_IDS.map((id, index) => ({ id, index, title: G2_PAGE_FALLBACK_TITLES[index], primary: true })),
  primaryPages: G2_PAGE_FALLBACK_IDS,
}
// The mobile client owns the five-page identity. The frozen HTTP provider has
// a separate four-page contract and must never replace this list.
function resolveG2Pages(contract: any) {
  const pages = Array.isArray(contract?.pages) ? contract.pages : []
  if (!pages.length) return
  G2_PAGE_IDS = pages.map((p: any) => String(p.id))
  G2_PAGE_INDEX = Object.fromEntries(G2_PAGE_IDS.map((id, i) => [id, i]))
}
resolveG2Pages(sharedG2Contract)

const statusLayout = sharedG2Contract.containers.status
const bodyLayout = sharedG2Contract.containers.body
const footerLayout = sharedG2Contract.containers.footer
const statusC = new TextContainerProperty({
  xPosition: statusLayout.x, yPosition: statusLayout.y, width: statusLayout.width, height: statusLayout.height,
  borderWidth: 0, borderColor: statusLayout.borderColor, paddingLength: 4,
  containerID: statusLayout.id, containerName: statusLayout.name,
  content: 'Conectando...',
  isEventCapture: 0,
})
const transcriptC = new TextContainerProperty({
  xPosition: bodyLayout.x, yPosition: bodyLayout.y, width: bodyLayout.width, height: bodyLayout.height,
  borderWidth: 0, borderColor: bodyLayout.borderColor, paddingLength: 4,
  containerID: bodyLayout.id, containerName: bodyLayout.name,
  content: HINT,
  isEventCapture: 1, // exactly one container captures input
})
const qaC = new TextContainerProperty({
  xPosition: footerLayout.x, yPosition: footerLayout.y, width: footerLayout.width, height: footerLayout.height,
  borderWidth: 1, borderColor: footerLayout.borderColor, paddingLength: 4,
  containerID: footerLayout.id, containerName: footerLayout.name,
  content: 'QA: aguardando perguntas...',
  isEventCapture: 0,
})

const pageContainerDefinition = { containerTotalNum: 3, textObject: [statusC, transcriptC, qaC] }
startupAttempted = true
const result = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(pageContainerDefinition))
console.log('Page created:', result === 0 ? 'success' : `failed (${result})`)
if (result !== 0 && bridgeAvailable) {
  setText('phoneStatus', `Display G2 startup returned ${result}; waiting for a safe rebuild.`)
}

type G2BodyLayout = { x: number; y: number; width: number; height: number }
type G2Layout = {
  mode: string
  body: G2BodyLayout
  showStatus: boolean
  showFooter: boolean
  status?: G2BodyLayout
  // The elapsed clock's own container, or null when nothing is recording.
  timer?: (G2BodyLayout & { id: number; name: string }) | null
  // A chart screen's image container (Health sleep, Cockpit week), or null.
  image?: (G2BodyLayout & { id: number; name: string }) | null
}

const WIDE_LAYOUT: G2Layout = {
  mode: 'wide',
  body: { x: bodyLayout.x, y: bodyLayout.y, width: bodyLayout.width, height: bodyLayout.height },
  showStatus: true,
  showFooter: true,
  status: { x: statusLayout.x, y: statusLayout.y, width: statusLayout.width, height: statusLayout.height },
  timer: null,
}
let appliedG2Layout: G2Layout = WIDE_LAYOUT
let layoutRebuildInFlight = false
let pendingLayout: G2Layout | null = null

function boxKey(box?: G2BodyLayout | null) {
  return box ? `${box.x},${box.y},${box.width},${box.height}` : 'none'
}

function sameLayout(a: G2Layout, b: G2Layout) {
  return a.mode === b.mode
    && a.showStatus === b.showStatus
    && a.showFooter === b.showFooter
    && boxKey(a.body) === boxKey(b.body)
    && boxKey(a.status) === boxKey(b.status)
    // Only the timer's presence and geometry belong here — its *text* changes
    // every second and must never trigger a page rebuild.
    && boxKey(a.timer) === boxKey(b.timer)
    && boxKey(a.image) === boxKey(b.image)
}

function buildPageDefinition(layout: G2Layout) {
  // The body is always present and always captures input: an empty or absent
  // capture container is what silently kills the touchpad.
  const body = new TextContainerProperty({
    xPosition: layout.body.x, yPosition: layout.body.y, width: layout.body.width, height: layout.body.height,
    borderWidth: 0, borderColor: bodyLayout.borderColor, paddingLength: layout.mode === 'focus' ? 6 : 4,
    containerID: bodyLayout.id, containerName: bodyLayout.name,
    content: renderedContainerText.get(1) || 'Even Brain',
    isEventCapture: 1,
  })
  const objects: any[] = [body]
  if (layout.showStatus) {
    // Narrowed when the clock is present so the two never share pixels.
    const status = layout.status || { x: statusLayout.x, y: statusLayout.y, width: statusLayout.width, height: statusLayout.height }
    objects.unshift(new TextContainerProperty({
      xPosition: status.x, yPosition: status.y, width: status.width, height: status.height,
      borderWidth: 0, borderColor: statusLayout.borderColor, paddingLength: 4,
      containerID: statusLayout.id, containerName: statusLayout.name,
      content: renderedContainerText.get(3) || '',
      isEventCapture: 0,
    }))
  }
  if (layout.timer) {
    // Top-right corner, present for the whole recording in both Focus and Wide,
    // so the elapsed time is always in the same place. A separate container is
    // the only way to pin text to the right edge: the firmware has no alignment.
    objects.push(new TextContainerProperty({
      xPosition: layout.timer.x, yPosition: layout.timer.y, width: layout.timer.width, height: layout.timer.height,
      borderWidth: 0, borderColor: statusLayout.borderColor, paddingLength: 2,
      containerID: layout.timer.id, containerName: layout.timer.name,
      content: renderedContainerText.get(layout.timer.id) || '',
      isEventCapture: 0,
    }))
  }
  if (layout.showFooter) {
    objects.push(new TextContainerProperty({
      xPosition: footerLayout.x, yPosition: footerLayout.y, width: footerLayout.width, height: footerLayout.height,
      borderWidth: 1, borderColor: footerLayout.borderColor, paddingLength: 4,
      containerID: footerLayout.id, containerName: footerLayout.name,
      content: renderedContainerText.get(2) || '',
      isEventCapture: 0,
    }))
  }
  const definition: any = { containerTotalNum: objects.length, textObject: objects }
  // A chart screen adds one image container beside the text column. The SDK
  // creates it empty; sendChartImage fills it once the rebuild has landed.
  if (layout.image && typeof ImageContainerProperty === 'function') {
    definition.imageObject = [new ImageContainerProperty({
      xPosition: layout.image.x, yPosition: layout.image.y, width: layout.image.width, height: layout.image.height,
      containerID: layout.image.id, containerName: layout.image.name,
    })]
    definition.containerTotalNum += 1
  }
  // Every rebuild has to re-send the menu. The SDK is explicit that an OMITTED
  // menuObject clears the custom menu and restores the OS default — so a Focus
  // to Wide switch, or the timer appearing, would silently delete the meeting
  // actions if this were attached anywhere but here.
  const menu = buildContextualMenu()
  if (menu) definition.menuObject = menu
  return definition
}

// Cleared only when the host rejects a page that carried a menu, so an older
// Even App build degrades to the previous gesture-only navigation instead of
// failing to render at all.
let contextualMenuSupported = true
let lastContextualMenuKey = ''

function buildContextualMenu(): any {
  if (!contextualMenuSupported) return null
  if (typeof MenuContainerProperty !== 'function' || typeof MenuItemProperty !== 'function') return null
  let items: Array<{ id: number; name: string }> = []
  try {
    items = g2DisplayCore.contextualMenu(localG2State(), localG2Context()).items || []
  } catch {
    return null
  }
  if (!items.length) return null
  const container = new MenuContainerProperty({
    menuItems: items.map((item) => new MenuItemProperty({ itemID: item.id, itemName: item.name })),
  })
  // Validate before the bridge call: an over-long label or a duplicate id makes
  // firmware reject the WHOLE page, which would take the display down rather
  // than just the menu.
  const result = validateEvenHubPageContainerMenu({ menuObject: container } as any)
  if (result.valid !== true) {
    setText('phoneStatus', `G2 contextual menu rejected locally: ${(result as any).code}`)
    return null
  }
  return container
}

async function applyG2Layout(layout: G2Layout) {
  if (sameLayout(layout, appliedG2Layout)) return
  if (!startupAttempted || !bridgeAvailable) { appliedG2Layout = layout; return }
  if (layoutRebuildInFlight) { pendingLayout = layout; return }
  layoutRebuildInFlight = true
  try {
    const definition = buildPageDefinition(layout)
    const rebuilt = await bridge.rebuildPageContainer(new RebuildPageContainer(definition))
    if (rebuilt) {
      appliedG2Layout = layout
      // A rebuilt page starts from the content in the definition, so the local
      // mirror has to be dropped or the next upgrade would be deduped away.
      renderedContainerText.clear()
      // A new page has an empty image container, whatever was sent before.
      sentChartKey = ''
      perfMark('g2-layout-applied', { mode: layout.mode, x: layout.body.x, y: layout.body.y, w: layout.body.width, h: layout.body.height })
      renderOptimisticG2Page()
    }
  } catch (error: any) {
    setText('phoneStatus', `G2 layout change failed: ${error?.message || error}`)
  } finally {
    layoutRebuildInFlight = false
    const next = pendingLayout
    pendingLayout = null
    if (next) void applyG2Layout(next)
    else void sendChartImage()
  }
}

// --- Chart images --------------------------------------------------------------
// One image send at a time, never during a page rebuild (an image sent into a
// container that is being recreated is lost), and only when the chart changed.
// A send takes ~300 ms over BLE; the latest chart wins if several queue up.
let wantedChart: { key: string; spec: any; container: { id: number; name: string } } | null = null
let sentChartKey = ''
let chartSendInFlight = false

function noteChart(render: any) {
  const chart = render?.chart
  wantedChart = chart && render?.layout?.image ? { key: String(chart.key), spec: chart.spec, container: chart.container } : null
  if (wantedChart && wantedChart.key !== sentChartKey) void sendChartImage()
}

async function sendChartImage() {
  if (chartSendInFlight || layoutRebuildInFlight) return
  const chart = wantedChart
  if (!chart || chart.key === sentChartKey || !appliedG2Layout.image) return
  if (!startupAttempted || !bridgeAvailable || typeof (bridge as any).updateImageRawData !== 'function') return
  const drawn = g2Chart.renderChart(chart.spec)
  if (!drawn) return
  chartSendInFlight = true
  try {
    const result = await (bridge as any).updateImageRawData(new ImageRawDataUpdate({
      containerID: chart.container.id,
      containerName: chart.container.name,
      imageData: Array.from(drawn.png as Uint8Array),
    }))
    const ok = String(result) === 'success' || result === true || result === 0
    if (ok) sentChartKey = chart.key
    else setText('phoneStatus', `G2 chart image not shown (${String(result)}); the text column still has the numbers.`)
    perfMark('g2-chart-image', { kind: chart.spec?.kind, bytes: drawn.png.length, result: String(result) })
    if (String((import.meta as any).env?.VITE_G2_SIMULATOR_TRACE || '') === '1') console.info(`[EvenBrainG2] chart kind=${chart.spec?.kind} bytes=${drawn.png.length} result=${String(result)}`)
  } catch (error: any) {
    setText('phoneStatus', `G2 chart image failed: ${error?.message || error}`)
  } finally {
    chartSendInFlight = false
    // A newer chart may have been asked for while this one was on the wire.
    if (wantedChart && wantedChart.key !== sentChartKey && wantedChart.key !== chart.key) void sendChartImage()
  }
}

async function rebuildG2Page() {
  if (!startupAttempted || !bridgeAvailable) return false
  const attemptedWithMenu = contextualMenuSupported
  try {
    const rebuilt = await bridge.rebuildPageContainer(new RebuildPageContainer(buildPageDefinition(appliedG2Layout)))
    if (rebuilt) {
      renderedContainerText.clear()
      lastContextualMenuKey = contextualMenuKey()
      renderOptimisticG2Page()
      return true
    }
    // A host that predates the menu protocol rejects the whole page rather than
    // the menu alone. Degrading to gesture-only navigation is strictly better
    // than a blank display, and it happens once per session, not per rebuild.
    if (attemptedWithMenu) {
      contextualMenuSupported = false
      setText('phoneStatus', 'G2 contextual menu unsupported by this Even App build — using gestures only.')
      return rebuildG2Page()
    }
    return false
  } catch (error: any) {
    if (attemptedWithMenu) {
      contextualMenuSupported = false
      setText('phoneStatus', `G2 contextual menu unsupported (${error?.message || error}) — using gestures only.`)
      return rebuildG2Page()
    }
    setText('phoneStatus', `G2 rebuild failed: ${error?.message || error}`)
    return false
  }
}

function contextualMenuKey() {
  if (!contextualMenuSupported) return ''
  try {
    const items = g2DisplayCore.contextualMenu(localG2State(), localG2Context()).items || []
    return items.map((item: any) => `${item.id}:${item.name}`).join('|')
  } catch {
    return ''
  }
}

// Menu labels are state-dependent — Pause becomes Resume, Show transcript
// becomes Hide — and the SDK has no way to patch one item, so a changed menu
// means a page rebuild. That is a BLE round trip, so it happens only when the
// menu actually changed, never on the per-second timer repaint.
let contextualMenuSyncInFlight = false
/**
 * Refresh the OS menu when its labels have gone stale.
 *
 * This deliberately does NOT run from the render path. Changing the menu means
 * rebuilding the page, and a rebuild clears `renderedContainerText` — the local
 * mirror of what the display is currently showing. Doing that anywhere near a
 * `textContainerUpgrade` lets an upgrade write into the mirror after the clear;
 * the mirror then claims a container holds text the device never received, the
 * next identical frame is deduped away, and that frame never appears.
 *
 * Measured against the simulator regression, which is the only harness that
 * exercises real serialized bridge traffic:
 *
 *   baseline (no menu)                     3/3 pass
 *   rebuild fired from the render flush    1/3 pass
 *   rebuild awaited in the render chain    2/3 pass
 *   rebuild on its own tick, this version  3/3 pass
 *
 * So it runs on the existing one-second tick instead, and only when the render
 * pipeline is completely idle. Menu labels changing a beat late is invisible;
 * a dropped frame is not.
 */
async function syncContextualMenu() {
  if (!contextualMenuSupported || contextualMenuSyncInFlight) return
  if (!startupAttempted || !bridgeAvailable) return
  // Never while there is text in flight or queued.
  if (renderFlushScheduled || pendingContainerText.size) return
  const key = contextualMenuKey()
  if (key === lastContextualMenuKey) return
  contextualMenuSyncInFlight = true
  try {
    await rebuildG2Page()
  } finally {
    contextualMenuSyncInFlight = false
  }
}

function clampHudContent(containerID: number, content: string) {
  const source = containerID === 2 ? String(content || '').replace(/\s*\n\s*/g, ' · ') : String(content || '')
  const wrapLine = (value: string) => {
    const words = value.trim().split(/\s+/).filter(Boolean)
    if (!words.length) return ['']
    const lines: string[] = []
    let line = ''
    for (const word of words) {
      if (!line) line = word
      else if (`${line} ${word}`.length <= 58) line += ` ${word}`
      else { lines.push(line.slice(0, 58)); line = word }
    }
    if (line) lines.push(line.slice(0, 58))
    return lines
  }
  const originalLines = source.replace(/\r/g, '').split('\n')
  const text = (containerID === 1 ? originalLines.flatMap(wrapLine) : originalLines.map((line) => line.slice(0, 58))).join('\n')
  // Container 5 is the corner clock: a handful of characters, never wrapped.
  const max = containerID === 3 ? 70 : (containerID === 2 ? 58 : (containerID === 5 ? 12 : 330))
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const renderedContainerText = new Map<number, string>()
const pendingContainerText = new Map<number, { name: string; content: string }>()
let renderFlushScheduled = false
let renderRequestedRevision = 0
let renderChain: Promise<void> = Promise.resolve()

function upgrade(containerID: number, containerName: string, content: string) {
  const bounded = clampHudContent(containerID, content)
  if (renderedContainerText.get(containerID) === bounded && !pendingContainerText.has(containerID)) return
  pendingContainerText.set(containerID, { name: containerName, content: bounded })
  renderRequestedRevision += 1

  // Update the phone preview immediately; physical upgrades remain serialized.
  if (containerID === 3) {
    const el = document.getElementById('g2PreviewHeader')
    if (el) el.textContent = bounded
  } else if (containerID === 1) {
    const el = document.getElementById('g2PreviewBody')
    if (el) el.textContent = bounded
  } else if (containerID === 2) {
    const el = document.getElementById('g2PreviewFooter')
    if (el) el.textContent = bounded
  }
  if (!renderFlushScheduled) {
    renderFlushScheduled = true
    queueMicrotask(flushG2Render)
  }
}

function flushG2Render() {
  renderFlushScheduled = false
  const revision = renderRequestedRevision
  const patches = [...pendingContainerText.entries()]
  pendingContainerText.clear()
  renderChain = renderChain.then(async () => {
    // Coalesce queued frames before starting bridge work. An already-running
    // bridge update completes, but an obsolete waiting frame never commits.
    if (revision < renderRequestedRevision && pendingContainerText.size) return
    let changed = false
    for (const [containerID, patch] of patches) {
      if (renderedContainerText.get(containerID) === patch.content) continue
      try {
        await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID, containerName: patch.name, content: patch.content }))
        renderedContainerText.set(containerID, patch.content)
        send({ type: 'hud_upgrade', source: 'even_hub_app', containerID, containerName: patch.name, content: patch.content })
        changed = true
      } catch (error: any) {
        setText('providerConnectionStatus', `Falha ao atualizar display: ${error?.message || error}`)
      }
    }
    if (changed) {
      g2GestureRouter?.notifyTextRender()
      // Self-driven frames must never hide navigation. Voice search paints its
      // own progress states (STARTING then LISTENING) and a live meeting
      // repaints its elapsed time every second; either landing 80 ms before the
      // user's swipe was swallowing the one gesture that escapes the capture.
      // Only the render window is cleared — burst suppression stays in force.
      if (voiceSearchCaptureActive() || mobileMeetingState?.active) g2GestureRouter?.clearRenderCooldown()
      sendG2State('render')
      perfMark('g2-render-commit', { revision })
    }
  }).finally(() => {
    if (pendingContainerText.size && !renderFlushScheduled) {
      renderFlushScheduled = true
      queueMicrotask(flushG2Render)
    }
  })
}

function sendG2State(reason: string) {
  send({
    type: 'g2_state',
    sessionId: g2SessionId,
    reason,
    state: {
      activePage,
      route: g2Route,
      history: g2History,
      selectedItemIndex,
      sectionIndex: g2SectionIndex,
      semanticPageIndex: g2SemanticPageIndex,
      summaryPeriod: g2SummaryPeriod,
      projectId: g2ProjectId,
      workoutCode: g2WorkoutCode,
      exerciseId: g2ExerciseId,
      serviceId: g2ServiceId,
      revision: g2Revision,
      workoutSubMenu,
      workoutProfileSelected,
      voiceSearchListening,
      searchStatus: g2SearchStatus,
      searchRequestId: g2SearchRequestId,
      currentPage: `${activePage + 1}/${G2_PAGE_IDS.length}`,
      lastGesture: lastGestureDebug,
      lastSearchAnswer,
      lastSearchOrigin,
      lastSearchQuestion,
      lastSearchSourceType,
      lastSearchShortAnswer,
      lastSearchSources,
      lastSearchRelated,
      glassesBattery,
      isWearingGlasses,
      lastApiError: lastApiErrors[0] || '',
    },
  })
}

const sharedFramesByPage = new Map<string, any>()

function applySharedSimulatorFrame(simulator: any, reason = 'shared_core') {
  const render = simulator?.render || simulator
  if (!render?.containers) return false
  const page = render.page || {}
  const incomingRevision = Number(page.revision ?? 0)
  if (reason !== 'local_core' && incomingRevision < g2Revision) return false
  if (reason === 'shared_render' && incomingRevision === g2Revision && String(page.route || g2Route) !== g2Route) return false
  activePage = Number(page.index ?? activePage)
  g2Route = String(page.route || g2Route)
  g2History = Array.isArray(page.history) ? page.history : g2History
  g2SearchStatus = String(page.searchStatus || g2SearchStatus)
  g2SearchRequestId = Number(page.searchRequestId ?? g2SearchRequestId)
  selectedItemIndex = Number(page.selectedItemIndex ?? selectedItemIndex)
  g2SectionIndex = Number(page.sectionIndex ?? g2SectionIndex)
  g2SemanticPageIndex = Number(page.semanticPageIndex ?? g2SemanticPageIndex)
  if (page.summaryPeriod === 'day' || page.summaryPeriod === 'week') g2SummaryPeriod = page.summaryPeriod
  g2ProjectId = String(page.projectId ?? g2ProjectId)
  g2WorkoutCode = String(page.workoutCode ?? g2WorkoutCode)
  g2ExerciseId = String(page.exerciseId ?? g2ExerciseId)
  g2ServiceId = String(page.serviceId ?? g2ServiceId)
  g2ReaderItemId = String(page.readerItemId ?? g2ReaderItemId)
  g2TodoId = String(page.todoId ?? g2TodoId)
  g2ReaderKind = page.readerKind === 'conversation' ? 'conversation' : (page.readerKind === 'document' ? 'document' : g2ReaderKind)
  g2Revision = Number(page.revision ?? g2Revision)
  workoutSubMenu = page.workoutSubMenu || workoutSubMenu
  workoutProfileSelected = page.workoutProfileSelected || workoutProfileSelected
  const layout: G2Layout = render.layout || WIDE_LAYOUT
  if (!sameLayout(layout, appliedG2Layout)) void applyG2Layout(layout)
  noteChart(render)
  // The body is the touch target. Handing it an empty string is what silently
  // killed the touchpad in the middle of a meeting, so it always gets text.
  upgrade(1, 'transcript', render.containers[1] || render.body || 'Even Brain')
  // In Focus these containers are not part of the page at all, so writing to
  // them would be an upgrade against a container that does not exist.
  if (layout.showStatus) upgrade(3, 'status', render.containers[3] || render.header || '')
  if (layout.showFooter) upgrade(2, 'qa', render.containers[2] || render.footer || '')
  if (layout.timer) upgrade(layout.timer.id, layout.timer.name, render.containers[layout.timer.id] || render.timer || '')
  sharedFramesByPage.set(`${g2Route}:${selectedItemIndex}:${g2SectionIndex}:${g2SemanticPageIndex}`, render)
  lastGestureDebug = `${reason} route=${g2Route} page=${activePage + 1}/${G2_PAGE_IDS.length} item=${selectedItemIndex}`
  if (reason === 'local_core' && String((import.meta as any).env?.VITE_G2_SIMULATOR_TRACE || '') === '1') {
    console.info(`[EvenBrainG2] frame route=${g2Route} page=${activePage + 1}/${G2_PAGE_IDS.length} revision=${g2Revision} header=${JSON.stringify(render.header)} body=${JSON.stringify(render.body)} footer=${JSON.stringify(render.footer)} layout=${render.layout ? `${render.layout.mode}@${render.layout.body.x},${render.layout.body.y},${render.layout.body.width}x${render.layout.body.height}` : "?"}`)
  }
  return true
}

function localG2State() {
  return {
    activePage,
    route: g2Route,
    history: g2History,
    selectedItemIndex,
    sectionIndex: g2SectionIndex,
    semanticPageIndex: g2SemanticPageIndex,
    summaryPeriod: g2SummaryPeriod,
    projectId: g2ProjectId,
    workoutCode: g2WorkoutCode,
    exerciseId: g2ExerciseId,
    serviceId: g2ServiceId,
    readerItemId: g2ReaderItemId,
    todoId: g2TodoId,
    readerKind: g2ReaderKind,
    revision: g2Revision,
    workoutProfileSelected,
    voiceSearchListening,
    searchStatus: g2SearchStatus,
    searchRequestId: g2SearchRequestId,
    lastSearchAnswer,
    lastSearchOrigin,
    lastSearchQuestion,
    lastSearchSourceType,
    lastSearchShortAnswer,
    lastSearchSources,
    lastSearchRelated,
    lastSearchPartial: voiceSearchPartial,
    lastSearchError: searchLocalError,
  }
}

function localG2Context() {
  const todayItems = Array.isArray(mobileToday?.meetingsToday?.items) ? mobileToday.meetingsToday.items : []
  const next = mobileToday?.nextMeeting
  const meetingKey = (item: any) => [item?.id, item?.date, item?.startTime || item?.start_time, item?.title].filter(Boolean).join('|')
  const calendar = next && !todayItems.some((item: any) => meetingKey(item) === meetingKey(next))
    ? [next, ...todayItems]
    : todayItems
  return {
    today: mobileToday || { nextMeeting: null, meetingsToday: { items: [] } },
    dateKey: mobileToday?.dateKey || '',
    calendarEvents: calendar,
    meetingListLabel: next?.date === mobileToday?.dateKey ? 'Today' : 'Upcoming',
    conversationsSummary: mobileSumexamples || { day: { total: 0, projects: [] }, week: { total: 0, projects: [] } },
    summaryHealth: mobileSummaryHealth,
    summaryStatusLine: summaryStatusLine(),
    workoutPlan: mobileWorkoutPlan || { workouts: [] },
    todayWorkout: mobileToday?.workoutPreview || null,
    reader: readerStore.context(),
    readerAutoScroll,
    readerWpm,
    health: healthStore.context(),
    workoutLog: workoutLog.context(),
    glassesBattery,
    systemHealth: mobileSystemHealth || { status: wsStateLabel(), services: [] },
    connectionPresence: ws?.readyState === WebSocket.OPEN ? 'connected' : 'attention',
    recording: Boolean(mobileMeetingState?.active),
    mobileMeeting: mobileMeetingActiveWithLiveElapsed(),
    mobileMeetingRecent: mobileMeetingState?.recent || [],
    mobileMeetingConnection,
    mobileMeetingAudioError,
    // Which layer of the capture chain is actually stuck. "Waiting for the
    // glasses microphone" was shown for all three failures at once — the phone
    // never opening the microphone, the glasses never sending PCM, and the
    // engine never receiving what the phone sent. They have three different
    // fixes, and the third is the one that looked like a dead microphone while
    // Search, which needs no engine session, heard perfectly.
    mobileMeetingMicRequested: mobileMeetingAudioRequested,
    mobileMeetingMicConfirmed: mobileMeetingAudioConfirmed,
    mobileMeetingAudioUnsent: mobileMeetingPendingAudio.size,
    mobileMeetingDisplayMode,
    mobileMeetingTranscriptVisible,
    transientStatus: transientStatus.snapshot(),
    mobileMeetingStarting: Boolean(mobileMeetingStartPending),
    mobileMeetingStartingMode: String(mobileMeetingStartPending?.mode || mobileMeetingPreferredMode),
    mobileMeetingError: mobileMeetingCommandError,
    nowMs: Date.now(),
  }
}

// The engine's elapsedMs is only correct at the instant it was snapshotted.
// Re-deriving it from startedAt/pausedMs/pausedAt makes the clock advance every
// second on both surfaces, and stop dead the moment the meeting ends.
// When the engine last told us this session exists. The clock below is only
// allowed to run forward from a state the engine has recently confirmed.
let mobileMeetingStateAt = 0
// When ANYTHING last arrived on the meeting socket — state, an ack, anything.
//
// A WebSocket can go half-open: `send()` keeps succeeding locally, nothing
// reaches the other end, nothing comes back, and `onclose` never fires. The
// client sent a heartbeat every five seconds and never once looked at the
// `mobile_meeting_heartbeat_ack` the engine sends back, so a dead link was
// completely invisible to it — the session froze, the clock kept climbing, and
// audio was "sent" into nothing. That is why the glasses said "waiting for the
// glasses microphone" while Search, which needs no engine session at all, heard
// everything perfectly.
let mobileMeetingLastInboundAt = 0
// Three missed heartbeat windows. Long enough that a slow link or a moment in
// a lift never freezes a real meeting; short enough that a dead link cannot
// keep a timer running for days.
const MOBILE_MEETING_STATE_STALE_MS = 20000

function mobileMeetingStateStale() {
  if (!mobileMeetingStateAt) return false
  return Date.now() - mobileMeetingStateAt > MOBILE_MEETING_STATE_STALE_MS
}

/**
 * Elapsed time for the live meeting badge.
 *
 * This used to be `Date.now() - startedAt`, unconditionally, for as long as the
 * client held an `active` object. Nothing ever cleared that object: the socket's
 * onclose set the connection to 'offline' and left the session in place. So a
 * relay that went away — or an engine that finished the session while the link
 * was down — left the phone counting upward forever. That is the 6990-minute
 * meeting: the engine had no such session at all, and the watchdog was working
 * perfectly; the zombie was entirely in this function.
 *
 * The clock now only advances while the engine is still confirming the session.
 * Once the state goes stale it freezes at its last trustworthy value, and the
 * UI says the link is gone rather than implying the meeting is still running.
 */
function liveElapsedMs(active: any) {
  if (!active?.startedAt) return 0
  const started = Date.parse(active.startedAt)
  if (!Number.isFinite(started)) return Number(active.elapsedMs || 0)
  if (!active.finishedAt && mobileMeetingStateStale()) {
    // Freeze, do not keep counting. The engine's own number is the last thing
    // anyone actually verified.
    const frozen = Number(active.elapsedMs || 0)
    if (frozen > 0) return frozen
    return Math.max(0, (mobileMeetingStateAt || started) - started)
  }
  const end = active.finishedAt ? Date.parse(active.finishedAt) : Date.now()
  const pausedNow = active.pausedAt ? Math.max(0, end - Date.parse(active.pausedAt)) : 0
  return Math.max(0, end - started - Number(active.pausedMs || 0) - pausedNow)
}

function mobileMeetingActiveWithLiveElapsed() {
  const active = mobileMeetingState?.active
  if (!active) return null
  // `stateUnconfirmed` is what stops the glasses drawing a running recording
  // for a session the engine stopped acknowledging. The session object is kept
  // — the user still needs Finish — but it is presented honestly.
  return { ...active, elapsedMs: liveElapsedMs(active), stateUnconfirmed: mobileMeetingStateStale() }
}

function renderOptimisticG2Page() {
  const render = g2DisplayCore.renderG2Display(localG2State(), localG2Context())
  applySharedSimulatorFrame(render, 'local_core')
  lastGestureDebug = `optimistic page=${G2_PAGE_IDS[activePage]} item=${selectedItemIndex}`
}

function applyLocalG2Gesture(gesture: string) {
  const before = localG2State()
  const reduced = g2DisplayCore.reduceGesture(before, gesture, localG2Context())
  const render = g2DisplayCore.renderG2Display(reduced.state, localG2Context())
  applySharedSimulatorFrame(render, 'local_core')
  return { before, effect: reduced.effect }
}

function enqueueSharedG2Gesture(_gesture: string, _stateBefore: any, _effectHandled = false) {
  // The installed app owns its complete five-product reducer. The legacy
  // browser/provider simulator intentionally remains on its frozen four-page
  // contract and is never allowed to reconcile or roll back mobile state.
}

async function syncSharedHudFromProvider() {
  return false
}

async function publishSearchResultToSharedCore(data: any) {
  const state = g2DisplayCore.applySearchResult(localG2State(), {
    ...data,
    question: data.question || lastSearchQuestion,
    answer: data.response,
  }, g2SearchRequestId)
  const render = g2DisplayCore.renderG2Display(state, localG2Context())
  applySharedSimulatorFrame(render, 'local_search_result')
}

// First G2 paint is cache/local-state driven; provider reconciliation is
// background work and cannot hold the display on a loading frame.
g2LayoutReady = true
renderOptimisticG2Page()
void syncSharedHudFromProvider()

function concatAudioChunks(chunks: Uint8Array[]) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  chunks.forEach((chunk) => {
    merged.set(chunk, offset)
    offset += chunk.length
  })
  return merged
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

// One frame of PCM from the host, in whatever shape it arrived.
//
// This used to be three lines that ended in `new Uint8Array(value || [])`, and
// that expression returns Uint8Array(0) for a base64 string — it reads the
// string as a length. The SDK's own type says the host sends base64
// ("宿主侧 Uint8List 经 JSON 后多为 number[] 或 base64 字符串"), so after an
// Even App update every frame arrived and every frame became zero bytes. Search
// answered "não ouvi áudio suficiente" every time and Conversation recorded
// nothing, with the microphone open and the glasses showing LISTENING.
//
// See tools/mobile_audio_frame.cjs — it also counts what it decoded, so the
// next host change is visible instead of silent.
function asUint8Array(value: any): Uint8Array {
  return audioFrame.decodeAudioFrame(value)
}

function pcmLevel(bytes: Uint8Array) {
  const samples = Math.floor(bytes.length / 2)
  if (!samples) return 0
  let sum = 0
  for (let i = 0; i < samples; i += 1) {
    let sample = bytes[i * 2] | (bytes[i * 2 + 1] << 8)
    if (sample & 0x8000) sample -= 0x10000
    sum += Math.abs(sample)
  }
  return Math.max(0, Math.min(1, (sum / samples) / 32768))
}

function sendMeetingAudioState(reason: string) {
  meetingAudioLastStateSentAt = Date.now()
  send({
    type: 'g2_audio_state',
    source: 'g2_glasses',
    reason,
    requested: meetingAudioRequested,
    active: meetingAudioActive,
    starting: meetingAudioStarting,
    packets: meetingAudioPackets,
    bytes: meetingAudioBytesSent,
    batches: meetingAudioBatches,
    queuedBytes: meetingAudioQueuedBytes,
    sampleRate: 16000,
    lastPacketAt: meetingAudioLastPacketAt ? new Date(meetingAudioLastPacketAt).toISOString() : null,
    audioLevel: meetingAudioLevel,
    error: meetingAudioLastError,
  })
}

function flushMeetingAudio(reason = 'timer') {
  if (!meetingAudioChunks.length) return
  if (ws?.readyState !== WebSocket.OPEN) {
    meetingAudioLastError = 'relay_offline'
    meetingAudioChunks = []
    meetingAudioQueuedBytes = 0
    meetingAudioQueuedPackets = 0
    sendMeetingAudioState(reason)
    return
  }
  const audio = concatAudioChunks(meetingAudioChunks)
  const packets = meetingAudioQueuedPackets
  meetingAudioChunks = []
  meetingAudioQueuedBytes = 0
  meetingAudioQueuedPackets = 0
  meetingAudioBatches += 1
  meetingAudioBytesSent += audio.length
  meetingAudioLastError = ''
  send({
    type: 'meeting_audio_chunk',
    source: 'g2_glasses',
    sampleRate: 16000,
    packets,
    bytes: audio.length,
    audioLevel: meetingAudioLevel,
    audioBase64: bytesToBase64(audio),
  })
  sendMeetingAudioState(reason)
}

function ingestMeetingAudioPcm(rawPcm: any) {
  if (!ui.recording || !meetingAudioRequested) return
  const pcm = asUint8Array(rawPcm)
  if (!pcm.length) return
  meetingAudioChunks.push(pcm)
  meetingAudioQueuedBytes += pcm.length
  meetingAudioQueuedPackets += 1
  meetingAudioPackets += 1
  meetingAudioLastPacketAt = Date.now()
  meetingAudioLevel = pcmLevel(pcm)
  meetingAudioActive = true
  if (meetingAudioQueuedBytes >= 32000) flushMeetingAudio('batch_full')
  if (Date.now() - meetingAudioLastStateSentAt > 1200) sendMeetingAudioState('packet')
}

function resetMeetingAudioCounters() {
  meetingAudioChunks = []
  meetingAudioQueuedBytes = 0
  meetingAudioQueuedPackets = 0
  meetingAudioPackets = 0
  meetingAudioBytesSent = 0
  meetingAudioBatches = 0
  meetingAudioLastPacketAt = 0
  meetingAudioLevel = 0
  meetingAudioLastError = ''
}

async function startMeetingAudioCapture() {
  if (!ui.recording || meetingAudioRequested || meetingAudioStarting) return
  resetMeetingAudioCounters()
  meetingAudioRequested = true
  meetingAudioStarting = true
  meetingAudioLastError = ''
  sendMeetingAudioState('starting')
  updateGlassesHUD()
  try {
    await bridge.audioControl(true, AudioInputSource.Glasses)
    meetingAudioActive = true
  } catch (error: any) {
    meetingAudioActive = false
    meetingAudioLastError = error?.message || String(error)
    setText('phoneStatus', `Audio G2 indisponivel: ${meetingAudioLastError}`)
  } finally {
    meetingAudioStarting = false
    sendMeetingAudioState(meetingAudioActive ? 'started' : 'failed')
    updateGlassesHUD()
  }
  if (!meetingAudioFlushTimer) {
    meetingAudioFlushTimer = setInterval(() => flushMeetingAudio('timer'), 750)
  }
  if (!meetingAudioStateTimer) {
    meetingAudioStateTimer = setInterval(() => sendMeetingAudioState('heartbeat'), 2500)
  }
}

async function stopMeetingAudioCapture(reason = 'stopped') {
  if (!meetingAudioRequested && !meetingAudioActive && !meetingAudioStarting) return
  meetingAudioRequested = false
  meetingAudioStarting = false
  flushMeetingAudio(reason)
  if (meetingAudioFlushTimer) { clearInterval(meetingAudioFlushTimer); meetingAudioFlushTimer = null }
  if (meetingAudioStateTimer) { clearInterval(meetingAudioStateTimer); meetingAudioStateTimer = null }
  if (!microphoneOwnedElsewhere('http_meeting')) {
    try { await bridge.audioControl(false) } catch { /* noop */ }
  }
  meetingAudioActive = false
  sendMeetingAudioState(reason)
  updateGlassesHUD()
}

async function syncMeetingAudioCapture() {
  if (ui.recording) {
    await startMeetingAudioCapture()
  } else {
    await stopMeetingAudioCapture('stopped')
  }
}

function selectedAgentMode(): AgentMode {
  const mode = String(voiceSettings.agent_mode || 'automatic')
  return mode === 'even_brain_only' || mode === 'even_ai_only' ? mode : 'automatic'
}

function refreshAgentStatus() {
  const status = agentCircuit.snapshot()
  const labels: Record<AgentMode, string> = {
    automatic: 'Automatic',
    even_brain_only: 'Even Brain only',
    even_ai_only: 'Even AI only',
  }
  const stateLabel = status.mode === 'even_ai_only'
    ? 'Even AI nativo'
    : status.state === 'closed'
      ? 'Even Brain principal'
      : status.state === 'half_open'
        ? 'Testando recuperação do Even Brain'
        : 'Fallback Even AI ativo'
  setText('voiceAgentStatus', `${labels[status.mode]} · ${stateLabel}`)
  const select = document.getElementById('voiceAgentMode') as HTMLSelectElement | null
  if (select && select.value !== status.mode) select.value = status.mode
}

function scheduleAgentRecovery() {
  if (agentRecoveryTimer) clearTimeout(agentRecoveryTimer)
  const snapshot = agentCircuit.snapshot()
  if (snapshot.mode !== 'automatic' || snapshot.state === 'closed') return
  const delay = Math.max(1000, snapshot.nextProbeAt - Date.now())
  agentRecoveryTimer = setTimeout(() => { void probeAgentRecovery() }, delay)
}

async function probeAgentRecovery() {
  if (!agentCircuit.canProbe()) {
    scheduleAgentRecovery()
    return
  }
  try {
    await api('/health', { signal: AbortSignal.timeout(6000) })
    const restored = agentCircuit.recordSuccess()
    refreshAgentStatus()
    if (restored) {
      setText('phoneStatus', 'Even Brain restaurado. As próximas perguntas usarão o Even Brain.')
      return
    }
  } catch (error) {
    agentCircuit.markProbeFailed(error)
    refreshAgentStatus()
  }
  scheduleAgentRecovery()
}

async function releaseToNativeEvenAi(reason: string) {
  lastSearchAnswer = 'Even Brain offline. Controle devolvido ao Even AI nativo; diga “Hey Even” novamente.'
  lastSearchOrigin = 'even_ai'
  setText('phoneStatus', `Fallback Even AI: ${reason}`)
  refreshAgentStatus()
  updateGlassesHUD()
  scheduleAgentRecovery()
  try {
    await bridge.shutDownPageContainer(1)
  } catch (error: any) {
    setText('phoneStatus', `Fallback selecionado, mas não consegui fechar a página: ${error?.message || error}`)
  }
}

function recordAgentFailure(error: unknown) {
  const opened = agentCircuit.recordFailure(error)
  refreshAgentStatus()
  if (opened) void releaseToNativeEvenAi(String((error as any)?.message || error || 'agent indisponível'))
  return opened
}

function clearSearchAckTimer() {
  if (searchAckTimer) clearTimeout(searchAckTimer)
  searchAckTimer = null
}

function armSearchAckTimer() {
  clearSearchAckTimer()
  const timeoutMs = Math.max(3000, Math.min(15000, Number(voiceSettings.agent_timeout_ms || 6000)))
  searchAckTimer = setTimeout(() => {
    if (!pendingVoiceSearch) return
    const timedOut = new Error(`Even Brain timeout após ${timeoutMs}ms`)
    if (pendingVoiceSearch.attempts < 1 && ws?.readyState === WebSocket.OPEN) {
      // A retry is not a second failure. Counting it as one was half of the
      // two-strike total that opened the circuit on a single slow search.
      pendingVoiceSearch.attempts += 1
      setTimeout(() => {
        if (!pendingVoiceSearch || ws?.readyState !== WebSocket.OPEN) return
        send(pendingVoiceSearch.payload)
        armSearchAckTimer()
      }, 1000)
      return
    }
    pendingVoiceSearch = null
    g2SearchStatus = 'error'
    lastSearchAnswer = 'O Even Brain não respondeu. Toque para perguntar de novo.'
    lastSearchOrigin = 'error'
    searchLocalError = 'Even Brain did not answer'
    recordAgentFailure(timedOut)
    renderMobileSearch()
    renderOptimisticG2Page()
  }, timeoutMs)
}

function armSearchResultTimer() {
  clearSearchAckTimer()
  const timeoutMs = Math.max(8000, Math.min(60000, Number(voiceSettings.search_timeout_ms || 28000)))
  const requestId = pendingVoiceSearch?.requestId
  searchAckTimer = setTimeout(() => {
    if (!pendingVoiceSearch || pendingVoiceSearch.requestId !== requestId) return
    const error = new Error(`Even Brain search timeout após ${timeoutMs}ms`)
    // Exactly one failure per failed search, and the query is released so the
    // next press starts cleanly instead of inheriting a dead request.
    pendingVoiceSearch = null
    g2SearchStatus = 'error'
    lastSearchAnswer = `A pesquisa não respondeu em ${Math.round(timeoutMs / 1000)}s. Toque para perguntar de novo.`
    lastSearchOrigin = 'error'
    searchLocalError = `No answer after ${Math.round(timeoutMs / 1000)}s`
    recordAgentFailure(error)
    renderMobileSearch()
    renderOptimisticG2Page()
  }, timeoutMs)
}

// Roughly once a second, hand the audio captured so far to the mobile
// transcriber and show whatever it heard. Each request carries the whole buffer
// so the text is a coherent sentence rather than a stream of fragments, and a
// stale reply can never overwrite a newer one.
const SEARCH_PARTIAL_INTERVAL_MS = 1100
const SEARCH_PARTIAL_MIN_NEW_BYTES = 12000 // ~375 ms of 16 kHz mono PCM

function clearVoiceSearchPartial() {
  voiceSearchPartial = ''
  voiceSearchPartialSeq += 1
  voiceSearchPartialApplied = voiceSearchPartialSeq
  voiceSearchPartialInFlight = false
  voiceSearchPartialBytesAt = 0
}

function stopVoiceSearchPartials() {
  if (voiceSearchPartialTimer) { clearInterval(voiceSearchPartialTimer); voiceSearchPartialTimer = null }
  voiceSearchPartialInFlight = false
}

function requestVoiceSearchPartial() {
  if (!voiceSearchListening || voiceSearchPartialInFlight) return
  if (!mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) return
  const bytes = voiceSearchBytes
  if (bytes < 16000 || bytes - voiceSearchPartialBytesAt < SEARCH_PARTIAL_MIN_NEW_BYTES) return
  voiceSearchPartialBytesAt = bytes
  voiceSearchPartialInFlight = true
  const sequence = ++voiceSearchPartialSeq
  try {
    mobileMeetingWs.send(JSON.stringify({
      type: 'mobile_search_transcribe',
      requestId: `sp-${sequence}`,
      sequence,
      language: ['pt', 'en', 'fr'].includes(mobileLanguage()) ? mobileLanguage() : 'auto',
      pcmBase64: bytesToBase64(concatAudioChunks(voiceSearchChunks)),
    }))
  } catch {
    voiceSearchPartialInFlight = false
  }
}

function startVoiceSearchPartials() {
  stopVoiceSearchPartials()
  voiceSearchPartialBytesAt = 0
  voiceSearchPartialTimer = setInterval(requestVoiceSearchPartial, SEARCH_PARTIAL_INTERVAL_MS)
}

async function startVoiceSearch() {
  if (mobileMeetingState?.active) {
    lastSearchAnswer = 'Mobile Meetings owns the microphone. Pause or finish the mobile meeting before searching.'
    lastSearchOrigin = 'system'
    searchLocalError = 'Meeting is using the microphone'
    g2SearchStatus = 'error'
    renderMobileSearch()
    renderOptimisticG2Page()
    return
  }
  if (voiceSearchListening || voiceSearchStarting) return
  if (ui.recording || meetingAudioRequested || meetingAudioActive) {
    g2SearchStatus = 'error'
    lastSearchAnswer = 'Search microphone is unavailable while a meeting recording owns audio.'
    lastSearchOrigin = 'error'
    searchLocalError = 'Recording is using the microphone'
    renderMobileSearch()
    updateGlassesHUD()
    return
  }
  agentCircuit.setMode(selectedAgentMode())
  if (agentCircuit.shouldUseNative()) {
    await releaseToNativeEvenAi('modo nativo ou circuito de fallback ativo')
    return
  }
  if (ws?.readyState !== WebSocket.OPEN) {
    g2SearchStatus = 'error'
    const error = new Error('Relay WebSocket offline')
    recordAgentFailure(error)
    lastSearchAnswer = 'Relay online ainda nao conectado. Tentando recuperar; se falhar, o Even AI será reativado.'
    lastSearchOrigin = 'error'
    searchLocalError = 'Even Brain not connected'
    renderMobileSearch()
    updateGlassesHUD()
    return
  }
  voiceSearchChunks = []
  voiceSearchPackets = 0
  voiceSearchBytes = 0
  voiceSearchPeakLevel = 0
  voiceSearchDiagnostics = null
  // Per-attempt, so "every frame decoded to nothing" describes this search and
  // not the whole session.
  audioFrame.resetAudioFrameDiagnostics()
  searchLocalError = ''
  clearVoiceSearchPartial()
  const generation = ++voiceSearchGeneration
  voiceSearchStarting = true
  g2SearchStatus = 'starting'
  voiceSearchStartedAt = Date.now()
  lastSearchAnswer = ''
  lastSearchQuestion = ''
  lastSearchOrigin = 'starting'
  perfMark('search-mic-requested')
  searchMicRequestedAt = Date.now()
  searchFirstPartialAt = 0
  searchStoppedAt = 0
  searchFinalQueryAt = 0
  searchAnswerAt = 0
  setText('phoneStatus', 'Starting the G2 microphone…')
  renderMobileSearch()
  updateGlassesHUD()
  try {
    // Opening the glasses microphone is a round trip through the phone and the
    // BLE link, and it is occasionally slow rather than broken. A single 2.5 s
    // attempt turned that into an error screen the user had to dismiss and
    // retry by hand, so it gets a longer budget and one silent second try.
    const openMicrophone = async (timeoutMs: number) => Promise.race([
      bridge.audioControl(true, AudioInputSource.Glasses),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Microphone start timeout')), timeoutMs)),
    ])
    try {
      await openMicrophone(4000)
    } catch (first) {
      if (generation !== voiceSearchGeneration || !voiceSearchStarting) throw first
      perfMark('search-mic-retry')
      try { await bridge.audioControl(false, AudioInputSource.Glasses) } catch { /* the retry does not depend on this */ }
      await openMicrophone(4000)
    }
    if (generation !== voiceSearchGeneration || !voiceSearchStarting) {
      if (!microphoneOwnedElsewhere('search')) {
        try { await bridge.audioControl(false) } catch { /* cancellation is idempotent */ }
      }
      return
    }
    voiceSearchStarting = false
    voiceSearchListening = true
    g2SearchStatus = 'listening'
    lastSearchOrigin = 'voice'
    perfMark('search-mic-confirmed')
  } catch (error: any) {
    if (generation !== voiceSearchGeneration) return
    voiceSearchStarting = false
    voiceSearchListening = false
    g2SearchStatus = 'error'
    lastSearchAnswer = `Nao consegui abrir o microfone dos oculos: ${error?.message || error}`
    lastSearchOrigin = 'error'
    searchLocalError = 'Microphone did not open'
    renderMobileSearch()
    updateGlassesHUD()
    void publishSearchResultToSharedCore({
      ok: false,
      question: '',
      response: lastSearchAnswer,
      error: 'microphone_start_failed',
      sources: [],
    })
    return
  }
  setText('phoneStatus', 'Search is listening. Tap again when done.')
  startVoiceSearchPartials()
  renderMobileSearch()
  if (g2Route === 'search') renderOptimisticG2Page()
  armVoiceSearchEndpointing()
}

// --- When does Search decide you have finished speaking? --------------------
//
// It used to be a flat `setTimeout(finish, max_capture_seconds)` — seven
// seconds from the moment the microphone opened, submitting whatever it had.
// Seven seconds is barely a sentence. Every longer question was cut mid-word
// and the truncated fragment was sent anyway, which is both "it isn't waiting
// for me to press" and "it cuts what I'm saying" — and it is also why an
// unanswerable fragment came back with something about Treino B: with no real
// question to work from, the model reported the nearest thing in its prompt.
//
// The contract the footer has always advertised is Press to stop. So:
//
//   - a press is the primary and always-available way to finish;
//   - silence after speech ends the utterance, which is what people expect
//     when they simply stop talking;
//   - an absolute cap exists only so a microphone that is stuck open cannot
//     record forever, and it is far beyond any real question.
const SEARCH_SILENCE_HANGOVER_MS = 2200
const SEARCH_MIN_SPEECH_MS = 700
const SEARCH_ABSOLUTE_CAP_MS = 120000
// Above the noise floor the G2 microphone reports in a quiet room, below normal
// speech. Only used to decide "are they still talking", never to gate audio.
const SEARCH_SPEECH_LEVEL = 900

let voiceSearchLastSpeechAt = 0
let voiceSearchSpeechStartedAt = 0
let voiceSearchEndpointTimer: ReturnType<typeof setInterval> | null = null

function armVoiceSearchEndpointing() {
  clearVoiceSearchEndpointing()
  voiceSearchLastSpeechAt = 0
  voiceSearchSpeechStartedAt = 0
  const openedAt = Date.now()
  voiceSearchEndpointTimer = setInterval(() => {
    if (!voiceSearchListening) { clearVoiceSearchEndpointing(); return }
    const now = Date.now()
    // The safety cap. Not a normal path: reaching it means the microphone
    // stayed open for two minutes, which is a fault, not a long question.
    if (now - openedAt > SEARCH_ABSOLUTE_CAP_MS) {
      perfMark('search-endpoint', { reason: 'absolute_cap' })
      void finishVoiceSearch(true)
      return
    }
    // Nothing has been said yet — keep waiting. Someone who presses and then
    // thinks for ten seconds must still be listened to.
    if (!voiceSearchSpeechStartedAt) return
    const spoke = voiceSearchLastSpeechAt - voiceSearchSpeechStartedAt
    if (spoke < SEARCH_MIN_SPEECH_MS) return
    if (now - voiceSearchLastSpeechAt < SEARCH_SILENCE_HANGOVER_MS) return
    perfMark('search-endpoint', { reason: 'silence', spokeMs: spoke })
    void finishVoiceSearch(true)
  }, 200)
}

function clearVoiceSearchEndpointing() {
  if (!voiceSearchEndpointTimer) return
  clearInterval(voiceSearchEndpointTimer)
  voiceSearchEndpointTimer = null
}

/** Called for every captured PCM frame while Search is listening. */
function noteVoiceSearchLevel(level: number) {
  if (level < SEARCH_SPEECH_LEVEL) return
  const now = Date.now()
  if (!voiceSearchSpeechStartedAt) voiceSearchSpeechStartedAt = now
  voiceSearchLastSpeechAt = now
}

async function finishVoiceSearch(shouldSend: boolean) {
  const wasListening = voiceSearchListening
  if (!wasListening && !voiceSearchStarting) return
  voiceSearchGeneration += 1
  voiceSearchStarting = false
  voiceSearchListening = false
  stopVoiceSearchPartials()
  g2SearchStatus = shouldSend && wasListening ? 'stopping' : 'idle'
  if (voiceSearchTimer) { clearTimeout(voiceSearchTimer); voiceSearchTimer = null }
  clearVoiceSearchEndpointing()
  lastSearchOrigin = 'stopping'
  renderMobileSearch()
  if (g2Route === 'search') renderOptimisticG2Page()
  // Hard effect barrier: no transcription/retrieval begins until the stop call
  // resolves or the bounded watchdog has elapsed. Capture is marked inactive
  // before this barrier, so late PCM cannot enter the query buffer.
  if (!microphoneOwnedElsewhere('search')) {
    try {
      await Promise.race([
        bridge.audioControl(false),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ])
    } catch { /* audio is treated as inactive; reconnect cleanup is idempotent */ }
  }
  // A stop received before start acknowledgement is a cancellation, never an
  // empty query submission.
  shouldSend = shouldSend && wasListening
  g2SearchStatus = shouldSend ? 'stopping' : 'idle'
  perfMark('search-mic-stopped', { submit: shouldSend })
  searchStoppedAt = Date.now()
  setText('phoneStatus', shouldSend ? 'Microphone off. Processing Search…' : 'Search microphone off.')

  if (!shouldSend) {
    voiceSearchChunks = []
    clearVoiceSearchPartial()
    lastSearchAnswer = 'Pesquisa por voz cancelada.'
    lastSearchOrigin = 'voice'
    pendingVoiceSearch = null
    clearSearchAckTimer()
    setText('phoneStatus', 'Search cancelled. Microphone off.')
    renderMobileSearch()
    updateGlassesHUD()
    sendG2State('voice_cancelled')
    return
  }

  const audio = concatAudioChunks(voiceSearchChunks)
  voiceSearchChunks = []
  if (audio.length < 1600) {
    // "I did not hear enough audio" blamed the user for every one of these, and
    // they are three different faults with three different fixes. When frames
    // arrive and all of them decode to nothing, the microphone is fine and the
    // decoder is wrong — which is exactly what happened when the host switched
    // to base64 — and saying "speak again" sent the user in a circle.
    const frames = audioFrame.audioFrameDiagnostics()
    if (frames.allFramesEmpty) {
      lastSearchAnswer = `Audio chegou mas nao pode ser lido (${frames.frames} pacotes, 0 bytes). Formato: ${frames.unknownShapes.join(', ') || 'desconhecido'}.`
      searchLocalError = `Audio frames could not be decoded (${frames.unknownShapes.join(', ') || 'unknown shape'})`
      setText('phoneStatus', 'Search microphone off. Audio arrived but could not be decoded — this is a bug, not you.')
    } else if (voiceSearchPackets === 0) {
      lastSearchAnswer = 'Os oculos nao enviaram audio. Verifique a conexao do G2 e tente de novo.'
      searchLocalError = 'No audio packets arrived from the glasses'
      setText('phoneStatus', 'Search microphone off. No audio packets arrived from the glasses.')
    } else {
      lastSearchAnswer = 'Nao ouvi audio suficiente. Toque e fale novamente.'
      searchLocalError = 'I did not hear anything'
      setText('phoneStatus', `Search microphone off. Only ${audio.length} bytes captured across ${voiceSearchPackets} packet(s).`)
    }
    lastSearchOrigin = 'voice'
    g2SearchStatus = 'error'
    renderMobileSearch()
    updateGlassesHUD()
    void publishSearchResultToSharedCore({
      ok: false,
      question: '',
      response: lastSearchAnswer,
      error: 'insufficient_audio',
      sources: [],
    })
    return
  }
  lastSearchAnswer = 'Enviando audio para pesquisa...'
  lastSearchOrigin = 'voice'
  setText('phoneStatus', `Pesquisa por voz enviada (${Math.round((Date.now() - voiceSearchStartedAt) / 1000)}s)`)
  updateGlassesHUD()
  const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `voice-${Date.now()}-${++voiceSearchRequestSequence}`
  const payload = {
    type: 'search_audio',
    requestId,
    source: 'glasses',
    sampleRate: 16000,
    language: ['pt', 'en', 'fr'].includes(mobileLanguage()) ? mobileLanguage() : 'auto',
    audioBase64: bytesToBase64(audio),
    project: 'even g2',
  }
  pendingVoiceSearch = { requestId, payload, attempts: 0 }
  renderMobileSearch()
  send(payload)
  perfMark('search-request-sent', { requestId })
  armSearchAckTimer()
}

function updateGlassesHUD() {
  // The HTTP meeting runtime is reference-only for this client. G2 is always
  // rendered from the mobile/G2 product state, including during an HTTP meeting.
  renderOptimisticG2Page()
  return
  /* istanbul ignore next -- retained legacy phone diagnostics, never G2 state */
  if (ui.recording) {
    // Meeting Mode active: show observed state only. "LIVE" means recent PCM,
    // not merely that audioControl() returned successfully.
    const overall = meetingHealth?.overall || (meetingAudioLastPacketAt ? 'live' : 'starting')
    const title = (ui.meetingTitle || 'REUNIAO').toUpperCase().slice(0, 14)
    const mins = Math.floor(durationSec / 60)
    const secs = durationSec % 60
    const timeStr = `${mins}:${String(secs).padStart(2, '0')}`
    const msSinceG2 = meetingAudioLastPacketAt ? Date.now() - meetingAudioLastPacketAt : Number.POSITIVE_INFINITY
    const g2Live = meetingAudioRequested && msSinceG2 < 4500
    const source = ui.audioSource.includes('g2') || g2Live ? 'G2' : (ui.audioSource.includes('pc') ? 'PC' : 'audio')
    const label = overall === 'error'
      ? 'MEETING ERROR'
      : (overall === 'reconnecting' || overall === 'degraded')
        ? 'AUDIO GAP'
        : (overall === 'starting' || !meetingAudioLastPacketAt)
          ? 'MEETING STARTING'
          : 'MEETING LIVE'
    const displayLanguage = (meetingTranslationEnabled ? meetingTranslationLang : meetingDetectedLanguage).toUpperCase().slice(0, 5)
    const displayMode = meetingTranslationEnabled ? 'TRAD' : 'ORIGINAL'

    // Interview Mode: while a hint is fresh, it owns the body (key points +
    // opening) and the cue slot shows its source. The provider pre-rendered the
    // body (shared renderer) so there is no layout logic here. Between hints the
    // normal live transcript view returns.
    const hint: { g2: any, ttlMs: number, at: number, strategy?: string } | null = latestInterviewHint
    // @ts-ignore legacy HTTP diagnostics are unreachable from the G2 renderer
    if (hint !== null && hint.g2 && (Date.now() - hint.at) <= hint.ttlMs && !confirming) {
      const hintRole = hint?.strategy === 'interviewer_question' ? 'INTERVIEWER' : 'CANDIDATE'
      upgrade(3, 'status', `${hintRole} ${timeStr} ${title}`)
      upgrade(1, 'transcript', hint!.g2.body || '')
      upgrade(2, 'qa', hint!.g2.footer || '')
      return
    }
    upgrade(3, 'status', `${label} ${timeStr} ${title} · ${displayMode}/${displayLanguage}`)

    if (!confirming) {
      if ((meetingTranscriptState?.displayLines?.length || lastMeetingSentence) && meetingHealth?.transcript !== 'waiting' && overall === 'live') {
        const speaker = String(meetingTranscriptState?.currentSpeakerLabel || '').trim()
        const fallbackLine = speaker ? `${speaker}: ${lastMeetingSentence}` : lastMeetingSentence
        const lines = Array.isArray(meetingTranscriptState?.displayLines) ? meetingTranscriptState.displayLines.slice(0, 3) : [fallbackLine.slice(-210)]
        // displayLines already use the physical 58-character width and include
        // the same Pessoa N prefix as the HTTP transcript. Do not add arrows or
        // wrap a second time here; that was the source of the excessive breaks.
        const body = lines.join('\n')
        upgrade(1, 'transcript', body)
      } else {
        const audioText = g2Live || meetingHealth?.pcm === 'receiving' ? `${source} live` : (meetingAudioStarting ? 'G2 starting' : 'waiting')
        const sttText = meetingHealth?.stt || 'waiting'
        const transcriptText = meetingHealth?.transcript || 'waiting'
        const msg = meetingHealth?.message || (meetingAudioLastError ? `Audio error: ${meetingAudioLastError}` : 'Waiting for speech...')
        upgrade(1, 'transcript', `${msg}\nAudio: ${audioText}\nSTT: ${sttText} | Text: ${transcriptText}`)
      }
    }

    const cueText = !meetingTranslationEnabled
      ? `Original ${displayLanguage} · Traducao OFF`
      : (latestCue
        ? `${String(latestCue.type || 'cue').toUpperCase()}: ${latestCue.short || latestCue.title || ''}`
        : (lastQaMessage || 'Cues: waiting for context...'))
    upgrade(2, 'qa', cueText.slice(-180))
    return

  }
  
  // Idle pages use the same shared core locally. Provider reconciliation is
  // background-only and never owns first paint or gesture responsiveness.
  renderOptimisticG2Page()
  return

}

// --- Live status line ---------------------------------------------------------
function renderPhoneCues() {
  setText('phoneCueCount', String(meetingCues.length))
  const node = document.getElementById('phoneCuesList')
  if (!node) return
  if (!meetingCues.length) {
    node.innerHTML = '<div class="item muted">Aguardando Concepts, Answers, Suggestions ou Actions...</div>'
    return
  }
  node.innerHTML = meetingCues.slice(0, 5).map((cue: any) => `
    <div class="item" style="border-left:3px solid ${cue.priority === 'high' ? 'var(--error)' : (cue.priority === 'medium' ? 'var(--warn)' : 'var(--accent-dim)')};">
      <strong>${escapeHtml(String(cue.type || 'cue').toUpperCase())}: ${escapeHtml(cue.title || 'Dica')}</strong>
      <span class="muted" style="font-size:11px;">${escapeHtml(cue.short || cue.detail || '')}</span>
      <span class="muted" style="font-size:9.5px;">${escapeHtml((cue.event?.sources || cue.sources || []).map((source: any) => source.title || source.type).slice(0, 2).join(' + ') || cue.source || 'meeting')} · ${Number(cue.event?.latencyMs?.total || cue.latencyMs?.total || cue.latencyMs || 0)}ms${cue.event?.degraded || cue.degraded ? ' · degraded' : ''}</span>
      ${cue.id ? `<span style="display:flex;gap:4px;flex-wrap:wrap"><button class="ghost qa-op" data-id="${escapeHtml(cue.id)}" data-op="feedback" data-useful="true" type="button">Useful</button><button class="ghost qa-op" data-id="${escapeHtml(cue.id)}" data-op="feedback" data-useful="false" type="button">Not useful</button><button class="ghost qa-op" data-id="${escapeHtml(cue.id)}" data-op="create-action" type="button">Action</button><button class="ghost qa-op" data-id="${escapeHtml(cue.id)}" data-op="save-decision" type="button">Decision</button><button class="ghost qa-op" data-id="${escapeHtml(cue.id)}" data-op="dismiss" type="button">Dismiss</button></span>` : ''}
    </div>
  `).join('')
  node.onclick = async (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.qa-op')
    if (!button) return
    const id = button.dataset.id || ''
    const op = button.dataset.op || ''
    if (!id || !op) return
    button.disabled = true
    try {
      await api(`/v1/qa/${encodeURIComponent(id)}/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(op === 'feedback' ? { useful: button.dataset.useful === 'true' } : {}) })
      const cues = await api('/v1/cues/session')
      meetingCues = cues.cues || []
      latestCue = cues.latest || meetingCues[0] || null
      renderPhoneCues()
    } catch { button.disabled = false }
  }
}

function renderStatus() {
  // Update phone UI
  const meetingView = document.querySelector<HTMLElement>('[data-view="meeting"]')
  if (meetingView) meetingView.dataset.recording = String(ui.recording)
  const activeContainer = document.getElementById('meetingActiveContainer')
  const idleContainer = document.getElementById('meetingIdleContainer')
  const controlsPanel = document.getElementById('meetingControlsPanel')
  
  if (activeContainer && idleContainer && controlsPanel) {
    if (ui.recording) {
      activeContainer.style.display = 'flex'
      idleContainer.style.display = 'none'
      controlsPanel.style.display = 'grid'
      
      // Start duration tracking
      if (!durationInterval) {
        durationInterval = setInterval(updateTimer, 1000)
      }
    } else {
      activeContainer.style.display = 'none'
      idleContainer.style.display = 'flex'
      controlsPanel.style.display = 'none'
      
      // Stop duration tracking
      if (durationInterval) {
        clearInterval(durationInterval)
        durationInterval = null
      }
    }
  }

  // Update other HTML indicators
  setText('phoneExtractedBadge', `✓ trechos: ${ui.chunks} · dicas: ${meetingCues.length}`)
  setText('phoneExtractedBadge', `trechos: ${ui.chunks} | dicas: ${meetingCues.length} | G2 pkts: ${ui.g2AudioPackets}`)
  const sourceLabel = ui.audioSource.includes('g2') ? 'G2 glasses' : (ui.audioSource.includes('pc') ? 'PC audio' : 'audio')
  const healthLabel = meetingHealth?.message || (ui.recording ? 'Aguardando audio...' : 'Parado')
  setText('phoneRecStatus', `${sourceLabel} - ${healthLabel}`)
  
  const pauseBtn = document.getElementById('phoneBtnPause')
  if (pauseBtn) {
    pauseBtn.textContent = 'Pausar'
  }

  // Animate CSS audio bars if recording
  const bars = document.querySelectorAll('#phoneVisualizer .vis-bar');
  if (ui.recording && ui.audioConnected) {
    bars.forEach((bar) => {
      const randHeight = Math.floor(Math.random() * 85) + 15;
      (bar as HTMLElement).style.height = `${randHeight}%`;
      bar.classList.add('active');
    });
  } else {
    bars.forEach((bar) => {
      (bar as HTMLElement).style.height = '20%';
      bar.classList.remove('active');
    });
  }

  // Orchestrate G2 glasses rendering!
  renderMobileCockpit()
  updateGlassesHUD()
}

// --- Stop confirmation state (legacy meeting flow compatibility) ------------
let confirming = false
let confirmTimer: any = null
let confirmAt = 0
function endConfirm() {
  confirming = false
  if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null }
}

// --- WebSocket to the provider (via the Worker relay) ------------------------
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let relayOutageAnnounced = false
function send(obj: any) {
  if (ws && ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify(obj)) } catch (e) { /* noop */ } }
}

function connect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  try { ws?.close() } catch { /* noop */ }
  ws = new WebSocket(PROVIDER_WS_URL)
  const socket = ws
  ws.onopen = () => {
    setText('providerConnectionStatus', 'Relay WebSocket online conectado.')
    send({ type: 'client_hello', client: 'even_hub_app', appVersion: APP_VERSION, sessionId: g2SessionId, userAgent: navigator.userAgent })
    if (!ui.recording) {
      updateGlassesHUD()
    } else {
      if (relayOutageAnnounced) showTransient('Relay online', 'confirmation', 2500)
      relayOutageAnnounced = false
      sendMeetingAudioState('ws_open')
      void syncMeetingAudioCapture()
    }
  }
  ws.onmessage = async (ev) => {
    let data: any
    try { data = JSON.parse(ev.data as string) } catch { return }

    if (data.type === 'transcript' || data.type === 'transcript_partial') {
      if (confirming) return // don't overwrite the confirmation prompt
      if (typeof data.translationEnabled === 'boolean') meetingTranslationEnabled = data.translationEnabled
      if (data.displayLanguage) {
        if (meetingTranslationEnabled) meetingTranslationLang = data.displayLanguage
        else meetingDetectedLanguage = data.displayLanguage
      }
      // Keep both streams isolated. Original mode never consumes a delayed
      // translation; translation mode waits for an actual translated chunk.
      if (meetingTranslationEnabled && !data.translation && data.displayMode !== 'translation') return
      // Each of these is a wire field from the provider; any of them can be
      // null, an object, or a nested payload depending on which broadcast fired.
      const originalText = safeText(data.chunk, 'transcript.chunk')
        || safeText(data.displayText, 'transcript.displayText')
        || safeText(data.partial, 'transcript.partial')
        || safeText(data.text, 'transcript.text').slice(-220)
      const line = meetingTranslationEnabled
        ? (safeText(data.translation, 'transcript.translation') || safeText(data.displayText, 'transcript.displayText'))
        : originalText
      if (!line.trim()) return
      if (data.g2Transcript && typeof data.g2Transcript === 'object') meetingTranscriptState = data.g2Transcript
      lastMeetingSentence = line.trim()
      
      // Update phone UI
      setText('phoneLastSentence', line.trim() ? `"${line.trim()}"` : 'Aguardando fala...')
      
      updateGlassesHUD()
    } else if (data.type === 'qa') {
      lastQaMessage = String(data.text || '')
      updateGlassesHUD()
    } else if (data.type === 'cue') {
      latestCue = data.cue || null
      meetingCues = Array.isArray(data.cues) ? data.cues : (latestCue ? [latestCue, ...meetingCues].slice(0, 8) : meetingCues)
      renderPhoneCues()
      updateGlassesHUD()
    } else if (data.type === 'qa_event' && data.event) {
      const eventCue = { id: data.event.id, type: data.event.type, priority: data.event.priority, title: data.event.type, short: data.event.suggestion || data.event.suggestedResponse, event: data.event }
      latestCue = eventCue
      meetingCues = [eventCue, ...meetingCues.filter((cue) => cue.id !== eventCue.id)].slice(0, 8)
      renderPhoneCues()
      updateGlassesHUD()
    } else if (data.type === 'interview_hint' && data.hint) {
      // Interview Mode: the provider pre-renders the G2 body (shared renderer),
      // so we just hold it with an arrival time and let updateGlassesHUD show it
      // while fresh. In interview mode the QA engine is suppressed provider-side,
      // so this is the only live cue on the glasses.
      latestInterviewHint = {
        g2: data.g2 || null,
        ttlMs: Number(data.g2?.ttlMs) || 45000,
        at: Date.now(),
        strategy: 'candidate_answer',
      }
      updateGlassesHUD()
    } else if (data.type === 'live_hint' && data.hint) {
      latestInterviewHint = {
        g2: data.g2 || null,
        ttlMs: Number(data.g2?.ttlMs) || 45000,
        at: Date.now(),
        strategy: data.strategy || 'general_hints',
      }
      updateGlassesHUD()
    } else if (data.type === 'completions_query') {
      const requestId = String(data.requestId || '')
      const phase = String(data.phase || '')
      perfMark(`search-${phase || 'progress'}`, { requestId })
      if (requestId && completedSearchRequestIds.has(requestId)) return
      if (requestId && (!pendingVoiceSearch || requestId !== pendingVoiceSearch.requestId)) return
      if (pendingVoiceSearch && requestId === pendingVoiceSearch.requestId) {
        clearSearchAckTimer()
        agentCircuit.recordSuccess()
        refreshAgentStatus()
        if (phase === 'complete' || phase === 'error' || (!phase && data.ok === false)) {
          if (requestId) {
            completedSearchRequestIds.add(requestId)
            if (completedSearchRequestIds.size > 50) {
              const oldest = completedSearchRequestIds.values().next().value
              if (oldest) completedSearchRequestIds.delete(oldest)
            }
          }
          pendingVoiceSearch = null
        } else {
          armSearchResultTimer()
        }
      }
      if (!data.response && phase !== 'complete' && phase !== 'error') {
        renderMobileSearch()
        return
      }
      if (['accepted', 'transcribing', 'searching'].includes(phase)) {
        if (data.question) {
          lastSearchQuestion = safeText(data.question, 'search.question')
          if (!searchFinalQueryAt) searchFinalQueryAt = Date.now()
          // The composed partial has done its job; the normalized final query
          // replaces it so the two can never be shown stacked.
          voiceSearchPartial = ''
        }
        if (data.audioDiagnostics) voiceSearchDiagnostics = data.audioDiagnostics
        lastSearchAnswer = String(data.response || '')
        lastSearchOrigin = 'voice'
        g2SearchStatus = phase === 'accepted' ? 'transcribing' : phase
        renderMobileSearch()
        if (!ui.recording) {
          activePage = G2_PAGE_INDEX.search ?? 1
          g2Route = 'search'
          renderOptimisticG2Page()
        }
        return
      }
      searchLocalError = ''
      searchAnswerAt = Date.now()
      searchLastTimings = {
        micToFirstPartialMs: searchFirstPartialAt && searchMicRequestedAt ? searchFirstPartialAt - searchMicRequestedAt : 0,
        speechMs: searchStoppedAt && searchMicRequestedAt ? searchStoppedAt - searchMicRequestedAt : 0,
        finalTranscriptMs: searchFinalQueryAt && searchStoppedAt ? searchFinalQueryAt - searchStoppedAt : 0,
        searchMs: searchFinalQueryAt && searchAnswerAt ? searchAnswerAt - searchFinalQueryAt : 0,
        totalFromStopMs: searchStoppedAt ? searchAnswerAt - searchStoppedAt : 0,
      }
      perfMark('search-answer', searchLastTimings)
      voiceSearchPartial = ''
      lastSearchAnswer = safeText(data.response, 'search.response') || safeText(data.error, 'search.error') || 'Search did not return an answer.'
      lastSearchQuestion = safeText(data.question, 'search.question') || lastSearchQuestion
      lastSearchOrigin = data.origin || (lastSearchAnswer.includes('NotebookLM') ? 'notebooklm' : 'vault')
      lastSearchSourceType = data.sourceType || ''
      lastSearchShortAnswer = data.shortAnswer || ''
      lastSearchSources = Array.isArray(data.sources) ? data.sources : []
      // Earlier questions about the same subject, computed by the provider
      // before this answer was recorded so a question never links to itself.
      lastSearchRelated = Array.isArray(data.relatedAsks) ? data.relatedAsks : []
      if (data.audioDiagnostics) voiceSearchDiagnostics = data.audioDiagnostics
      setText('phoneStatus', phase === 'error' || data.ok === false ? 'Search failed. Microphone off.' : 'Search answer ready. Microphone off.')
      if (!ui.recording) {
        activePage = G2_PAGE_INDEX.search ?? 1 // Switch to Search Page on completions
      }
      await publishSearchResultToSharedCore(data)
      renderMobileSearch()
    } else if (data.type === 'status') {
      activeMeetingMode = data.mode || activeMeetingMode
      setText('phonePrepNotesLabel', activeMeetingMode === 'interviewer' ? 'CV e contexto do candidato' : 'Prep Notes Rápido')
      ui.recording = !!data.recording
      if (typeof data.audioConnected === 'boolean') ui.audioConnected = data.audioConnected
      if (typeof data.captureRunning === 'boolean') ui.captureRunning = data.captureRunning
      if (typeof data.audioLevel === 'number') ui.audioLevel = data.audioLevel
      if (typeof data.chunks === 'number') ui.chunks = data.chunks
      if (typeof data.audioSource === 'string') ui.audioSource = data.audioSource
      if (typeof data.g2Audio?.packets === 'number') ui.g2AudioPackets = data.g2Audio.packets
      if (typeof data.g2Audio?.bytes === 'number') ui.g2AudioBytes = data.g2Audio.bytes
      if (data.health) meetingHealth = data.health
      if (typeof data.translationEnabled === 'boolean') meetingTranslationEnabled = data.translationEnabled
      if (typeof data.translationLang === 'string') meetingTranslationLang = data.translationLang
      if (typeof data.detectedLanguage === 'string' && data.detectedLanguage) meetingDetectedLanguage = data.detectedLanguage
      if (data.g2Transcript && typeof data.g2Transcript === 'object') meetingTranscriptState = data.g2Transcript
      
      // If we gotstartedAt, sync local timer
      if (data.recording && !startedAtTime) {
        startedAtTime = Date.now() - (ui.chunks * 3000) // fallback approximation
      } else if (!data.recording) {
        startedAtTime = null
        latestInterviewHint = null // drop any interview hint when the meeting stops
      }

      renderStatus()
      renderMobileCockpit()
      void syncMeetingAudioCapture()
    } else if (data.type === 'simulator_gesture') {
      await handleG2GestureInput({
        isDouble: data.gesture === 'double',
        isScroll: data.gesture === 'scroll_up' || data.gesture === 'scroll_down',
        isTap: data.gesture === 'tap',
        isScrollUp: data.gesture === 'scroll_up',
        isScrollDown: data.gesture === 'scroll_down',
        textPayload: '',
        source: 'http_cockpit',
      })
    }
  }
  ws.onclose = async () => {
    if (ws !== socket) return
    if (voiceSearchCaptureActive()) await finishVoiceSearch(false)
    pendingVoiceSearch = null
    clearSearchAckTimer()
    renderMobileSearch()
    // Announced once per outage. Re-arming it on every 3 s retry would pin the
    // footer to 'Reconnecting…' and hide the navigation hints for as long as
    // the relay stayed down.
    if (!relayOutageAnnounced) { relayOutageAnnounced = true; showTransient('Reconnecting…', 'action', 3000) }
    setText('providerConnectionStatus', 'Relay WebSocket fechado. Reconectando...')
    if (!reconnectTimer) reconnectTimer = setTimeout(connect, 3000)
  }
  ws.onerror = () => {
    const hasToken = !!readMeetingRelayToken()
    setText('providerConnectionStatus', hasToken
      ? 'Relay WebSocket falhou (token configurado). Verifique se o token ainda é válido.'
      : 'Relay WebSocket falhou: SEM TOKEN embutido nesta build. Reinstale a versão mais recente do app.')
    if (!hasToken) setText('phoneStatus', 'Build antiga sem token embutido -- reinstale o app.')
    try { ws?.close() } catch { /* noop */ }
  }
}
function flushMobileMeetingAudio() {
  if (!mobileMeetingAudioChunks.length || !mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) return
  const pcm = concatAudioChunks(mobileMeetingAudioChunks)
  mobileMeetingAudioChunks = []
  mobileMeetingAudioBytes = 0
  const requestId = `audio-${Date.now()}-${++mobileMeetingAudioSequence}`
  // One role per batch: whoever produced most of the audio in it. Ties and
  // silence stay "unknown", which behaves exactly as before this existed.
  const { self, other } = mobileMeetingSpeakerCounts
  const speakerRole = self === other ? 'unknown' : (self > other ? 'self' : 'other')
  mobileMeetingSpeakerCounts = { self: 0, other: 0 }
  mobileMeetingPendingAudio.set(requestId, { pcmBase64: bytesToBase64(pcm), sentAt: 0, attempts: 0, speakerRole })
  while (mobileMeetingPendingAudio.size > 20) {
    const oldest = mobileMeetingPendingAudio.keys().next().value!
    // Bounding the backlog is correct — an unbounded queue on a phone is worse
    // than a gap. Dropping it SILENTLY is not: this is one of the two paths
    // behind "it sometimes cuts what I say", and neither of them left a trace
    // anywhere, so the loss was indistinguishable from bad recognition.
    noteMobileAudioLoss('unacknowledged_backlog', mobileMeetingPendingAudio.get(oldest)?.pcmBase64.length || 0)
    mobileMeetingPendingAudio.delete(oldest)
  }
  sendPendingMobileMeetingAudio()
}

// Audio the phone captured and then had to throw away, and why. Reported, never
// silent: EB-Mobile shows it in diagnostics, and the wearer gets one transient
// on the glasses rather than an unexplained hole in the transcript.
const mobileAudioLoss = { batches: 0, approxBytes: 0, reason: '', at: 0, warnedAt: 0 }

// The SDK documents `audioPcm` as a Uint8Array and says nothing anywhere about
// its sample rate; this client has always hard-coded 16000 when handing the
// audio to STT. If the host ever delivers a different rate, STT does not fail —
// it returns confidently wrong words, which is indistinguishable from a bad
// microphone and is exactly the "it recognises words incorrectly" complaint.
//
// Bytes per wall-clock second is the cheap check: 16 kHz mono 16-bit is 32000.
const audioRateProbe = { firstPacketAt: 0, bytes: 0 }
function noteAudioForRateProbe(byteLength: number) {
  if (!audioRateProbe.firstPacketAt) audioRateProbe.firstPacketAt = Date.now()
  audioRateProbe.bytes += byteLength
}
function resetAudioRateProbe() {
  audioRateProbe.firstPacketAt = 0
  audioRateProbe.bytes = 0
}
/** Measured samples per second, assuming mono 16-bit. Null until it is meaningful. */
function measuredSampleRate(): number | null {
  const elapsedMs = audioRateProbe.firstPacketAt ? Date.now() - audioRateProbe.firstPacketAt : 0
  // Under three seconds the figure is dominated by burst delivery and says
  // nothing, so it is withheld rather than reported as a wrong number.
  if (elapsedMs < 3000 || audioRateProbe.bytes < 32000) return null
  return Math.round((audioRateProbe.bytes / 2) / (elapsedMs / 1000))
}
function noteMobileAudioLoss(reason: string, approxBytes: number) {
  mobileAudioLoss.batches += 1
  // base64 carries 3 bytes per 4 characters; the estimate only has to be good
  // enough to say "about this many seconds".
  mobileAudioLoss.approxBytes += Math.round((approxBytes * 3) / 4)
  mobileAudioLoss.reason = reason
  mobileAudioLoss.at = Date.now()
  perfMark('mobile-audio-dropped', { reason, batches: mobileAudioLoss.batches, approxBytes: mobileAudioLoss.approxBytes })
  // 16 kHz mono 16-bit: 32000 bytes per second.
  const seconds = Math.round(mobileAudioLoss.approxBytes / 32000)
  setText('phoneStatus', `Dropped about ${seconds}s of meeting audio (${reason}). The transcript will have a gap.`)
  // At most one glasses transient per 30s, so a long outage does not become a
  // strobe on a display the user is trying to read.
  if (Date.now() - mobileAudioLoss.warnedAt > 30000) {
    mobileAudioLoss.warnedAt = Date.now()
    showTransient(`Audio gap · ${seconds}s not sent`, 'error', 5000)
  }
}

function sendPendingMobileMeetingAudio(force = false) {
  if (!mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) return
  const now = Date.now()
  for (const [requestId, batch] of mobileMeetingPendingAudio) {
    if (!force && batch.sentAt && now - batch.sentAt < 2500) continue
    batch.sentAt = now
    batch.attempts += 1
    mobileMeetingWs.send(JSON.stringify({ type: 'mobile_meeting_audio', requestId, source: 'g2-glasses', sampleRate: 16000, speakerRole: batch.speakerRole, pcmBase64: batch.pcmBase64 }))
  }
}

async function suspendMobileMeetingAudio(_reason = 'suspended') {
  flushMobileMeetingAudio()
  mobileMeetingAudioGeneration += 1
  mobileMeetingAudioRequested = false
  mobileMeetingAudioConfirmed = false
  try { await bridge.audioControl(false, AudioInputSource.Glasses) } catch { /* idempotent */ }
}

async function syncMobileMeetingAudio() {
  const shouldCapture = mobileMeetingState?.active?.phase === 'LISTENING'
  if (shouldCapture && !mobileMeetingAudioRequested) {
    if (voiceSearchCaptureActive()) await finishVoiceSearch(false)
    const generation = ++mobileMeetingAudioGeneration
    mobileMeetingAudioRequested = true
    mobileMeetingAudioConfirmed = false
    try {
      await Promise.race([
        bridge.audioControl(true, AudioInputSource.Glasses),
        new Promise((_, reject) => setTimeout(() => reject(new Error('mobile_meeting_microphone_timeout')), 3000)),
      ])
      if (generation !== mobileMeetingAudioGeneration || !mobileMeetingAudioRequested || mobileMeetingState?.active?.phase !== 'LISTENING') {
        try { await bridge.audioControl(false, AudioInputSource.Glasses) } catch { /* late acknowledgement cleanup */ }
        return
      }
      mobileMeetingAudioError = ''
      mobileMeetingAudioRetryAt = 0
      // Per capture window: a rate measured across a pause would be halved by
      // the silence and would look like a fault that is not there.
      resetAudioRateProbe()
    } catch (error) {
      mobileMeetingAudioRequested = false
      mobileMeetingAudioError = String((error as any)?.message || error)
      mobileMeetingAudioRetryAt = Date.now() + 5000
      setText('phoneStatus', `Mobile meeting microphone unavailable: ${mobileMeetingAudioError}`)
    }
  } else if (!shouldCapture && mobileMeetingAudioRequested) {
    await suspendMobileMeetingAudio('state_change')
  }
  renderMobileMeetings()
  renderOptimisticG2Page()
}

function connectMobileMeeting() {
  if (mobileMeetingReconnectTimer) { clearTimeout(mobileMeetingReconnectTimer); mobileMeetingReconnectTimer = null }
  try { mobileMeetingWs?.close() } catch { /* noop */ }
  mobileMeetingConnection = 'connecting'
  mobileMeetingEngineAttached = null
  renderMobileMeetings()
  mobileMeetingWs = new WebSocket(MOBILE_MEETING_WS_URL)
  const socket = mobileMeetingWs
  socket.onopen = () => {
    mobileMeetingConnection = 'online'
    // The link is proven from here; if nothing ever comes back the dead-link
    // check has a starting point to measure the silence from.
    mobileMeetingLastInboundAt = Date.now()
    mobilePresentationAppliedVersion = -1
    mobileAppliedActiveScreen = ''
    socket.send(JSON.stringify({ type: 'mobile_meeting_state_request', client: 'even_hub_app', appVersion: APP_VERSION, sessionId: g2SessionId }))
    sendPendingMobileMeetingAudio(true)
    flushMobileMeetingCommands()
    // A start requested while the link was down is delivered as soon as it
    // comes back, so the press the user already made still opens the meeting.
    flushMobileMeetingStart()
    renderMobileMeetings()
    renderOptimisticG2Page()
  }
  socket.onmessage = (event) => {
    // Proof of life for the link, stamped before anything is parsed: even a
    // keepalive frame or a message this build does not understand proves the
    // socket is still carrying traffic in both directions.
    mobileMeetingLastInboundAt = Date.now()
    try {
      const data = JSON.parse(event.data)
      if (String((import.meta as any).env?.VITE_G2_SIMULATOR_TRACE || '') === '1' && data.type === 'mobile_meeting_command_result') {
        console.info(`[EvenBrainG2] mobile command action=${String(data.action || '')} ok=${Boolean(data.ok)} error=${String(data.error || '')}`)
      }
      if (data.type === 'mobile_meeting_command_result' && data.requestId) {
        mobileMeetingPendingCommands.delete(String(data.requestId))
        if (data.ok !== false) {
          const action = String(data.action || '')
          if (action === 'pause') showTransient('Paused', 'action', 3000)
          else if (action === 'resume') showTransient('Resumed', 'action', 3000)
          else if (action === 'finish') showTransient('Saved', 'confirmation', 4000)
        }
      }
      if (data.type === 'mobile_relay_status') {
        const wasAttached = mobileMeetingEngineAttached
        mobileMeetingEngineAttached = Boolean(data.agentOnline)
        // The engine coming back is the moment a start held through the outage
        // can finally be delivered; the engine being gone is the moment a start
        // already in flight stops being worth waiting for.
        if (mobileMeetingEngineAttached && wasAttached === false) flushMobileMeetingStart()
        else if (!mobileMeetingEngineAttached && mobileMeetingStartPending) return failMobileMeetingStart()
        renderMobileMeetings()
        renderOptimisticG2Page()
        return
      }
      if (data.type === 'mobile_search_transcript') {
        voiceSearchPartialInFlight = false
        const sequence = Number(data.sequence || 0)
        // Out-of-order and late replies are dropped: the words on screen must
        // only ever move forwards while the user is still speaking.
        if (sequence <= voiceSearchPartialApplied) return
        if (!voiceSearchListening && !voiceSearchStarting) return
        voiceSearchPartialApplied = sequence
        const heard = String(g2DisplayCore.toDisplayText(data.text, 'search.partial')).trim()
        // An empty pass is not a correction — it usually means that slice was
        // silence. Keeping the previous text stops the line flickering away.
        if (!heard) return
        voiceSearchPartial = heard
        perfMark('search-partial', { sequence, chars: heard.length })
        if (!searchFirstPartialAt) searchFirstPartialAt = Date.now()
        renderMobileSearch()
        if (g2Route === 'search') renderOptimisticG2Page()
        return
      }
      if (data.type === 'mobile_meeting_audio_ack' && data.requestId) {
        mobileMeetingPendingAudio.delete(String(data.requestId))
        return
      }
      if (data.state?.independentFromHttp === true && (data.type === 'mobile_meeting_state' || data.type === 'mobile_meeting_command_result')) {
        const hadActiveMeeting = Boolean(mobileMeetingState?.active)
        // A new Copilot answer starts at its own page one. Without this, an
        // answer read to page three would hand its page index to the next
        // answer, which then opened part-way through — on a surface where the
        // wearer has no scrollbar to tell them they are not at the top.
        const incomingHintKey = String(data.state?.active?.currentHint?.id || data.state?.active?.currentHint?.answer || '')
        if (incomingHintKey !== lastRenderedHintKey) {
          lastRenderedHintKey = incomingHintKey
          if (g2Route === 'mobile_meetings') g2SemanticPageIndex = 0
        }
        mobileMeetingState = data.state
        // The one place the engine confirms a session exists. The live clock is
        // allowed to run forward only from here.
        mobileMeetingStateAt = Date.now()
        settleMobileMeetingStart(mobileMeetingState)
        if (data.type === 'mobile_meeting_command_result' && data.ok === false) {
          mobileMeetingCommandError = String(data.error || 'Command rejected')
          if (String(data.action || '') === 'start') { if (mobileMeetingStartTimer) clearTimeout(mobileMeetingStartTimer); mobileMeetingStartTimer = null; mobileMeetingStartPending = null }
        }
        if (mobileMeetingState?.active?.mode) {
          mobileMeetingPreferredMode = String(mobileMeetingState.active.mode)
          writeLocalSetting(MOBILE_MEETING_MODE_KEY, mobileMeetingPreferredMode)
        }
        const presentation = mobileMeetingState?.presentation
        if (presentation && Number(presentation.version || 0) > mobilePresentationAppliedVersion) {
          mobilePresentationAppliedVersion = Number(presentation.version || 0)
          const incomingScreen = String(presentation.activeScreen || '')
          const screenChanged = incomingScreen !== mobileAppliedActiveScreen
          // The phone's detail pane follows the same rule as the glasses: only
          // an actual change of screen moves it. 'answers' is the history list,
          // which on the phone is the same pane as the Copilot answers.
          if (screenChanged && ['home', 'start', 'transcript', 'copilot', 'answers', 'prep', 'info'].includes(incomingScreen)) {
            mobileMeetingDetail = (incomingScreen === 'answers' ? 'copilot' : incomingScreen) as typeof mobileMeetingDetail
          }
          if (presentation.displayMode === 'focus' || presentation.displayMode === 'wide') {
            mobileMeetingDisplayMode = presentation.displayMode
            writeLocalSetting(MOBILE_MEETING_DISPLAY_MODE_KEY, mobileMeetingDisplayMode)
          }
          // Applied, never echoed: this branch only ever runs for a version we
          // have not seen, so a change made on either surface settles in one
          // round trip instead of ping-ponging.
          if (typeof presentation.transcriptVisible === 'boolean' && presentation.transcriptVisible !== mobileMeetingTranscriptVisible) {
            mobileMeetingTranscriptVisible = presentation.transcriptVisible
            writeLocalSetting(MOBILE_MEETING_TRANSCRIPT_KEY, mobileMeetingTranscriptVisible ? 'on' : 'off')
          }
          mobileAppliedActiveScreen = incomingScreen
          if (mobileMeetingState?.active && screenChanged) {
            // 'copilot' is the live HUD, which is what the engine sets when a
            // meeting starts. The answer history is its own screen, so it needs
            // its own name — mapping the list onto 'copilot' made starting a
            // meeting open the list, and made the list's own echo close it.
            const sharedRoutes: Record<string, string> = { home: 'mobile_meetings', transcript: 'mobile_meeting_transcript', copilot: 'mobile_meetings', answers: 'mobile_meeting_copilot', prep: 'mobile_meeting_prep', info: 'mobile_meeting_info' }
            const sharedRoute = sharedRoutes[String(presentation.activeScreen)]
            // Reading one specific answer is a level below the list. An echo
            // saying "we are on the answers screen" is already true there and
            // must not pull the user back up out of the answer they opened.
            const alreadyDeeper = g2Route === 'mobile_meeting_answer' && sharedRoute === 'mobile_meeting_copilot'
            if (sharedRoute && g2Route !== sharedRoute && !alreadyDeeper) {
              g2Route = sharedRoute
              g2History = sharedRoute === 'mobile_meetings' ? [] : [{ route: 'mobile_meetings', activePage: G2_PAGE_INDEX.mobile_meetings, selectedItemIndex: 0 }]
              selectedItemIndex = sharedRoute === 'mobile_meeting_transcript' ? Math.max(0, Number(mobileMeetingState.active.transcript?.length || 1) - 1) : 0
              g2SemanticPageIndex = 0
            }
          }
        }
        if (!mobileMeetingState.active) {
          mobileMeetingDetail = 'home'
          if (String(g2Route).startsWith('mobile_meeting')) {
            g2Route = 'mobile_meetings'
            g2History = []
            selectedItemIndex = 0
          }
        } else if (!hadActiveMeeting && ['mobile_meeting_actions', 'meeting_agenda'].includes(g2Route)) {
          g2Route = 'mobile_meetings'
          g2History = []
          selectedItemIndex = 0
        }
        renderMobileProducts()
        void syncMobileMeetingAudio()
      }
    } catch { /* malformed relay frame */ }
  }
  socket.onclose = () => {
    if (socket !== mobileMeetingWs) return
    mobileMeetingConnection = 'offline'
    mobileMeetingEngineAttached = null
    // Losing the link does not end the meeting — the engine may well still be
    // recording — but it does end our knowledge of it, and the live clock must
    // stop advancing on a session nobody can confirm any more. Nothing here
    // clears `active`: the meeting is presented as unconfirmed, never silently
    // discarded, because discarding it would lose the Finish button too.
    renderMobileMeetings()
    renderOptimisticG2Page()
    mobileMeetingReconnectTimer = setTimeout(connectMobileMeeting, 3000)
  }
  socket.onerror = () => { try { socket.close() } catch { /* noop */ } }
}

connect()
connectMobileMeeting()

async function handleG2GestureInput(input: {
  isDouble: boolean
  isScroll: boolean
  isTap: boolean
  isScrollUp: boolean
  isScrollDown: boolean
  textPayload: string
  source?: string
}) {
  const { isDouble, isScroll, isTap, isScrollUp, isScrollDown, source = 'glasses' } = input
  const gestureKey = isDouble ? 'double' : (isTap ? 'tap' : (isScrollUp ? 'scroll_up' : (isScrollDown ? 'scroll_down' : 'other')))
  perfMark('gesture-received', { gesture: gestureKey, route: g2Route, source })
  lastGestureDebug = `${gestureKey} page=${activePage + 1}/${G2_PAGE_IDS.length} item=${selectedItemIndex}${source === 'http_cockpit' ? ' simulator' : ''}`

  // --- Meeting Mode / Confirmation Active ---
  if (confirming) {
    if (confirming) {
      if (Date.now() - confirmAt < 600) return
      if (isDouble) {
        endConfirm()
        updateGlassesHUD()
      } else if (isTap) {
        endConfirm()
        await executeMeetingControl('stop')
        showTransient('Saved', 'confirmation')
      }
      return
    }

    if (isDouble) {
      activePage = G2_PAGE_INDEX.cockpit ?? 0
      g2Route = 'cockpit'
      g2History = [{ route: 'root', activePage, selectedItemIndex: activePage }]
      selectedItemIndex = 0
      g2SectionIndex = 0
      g2SemanticPageIndex = 0
      sendG2State('recording_back_to_cockpit')
      renderOptimisticG2Page()
      return
    }
    if (isScroll) { updateGlassesHUD(); return }
    if (isTap) { await executeMeetingControl('toggle') }
    return
  }

  // Idle navigation is reduced and rendered locally first. Network latency,
  // relay outages and slow data refreshes can no longer trap the touch bar.
  if (gestureKey === 'other') return
  if (voiceSearchStarting && isTap) return
  const { before, effect } = applyLocalG2Gesture(gestureKey)
  sendG2State(`local_${gestureKey}`)
  if (['mobile_meeting_transcript', 'mobile_meeting_prep', 'mobile_meeting_info', 'mobile_meeting_copilot', 'mobile_meeting_answer'].includes(String(g2Route))) {
    const screens: Record<string, string> = {
      mobile_meeting_transcript: 'transcript',
      mobile_meeting_prep: 'prep',
      mobile_meeting_info: 'info',
      mobile_meeting_copilot: 'answers',
      mobile_meeting_answer: 'answers',
    }
    sendMobilePresentation({ activeScreen: screens[String(g2Route)], displayMode: mobileMeetingDisplayMode }, 'g2')
  }

  if (effect?.type === 'exit_app') {
    exitDialoguePending = true
    await bridge.shutDownPageContainer(1)
    return
  }
  const effectHandled = await applyG2Effect(effect)
  enqueueSharedG2Gesture(gestureKey, before, effectHandled)
  return
}

/**
 * The single implementation of every G2-originated action.
 *
 * Touch navigation and the OS contextual menu both reduce to the same effect
 * objects and both land here, so a menu item can never drift from the screen
 * that offers the same action.
 */
async function applyG2Effect(effect: any): Promise<boolean> {
  let effectHandled = false
  if (effect?.type === 'voice_start') {
    effectHandled = true
    void startVoiceSearch()
  } else if (effect?.type === 'voice_send') {
    effectHandled = true
    void finishVoiceSearch(true)
  } else if (effect?.type === 'voice_cancel') {
    effectHandled = true
    void finishVoiceSearch(false).finally(() => renderOptimisticG2Page())
  } else if (effect?.type === 'mobile_meeting_start') {
    effectHandled = true
    const calendarEvent = effect.calendarEvent || mobileToday?.nextMeeting || null
    const mode = ['conversation', 'interview', 'interviewer'].includes(String(effect.mode)) ? String(effect.mode) : mobileMeetingPreferredMode
    mobileMeetingPreferredMode = mode
    writeLocalSetting(MOBILE_MEETING_MODE_KEY, mode)
    const prepNotes = typeof effect.prepNotes === 'string' && effect.prepNotes.trim() ? { prepNotes: effect.prepNotes } : {}
    requestMobileMeetingStart({ title: calendarEvent?.title || 'New mobile meeting', calendarEvent, mode, ...prepNotes })
    g2Route = 'mobile_meetings'
    g2History = []
    selectedItemIndex = 0
    renderOptimisticG2Page()
  } else if (effect?.type === 'mobile_meeting_start_cancel') {
    effectHandled = true
    cancelMobileMeetingStart()
  } else if (effect?.type === 'mobile_meeting_transcript_display') {
    effectHandled = true
    setTranscriptVisible(effect.visible === true, 'g2')
    g2Route = 'mobile_meetings'
    g2History = []
    selectedItemIndex = 0
    renderOptimisticG2Page()
  } else if (effect?.type === 'search_reset') {
    effectHandled = true
    // Clearing the answer must also clear the client half of the query, or the
    // next render would paint the previous answer straight back onto the state
    // the user just cleared.
    lastSearchAnswer = ''
    lastSearchShortAnswer = ''
    lastSearchQuestion = ''
    lastSearchSources = []
    lastSearchSourceType = ''
    lastSearchOrigin = ''
    voiceSearchDiagnostics = null
    searchLocalError = ''
    voiceSearchPartial = ''
    pendingVoiceSearch = null
    clearSearchAckTimer()
    g2SearchStatus = 'idle'
    renderMobileSearch()
    renderOptimisticG2Page()
  } else if (effect?.type === 'mobile_meeting_display_mode') {
    effectHandled = true
    mobileMeetingDisplayMode = effect.mode === 'wide' ? 'wide' : 'focus'
    writeLocalSetting(MOBILE_MEETING_DISPLAY_MODE_KEY, mobileMeetingDisplayMode)
    g2Route = 'mobile_meetings'
    g2History = []
    selectedItemIndex = 0
    renderMobileMeetings()
    renderOptimisticG2Page()
  } else if (effect?.type === 'mobile_meeting_command') {
    effectHandled = true
    const action = String(effect.action || '')
    sendMobileMeetingCommand(action, effect)
    if (action === 'answer' || action === 'interview_hint' || action === 'interviewer_hint') {
      g2Route = 'mobile_meetings'
      g2History = []
      selectedItemIndex = 0
      renderOptimisticG2Page()
    }
  } else if (effect?.type === 'workout_set_done') {
    effectHandled = true
    workoutLog.markSet({ workoutCode: String(effect.workoutCode || ''), exerciseId: String(effect.exerciseId || ''), exerciseName: String(effect.exerciseName || ''), restSeconds: Number(effect.restSeconds) || 90, source: 'g2' })
    const done = workoutLog.setsDone(String(effect.exerciseId || ''))
    transientStatus.push(effect.sets ? `Set ${done}/${effect.sets} saved` : `Set ${done} saved`, 'confirmation', 2500)
    renderOptimisticG2Page()
  } else if (effect?.type === 'workout_set_undo') {
    effectHandled = true
    workoutLog.undo(String(effect.exerciseId || ''))
    transientStatus.push('Last set removed', 'confirmation', 2500)
    renderOptimisticG2Page()
  } else if (effect?.type === 'workout_rest_skip') {
    effectHandled = true
    workoutLog.skipRest()
    renderOptimisticG2Page()
  } else if (effect?.type === 'reader_autoscroll') {
    effectHandled = true
    readerAutoScroll = effect.on === true
    readerAutoPageKey = ''
    if (readerAutoScroll) transientStatus.push(`Auto-scroll on · ${readerWpm} wpm`, 'confirmation', 2500)
    renderOptimisticG2Page()
    if (currentView === 'reader') renderMobileReader()
  } else if (effect?.type === 'todo_refresh') {
    effectHandled = true
    void refreshTodoBoard()
  } else if (effect?.type === 'todo_decide') {
    effectHandled = true
    void decideTodo(String(effect.id || ''), String(effect.decision || ''), 'g2')
  } else if (effect?.type === 'health_refresh') {
    effectHandled = true
    void healthStore.refresh()
  } else if (effect?.type === 'reader_refresh') {
    effectHandled = true
    void readerStore.refresh()
  } else if (effect?.type === 'reader_conversations_refresh') {
    effectHandled = true
    void readerStore.refreshConversations()
  } else if (effect?.type === 'reader_open') {
    effectHandled = true
    const kind: ReaderKind = effect.kind === 'conversation' ? 'conversation' : 'document'
    readerStore.setPosition(kind, String(effect.id), readerStore.positionOf(kind, String(effect.id))?.page || 0, readerStore.positionOf(kind, String(effect.id))?.total || 1, String(effect.title || ''))
    void readerStore.openItem(kind, String(effect.id), String(effect.title || ''))
  } else if (effect?.type === 'reader_position') {
    effectHandled = true
    readerStore.setPosition(effect.kind === 'conversation' ? 'conversation' : 'document', String(effect.id), Number(effect.page) || 0, Number(effect.total) || 1, String(effect.title || ''))
    if (currentView === 'reader') renderMobileReader()
  } else if (effect?.type === 'open_phone_answer') {
    effectHandled = true
    setView('search')
  } else if (effect?.type === 'open_phone_service') {
    effectHandled = true
    mobileServiceId = String(effect.serviceId || '')
    setView('system')
    renderMobileSystem()
  }
  return effectHandled
}

/**
 * A first-level action chosen from the glasses' own contextual menu.
 *
 * Finishing a meeting used to cost fourteen deliberate gestures buried two
 * submenus deep. From here it is one hold, one pick, and one confirming press.
 */
async function handleContextualMenuSelection(itemId: number) {
  perfMark('g2-menu-selected', { itemId, route: g2Route })
  lastGestureDebug = `menu ${itemId} route=${g2Route}`
  const before = localG2State()
  const { state, effect, handled } = g2DisplayCore.reduceMenuSelection(before, itemId, localG2Context())
  if (!handled) {
    // An id this build does not know is a version mismatch between the page the
    // firmware still holds and the code now running. Guessing an action here
    // could pause or finish the wrong thing.
    setText('phoneStatus', `Ignored an unknown contextual-menu action (${itemId}).`)
    return
  }
  g2Route = String(state.route)
  activePage = Number(state.activePage)
  g2History = Array.isArray(state.history) ? state.history : []
  selectedItemIndex = Number(state.selectedItemIndex) || 0
  g2SemanticPageIndex = Number(state.semanticPageIndex) || 0
  g2SummaryPeriod = state.summaryPeriod === 'week' ? 'week' : 'day'
  g2ProjectId = String(state.projectId || '')
  g2ServiceId = String(state.serviceId || '')
  g2SearchStatus = String(state.searchStatus || g2SearchStatus)
  g2Revision += 1
  sendG2State('contextual_menu')
  renderOptimisticG2Page()
  await applyG2Effect(effect)
}

// --- Controls & Touchpad Gestures --------------------------------------------
const unsubscribe = bridge.onEvenHubEvent(async (event: any) => {
  if (event.audioEvent?.audioPcm) {
    const pcm = asUint8Array(event.audioEvent.audioPcm)
    const reportedAudioSource = event.audioEvent?.source
    const isGlassesAudio = reportedAudioSource == null
      || reportedAudioSource === AudioInputSource.Glasses
      || String(reportedAudioSource).toLowerCase().includes('glass')
    if (mobileMeetingState?.active?.phase === 'LISTENING' && mobileMeetingAudioRequested && isGlassesAudio) {
      mobileMeetingAudioConfirmed = true
      mobileMeetingLastPacketAt = Date.now()
      // Even App 2.2.9 classifies each frame as the wearer or someone else.
      // Candidate mode must not answer the wearer's own words, and an
      // interviewer follow-up must be built on the candidate's, not the user's.
      const role = String(event.audioEvent?.speakerRole || 'unknown').toLowerCase()
      if (role === 'self' || role === 'other') mobileMeetingSpeakerCounts[role] += pcm.length
      noteAudioForRateProbe(pcm.length)
      mobileMeetingAudioChunks.push(pcm)
      mobileMeetingAudioBytes += pcm.length
      // Keep at most five seconds while the dedicated relay reconnects. The
      // comment here used to claim the gap was visible and that nothing was
      // discarded silently. Both halves were untrue — the shift() below is a
      // real, unreported loss of the oldest captured audio — so it is now
      // counted and surfaced like every other drop.
      while (mobileMeetingAudioBytes > 160000 && mobileMeetingAudioChunks.length > 1) {
        const dropped = mobileMeetingAudioChunks.shift()!
        mobileMeetingAudioBytes -= dropped.length
        noteMobileAudioLoss('relay_offline', Math.round((dropped.length * 4) / 3))
      }
      if (mobileMeetingAudioBytes >= 32000 && mobileMeetingWs?.readyState === WebSocket.OPEN) flushMobileMeetingAudio()
      if (Date.now() % 5 < 2) { renderMobileMeetings(); renderOptimisticG2Page() }
      return
    }
    if (ui.recording && meetingAudioRequested) {
      ingestMeetingAudioPcm(pcm)
    }
    if (voiceSearchListening) {
      voiceSearchChunks.push(pcm)
      voiceSearchPackets += 1
      voiceSearchBytes += pcm.length
      const level = pcmLevel(pcm)
      voiceSearchPeakLevel = Math.max(voiceSearchPeakLevel, level)
      noteVoiceSearchLevel(level)
      // Ask for the very first partial the moment there is enough audio to be
      // worth transcribing, instead of waiting for the next tick. Waiting for
      // the timer put the user's first words on screen a second later than they
      // needed to be, and the first words are the ones that build confidence.
      if (!voiceSearchPartial && !voiceSearchPartialInFlight) requestVoiceSearchPartial()
      // Capture detail belongs on the phone. Writing it into the G2 body from
      // here bypassed the renderer and could land on top of meeting content.
      renderMobileSearch()
      if (g2Route === 'search') renderOptimisticG2Page()
      return
    }
  }

  // The OS contextual menu. Its selections are a separate event class from
  // touch input and must not go through the gesture router, which would treat
  // an unrecognised envelope as a press.
  // Hosts differ in how they wrap this: a parsed menuItemClickEvent, the raw
  // JSON under jsonData, or protobuf-style Item_ID. All three mean the same
  // thing and none of them may be allowed to fall through to the gesture router.
  const menuItemId = Number(
    event.menuItemClickEvent?.itemID
    ?? event.jsonData?.menuItemClickEvent?.itemID
    ?? (String(event.type || event.jsonData?.type || '') === 'menuItemClickEvent'
      ? (event.jsonData?.itemID ?? event.jsonData?.Item_ID)
      : undefined)
    ?? NaN,
  )
  if (Number.isFinite(menuItemId) && menuItemId > 0) {
    await handleContextualMenuSelection(menuItemId)
    return
  }

  const sysType = event.sysEvent?.eventType
  if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    if (voiceSearchCaptureActive()) await finishVoiceSearch(false)
    pendingVoiceSearch = null
    clearSearchAckTimer()
    try { ws?.close() } catch { /* noop */ }
    if (mobileMeetingReconnectTimer) { clearTimeout(mobileMeetingReconnectTimer); mobileMeetingReconnectTimer = null }
    // Exiting the app ends the meeting. Suspending the microphone alone left
    // the engine believing it was still listening.
    cancelBackgroundPause()
    finishMeetingForExit('app_exit')
    await suspendMobileMeetingAudio('system_exit')
    try { mobileMeetingWs?.close() } catch { /* noop */ }
    startupAttempted = false
    exitDialoguePending = false
    unsubscribe()
    return
  }
  if (exitDialoguePending && sysType === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
    await rebuildG2Page()
    return
  }
  if (exitDialoguePending && sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
    exitDialoguePending = false
    renderOptimisticG2Page()
    return
  }

  let decision = g2GestureRouter?.consume(event)
  if (!decision) {
    // The official Windows simulator (and some G2 firmware builds) serialize
    // CLICK_EVENT=0 as an eventSource-only envelope. Handle that exact shape
    // explicitly; lifecycle and audio envelopes remain excluded by the router.
    const omittedZero = [event?.jsonData, event?.sysEvent, event?.textEvent, event?.listEvent].some((envelope: any) => {
      if (!envelope || typeof envelope !== 'object' || Object.prototype.hasOwnProperty.call(envelope, 'eventType')) return false
      const keys = Object.keys(envelope)
      return keys.includes('eventSource') && keys.every((key) => ['eventSource', 'containerID', 'containerName'].includes(key))
    })
    if (omittedZero) decision = g2GestureRouter?.consumeGesture('press')
  }
  if (!decision) {
    if (String((import.meta as any).env?.VITE_G2_SIMULATOR_TRACE || '') === '1' && (event.sysEvent || event.textEvent || event.listEvent)) {
      console.info(`[EvenBrainG2] input ignored: undecoded raw=${JSON.stringify(event)}`)
    }
    return
  }
  if (!decision.accepted) {
    lastGestureDebug = `suppressed ${decision.gesture}: ${decision.reason}`
    if (String((import.meta as any).env?.VITE_G2_SIMULATOR_TRACE || '') === '1') console.info(`[EvenBrainG2] input ${lastGestureDebug}`)
    return
  }
  const gesture: G2Gesture = decision.gesture
  const isDouble = gesture === 'double_press'
  const isTap = gesture === 'press'
  const isScrollUp = gesture === 'swipe_up'
  const isScrollDown = gesture === 'swipe_down'
  const isScroll = isScrollUp || isScrollDown
  lastGestureDebug = `${gesture} route=${g2Route} item=${selectedItemIndex}`
  if (String((import.meta as any).env?.VITE_G2_SIMULATOR_TRACE || '') === '1') console.info(`[EvenBrainG2] input accepted ${lastGestureDebug}`)
  await handleG2GestureInput({ isDouble, isScroll, isTap, isScrollUp, isScrollDown, textPayload: '' })
  return

})

// Listen to device status updates
bridge.onDeviceStatusChanged((status: any) => {
  glassesBattery = status.batteryLevel ?? null
  isWearingGlasses = status.isWearing ?? false
  if (!ui.recording) {
    updateGlassesHUD()
  }
})

// Query device status on start
try {
  bridge.getDeviceInfo().then((deviceInfo: any) => {
    if (deviceInfo && deviceInfo.status) {
      glassesBattery = deviceInfo.status.batteryLevel ?? null
      isWearingGlasses = deviceInfo.status.isWearing ?? false
      if (!ui.recording) updateGlassesHUD()
    }
  })
} catch (e) {
  console.error("Failed to query device info on start:", e)
}

// Global timers for workout rest countdown and auto-refresh
setInterval(() => {
  if (restRemainingSeconds > 0) {
    restRemainingSeconds--
    if (!ui.recording) {
      updateGlassesHUD()
    }
  }
}, 1000)

setInterval(() => {
  refreshPhone().catch(() => {/* noop */})
}, 60000)

// Meetings whose recap has been shown (key from the display core), so the
// five-minute reminder opens once per meeting rather than once a second. One
// that could only be announced in the footer is not in it: the recap still
// opens if the wearer returns to a main screen before the meeting starts.
const remindedMeetings = new Set<string>()
const footerAnnouncedMeetings = new Set<string>()

function maybeShowMeetingReminder() {
  const context = localG2Context()
  const due = g2DisplayCore.meetingReminderDue(context, Date.now(), remindedMeetings)
  if (!due) return
  const opened = g2DisplayCore.openMeetingReminder(localG2State(), context)
  if (opened) {
    remindedMeetings.add(due.key)
    perfMark('meeting-reminder', { minutes: due.minutes, opened: true })
    applySharedSimulatorFrame(g2DisplayCore.renderG2Display(opened, context), 'local_core')
  } else if (!footerAnnouncedMeetings.has(due.key)) {
    // Recording, mid-search or deep in a menu: a footer line, not a takeover.
    footerAnnouncedMeetings.add(due.key)
    perfMark('meeting-reminder', { minutes: due.minutes, opened: false })
    transientStatus.push(`In ${due.minutes} min: ${due.title}`, 'action', 20000)
    renderOptimisticG2Page()
  }
}

setInterval(() => {
  maybeShowMeetingReminder()
  // Off the render path on purpose — see syncContextualMenu.
  void syncContextualMenu()
  sendPendingMobileMeetingAudio()
  flushMobileMeetingCommands()
  // A microphone that failed to open once must not stay closed for the rest of
  // the meeting. Retry it on its own bounded schedule.
  if (mobileMeetingState?.active?.phase === 'LISTENING' && !mobileMeetingAudioRequested && mobileMeetingAudioRetryAt && Date.now() >= mobileMeetingAudioRetryAt) {
    mobileMeetingAudioRetryAt = Date.now() + 15000
    void syncMobileMeetingAudio()
  }
  if (mobileMeetingState?.active) {
    renderMobileMeetings()
    // Every second, on every screen: the elapsed clock lives in its own corner
    // container and is drawn for the whole recording, so it has to keep ticking
    // even while the user is looking at Cockpit or Search.
    renderOptimisticG2Page()
  } else {
    // The rest countdown is drawn on the exercise screen once a second while it
    // runs (and for the minute of "rest over" after); the renderer dedupes
    // identical frames, so nothing is sent between changes.
    if (String(g2Route) === 'exercise_detail' && workoutLog.restVisible()) renderOptimisticG2Page()
    // On the phone only the banner is redrawn, so a weight being typed keeps focus.
    const restBanner = currentView === 'workout' ? document.querySelector('#mobileWorkout .workout-rest') : null
    if (restBanner) restBanner.outerHTML = workoutRestBanner() || ''
    readerAutoTick()
  }
}, 1000)

// Teleprompter: turn the page once the wearer has had time to read it. The
// clock restarts whenever the page changes for any reason (a swipe, Press to
// the next section), so a manual turn never gets a second, automatic one.
function readerAutoTick() {
  if (!readerAutoScroll) return
  if (String(g2Route) !== 'reader_page') {
    readerAutoScroll = false
    readerAutoPageKey = ''
    return
  }
  const key = `${g2ReaderKind}:${g2ReaderItemId}:${g2SemanticPageIndex}`
  if (key !== readerAutoPageKey) {
    readerAutoPageKey = key
    readerAutoPageAt = Date.now()
    return
  }
  const waitMs = g2DisplayCore.readerAutoAdvanceMs(localG2State(), localG2Context())
  if (!waitMs) {
    // Last page (or nothing open): stop instead of ticking forever.
    readerAutoScroll = false
    showTransient('Auto-scroll finished', 'confirmation', 2500)
    return
  }
  if (Date.now() - readerAutoPageAt < waitMs) return
  const { effect } = applyLocalG2Gesture('scroll_down')
  sendG2State('reader_autoscroll')
  void applyG2Effect(effect)
}

// --- App lifecycle ---------------------------------------------------------
// The rule, stated once so both handlers below can be read against it:
//
//   backgrounded (visibilitychange -> hidden)  => PAUSE. Recoverable, and the
//       engine watchdog finalises it if the user never comes back.
//   closed/terminated (pagehide, SYSTEM_EXIT)  => FINISH. The meeting is over.
//
// Before this, hiding the page only stopped the microphone. The engine was
// never told anything, so the session stayed LISTENING and its timer kept
// running -- which is how a meeting reached 370 minutes with nobody in it.
let mobileMeetingAutoPaused = false
let mobileMeetingBackgroundTimer: ReturnType<typeof setTimeout> | null = null
// Glancing at a notification, taking a call, or the screen locking for a moment
// must not end a meeting -- the whole point of the glasses is that the phone
// stays in a pocket. Capture is suspended immediately either way (the host
// stops delivering PCM to a hidden page), so this window costs no audio; it
// only decides whether the session is paused or simply waiting.
const MOBILE_MEETING_BACKGROUND_GRACE_MS = 45000

function pauseMeetingForBackground() {
  const active = mobileMeetingState?.active
  if (!active || !['LISTENING', 'RESUMING'].includes(String(active.phase))) return
  mobileMeetingAutoPaused = true
  sendMobileMeetingCommand('pause', { reason: 'app_backgrounded' })
}

function scheduleBackgroundPause() {
  const active = mobileMeetingState?.active
  if (!active || !['LISTENING', 'RESUMING'].includes(String(active.phase))) return
  if (mobileMeetingBackgroundTimer) clearTimeout(mobileMeetingBackgroundTimer)
  mobileMeetingBackgroundTimer = setTimeout(() => {
    mobileMeetingBackgroundTimer = null
    if (document.visibilityState === 'visible') return
    pauseMeetingForBackground()
  }, MOBILE_MEETING_BACKGROUND_GRACE_MS)
}

function cancelBackgroundPause() {
  if (!mobileMeetingBackgroundTimer) return
  clearTimeout(mobileMeetingBackgroundTimer)
  mobileMeetingBackgroundTimer = null
}

function finishMeetingForExit(reason: string) {
  const active = mobileMeetingState?.active
  if (!active || ['STOPPING', 'COMPLETED'].includes(String(active.phase))) return
  sendMobileMeetingCommand('finish', { reason })
  // The socket is about to go; give the frame its one chance to leave.
  flushMobileMeetingCommands()
}

// While the app is in front with a meeting open, it tells the engine so every
// few seconds. Losing that signal is what identifies an abandoned session, so
// it must be cheap and must not queue behind anything slow.
const MOBILE_MEETING_HEARTBEAT_MS = 5000
// Four missed heartbeats. The engine answers every one with
// `mobile_meeting_heartbeat_ack`, so silence for this long on an open socket
// means the link is half-open and will never recover on its own.
const MOBILE_MEETING_LINK_DEAD_MS = 21000
setInterval(() => {
  if (document.visibilityState !== 'visible') return
  if (!mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) return

  // A half-open socket accepts sends forever and delivers nothing. Without this
  // check the app kept a phantom meeting alive for days: the timer climbed past
  // a hundred hours, the transcript said "waiting for the glasses microphone",
  // and every packet of the user's speech was sent into a socket with no other
  // end. Closing it turns a permanent freeze into a three-second reconnect.
  if (mobileMeetingLastInboundAt && Date.now() - mobileMeetingLastInboundAt > MOBILE_MEETING_LINK_DEAD_MS) {
    perfMark('mobile-meeting-link-dead', { silentMs: Date.now() - mobileMeetingLastInboundAt })
    setText('phoneStatus', 'Meeting link went silent — reconnecting.')
    mobileMeetingLastInboundAt = 0
    try { mobileMeetingWs.close() } catch { /* onclose schedules the reconnect */ }
    connectMobileMeeting()
    return
  }

  // Sent whether or not a meeting is running. It used to be gated on having an
  // active session, which meant an idle link was never proven — and an idle
  // link that has silently died is exactly how the app came back holding a
  // meeting the engine had already finished.
  try { mobileMeetingWs.send(JSON.stringify({ type: 'mobile_meeting_heartbeat', sessionId: g2SessionId, appVersion: APP_VERSION })) } catch { /* the reconnect path covers this */ }
}, MOBILE_MEETING_HEARTBEAT_MS)

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (voiceSearchCaptureActive()) void finishVoiceSearch(false)
    pendingVoiceSearch = null
    clearSearchAckTimer()
    scheduleBackgroundPause()
    if (mobileMeetingAudioRequested) {
      flushMobileMeetingAudio()
      mobileMeetingAudioGeneration += 1
      mobileMeetingAudioRequested = false
      mobileMeetingAudioConfirmed = false
      void bridge.audioControl(false, AudioInputSource.Glasses).catch(() => {/* suspended */})
    }
    return
  }
  if (document.visibilityState === 'visible') {
    cancelBackgroundPause()
    if (!mobileMeetingWs || mobileMeetingWs.readyState !== WebSocket.OPEN) connectMobileMeeting()
    // Coming back never silently resumes capture: the user paused by leaving,
    // so they get to decide when it starts again.
    if (mobileMeetingAutoPaused) {
      mobileMeetingAutoPaused = false
      showTransient('Paused while you were away', 'confirmation', 5000)
    }
    void syncMobileMeetingAudio()
    if (Date.now() - lastPhoneRefreshAt > 60000) refreshPhone().catch(() => {/* noop */})
  }
})

// pagehide is the last event a webview reliably gets before it goes away for
// good. `persisted` true means it is being cached and may come back, which is a
// background, not a close.
window.addEventListener('pagehide', (event) => {
  if ((event as PageTransitionEvent).persisted) { scheduleBackgroundPause(); return }
  cancelBackgroundPause()
  finishMeetingForExit('app_closed')
})

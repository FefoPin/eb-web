// Phone side of the G2 Reader.
//
// The PC extracts PDF/DOCX text (pdf.js and mammoth do not belong in a 100 KB
// glasses app); the phone keeps a copy of every document it has opened so
// reading never depends on the relay, and remembers where you stopped in each
// document and conversation. Pasted text is normalised locally first, so it is
// readable even when the PC is off, and is pushed to the PC when it is back.

export type ReaderKind = 'document' | 'conversation'
export type ReaderSection = { heading: string; text: string }
export type ReaderWarning = { code: string; message: string }
export type ReaderDocMeta = {
  id: string
  title: string
  kind: string
  file_name?: string
  updated_at?: string
  stats?: { chars?: number; words?: number; sections?: number; readingMinutes?: number; pages?: number }
  warnings?: ReaderWarning[]
  localOnly?: boolean
}
export type ReaderConversationMeta = { id: string; provider?: string; title: string; project?: string; updated_at?: string; day?: string; message_count?: number }
export type ReaderOpen = {
  id: string
  kind: ReaderKind
  title: string
  status: 'loading' | 'ready' | 'error'
  error?: string
  updated_at?: string
  sections: ReaderSection[]
}
export type ReaderPosition = { page: number; total: number; at: string }
type Api = (path: string, options?: RequestInit) => Promise<any>
type Normalize = (text: string, options: { title?: string; kind?: string }) => { title: string; kind: string; sections: ReaderSection[]; stats: any; warnings: ReaderWarning[] }

const KEY_INDEX = 'evenBrainReader:index:v1'
const KEY_POSITIONS = 'evenBrainReader:positions:v1'
const KEY_LAST = 'evenBrainReader:last:v1'
const KEY_DOC = (id: string) => `evenBrainReader:doc:v1:${id}`
// The WebView gives an origin roughly 5 MB. Documents are kept up to this
// budget, least recently opened evicted first; an evicted one is fetched from
// the PC again the next time it is opened.
const DOC_BUDGET_CHARS = 2_500_000
export const UPLOAD_CHUNK_BYTES = 192 * 1024
export const MAX_FILE_BYTES = 15 * 1024 * 1024

function readJson<T>(storage: Storage | null, key: string, fallback: T): T {
  try {
    const raw = storage?.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
function writeJson(storage: Storage | null, key: string, value: unknown) {
  try {
    storage?.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

function hash(text: string) {
  // FNV-1a, enough to name a local-only document; the PC re-keys it on sync.
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

export function readerErrorMessage(error: unknown) {
  const raw = String((error as any)?.message || error || '')
  try {
    const parsed = JSON.parse(raw)
    if (parsed?.error) return String(parsed.error).replace(/^[a-z_]+:\s*/, '')
  } catch { /* not JSON */ }
  if (/Failed to fetch|NetworkError|aborted|timeout|Load failed/i.test(raw)) return 'PC fora de alcance'
  return raw.replace(/^[a-z_]+:\s*/, '').slice(0, 160) || 'Erro desconhecido'
}

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader === 'undefined') {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(binary)
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error || new Error('read failed'))
    reader.onload = () => resolve(String(reader.result || '').replace(/^data:[^,]*,/, ''))
    reader.readAsDataURL(blob)
  })
}

export class ReaderStore {
  documents: ReaderDocMeta[] = []
  conversations: ReaderConversationMeta[] = []
  conversationsTotal = 0
  positions: Record<string, ReaderPosition> = {}
  last: { kind: ReaderKind; id: string; title: string } | null = null
  open: ReaderOpen | null = null
  status: 'idle' | 'loading' | 'ok' | 'offline' = 'idle'
  conversationsStatus: 'idle' | 'loading' | 'ok' | 'offline' = 'idle'
  private conversationCache = new Map<string, ReaderOpen>()
  private openSequence = 0
  private storage: Storage | null
  private api: Api
  private normalize: Normalize | null
  private onChange: () => void

  constructor(options: { storage: Storage | null; api: Api; normalize?: Normalize | null; onChange?: () => void }) {
    this.storage = options.storage
    this.api = options.api
    this.normalize = options.normalize || null
    this.onChange = options.onChange || (() => {})
    this.documents = readJson<ReaderDocMeta[]>(this.storage, KEY_INDEX, [])
    this.positions = readJson<Record<string, ReaderPosition>>(this.storage, KEY_POSITIONS, {})
    this.last = readJson<ReaderStore['last']>(this.storage, KEY_LAST, null)
  }

  /** What the G2 display core reads as `context.reader`. */
  context() {
    return {
      documents: this.documents,
      conversations: this.conversations,
      conversationsTotal: this.conversationsTotal,
      conversationsStatus: this.conversationsStatus,
      status: this.status,
      positions: this.positions,
      last: this.last,
      open: this.open,
    }
  }

  positionOf(kind: ReaderKind, id: string) {
    return this.positions[`${kind}:${id}`] || null
  }

  private saveIndex() { writeJson(this.storage, KEY_INDEX, this.documents) }

  private cachedSections(id: string): ReaderOpen | null {
    return readJson<ReaderOpen | null>(this.storage, KEY_DOC(id), null)
  }

  private cacheDocument(doc: { id: string; title: string; updated_at?: string; sections: ReaderSection[] }) {
    const entry = { id: doc.id, kind: 'document' as const, title: doc.title, status: 'ready' as const, updated_at: doc.updated_at, sections: doc.sections, cachedAt: new Date().toISOString() }
    const size = (value: ReaderOpen) => value.sections.reduce((n, s) => n + s.text.length + s.heading.length, 0)
    // Evict the least recently opened documents until this one fits the budget.
    const cached = this.documents
      .filter((meta) => meta.id !== doc.id)
      .map((meta) => ({ meta, value: this.cachedSections(meta.id), at: this.positions[`document:${meta.id}`]?.at || '' }))
      .filter((item) => item.value && !item.meta.localOnly) as { meta: ReaderDocMeta; value: ReaderOpen; at: string }[]
    let total = cached.reduce((n, item) => n + size(item.value), 0) + size(entry)
    for (const item of cached.sort((a, b) => a.at.localeCompare(b.at))) {
      if (total <= DOC_BUDGET_CHARS) break
      try { this.storage?.removeItem(KEY_DOC(item.meta.id)) } catch { /* ignore */ }
      total -= size(item.value)
    }
    if (!writeJson(this.storage, KEY_DOC(doc.id), entry)) {
      // Quota still exceeded: the document stays readable this session and is
      // fetched again next time. Nothing is lost on the PC.
      return false
    }
    return true
  }

  private upsertMeta(meta: ReaderDocMeta) {
    const rest = this.documents.filter((doc) => doc.id !== meta.id)
    this.documents = [meta, ...rest]
    this.saveIndex()
  }

  async refresh() {
    this.status = this.documents.length ? this.status : 'loading'
    try {
      const library = await this.api('/v1/reader/library?limit=120')
      const server: ReaderDocMeta[] = Array.isArray(library?.documents) ? library.documents : []
      const localOnly = this.documents.filter((doc) => doc.localOnly && !server.some((item) => item.id === doc.id))
      this.documents = [...localOnly, ...server]
      this.saveIndex()
      this.conversations = Array.isArray(library?.conversations) ? library.conversations : this.conversations
      this.conversationsTotal = Number(library?.conversationsTotal || this.conversations.length)
      this.conversationsStatus = 'ok'
      this.status = 'ok'
      void this.syncLocalOnly()
    } catch {
      this.status = 'offline'
      if (!this.conversations.length) this.conversationsStatus = 'offline'
    }
    this.onChange()
  }

  async refreshConversations(query = '') {
    if (!this.conversations.length) this.conversationsStatus = 'loading'
    this.onChange()
    try {
      const library = await this.api(`/v1/reader/library?limit=200${query ? `&q=${encodeURIComponent(query)}` : ''}`)
      this.conversations = Array.isArray(library?.conversations) ? library.conversations : []
      this.conversationsTotal = Number(library?.conversationsTotal || this.conversations.length)
      this.conversationsStatus = 'ok'
    } catch {
      this.conversationsStatus = this.conversations.length ? 'ok' : 'offline'
    }
    this.onChange()
  }

  /** Loads an item for reading; the cached copy is shown at once when present. */
  async openItem(kind: ReaderKind, id: string, title = '') {
    const sequence = ++this.openSequence
    const known = kind === 'document' ? this.documents.find((doc) => doc.id === id) : this.conversations.find((item) => item.id === id)
    const label = title || known?.title || ''
    if (kind === 'document') {
      const cached = this.cachedSections(id)
      if (cached && Array.isArray(cached.sections) && (!known?.updated_at || !cached.updated_at || cached.updated_at >= known.updated_at)) {
        this.open = { ...cached, kind, title: known?.title || cached.title, status: 'ready' }
        this.onChange()
        return this.open
      }
    } else if (this.conversationCache.has(id)) {
      this.open = this.conversationCache.get(id)!
      this.onChange()
      // Refresh in the background: a conversation still in progress grows.
      void this.fetchItem(kind, id, label, sequence, true)
      return this.open
    }
    this.open = { id, kind, title: label, status: 'loading', sections: [] }
    this.onChange()
    return this.fetchItem(kind, id, label, sequence, false)
  }

  private async fetchItem(kind: ReaderKind, id: string, label: string, sequence: number, quiet: boolean) {
    try {
      if (kind === 'document') {
        const response = await this.api(`/v1/reader/document?id=${encodeURIComponent(id)}`)
        const doc = response.document
        this.cacheDocument(doc)
        if (sequence === this.openSequence) this.open = { id, kind, title: doc.title, status: 'ready', updated_at: doc.updated_at, sections: doc.sections }
      } else {
        const response = await this.api(`/v1/reader/conversation?id=${encodeURIComponent(id)}`, { signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(20000) : undefined })
        const chat = response.conversation
        const value: ReaderOpen = { id, kind, title: chat.title, status: 'ready', updated_at: chat.updated_at, sections: chat.sections }
        this.conversationCache.set(id, value)
        if (this.conversationCache.size > 6) this.conversationCache.delete(this.conversationCache.keys().next().value as string)
        if (sequence === this.openSequence) this.open = value
      }
    } catch (error) {
      if (!quiet && sequence === this.openSequence) this.open = { id, kind, title: label, status: 'error', error: readerErrorMessage(error), sections: [] }
    }
    this.onChange()
    return this.open
  }

  setPosition(kind: ReaderKind, id: string, page: number, total: number, title = '') {
    this.positions[`${kind}:${id}`] = { page: Math.max(0, page), total: Math.max(1, total), at: new Date().toISOString() }
    this.last = { kind, id, title: title || this.last?.title || '' }
    writeJson(this.storage, KEY_POSITIONS, this.positions)
    writeJson(this.storage, KEY_LAST, this.last)
  }

  /** Pasted text: saved on the PC, or kept locally when the PC is unreachable. */
  async addText(title: string, text: string): Promise<{ meta: ReaderDocMeta; offline: boolean }> {
    const value = String(text || '')
    if (!value.trim()) throw new Error('Cole algum texto primeiro')
    try {
      const response = await this.api('/v1/reader/text', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, text: value }),
        signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(30000) : undefined,
      })
      return { meta: this.acceptServerDocument(response.document), offline: false }
    } catch (error) {
      if (!this.normalize || readerErrorMessage(error) !== 'PC fora de alcance') throw error
      const normalized = this.normalize(value, { title: title || 'Texto colado', kind: 'txt' })
      const id = `l${hash(value)}`
      const meta: ReaderDocMeta = { id, title: normalized.title, kind: 'txt', updated_at: new Date().toISOString(), stats: normalized.stats, warnings: normalized.warnings, localOnly: true }
      writeJson(this.storage, KEY_DOC(id), { id, kind: 'document', title: meta.title, status: 'ready', updated_at: meta.updated_at, sections: normalized.sections, source: value.slice(0, 1_600_000) })
      this.upsertMeta(meta)
      this.onChange()
      return { meta, offline: true }
    }
  }

  private acceptServerDocument(doc: any): ReaderDocMeta {
    const meta: ReaderDocMeta = { id: doc.id, title: doc.title, kind: doc.kind, file_name: doc.file_name, updated_at: doc.updated_at, stats: doc.stats, warnings: doc.warnings }
    this.cacheDocument(doc)
    this.upsertMeta(meta)
    this.onChange()
    return meta
  }

  /** A PDF/DOCX/TXT file, sent to the PC in chunks small enough for the relay. */
  async addFile(file: File, title: string, onProgress: (fraction: number, label: string) => void): Promise<ReaderDocMeta> {
    if (!file || !file.size) throw new Error('Arquivo vazio')
    if (file.size > MAX_FILE_BYTES) throw new Error(`Arquivo grande demais (máximo ${MAX_FILE_BYTES / 1024 / 1024} MB)`)
    onProgress(0, 'Preparando envio…')
    const begin = await this.api('/v1/reader/upload/begin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: file.name, size: file.size, title }),
    })
    const chunk = Math.min(UPLOAD_CHUNK_BYTES, Number(begin.chunkBytes) || UPLOAD_CHUNK_BYTES)
    const count = Math.ceil(file.size / chunk)
    for (let index = 0; index < count; index += 1) {
      const data = await blobToBase64(file.slice(index * chunk, Math.min(file.size, (index + 1) * chunk)))
      let attempt = 0
      // A chunk is retried a few times: the PC acknowledges a duplicate, so a
      // retry after a lost response can never append the same bytes twice.
      for (;;) {
        try {
          await this.api('/v1/reader/upload/chunk', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ uploadId: begin.uploadId, index, data }),
            signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(30000) : undefined,
          })
          break
        } catch (error) {
          attempt += 1
          if (attempt >= 3) throw error
          await new Promise((resolve) => setTimeout(resolve, 600 * attempt))
        }
      }
      onProgress((index + 1) / (count + 1), `Enviando ${Math.round(((index + 1) / count) * 100)}%`)
    }
    onProgress(count / (count + 1), 'Lendo o documento no PC…')
    const finished = await this.api('/v1/reader/upload/finish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uploadId: begin.uploadId, title }),
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(120000) : undefined,
    })
    onProgress(1, 'Pronto')
    return this.acceptServerDocument(finished.document)
  }

  async remove(id: string) {
    const meta = this.documents.find((doc) => doc.id === id)
    if (meta && !meta.localOnly) {
      await this.api('/v1/reader/document/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    }
    this.documents = this.documents.filter((doc) => doc.id !== id)
    this.saveIndex()
    try { this.storage?.removeItem(KEY_DOC(id)) } catch { /* ignore */ }
    delete this.positions[`document:${id}`]
    writeJson(this.storage, KEY_POSITIONS, this.positions)
    if (this.last?.kind === 'document' && this.last.id === id) {
      this.last = null
      writeJson(this.storage, KEY_LAST, null)
    }
    if (this.open?.id === id) this.open = null
    this.onChange()
  }

  /** Local-only pastes go to the PC once it answers again. */
  private syncing = false
  async syncLocalOnly() {
    if (this.syncing) return
    this.syncing = true
    try {
      for (const meta of this.documents.filter((doc) => doc.localOnly)) {
        const stored = readJson<any>(this.storage, KEY_DOC(meta.id), null)
        if (!stored?.source) continue
        const response = await this.api('/v1/reader/text', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: meta.title, text: stored.source }) })
        const doc = response.document
        // Keep the reading position across the re-keying.
        const position = this.positions[`document:${meta.id}`]
        if (position) this.positions[`document:${doc.id}`] = position
        if (this.last?.id === meta.id) this.last = { ...this.last, id: doc.id }
        writeJson(this.storage, KEY_POSITIONS, this.positions)
        writeJson(this.storage, KEY_LAST, this.last)
        this.documents = this.documents.filter((item) => item.id !== meta.id)
        try { this.storage?.removeItem(KEY_DOC(meta.id)) } catch { /* ignore */ }
        this.acceptServerDocument(doc)
      }
    } catch {
      /* still offline; try again on the next refresh */
    } finally {
      this.syncing = false
    }
  }
}

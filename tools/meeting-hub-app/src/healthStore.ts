// Phone side of Health.
//
// The PC owns the data (Apple Health exports are gigabytes; HealthKit is not
// reachable from an Even Hub WebView). The phone keeps the last summary it got,
// so the glasses still show last night and this week when the PC is off, and
// says how old that copy is.

export type HealthStatus = 'idle' | 'loading' | 'ready' | 'offline' | 'error'
type Api = (path: string, options?: RequestInit) => Promise<any>

const KEY_SUMMARY = 'evenBrainHealth:summary:v1'
export const HEALTH_MAX_UPLOAD_BYTES = 400 * 1024 * 1024

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error || new Error('read failed'))
    reader.onload = () => resolve(String(reader.result || '').replace(/^data:[^,]*,/, ''))
    reader.readAsDataURL(blob)
  })
}

export class HealthStore {
  summary: any = null
  status: HealthStatus = 'idle'
  error = ''
  fetchedAt = 0
  private storage: Storage | null
  private api: Api
  private onChange: () => void
  private inflight: Promise<void> | null = null

  constructor(options: { storage: Storage | null; api: Api; onChange: () => void }) {
    this.storage = options.storage
    this.api = options.api
    this.onChange = options.onChange
    try {
      const cached = JSON.parse(this.storage?.getItem(KEY_SUMMARY) || 'null')
      if (cached && cached.summary && cached.summary.ok) {
        this.summary = cached.summary
        this.fetchedAt = Number(cached.fetchedAt) || 0
      }
    } catch { /* a corrupt cache is just no cache */ }
  }

  hasData(): boolean {
    return Number(this.summary?.coverage?.days) > 0 || (this.summary?.workouts?.recent || []).length > 0
  }

  importing(): boolean { return Boolean(this.summary?.import?.running) }

  /** What the G2 display core reads as context.health. */
  context(): any {
    return { ...(this.summary || {}), status: this.status, fetched_at: this.fetchedAt }
  }

  refresh(): Promise<void> {
    if (this.inflight) return this.inflight
    this.status = 'loading'
    this.onChange()
    this.inflight = (async () => {
      try {
        const value = await this.api('/v1/health/summary')
        if (!value || value.ok === false) throw new Error(value?.error || 'health summary unavailable')
        this.summary = value
        this.fetchedAt = Date.now()
        this.status = 'ready'
        this.error = ''
        try { this.storage?.setItem(KEY_SUMMARY, JSON.stringify({ summary: value, fetchedAt: this.fetchedAt })) } catch { /* quota: keep in memory */ }
      } catch (error: any) {
        // With a cached copy the screens keep showing it, labelled as old.
        this.status = 'offline'
        this.error = String(error?.message || error || 'offline').slice(0, 160)
      } finally {
        this.inflight = null
        this.onChange()
      }
    })()
    return this.inflight
  }

  // export.zip straight from the phone to the PC, never through a synced
  // folder. Chunked: the relay caps one request at ~10 MB.
  async upload(file: File, onProgress: (fraction: number, label: string) => void): Promise<any> {
    if (!file || !file.size) throw new Error('Arquivo vazio')
    if (file.size > HEALTH_MAX_UPLOAD_BYTES) throw new Error(`Arquivo grande demais (máximo ${HEALTH_MAX_UPLOAD_BYTES / 1024 / 1024} MB)`)
    const post = (path: string, body: any, timeoutMs = 30000) => this.api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined,
    })
    onProgress(0, 'Preparando envio…')
    const begin = await post('/v1/health/upload/begin', { fileName: file.name, size: file.size })
    const chunk = Math.min(192 * 1024, Number(begin.chunkBytes) || 192 * 1024)
    const count = Math.ceil(file.size / chunk)
    const started = Date.now()
    for (let index = 0; index < count; index += 1) {
      const data = await blobToBase64(file.slice(index * chunk, Math.min(file.size, (index + 1) * chunk)))
      for (let attempt = 1; ; attempt += 1) {
        try { await post('/v1/health/upload/chunk', { uploadId: begin.uploadId, index, data }); break } catch (error) {
          if (attempt >= 4) throw error
          await new Promise((resolve) => setTimeout(resolve, 700 * attempt))
        }
      }
      const done = (index + 1) / count
      const elapsed = (Date.now() - started) / 1000
      const left = done > 0.02 ? Math.round((elapsed / done) * (1 - done)) : 0
      onProgress(done * 0.95, `Enviando ${Math.round(done * 100)}%${left > 5 ? ` · ~${left > 90 ? `${Math.round(left / 60)} min` : `${left} s`}` : ''}`)
    }
    onProgress(0.97, 'Importando no PC…')
    const finished = await post('/v1/health/upload/finish', { uploadId: begin.uploadId }, 60000)
    await this.refresh()
    onProgress(1, 'Enviado · importação em andamento no PC')
    return finished
  }

  async importInbox(): Promise<any> {
    const result = await this.api('/v1/health/import-inbox', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    await this.refresh()
    return result
  }
}

export function minutesLabel(minutes: any): string {
  const n = Number(minutes)
  if (minutes === null || minutes === undefined || !Number.isFinite(n)) return '—'
  const m = Math.round(n)
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
}

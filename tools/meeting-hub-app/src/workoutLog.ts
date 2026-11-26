// Sets marked during a workout — one Press on the G2 or one tap on the phone —
// with an optional weight, and the rest countdown that follows each set.
//
// Local first: a Press at the gym must count even when the phone has no signal
// or the PC is off. Every set carries a client id, operations wait in a queue
// that survives the app being closed, and the PC (/v1/workout/sets) records an
// id once however many times a flaky connection makes the phone resend it.

export type WorkoutSet = { id: string; n: number; weightKg: number | null; reps: number | null; at: string }
export type WorkoutDay = {
  date: string
  exercises: Record<string, { name: string; sets: WorkoutSet[] }>
  restEndsAt: number
  restExerciseId: string
  last: Record<string, { label: string; date?: string }>
}
type Op = { action: 'add' | 'undo' | 'weight'; payload: Record<string, unknown> }
type Api = (path: string, options?: RequestInit) => Promise<any>

const KEY = (profile: string) => `evenBrainWorkoutLog:v1:${profile}`

export function localDateKey(ms: number) {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function emptyDay(date: string): WorkoutDay {
  return { date, exercises: {}, restEndsAt: 0, restExerciseId: '', last: {} }
}

function positive(value: unknown, max: number): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 && n <= max ? Math.round(n * 10) / 10 : null
}

export class WorkoutLog {
  private storage: Storage | null
  private api: Api
  private profile: () => string
  private now: () => number
  private onChange: () => void
  private day: WorkoutDay
  private queue: Op[]
  private loadedProfile = ''
  private flushing: Promise<void> | null = null
  private counter = 0
  status: 'idle' | 'synced' | 'pending' | 'offline' = 'idle'

  constructor(options: { storage: Storage | null; api: Api; profile: () => string; now?: () => number; onChange?: () => void }) {
    this.storage = options.storage
    this.api = options.api
    this.profile = options.profile
    this.now = options.now || (() => Date.now())
    this.onChange = options.onChange || (() => {})
    this.day = emptyDay(localDateKey(this.now()))
    this.queue = []
    this.load()
  }

  private load() {
    const profile = this.profile()
    this.loadedProfile = profile
    try {
      const raw = this.storage?.getItem(KEY(profile))
      const parsed = raw ? JSON.parse(raw) : null
      this.queue = Array.isArray(parsed?.queue) ? parsed.queue : []
      const today = localDateKey(this.now())
      this.day = parsed?.day?.date === today ? { ...emptyDay(today), ...parsed.day } : { ...emptyDay(today), last: parsed?.day?.last || {} }
    } catch {
      this.day = emptyDay(localDateKey(this.now()))
      this.queue = []
    }
  }

  private save() {
    try { this.storage?.setItem(KEY(this.loadedProfile), JSON.stringify({ day: this.day, queue: this.queue })) } catch { /* quota: memory still works */ }
  }

  /** Re-anchor on the profile and the calendar day before every use. */
  private current() {
    if (this.profile() !== this.loadedProfile) this.load()
    const today = localDateKey(this.now())
    if (this.day.date !== today) {
      this.day = { ...emptyDay(today), last: this.day.last }
      this.save()
    }
    return this.day
  }

  /** What the display core reads as context.workoutLog. */
  context(): WorkoutDay {
    return this.current()
  }

  setsDone(exerciseId: string) {
    return this.current().exercises[exerciseId]?.sets.length || 0
  }

  totalSets() {
    return Object.values(this.current().exercises).reduce((sum, item) => sum + item.sets.length, 0)
  }

  restLeftSeconds() {
    const day = this.current()
    return day.restEndsAt ? Math.ceil((day.restEndsAt - this.now()) / 1000) : null
  }

  /** True while a rest countdown (or its one-minute "rest over") is on screen. */
  restVisible() {
    const day = this.current()
    return day.restEndsAt > 0 && this.now() < day.restEndsAt + 60000
  }

  markSet(input: { workoutCode?: string; exerciseId: string; exerciseName: string; restSeconds?: number; weightKg?: number | null; reps?: number | null; source?: string }) {
    const day = this.current()
    const exerciseId = String(input.exerciseId || '').trim()
    if (!exerciseId) return
    const at = new Date(this.now()).toISOString()
    this.counter += 1
    const id = `${day.date}:${exerciseId}:${this.now()}:${this.counter}`
    const bucket = day.exercises[exerciseId] || (day.exercises[exerciseId] = { name: input.exerciseName, sets: [] })
    const set: WorkoutSet = { id, n: bucket.sets.length + 1, weightKg: positive(input.weightKg, 1000), reps: positive(input.reps, 500), at }
    bucket.sets.push(set)
    const rest = Number(input.restSeconds)
    day.restEndsAt = this.now() + (Number.isFinite(rest) && rest > 0 ? rest : 90) * 1000
    day.restExerciseId = exerciseId
    this.queue.push({ action: 'add', payload: { id, date: day.date, workoutCode: input.workoutCode || '', exerciseId, exerciseName: input.exerciseName, weightKg: set.weightKg, reps: set.reps, at, source: input.source || 'g2' } })
    this.changed()
  }

  undo(exerciseId: string) {
    const day = this.current()
    const bucket = day.exercises[exerciseId]
    const set = bucket?.sets.pop()
    if (!set) return
    if (!bucket.sets.length) delete day.exercises[exerciseId]
    // A set that never left the phone is simply forgotten; one the PC already
    // has needs an undo sent after it.
    const queued = this.queue.findIndex((op) => op.action === 'add' && op.payload.id === set.id)
    if (queued >= 0) this.queue.splice(queued, 1)
    else this.queue.push({ action: 'undo', payload: { date: day.date, exerciseId } })
    if (day.restExerciseId === exerciseId) day.restEndsAt = 0
    this.changed()
  }

  setWeight(exerciseId: string, weightKg: number | null, reps: number | null) {
    const day = this.current()
    const set = day.exercises[exerciseId]?.sets.at(-1)
    if (!set) return
    set.weightKg = positive(weightKg, 1000)
    set.reps = positive(reps, 500)
    const queued = this.queue.find((op) => op.action === 'add' && op.payload.id === set.id)
    if (queued) { queued.payload.weightKg = set.weightKg; queued.payload.reps = set.reps }
    else this.queue.push({ action: 'weight', payload: { date: day.date, exerciseId, weightKg: set.weightKg, reps: set.reps } })
    this.changed()
  }

  skipRest() {
    const day = this.current()
    if (!day.restEndsAt) return
    day.restEndsAt = 0
    this.save()
    this.onChange()
  }

  private changed() {
    this.status = 'pending'
    this.save()
    this.onChange()
    void this.flush()
  }

  /** Send queued operations in order; stop at the first failure and keep it. */
  flush(): Promise<void> {
    // A call during an attempt gets one more attempt after it, so an op added
    // while a send was failing is not left waiting for the next set.
    if (this.flushing) return this.flushing.then(() => (this.queue.length ? this.flush() : undefined))
    this.flushing = (async () => {
      try {
        while (this.queue.length) {
          const op = this.queue[0]
          const profile = this.loadedProfile
          const result = await this.api('/v1/workout/sets', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...op.payload, action: op.action, profile }),
          })
          this.queue.shift()
          if (!this.queue.length) this.adopt(result)
          this.save()
        }
        this.status = 'synced'
      } catch {
        this.status = 'offline'
      } finally {
        this.flushing = null
        this.onChange()
      }
    })()
    return this.flushing
  }

  /** Pull today's sets (another device may have logged some) and last weights. */
  async refresh() {
    const day = this.current()
    if (this.queue.length) return this.flush()
    try {
      const result = await this.api(`/v1/workout/sets?profile=${encodeURIComponent(this.loadedProfile)}&date=${day.date}`)
      if (!this.queue.length) this.adopt(result)
      this.status = 'synced'
      this.save()
    } catch {
      this.status = 'offline'
    }
    this.onChange()
  }

  // The PC's view of the day replaces the local one only when nothing local is
  // waiting to be sent; the rest timer is a phone-only concern and is kept.
  private adopt(result: any) {
    const day = this.current()
    if (!result || result.date !== day.date || typeof result.exercises !== 'object') return
    const exercises: WorkoutDay['exercises'] = {}
    for (const [exerciseId, value] of Object.entries<any>(result.exercises || {})) {
      const known = day.exercises[exerciseId]?.sets || []
      exercises[exerciseId] = {
        name: String(value?.name || day.exercises[exerciseId]?.name || ''),
        sets: (Array.isArray(value?.sets) ? value.sets : []).map((set: any, index: number) => ({
          id: known[index]?.id || `${day.date}:${exerciseId}:server:${index}`,
          n: index + 1,
          weightKg: positive(set?.weightKg, 1000),
          reps: positive(set?.reps, 500),
          at: String(set?.at || ''),
        })),
      }
    }
    day.exercises = exercises
    if (result.last && typeof result.last === 'object') day.last = result.last
  }
}

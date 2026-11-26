import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WorkoutLog, localDateKey } from './workoutLog.ts'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => map.clear(),
    key: () => null,
    length: 0,
  } as unknown as Storage
}

function setup(options: { fail?: boolean } = {}) {
  let now = Date.parse('2026-11-17T18:00:00')
  const calls: any[] = []
  const server: Record<string, any[]> = {}
  let failing = Boolean(options.fail)
  const storage = memoryStorage()
  const api = async (path: string, init?: RequestInit) => {
    if (failing) throw new Error('offline')
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ path, body })
    if (body?.action === 'add' && !(server[body.exerciseId] || []).some((s) => s.id === body.id)) (server[body.exerciseId] ||= []).push({ id: body.id, weightKg: body.weightKg })
    if (body?.action === 'undo') server[body.exerciseId]?.pop()
    const exercises = Object.fromEntries(Object.entries(server).filter(([, sets]) => sets.length).map(([id, sets]) => [id, { name: id, sets }]))
    return { ok: true, date: localDateKey(now), exercises, last: { 'leg press': { label: '100 kg × 10' } } }
  }
  const log = new WorkoutLog({ storage, api, profile: () => 'primary', now: () => now })
  return { log, calls, server, storage, api, advance: (ms: number) => { now += ms }, setFailing: (value: boolean) => { failing = value }, now: () => now }
}

test('a set counts at once, starts the prescribed rest and reaches the PC once', async () => {
  const { log, calls, server } = setup()
  log.markSet({ workoutCode: 'T1', exerciseId: 'agach', exerciseName: 'Agachamento', restSeconds: 120 })
  assert.equal(log.setsDone('agach'), 1)
  assert.equal(log.restLeftSeconds(), 120)
  await log.flush()
  assert.equal(calls.length, 1)
  assert.equal(server.agach.length, 1)
  assert.equal(log.status, 'synced')
  assert.deepEqual(log.context().last, { 'leg press': { label: '100 kg × 10' } })
})

test('offline sets wait in a queue that survives a restart, then sync in order', async () => {
  const env = setup({ fail: true })
  env.log.markSet({ exerciseId: 'agach', exerciseName: 'Agachamento' })
  env.log.markSet({ exerciseId: 'agach', exerciseName: 'Agachamento' })
  await env.log.flush()
  assert.equal(env.log.status, 'offline')
  assert.equal(env.log.setsDone('agach'), 2, 'the wearer still sees both sets')

  env.setFailing(false)
  const reopened = new WorkoutLog({ storage: env.storage, api: env.api, profile: () => 'primary', now: env.now })
  assert.equal(reopened.setsDone('agach'), 2)
  await reopened.flush()
  assert.equal(env.server.agach.length, 2)
})

test('undo of an unsent set never reaches the PC; undo of a sent one does', async () => {
  const env = setup({ fail: true })
  env.log.markSet({ exerciseId: 'agach', exerciseName: 'A' })
  env.log.undo('agach')
  assert.equal(env.log.setsDone('agach'), 0)
  env.setFailing(false)
  await env.log.flush()
  assert.equal(env.calls.length, 0)

  env.log.markSet({ exerciseId: 'agach', exerciseName: 'A' })
  await env.log.flush()
  env.log.undo('agach')
  await env.log.flush()
  assert.deepEqual(env.calls.map((call) => call.body.action), ['add', 'undo'])
  assert.equal(env.server.agach.length, 0)
})

test('a weight typed before the set is sent travels with it', async () => {
  const env = setup({ fail: true })
  env.log.markSet({ exerciseId: 'agach', exerciseName: 'A' })
  env.log.setWeight('agach', 62.5, 8)
  env.setFailing(false)
  await env.log.flush()
  assert.equal(env.calls.length, 1)
  assert.equal(env.calls[0].body.weightKg, 62.5)
})

test('a new day starts empty but keeps the last weights; skip rest clears the timer', () => {
  const env = setup()
  env.log.markSet({ exerciseId: 'agach', exerciseName: 'A', restSeconds: 60 })
  assert.ok(env.log.restVisible())
  env.log.skipRest()
  assert.equal(env.log.restLeftSeconds(), null)
  env.advance(24 * 3600 * 1000)
  assert.equal(env.log.totalSets(), 0)
  assert.equal(env.log.context().date, '2026-11-18')
})

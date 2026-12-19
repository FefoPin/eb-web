import assert from 'node:assert/strict'
import test from 'node:test'
import { HealthStore, minutesLabel } from './healthStore.ts'

class MemoryStorage {
  map = new Map<string, string>()
  get length() { return this.map.size }
  clear() { this.map.clear() }
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null }
  key(i: number) { return [...this.map.keys()][i] ?? null }
  removeItem(k: string) { this.map.delete(k) }
  setItem(k: string, v: string) { this.map.set(k, String(v)) }
}
const SUMMARY = { ok: true, coverage: { days: 730, last_day: '2026-11-16' }, last_night: { asleep_min: 432 }, workouts: { recent: [] } }

test('HealthStore caches the summary and serves it when the PC is unreachable', async () => {
  const storage = new MemoryStorage() as unknown as Storage
  let changes = 0
  const online = new HealthStore({ storage, api: async () => SUMMARY, onChange: () => { changes += 1 } })
  await online.refresh()
  assert.equal(online.status, 'ready')
  assert.equal(online.hasData(), true)
  assert.ok(changes >= 2)

  const offline = new HealthStore({ storage, api: async () => { throw new Error('relay down') }, onChange: () => {} })
  assert.equal(offline.context().last_night.asleep_min, 432)
  await offline.refresh()
  assert.equal(offline.status, 'offline')
  assert.equal(offline.context().coverage.days, 730)
})

test('HealthStore reports offline with no cache and coalesces concurrent refreshes', async () => {
  let calls = 0
  const store = new HealthStore({ storage: new MemoryStorage() as unknown as Storage, api: async () => { calls += 1; throw new Error('no') }, onChange: () => {} })
  await Promise.all([store.refresh(), store.refresh()])
  assert.equal(calls, 1)
  assert.equal(store.status, 'offline')
  assert.equal(store.hasData(), false)
})

test('minutesLabel formats h:mm', () => {
  assert.equal(minutesLabel(432), '7h12')
  assert.equal(minutesLabel(null), '—')
})

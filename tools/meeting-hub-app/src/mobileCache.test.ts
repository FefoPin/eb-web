import assert from 'node:assert/strict'
import test from 'node:test'
import { mobileCacheKey, parseMobileCache, readCacheDomain, writeCacheDomain } from './mobileCache.ts'

class MemoryStorage {
  values = new Map<string, string>()
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) { this.values.set(key, value) }
}

test('cache is isolated by profile and presentation language', () => {
  assert.notEqual(mobileCacheKey('primary', 'en'), mobileCacheKey('secondary', 'en'))
  assert.notEqual(mobileCacheKey('primary', 'en'), mobileCacheKey('primary', 'fr'))
})

test('corrupt cache becomes an empty cache instead of throwing', () => {
  assert.deepEqual(parseMobileCache('{bad json'), { schemaVersion: 1, domains: {} })
  assert.deepEqual(parseMobileCache(JSON.stringify({ schemaVersion: 99, domains: { today: {} } })), { schemaVersion: 1, domains: {} })
})

test('valid domains survive independently and stale content remains readable', () => {
  const storage = new MemoryStorage()
  const savedAt = new Date('2026-08-12T10:00:00Z')
  assert.equal(writeCacheDomain(storage as unknown as Storage, 'primary', 'en', 'today', { next: 'Sync' }, savedAt), true)
  const value = readCacheDomain<{ next: string }>(storage as unknown as Storage, 'primary', 'en', 'today', Date.parse('2026-08-12T10:06:00Z'))
  assert.equal(value.data?.next, 'Sync')
  assert.equal(value.stale, true)
  assert.equal(value.freshness, 'stale')
})

test('future timestamps are preserved but never presented as fresh', () => {
  const storage = new MemoryStorage()
  writeCacheDomain(storage as unknown as Storage, 'primary', 'en', 'system', { status: 'healthy' }, new Date('2099-01-01T00:00:00Z'))
  const value = readCacheDomain(storage as unknown as Storage, 'primary', 'en', 'system', Date.parse('2026-08-12T10:00:00Z'))
  assert.equal(value.freshness, 'unknown')
  assert.equal(value.stale, true)
})

export const MOBILE_CACHE_SCHEMA = 1

export type CacheDomain = 'today' | 'sumexamples' | 'workouts' | 'system'

export type CachedDomain<T = unknown> = {
  savedAt: string
  data: T
}

export type MobileCache = {
  schemaVersion: number
  domains: Partial<Record<CacheDomain, CachedDomain>>
}

const TTL_MS: Record<CacheDomain, number> = {
  today: 5 * 60_000,
  sumexamples: 15 * 60_000,
  workouts: 24 * 60 * 60_000,
  system: 5 * 60_000,
}

export type CacheRead<T = unknown> = {
  data: T | null
  savedAt: string | null
  stale: boolean
  freshness: 'fresh' | 'stale' | 'unknown' | 'missing'
}

function safeDimension(value: string): string {
  return String(value || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'default'
}

export function mobileCacheKey(profile: string, language: string): string {
  return `even-brain-mobile-cache:v${MOBILE_CACHE_SCHEMA}:${safeDimension(profile)}:${safeDimension(language)}`
}

function emptyCache(): MobileCache {
  return { schemaVersion: MOBILE_CACHE_SCHEMA, domains: {} }
}

export function parseMobileCache(raw: string | null): MobileCache {
  if (!raw) return emptyCache()
  try {
    const parsed = JSON.parse(raw) as Partial<MobileCache>
    if (parsed.schemaVersion !== MOBILE_CACHE_SCHEMA || !parsed.domains || typeof parsed.domains !== 'object') {
      return emptyCache()
    }
    const domains: MobileCache['domains'] = {}
    for (const domain of Object.keys(TTL_MS) as CacheDomain[]) {
      const candidate = parsed.domains[domain]
      if (!candidate || typeof candidate !== 'object') continue
      if (typeof candidate.savedAt !== 'string' || !Object.prototype.hasOwnProperty.call(candidate, 'data')) continue
      domains[domain] = { savedAt: candidate.savedAt, data: candidate.data }
    }
    return { schemaVersion: MOBILE_CACHE_SCHEMA, domains }
  } catch {
    return emptyCache()
  }
}

export function readCacheDomain<T>(
  storage: Pick<Storage, 'getItem'>,
  profile: string,
  language: string,
  domain: CacheDomain,
  now = Date.now(),
): CacheRead<T> {
  let raw: string | null = null
  try { raw = storage.getItem(mobileCacheKey(profile, language)) } catch { /* unavailable storage */ }
  const entry = parseMobileCache(raw).domains[domain]
  if (!entry) return { data: null, savedAt: null, stale: false, freshness: 'missing' }
  const savedTime = Date.parse(entry.savedAt)
  if (!Number.isFinite(savedTime) || savedTime > now + 60_000) {
    return { data: entry.data as T, savedAt: entry.savedAt, stale: true, freshness: 'unknown' }
  }
  const stale = now - savedTime > TTL_MS[domain]
  return { data: entry.data as T, savedAt: entry.savedAt, stale, freshness: stale ? 'stale' : 'fresh' }
}

export function writeCacheDomain<T>(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  profile: string,
  language: string,
  domain: CacheDomain,
  data: T,
  now = new Date(),
): boolean {
  const key = mobileCacheKey(profile, language)
  let cache = emptyCache()
  try { cache = parseMobileCache(storage.getItem(key)) } catch { /* use empty */ }
  cache.domains[domain] = { savedAt: now.toISOString(), data }
  try {
    storage.setItem(key, JSON.stringify(cache))
    return true
  } catch {
    return false
  }
}

export function cacheFreshnessLabel(read: CacheRead, now = Date.now()): string {
  if (!read.savedAt) return 'Not cached'
  const saved = Date.parse(read.savedAt)
  if (!Number.isFinite(saved) || saved > now + 60_000) return 'Cached · time unknown'
  const minutes = Math.max(0, Math.floor((now - saved) / 60_000))
  if (minutes < 1) return read.stale ? 'Cached' : 'Updated now'
  if (minutes < 60) return `${read.stale ? 'Cached' : 'Updated'} ${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return `${read.stale ? 'Cached' : 'Updated'} ${hours}h ago`
}

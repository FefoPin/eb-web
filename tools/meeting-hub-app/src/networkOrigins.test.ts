import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { checkNetworkOrigins, originsIn } = require('../scripts/check-network-origins.cjs')

const manifest = { permissions: [{ name: 'network', whitelist: ['https://relay.example.dev', 'wss://relay.example.dev'] }] }

function dist(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-origins-'))
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), content)
  }
  return dir
}

test('whitelisted, loopback and namespace origins pass', () => {
  const dir = dist({ 'assets/a.js': 'fetch("https://relay.example.dev/api");new WebSocket("wss://relay.example.dev/ws");fetch("http://127.0.0.1:4011/x");"http://www.w3.org/2000/svg"' })
  try { assert.deepEqual(checkNetworkOrigins({ distDir: dir, manifest }), { ok: true, undeclared: [] }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('an undeclared origin fails the pack and names the file', () => {
  const dir = dist({ 'assets/a.js': 'fetch("https://api.tracker.io/v1")', 'index.html': '<a href="https://relay.example.dev">' })
  try {
    const result = checkNetworkOrigins({ distDir: dir, manifest })
    assert.equal(result.ok, false)
    assert.equal(result.undeclared[0].origin, 'https://api.tracker.io')
    assert.match(result.undeclared[0].file, /a\.js$/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('origins are read with their port and without a sentence dot', () => {
  assert.deepEqual([...originsIn('see https://x.dev. and wss://y.dev:8443/a')], ['https://x.dev', 'wss://y.dev:8443'])
})

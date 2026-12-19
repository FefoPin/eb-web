import assert from 'node:assert/strict'
import test from 'node:test'
import { ReaderStore, UPLOAD_CHUNK_BYTES, readerErrorMessage } from './readerStore.ts'

class MemoryStorage {
  values = new Map<string, string>()
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) { this.values.set(key, value) }
  removeItem(key: string) { this.values.delete(key) }
}

const doc = { id: 'dabc123456789', title: 'Guide', kind: 'pdf', updated_at: '2026-11-08T10:00:00Z', stats: { sections: 1 }, warnings: [], sections: [{ heading: 'Intro', text: 'Hello.' }] }

function fakeApi(routes: Record<string, (body: any) => any>, calls: string[] = []) {
  return async (path: string, options?: RequestInit) => {
    calls.push(path)
    const route = Object.keys(routes).find((prefix) => path.startsWith(prefix))
    if (!route) throw new Error('Failed to fetch')
    return routes[route](options?.body ? JSON.parse(String(options.body)) : null)
  }
}

test('an opened document is cached and reopens offline with its position', async () => {
  const storage = new MemoryStorage() as unknown as Storage
  const online = new ReaderStore({ storage, api: fakeApi({ '/v1/reader/library': () => ({ documents: [doc], conversations: [], conversationsTotal: 0 }), '/v1/reader/document': () => ({ document: doc }) }) })
  await online.refresh()
  assert.equal((await online.openItem('document', doc.id)).status, 'ready')
  online.setPosition('document', doc.id, 4, 10, 'Guide')

  const offline = new ReaderStore({ storage, api: fakeApi({}) })
  await offline.refresh()
  assert.equal(offline.status, 'offline')
  assert.equal(offline.documents[0].id, doc.id)
  const reopened = await offline.openItem('document', doc.id)
  assert.equal(reopened?.status, 'ready')
  assert.equal(reopened?.sections[0].text, 'Hello.')
  assert.deepEqual(offline.positionOf('document', doc.id)?.page, 4)
  assert.equal(offline.context().last?.id, doc.id)
})

test('a conversation that cannot be fetched is an error the glasses can show', async () => {
  const store = new ReaderStore({ storage: new MemoryStorage() as unknown as Storage, api: fakeApi({}) })
  const open = await store.openItem('conversation', 'c1', 'Chat')
  assert.equal(open?.status, 'error')
  assert.equal(open?.error, 'PC fora de alcance')
})

test('pasted text is kept locally when the PC is off, then synced and re-keyed', async () => {
  const storage = new MemoryStorage() as unknown as Storage
  const normalize = (text: string, options: any) => ({ title: options.title, kind: 'txt', sections: [{ heading: '', text }], stats: { chars: text.length }, warnings: [] })
  const offline = new ReaderStore({ storage, api: fakeApi({}), normalize })
  const saved = await offline.addText('Notes', 'Remember the FX story.')
  assert.equal(saved.offline, true)
  assert.equal(saved.meta.localOnly, true)
  offline.setPosition('document', saved.meta.id, 0, 1, 'Notes')

  const posted: any[] = []
  const online = new ReaderStore({
    storage,
    normalize,
    api: fakeApi({
      '/v1/reader/library': () => ({ documents: [], conversations: [] }),
      '/v1/reader/text': (body) => { posted.push(body); return { document: { ...doc, id: 'dserver0000001', title: body.title, sections: [{ heading: '', text: body.text }] } } },
    }),
  })
  await online.refresh()
  await online.syncLocalOnly()
  assert.equal(posted.length, 1)
  assert.equal(posted[0].text, 'Remember the FX story.')
  assert.deepEqual(online.documents.map((d) => d.id), ['dserver0000001'])
  assert.equal(online.context().last?.id, 'dserver0000001')
  assert.ok(online.positionOf('document', 'dserver0000001'))
})

test('files upload in relay-sized chunks and a failed chunk is retried', async () => {
  const chunks: number[] = []
  let failOnce = true
  const store = new ReaderStore({
    storage: new MemoryStorage() as unknown as Storage,
    api: fakeApi({
      '/v1/reader/upload/begin': () => ({ uploadId: 'u1', chunkBytes: UPLOAD_CHUNK_BYTES }),
      '/v1/reader/upload/chunk': (body) => {
        if (body.index === 1 && failOnce) { failOnce = false; throw new Error('Failed to fetch') }
        chunks.push(body.index)
        return { received: 0 }
      },
      '/v1/reader/upload/finish': () => ({ document: doc }),
    }),
  })
  const bytes = new Uint8Array(UPLOAD_CHUNK_BYTES * 2 + 10)
  const file = new File([bytes], 'big.pdf', { type: 'application/pdf' })
  const progress: string[] = []
  const meta = await store.addFile(file, '', (_f, label) => progress.push(label))
  assert.deepEqual(chunks, [0, 1, 2])
  assert.equal(meta.id, doc.id)
  assert.equal(progress.at(-1), 'Pronto')
})

test('error messages from the provider are shown without their code prefix', () => {
  assert.equal(readerErrorMessage(new Error('{"ok":false,"error":"no_text_layer: Este PDF quase não tem texto"}')), 'Este PDF quase não tem texto')
})

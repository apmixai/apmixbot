import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { install as installFolders } from '../src/host/folders.js'
import { install as installParts } from '../src/host/parts.js'

const original = resolve('/first')
const changed = resolve(original, 'release notes')

function runtime(services) {
  const bot = { id: 'writer', sessionId: 'now', workDir: resolve('/new'), segments: [{ sessionId: 'draft', endedAt: 30 }] }
  const room = { id: 'review', workDir: resolve('/new-group') }
  const rt = {
    ctx: { get: key => services[key], sessions: new Map(), on() {}, effect() {} },
    config: {},
    state: { exchangeTurns: { draft: [3] } },
    chatOwners: new Map([['now', bot.id]]),
    groupOwners: new Map([['member', { botId: bot.id, roomId: room.id }]]),
    pastOwners: new Map([['draft', { botId: bot.id }], ['reviewed', { botId: bot.id, roomId: room.id }]]),
    selfOf: () => bot.id,
    botOf: id => id === bot.id ? bot : undefined,
    roomOf: id => id === room.id ? room : undefined,
    chatOf: () => bot.sessionId,
    resolveAgent() { assert.fail('Reading a folder or a page must not start an Agent') },
  }
  installFolders(rt)
  installParts(rt)
  return rt
}

test('folder reads prefer a live Session and can project an inspected Session after detach', async () => {
  const view = { id: 'draft', header: { cwd: original }, seq: 1, snapshotEvents: () => [] }
  let inspected = 0
  const rt = runtime({
    workingDirectory: { get(session) { assert.equal(session, view); return changed } },
    sessionQuery: { inspectSession(id, read) { inspected++; assert.equal(id, view.id); return read(view) } },
  })
  rt.ctx.sessions.set(view.id, view)
  assert.equal(await rt.readSessionFolder(view.id), changed)
  assert.equal(inspected, 0)
  rt.ctx.sessions.clear()
  assert.equal(await rt.readSessionFolder(view.id), changed)
  assert.equal(inspected, 1)
})

test('an archived group Session uses its saved directory, never the current group or Bot folder', async () => {
  const rt = runtime({ workingDirectory: { get() { assert.fail('A stored header has no event log') } } })
  rt.ctx.sessionPersistence = { stat: async id => ({ header: { id, cwd: original } }) }
  assert.equal(rt.sessionFolder({ id: 'member' }), resolve('/new-group'))
  assert.equal(rt.sessionFolder({ id: 'now' }), resolve('/new'))
  assert.equal(await rt.readSessionFolder('reviewed'), original)
  assert.equal(rt.sessionFolder({ id: 'draft', header: { cwd: original } }), original)
  assert.equal(rt.sessionFolder({ id: 'reviewed' }), undefined)
})

test('an observation distinguishes an absent projection from a directory left to the engine default', async () => {
  const fallback = resolve('/default')
  const closed = []
  const rt = runtime({
    workingDirectory: { defaultDirectory: fallback, get() { assert.fail('The projection has already run') } },
    sessionPersistence: { stat() { assert.fail('The observation includes its header') } },
  })
  rt.ctx.sessionQuery = {
    async observeSession(id, options) {
      assert.equal(options.projectionMode, 'all')
      return {
        header: id === 'now' ? { id } : { id, cwd: original },
        projections: { values: id === 'draft' ? {} : { workingDirectory: id === 'now' ? null : changed } },
        [Symbol.dispose]() { closed.push(id) },
      }
    },
  }
  assert.equal(await rt.readSessionFolder('reviewed'), changed)
  assert.equal(await rt.readSessionFolder('draft'), original)
  assert.equal(await rt.readSessionFolder('now'), fallback)
  assert.deepEqual(closed, ['reviewed', 'draft', 'now'])
})

test('a broken projection is not a reason to use the original folder', async () => {
  const failure = new Error('Invalid directory change')
  const rt = runtime({
    workingDirectory: { get() { throw failure } },
    sessionQuery: { inspectSession: (id, read) => read({ id, header: { cwd: original }, snapshotEvents: () => [] }) },
    sessionPersistence: { stat: async () => ({ header: { cwd: original } }) },
  })
  await assert.rejects(rt.readSessionFolder('draft'), error => error === failure)
})

test('earlier and chat pages use one observed cursor and folder for the old Bot links', async () => {
  let reads = 0
  let closed = 0
  const rt = runtime({
    sessionQuery: {
      async observeSession(id) {
        reads++
        return {
          header: { id, cwd: original }, cursor: 17, projections: { values: { workingDirectory: changed } },
          [Symbol.dispose]() { closed++ },
        }
      },
    },
  })
  const text = '[draft](doc.md#L2) and `[sample](doc.md)`'
  const content = [{ type: 'text', text }]
  rt.ctx.sessionController = {
    async page({ address, throughSeq }) {
      assert.equal(address.sessionId, 'draft')
      assert.equal(throughSeq, 17)
      return { records: [
        { event: { type: 'user/message', data: { source: { kind: 'user' }, content } } },
        { event: { type: 'assistant/message', data: { turn: 2, message: { content } } } },
        { event: { type: 'assistant/message', data: { turn: 3, message: { content } } } },
      ], hasMore: false }
    },
  }
  const path = resolve(changed, 'doc.md').replaceAll('\\', '/').replaceAll(' ', '%20')
  for (const page of [await rt.earlierPage('now'), await rt.chatPage('writer', { part: 0 })]) {
    assert.deepEqual(page.items.map(item => item.text), [text, `[draft](${path}#L2) and \`[sample](doc.md)\``])
    assert.equal(page.cursor, null)
  }
  assert.equal(reads, 2)
  assert.equal(closed, 2)
})

test('the current chat page needs only its live cursor and leaves relative links alone', async () => {
  const rt = runtime({
    workingDirectory: { get() { assert.fail('No folder is needed in the same Session') } },
    sessionQuery: { observeSession() { assert.fail('The live Session already has the cursor') } },
  })
  rt.ctx.sessions.set('now', { id: 'now', header: { cwd: original }, seq: 6, snapshotEvents: () => [] })
  const text = '[file](file.txt)'
  rt.ctx.sessionController = {
    async page({ throughSeq }) {
      assert.equal(throughSeq, 5)
      const message = { content: [{ type: 'text', text }] }
      return { records: [{ event: { type: 'assistant/message', data: { message } } }], hasMore: false }
    },
  }
  const page = await rt.chatPage('writer')
  assert.equal(page.items.at(-1).text, text)
})

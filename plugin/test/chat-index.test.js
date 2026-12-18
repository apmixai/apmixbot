import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { install as installIndex } from '../src/host/chat-index.js'
import { install as installParts } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const message = (text, source) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source } })
const stock = rows => ({
  type: 'tool/ptc-dispatch-start',
  data: { name: 'show_view', arguments: { title: 'Inventory', view: { type: 'table', columns: [{ key: 'item', label: 'Item' }], rows } } },
})
const records = [
  message('Check supplies', { kind: 'user', rpcId: 'im:telegram:internal-ref' }),
  { type: 'tool/call', data: { name: 'run_code', turn: 1 } },
  stock([['mask-this'], ['[label](file.txt)'], ...Array.from({ length: 30 }, (_, i) => [`container number ${i}`]), ['pencils']]),
  message(`Looks good. ${'More paper. '.repeat(50)}Last pack.`, { kind: 'user-question-reply', rpcId: 'im:qq:internal-ref' }),
  { type: 'turn/start', data: { turn: 7 } },
  message('Plain', { kind: 'user' }),
  stock([['hidden row']]),
].map((event, seq) => ({ event: { ...event, seq, time: seq } }))

function setup(t, indexed) {
  // An invalid directory makes the index unavailable without writing a file.
  const home = indexed ? mkdtempSync(join(tmpdir(), 'apmixbot-index-')) : '\0'
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    if (indexed) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = {
    ctx, home, config: {}, state: { exchangeTurns: { chat: [7] } },
    warn() {},
    redactSecrets: text => text.replaceAll('mask-this', '[masked]'),
    async readSessionLocation(id, { signal, withFolder }) {
      assert.ok(signal instanceof AbortSignal)
      assert.equal(withFolder, false)
      if (id === 'offline') throw new Error('Unavailable part')
      return { throughSeq: records.length - 1 }
    },
    resolveAgent() { assert.fail('The page cursor is already known') },
  }
  ctx.sessionController = {
    page: async ({ throughSeq }) => {
      assert.equal(throughSeq, records.length - 1)
      return { records, hasMore: false }
    },
  }
  installParts(rt)
  installIndex(rt)
  rt.partsOf = () => [{ sessionId: 'chat', number: 1, endedAt: 1 }]
  return rt
}

for (const indexed of [true, false]) {
  test(`${indexed ? 'SQLite' : 'a log scan'} finds channel names and complete, redacted tables`, async (t) => {
    const rt = setup(t, indexed)
    const search = async query => (await rt.searchOwnChat('writer', query)).lines
    assert.match((await search('telegram'))[0], /User \(via Telegram\): Check supplies/)
    assert.match((await search('QQ'))[0], /User \(via QQ\): Looks good/)
    assert.match((await search('pack'))[0], /User \(via QQ\): .*Last pack/)
    assert.equal((await search('telegram supplies')).length, 1)
    assert.deepEqual(await search('internal-ref'), [])
    const [table] = await search('pencils')
    assert.match(table, /You:\n```text\n[\s\S]*\[label\]\(file\.txt\)[\s\S]*\n```$/)
    assert.match(table, /\| \[masked\] \|/)
    assert.match(table, /\| pencils \|/)
    const latest = (await rt.latestOwnChat('writer')).join('\n')
    assert.match(latest, /User: Plain/)
    assert.match(latest, /pencils/)
    assert.doesNotMatch(latest, /mask-this|internal-ref|hidden row/)
    const previous = await rt.latestOwnChat('writer', { askingId: 'chat' })
    assert.equal(previous.length, 3)
    assert.doesNotMatch(previous.join('\n'), /Plain/)
    const compact = await Array.fromAsync(rt.partLines('chat', new AbortController().signal))
    assert.match(compact.find(line => line.seq === 2).text, /table: Item$/)
  })
}

test('a sealed earlier index gains labels and rows on first search, keeping unavailable history', async (t) => {
  const rt = setup(t, true)
  rt.partsOf = () => [{ sessionId: 'offline', number: 1, endedAt: 1 }, { sessionId: 'chat', number: 2, endedAt: 2 }]
  const db = new DatabaseSync(join(rt.home, 'chat-index.sqlite'))
  try {
    db.exec(`
      CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, tokenize = 'trigram');
      CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
      INSERT INTO lines VALUES ('Saved before going offline', 'offline', 0, 0, 'user'),
        ('Check supplies', 'chat', 0, 0, 'user'), ('Old summary', 'chat', 2, 2, 'you'),
        ('Looks good', 'chat', 3, 3, 'user'), ('Hidden summary', 'chat', 6, 6, 'you');
      INSERT INTO marks VALUES ('offline', 0, 1, 1, -1), ('chat', 6, 1, 1, 4);
      PRAGMA user_version = 3;`)
    const [tag, reply] = await Promise.all(['Telegram', 'QQ'].map(word => rt.searchOwnChat('writer', word)))
    assert.equal(tag.lines.length, 1)
    assert.match(reply.lines[0], /via QQ/)
    const { lines } = await rt.aroundOwnChat('writer', 'part 2 #2')
    assert.match(lines.join('\n'), /pencils/)
    assert.doesNotMatch(lines.join('\n'), /Hidden summary|Old summary|internal-ref/)
    assert.match((await rt.latestOwnChat('writer'))[0], /Saved before going offline/)
    assert.equal(db.prepare('SELECT text FROM lines WHERE via = ?').get('Telegram').text, 'Check supplies')
    db.exec("INSERT INTO lines(lines) VALUES ('integrity-check')")
  } finally { db.close() }
})

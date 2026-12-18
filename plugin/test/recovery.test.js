import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { RESUME_DELAY_MS } from '../src/host/resume.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

const team = () => ({
  version: 1, mainBotIds: ['a'], mainLookStored: true, revision: 1,
  bots: {
    a: { id: 'a', name: 'Chief', sessionId: 'a' },
    b: { id: 'b', name: 'Writer', sessionId: 'b2', segments: [{ sessionId: 'b', endedAt: 1 }] },
    c: { id: 'c', name: 'Reader', sessionId: 'c' },
  },
  rooms: { r: { id: 'r', name: 'Reports', named: true, mode: 'admin', admin: 'a', members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' } } },
  works: {},
})
const work = (from = 'a', to = 'b') => ({ from, to, open: [], results: [], at: 1 })
const request = { kind: 'bot', role: 'request', senderSessionId: 'a', exchangeId: 'task' }
const event = (type, data) => ({ type, data })
const user = source => event('user/message', { source })
const answer = text => event('assistant/message', { turn: 7, message: { content: [{ type: 'text', text }] } })
const log = (body, reason = { kind: 'completed' }) => [event('turn/start', { turn: 7 }), ...body, event('turn/end', { turn: 7, reason })]
const call = event('tool/call', { turn: 7, callId: 'write', name: 'write' })
const result = event('tool/result', { turn: 7, message: { source: { callId: 'write' } } })
const text = delivery => delivery.message.content[0].text

async function start(t, { seed = team(), notes, home, attachments = fakeAttachments(), query } = {}) {
  if (!home) {
    home = mkdtempSync(join(tmpdir(), 'apmixbot-recover-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
    if (notes) writeFileSync(join(home, 'inflight.json'), JSON.stringify(notes))
  }
  const sent = []
  const agents = new Map()
  const lookup = id => {
    if (!agents.has(id)) {
      const send = message => sent.push({ id, message })
      const session = { id, header: { id, cwd: resolve('drafts') }, records: [], snapshotEvents() { return this.records }, get seq() { return this.records.length } }
      agents.set(id, { id, session, inbox: { nextStep: [], nextTurn: [] }, status: 'idle', followup: send, steer: send })
    }
    return agents.get(id)
  }
  const ctx = fakeContext({ services: { attachments, agents, sessionQuery: query } })
  ctx.sessionController = { resolveAgent: async id => ({ agent: lookup(id) }) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { get: () => undefined }
  const rt = createRuntime(ctx, { home })
  const stop = () => ctx.dispose()
  await rt.load()
  const run = async () => {
    t.mock.timers.tick(RESUME_DELAY_MS)
    await rt.flushNotes()
  }
  return { rt, ctx, sent, lookup, run, home, stop, attachments }
}

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const folders = new Set()
  const hosts = []
  t.after(async () => {
    for (const host of hosts) await host.stop()
    for (const home of folders) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return async (options) => {
    const host = await start(t, options)
    hosts.push(host)
    folders.add(host.home)
    return host
  }
}

test('only the current, owned destination accepts a delivery; an explicit address never defaults to private chat', async (t) => {
  const { rt, sent } = await setup(t)()
  const args = { fromId: 'a', toId: 'b', role: 'request', text: 'Check' }
  for (const logicalAddress of ['', ' ', 42, null, 'unknown', 'fg:a', 'room:r:a', 'room:gone:b', 'task:unknown', 'api:unknown']) {
    await assert.rejects(rt.deliver({ ...args, logicalAddress }), { code: 'bot/invalid-target' })
  }
  for (const target of [{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'ga' }, { sessionId: '' },
    { role: 'room' }, { role: 'room', roomId: 'r', sessionId: 'b2' }, { logicalAddress: 'fg:b', sessionId: 'gb' }]) {
    await assert.rejects(rt.deliver({ ...args, ...target }), { code: 'bot/invalid-target' })
  }
  assert.deepEqual([rt.state.exchanges, sent, rt.unreadOf('b2')], [[], [], []])
  for (const target of [{}, { logicalAddress: 'fg:b' }, { logicalAddress: 'foreground:b' }, { logicalAddress: 'room:r:b' }, { role: 'room', roomId: 'r' }]) {
    await rt.deliver({ ...args, ...target })
  }
  assert.deepEqual(sent.map(entry => entry.id), ['b2', 'b2', 'b2', 'gb', 'gb'])
  assert.equal(rt.unreadOf('gb').length, 2)
  rt.ensureCapabilities = async () => { rt.roomOf('r').members = ['a'] }
  await assert.rejects(rt.deliver({ ...args, logicalAddress: 'room:r:b' }), { code: 'bot/invalid-target' })
  assert.equal(sent.length, 5)
  assert.equal(rt.state.exchanges.length, 4)
})

test('a missed turn end hands the committed result back once, with the source folder and no unrelated text', async (t) => {
  const restart = setup(t)
  const seed = team()
  seed.works.task = work()
  const host = await restart({ seed })
  host.lookup('b2').session.records = [
    ...log([user(request), answer('[report](draft.md)')]),
    ...log([user({ kind: 'user' }), answer('personal')]),
  ]
  await host.run()
  assert.deepEqual(host.sent.map(record => [record.id, record.message.source.replyTo]), [['a', 'task']])
  assert.equal(text(host.sent[0]), `[Reply from Writer]\n[report](${resolve('drafts', 'draft.md').replaceAll('\\', '/').replaceAll(' ', '%20')})`)
  assert.deepEqual(host.rt.state.works, {})
  await host.stop()
  const again = await restart({ home: host.home })
  again.lookup('a').session.records = log([user(host.sent[0].message.source)])
  await again.run()
  assert.deepEqual(again.sent, [])
  assert.equal(again.rt.state.exchanges.length, 1)
})

test('a cold failed turn releases its caller without waking the child or leaking model credentials', async (t) => {
  const seed = team()
  seed.works.task = work()
  let released = false
  const events = log([user(request)], { kind: 'error', error: { code: 'AUTH', message: 'private diagnostics' } })
  const query = {
    async observeSession(id) {
      assert.equal(id, 'b2')
      return { header: { id }, cursor: events.length - 1, events, [Symbol.dispose]() { released = true } }
    },
  }
  const { sent, rt, run } = await setup(t)({ seed, query })
  await run()
  assert.equal(released, true)
  assert.equal(sent.length, 1)
  assert.match(text(sent[0]), /model call failed \(AUTH\)/)
  assert.doesNotMatch(text(sent[0]), /private diagnostics/)
  assert.deepEqual(rt.state.works, {})
})

test('a reply already admitted to the parent is not sent under a new id after a crash', async (t) => {
  const restart = setup(t)
  for (const pending of [true, false]) {
    const seed = team()
    seed.works.task = work()
    const host = await restart({ seed })
    host.lookup('b2').session.records = log([user(request), answer('Ready')])
    const receipt = { kind: 'bot', role: 'reply', senderSessionId: 'b', replyTo: 'task', exchangeId: 'old' }
    if (pending) host.lookup('a').inbox.nextTurn.push({ source: receipt })
    else host.lookup('a').session.records = log([user(receipt)])
    await host.run()
    assert.deepEqual(host.sent, [])
    assert.deepEqual(host.rt.state.works, {})
  }
})

test('an interrupted call or a transient failure after a tool notifies its caller instead of replaying the action', async (t) => {
  const restart = setup(t)
  for (const [steps, reason] of [
    [[call], { kind: 'interrupted' }],
    [[call, result], { kind: 'error', error: { code: 'SERVER', status: 503 } }],
    [[call, event('tool/result', { error: { code: 'TOOL_OUTCOME_UNKNOWN' } })], { kind: 'error', error: { code: 'BAD_REQUEST' } }],
  ]) {
    const seed = team()
    seed.works.task = work()
    const host = await restart({ seed, notes: { turns: { b2: { botId: 'b', turn: 7, trigger: request } } } })
    host.lookup('b2').session.records = log([user(request), ...steps], reason)
    await host.run()
    assert.deepEqual(host.sent.map(record => record.id), ['a'])
    assert.match(text(host.sent[0]), /Verify the result/)
    assert.deepEqual(host.rt.state.works, {})
  }
})

test('a shutdown note with a tool call and no final log never repeats the delegated action', async (t) => {
  const seed = team()
  seed.works.task = work()
  const restart = setup(t)
  const first = await restart({ seed })
  for (const item of log([user(request), call], { kind: 'aborted', reason: { kind: 'disposed' } })) {
    for (const listener of first.ctx.listeners.get('session/event')) await listener({ id: 'b2' }, item)
  }
  await first.stop()
  const second = await restart({ home: first.home })
  await second.run()
  assert.deepEqual(second.sent.map(entry => entry.id), ['a'])
  assert.match(text(second.sent[0]), /Verify the result/)
})

test('an unresolved question, a different trigger, a switch or newer input blocks stale settlement', async (t) => {
  const restart = setup(t)
  for (const change of [
    host => { host.rt.state.questions.b2 = { id: 'q' } },
    host => { host.rt.state.switching.b2 = { botId: 'b' } },
    host => { host.lookup('b2').inbox.nextStep.push({ source: { kind: 'user' } }) },
    host => { host.lookup('b2').session.records.splice(1, 0, user({ kind: 'user' })) },
    host => { host.rt.ensureCapabilities = async () => { host.lookup('b2').status = 'running' } },
    host => { host.rt.ensureCapabilities = async () => { host.rt.state.works.task = work() } },
    host => { host.rt.ensureCapabilities = async () => { host.rt.ownsTeam = () => false } },
  ]) {
    const seed = team()
    seed.works.task = work()
    const host = await restart({ seed })
    host.lookup('b2').session.records = log([user(request), answer('result')])
    change(host)
    await host.run()
    assert.deepEqual(host.sent, [])
    assert.ok(host.rt.state.works.task)
  }
})

test('a long nested result still reaches the original caller in full across two restarts', async (t) => {
  const restart = setup(t)
  const seed = team()
  seed.works.task = { ...work(), open: ['child'], held: 'Checked' }
  seed.works.child = { ...work('b', 'c'), parent: 'task' }
  const first = await restart({ seed })
  const long = 'Report\n'.repeat(3200)
  first.lookup('c').session.records = log([user({ ...request, senderSessionId: 'b', exchangeId: 'child' }), answer(long)])
  await first.run()
  const back = first.sent[0].message
  assert.equal(back.source.work, 'task')
  assert.equal(back.content[1].type, 'file')
  assert.equal(first.rt.state.works.task.results[0].length, long.trim().length)
  await first.stop()
  const second = await restart({ home: first.home, attachments: first.attachments })
  second.lookup('b2').session.records = log([user(back.source), call, result])
  await second.run()
  assert.deepEqual(second.sent.map(entry => entry.id), ['a'])
  const file = second.sent[0].message.content[1].attachment
  assert.equal(new TextDecoder().decode(first.attachments.files.get(file.attachmentId)), `Checked\n\n[Handed back to Writer for this work]\n\nReader:\n${long.trim()}`)
  assert.deepEqual(second.rt.state.works, {})
})

test('a committed group receipt wins over an old queue snapshot, including a late claim during admission', async (t) => {
  const restart = setup(t)
  const first = await restart()
  await first.rt.deliver({ role: 'room', roomId: 'r', toId: 'b', text: 'First' })
  await first.rt.deliver({ role: 'room', roomId: 'r', toId: 'b', text: 'Second' })
  await first.rt.flushNotes()
  await first.stop()
  const second = await restart({ home: first.home })
  const session = second.lookup('gb').session
  session.records = log([user(first.sent[0].message.source), answer('Seen')])
  let checks = 0
  second.rt.ensureCapabilities = async () => {
    if (++checks === 2) session.records.push(...log([user(first.sent[1].message.source), answer('Also seen')]))
  }
  await second.run()
  assert.deepEqual(second.sent, [])
  assert.deepEqual(second.rt.unreadOf('gb'), [])
  await second.stop()
  const third = await restart({ home: first.home })
  await third.run()
  assert.deepEqual(third.sent, [])
})

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { install } from '../src/host/time-context.js'
import { historyEntry } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const NOW = Date.UTC(2026, 9, 12, 4, 30)
const reading = (time, kind = 'apmixbot-time-context') => ({ type: 'user/message', time, data: { source: { kind } } })

function setup(t, { events = [], config = {}, owned = true } = {}) {
  t.mock.method(Date, 'now', () => NOW)
  const ctx = fakeContext()
  let reads = 0
  const rt = {
    ctx, config: { timeZone: 'Asia/Shanghai', ...config },
    load: async () => {},
    isBotSession: () => owned,
    async* eventsBackwards() {
      reads += 1
      yield* [...events].reverse()
    },
  }
  install(rt)
  const hook = ctx.listeners.get('agent/pre-step')[0]
  const message = { role: 'user', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }
  const step = (decision = { kind: 'enter', messages: [message] }, payload = {}) => hook({
    agent: { id: 'bot', session: { id: 'bot' } }, turn: 1, step: 1,
    signal: new AbortController().signal, ...payload,
  }, async () => decision)
  return { step, message, reads: () => reads }
}

test('a first Bot step appends a dated, zoned snapshot without changing the user message', async (t) => {
  const { step, message } = setup(t)
  const result = await step()
  assert.equal(result.messages[0], message)
  const clock = result.messages[1]
  assert.match(clock.content[0].text, /2026-10-12.*12:30:00.*GMT\+08:00.*Asia\/Shanghai/)
  assert.deepEqual(clock.source, {
    kind: 'apmixbot-time-context', form: 'snapshot',
    sections: [{ name: 'apmixbot-time-context', text: clock.content[0].text }],
  })
  assert.equal(historyEntry({ type: 'user/message', data: clock }, false), undefined)
})

test('a resumed session suppresses readings before ten minutes and refreshes at the boundary', async (t) => {
  const { step } = setup(t, { events: [reading(NOW - 599_999)] })
  const decision = { kind: 'enter', messages: [] }
  assert.equal(await step(decision), decision)
  Date.now.mock.mockImplementation(() => NOW + 1)
  assert.equal((await step(decision)).messages.length, 1)
})

test('channel snapshots stay with their own messages even when the clock is fresh', async (t) => {
  const { step, message } = setup(t, { events: [reading(NOW - 10)] })
  const note = { ...message, source: { kind: 'user', rpcId: 'im:slack:opaque', via: 'arbitrary' } }
  const answer = { ...message, source: { kind: 'user-question-reply', rpcId: 'im:qq:opaque' } }
  const other = { ...message, source: { kind: 'bot', rpcId: note.source.rpcId } }
  const result = await step({ kind: 'enter', messages: [note, message, answer, other] })
  assert.equal(result.messages.length, 6)
  const [original, first, plain, reply, second, relay] = result.messages
  assert.equal(original, note)
  assert.equal(original.content[0].text, 'Hello')
  assert.equal(plain, message)
  assert.equal(reply, answer)
  assert.equal(relay, other)
  assert.match(first.content[0].text, /Slack/)
  assert.match(second.content[0].text, /QQ/)
  for (const snapshot of [first, second]) {
    assert.equal(snapshot.source.form, 'snapshot')
    assert.equal(historyEntry({ type: 'user/message', data: snapshot }, false), undefined)
    assert.doesNotMatch(JSON.stringify(snapshot), /opaque|arbitrary|im:/)
  }
  assert.equal(await step(result), result)
})

test('a long running turn refreshes on a later step', async (t) => {
  const { step } = setup(t, { events: [reading(NOW - 600_000)] })
  assert.equal((await step(undefined, { step: 3 })).messages.length, 2)
})

test('native DSH readings, pending or persisted, do not get a second clock', async (t) => {
  const { step, reads } = setup(t, { events: [reading(NOW - 1, 'time-context')] })
  const decision = { kind: 'enter', messages: [{ source: { kind: 'time-context' } }] }
  assert.equal(await step(decision), decision)
  assert.equal(reads(), 0)
  const empty = { kind: 'enter', messages: [] }
  assert.equal(await step(empty), empty)
})

test('a loaded DSH clock gets no second clock in either listener order', async (t) => {
  t.mock.method(Date, 'now', () => NOW)
  // The engine's opt-in clock ships with the Web bundle, not the base one the plugin resolves from.
  const bundle = createRequire(import.meta.url).resolve('@apmixbot/dsh-web-app/package.json')
  const { apply: nativeClock } = await import(pathToFileURL(createRequire(bundle).resolve('@apmixbot/dsh-time-context')).href)
  const run = async (nativeFirst) => {
    const projections = new Map()
    const ctx = fakeContext({
      services: {
        sessionProjections: {
          register: (definition) => { projections.set(definition.key, definition) },
          stateOf: (_session, key) => projections.get(key)?.init(),
        },
      },
    })
    ctx.sessionProjections = ctx.get('sessionProjections')
    // Prepended listeners run last-registered first.
    ctx.on = (name, listener) => { ctx.listeners.set(name, [listener, ...(ctx.listeners.get(name) ?? [])]) }
    const rt = { ctx, config: { timeZone: 'UTC' }, load: async () => {}, isBotSession: () => true, async* eventsBackwards() {} }
    if (nativeFirst) { nativeClock(ctx, { timeZone: 'UTC' }); install(rt) } else { install(rt); nativeClock(ctx, { timeZone: 'UTC' }) }
    const hooks = ctx.listeners.get('agent/pre-step')
    const payload = { agent: { id: 'bot', session: { seq: 0, eventAt() {} } }, turn: 1, step: 1, signal: new AbortController().signal }
    const user = { role: 'user', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }
    const invoke = at => at === hooks.length ? { kind: 'enter', messages: [user] } : hooks[at](payload, () => invoke(at + 1))
    return (await invoke(0)).messages.map(message => message.source.kind)
  }
  assert.deepEqual(await run(true), ['user', 'time-context'])
  assert.deepEqual(await run(false), ['user', 'time-context'])
})

test('an expired native DSH clock is refreshed when the preset no longer supplies one', async (t) => {
  const { step } = setup(t, { events: [reading(NOW - 600_000, 'time-context')] })
  assert.equal((await step()).messages.length, 2)
})

test('a rejection or cancellation does not add a reading or read history', async (t) => {
  const { step, reads } = setup(t)
  const reject = { kind: 'reject' }
  assert.equal(await step(reject), reject)
  const abort = new AbortController()
  abort.abort()
  const decision = { kind: 'enter', messages: [] }
  assert.equal(await step(decision, { signal: abort.signal }), decision)
  assert.equal(reads(), 0)
})

test('ordinary DSH sessions are unchanged', async (t) => {
  const { step, reads } = setup(t, { owned: false })
  const decision = { kind: 'enter', messages: [] }
  assert.equal(await step(decision), decision)
  assert.equal(reads(), 0)
})

test('group member sessions and fresh parts get their own clock', async (t) => {
  const { step } = setup(t)
  for (const id of ['group-member', 'fresh-part']) {
    assert.equal((await step(undefined, { agent: { id } })).messages.length, 2)
  }
})

test('a backward wall-clock change refreshes the stale future reading', async (t) => {
  const { step } = setup(t, { events: [reading(NOW + 1)] })
  assert.equal((await step()).messages.length, 2)
})

test('a zero interval refreshes every eligible step', async (t) => {
  const { step } = setup(t, { config: { timeRefreshIntervalMs: 0 }, events: [reading(NOW)] })
  assert.equal((await step()).messages.length, 2)
})

test('invalid intervals and zones fail at plugin installation', () => {
  for (const interval of [-1, 0.5, Infinity, NaN, '10']) {
    assert.throws(() => install({ ctx: fakeContext(), config: { timeRefreshIntervalMs: interval } }), /timeRefreshIntervalMs/)
  }
  assert.throws(() => install({ ctx: fakeContext(), config: { timeZone: 'invalid-zone' } }), RangeError)
})

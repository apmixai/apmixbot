import { createUserMessage } from '@apmixbot/dsh-llm'
import { channelLabel } from './chat-text.js'

const SOURCE = 'apmixbot-time-context'
const CHANNEL = 'apmixbot-im-channel'
const isClock = source => source?.kind === SOURCE || source?.kind === 'time-context'
const snapshot = (kind, text) => createUserMessage({
  content: [{ type: 'text', text }],
  source: { kind, form: 'snapshot', sections: [{ name: kind, text }] },
})

// Several messages can enter together. Keep each note beside its message,
// independent of whether the step needs a new clock reading.
function withChannels(decision, redact) {
  const messages = []
  for (const [index, message] of decision.messages.entries()) {
    messages.push(message)
    const via = message.role === 'user' && channelLabel(message.source)
    if (!via || decision.messages[index + 1]?.source?.kind === CHANNEL) continue
    const text = `The preceding message came via ${via}.`
    messages.push(snapshot(CHANNEL, redact?.(text) ?? text))
  }
  return messages.length === decision.messages.length ? decision : { ...decision, messages }
}

export function install(rt) {
  const { ctx, config } = rt
  const interval = config.timeRefreshIntervalMs ?? 600_000
  if (!Number.isSafeInteger(interval) || interval < 0) throw new TypeError('timeRefreshIntervalMs must be a non-negative safe integer')
  const formatter = new Intl.DateTimeFormat('en-CA', {
    ...(config.timeZone ? { timeZone: config.timeZone } : {}),
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    timeZoneName: 'longOffset',
  })
  const zone = formatter.resolvedOptions().timeZone

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const step = await next()
    if (step.kind === 'reject' || signal.aborted) return step
    await rt.load()
    if (!rt.isBotSession(agent.id) || signal.aborted) return step
    const decision = rt.groupOwners?.has(agent.id) ? step : withChannels(step, rt.redactSecrets)
    // A loaded the engine clock covers every step itself. Its listener may run before or
    // after this one (a reload reorders them), so its presence is read from its
    // projection, not from the messages added so far.
    if (ctx.get?.('sessionProjections')?.stateOf(agent.session, 'timeContext') !== undefined) return decision
    if (decision.messages.some(message => isClock(message.source))) return decision
    const now = Date.now()
    for await (const event of rt.eventsBackwards(agent.id, signal, Infinity)) {
      if (event.type === 'user/message' && isClock(event.data.source)) {
        if (now >= event.time && now - event.time < interval) return decision
        break
      }
      if (event.time <= now - interval) break
    }
    if (signal.aborted) return step
    const text = `Current time: ${formatter.format(now)} (${zone}).`
    return { ...decision, messages: [...decision.messages, snapshot(SOURCE, text)] }
  }, { prepend: true })
}

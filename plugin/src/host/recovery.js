import { HANDOFF_ACK, HISTORY_TIMEOUT_MS, REPLY_KIND, SOURCE_KIND } from './constants.js'
import { textOf } from './text.js'

export function observeTool(tools, { type, data }) {
  if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
    tools.ran = true
    tools.pending ??= new Set()
    tools.pending.add(data.subCallId ?? data.callId)
  } else if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
    tools.ran = true
    tools.pending?.delete(data.subCallId ?? data.callId ?? data.message?.source?.callId ?? data.message?.toolCallId)
    if (['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'].includes(data.error?.code)) tools.interrupted = true
  }
}

const temporary = new Set(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'INVALID_TOOL_ARGUMENTS'])

export function needsVerification(tools, reason) {
  if (tools?.interrupted || tools?.pending?.size) return true
  if (!tools?.ran) return false
  if (reason?.kind === 'interrupted' || reason?.reason?.kind === 'disposed') return true
  const error = reason?.error
  if (!error || ['AUTH', 'QUOTA', 'INVALID_REQUEST', 'INVALID_MODEL'].includes(error.code)) return false
  const status = error.status ?? Number(/^HTTP_(\d+)$/u.exec(error.code)?.[1])
  return temporary.has(error.code) || [429, 500, 502, 503, 504, 529].includes(status)
}

export const pendingMessages = inbox => [...(inbox?.nextStep ?? inbox?.['next-step'] ?? []), ...(inbox?.nextTurn ?? inbox?.['next-turn'] ?? [])]

// A retry or a deferred request reuses its exchange id. Reading the original
// input does not prove that a later delivery has reached a turn.
export function sameDelivery(source, args) {
  return source?.kind === SOURCE_KIND && source.exchangeId === args.exchangeId && source.role === args.role
    && ['deferred', 'resumed', 'retried'].every(key => Boolean(source[key]) === Boolean(args[key]))
}

export function sessionEvents(session) {
  if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
  if (typeof session?.eventAt !== 'function' || !Number.isSafeInteger(session.seq)) return []
  return Array.from({ length: session.seq }, (_, seq) => session.eventAt(seq))
}

export function turnEnd(events, turn) {
  if (turn === undefined) return undefined
  return events.findLast(event => event?.type === 'turn/end' && event.data.turn === turn)?.data.reason
}

export const cutShort = reason => reason?.kind === 'interrupted'
  || (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')

export function waitingOnWork(rt, sessionId) {
  if (rt.movingPart(sessionId) || rt.waitsForApproval(sessionId) || rt.state.questions[sessionId] || rt.state.views[sessionId]) return true
  const jobs = rt.ctx.get?.('jobs')?.list?.(sessionId) ?? []
  if (jobs.some(job => job.owner === sessionId && ['running', 'stopping'].includes(job.status))) return true
  const agents = rt.ctx.get?.('agents')
  for (const child of agents?.list?.() ?? []) {
    if (child.status !== 'running') continue
    const visited = new Set()
    let header = child.session.header
    while (header?.origin === 'subagent' && !visited.has(header.parentSession)) {
      if (header.parentSession === sessionId) return true
      visited.add(header.parentSession)
      header = agents.get(header.parentSession)?.session.header
    }
  }
  return false
}

// A cold read must not start the very work whose outcome we're checking.
export async function workSnapshot(rt, sessionId, agent) {
  const live = agent ?? rt.ctx.get?.('agents')?.get?.(sessionId)
  const query = rt.ctx.get?.('sessionQuery')
  if (!live && query?.observeSession) {
    const cut = await query.observeSession(sessionId, { signal: AbortSignal.timeout(HISTORY_TIMEOUT_MS) })
    try {
      return { events: cut.events, inbox: cut.projections?.values?.inbox, folder: rt.sessionFolder(cut), seq: cut.cursor + 1 }
    } finally {
      cut[Symbol.dispose]()
    }
  }
  const owner = live ?? await rt.resolveAgent(sessionId)
  const { session, inbox } = owner
  return { events: sessionEvents(session), inbox, folder: rt.sessionFolder(session), seq: session.seq, agent: owner }
}

const opens = source => ['user', REPLY_KIND, 'schedule', SOURCE_KIND].includes(source?.kind)
  && !(source.handoff && !source.resume)

// user/message events have no turn number. Only the first waking input owns
// an answer: a request steered into an unrelated turn must never get its text.
export function delegatedTurn(events, id, work) {
  const matches = source => source?.kind === SOURCE_KIND && (source.role === 'request'
    ? source.exchangeId === id && source.senderSessionId === work.from && source.audience !== 'user'
    : source.work === id && ['reply', 'report', 'resume'].includes(source.role))
  let at = events.findLastIndex(event => event?.type === 'user/message' && matches(event.data.source))
  if (at < 0) return undefined
  for (let i = at - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'turn/end') return undefined
    if (event?.type === 'user/message' && opens(event.data.source)) {
      if (!matches(event.data.source)) return undefined
      at = i
    }
    if (event?.type !== 'turn/start') continue
    const source = events[at].data.source
    const turn = event.data.turn
    const texts = []
    const tools = {}
    const received = new Set()
    for (let j = at; j < events.length; j++) {
      const item = events[j]
      if (!item || item.type === 'turn/start') break
      if (item.type === 'user/message' && item.data.source?.work === id) received.add(item.data.source.replyTo)
      if (item.type === 'turn/end') {
        if (item.data.turn !== turn) break
        const reason = item.data.reason
        // A child result may be newer than the last recorded parent turn.
        // Never finish the parent on a reply from before that result.
        if (work.results.some(result => !received.has(result.id) && (source.role === 'request' || work.open.includes(result.id)))) break
        return { turn, source, reason, tools, received, reply: texts.join('\n\n').trim() }
      }
      if (item.data?.turn !== undefined && item.data.turn !== turn) continue
      observeTool(tools, item)
      if (item.type === 'assistant/message' && !item.data.interrupted) {
        const text = textOf(item.data.message?.content)
        if (text && text !== HANDOFF_ACK) texts.push(text)
      }
    }
    break
  }
  return undefined
}

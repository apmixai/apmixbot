// Delivery: how one Bot, the user, or ApmixBot itself puts a message into a Bot Session.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@apmixbot/dsh-llm'
import { HISTORY_TIMEOUT_MS, LONG_HEAD, MESSAGE_INLINE_MAX, READ_LINE_MAX, SOURCE_KIND, TEXT_KEPT, TEXT_SHOW_MAX } from './constants.js'
import { pendingMessages, sessionEvents } from './recovery.js'
import { headOf, textOf } from './text.js'

export function install(rt) {
  const { ctx, state } = rt

  const resolveAgent = async (sessionId) => {
    const resolved = await ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw Object.assign(new Error(resolved.error?.message ?? 'Session unavailable'), { code: resolved.error?.code })
    rt.hideBotUnusedTools(resolved.agent)
    return resolved.agent
  }

  const headerFor = (role, fromName, roomName, audience, note = 'new message', deferred = false, { resumed = false, retried = false, asker } = {}) => {
    // What came back for work another Bot gave this one says where its answer goes.
    const goesOn = asker === undefined ? '' : ` · for the work ${asker} asked you for; your answer goes to ${asker} once everything you handed on is back`
    if (deferred && role === 'reply') return `[Reply from ${fromName} · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role === 'report') return `[Group chat "${roomName}" · replies to your post · you read them during your last task; go on with the work they are for now${goesOn}]`
    if (deferred) return `[Message from ${fromName} · you read it during your last task; answer it now]`
    if (retried && role !== 'room') return '[Your last reply wrote a tool call as text, so nothing ran]'
    if (resumed && role === 'resume') return '[ApmixBot restarted while you were working]'
    if (resumed && role !== 'room') return `[Message from ${fromName} · ApmixBot restarted while you were working on it]`
    if (role === 'reply') return `[Reply from ${fromName}${goesOn}]`
    if (role === 'stopped') return `[Stopped by ${fromName}]`
    if (role === 'room') return `[Group chat "${roomName}" · ${note}]`
    if (role === 'report') return `[Group chat "${roomName}" · replies to your post${goesOn}]`
    if (role === 'kickoff') return '[Bot team setup]'
    if (role === 'secret') return '[Secret card]'
    if (audience === 'user') return `[Message from ${fromName} · the user sees your reply here]`
    return `[Message from ${fromName}]`
  }

  // Roles recorded as team exchanges.
  const EXCHANGE_ROLES = new Set(['request', 'reply', 'stopped'])

  const invalidTarget = () => Object.assign(new Error('The destination no longer belongs to this Bot.'), { code: 'bot/invalid-target' })

  // A room is a separate conversation, even when the recipient is the only
  // remaining member. Never substitute a private chat for an explicit address.
  function deliveryTarget({ toId, role, roomId, logicalAddress, sessionId }) {
    if (typeof toId !== 'string' || !toId || !rt.botOf(toId)) throw invalidTarget()
    let group = role === 'room' ? roomId : undefined
    if (role === 'room' && !group) throw invalidTarget()
    if (logicalAddress !== undefined) {
      const address = typeof logicalAddress === 'string' ? logicalAddress.trim() : ''
      if (address.startsWith('room:') && address.endsWith(`:${toId}`)) {
        const named = address.slice(5, -toId.length - 1)
        if (!named || (group !== undefined && named !== group)) throw invalidTarget()
        group = named
      } else if (group !== undefined || (address !== `fg:${toId}` && address !== `foreground:${toId}`)) {
        throw invalidTarget()
      }
    } else if (sessionId !== undefined && group === undefined) {
      group = rt.groupOwners.get(sessionId)?.roomId
    }
    const room = rt.roomOf(group)
    const target = group === undefined ? rt.chatOf(toId) : room?.sessions?.[toId]
    if (typeof target !== 'string' || !target.trim() || (sessionId !== undefined && sessionId !== target)) throw invalidTarget()
    if (group === undefined) {
      if (rt.chatOwners.get(target) !== toId || rt.groupOwners.has(target)) throw invalidTarget()
    } else {
      const owner = rt.groupOwners.get(target)
      if (!room?.members.includes(toId) || owner?.botId !== toId || owner.roomId !== group || rt.chatOwners.has(target)) throw invalidTarget()
    }
    return target
  }

  // `sessionId` defaults to the recipient's own chat; group turns name its group Session.
  // `deferred`: a request the Bot already read mid-turn, handed back to answer in a
  // turn of its own; its exchange was recorded when it first arrived. `resumed` and
  // `retried` carry on a turn that a restart cut off or that wrote its tool call as
  // text (resume.js, turns.js), and `resent` is a message a shutdown cancelled; their
  // exchange is recorded already too. `askedBy` is the member whose @mention called a
  // group turn (groups.js). `fromRoomId`: the group whose Session the sender wrote
  // from; the reply goes back to that Session (turns.js). `files` go along as file
  // blocks, which the engine turns into a read-only path the recipient's tools can read.
  // `length`: the whole message's length when it went as a file (attachLong). `work`:
  // the work (handoffs.js) a result that came back goes on with. `merged`: a request
  // that takes in an earlier one its recipient had not read, under that one's exchange.
  async function deliver(args, { canSend, wholeText, recovering } = {}) {
    const { fromId, toId, text, role, replyTo, roomId, audience, note, exchangeId = randomUUID(), steer, deferred, resumed, retried, resent, merged, askedBy, fromRoomId, files = [], length, work } = args
    const targetSessionId = deliveryTarget(args)
    const from = rt.botOf(fromId)
    await rt.ensureCapabilities(targetSessionId)
    const agent = await resolveAgent(targetSessionId)
    // Membership and part ownership can change during either await.
    if (deliveryTarget(args) !== targetSessionId || agent.session.id !== targetSessionId) throw invalidTarget()
    if (canSend && !canSend(agent)) return undefined
    if (!rt.ownsTeam()) throw new Error('The Bot team is read-only.')
    const fromName = from?.name ?? 'You'
    const returning = role === 'reply' && !deferred && rt.ownsWork(fromId, replyTo)
    if (returning && state.works[replyTo].from !== toId) throw invalidTarget()
    if (returning && recovering) {
      // The caller's durable inbox or log can be ahead of state.json.
      // Don't send another answer under a newly generated exchange id.
      const matches = source => source?.kind === SOURCE_KIND && source.role === 'reply'
        && source.replyTo === replyTo && source.senderSessionId === fromId
      const pending = pendingMessages(agent.inbox).find(item => matches(item.source))
      const prior = pending ?? sessionEvents(agent.session).findLast(event => event?.type === 'user/message' && matches(event.data.source))?.data
      if (prior) {
        const parent = rt.closeWork(replyTo, fromName, wholeText ?? text, { exchangeId: prior.source.exchangeId, sessionId: targetSessionId, files, length })
        if (!pending && parent) rt.takenWork(parent, replyTo)
        return prior.source.exchangeId
      }
    }
    const room = rt.roomOf(roomId)
    const asker = work === undefined ? undefined : rt.botOf(state.works?.[work]?.from)?.name
    // Session events reject `undefined` members, so optional fields are omitted instead.
    const source = {
      kind: SOURCE_KIND,
      form: 'relay',
      role,
      exchangeId,
      senderName: fromName,
      ...(work ? { work } : {}),
      ...(fromId ? { senderSessionId: fromId } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(roomId ? { roomId } : {}),
      ...(audience === 'user' ? { audience } : {}),
      ...(deferred ? { deferred: true } : {}),
      ...(resumed ? { resumed: true } : {}),
      ...(retried ? { retried: true } : {}),
      ...(askedBy ? { askedBy } : {}),
      ...(fromRoomId ? { senderRoomId: fromRoomId } : {}),
    }
    const message = createUserMessage({
      content: [
        { type: 'text', text: `${headerFor(role, fromName, room?.name, audience, note, deferred, { resumed, retried, asker })}\n${text}` },
        ...files.map(attachment => ({ type: 'file', attachment })),
      ],
      source,
    })
    rt.noteDelivery(targetSessionId, { ...args, exchangeId })
    try {
      if (steer) agent.steer(message)
      else agent.followup(message)
    } catch (error) {
      rt.forgetDelivery(exchangeId)
      throw error
    }
    if (EXCHANGE_ROLES.has(role) && !deferred && !resumed && !retried && !resent) {
      // The whole text is in its file, or in the Session it goes to; exchangeText reads
      // it back there.
      const kept = headOf(text, TEXT_KEPT)
      const whole = length !== undefined ? { length, files } : kept.length < text.length ? { length: text.length, sessionId: targetSessionId } : {}
      const entry = { id: exchangeId, from: fromId, to: toId, text: kept, ...whole, role, time: Date.now(), ...(replyTo ? { replyTo } : {}), ...(audience === 'user' ? { audience } : {}) }
      const earlier = merged ? state.exchanges.findIndex(other => other.id === exchangeId) : -1
      if (earlier === -1) state.exchanges.push(entry)
      else state.exchanges[earlier] = entry
      if (!returning) void rt.save().catch(() => {})
    }
    // Commit the exchange and release the caller's wait in one snapshot,
    // only after its inbox has accepted the result.
    if (returning) rt.closeWork(replyTo, fromName, wholeText ?? text, { exchangeId, sessionId: targetSessionId, files, length })
    await ctx.sessions.flush(agent.session)
    return exchangeId
  }

  // A message between Bots, whole, from the Session it was delivered to: the message
  // there is its header line, then the text. `whole` is false when only the start could
  // be read (the Session is gone, or the message is past what the dialog shows).
  async function exchangeText(entry) {
    if (entry.length === undefined) return { text: entry.text, whole: true }
    if (entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: entry.text, whole: false }
    try {
      for await (const event of rt.eventsBackwards(entry.sessionId ?? rt.chatOf(entry.to), AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        if (event.type !== 'user/message' || event.data?.source?.exchangeId !== entry.id) continue
        const delivered = textOf(event.data.content)
        const text = delivered.slice(delivered.indexOf('\n') + 1)
        return { text: headOf(text, TEXT_SHOW_MAX), whole: text.length <= TEXT_SHOW_MAX }
      }
    } catch (error) {
      rt.warn('apmixbot: message %s not read back: %s', entry.id, error)
    }
    return { text: entry.text, whole: false }
  }

  // A message a Bot sends past MESSAGE_INLINE_MAX goes as a engine file: it is stored once,
  // not in every Session it reaches, and the model reads it with its file tools when it
  // needs it. Undefined when this engine cannot store files.
  async function attachLong(text, name, inlineLimit = MESSAGE_INLINE_MAX) {
    if (text.length <= inlineLimit) return { text, files: [] }
    try {
      const file = await ctx.get?.('attachments')?.saveFile({ data: new TextEncoder().encode(text), name })
      if (file === undefined) return undefined
      // The file stays verbatim, so a line past what the read tool shows needs another way.
      const wide = text.split('\n').some(line => line.length > READ_LINE_MAX)
      const note = `[A long message: ${text.length} characters. Its start is below; all of it is in the attached file. Read the file before you act on it.${wide ? ` Some lines are longer than the ${READ_LINE_MAX} characters the read tool shows of a line; read those with a shell command.` : ''}]`
      return { text: `${note}\n${headOf(text, LONG_HEAD)}…`, files: [file], length: text.length }
    } catch (error) {
      rt.warn('apmixbot: long message not stored as a file: %s', error)
      return undefined
    }
  }

  // The text of a stored file, up to what the dialogs show.
  async function fileText(file) {
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const decoder = new TextDecoder()
    let text = ''
    try {
      for await (const chunk of attachments.readFileStream(file, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        text += decoder.decode(chunk, { stream: true })
        if (text.length > TEXT_SHOW_MAX) return { text: headOf(text, TEXT_SHOW_MAX), whole: false }
      }
    } catch (error) {
      rt.warn('apmixbot: file %s not read: %s', file?.name, error)
      return undefined
    }
    text += decoder.decode()
    return { text, whole: true }
  }

  Object.assign(rt, { resolveAgent, deliver, deliveryTarget, exchangeText, attachLong, fileText })
}

// Resume: Bot work that the engine dropped when it closed or restarted. The engine closes
// a turn it never finished as interrupted when the Session next opens, and a clean
// shutdown also cancels the messages still waiting in a Session's inbox; nothing would
// ever run either again, and whoever waited for them was not told. ApmixBot notes each
// running Bot turn and each message it delivers until a turn takes it up, in
// inflight.json; what is still noted at the next start is picked up once.
import { readFileSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SOURCE_KIND } from './constants.js'
import { replaceFile } from './files.js'
import { absoluteLinks } from './links.js'
import { cutShort, delegatedTurn, needsVerification, pendingMessages, sameDelivery, sessionEvents, turnEnd, waitingOnWork, workSnapshot } from './recovery.js'
import { stripWrittenCalls, turnFailure } from './turns.js'

// Long enough for the engine to finish opening its workspaces after a start.
export const RESUME_DELAY_MS = 3000
// A delivery waiting longer than this was not lost to a restart.
const QUEUED_KEPT_MS = 24 * 60 * 60 * 1000
const QUEUED_MAX = 50

export const resumeText = record => [
  'ApmixBot restarted while you were working on this, so your last turn stopped before it finished.',
  record.approval ? `You were waiting for the user's approval to run ${record.approval.tool || 'a tool'}${record.approval.reason ? ` (${record.approval.reason})` : ''}; that request is gone, so ask again if you still need it.` : '',
  'Check what is already done (files, commands, messages) before you repeat anything, then finish the task and give your reply.',
].filter(Boolean).join(' ')

// The trigger fields a resumed turn needs to answer the same sender.
const triggerOf = info => ({
  role: info.role,
  ...(info.exchangeId ? { exchangeId: info.exchangeId } : {}),
  ...(info.senderSessionId ? { senderSessionId: info.senderSessionId } : {}),
  ...(info.roomId ? { roomId: info.roomId } : {}),
  ...(info.work ? { work: info.work } : {}),
  ...(info.audience ? { audience: info.audience } : {}),
  ...(info.askedBy ? { askedBy: info.askedBy } : {}),
  ...(info.senderRoomId ? { senderRoomId: info.senderRoomId } : {}),
})

const readNotes = (file) => {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const object = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
    const turns = Object.fromEntries(Object.entries(object(parsed?.turns)).filter(([, record]) => typeof record?.botId === 'string'))
    const queued = {}
    for (const [id, list] of Object.entries(object(parsed?.queued))) {
      if (!Array.isArray(list)) continue
      const pending = list.filter(item => typeof item?.args?.exchangeId === 'string' && typeof item.args.toId === 'string')
      if (pending.length) queued[id] = pending
    }
    return { turns, queued }
  } catch {
    return { turns: {}, queued: {} }
  }
}

export function install(rt) {
  const { ctx, home } = rt
  const file = join(home, 'inflight.json')

  // What the last run left; read before this run notes anything.
  const interrupted = readNotes(file)

  /** @type {Record<string, {botId:string, roomId?:string, since:number, turn?:number, trigger?:any, approval?:{tool:string, reason:string}, resumed?:boolean}>} */
  let turns = {}
  /** @type {Record<string, {at:number, args:any}[]>} deliveries no turn has taken up, by Session */
  let queued = { ...interrupted.queued }
  let writing = Promise.resolve()
  let starting
  let stopped = false
  let latest
  let due = false
  const persist = () => {
    // Only the host that saves the team runs its work again.
    if (stopped || rt.readOnly() !== undefined) return
    // An early message in another chat must not erase work that the startup
    // pass hasn't inspected yet.
    latest = JSON.stringify({ turns: { ...interrupted.turns, ...turns }, queued })
    // One write waits at a time and takes the latest notes, so a busy round does not
    // write the file once per change.
    if (due) return
    due = true
    writing = writing.then(async () => {
      due = false
      const snapshot = latest
      await mkdir(home, { recursive: true })
      const temp = `${file}.${process.pid}.tmp`
      const check = () => {
        if (!rt.ownsTeam()) throw new Error('Lost the team lock while saving pending deliveries')
      }
      try {
        await writeFile(temp, snapshot, { encoding: 'utf8', flush: true })
        check()
        await replaceFile(temp, file, check)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).catch(error => rt.warn('apmixbot: noting running turns failed: %s', error))
  }
  rt.flushNotes = async () => {
    if (!stopped && starting) await starting
    return writing
  }
  const update = (id, change) => {
    const next = change(turns[id])
    if (next === turns[id]) return
    turns = { ...turns }
    if (next === undefined) delete turns[id]
    else turns[id] = next
    persist()
  }
  const forgetQueued = (exchangeId) => {
    for (const [sessionId, list] of Object.entries(queued)) {
      const at = list.findIndex(item => item.args.exchangeId === exchangeId)
      if (at === -1) continue
      const rest = list.toSpliced(at, 1)
      queued = { ...queued }
      if (rest.length === 0) delete queued[sessionId]
      else queued[sessionId] = rest
      persist()
      return
    }
  }

  rt.noteDelivery = (sessionId, args) => {
    // An exchange may follow its Bot to a newer part during recovery.
    forgetQueued(args.exchangeId)
    queued = { ...queued, [sessionId]: [...(queued[sessionId] ?? []), { at: Date.now(), args }].slice(-QUEUED_MAX) }
    persist()
  }

  // What a Session was sent and no turn has read yet.
  rt.unreadOf = sessionId => (queued[sessionId] ?? []).map(item => item.args)
  rt.forgetDelivery = forgetQueued

  // A message is done with once a turn takes it up, or once it leaves the inbox untaken
  // while ApmixBot runs: the user stopped the Bot, or ApmixBot moved or withdrew it.
  ctx.on('agent/inbox/discarded', ({ message } = {}) => {
    if (message?.source?.kind === SOURCE_KIND && message.source.exchangeId) forgetQueued(message.source.exchangeId)
  })
  // Exchanges a turn took up since this start, until the resends are done, so a resend
  // never repeats one.
  let taken = Object.keys(interrupted.queued).length > 0 ? new Set() : undefined
  // The first turn event of each Session since this start, until the noted turns are
  // picked up. A turn that ends, or still runs, before one starts here outlived the
  // last run: only ApmixBot restarted (the plugin reloaded) and the engine went on.
  let firstTurn = Object.keys(interrupted.turns).length > 0 ? new Map() : undefined
  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined) return
    if ((event.type === 'turn/start' || event.type === 'turn/end') && firstTurn?.has(id) === false) firstTurn.set(id, event.type)
    if (event.type === 'user/message' && event.data?.source?.kind === SOURCE_KIND && event.data.source.exchangeId) {
      taken?.add(event.data.source.exchangeId)
      forgetQueued(event.data.source.exchangeId)
    }
    if (!rt.isBotSession(id)) return
    switch (event.type) {
      case 'turn/start': {
        const owner = rt.groupOwners.get(id)
        const botId = owner?.botId ?? rt.chatOwners.get(id)
        update(id, () => ({ botId, ...(owner ? { roomId: owner.roomId } : {}), since: event.time ?? Date.now(), ...(Number.isInteger(event.data?.turn) ? { turn: event.data.turn } : {}) }))
        break
      }
      case 'user/message': {
        if (event.data?.source?.kind !== SOURCE_KIND) break
        // turns.js, installed earlier, has already claimed the turn's trigger.
        const info = rt.live.get(id)?.info
        update(id, record => (record === undefined || record.trigger !== undefined || info === undefined ? record
          : { ...record, trigger: triggerOf(info), ...(info.resumed ? { resumed: true } : {}) }))
        break
      }
      case 'tool/call':
      case 'tool/ptc-dispatch-start':
        update(id, record => (!record || record.usedTool || !rt.workOf(record.trigger) ? record : { ...record, usedTool: true }))
        break
      case 'turn/end': {
        // The engine stops every turn as it shuts down; that one is picked up at the next start.
        const reason = event.data?.reason
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') break
        update(id, () => undefined)
        break
      }
    }
  })

  // An approval the restart drops is named when the turn is picked up.
  rt.noteApproval = (sessionId, approval) => update(sessionId, record => (record === undefined ? record
    : approval === undefined ? (({ approval: _, ...rest }) => rest)(record) : { ...record, approval }))

  async function resumeTurn(sessionId, record, canSend) {
    const bot = rt.botOf(record.botId)
    if (bot === undefined) return
    const text = resumeText(record)
    if (record.roomId !== undefined) {
      const room = rt.roomOf(record.roomId)
      if (!room?.members.includes(bot.id) || room.sessions?.[bot.id] !== sessionId) return
      await rt.postToRoom(room, bot, '', { resumed: true, quiet: true, ...(record.resumed ? { again: true } : {}) })
      // A turn already picked up once and cut off again stays stopped: a restart loop
      // must not run it forever.
      if (record.resumed) return
      await rt.deliver({ toId: bot.id, sessionId, role: 'room', roomId: room.id, note: 'picking up after a restart', resumed: true, text, ...(record.trigger?.askedBy ? { askedBy: record.trigger.askedBy } : {}) }, { canSend })
      return
    }
    if (record.resumed) return
    const trigger = record.trigger
    if ((trigger?.role === 'request' || trigger?.role === 'stopped') && trigger.senderSessionId && trigger.audience !== 'user' && rt.botOf(trigger.senderSessionId)) {
      // The sender still waits for this turn's answer, so it goes on under the same exchange.
      await rt.deliver({ fromId: trigger.senderSessionId, toId: bot.id, role: trigger.role, ...(trigger.exchangeId ? { exchangeId: trigger.exchangeId } : {}), ...(trigger.senderRoomId ? { fromRoomId: trigger.senderRoomId } : {}), resumed: true, text }, { canSend })
      return
    }
    // A turn that went on with work another Bot asked for still owes that Bot its answer.
    await rt.deliver({ toId: bot.id, role: 'resume', resumed: true, text, ...(trigger?.work ? { work: trigger.work } : {}) }, { canSend })
  }

  // Only a confirmed part change may redirect a pending message. A deleted
  // group or a member who left has no successor in a private conversation.
  function targetOf(sessionId, args) {
    const past = rt.pastOwners.get(sessionId)
    if (rt.selfOf(sessionId) !== args.toId || (args.sessionId !== undefined && args.sessionId !== sessionId)) return undefined
    const target = past === undefined ? sessionId : past.roomId === undefined
      ? rt.chatOf(past.botId) : rt.roomOf(past.roomId)?.sessions?.[past.botId]
    if (!target) return undefined
    try {
      return rt.deliveryTarget({ ...args, sessionId: target })
    } catch {
      return undefined
    }
  }

  // An inbox can survive a hard stop. Its message may even be committed
  // before this plugin gets to observe it, or while the agent is loading.
  async function resendQueued(sessionId, list) {
    for (const item of list) {
      const args = item?.args
      if (!args?.exchangeId || !queued[sessionId]?.includes(item)) continue
      const target = targetOf(sessionId, args)
      if (!target || !Number.isFinite(item.at) || Date.now() - item.at >= QUEUED_KEPT_MS) {
        forgetQueued(args.exchangeId)
        continue
      }
      const canSend = agent => {
        if (stopped || !rt.ownsTeam() || !queued[sessionId]?.includes(item)) return false
        if (pendingMessages(agent.inbox).some(message => sameDelivery(message.source, args))) return false
        if (taken?.has(args.exchangeId) || sessionEvents(agent.session).some(event => event?.type === 'user/message' && sameDelivery(event.data.source, args))) {
          forgetQueued(args.exchangeId)
          return false
        }
        return true
      }
      await rt.deliver({ ...args, sessionId: target, steer: false, resent: true }, { canSend, recovering: true })
    }
  }

  // A delivery can have left both the inbox and inflight.json while the
  // caller is still waiting in state.works. Only the owning turn's committed
  // end proves what should be returned. Never reconstruct by running it again.
  async function reconcile(id, work, agent) {
    if (!work.to || !rt.botOf(work.from) || !rt.botOf(work.to)) return
    const sessionId = rt.chatOf(work.to)
    if (work.open.some(child => rt.state.works[child]) || waitingOnWork(rt, sessionId)) return
    const snapshot = await workSnapshot(rt, sessionId, agent)
    const outcome = delegatedTurn(snapshot.events, id, work)
    if (!outcome) return
    const { reason, tools, turn, received } = outcome
    if (!['completed', 'stop', 'error', 'aborted', 'interrupted'].includes(reason?.kind)) return
    const current = () => {
      if (stopped || !rt.ownsTeam() || rt.state.works[id] !== work || rt.chatOf(work.to) !== sessionId) return false
      const owner = ctx.get?.('agents')?.get?.(sessionId) ?? snapshot.agent
      const session = owner?.session ?? ctx.sessions?.get?.(sessionId)
      if (owner?.status === 'running' || (session && session.seq !== snapshot.seq)) return false
      if (pendingMessages(owner?.inbox ?? snapshot.inbox).length || rt.unreadOf(sessionId).length || waitingOnWork(rt, sessionId)) return false
      const live = rt.live.get(sessionId)
      if (live?.turn !== undefined && !(owner?.status === 'idle' && live.turn === turn && rt.workOf(live.info) === id)) return false
      return work.open.every(child => received.has(child) && !rt.state.works[child])
    }
    if (!current()) return
    for (const child of received) rt.takenWork(id, child)
    const verify = needsVerification(tools, reason)
    if (cutShort(reason) && !verify && !outcome.source.resumed) {
      await resumeTurn(sessionId, { botId: work.to, trigger: outcome.source }, current)
      return
    }
    const reply = absoluteLinks(stripWrittenCalls(outcome.reply), snapshot.folder)
    await rt.finishDelegation(sessionId, id, {
      reply: rt.redactSecrets(reply), current, verify,
      stopped: cutShort(reason) || reason.kind === 'aborted',
      failure: reason.kind === 'error' ? turnFailure(reason.error) : undefined,
    })
    if (!rt.state.works[id] && rt.live.get(sessionId)?.turn === turn) {
      rt.clearFinishedTurn(sessionId)
      update(sessionId, () => undefined)
    }
  }

  async function recoverWorks(agent) {
    for (const [id, work] of Object.entries(rt.state.works)) {
      if (stopped || !rt.ownsTeam()) return
      if (agent && rt.chatOf(work.to) !== agent.id) continue
      await reconcile(id, work, agent).catch(error => rt.warn('apmixbot: checking waiting work %s failed: %s', id, error))
    }
  }

  async function resumeAll() {
    await rt.load()
    if (stopped || !rt.ownsTeam()) return
    const { turns: noted, queued: dropped } = interrupted
    // Agents and inboxes are read before anything wakes their Sessions.
    const cut = []
    for (const [sessionId, record] of Object.entries(noted)) {
      const first = firstTurn.get(sessionId)
      if (record.trigger?.exchangeId) taken?.add(record.trigger.exchangeId)
      if (first === 'turn/end' || rt.selfOf(sessionId) !== record.botId || !rt.isBotSession(sessionId)) continue
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      if (!agent) continue
      // Still running: noted again, as if it had started here.
      if (first === undefined && agent?.status === 'running') update(sessionId, () => record)
      else {
        const events = sessionEvents(agent.session)
        const reason = turnEnd(events, record.turn)
        if (reason && !cutShort(reason)) continue
        const workId = rt.workOf(record.trigger)
        const work = rt.own(rt.state.works, workId)
        // Reconciliation checks for unsafe tool outcomes before resuming.
        if (work && delegatedTurn(events, workId, work)?.reason) continue
        cut.push([sessionId, record])
      }
    }
    firstTurn = undefined
    for (const [sessionId, list] of Object.entries(dropped)) {
      if (!Array.isArray(list)) continue
      await resendQueued(sessionId, list).catch(error => rt.warn('apmixbot: sending again what %s was sent failed: %s', sessionId, error))
    }
    taken = undefined
    for (const [sessionId, record] of cut) {
      const current = () => !stopped && rt.ownsTeam() && rt.isBotSession(sessionId) && !rt.movingPart(sessionId) && !turns[sessionId]
      if (!current()) continue
      const workId = rt.workOf(record.trigger)
      if (record.usedTool && rt.ownsWork(record.botId, workId)) {
        await rt.finishDelegation(sessionId, workId, { verify: true, current })
      } else {
        await resumeTurn(sessionId, record, current).catch(error => rt.warn('apmixbot: picking up the turn of %s failed: %s', sessionId, error))
      }
    }
    await recoverWorks()
    interrupted.turns = {}
    interrupted.queued = {}
    if (Object.keys(noted).length || Object.keys(dropped).length) persist()
  }

  const idle = new Map()
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !rt.chatOwners.has(agent.id) || idle.has(agent.id)) return
    if (!Object.values(rt.state.works).some(work => work.to === rt.chatOwners.get(agent.id))) return
    const timer = setTimeout(() => {
      idle.delete(agent.id)
      void recoverWorks(agent).catch(error => rt.warn('apmixbot: checking idle work failed: %s', error))
    }, RESUME_DELAY_MS)
    timer.unref?.()
    idle.set(agent.id, timer)
  })
  ctx.effect(() => {
    const timer = setTimeout(() => {
      starting = resumeAll().catch(error => rt.warn('apmixbot: picking up interrupted work failed: %s', error))
    }, RESUME_DELAY_MS)
    timer?.unref?.()
    // What the turns stopped by this shutdown left stays as last noted.
    return () => {
      stopped = true
      clearTimeout(timer)
      for (const pending of idle.values()) clearTimeout(pending)
      return writing
    }
  }, 'apmixbot: resume interrupted turns')
}

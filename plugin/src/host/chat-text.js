import { checkShownView, normalizeView, viewSummary } from '../shared/views.js'
import { REPLY_KIND } from './constants.js'
import { redactDeep } from './secrets.js'
import { headOf } from './text.js'

// A display hint, never an address or proof of who sent the message.
const CHANNELS = new Map([
  ['dingtalk', 'DingTalk'], ['discord', 'Discord'], ['feishu', 'Feishu / Lark'],
  ['qq', 'QQ'], ['slack', 'Slack'], ['telegram', 'Telegram'], ['wecom', 'WeCom'], ['weixin', 'WeChat'],
])
const LABELS = new Set(CHANNELS.values())

export function channelLabel(source) {
  if ((source?.kind !== 'user' && source?.kind !== REPLY_KIND) || typeof source.rpcId !== 'string') return
  const tag = /^im:([a-z]+):[^:\s\p{Cc}]+(?::[^:\s\p{Cc}]+)*$/u.exec(source.rpcId)
  return tag ? CHANNELS.get(tag[1]) : undefined
}

export const userLabel = via => LABELS.has(via) ? `User (via ${via})` : 'User'

export const isViewCall = event => (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') && event.data?.name === 'show_view'

// PTC starts carry call ids, not a turn. Pages are chronological; the feed
// sends one event at a time, after turns.js has recorded the live sub-call.
export function viewTurns(events, live) {
  let turn
  return events.map((event) => {
    if (event.type === 'turn/end') turn = undefined
    else if (event.data?.turn !== undefined) turn = event.data.turn
    if (event.type !== 'tool/ptc-dispatch-start' || event.data?.name !== 'show_view' || event.data.turn !== undefined) return event
    const owner = turn ?? (live?.calls?.has(event.data.subCallId) ? live.turn : undefined)
    return owner === undefined ? event : { ...event, data: { ...event.data, turn: owner } }
  })
}

export function shownView(event, hidden) {
  const { arguments: args, turn } = event.data
  if (hidden?.size && (!Number.isSafeInteger(turn) || hidden.has(turn))) return
  try {
    const card = typeof args === 'string' ? JSON.parse(args) : args
    if (typeof card?.title !== 'string') return
    const view = normalizeView(card.view)
    const shown = checkShownView(card.title, view)
    if (shown.error !== undefined || (card.await_reply !== undefined && card.await_reply !== shown.interactive)) return
    return { title: shown.title, view, interactive: shown.interactive }
  } catch { return undefined }
}

const CARD_PREFIX = '[View card] '
const FENCE = '```text\n'
const END = '\n```'
const CARD_MAX = 6000 - FENCE.length - END.length
const leaves = node => node.type === 'stack' ? node.children.flatMap(leaves) : [node]
const flat = text => text.replace(/[\s\p{Cc}]+/gu, ' ').trim().replace(/`(?=``)/g, '`\u200b')

// Keep rows whole. A stack can have several tables, past the compact
// summary's component limit, and controls alongside them.
export function tableCardText(card, redact = text => text) {
  const nodes = leaves(card.view)
  if (!nodes.some(node => node.type === 'table')) return
  const cell = value => {
    const raw = value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value) ?? ''
    return flat(redact(raw)).replaceAll('|', '\\|')
  }
  const title = flat(redact(card.title))
  const lines = [CARD_PREFIX + (title.length > 500 ? `${headOf(title, 500)}…` : title)]
  const rows = new Set()
  for (const node of nodes) {
    if (node.type !== 'table') {
      lines.push(`\n${flat(viewSummary(redactDeep(node, redact)))}`)
      continue
    }
    const row = values => `| ${node.columns.map((_, i) => cell(values[i])).join(' | ')} |`
    lines.push(`\n${row(node.columns.map(column => column.label))}\n| ${node.columns.map(() => '---').join(' | ')} |`)
    for (const values of node.rows) {
      rows.add(lines.length)
      lines.push(row(values))
    }
  }
  let size = lines.join('\n').length
  let omitted = 0
  let items = 0
  let note = ''
  while (size + note.length > CARD_MAX) {
    size -= lines.pop().length + 1
    if (rows.has(lines.length)) omitted += 1
    else items += 1
    const count = [omitted && `${omitted} row${omitted === 1 ? '' : 's'}`, items && `${items} component${items === 1 ? '' : 's'}`]
    note = `\n\n(omitted ${count.filter(Boolean).join(' and ')})`
  }
  return lines.join('\n') + note
}

// Simple rows use the chat's Markdown table. Anything that could become
// markup, an automatic link or a Bot mention stays in one literal block.
export function tableBubble(text) {
  const body = text.slice(CARD_PREFIX.length)
  return /^[\p{L}\p{M}\p{N} \n|,.:;=+%()'"!?-]+$/u.test(body) && !/www\./i.test(body) ? text : FENCE + text + END
}

export function tableLine(text) {
  const bubble = tableBubble(text)
  return bubble === text ? `You: ${text}` : `You:\n${bubble}`
}

// Interactive cards already travel with the user's answer. Only display
// cards need their own read-only copy when a chat part is opened again.
export function displayView(event, hidden, redact = text => text) {
  const card = shownView(event, hidden)
  if (!card || card.interactive) return
  const text = tableCardText(card, redact)
  return {
    kind: 'view', title: redact(card.title), view: redactDeep(card.view, redact), time: event.time,
    ...(text === undefined ? {} : { text: tableBubble(text) }),
  }
}

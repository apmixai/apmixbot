import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { indexRoster } from '../src/client/sources.js'

const bundle = await build({
  stdin: {
    contents: "export * from './src/client/settings-search.js'; export { SettingsDialog } from './src/client/settings.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, write: false, platform: 'browser', format: 'cjs',
  external: ['react', 'react-dom', '@apmixbot/dsh-client-ui-primitives'],
})
const tick = () => new Promise(resolve => setImmediate(resolve))
const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes) : tree?.props ? [tree, ...nodes(tree.props.children)] : []
const models = Array.from({ length: 9 }, (_, i) => ({ name: `Wave-${i + 1}`, providerName: 'Coast', ref: `coast/w${i + 1}` }))
const roster = indexRoster({
  bots: [{ id: 'm', name: 'Moss' }, { id: 'b', name: '\u6d77-\u98ce' }, { id: 's', name: 'Fern' }],
  mainBotId: 'm', mainBotIds: ['m', 's'],
  rooms: [{ id: 'r', name: 'North/Star', members: ['m', 'b'], admin: 'm' }],
  models, apps: { available: true }, capabilities: [{ name: 'Sort', kind: 'skill' }], permissions: { options: [{ value: 'default' }] },
})

// The engine supplies React. Keep hook state for the component under test and
// let the page fixtures settle their actual asynchronous loads between renders.
function fixture(t, desktop = false) {
  const { window } = new JSDOM('<div aria-modal="true"><input><main><h2 tabindex="-1"></h2><div class="bt-settings-scroll"></div></main></div>')
  const { document } = window
  const main = document.querySelector('main')
  const input = document.querySelector('input')
  const timers = new Set()
  const cleanups = []
  t.after(() => { for (const dispose of cleanups) dispose(); window.close() })
  let frame
  const cell = () => frame ? frame.cells[frame.at++] ??= {} : {}
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: Symbol(), useId: () => 'search', useCallback: fn => fn, useMemo: fn => fn(), startTransition: fn => fn(),
    useLayoutEffect() {},
    useRef(value) { const ref = cell(); if (!('current' in ref)) ref.current = value; return ref },
    useState(initial) {
      const state = cell()
      if (!('value' in state)) state.value = typeof initial === 'function' ? initial() : initial
      return [state.value, value => { state.value = typeof value === 'function' ? value(state.value) : value }]
    },
    useEffect(fn, deps) {
      if (!frame) return
      const state = cell()
      if (state.deps && deps?.every((dep, i) => dep === state.deps[i])) return
      frame.jobs.push(() => { state.stop?.(); state.stop = fn(); state.deps = deps })
    },
  }
  const mount = (Component) => {
    const cells = []
    cleanups.push(() => cells.forEach(state => state.stop?.()))
    return (props) => {
      const jobs = []
      frame = { cells, at: 0, jobs }
      const tree = Component(props)
      frame = null
      for (const node of nodes(tree)) {
        if (node.props.className === 'bt-settings-main') node.props.ref.current = main
        if (node.props.role === 'combobox') node.props.ref.current = input
      }
      jobs.forEach(run => run())
      return tree
    }
  }
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, window, document, MutationObserver: window.MutationObserver,
    require: name => name === 'react' ? react : {}, cancelAnimationFrame() {},
    setTimeout: fn => { timers.add(fn); return fn }, clearTimeout: fn => timers.delete(fn),
    apmixbotApp: desktop ? { dataLocation: async () => ({ path: 'private-location' }) } : undefined,
  })
  const { SettingsDialog, SettingsSearch } = module.exports
  const route = { page: 'general', id: null }
  const actions = {
    openSettings(page, id) { Object.assign(route, { page, id }) },
    closeSettings() { route.closed = true },
    setSurface() {}, folders: async () => ({}),
    providers: async () => ({ available: true, providers: [{ id: 'coast', name: 'Coast', key: null, models }], addable: [] }),
    schedules: async () => ({ available: true, tasks: [] }),
    usage: async () => ({ now: '2026-06-10 04', rows: [['2026-06-10 03', 0, 0, 0, 1, 0, 0, 1, 1]], models, owners: [{ kind: 'bot', id: 'm' }] }),
  }
  const dialog = mount(SettingsDialog)
  const draw = (leaving = false) => dialog({ ...route, roster, actions, leaving, useUpdate: read => read({}) })
  const context = nodes(draw()).find(node => node.type === SettingsSearch).props
  return { ...module.exports, window, input, main, timers, route, context, mount, draw }
}

test('search ranks controls and page labels, handles punctuation, keywords and mixed scripts, and ignores private fields', (t) => {
  const { searchSettings, settingsIndex, context } = fixture(t)
  const first = query => searchSettings(query, context)[0]
  assert.equal(first('Models').target, undefined)
  assert.equal(first('API_KEY').target, 'API key')
  assert.equal(first('how do I change the default folder').target, 'Team workspace')
  assert.equal(first('custom colour').target, 'Custom accent')
  assert.equal(first('move Fern to first').target, 'first:s')
  assert.equal(first('quiet').target, 'Bot animation')
  assert.equal(first('system prompt Moss').id, 'm')
  assert.equal(first('Moss instructions').path, 'Bots › Moss')
  assert.equal(first('\u6d77\u98ce').id, 'b')
  assert.equal(first('\u6d77 \u98ce folder').target, 'Working folder')
  assert.equal(first('\u6d77\u98cefolder').target, 'Working folder')
  assert.equal(first('NORTH.STAR notice').id, 'r')
  assert.equal(first('wave\uff19').model, 'coast/w9')
  for (const query of ['', '   ', '($.*)[?!]', '---']) assert.equal(first(query), undefined)
  const privateFields = {
    ...roster, bots: [{ ...roster.bots[0], instructions: 'private-job', workDir: 'private-folder' }],
    rooms: [{ ...roster.rooms[0], notice: 'private-notice' }], secrets: [{ name: 'private-key' }],
    models: [{ ...models[0], endpoint: 'private-host' }],
  }
  assert.doesNotMatch(JSON.stringify(settingsIndex({ ...context, roster: privateFields })), /private-/)
})

test('unavailable pages, desktop options, disabled features and forbidden Bot actions have no entries', (t) => {
  const { settingsIndex, context } = fixture(t)
  const rows = settingsIndex({
    ...context, actions: { ...context.actions, setSurface: undefined }, pages: context.pages.filter(([id]) => id !== 'models'),
    roster: { ...roster, bots: [roster.bots[0]], apps: {}, memory: false, permissions: null }, hasUsage: false, canSchedule: false,
  })
  assert.ok(!rows.some(row => row.page === 'models' || row.page === 'usage' && row.target))
  for (const target of ['Classic Agent mode', 'Data location', 'Add a Main Bot', 'Create group chat', 'Permissions', 'Add an app', 'New task', 'Memory', 'Delete Bot']) {
    assert.ok(!rows.some(row => row.target === target), target)
  }
  assert.ok(!rows.some(row => row.id === 'm' && ['Pin', 'Hide from sidebar'].includes(row.target)))
})

test('each indexed destination exists once on its actual page, including expanded forms and models past the preview', async (t) => {
  const { context, settingsIndex, mount, draw } = fixture(t, true)
  const anchors = async (tree, found = []) => {
    for (const node of [tree].flat(Infinity)) {
      if (!node?.props || node.props.hidden || node.props['aria-hidden']) continue
      if (typeof node.type === 'function') {
        if (['LocationsSection', 'ProvidersPage', 'UsagePage', 'SchedulesPage', 'BotSchedules'].includes(node.type.name)) {
          const load = mount(node.type)
          load(node.props)
          await tick()
          await anchors(load(node.props), found)
        } else await anchors(node.type(node.props), found)
      } else {
        if (node.props['data-setting']) found.push(node.props)
        await anchors(node.props.children, found)
      }
    }
    return found
  }
  const rows = settingsIndex(context).filter(row => row.target)
  const routes = Map.groupBy(rows, row => [row.page, row.id, row.form, row.model].join(':'))
  for (const [route, hits] of routes) {
    context.onPick(hits[0])
    if (hits[0].page === 'usage') draw() // First visit schedules a render with the cached page.
    const panel = nodes(draw()).find(node => node.props.className?.includes('bt-settings-scroll') && !node.props['aria-hidden'])
    const targets = await anchors(panel)
    for (const hit of hits) {
      const matches = targets.filter(props => props['data-setting'] === hit.target)
      assert.equal(matches.length, 1, `${route} › ${hit.title}`)
      if (hit.model) assert.equal(matches[0].title, hit.model)
    }
  }
})

test('shortcuts, active option, IME, Escape, selection and close stay inside Settings', (t) => {
  const { window, input, context, mount, SettingsSearch, route, main, draw } = fixture(t)
  const render = mount(SettingsSearch)
  const field = () => nodes(render(context)).find(node => node.props.role === 'combobox').props
  const press = (key, flags = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...flags })
    input.onkeydown = field().onKeyDown
    input.dispatchEvent(Object.assign(event, { nativeEvent: event }))
    return event.defaultPrevented
  }
  assert.ok(press('K', { ctrlKey: true }))
  assert.equal(window.document.activeElement, input)
  assert.ok(press('k', { metaKey: true }))
  field().onChange({ target: { value: 'name' } })
  assert.ok(nodes(render(context)).some(node => node.type === 'mark'))
  assert.equal(field()['aria-activedescendant'], 'search-0')
  press('ArrowDown')
  assert.equal(field()['aria-activedescendant'], 'search-1')
  press('ArrowUp')
  press('Enter', { isComposing: true })
  assert.equal(route.page, 'general')
  assert.ok(press('Escape'))
  assert.equal(field()['aria-expanded'], false)
  assert.ok(!route.closed)
  field().onChange({ target: { value: 'unknown-setting-123' } })
  assert.equal(field()['aria-activedescendant'], undefined)
  assert.ok(nodes(render(context)).some(node => node.props.role === 'status'))
  assert.ok(press('Escape'))
  field().onChange({ target: { value: 'Moss instructions' } })
  const target = window.document.createElement('section')
  target.dataset.setting = 'Instructions'
  target.scrollIntoView = () => {}
  main.lastElementChild.append(target)
  press('Enter')
  draw()
  assert.deepEqual(route, { page: 'bots', id: 'm' })
  assert.ok(target.hasAttribute('data-setting-hit'))
  const next = window.document.createElement('section')
  next.dataset.setting = 'Theme'
  next.scrollIntoView = () => {}
  main.lastElementChild.append(next)
  field().onChange({ target: { value: 'Theme' } })
  nodes(render(context)).find(node => node.props.role === 'option').props.onClick()
  draw()
  assert.ok(!target.hasAttribute('data-setting-hit'))
  assert.ok(next.hasAttribute('data-setting-hit'))
  press('Escape')
  assert.ok(route.closed)
  render({ ...context, leaving: true })
  draw(true)
  assert.ok(!next.hasAttribute('data-setting-hit'))
  assert.ok(window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true })))
})

test('late anchors expand safely, respect reduced motion, ignore hidden matches and release focus markers', async (t) => {
  const { window, main, revealSetting, timers } = fixture(t)
  window.matchMedia = () => ({ matches: true })
  const page = main.lastElementChild
  main.insertAdjacentHTML('afterbegin', '<div class="bt-settings-scroll" data-off><div data-setting="Action"></div></div>')
  page.innerHTML = '<div hidden data-setting="Action"></div>'
  const stop = revealSetting(main, 'Action')
  page.insertAdjacentHTML('beforeend', '<details><summary>More</summary><button data-setting="Action">Action</button></details>')
  const button = page.querySelector('button')
  let clicks = 0
  const scrolls = []
  button.onclick = () => { clicks++ }
  button.scrollIntoView = options => scrolls.push(options.behavior)
  await tick()
  assert.ok(button.parentElement.open)
  assert.ok(button.hasAttribute('data-setting-hit'))
  assert.deepEqual(scrolls, ['instant'])
  assert.equal(clicks, 0)
  assert.notEqual(window.document.activeElement, button)
  stop()
  assert.equal(timers.size, 0)
  assert.equal(main.querySelector('[data-setting-hit]'), null)
  assert.ok(!button.parentElement.hasAttribute('tabindex'))
  revealSetting(main, 'Action')
  for (const expire of timers) expire()
  assert.equal(main.querySelector('[data-setting-hit]'), null)
  const cancel = revealSetting(main, 'Later')
  cancel()
  button.dataset.setting = 'Later'
  await tick()
  assert.equal(main.querySelector('[data-setting-hit]'), null)
})

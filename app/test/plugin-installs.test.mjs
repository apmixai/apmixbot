// The engine installs plugins with pnpm. On the public npm registry, apmixbot and @apmixbot/* belong to someone
// else, so no install may take one of these names from a registry: not by name, and not because a plugin depends
// on it. A registry on 127.0.0.1 stands in for npm and serves harmless packages under those names.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { Context } from '@apmixbot/cordis'
import { initProfile, loadProfileDirectory } from '@apmixbot/dsh-app-boot'
import PluginManager from '@apmixbot/dsh-plugin-manager'
import { runProfilePnpm } from '@apmixbot/dsh-plugin-manager/operations'
import { INSTALL_ANCHOR } from '../src/profile.mjs'

const REFUSED = /does not come from ApmixBot/u
const pnpm = { command: process.execPath, args: [join(dirname(createRequire(import.meta.url).resolve('pnpm')), 'bin', 'pnpm.mjs')] }

function tarball(files) {
  const blocks = Object.entries(files).flatMap(([name, text]) => {
    const body = Buffer.from(text)
    const header = Buffer.alloc(512)
    const fields = [[`package/${name}`, 0], ['0000644\0', 100], [`${body.length.toString(8).padStart(11, '0')}\0`, 124], ['        ', 148], ['0', 156], ['ustar\0', 257], ['00', 263]]
    for (const [value, offset] of fields) header.write(value, offset)
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148)
    return [header, body, Buffer.alloc((512 - body.length % 512) % 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

const BUNDLE = { version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }
// The install script leaves a file in the profile, two folders above the package.
const BOT = { ...BUNDLE, name: 'apmixbot', version: '1.0.1', scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'../../script-ran\', \'\')"' } }
const PUBLISHED = Object.fromEntries([
  BOT,
  { name: '@apmixbot/dsh-scope', version: '0.2.1-rc.2' },
  { ...BUNDLE, name: 'plugin-with-bot', dependencies: { apmixbot: '^1.0.0' } },
  { ...BUNDLE, name: 'plugin-with-scope', dependencies: { '@apmixbot/dsh-scope': '0.2.1-rc.2' } },
  { ...BUNDLE, name: 'plugin-with-peer', peerDependencies: { '@apmixbot/dsh-scope': '0.2.1-rc.2' } },
].map(manifest => [manifest.name, { manifest, file: tarball({ 'package.json': JSON.stringify(manifest), 'cordis.patch.yml': '[]\n' }) }]))

describe('a plugin install', () => {
  const homes = []
  const asked = []
  let server
  let registry
  before(async () => {
    server = createServer((request, response) => {
      const [name, file] = decodeURIComponent(request.url.slice(1)).split('/-/')
      asked.push(name)
      const found = PUBLISHED[name]
      if (found === undefined) { response.writeHead(404).end('{}'); return }
      if (file !== undefined) { response.end(found.file); return }
      const { version } = found.manifest
      const dist = { tarball: `${registry}${name}/-/${version}.tgz`, integrity: `sha512-${createHash('sha512').update(found.file).digest('base64')}` }
      response.end(JSON.stringify({ name, 'dist-tags': { latest: version }, time: { [version]: '2020-01-01T00:00:00.000Z' }, versions: { [version]: { ...found.manifest, dist } } }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    registry = `http://127.0.0.1:${String(server.address().port)}/`
  })
  after(() => {
    server.close()
    for (const home of homes) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  function profile() {
    const home = mkdtempSync(join(tmpdir(), 'apmixbot-installs-'))
    homes.push(home)
    const dir = join(home, 'profile')
    initProfile(dir, [])
    // pnpm keeps its store and cache in the throwaway folder too, and does not wait to retry a failed request.
    appendFileSync(join(dir, 'pnpm-workspace.yaml'), `storeDir: ${JSON.stringify(join(home, 'store'))}\ncacheDir: ${JSON.stringify(join(home, 'cache'))}\nfetchRetries: 0\n`)
    asked.length = 0
    return { home, dir, read: () => readFileSync(join(dir, 'package.json'), 'utf8'), has: name => existsSync(join(dir, 'node_modules', name)) }
  }

  async function manager(dir) {
    const { patchPath } = loadProfileDirectory('dsh', dir, INSTALL_ANCHOR)
    const ctx = new Context()
    ctx.provide('loader', { entries: () => [] })
    ctx.provide('profileContext', { name: 'test', dir, patchPath, installAnchor: INSTALL_ANCHOR, startedBundles: [], cwd: dir, home: dirname(dir), overlays: [], packageManager: pnpm })
    await ctx.plugin(PluginManager, {})
    return ctx.get('pluginManager')
  }

  // The command and the page run separate copies of the same code.
  const WAYS = {
    'with dsh plugin': async (dir, spec) => {
      const context = { profile: 'test', dir, installAnchor: INSTALL_ANCHOR, cwd: dir }
      const { exitCode, output } = await runProfilePnpm(context, ['add', spec, `--registry=${registry}`], { ...pnpm, execution: 'service', outputBytes: 16384 })
      return { ok: exitCode === 0, text: output, pendingBuilds: [] }
    },
    'on the Plugins page': async (dir, spec) => {
      const { error, pendingBuilds = [] } = await (await manager(dir)).installBundle(spec, { registry })
      return { ok: error === undefined, text: error?.diagnostic ?? error?.code ?? '', pendingBuilds }
    },
  }

  for (const [way, install] of Object.entries(WAYS)) {
    test(`${way} refuses an ApmixBot package by name and asks no registry for it`, async () => {
      const { dir, read } = profile()
      const manifest = read()
      for (const spec of ['apmixbot', 'apmixbot@1.0.1', '@apmixbot/dsh-scope@0.2.1-rc.2', 'other@npm:apmixbot@1.0.1', 'npm:apmixbot']) {
        const { ok, text } = await install(dir, spec)
        assert.deepEqual([ok, REFUSED.test(text)], [false, true], `${spec}: ${text}`)
      }
      assert.deepEqual(asked, [])
      assert.equal(read(), manifest)
    })

    test(`${way} takes back a plugin that brings its own apmixbot`, async () => {
      const { dir, read, has } = profile()
      const manifest = read()
      const { ok, text, pendingBuilds } = await install(dir, 'plugin-with-bot')
      assert.deepEqual([ok, REFUSED.test(text)], [false, true], text)
      assert.deepEqual([has('apmixbot'), has('plugin-with-bot'), existsSync(join(dir, 'script-ran'))], [false, false, false])
      assert.deepEqual(pendingBuilds, [], 'it does not offer to allow the install script')
      assert.equal(read(), manifest)
    })

    test(`${way} asks no registry for an @apmixbot package that a plugin depends on`, async () => {
      const { dir, has } = profile()
      const { ok, text } = await install(dir, 'plugin-with-scope')
      assert.deepEqual([ok, /apmixbot-packages-are-local/u.test(text)], [false, true], text)
      assert.deepEqual([asked.includes('@apmixbot/dsh-scope'), has('@apmixbot/dsh-scope')], [false, false])
    })

    test(`${way} still takes a plugin with ApmixBot as its peer, and ApmixBot from a file`, async () => {
      const { home, dir, has } = profile()
      const file = join(home, 'apmixbot-1.0.1.tgz')
      const { scripts: _scripts, ...manifest } = BOT
      writeFileSync(file, tarball({ 'package.json': JSON.stringify(manifest), 'cordis.patch.yml': '[]\n' }))
      for (const spec of ['plugin-with-peer', file]) {
        const { ok, text } = await install(dir, spec)
        assert.ok(ok, `${spec}: ${text}`)
      }
      assert.deepEqual([has('plugin-with-peer'), has('apmixbot'), has('@apmixbot/dsh-scope')], [true, true, false])
      assert.ok(!asked.some(name => name === 'apmixbot' || name.startsWith('@apmixbot/')))
    })
  }

  test('on the Plugins page has no package on offer that would come from a registry', async () => {
    const { dir } = profile()
    const page = await manager(dir)
    assert.deepEqual((await page.listBundles()).filter(({ installTarget }) => installTarget !== undefined), [])
    const { status, reason } = await page.inspect('@apmixbot/dsh-subagent-codex')
    assert.deepEqual([status, REFUSED.test(reason)], ['refused', true])
  })

  test('from an earlier version loses the bundles that version offered from the registry', () => {
    const { dir, read } = profile()
    const manifest = JSON.parse(read())
    manifest.dsh.profile.bundles = ['@apmixbot/dsh-base', '@apmixbot/dsh-subagent-codex', '@apmixbot/dsh-subagent-claude-code']
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    loadProfileDirectory('dsh', dir, INSTALL_ANCHOR)
    assert.deepEqual(JSON.parse(read()).dsh.profile.bundles, ['@apmixbot/dsh-base'])
  })
})

// On the public npm registry, apmixbot and @apmixbot/* belong to someone else, and npm asks it for every one
// of these names that no folder here satisfies. CI runs this file before `npm ci`, which would already run
// such a package's install script, so it needs nothing but Node.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../../', import.meta.url)
const json = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'))
const own = name => name === 'apmixbot' || name.startsWith('@apmixbot/')

test('the lockfile links every ApmixBot package to its folder', () => {
  const fetched = Object.entries(json('package-lock.json').packages)
    .filter(([path, entry]) => path.includes('node_modules/') && entry.link !== true)
    // An alias is installed under one name and carries the other in its entry.
    .filter(([path, entry]) => [path.replace(/^.*node_modules\//u, ''), entry.name ?? ''].some(own))
    .map(([path, entry]) => `${path} from ${entry.resolved ?? 'a registry'}`)
  assert.deepEqual(fetched, [], 'do not run npm ci with this lockfile')
})

test('every ApmixBot package that a package.json asks for is a folder here', () => {
  const folders = ['plugin', 'app', ...readdirSync(new URL('engine/', root)).map(name => `engine/${name}`)]
  const manifests = folders.map(folder => `${folder}/package.json`).filter(path => existsSync(new URL(path, root))).map(json)
  const versions = new Map(manifests.map(({ name, version }) => [name, version]))
  // .npmrc keeps npm from asking for the scope; a name without one is only safe as a path.
  const met = (name, spec) => (name === 'apmixbot' ? spec === 'file:../plugin' : spec === versions.get(name))
  const unmet = manifests.flatMap(manifest => ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
    .flatMap(field => Object.entries(manifest[field] ?? {}))
    .filter(([name, spec]) => own(name) && !met(name, spec))
    .map(([name, spec]) => `${manifest.name} asks for ${name}@${spec}`))
  assert.deepEqual(unmet, [], 'do not run npm install before these match')
})

test('npm asks no registry for an @apmixbot package', () => {
  assert.match(readFileSync(new URL('.npmrc', root), 'utf8'), /^@apmixbot:registry=https:\/\/[a-z-]+\.invalid\/$/mu)
})

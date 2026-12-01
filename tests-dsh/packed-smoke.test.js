import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import smoke from '../tools/dsh-smoke.cjs'

const name = '@local/deepseek-bestpractice'
const files = ['dsh/index.js', 'dsh/bridge.js', 'dsh/transcript.js',
  'plugin/bin/claude-bp-mod', 'plugin/lib/claude_bestpractice/__init__.py']

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bp-packed-smoke-test-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const profile = smoke.profileDir(tmp)
  const modules = path.join(profile, 'node_modules')
  const root = path.join(modules, '.pnpm', 'packed', 'node_modules', name)
  const link = path.join(modules, name)
  for (const file of files) {
    const target = path.join(root, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, '')
  }
  const manifest = path.join(profile, 'package.json')
  fs.writeFileSync(manifest, JSON.stringify({ dsh: { profile: { bundles: [name] } } }))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name, exports: './dsh/index.js', dsh: { bundle: { patch: './shipped.patch.yml' } },
  }))
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(root, link, 'junction')
  return { tmp, profile, manifest, root, link }
}

test('packed smoke resolves the bundle, bridge and transcripts from the profile install', t => {
  const { profile, root } = fixture(t)
  assert.deepEqual(smoke.resolvePackedBundle(profile), {
    root, entry: path.join(root, 'dsh/index.js'), bridge: path.join(root, 'dsh/bridge.js'),
    transcript: path.join(root, 'dsh/transcript.js'),
  })
})

test('a missing installed Python core fails instead of falling back to the checkout', t => {
  const { profile, root } = fixture(t)
  fs.unlinkSync(path.join(root, 'plugin/lib/claude_bestpractice/__init__.py'))
  assert.throws(() => smoke.resolvePackedBundle(profile), /ENOENT.*__init__\.py/)
})

test('an inactive bundle or a link out of the profile does not count as an install', t => {
  const { tmp, profile, manifest, root, link } = fixture(t)
  const active = fs.readFileSync(manifest)
  fs.writeFileSync(manifest, '{}')
  assert.throws(() => smoke.resolvePackedBundle(profile), /not active/)
  fs.writeFileSync(manifest, active)
  const outside = path.join(tmp, 'outside')
  fs.renameSync(root, outside)
  fs.unlinkSync(link)
  fs.symlinkSync(outside, link, 'junction')
  assert.throws(() => smoke.resolvePackedBundle(profile), /must be installed inside the smoke profile/)
})

const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env
const launcher = fileURLToPath(new URL('../tools/dsh-smoke.cjs', import.meta.url))

test('installed DSH composes the manifest-selected patch and rejects a wrong or disabled core entry', {
  skip: (!DSH_INSTALL_DIR || !DSH_NODE_EXECUTABLE) && 'requires the installed DSH runtime',
}, t => {
  const { profile, root } = fixture(t)
  const patch = path.join(root, 'shipped.patch.yml')
  const run = () => spawnSync(DSH_NODE_EXECUTABLE, ['-e', `
    const [anchor, profile, launcher] = process.argv.slice(1);
    const cli = require('node:module').createRequire(anchor);
    const smoke = require(launcher);
    const result = smoke.packedProfileEntry(cli('@deepseek-ai/dsh-app-boot'), profile, anchor, smoke.resolvePackedBundle(profile));
    console.log(result.entry.name);
  `, path.join(DSH_INSTALL_DIR, 'package.json'), profile, launcher], {
    encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  const entry = { id: 'deepseek-bestpractice', name }
  fs.writeFileSync(patch, JSON.stringify([{ insert: [entry] }]))
  const valid = run()
  assert.equal(valid.status, 0, valid.error?.message ?? valid.stderr)
  assert.equal(valid.stdout.trim(), name)
  for (const [broken, error] of [
    [[], /must declare exactly one deepseek-bestpractice entry/],
    [[{ insert: [entry] }, { target: 'missing-row', update: { disabled: true } }], /DSH bundle patch:/],
    [[{ insert: [{ ...entry, name: '@local/wrong' }] }], /must declare exactly one deepseek-bestpractice entry/],
    [[{ insert: [{ ...entry, disabled: true }] }], /bundle patch disables deepseek-bestpractice/],
  ]) {
    fs.writeFileSync(patch, JSON.stringify(broken))
    const result = run()
    assert.equal(result.status, 1, result.error?.message ?? result.stdout)
    assert.match(result.stderr, error)
  }
})

test('the smoke launcher rejects relative and empty tarball paths before starting DSH', () => {
  for (const tarball of ['package.tgz', '']) {
    const result = spawnSync(process.execPath, [launcher], {
      encoding: 'utf8', env: { ...process.env, DSH_BP_PACKAGE_TGZ: tarball },
    })
    assert.equal(result.status, 1, result.error?.message ?? result.stdout)
    assert.match(result.stderr, /DSH_BP_PACKAGE_TGZ must be an absolute \.tgz path/)
  }
})

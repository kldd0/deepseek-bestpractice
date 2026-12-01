import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridge } from '../dsh/bridge.js'

// Real git, Python and bridge. A fixture subprocess provider (not an OS sandbox)
// supplies a clean child environment and accepts only the session-confined argv.
test('linked worktree uses shared state and distinguishes unavailable state from non-repo', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'bp-linked-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const repo = join(root, 'repo'), tree = join(root, 'linked tree'), home = join(root, 'home')
  mkdirSync(home)
  const env = { PATH:process.env.PATH, HOME:home, USERPROFILE:home, XDG_STATE_HOME:join(home, 'state'),
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:join(home, 'gitconfig'), GIT_TERMINAL_PROMPT:'0',
    ...(process.platform === 'win32' ? { SystemRoot:process.env.SystemRoot, TEMP:root, TMP:root } : {}) }
  const git = (...args) => execFileSync('git', args, {cwd:root, env, encoding:'utf8'}).trim()
  git('init', '-q', repo)
  git('-C', repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'seed', '--allow-empty')
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'linked', tree)
  const common = git('-C', tree, 'rev-parse', '--git-common-dir')
  assert.equal(realpathSync(common), join(repo, '.git'))
  const state = join(common, 'claude-bestpractice')
  const session = { id:'fixture-chat', header:{cwd:home} }, agent = { session }
  const collected = text => ({readFrom: () => ({text, lossy:false})})
  const bridge = createBridge({ workingDirectory:{ get:() => tree },
    sandboxPolicy:{resolve:({session:actual}) => { assert.equal(actual, session); return {mode:'workspace-write'} }},
    sandbox:{confine:argv => ({argv:['fixture-confined', ...argv]})},
    subprocess:{resolveExecutable:async name => {
      const probe = spawnSync(name, ['--version'], {env, cwd:root})
      if (probe.error?.code === 'ENOENT') throw Object.assign(Error(name), {code:'SUBPROCESS_EXECUTABLE_NOT_FOUND'})
      assert.equal(probe.status, 0); return name
    }, spawn(spec) {
      const [marker, bin, ...argv] = spec.argv
      assert.equal(marker, 'fixture-confined')
      const r = spawnSync(bin, argv, {cwd:spec.cwd, env:{...env, ...spec.env}, input:spec.stdio.stdin.data, encoding:'utf8', timeout:15000})
      if (r.error) throw r.error
      return {done:Promise.resolve({exitCode:r.status}), collected:{stdout:collected(r.stdout), stderr:collected(r.stderr)}}
    }} }, {dispose() {}})
  t.after(() => bridge.dispose())
  const identity = bridge.identity(agent)
  const mod = (op, cwd = tree) => bridge.run('claude-bp-mod', {...identity, session:session.id, cwd, path:cwd}, {args:[op]})
  const pre = cwd => bridge.run('pre-tool', {...identity, cwd, hook_event_name:'PreToolUse', tool_name:'Bash', tool_input:{command:'pwd'}})

  const observed = await mod('worktree-observed')
  assert.equal(observed.code, 0, observed.stderr)
  const records = join(state, 'sessions')
  const [record] = readdirSync(records).filter(x => x.endsWith('.json'))
  assert.equal(JSON.parse(readFileSync(join(records, record))).branch, 'linked')
  assert.equal(JSON.parse((await mod('settings')).stdout).enforcing, true)
  assert.equal(JSON.parse((await mod('settings', repo)).stdout).enforcing, true)
  assert.equal(JSON.parse((await mod('settings', home)).stdout).enforcing, false)
  const outside = await pre(home)
  assert.equal(outside.code, 0, outside.stderr)
  assert.deepEqual(JSON.parse(outside.stdout), {continue:true, suppressOutput:true})

  // Git remains readable; only new Tier B writes are impossible. ENOTDIR is
  // deterministic even under root, and does not require changing permissions.
  renameSync(state, join(root, 'saved-state'))
  writeFileSync(state, 'fixture blocker')
  const blocked = await pre(tree)
  assert.equal(blocked.code, 2, JSON.stringify(blocked))
  assert.match(blocked.stderr, /Failing closed/i)
  assert.equal(readFileSync(state, 'utf8'), 'fixture blocker')
  unlinkSync(state)
  renameSync(join(root, 'saved-state'), state)

  // Keep the gitfile and private gitdir visible; only its commondir is missing.
  const privateDir = git('-C', tree, 'rev-parse', '--git-dir')
  writeFileSync(join(privateDir, 'commondir'), join(root, 'missing') + '\n')
  const nested = join(tree, 'subdir')
  mkdirSync(nested)
  const unavailable = await pre(nested)
  assert.equal(unavailable.code, 2, JSON.stringify(unavailable))
  assert.match(unavailable.stderr, /git common dir/i)
  const settings = await mod('settings', nested)
  assert.notEqual(settings.code, 0, settings.stdout)
  assert.match(settings.stderr, /git common dir/i)
})

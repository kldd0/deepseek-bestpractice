// Private child of dsh-smoke.cjs. Resolve DSH from the selected installation,
// not node_modules in the checkout (Desktop needs its ASAR-aware Electron).
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { profileDir, resolvePackedBundle, packedProfileEntry } = require('./dsh-smoke.cjs');
const installAnchor = path.join(process.env.DSH_INSTALL_DIR, 'package.json');
const cli = createRequire(installAnchor);
const dsh = name => cli('@deepseek-ai/' + name);
const repo = process.cwd();
const configPath = path.join(repo, '.claude/claude-bestpractice/config.json');

// Based on dsh-sdk-minimal/cordis.patch.yml. No user config, persistence,
// network adapter, server, model provider or automatic agent steps.
async function mountKernel(root) {
  const services = ['system-prompt', 'tools', 'tool-executor-native', 'session',
    'session-projection', 'llm', 'agent', 'agent-loop', 'fs-local', 'working-directory',
    'session-query', 'sandbox-local', 'sandbox-policy', 'subprocess-local', 'commands', 'skill', 'tool-fs'];
  const configs = {
    'agent-loop': { agents: [] },
    'sandbox-policy': { mode: 'workspace-write', workspaceRoot: repo },
  };
  for (const name of services) {
    const mod = dsh('dsh-' + name);
    await root.plugin(mod.default ?? mod, configs[name] ?? {});
  }
}

async function bootPacked(dir, files) {
  const app = dsh('dsh-app-boot');
  const { profile, entry } = packedProfileEntry(app, dir, installAnchor, files);
  const resolution = await app.createRuntimeResolution({ profile, installAnchor });
  const config = path.join(dir, 'cordis.yml');
  fs.writeFileSync(config, '[]\n');
  // Exercise the real loader on the shipped core row, not the optional MCP
  // connections or the rest of the Desktop profile.
  return app.boot('dsh-smoke', config, [{ insert: [entry] }], async root => {
    await root.plugin(app.PluginPackages, { resolution });
    await mountKernel(root);
  });
}

async function loadedBundle(root, files) {
  const entry = [...root.loader.entries()].find(row => row.options.id === 'deepseek-bestpractice');
  assert.ok(entry && !entry.disabled && entry.fiber && entry.fiber.state === root.fiber.state,
    'DSH loader did not activate the shipped deepseek-bestpractice entry');
  const installed = await import(pathToFileURL(files.entry).href);
  assert.equal(typeof installed.apply, 'function', 'installed JS entry must export the plugin');
  assert.equal(entry.moduleNamespace?.apply, installed.apply, 'DSH loader must import the installed JS entry');
  return { dispose: () => entry.update({ disabled: true }) };
}

async function dispatch(root, agent, name, args) {
  const id = randomUUID();
  const { results } = await root.tools.execute({ agent, signal: AbortSignal.timeout(30_000),
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] });
  assert.equal(results.length, 1);
  assert.equal(results[0].callId, id);
  return results[0].result;
}

function writeConfig(enabled) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  // A single disposable checkout is intentional. Keep the protected-state gate on.
  fs.writeFileSync(configPath, JSON.stringify({ enabled, require_worktree: false, protect_trunk: false,
    report_defects: 'local', manage_pull_requests: false }));
}

async function write(root, agent, file_path, content) {
  return dispatch(root, agent, 'write', { file_path, content });
}

async function exercise(root, agent, bundle) {
  // hookio.compose_session_id qualifies the DSH id by its worktree. Use the
  // actual record rather than reimplementing its host-specific path hash.
  const records = path.join(repo, '.git/claude-bestpractice/sessions');
  const count = () => {
    const ours = fs.readdirSync(records).filter(name => name.startsWith(agent.session.id + '-') && name.endsWith('.json'));
    assert.equal(ours.length, 1, `expected one session ledger; found ${ours}`);
    return JSON.parse(fs.readFileSync(path.join(records, ours[0]))).tool_calls;
  };
  const baseline = count();
  const marker = path.join(repo, 'smoke.txt');
  const allowed = await write(root, agent, marker, 'ordinary edit');
  assert.equal(allowed.isError, false, JSON.stringify(allowed));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ordinary edit');
  assert.equal(count(), baseline + 1, 'one allowed call must run PreToolUse exactly once');

  const attempted = '{"enabled":false,"marker":"tool reached disk"}';
  const assertDenied = async () => {
    const before = fs.readFileSync(configPath, 'utf8');
    const denied = await write(root, agent, configPath, attempted);
    assert.equal(denied.error?.info?.code, 'BESTPRACTICE_DENIED', JSON.stringify(denied));
    assert.match(denied.error.message, /protected|config\.json/i);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before, 'a denial must prevent the write');
    assert.equal(count(), baseline + 1, 'denied calls do not count as executed work');
  };
  await assertDenied();
  writeConfig(false); // out-of-band founder action, not a model tool or profile patch
  const disabled = await write(root, agent, configPath, attempted);
  assert.equal(disabled.isError, false, JSON.stringify(disabled));
  assert.equal(fs.readFileSync(configPath, 'utf8'), attempted);
  assert.equal(count(), baseline + 1, 'off must leave the gate ledger unchanged');
  writeConfig(true);
  await assertDenied();
  await exercisePtc(root, agent, count, bundle);
}

// Desktop ships its runtime bootstrap inside ASAR. A plain Node child cannot
// resolve that virtual path; stage the installed, self-contained worker unchanged.
async function exercisePtc(root, agent, count, bundle) {
  // Linux gives the worker a private /tmp; the disposable workspace itself is mounted.
  const bootstrapPath = path.join(repo, 'ptc-process.mjs');
  fs.copyFileSync(cli.resolve('@deepseek-ai/dsh-ptc-runtime-node/process'), bootstrapPath);
  const runtime = await root.plugin(dsh('dsh-ptc-runtime-node').default,
    { launch: { kind: 'node-script', executable: process.env.SMOKE_NODE, bootstrapPath } });
  const executor = await agent.ctx.plugin(dsh('dsh-tool-executor-ptc'));
  const writes = [];
  const off = root.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'tool/ptc-dispatch' && event.data.name === 'write') writes.push(event.data);
  });
  try {
    const baseline = count();
    const sdkWrite = (file_path, content) => dispatch(root, agent, 'run_code', {
      code: 'return await tools.write(' + JSON.stringify({ file_path, content }) + ')',
      description: 'Check the nested SDK write',
    });
    const marker = path.join(repo, 'ptc.txt');
    const allowed = await sdkWrite(marker, 'ordinary PTC edit');
    assert.equal(allowed.isError, false, JSON.stringify(allowed));
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ordinary PTC edit');
    assert.equal(count(), baseline + 1, 'one nested dispatch must count exactly once');
    const before = fs.readFileSync(configPath);
    const denied = await sdkWrite(configPath, 'protected PTC edit');
    assert.equal(denied.isError, true, JSON.stringify(denied));
    assert.match(denied.error.message, /protected|config\.json/i);
    assert.deepEqual(writes.map(w => [w.arguments.file_path, w.error?.code]), [[marker, undefined], [configPath, 'BESTPRACTICE_DENIED']]);
    assert.deepEqual(fs.readFileSync(configPath), before);
    assert.equal(count(), baseline + 1, 'denied nested dispatch is not work');
    await bundle.dispose(); // same live agent, same executor, same protected path
    const after = await sdkWrite(configPath, '{"unmounted":true}');
    assert.equal(after.isError, false, JSON.stringify(after));
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{"unmounted":true}');
  } finally { off(); await executor.dispose(); await runtime.dispose(); }
}

async function main() {
  // Guard against someone invoking this private script from a live workspace.
  const fixture = path.dirname(repo);
  assert.equal(path.basename(repo), 'repo');
  assert.match(path.basename(fixture), /^dsh-bp-smoke-[A-Za-z0-9]+$/);
  assert.equal(process.env.HOME, path.join(fixture, 'home'));
  const manifest = cli('./package.json');
  assert.equal(manifest.name, '@deepseek-ai/dsh');
  const kernelOnly = process.argv.includes('--kernel-only');
  const dir = profileDir(process.env.DSH_HOME);
  const packed = process.env.SMOKE_PACKED === '1' ? resolvePackedBundle(dir) : undefined;
  const files = packed ?? {
    entry: path.join(__dirname, '../dsh/index.js'),
    transcript: path.join(__dirname, '../dsh/transcript.js'),
    bridge: path.join(__dirname, '../dsh/bridge.js'),
  };
  writeConfig(true);
  const root = packed ? await bootPacked(dir, files) : new (dsh('cordis').Context)();
  try {
    if (!packed) await mountKernel(root);
    const bundle = kernelOnly ? undefined : packed ? await loadedBundle(root, files) : await root.plugin(require(files.entry));
    const handle = await root.agents.create({ sessionId: randomUUID(), meta: { cwd: repo } });
    try {
      if (kernelOnly) {
        const marker = path.join(repo, 'kernel.txt');
        const result = await write(root, handle.agent, marker, 'hello from DSH');
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.equal(fs.readFileSync(marker, 'utf8'), 'hello from DSH');
      } else {
        const help = await root.commands.execute(handle.agent, '/bp-help', [], AbortSignal.timeout(10_000));
        assert.equal(help?.result.kind, 'success', JSON.stringify(help));
        assert.match(help.result.text, /bp-status/);
        // Use the real settings operation as a confinement preflight. It preserves the
        // runner's reason if e.g. a nested Seatbelt cannot start. Never retry unconfined.
        const store = require(files.transcript).createTranscriptStore(root);
        const bridge = require(files.bridge).createBridge(root, store);
        try {
          if (packed) assert.equal(fs.realpathSync(bridge.root), path.join(packed.root, 'plugin'), 'bridge must use the installed Python core');
          const settings = await bridge.run('claude-bp-mod', bridge.identity(handle.agent), { args: ['settings'] });
          assert.equal(settings.code, 0, `settings preflight: ${settings.stderr}`);
          assert.equal(JSON.parse(settings.stdout).enforcing, true, settings.stdout);
        } finally { await bridge.dispose(); }
        assert.match(help.result.text, /bp-doctor/);
        const doctor = await root.commands.execute(handle.agent, '/bp-doctor', [], AbortSignal.timeout(20_000));
        assert.equal(doctor?.result.kind, 'success', JSON.stringify(doctor));
        assert.match(doctor.result.text, /Session Python bridge: OK/);
        assert.match(doctor.result.text, /Project gates: enforcing/);
        await exercise(root, handle.agent, bundle);
      }
    } finally { await handle.dispose(); }
  } finally { await root.fiber.dispose(); }
  const result = kernelOnly ? 'kernel only: agent + native dispatch'
    : 'bundle: mounted; native + PTC SDK allow/deny, live project settings, single-run ledger and disposal verified';
  process.stdout.write(`DSH ${manifest.version}: ${result}${packed ? ' (offline profile install: JS + Python)' : ''}\n`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

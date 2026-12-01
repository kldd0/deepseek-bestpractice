#!/usr/bin/env node
'use strict';

// Run from a DSH shell, or provide the two installation variables explicitly.
// Packed mode invokes only DSH's package command, never a server or model adapter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

const PACKAGE = '@local/deepseek-bestpractice';
const PROFILE = 'bp-smoke';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function profileDir(home) {
  return path.join(home, 'profiles', PROFILE);
}

function inside(dir, file) {
  const relative = path.relative(dir, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function resolvePackedBundle(profile) {
  const physicalProfile = fs.realpathSync(profile);
  const manifest = path.join(physicalProfile, 'package.json');
  assert.ok(readJson(manifest).dsh?.profile?.bundles?.includes(PACKAGE), 'packed bundle is not active in the smoke profile');
  const modules = path.join(physicalProfile, 'node_modules');
  const root = fs.realpathSync(path.join(modules, PACKAGE));
  assert.ok(inside(modules, root), 'packed bundle must be installed inside the smoke profile');
  const file = name => {
    const resolved = fs.realpathSync(path.resolve(root, name));
    assert.ok(inside(root, resolved) && fs.statSync(resolved).isFile(), `packed bundle file must be inside the installation: ${name}`);
    return resolved;
  };
  const entry = file(createRequire(manifest).resolve(PACKAGE));
  const bridge = file('dsh/bridge.js');
  const transcript = file('dsh/transcript.js');
  file('plugin/bin/claude-bp-mod');
  file('plugin/lib/claude_bestpractice/__init__.py');
  return { root, entry, bridge, transcript };
}

function packedProfileEntry(app, profile, installAnchor, bundle) {
  const loaded = app.loadProfileDirectory('dsh-smoke', profile, installAnchor, { userLayer: false });
  const [layer] = loaded.layers;
  assert.ok(loaded.layers.length === 1 && layer.packageName === PACKAGE,
    `DSH did not load the installed bundle layer: ${JSON.stringify(loaded.skippedBundles)}`);
  assert.equal(fs.realpathSync(layer.packageDir), bundle.root, 'DSH loaded the bundle from outside the smoke installation');
  for (const patch of layer.patchPaths) {
    assert.ok(inside(bundle.root, fs.realpathSync(patch)), 'DSH bundle patch must be inside the smoke installation');
  }
  const rows = app.composeEntries([layer.patches], warning => { throw new Error(`DSH bundle patch: ${warning}`); });
  const matches = rows.filter(row => row.id === 'deepseek-bestpractice' || row.name === PACKAGE);
  const [entry] = matches;
  assert.ok(matches.length === 1 && entry.id === 'deepseek-bestpractice' && entry.name === PACKAGE && !entry.group,
    'DSH bundle patch must declare exactly one deepseek-bestpractice entry for the installed package');
  assert.notEqual(entry.disabled, true, 'DSH bundle patch disables deepseek-bestpractice');
  return { profile: loaded, entry };
}

function installTarball(tarball, options) {
  const { DSH_HOME, DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = options.env;
  // Probe PATH with the installer's actual cwd and isolated HOME, not the setup shell's.
  const expected = process.env.DSH_SMOKE_PNPM_VERSION;
  if (expected !== undefined) {
    options.env.COREPACK_ENABLE_NETWORK = '0';
    const version = execFileSync('pnpm', ['--version'], options).trim();
    assert.equal(version, expected, 'packed smoke resolved the wrong pnpm');
    console.error(`Packed smoke: pnpm ${version} (Corepack network disabled)`);
  }
  const profile = profileDir(DSH_HOME);
  fs.mkdirSync(profile, { recursive: true });
  // A fresh named profile would otherwise inherit DSH's standard bundles.
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({
    name: PROFILE, private: true, dsh: { profile: { bundles: [] } },
  }));
  // Plain Node cannot read Desktop's app.asar; the selected DSH executable can.
  const cli = path.join(DSH_INSTALL_DIR, 'lib', 'bin.js');
  try {
    execFileSync(DSH_NODE_EXECUTABLE, [cli, 'plugin', '--profile', PROFILE, 'add', `file:${tarball}`,
      '--offline', '--ignore-scripts', '--store-dir', path.join(DSH_HOME, 'store')], options);
  } catch (error) {
    throw new Error(['DSH offline package install failed:', error.message, error.stdout, error.stderr].filter(Boolean).join('\n'));
  }
  options.env.SMOKE_PACKED = '1';
}

function runSmoke({ kernelOnly = false } = {}) {
  const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, DSH_BP_PACKAGE_TGZ: tarball } = process.env;
  if (tarball !== undefined) {
    assert.ok(path.isAbsolute(tarball) && tarball.endsWith('.tgz'), 'DSH_BP_PACKAGE_TGZ must be an absolute .tgz path');
    assert.ok(fs.statSync(tarball).isFile(), 'DSH_BP_PACKAGE_TGZ must point to a file');
    assert.ok(!kernelOnly, 'DSH_BP_PACKAGE_TGZ requires the bundle smoke, not --kernel-only');
  }
  if (!DSH_INSTALL_DIR || !DSH_NODE_EXECUTABLE) {
    throw new Error('Set DSH_INSTALL_DIR (the @deepseek-ai/dsh CLI package) and DSH_NODE_EXECUTABLE (its Node or Desktop Electron executable).');
  }
  // Bubblewrap overlays /tmp with a private tmpfs. Keep the installed core
  // outside that overlay so it remains visible on the read-only host mount.
  const tmp = fs.realpathSync(tarball !== undefined && process.platform === 'linux' ? '/var/tmp' : os.tmpdir());
  const fixture = fs.mkdtempSync(path.join(tmp, 'dsh-bp-smoke-'));
  try {
    const repo = path.join(fixture, 'repo');
    const home = path.join(fixture, 'home');
    fs.mkdirSync(repo);
    fs.mkdirSync(home);
    const env = {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, SMOKE_NODE: process.execPath,
      DSH_HOME: path.join(home, 'dsh'), DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE,
      ELECTRON_RUN_AS_NODE: '1', PYTHONDONTWRITEBYTECODE: '1',
      CLAUDE_BESTPRACTICE_NO_SELF_UPDATE: '1', GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', LANG: 'en_US.UTF-8',
      TMPDIR: fixture, TMP: fixture, TEMP: fixture,
    };
    // Do not pass through credentials, DSH_PROFILE*, NODE_OPTIONS or git overrides.
    for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const options = { cwd: repo, env, encoding: 'utf8', timeout: 90_000, maxBuffer: 2 ** 20 };
    execFileSync('git', ['init', '-q', '-b', 'main'], options);
    execFileSync('git', ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@invalid',
      'commit', '-qm', 'fixture', '--allow-empty'], options);
    if (tarball !== undefined) installTarball(tarball, options);
    return execFileSync(DSH_NODE_EXECUTABLE, [path.join(__dirname, 'dsh-smoke-worker.cjs'),
      ...(kernelOnly ? ['--kernel-only'] : [])], options).trim();
  } finally {
    // Only remove the mkdtemp directory allocated above, never an environment path.
    assert.equal(path.dirname(fixture), tmp);
    assert.match(path.basename(fixture), /^dsh-bp-smoke-[A-Za-z0-9]+$/);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

module.exports = { runSmoke, profileDir, resolvePackedBundle, packedProfileEntry };
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--kernel-only')) {
    throw new Error('Usage: node tools/dsh-smoke.cjs [--kernel-only]');
  }
  try {
    process.stdout.write(runSmoke({ kernelOnly: args.includes('--kernel-only') }) + '\n');
  } catch (error) {
    process.stderr.write((error.stderr || error.message) + '\n');
    process.exitCode = 1;
  }
}

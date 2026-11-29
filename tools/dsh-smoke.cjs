#!/usr/bin/env node
'use strict';

// Run from a DSH shell, or provide the two installation variables explicitly.
// The CLI itself is not launched: no profile patches, server, or model adapter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function runSmoke({ kernelOnly = false } = {}) {
  const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env;
  if (!DSH_INSTALL_DIR || !DSH_NODE_EXECUTABLE) {
    throw new Error('Set DSH_INSTALL_DIR (the @deepseek-ai/dsh CLI package) and DSH_NODE_EXECUTABLE (its Node or Desktop Electron executable).');
  }
  const tmp = fs.realpathSync(os.tmpdir());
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
    return execFileSync(DSH_NODE_EXECUTABLE, [path.join(__dirname, 'dsh-smoke-worker.cjs'),
      ...(kernelOnly ? ['--kernel-only'] : [])], options).trim();
  } finally {
    // Only remove the mkdtemp directory allocated above, never an environment path.
    assert.equal(path.dirname(fixture), tmp);
    assert.match(path.basename(fixture), /^dsh-bp-smoke-[A-Za-z0-9]+$/);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

module.exports = { runSmoke };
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

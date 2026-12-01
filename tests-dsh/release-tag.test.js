import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const guard = fileURLToPath(new URL('../tools/release_tag.sh', import.meta.url));
test('pin only an absent tag; accept a matching annotated or lightweight tag without replacing it', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-tag-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'CI');
  git('config', 'user.email', 'ci@example.invalid');
  git('remote', 'add', 'origin', cwd);
  git('commit', '-q', '--allow-empty', '-m', 'old');
  const old = git('rev-parse', 'HEAD');
  git('tag', 'wrong');
  git('commit', '-q', '--allow-empty', '-m', 'tested');
  const sha = git('rev-parse', 'HEAD');
  git('tag', '-a', 'annotated', '-m', 'preserve');
  const annotated = git('rev-parse', 'refs/tags/annotated');
  const pin = tag => spawnSync('bash', [guard, tag, sha], { cwd, encoding: 'utf8' });
  for (const tag of ['new', 'new', 'annotated']) {
    const result = pin(tag);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git('rev-parse', 'refs/tags/' + tag + '^{}'), sha);
  }
  assert.equal(git('rev-parse', 'refs/tags/annotated'), annotated);
  const conflict = pin('wrong');
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /does not point at/);
  assert.equal(git('rev-parse', 'refs/tags/wrong'), old);
});

test('publication is main-only and uses the same, hash-checked tarball as the Harness proof', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /release:\n    if: github\.ref == 'refs\/heads\/main'/);
  const steps = ['archive=$(npm pack', 'export DSH_BP_PACKAGE_TGZ=', 'sha256sum "$DSH_BP_PACKAGE_TGZ"',
    'make check-dsh', 'sha256sum --check', 'bash tools/release_tag.sh', 'gh release create "$TAG" "$DSH_BP_PACKAGE_TGZ" --verify-tag'];
  let previous = -1;
  for (const step of steps) {
    const next = workflow.indexOf(step);
    assert.ok(next > previous, step);
    previous = next;
  }
});

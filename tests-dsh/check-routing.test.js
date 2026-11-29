import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('DSH release requires real Harness dispatch and the serial Python suite, not Claude diagnostics', () => {
  const plan = execFileSync('make', ['-n', 'check-dsh'], { encoding: 'utf8' });
  assert.match(plan, /node tools\/dsh-smoke\.cjs/);
  assert.match(plan, /-m unittest discover/);
  assert.match(plan, /node --test tests-dsh/);
  assert.doesNotMatch(plan, /tools\/check_manifests\.py|plugin\/bin\/claude-bp-doctor/);
});

import test from 'node:test'
import assert from 'node:assert/strict'
import launcher from '../tools/dsh-smoke.cjs'

// CI without a Harness installation still runs the adapter's unit tests.
// The explicit integration entrypoint (node tools/dsh-smoke.cjs) never skips.
const enabled = process.env.DSH_SMOKE === '1'
test('installed DSH: mounted bundle gates native and PTC SDK calls and unloads cleanly', {
  skip: !enabled && 'set DSH_SMOKE=1 to require the installed-runtime smoke',
}, () => {
  assert.match(launcher.runSmoke(), /DSH \S+: bundle: mounted/)
})

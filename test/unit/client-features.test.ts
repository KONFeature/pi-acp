import test from 'node:test'
import assert from 'node:assert/strict'
import { clientFeaturesFrom } from '../../src/acp/client.js'

test('clientFeaturesFrom: reads session.compaction and session.notices', () => {
  assert.deepEqual(clientFeaturesFrom(undefined), { compaction: false, notices: false })
  assert.deepEqual(clientFeaturesFrom({}), { compaction: false, notices: false })
  assert.deepEqual(clientFeaturesFrom({ session: { compaction: null, notices: null } }), {
    compaction: false,
    notices: false
  })
  assert.deepEqual(clientFeaturesFrom({ session: { compaction: {} } }), { compaction: true, notices: false })
  assert.deepEqual(clientFeaturesFrom({ session: { compaction: {}, notices: {} } }), {
    compaction: true,
    notices: true
  })
})

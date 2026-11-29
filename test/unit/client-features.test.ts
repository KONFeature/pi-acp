import test from 'node:test'
import assert from 'node:assert/strict'
import { NO_CLIENT_FEATURES, clientFeaturesFrom } from '../../src/acp/client.js'

test('clientFeaturesFrom: nothing advertised means no optional features', () => {
  assert.deepEqual(clientFeaturesFrom(undefined), NO_CLIENT_FEATURES)
  assert.deepEqual(clientFeaturesFrom({}), NO_CLIENT_FEATURES)
  assert.deepEqual(
    clientFeaturesFrom({
      session: { compaction: null, notices: null, configOptions: { boolean: null } },
      elicitation: { form: null, url: {} },
      plan: null
    }),
    NO_CLIENT_FEATURES
  )
})

test('clientFeaturesFrom: reads every advertised feature', () => {
  assert.deepEqual(clientFeaturesFrom({ session: { compaction: {} } }), { ...NO_CLIENT_FEATURES, compaction: true })
  assert.deepEqual(
    clientFeaturesFrom({
      session: { compaction: {}, notices: {}, configOptions: { boolean: {} } },
      elicitation: { form: {} },
      plan: {}
    }),
    { compaction: true, notices: true, elicitation: true, plan: true, booleanConfigOptions: true }
  )
})

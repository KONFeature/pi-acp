import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'

/** Terminal entry for a `compaction_end` event, or for anything shaped like one. */
export function compactionUpdate(compactionId: string, ev: Record<string, unknown>): SessionUpdate {
  if (ev.aborted === true) return { sessionUpdate: 'compaction_update', compactionId, status: 'cancelled' }
  // pi reports a failure with an errorMessage, or with a null result when it has no message.
  if (typeof ev.errorMessage === 'string' || ev.result === null) {
    const error = typeof ev.errorMessage === 'string' ? ev.errorMessage.trim() : ''
    return { sessionUpdate: 'compaction_update', compactionId, status: 'failed', ...(error ? { error } : {}) }
  }

  const result = ev.result && typeof ev.result === 'object' ? (ev.result as Record<string, unknown>) : {}
  const meta: Record<string, number> = {}
  for (const key of ['tokensBefore', 'estimatedTokensAfter']) {
    const value = result[key]
    if (typeof value === 'number' && Number.isFinite(value)) meta[key] = value
  }
  return {
    sessionUpdate: 'compaction_update',
    compactionId,
    status: 'completed',
    ...(typeof result.summary === 'string' && result.summary
      ? { summary: [{ type: 'text', text: result.summary }] }
      : {}),
    ...(Object.keys(meta).length > 0 ? { _meta: { piAcp: meta } } : {})
  }
}

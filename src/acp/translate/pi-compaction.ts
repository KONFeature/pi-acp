import type { SessionUpdate } from '@agentclientprotocol/sdk'

export type CompactionUpdate = Extract<SessionUpdate, { sessionUpdate: 'compaction_update' }>

export type CompactionOutcome =
  | { status: 'completed'; summary: string | null; tokensBefore: number | null; estimatedTokensAfter: number | null }
  | { status: 'cancelled' }
  | { status: 'failed'; error?: string }

export function isManualCompactionEvent(ev: Record<string, unknown>): boolean {
  return ev.reason === 'manual'
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function parseCompactionEnd(ev: Record<string, unknown>): CompactionOutcome {
  if (ev.aborted === true) return { status: 'cancelled' }
  // pi reports a failure with an errorMessage, or with a null result when it has no message.
  if (typeof ev.errorMessage === 'string' || ev.result === null) {
    const error = typeof ev.errorMessage === 'string' ? ev.errorMessage.trim() : ''
    return error ? { status: 'failed', error } : { status: 'failed' }
  }

  const result = ev.result && typeof ev.result === 'object' ? (ev.result as Record<string, unknown>) : {}
  return {
    status: 'completed',
    summary: typeof result.summary === 'string' && result.summary ? result.summary : null,
    tokensBefore: numberOrNull(result.tokensBefore),
    estimatedTokensAfter: numberOrNull(result.estimatedTokensAfter)
  }
}

export function compactionInProgressUpdate(compactionId: string): CompactionUpdate {
  return { sessionUpdate: 'compaction_update', compactionId, status: 'in_progress' }
}

export function compactionOutcomeUpdate(compactionId: string, outcome: CompactionOutcome): CompactionUpdate {
  switch (outcome.status) {
    case 'cancelled':
      return { sessionUpdate: 'compaction_update', compactionId, status: 'cancelled' }
    case 'failed':
      return {
        sessionUpdate: 'compaction_update',
        compactionId,
        status: 'failed',
        ...(outcome.error ? { error: outcome.error } : {})
      }
    case 'completed': {
      const meta: Record<string, number> = {}
      if (outcome.tokensBefore !== null) meta.tokensBefore = outcome.tokensBefore
      if (outcome.estimatedTokensAfter !== null) meta.estimatedTokensAfter = outcome.estimatedTokensAfter
      return {
        sessionUpdate: 'compaction_update',
        compactionId,
        status: 'completed',
        ...(outcome.summary ? { summary: [{ type: 'text', text: outcome.summary }] } : {}),
        ...(Object.keys(meta).length > 0 ? { _meta: { piAcp: meta } } : {})
      }
    }
  }
}

export const COMPACTION_START_TEXT = 'Context nearing limit, running automatic compaction...'

export const COMPACTION_END_TEXT = 'Automatic compaction finished; context was summarized to continue the session.'

export function compactionReplayUpdate(message: Record<string, unknown>, index: number): CompactionUpdate {
  // The timestamp identifies the compaction across loads; the index only backs up a missing one.
  const timestamp = message.timestamp
  const id =
    typeof timestamp === 'number' || (typeof timestamp === 'string' && timestamp)
      ? `pi-compaction-${timestamp}`
      : `pi-compaction-index-${index}`
  return compactionOutcomeUpdate(id, {
    status: 'completed',
    summary: typeof message.summary === 'string' ? message.summary : null,
    tokensBefore: numberOrNull(message.tokensBefore),
    estimatedTokensAfter: null
  })
}

export function manualCompactionText(result: unknown, customInstructions: string | undefined): string {
  const r = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const tokensBefore = numberOrNull(r.tokensBefore)
  const summary = typeof r.summary === 'string' ? r.summary : null

  const headerLines = [
    `Compaction completed.${customInstructions ? ' (custom instructions applied)' : ''}`,
    tokensBefore !== null ? `Tokens before: ${tokensBefore}` : null
  ].filter(Boolean)

  return headerLines.join('\n') + (summary ? `\n\n${summary}` : '')
}

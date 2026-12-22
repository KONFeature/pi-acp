import type { Notice, NoticeSeverity } from '@agentclientprotocol/sdk/unstable'
import type { PiRpcEvent } from '../../pi-rpc/process.js'

function stringField(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' && value.trim() ? value : null
}

function withDescription(severity: NoticeSeverity, title: string, description: string | null): Notice {
  return description ? { severity, title, description } : { severity, title }
}

export function autoRetryStartNotice(title: string, ev: PiRpcEvent): Notice {
  return withDescription('warning', title, stringField(ev, 'errorMessage'))
}

/** Notice for a successful retry; a final failure fails the prompt instead. */
export function autoRetrySucceededNotice(ev: PiRpcEvent): Notice {
  const attempt = Number(ev.attempt)
  const title =
    Number.isFinite(attempt) && ev.attempt != null ? `Retry succeeded (attempt ${attempt})` : 'Retry succeeded'
  return { severity: 'info', title }
}

export function extensionNotifyNotice(ev: PiRpcEvent): Notice {
  const lines = (stringField(ev, 'message') ?? '').trim().split('\n')
  const title = lines[0]?.trim() || 'Pi notification'
  const description = lines.slice(1).join('\n').trim()
  const severity = ev.notifyType === 'warning' || ev.notifyType === 'error' ? ev.notifyType : 'info'
  return withDescription(severity, title, description || null)
}

export function unsupportedUiRequestNotice(method: string): Notice {
  return {
    severity: 'warning',
    title: `Pi ${method} UI request is not supported in ACP yet`,
    description: 'The request was cancelled.'
  }
}

export function updateAvailableNotice(updateText: string): Notice {
  const [title = '', run = ''] = updateText.split(' Run: ')
  return { severity: 'info', title, description: `Run: ${run.replaceAll('`', '')}` }
}

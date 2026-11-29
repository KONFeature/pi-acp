import type { Notice, NoticeSeverity } from '@agentclientprotocol/sdk'
import type { PiRpcEvent } from '../../pi-rpc/process.js'

export const DEFAULT_NOTIFY_TITLE = 'Pi notification'

function stringField(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' && value.trim() ? value : null
}

function withDescription(severity: NoticeSeverity, title: string, description: string | null): Notice {
  return description ? { severity, title, description } : { severity, title }
}

export function formatAutoRetryMessage(ev: PiRpcEvent): string {
  const attempt = Number(ev.attempt)
  const maxAttempts = Number(ev.maxAttempts)
  const delayMs = Number(ev.delayMs)

  if (!Number.isFinite(attempt) || !Number.isFinite(maxAttempts) || !Number.isFinite(delayMs)) {
    return 'Retrying...'
  }

  let delaySeconds = Math.round(delayMs / 1000)
  if (delayMs > 0 && delaySeconds === 0) delaySeconds = 1

  return `Retrying (attempt ${attempt}/${maxAttempts}, waiting ${delaySeconds}s)...`
}

export function autoRetryStartNotice(ev: PiRpcEvent): Notice {
  return withDescription('warning', formatAutoRetryMessage(ev), stringField(ev, 'errorMessage'))
}

export function autoRetryEndNotice(ev: PiRpcEvent): Notice {
  if (ev.success === false) {
    return withDescription('error', 'Retry failed', stringField(ev, 'finalError'))
  }

  const attempt = Number(ev.attempt)
  const title =
    Number.isFinite(attempt) && ev.attempt != null ? `Retry succeeded (attempt ${attempt})` : 'Retry succeeded'
  return { severity: 'info', title }
}

export function autoRetryEndFallback(ev: PiRpcEvent): string {
  if (ev.success !== false) return 'Retry finished, resuming.'
  const finalError = stringField(ev, 'finalError')
  return finalError ? `Retry failed: ${finalError}` : 'Retry failed.'
}

export function noticeSeverity(value: unknown): NoticeSeverity {
  return value === 'warning' || value === 'error' ? value : 'info'
}

export function extensionNotifyNotice(ev: PiRpcEvent): Notice {
  const lines = (stringField(ev, 'message') ?? '').trim().split('\n')
  const title = lines[0]?.trim() || DEFAULT_NOTIFY_TITLE
  const description = lines.slice(1).join('\n').trim()
  return withDescription(noticeSeverity(ev.notifyType), title, description || null)
}

export function unsupportedUiRequestNotice(method: string): Notice {
  return {
    severity: 'warning',
    title: `Pi ${method} UI request is not supported in ACP yet`,
    description: 'The request was cancelled.'
  }
}

export function updateAvailableNotice(updateText: string): Notice {
  const runIndex = updateText.indexOf(' Run: ')
  if (runIndex < 0) return { severity: 'info', title: updateText.trim() }

  return {
    severity: 'info',
    title: updateText.slice(0, runIndex).trim(),
    description: updateText
      .slice(runIndex + 1)
      .replaceAll('`', '')
      .trim()
  }
}

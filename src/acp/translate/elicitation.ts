import type { CreateElicitationResponse, ElicitationSchema } from '@agentclientprotocol/sdk'
import type { PiRpcEvent } from '../../pi-rpc/process.js'

/** The `extension_ui_response` payload for a dialog, without its id. */
export type PiDialogAnswer = { value: string } | { cancelled: true }

/** An ACP form standing in for a pi extension dialog (`select`, `input`, `editor`). */
export type ExtensionDialogForm = {
  message: string
  requestedSchema: ElicitationSchema
  toAnswer(response: CreateElicitationResponse): PiDialogAnswer
}

export const DIALOG_FIELD = 'answer'
const DEFAULT_DIALOG_MESSAGE = 'Pi needs your input'
const CANCELLED: PiDialogAnswer = { cancelled: true }

export function extensionDialogForm(ev: PiRpcEvent): ExtensionDialogForm | null {
  const method = stringField(ev, 'method')
  const message = stringField(ev, 'title')?.trim() || DEFAULT_DIALOG_MESSAGE

  if (method === 'select') {
    const options = Array.isArray(ev.options) ? ev.options.map(option => String(option)) : []
    if (!options.length) return null

    return {
      message,
      requestedSchema: {
        type: 'object',
        properties: {
          [DIALOG_FIELD]: { type: 'string', title: 'Choice', oneOf: options.map(o => ({ const: o, title: o })) }
        },
        required: [DIALOG_FIELD]
      },
      toAnswer: response => {
        const value = acceptedString(response)
        return value !== null && options.includes(value) ? { value } : CANCELLED
      }
    }
  }

  if (method === 'input' || method === 'editor') {
    const placeholder = stringField(ev, 'placeholder')
    const prefill = method === 'editor' ? stringField(ev, 'prefill') : null

    return {
      message,
      requestedSchema: {
        type: 'object',
        properties: {
          [DIALOG_FIELD]: {
            type: 'string',
            title: 'Answer',
            ...(placeholder ? { description: placeholder } : {}),
            ...(prefill ? { default: prefill } : {})
          }
        }
      },
      toAnswer: response => {
        if (response.action !== 'accept') return CANCELLED
        return { value: acceptedString(response) ?? '' }
      }
    }
  }

  return null
}

/** pi's dialog `timeout` in ms, when it set a positive one. */
export function dialogTimeoutMs(ev: PiRpcEvent): number | null {
  const timeout = ev.timeout
  return typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? timeout : null
}

function acceptedString(response: CreateElicitationResponse): string | null {
  if (response.action !== 'accept') return null
  const content = (response as { content?: Record<string, unknown> | null }).content
  const value = content?.[DIALOG_FIELD]
  return typeof value === 'string' ? value : null
}

function stringField(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

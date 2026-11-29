import test from 'node:test'
import assert from 'node:assert/strict'
import { DIALOG_FIELD, dialogTimeoutMs, extensionDialogForm } from '../../src/acp/translate/elicitation.js'

const accept = (value: unknown) => ({ action: 'accept', content: { [DIALOG_FIELD]: value } }) as never

test('extensionDialogForm: select becomes a required single choice', () => {
  const form = extensionDialogForm({ method: 'select', title: 'Pick one', options: ['Red', 'Blue'] })
  assert.ok(form)
  assert.equal(form.message, 'Pick one')
  assert.deepEqual(form.requestedSchema, {
    type: 'object',
    properties: {
      [DIALOG_FIELD]: {
        type: 'string',
        title: 'Choice',
        oneOf: [
          { const: 'Red', title: 'Red' },
          { const: 'Blue', title: 'Blue' }
        ]
      }
    },
    required: [DIALOG_FIELD]
  })

  assert.deepEqual(form.toAnswer(accept('Blue')), { value: 'Blue' })
  assert.deepEqual(form.toAnswer(accept('Green')), { cancelled: true })
  assert.deepEqual(form.toAnswer({ action: 'decline' }), { cancelled: true })
  assert.deepEqual(form.toAnswer({ action: 'cancel' }), { cancelled: true })
})

test('extensionDialogForm: select without options is not a form', () => {
  assert.equal(extensionDialogForm({ method: 'select', title: 'Pick', options: [] }), null)
})

test('extensionDialogForm: input and editor become a text field', () => {
  const input = extensionDialogForm({ method: 'input', title: 'Name?', placeholder: 'type it' })
  assert.ok(input)
  assert.deepEqual(input.requestedSchema.properties, {
    [DIALOG_FIELD]: { type: 'string', title: 'Answer', description: 'type it' }
  })
  assert.deepEqual(input.toAnswer(accept('Ada')), { value: 'Ada' })
  assert.deepEqual(input.toAnswer({ action: 'accept', content: {} }), { value: '' })
  assert.deepEqual(input.toAnswer({ action: 'decline' }), { cancelled: true })

  const editor = extensionDialogForm({ method: 'editor', prefill: 'line 1\nline 2' })
  assert.ok(editor)
  assert.equal(editor.message, 'Pi needs your input')
  assert.deepEqual(editor.requestedSchema.properties, {
    [DIALOG_FIELD]: { type: 'string', title: 'Answer', default: 'line 1\nline 2' }
  })
})

test('extensionDialogForm: confirm and fire-and-forget methods are not forms', () => {
  assert.equal(extensionDialogForm({ method: 'confirm', title: 'Sure?' }), null)
  assert.equal(extensionDialogForm({ method: 'notify', message: 'hi' }), null)
})

test('dialogTimeoutMs: only a positive number', () => {
  assert.equal(dialogTimeoutMs({ timeout: 5000 }), 5000)
  assert.equal(dialogTimeoutMs({ timeout: 0 }), null)
  assert.equal(dialogTimeoutMs({ timeout: '5000' }), null)
  assert.equal(dialogTimeoutMs({}), null)
})

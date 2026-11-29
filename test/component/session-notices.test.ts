import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import { NO_CLIENT_FEATURES } from '../../src/acp/client.js'
import {
  autoRetrySucceededNotice,
  autoRetryStartNotice,
  extensionNotifyNotice,
  updateAvailableNotice
} from '../../src/acp/translate/notice.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function setup(notices: boolean) {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    fileCommands: [],
    clientFeatures: { ...NO_CLIENT_FEATURES, notices }
  })
  const updates = () => conn.updates.map(u => u.update)
  const settle = () => new Promise(r => setTimeout(r, 0))
  return { conn, proc, session, updates, settle }
}

test('notice builders: auto retry start/end', () => {
  assert.deepEqual(
    autoRetryStartNotice({ attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529 overloaded' }),
    {
      severity: 'warning',
      title: 'Retrying (attempt 1/3, waiting 2s)...',
      description: '529 overloaded'
    }
  )
  assert.deepEqual(autoRetryStartNotice({}), { severity: 'warning', title: 'Retrying...' })
  assert.deepEqual(autoRetrySucceededNotice({ success: true, attempt: 2 }), {
    severity: 'info',
    title: 'Retry succeeded (attempt 2)'
  })
  assert.deepEqual(autoRetrySucceededNotice({ success: true }), { severity: 'info', title: 'Retry succeeded' })
})

test('notice builders: extension notify splits title and description', () => {
  assert.deepEqual(extensionNotifyNotice({ message: 'Title\n\n  more\ndetail ', notifyType: 'warning' }), {
    severity: 'warning',
    title: 'Title',
    description: 'more\ndetail'
  })
  assert.deepEqual(extensionNotifyNotice({ message: 'Only', notifyType: 'weird' }), {
    severity: 'info',
    title: 'Only'
  })
  assert.deepEqual(extensionNotifyNotice({}), { severity: 'info', title: 'Pi notification' })
})

test('notice builders: update available notice', () => {
  assert.deepEqual(updateAvailableNotice('New version available: v2 (installed v1). Run: `npm i -g pkg`'), {
    severity: 'info',
    title: 'New version available: v2 (installed v1).',
    description: 'Run: npm i -g pkg'
  })
  assert.deepEqual(updateAvailableNotice('New version available: v2'), {
    severity: 'info',
    title: 'New version available: v2'
  })
  assert.deepEqual(updateAvailableNotice(' Run: npm i -g pkg'), { severity: 'info', title: 'Run: npm i -g pkg' })
})

test('PiAcpSession: sends retry notices to notice-capable clients', async () => {
  const { proc, updates, settle } = setup(true)

  proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: 'rate limit' })
  proc.emit({ type: 'auto_retry_end', success: true, attempt: 2 })
  await settle()

  assert.deepEqual(updates(), [
    {
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'Retrying (attempt 1/2, waiting 1s)...',
      description: 'rate limit'
    },
    { sessionUpdate: 'notice', severity: 'info', title: 'Retry succeeded (attempt 2)' }
  ])
})

test('PiAcpSession: keeps a final retry failure in the transcript for notice-capable clients', async () => {
  const { proc, updates, settle } = setup(true)

  proc.emit({ type: 'auto_retry_end', success: false, attempt: 2, finalError: 'rate limit' })
  proc.emit({ type: 'auto_retry_end', success: false, attempt: 2 })
  await settle()

  assert.deepEqual(updates(), [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Retry failed: rate limit' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Retry failed.' } }
  ])
})

test('PiAcpSession: sends extension notify as notice and still cancels the UI request', async () => {
  const { proc, updates, settle } = setup(true)

  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'notify', message: 'Hi\nthere', notifyType: 'error' })
  await settle()

  assert.deepEqual(updates(), [{ sessionUpdate: 'notice', severity: 'error', title: 'Hi', description: 'there' }])
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', cancelled: true }])
})

test('PiAcpSession: sends unsupported input UI request as warning notice', async () => {
  const { proc, updates, settle } = setup(true)

  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'input', title: 'x' })
  await settle()

  assert.deepEqual(updates(), [
    {
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'Pi input UI request is not supported in ACP yet',
      description: 'The request was cancelled.'
    }
  ])
})

test('PiAcpSession: sends queued and cleared prompt acks as notices', async () => {
  const { proc, session, updates, settle } = setup(true)
  void proc

  const first = session.prompt('one')
  const second = session.prompt('two')
  await settle()
  await session.cancel()
  await settle()
  void first
  void second

  const notices = updates().filter(u => u.sessionUpdate === 'notice')
  assert.deepEqual(notices, [
    { sessionUpdate: 'notice', severity: 'info', title: 'Queued message (position 1).' },
    { sessionUpdate: 'notice', severity: 'info', title: 'Cleared queued prompts.' }
  ])
  assert.ok(updates().some(u => u.sessionUpdate === 'session_info_update'))
  assert.ok(!updates().some(u => u.sessionUpdate === 'agent_message_chunk'))
})

test('PiAcpSession: keeps message chunks for clients without notices', async () => {
  const { proc, updates, settle } = setup(false)

  proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: 'rate limit' })
  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'notify', message: 'Hi', notifyType: 'warning' })
  await settle()

  assert.deepEqual(updates(), [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Retrying (attempt 1/2, waiting 1s)...' } },
    {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Hi' },
      _meta: { piAcp: { notify: { level: 'warning' } } }
    }
  ])
})

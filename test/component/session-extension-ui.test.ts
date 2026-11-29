import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import { NO_CLIENT_FEATURES, type ClientFeatures } from '../../src/acp/client.js'
import { DIALOG_FIELD } from '../../src/acp/translate/elicitation.js'
import { TODO_PLAN_ID } from '../../src/acp/translate/plan.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function setup(features: Partial<ClientFeatures> = {}, opts: { announced?: boolean } = {}) {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    fileCommands: [],
    clientFeatures: { ...NO_CLIENT_FEATURES, ...features },
    ...opts
  })
  const updates = () => conn.updates.map(u => u.update as any)
  return { conn, proc, session, updates }
}

const settle = () => new Promise(r => setTimeout(r, 0))

const TODOS = {
  content: [{ type: 'text', text: 'ok' }],
  details: {
    operation: 'write',
    todos: [
      { id: 1, title: 'Plan', description: '', status: 'completed' },
      { id: 2, title: 'Build', description: '', status: 'in-progress' }
    ]
  }
}

test('dialogs: select is asked as a form and the choice goes back to pi', async () => {
  const { conn, proc } = setup({ elicitation: true })
  conn.elicitationHandler = async () => ({ action: 'accept', content: { [DIALOG_FIELD]: 'Blue' } })

  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'select', title: 'Color?', options: ['Red', 'Blue'] })
  await settle()

  assert.equal(conn.permissionRequests.length, 0)
  const [request] = conn.elicitationRequests as any[]
  assert.equal(request.mode, 'form')
  assert.equal(request.sessionId, 's1')
  assert.equal(request.message, 'Color?')
  assert.equal(request.toolCallId, undefined)
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', value: 'Blue' }])
})

test('dialogs: input is attached to the one running tool, decline cancels it', async () => {
  const { conn, proc } = setup({ elicitation: true })

  proc.emit({ type: 'tool_execution_start', toolCallId: 'ask-1', toolName: 'ask_user', args: {} })
  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'input', title: 'Why?' })
  await settle()

  assert.equal((conn.elicitationRequests[0] as any).toolCallId, 'ask-1')
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', cancelled: true }])
})

test('dialogs: cancelling the turn closes an open form', async () => {
  const { conn, proc, session } = setup({ elicitation: true })
  let aborted = false
  conn.elicitationHandler = (_params, signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        aborted = true
        reject(new Error('cancelled'))
      })
    })

  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'editor', title: 'Edit' })
  await settle()
  await session.cancel()
  await settle()

  assert.equal(aborted, true)
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', cancelled: true }])
})

test("dialogs: pi's timeout closes the form", async () => {
  const { conn, proc } = setup({ elicitation: true })
  conn.elicitationHandler = (_params, signal) =>
    new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('timeout'))))

  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'select', options: ['a'], timeout: 5 })
  await new Promise(r => setTimeout(r, 30))

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', cancelled: true }])
})

test('dialogs: without elicitation, select still uses a permission request', async () => {
  const { conn, proc } = setup()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'choice-1' } }

  proc.emit({ type: 'extension_ui_request', id: 'u1', method: 'select', title: 'Pick', options: ['a', 'b'] })
  await settle()

  assert.equal(conn.elicitationRequests.length, 0)
  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', value: 'b' }])
})

test('plan: a manage_todo_list result updates the plan', async () => {
  for (const plan of [true, false]) {
    const { proc, updates } = setup({ plan })
    proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'manage_todo_list', args: {} })
    proc.emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'manage_todo_list', result: TODOS })
    await settle()

    const entries = [
      { content: 'Plan', priority: 'medium', status: 'completed' },
      { content: 'Build', priority: 'medium', status: 'in_progress' }
    ]
    const last = updates().at(-1)
    assert.deepEqual(
      last,
      plan
        ? { sessionUpdate: 'plan_update', plan: { type: 'items', planId: TODO_PLAN_ID, entries } }
        : { sessionUpdate: 'plan', entries }
    )
  }
})

test('plan: a failed manage_todo_list call leaves the plan alone', async () => {
  const { proc, updates } = setup({ plan: true })
  proc.emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'manage_todo_list', args: {} })
  proc.emit({ type: 'tool_execution_end', toolCallId: 't1', result: TODOS, isError: true })
  await settle()

  assert.ok(!updates().some(u => u.sessionUpdate === 'plan_update'))
})

test('extension command: a handled prompt ends the turn and its notifications become transcript text', async () => {
  const { proc, session, updates } = setup({ notices: true })
  proc.promptDisposition = 'handled'
  const realPrompt = proc.prompt.bind(proc)
  proc.prompt = async (message: string, attachments?: unknown[]) => {
    proc.emit({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'Memory\nObservations: 0' })
    return await realPrompt(message, attachments)
  }

  const stopReason = await session.prompt('/blackhole-memory')

  assert.equal(stopReason, 'end_turn')
  const texts = updates().filter(u => u.sessionUpdate === 'agent_message_chunk')
  assert.deepEqual(
    texts.map(u => u.content.text),
    ['Memory\nObservations: 0']
  )
  assert.ok(!updates().some(u => u.sessionUpdate === 'notice'))
})

test('extension command: a handled prompt that started a run waits for agent_settled', async () => {
  const { proc, session } = setup()
  proc.promptDisposition = 'handled'
  proc.state = { isStreaming: true }

  let done = false
  const turn = session.prompt('/run something').then(r => {
    done = true
    return r
  })
  await settle()
  assert.equal(done, false)

  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'end_turn')
})

test('extension command: notifications during a started prompt stay notices', async () => {
  const { proc, session, updates } = setup({ notices: true })
  proc.promptDisposition = 'started'
  const realPrompt = proc.prompt.bind(proc)
  proc.prompt = async (message: string, attachments?: unknown[]) => {
    proc.emit({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'Heads up' })
    return await realPrompt(message, attachments)
  }

  const turn = session.prompt('hello')
  await settle()
  proc.emit({ type: 'agent_settled' })
  await turn

  assert.deepEqual(
    updates().filter(u => u.sessionUpdate === 'notice'),
    [{ sessionUpdate: 'notice', severity: 'info', title: 'Heads up' }]
  )
})

test('startup: notices raised before the client knows the session are held until announced', async () => {
  const { proc, session, updates } = setup({ notices: true }, { announced: false })

  proc.emit({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'Loaded', notifyType: 'warning' })
  await settle()
  assert.equal(updates().length, 0)

  session.markAnnounced()
  await settle()
  assert.deepEqual(updates(), [{ sessionUpdate: 'notice', severity: 'warning', title: 'Loaded' }])
})

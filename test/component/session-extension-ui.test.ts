import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import { NO_CLIENT_FEATURES, type ClientFeatures } from '../../src/acp/client-features.js'
import { TODO_PLAN_ID } from '../../src/acp/translate/plan.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

function setup(features: Partial<ClientFeatures> = {}) {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    formElicitation: { enabled: true },
    clientFeatures: { ...NO_CLIENT_FEATURES, ...features }
  })
  const updates = () => conn.updates.map(u => u.update as any)
  return { conn, proc, session, updates }
}

const settle = () => new Promise(r => setTimeout(r, 0))

const rejectOnAbort = (signal?: AbortSignal) =>
  new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))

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

test('dialogs: a form is attached to the tool only when exactly one is running', async () => {
  const { conn, proc } = setup()

  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'ask-1',
    toolName: 'ask_user',
    args: {}
  })
  proc.emit({
    type: 'extension_ui_request',
    id: 'u1',
    method: 'input',
    title: 'Why?'
  })
  await settle()
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 'ask-2',
    toolName: 'ask_user',
    args: {}
  })
  proc.emit({
    type: 'extension_ui_request',
    id: 'u2',
    method: 'input',
    title: 'Why?'
  })
  await settle()

  assert.deepEqual(
    conn.elicitationRequests.map(r => (r as any).toolCallId),
    ['ask-1', undefined]
  )
})

test('dialogs: a tool that sent partial output still counts as running', async () => {
  const { conn, proc } = setup()
  const ask = async (id: string) => {
    proc.emit({ type: 'extension_ui_request', id, method: 'input', title: 'Why?' })
    await settle()
  }

  proc.emit({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'ask_user', args: {} })
  proc.emit({ type: 'tool_execution_update', toolCallId: 'a', partialResult: { content: [] } })
  proc.emit({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'ask_user', args: {} })
  await ask('u1')
  proc.emit({ type: 'tool_execution_end', toolCallId: 'b', result: { content: [] } })
  await ask('u2')

  assert.deepEqual(
    conn.elicitationRequests.map(r => (r as any).toolCallId),
    [undefined, 'a']
  )
})

test('dialogs: cancelling the turn closes an open form', async () => {
  const { conn, proc, session } = setup()
  Object.assign(conn, { createElicitation: (_params: unknown, signal?: AbortSignal) => rejectOnAbort(signal) })

  proc.emit({
    type: 'extension_ui_request',
    id: 'u1',
    method: 'editor',
    title: 'Edit'
  })
  await settle()
  await session.cancel()
  await settle()

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', cancelled: true }])
})

test("dialogs: pi's timeout closes the form", async () => {
  const { conn, proc } = setup()
  Object.assign(conn, { createElicitation: (_params: unknown, signal?: AbortSignal) => rejectOnAbort(signal) })

  proc.emit({
    type: 'extension_ui_request',
    id: 'u1',
    method: 'select',
    options: ['a'],
    timeout: 5
  })
  await new Promise(r => setTimeout(r, 30))

  assert.deepEqual(proc.extensionUiResponses, [{ id: 'u1', cancelled: true }])
})

test('plan: a manage_todo_list result updates the plan', async () => {
  for (const plan of [true, false]) {
    const { proc, updates } = setup({ plan })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 't1',
      toolName: 'manage_todo_list',
      args: {}
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 't1',
      toolName: 'manage_todo_list',
      result: TODOS
    })
    await settle()

    const entries = [
      { content: 'Plan', priority: 'medium', status: 'completed' },
      { content: 'Build', priority: 'medium', status: 'in_progress' }
    ]
    assert.deepEqual(
      updates().at(-1),
      plan
        ? {
            sessionUpdate: 'plan_update',
            plan: { type: 'items', planId: TODO_PLAN_ID, entries }
          }
        : { sessionUpdate: 'plan', entries }
    )
  }
})

test('plan: a failed manage_todo_list call leaves the plan alone', async () => {
  const { proc, updates } = setup({ plan: true })
  proc.emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'manage_todo_list',
    args: {}
  })
  proc.emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    toolName: 'manage_todo_list',
    result: TODOS,
    isError: true
  })
  await settle()

  assert.ok(!updates().some(u => u.sessionUpdate === 'plan_update'))
})

test('extension command: a handled prompt ends the turn and its notifications become transcript text', async () => {
  const { proc, session, updates } = setup({ notices: true })
  Object.assign(proc, {
    prompt: async () => {
      proc.emit({
        type: 'extension_ui_request',
        id: 'n1',
        method: 'notify',
        message: 'Memory\nObservations: 0'
      })
      return 'handled'
    }
  })

  const stopReason = await session.prompt('/blackhole-memory')

  assert.equal(stopReason, 'end_turn')
  const texts = updates().filter(u => u.sessionUpdate === 'agent_message_chunk')
  assert.deepEqual(
    texts.map(u => u.content.text),
    ['Memory\nObservations: 0']
  )
  assert.ok(!updates().some(u => u.sessionUpdate === 'notice'))
})

test('extension command: notifications during a started prompt stay notices', async () => {
  const { proc, session, updates } = setup({ notices: true })
  Object.assign(proc, {
    prompt: async () => {
      proc.emit({
        type: 'extension_ui_request',
        id: 'n1',
        method: 'notify',
        message: 'Heads up'
      })
      return 'started'
    }
  })

  const turn = session.prompt('hello')
  await settle()
  proc.emit({ type: 'agent_settled' })
  await turn

  assert.deepEqual(
    updates().filter(u => u.sessionUpdate === 'notice'),
    [{ sessionUpdate: 'notice', severity: 'info', title: 'Heads up' }]
  )
})

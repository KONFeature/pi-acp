import test from 'node:test'
import assert from 'node:assert/strict'
import { client, methods, PROTOCOL_VERSION, type SessionNotification } from '@agentclientprotocol/sdk'
import type { PiAcpAgent } from '../../src/acp/agent.js'
import { createPiAcpApp } from '../../src/acp/app.js'
import { AcpClientBridge } from '../../src/acp/client.js'

function stubAgent(calls: Array<{ method: string; params: unknown }>): PiAcpAgent {
  const record =
    (method: string, result: unknown = {}) =>
    async (params: unknown) => {
      calls.push({ method, params })
      return result
    }

  return {
    initialize: record('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {}
    }),
    authenticate: record('authenticate'),
    newSession: record('newSession', { sessionId: 's1' }),
    loadSession: record('loadSession'),
    resumeSession: record('resumeSession'),
    listSessions: record('listSessions', { sessions: [] }),
    closeSession: record('closeSession'),
    deleteSession: record('deleteSession'),
    prompt: record('prompt', { stopReason: 'end_turn' }),
    setSessionMode: record('setSessionMode'),
    setSessionConfigOption: record('setSessionConfigOption', {
      configOptions: []
    }),
    extMethod: async (method: string, params: unknown) => {
      calls.push({ method, params })
      return { outcome: 'injected' }
    },
    cancel: async (params: unknown) => {
      calls.push({ method: 'cancel', params })
    }
  } as unknown as PiAcpAgent
}

test('createPiAcpApp: routes every served ACP method to PiAcpAgent', async () => {
  const calls: Array<{ method: string; params: unknown }> = []
  const app = createPiAcpApp(stubAgent(calls))

  await client().connectWith(app, async ctx => {
    await ctx.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {}
    })
    await ctx.request(methods.agent.authenticate, {
      methodId: 'pi_terminal_login'
    })
    const created = await ctx.request(methods.agent.session.new, {
      cwd: '/tmp/project',
      mcpServers: []
    })
    assert.equal(created.sessionId, 's1')
    await ctx.request(methods.agent.session.load, {
      sessionId: 's1',
      cwd: '/tmp/project',
      mcpServers: []
    })
    await ctx.request(methods.agent.session.resume, { sessionId: 's1', cwd: '/tmp/project' })
    await ctx.request(methods.agent.session.list, {})
    const prompt = await ctx.request(methods.agent.session.prompt, {
      sessionId: 's1',
      prompt: [{ type: 'text', text: 'hi' }]
    })
    assert.equal(prompt.stopReason, 'end_turn')
    await ctx.request(methods.agent.session.setMode, {
      sessionId: 's1',
      modeId: 'high'
    })
    await ctx.request(methods.agent.session.setConfigOption, {
      sessionId: 's1',
      configId: 'model',
      value: 'a/b'
    })
    const steered = await ctx.request<{ outcome: string }>('_session/steering', {
      sessionId: 's1',
      prompt: [{ type: 'text', text: 'also' }]
    })
    assert.equal(steered.outcome, 'injected')
    await ctx.request(methods.agent.session.setConfigOption, {
      sessionId: 's1',
      configId: 'auto_retry',
      type: 'boolean',
      value: false
    })
    await ctx.notify(methods.agent.session.cancel, { sessionId: 's1' })
    await ctx.request(methods.agent.session.close, { sessionId: 's1' })
    await ctx.request(methods.agent.session.delete, { sessionId: 's1' })
  })

  assert.deepEqual(
    calls.map(c => c.method),
    [
      'initialize',
      'authenticate',
      'newSession',
      'loadSession',
      'resumeSession',
      'listSessions',
      'prompt',
      'setSessionMode',
      'setSessionConfigOption',
      '_session/steering',
      'setSessionConfigOption',
      'cancel',
      'closeSession',
      'deleteSession'
    ]
  )
  // The boolean variant survives SDK parameter validation.
  assert.deepEqual(calls.at(-4)?.params, { sessionId: 's1', configId: 'auto_retry', type: 'boolean', value: false })
})

test('AcpClientBridge: forwards session updates and permission requests to the connected client', async () => {
  const updates: SessionNotification[] = []
  const permissionRequests: unknown[] = []
  const peer = client()
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params)
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      permissionRequests.push(params)
      return { outcome: { outcome: 'selected', optionId: 'yes' } }
    })
    .onRequest(methods.client.elicitation.create, () => ({ action: 'accept', content: { answer: 'Blue' } }))

  const bridge = new AcpClientBridge()
  await assert.rejects(
    bridge.sessionUpdate({
      sessionId: 's1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'too early' }
      }
    }),
    /not open/
  )

  const connection = createPiAcpApp(stubAgent([]))
    .onConnect(c => bridge.bind(c.client))
    .connect(peer)

  await bridge.sessionUpdate({
    sessionId: 's1',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hello' }
    }
  })
  const response = await bridge.requestPermission({
    sessionId: 's1',
    toolCall: { toolCallId: 't1', title: 'Run' },
    options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }]
  })

  assert.deepEqual(response.outcome, { outcome: 'selected', optionId: 'yes' })
  const answer = await bridge.createElicitation({
    mode: 'form',
    sessionId: 's1',
    message: 'Color?',
    requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } }
  })
  assert.deepEqual(answer, { action: 'accept', content: { answer: 'Blue' } })
  assert.equal(permissionRequests.length, 1)
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0]?.update, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'hello' }
  })

  connection.close()
  await connection.closed
})

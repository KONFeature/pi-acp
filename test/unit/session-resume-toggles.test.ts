import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { NO_CLIENT_FEATURES } from '../../src/acp/client.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

class FakeSessions {
  closed: string[] = []
  constructor(private readonly session: PiAcpSession) {}
  maybeGet(sessionId: string) {
    return sessionId === this.session.sessionId ? this.session : undefined
  }
  get() {
    return this.session
  }
  close(sessionId: string) {
    this.closed.push(sessionId)
  }
}

const settle = () => new Promise(r => setTimeout(r, 0))

async function setup(opts: { booleanConfigOptions: boolean; retryEnabled?: boolean }) {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-acp-toggles-'))
  if (opts.retryEnabled !== undefined) {
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ retry: { enabled: opts.retryEnabled } }))
  }
  const oldDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir

  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  proc.state = { thinkingLevel: 'medium', model: { provider: 'test', id: 'model' }, autoCompactionEnabled: true }
  ;(proc as any).getCommands = async () => ({
    commands: [
      { name: 'blackhole', description: 'Manual compact', source: 'extension' },
      { name: 'review', description: 'Review template', source: 'prompt' }
    ]
  })
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: agentDir,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    clientFeatures: { ...NO_CLIENT_FEATURES, booleanConfigOptions: opts.booleanConfigOptions }
  })

  const agent = new PiAcpAgent(asAgentConn(conn))
  await agent.initialize({
    protocolVersion: 1,
    clientCapabilities: opts.booleanConfigOptions ? { session: { configOptions: { boolean: {} } } } : {}
  } as any)
  const sessions = new FakeSessions(session)
  ;(agent as any).sessions = sessions

  const cleanup = () => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldDir
    rmSync(agentDir, { recursive: true, force: true })
  }
  return { agent, conn, proc, session, sessions, agentDir, cleanup }
}

const invalidParams = (pattern: RegExp) => (err: { code?: number; data?: unknown }) =>
  err.code === -32602 && pattern.test(String(err.data))

const toggles = (configOptions: any[] | null | undefined) =>
  (configOptions ?? []).filter(o => o.type === 'boolean').map(o => [o.id, o.currentValue])

test('initialize: advertises session/resume', async () => {
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const res = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any)
  assert.deepEqual(res.agentCapabilities?.sessionCapabilities?.resume, {})
})

test('resumeSession: reuses the live session without replaying history', async t => {
  const { agent, conn, sessions, agentDir, cleanup } = await setup({ booleanConfigOptions: false })
  t.after(cleanup)

  const res = await agent.resumeSession({ sessionId: 's1', cwd: agentDir })
  await settle()
  await settle()

  assert.deepEqual(sessions.closed, [])
  assert.equal(res.modes?.currentModeId, 'medium')
  assert.deepEqual(
    res.configOptions?.map(o => o.id),
    ['model', 'thought_level']
  )
  const kinds = conn.updates.map(u => (u.update as any).sessionUpdate)
  assert.ok(!kinds.includes('user_message_chunk') && !kinds.includes('agent_message_chunk'))

  // Follow-ups after the response list extension commands too.
  const commands = conn.updates.map(u => u.update as any).find(u => u.sessionUpdate === 'available_commands_update')
  const names = commands.availableCommands.map((c: { name: string }) => c.name)
  assert.ok(names.includes('blackhole'))
  assert.ok(names.includes('review'))
})

test('resumeSession: rejects a relative cwd', async t => {
  const { agent, cleanup } = await setup({ booleanConfigOptions: false })
  t.after(cleanup)
  await assert.rejects(agent.resumeSession({ sessionId: 's1', cwd: 'relative' }), invalidParams(/absolute/))
})

test('toggles: offered with current values only to clients that support boolean options', async t => {
  const without = await setup({ booleanConfigOptions: false })
  t.after(without.cleanup)
  assert.deepEqual(
    toggles((await without.agent.resumeSession({ sessionId: 's1', cwd: without.agentDir })).configOptions),
    []
  )

  const withToggles = await setup({ booleanConfigOptions: true, retryEnabled: false })
  t.after(withToggles.cleanup)
  const res = await withToggles.agent.resumeSession({ sessionId: 's1', cwd: withToggles.agentDir })
  assert.deepEqual(toggles(res.configOptions), [
    ['auto_compaction', true],
    ['auto_retry', false]
  ])
})

test('toggles: setting them calls pi and reports the new values', async t => {
  const { agent, proc, cleanup } = await setup({ booleanConfigOptions: true })
  t.after(cleanup)

  let res = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'auto_retry',
    type: 'boolean',
    value: false
  })
  assert.deepEqual(proc.autoRetryCalls, [false])
  assert.deepEqual(toggles(res.configOptions), [
    ['auto_compaction', true],
    ['auto_retry', false]
  ])

  proc.state = { ...proc.state, autoCompactionEnabled: false }
  res = await agent.setSessionConfigOption({
    sessionId: 's1',
    configId: 'auto_compaction',
    type: 'boolean',
    value: false
  })
  assert.deepEqual(proc.autoCompactionCalls, [false])
  assert.deepEqual(toggles(res.configOptions), [
    ['auto_compaction', false],
    ['auto_retry', false]
  ])

  await assert.rejects(
    agent.setSessionConfigOption({ sessionId: 's1', configId: 'auto_retry', value: 'yes' }),
    invalidParams(/Expected boolean/)
  )
  await assert.rejects(
    agent.setSessionConfigOption({ sessionId: 's1', configId: 'model', type: 'boolean', value: true }),
    invalidParams(/Expected string/)
  )
})

test('loadSession: replays the last todo list as the plan', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-plan-load-'))
  const sessionsDir = join(root, 'sessions', '--tmp--project--')
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(
    join(sessionsDir, '0000_cccccccccccccccccccccccccccccccc.jsonl'),
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'sess-p',
      timestamp: '2026-02-11T00:00:00.000Z',
      cwd: '/tmp/project'
    }) + '\n'
  )
  const todoResult = (titles: string[]) => ({
    role: 'toolResult',
    toolCallId: `t-${titles.length}`,
    toolName: 'manage_todo_list',
    content: [{ type: 'text', text: 'ok' }],
    details: { operation: 'write', todos: titles.map((title, i) => ({ id: i + 1, title, status: 'not-started' })) }
  })
  const messages = [todoResult(['Old']), todoResult(['New A', 'New B'])]

  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () => {
    const proc = new FakePiRpcProcess()
    proc.state = { thinkingLevel: 'medium' }
    ;(proc as any).getMessages = async () => ({ messages })
    return proc
  }
  t.after(() => {
    PiRpcProcess.spawn = originalSpawn
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  })

  const conn = new FakeAgentSideConnection()
  const agent = new PiAcpAgent(asAgentConn(conn))
  await agent.initialize({ protocolVersion: 1, clientCapabilities: { plan: {} } } as any)
  await agent.loadSession({ sessionId: 'sess-p', cwd: '/tmp/project', mcpServers: [] })

  const plans = conn.updates.map(u => u.update as any).filter(u => u.sessionUpdate === 'plan_update')
  assert.equal(plans.length, 1)
  assert.deepEqual(
    plans[0].plan.entries.map((e: { content: string }) => e.content),
    ['New A', 'New B']
  )
})

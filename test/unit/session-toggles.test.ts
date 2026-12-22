import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { NO_CLIENT_FEATURES } from '../../src/acp/client-features.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

class TogglesPiRpcProcess extends FakePiRpcProcess {
  piState: Record<string, unknown> = {}
  autoRetryEnabled: boolean | null = null
  readonly autoCompactionCalls: boolean[] = []
  readonly autoRetryCalls: boolean[] = []

  override async getState() {
    return this.piState
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    this.autoCompactionCalls.push(enabled)
  }

  async setAutoRetry(enabled: boolean): Promise<void> {
    this.autoRetryCalls.push(enabled)
    this.autoRetryEnabled = enabled
  }
}

class FakeSessions {
  constructor(private readonly session: PiAcpSession) {}
  maybeGet(sessionId: string) {
    return sessionId === this.session.sessionId ? this.session : undefined
  }
}

async function setup(opts: { booleanConfigOptions: boolean; retryEnabled?: boolean }) {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-acp-toggles-'))
  if (opts.retryEnabled !== undefined) {
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ retry: { enabled: opts.retryEnabled } }))
  }
  const oldDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir

  const conn = new FakeAgentSideConnection()
  const proc = new TogglesPiRpcProcess()
  proc.piState = {
    thinkingLevel: 'medium',
    model: { provider: 'test', id: 'model' },
    autoCompactionEnabled: true
  }
  ;(proc as any).setThinkingLevel = async () => {}
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: agentDir,
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    clientFeatures: {
      ...NO_CLIENT_FEATURES,
      booleanConfigOptions: opts.booleanConfigOptions
    }
  })

  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = new FakeSessions(session)

  const cleanup = () => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldDir
    rmSync(agentDir, { recursive: true, force: true })
  }
  const configOptions = async () =>
    (
      await agent.setSessionConfigOption({
        sessionId: 's1',
        configId: 'thought_level',
        value: 'medium'
      })
    ).configOptions
  return { agent, conn, proc, configOptions, cleanup }
}

const invalidParams = (pattern: RegExp) => (err: { code?: number; data?: unknown }) =>
  err.code === -32602 && pattern.test(String(err.data))

const toggles = (configOptions: any[] | null | undefined) =>
  (configOptions ?? []).filter(o => o.type === 'boolean').map(o => [o.id, o.currentValue])

test('toggles: offered with current values only to clients that support boolean options', async t => {
  const without = await setup({ booleanConfigOptions: false })
  t.after(without.cleanup)
  assert.deepEqual(toggles(await without.configOptions()), [])

  const withToggles = await setup({
    booleanConfigOptions: true,
    retryEnabled: false
  })
  t.after(withToggles.cleanup)
  assert.deepEqual(toggles(await withToggles.configOptions()), [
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

  proc.piState = { ...proc.piState, autoCompactionEnabled: false }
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
    agent.setSessionConfigOption({
      sessionId: 's1',
      configId: 'auto_retry',
      value: 'yes'
    }),
    invalidParams(/Expected boolean/)
  )
  await assert.rejects(
    agent.setSessionConfigOption({
      sessionId: 's1',
      configId: 'model',
      type: 'boolean',
      value: true
    }),
    invalidParams(/Expected string/)
  )
})

test('/autocompact: updates the toggles when they are shown', async t => {
  const { agent, conn, proc, cleanup } = await setup({
    booleanConfigOptions: true
  })
  t.after(cleanup)
  proc.piState = { ...proc.piState, autoCompactionEnabled: false }

  await agent.prompt({
    sessionId: 's1',
    prompt: [{ type: 'text', text: '/autocompact off' }]
  })

  const update = conn.updates.map(u => u.update as any).find(u => u.sessionUpdate === 'config_option_update')
  assert.deepEqual(toggles(update?.configOptions), [
    ['auto_compaction', false],
    ['auto_retry', true]
  ])
})

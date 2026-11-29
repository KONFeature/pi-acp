import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiAcpSession } from '../../src/acp/session.js'
import { NO_CLIENT_FEATURES } from '../../src/acp/client.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

class ExitingPiRpcProcess extends FakePiRpcProcess {
  private exitHandlers: Array<(error: Error) => void> = []
  onExit(handler: (error: Error) => void) {
    this.exitHandlers.push(handler)
    return () => {}
  }
  exit() {
    for (const handler of this.exitHandlers) handler(new Error('pi process exited (code=1, signal=null)'))
  }
}

function makeSession(compaction: boolean) {
  const conn = new FakeAgentSideConnection()
  const proc = new ExitingPiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    clientFeatures: compaction ? { ...NO_CLIENT_FEATURES, compaction: true } : undefined
  })
  return { conn, proc, session }
}

const tick = () => new Promise(r => setTimeout(r, 0))

const updatesOf = (conn: FakeAgentSideConnection, kind: string) =>
  conn.updates.map(u => u.update as any).filter(u => u.sessionUpdate === kind)

const SUCCESS_RESULT = {
  summary: 'Short summary',
  firstKeptEntryId: 'e1',
  tokensBefore: 9000,
  estimatedTokensAfter: 1200
}

test('compaction (capable): start then successful end patch the same entry', async () => {
  const { conn, proc } = makeSession(true)

  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.emit({ type: 'compaction_end', reason: 'threshold', result: SUCCESS_RESULT, aborted: false, willRetry: false })
  await tick()

  const updates = updatesOf(conn, 'compaction_update')
  assert.equal(updates.length, 2)
  assert.equal(updates[0].status, 'in_progress')
  assert.equal(updates[1].compactionId, updates[0].compactionId)
  assert.equal(updates[1].status, 'completed')
  assert.deepEqual(updates[1].summary, [{ type: 'text', text: 'Short summary' }])
  assert.deepEqual(updates[1]._meta, { piAcp: { tokensBefore: 9000, estimatedTokensAfter: 1200 } })
  assert.equal(updatesOf(conn, 'agent_message_chunk').length, 0)
})

test('compaction (capable): each compaction gets a new id', async () => {
  const { conn, proc } = makeSession(true)

  for (let i = 0; i < 2; i++) {
    proc.emit({ type: 'compaction_start', reason: 'threshold' })
    proc.emit({ type: 'compaction_end', reason: 'threshold', result: SUCCESS_RESULT, aborted: false, willRetry: false })
  }
  await tick()

  const ids = new Set(updatesOf(conn, 'compaction_update').map(u => u.compactionId))
  assert.equal(ids.size, 2)
})

test('compaction (capable): aborted end is cancelled', async () => {
  const { conn, proc } = makeSession(true)

  proc.emit({ type: 'compaction_start', reason: 'manual' })
  proc.emit({ type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false })
  await tick()

  const updates = updatesOf(conn, 'compaction_update')
  assert.deepEqual(
    updates.map(u => u.status),
    ['in_progress', 'cancelled']
  )
})

test('compaction (capable): failed end carries the error', async () => {
  const { conn, proc } = makeSession(true)

  proc.emit({ type: 'compaction_start', reason: 'overflow' })
  proc.emit({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'boom' })
  await tick()

  const last = updatesOf(conn, 'compaction_update').at(-1)
  assert.equal(last.status, 'failed')
  assert.equal(last.error, 'boom')
})

test('compaction (capable): end without start creates the entry with the terminal status', async () => {
  const { conn, proc } = makeSession(true)

  proc.emit({ type: 'compaction_end', reason: 'threshold', result: SUCCESS_RESULT, aborted: false, willRetry: false })
  await tick()

  const updates = updatesOf(conn, 'compaction_update')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].status, 'completed')
  assert.ok(updates[0].compactionId)
})

test('compaction (capable): legacy auto_compaction_* names are mapped too', async () => {
  const { conn, proc } = makeSession(true)

  proc.emit({ type: 'auto_compaction_start' })
  proc.emit({ type: 'auto_compaction_end', result: SUCCESS_RESULT, aborted: false, willRetry: false })
  await tick()

  assert.deepEqual(
    updatesOf(conn, 'compaction_update').map(u => u.status),
    ['in_progress', 'completed']
  )
})

test('compaction (capable): a failed automatic compaction closes its entry and fails the turn', async () => {
  const { conn, proc, session } = makeSession(true)

  const failed = assert.rejects(session.prompt('one'), /Summary failed/)
  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.emit({
    type: 'compaction_end',
    reason: 'threshold',
    result: null,
    aborted: false,
    errorMessage: 'Summary failed'
  })
  proc.emit({ type: 'agent_settled' })
  await failed

  assert.deepEqual(
    updatesOf(conn, 'compaction_update').map(u => [u.status, u.error]),
    [
      ['in_progress', undefined],
      ['failed', 'Summary failed']
    ]
  )
  assert.equal(updatesOf(conn, 'agent_message_chunk').length, 0)
})

test('compaction (capable): a new start cancels a dangling in-progress entry', async () => {
  const { conn, proc } = makeSession(true)

  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.emit({ type: 'compaction_start', reason: 'manual' })
  await tick()

  const [first, cancelled, second] = updatesOf(conn, 'compaction_update')
  assert.equal(first.status, 'in_progress')
  assert.deepEqual(cancelled, {
    sessionUpdate: 'compaction_update',
    compactionId: first.compactionId,
    status: 'cancelled'
  })
  assert.equal(second.status, 'in_progress')
  assert.notEqual(second.compactionId, first.compactionId)
})

test('compaction (capable): pi exiting mid-compaction cancels the entry', async () => {
  const { conn, proc } = makeSession(true)

  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.exit()
  await tick()

  assert.deepEqual(
    updatesOf(conn, 'compaction_update').map(u => u.status),
    ['in_progress', 'cancelled']
  )
})

test('compaction (fallback): new event names produce text', async () => {
  const { conn, proc } = makeSession(false)

  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  proc.emit({ type: 'compaction_end', reason: 'threshold', result: SUCCESS_RESULT, aborted: false, willRetry: false })
  await tick()

  assert.equal(updatesOf(conn, 'compaction_update').length, 0)
  assert.deepEqual(
    updatesOf(conn, 'agent_message_chunk').map(u => u.content.text),
    [
      'Context nearing limit, running automatic compaction...',
      'Automatic compaction finished; context was summarized to continue the session.'
    ]
  )
})

test('compaction (fallback): failed and aborted ends do not claim success', async () => {
  const { conn, proc } = makeSession(false)

  proc.emit({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false, errorMessage: 'boom' })
  proc.emit({ type: 'compaction_end', reason: 'threshold', aborted: true, willRetry: false })
  await tick()

  assert.equal(updatesOf(conn, 'agent_message_chunk').length, 0)
})

test('compaction (fallback): legacy auto_compaction_* names keep their text', async () => {
  const { conn, proc } = makeSession(false)

  proc.emit({ type: 'auto_compaction_start' })
  proc.emit({ type: 'auto_compaction_end', result: SUCCESS_RESULT, aborted: false, willRetry: false })
  await tick()

  assert.equal(updatesOf(conn, 'agent_message_chunk').length, 2)
})

test('compaction (fallback): manual compaction events are silent (handled by /compact text)', async () => {
  const { conn, proc } = makeSession(false)

  proc.emit({ type: 'compaction_start', reason: 'manual' })
  proc.emit({ type: 'compaction_end', reason: 'manual', result: SUCCESS_RESULT, aborted: false, willRetry: false })
  await tick()

  assert.equal(updatesOf(conn, 'agent_message_chunk').length, 0)
})

class FakeSessions {
  constructor(private readonly session: any) {}
  maybeGet() {
    return this.session
  }
  get() {
    return this.session
  }
}

async function runCompactCommand(compaction: boolean) {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess() as any
  proc.compact = async () => {
    proc.emit({ type: 'compaction_start', reason: 'manual' })
    proc.emit({ type: 'compaction_end', reason: 'manual', result: SUCCESS_RESULT, aborted: false, willRetry: false })
    return SUCCESS_RESULT
  }

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc,
    conn: asAgentConn(conn),
    clientFeatures: compaction ? { ...NO_CLIENT_FEATURES, compaction: true } : undefined
  })
  const agent = new PiAcpAgent(asAgentConn(conn))
  ;(agent as any).sessions = new FakeSessions(session)

  const res = await agent.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: '/compact' }] } as any)
  const updatesAtResponse = conn.updates.length
  await tick()
  return { conn, res, updatesAtResponse }
}

test('/compact (capable): produces exactly one compaction entry and no text', async () => {
  const { conn, res, updatesAtResponse } = await runCompactCommand(true)

  assert.equal(res.stopReason, 'end_turn')
  assert.equal(updatesAtResponse, conn.updates.length, 'all updates are delivered before the response')
  assert.deepEqual(
    updatesOf(conn, 'compaction_update').map(u => u.status),
    ['in_progress', 'completed']
  )
  assert.equal(updatesOf(conn, 'agent_message_chunk').length, 0)
})

test('/compact (fallback): emits the completion text once', async () => {
  const { conn, res } = await runCompactCommand(false)

  assert.equal(res.stopReason, 'end_turn')
  assert.equal(updatesOf(conn, 'compaction_update').length, 0)
  const texts = updatesOf(conn, 'agent_message_chunk').map(u => u.content.text)
  assert.equal(texts.length, 1)
  assert.equal(texts[0], 'Compaction completed.\nTokens before: 9000\n\nShort summary')
})

async function loadWithMessages(capable: boolean, messages: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const sessionsDir = join(root, 'sessions', '--tmp--project--')
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(
    join(sessionsDir, '0000_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jsonl'),
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'sess-c',
      timestamp: '2026-02-11T00:00:00.000Z',
      cwd: '/tmp/project'
    }) + '\n'
  )

  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as any).spawn = async () =>
    ({
      onEvent: () => () => {},
      getMessages: async () => ({ messages }),
      getAvailableThinkingLevels: async () => ['medium'],
      getSessionStats: async () => ({}),
      getAvailableModels: async () => ({ models: [] }),
      getState: async () => ({ thinkingLevel: 'medium' })
    }) as any

  try {
    const conn = new FakeAgentSideConnection()
    const agent = new PiAcpAgent(asAgentConn(conn))
    await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: capable ? { session: { compaction: {} } } : {}
    } as any)
    await agent.loadSession({ sessionId: 'sess-c', cwd: '/tmp/project', mcpServers: [], _meta: null } as any)
    return conn
  } finally {
    PiRpcProcess.spawn = originalSpawn
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
  }
}

const HISTORY = [
  { role: 'user', content: 'Hello' },
  { role: 'compactionSummary', summary: 'Earlier chat', tokensBefore: 5000, timestamp: 1700000000000 },
  { role: 'assistant', content: [{ type: 'text', text: 'Hi again' }] }
]

test('loadSession (capable): replays compactionSummary as a completed compaction_update in order', async () => {
  const conn = await loadWithMessages(true, HISTORY)

  const kinds = conn.updates.map(u => (u.update as any).sessionUpdate).filter(k => k !== 'usage_update')
  const compactionIndex = kinds.indexOf('compaction_update')
  assert.deepEqual(kinds.slice(compactionIndex - 1, compactionIndex + 2), [
    'user_message_chunk',
    'compaction_update',
    'agent_message_chunk'
  ])

  const [update] = updatesOf(conn, 'compaction_update')
  assert.equal(update.status, 'completed')
  assert.deepEqual(update.summary, [{ type: 'text', text: 'Earlier chat' }])
  assert.equal(update.compactionId, 'pi-compaction-1700000000000')
})

test('loadSession (fallback): ignores compactionSummary messages', async () => {
  const conn = await loadWithMessages(false, HISTORY)

  assert.equal(updatesOf(conn, 'compaction_update').length, 0)
  assert.equal(updatesOf(conn, 'agent_message_chunk').length, 1)
})

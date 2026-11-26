import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { IDLE_EVICTION_GRACE_MS, SessionManager, getMaxIdleSessions } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

const conn = new FakeAgentSideConnection()

function addSession(sessions: SessionManager, sessionId: string, lastActivityAt = 0) {
  const proc = new FakePiRpcProcess()
  proc.lastActivityAt = lastActivityAt
  const session = sessions.getOrCreate(sessionId, {
    cwd: '/tmp/project',
    mcpServers: [],
    conn: asAgentConn(conn),
    proc: proc as unknown as PiRpcProcess
  })
  // Sessions created by the test are as old as their pi activity, not as `Date.now()`.
  Reflect.set(session, 'createdAt', lastActivityAt)
  return { session, proc }
}

const later = () => Date.now() + 2 * IDLE_EVICTION_GRACE_MS

test('getMaxIdleSessions: defaults to 0 and ignores invalid values', () => {
  assert.equal(getMaxIdleSessions(undefined), 0)
  assert.equal(getMaxIdleSessions(''), 0)
  assert.equal(getMaxIdleSessions('3'), 3)
  assert.equal(getMaxIdleSessions('-1'), 0)
  assert.equal(getMaxIdleSessions('1.5'), 0)
  assert.equal(getMaxIdleSessions('many'), 0)
})

test('SessionManager: a new session does not stop sessions with a turn in flight', () => {
  const sessions = new SessionManager(0)
  const a = addSession(sessions, 'a')
  const b = addSession(sessions, 'b')
  void a.session.prompt('long task')
  void b.session.prompt('another long task')

  addSession(sessions, 'c', Date.now())
  sessions.evictIdleSessions('c', later())

  assert.equal(a.proc.disposeCount, 0)
  assert.equal(b.proc.disposeCount, 0)
  assert.ok(sessions.maybeGet('a'))
  assert.ok(sessions.maybeGet('b'))
  assert.ok(sessions.maybeGet('c'))
})

test('SessionManager: idle sessions are evicted least recently used first', () => {
  const sessions = new SessionManager(1)
  const oldest = addSession(sessions, 'oldest', 1_000)
  const recent = addSession(sessions, 'recent', 2_000)
  addSession(sessions, 'current', Date.now())

  sessions.evictIdleSessions('current', later())

  assert.equal(oldest.proc.disposeCount, 1)
  assert.equal(sessions.maybeGet('oldest'), undefined)
  assert.equal(recent.proc.disposeCount, 0)
  assert.ok(sessions.maybeGet('recent'))
  assert.ok(sessions.maybeGet('current'))
})

test('SessionManager: sessions with in-flight RPC or used recently are not evicted', () => {
  const sessions = new SessionManager(0)
  const rpc = addSession(sessions, 'rpc')
  rpc.proc.pendingRequests = true
  const fresh = addSession(sessions, 'fresh', Date.now())
  addSession(sessions, 'current', Date.now())

  sessions.evictIdleSessions('current')

  assert.equal(rpc.proc.disposeCount, 0)
  assert.equal(fresh.proc.disposeCount, 0)
})

test('SessionManager: forgets a session whose pi process exited', () => {
  const sessions = new SessionManager(0)
  const { proc } = addSession(sessions, 'a')

  proc.exit()

  assert.equal(sessions.maybeGet('a'), undefined)
})

test('PiAcpSession: a turn whose pi process dies fails instead of hanging', async () => {
  const sessions = new SessionManager(0)
  const { session, proc } = addSession(sessions, 'a')
  const turn = session.prompt('work')

  proc.exit({ code: 137, signal: null })

  await assert.rejects(turn, (err: unknown) => {
    assert.equal((err as { code?: number }).code, -32603)
    assert.match(String((err as Error).message), /exited during the turn \(code=137/)
    return true
  })
  assert.equal(session.isBusy(), false)
  await assert.rejects(session.prompt('again'), /not running/)
})

test('PiAcpSession: queued and running turns end as cancelled when a cancelled process exits', async () => {
  const sessions = new SessionManager(0)
  const { session, proc } = addSession(sessions, 'a')
  const running = session.prompt('first')
  const queued = session.prompt('second')

  await session.cancel()
  proc.exit({ code: null, signal: 'SIGTERM' })

  assert.equal(await running, 'cancelled')
  assert.equal(await queued, 'cancelled')
})

test('PiAcpAgent: session/close stops the pi process and cancels its turn', async () => {
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const sessions = new SessionManager(0)
  Reflect.set(agent, 'sessions', sessions)
  const { proc } = addSession(sessions, 'a')
  const other = addSession(sessions, 'b')

  const prompt = agent.prompt({ sessionId: 'a', prompt: [{ type: 'text', text: 'work' }] })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(await agent.closeSession({ sessionId: 'a' }), {})
  assert.equal(proc.disposeCount, 1)
  assert.equal((await prompt).stopReason, 'cancelled')
  assert.equal(sessions.maybeGet('a'), undefined)
  assert.equal(other.proc.disposeCount, 0)

  // Idempotent: closing an unknown or already closed session succeeds.
  assert.deepEqual(await agent.closeSession({ sessionId: 'a' }), {})
})

test('PiAcpAgent: advertises session/close', async () => {
  const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
  const res = await agent.initialize({ protocolVersion: 1 })
  assert.deepEqual(res.agentCapabilities?.sessionCapabilities?.close, {})
})

// Two sessions on one pi-acp connection at once: B is created and answered while A's turn
// is still running, and A still completes. Needs a configured `pi` (it calls a model).
// Run `npm run build` first.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-concurrent-'))
const child = spawn('node', ['dist/index.js'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env })

let nextId = 1
const waiting = new Map()
const text = new Map()

function request(method, params) {
  const id = nextId++
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }))
}

let buffer = ''
child.stdout.setEncoding('utf8')
child.stdout.on('data', chunk => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id !== undefined && waiting.has(msg.id)) {
      const w = waiting.get(msg.id)
      waiting.delete(msg.id)
      if (msg.error) w.reject(new Error(JSON.stringify(msg.error)))
      else w.resolve(msg.result)
    }
    const u = msg.params?.update
    if (msg.method === 'session/update' && u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      text.set(msg.params.sessionId, (text.get(msg.params.sessionId) ?? '') + u.content.text)
    }
  }
})

const log = (...args) => console.log(`[${(performance.now() / 1000).toFixed(1)}s]`, ...args)
const timeout = setTimeout(() => {
  console.error('timed out')
  child.kill('SIGKILL')
  process.exit(1)
}, 180_000)

try {
  await request('initialize', { protocolVersion: 1 })

  const a = await request('session/new', { cwd, mcpServers: [] })
  log('session A', a.sessionId)
  const promptA = request('session/prompt', {
    sessionId: a.sessionId,
    prompt: [{ type: 'text', text: 'Run `sleep 8; echo alpha` with the bash tool, then reply with only its output.' }]
  }).then(r => (log('A done', r.stopReason), r))

  await new Promise(resolve => setTimeout(resolve, 3000))
  const b = await request('session/new', { cwd, mcpServers: [] })
  log('session B', b.sessionId, '(A still running)')
  const resultB = await request('session/prompt', {
    sessionId: b.sessionId,
    prompt: [{ type: 'text', text: 'Reply with only the word beta.' }]
  })
  log('B done', resultB.stopReason)

  const resultA = await promptA
  const textA = text.get(a.sessionId) ?? ''
  const textB = text.get(b.sessionId) ?? ''

  for (const s of [a, b]) {
    await request('session/close', { sessionId: s.sessionId })
    log('closed', s.sessionId)
    await request('session/delete', { sessionId: s.sessionId })
    log('deleted', s.sessionId)
  }

  const ok =
    resultA.stopReason === 'end_turn' &&
    resultB.stopReason === 'end_turn' &&
    textA.includes('alpha') &&
    textB.toLowerCase().includes('beta')
  log(ok ? 'OK' : 'FAILED', { textA: textA.slice(-80), textB: textB.slice(-80) })
  process.exitCode = ok ? 0 : 1
} catch (err) {
  console.error(err)
  process.exitCode = 1
} finally {
  clearTimeout(timeout)
  child.kill('SIGTERM')
  rmSync(cwd, { recursive: true, force: true })
}

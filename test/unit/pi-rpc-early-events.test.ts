import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiRpcProcess, type PiRpcEvent } from '../../src/pi-rpc/process.js'

/**
 * A fake `pi --mode rpc` that, like extensions at session start, emits a notification
 * before any command, then answers commands; `prompt` reports `handled`.
 */
function writeFakePi(root: string): string {
  const launcher = join(root, 'pi')
  writeFileSync(
    launcher,
    [
      '#!/usr/bin/env node',
      "const readline = require('node:readline')",
      "const out = o => process.stdout.write(JSON.stringify(o) + '\\n')",
      "out({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'loaded' })",
      "readline.createInterface({ input: process.stdin }).on('line', line => {",
      '  const command = JSON.parse(line)',
      "  const data = command.type === 'prompt' ? { disposition: 'handled' } : {}",
      "  out({ type: 'response', id: command.id, command: command.type, success: true, data })",
      "  if (command.type === 'get_commands') out({ type: 'agent_start' })",
      '})'
    ].join('\n')
  )
  chmodSync(launcher, 0o755)
  return launcher
}

const posixOnly = { skip: process.platform === 'win32' }

test('PiRpcProcess: the first listener gets events pi sent before it subscribed', posixOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-early-'))
  const proc = await PiRpcProcess.spawn({ cwd: root, piCommand: writeFakePi(root) })
  t.after(() => {
    proc.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  const first: PiRpcEvent[] = []
  const second: PiRpcEvent[] = []
  proc.onEvent(ev => first.push(ev))
  proc.onEvent(ev => second.push(ev))

  assert.deepEqual(first, [{ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'loaded' }])
  assert.deepEqual(second, [])

  // Later events reach every listener.
  await proc.getCommands()
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(first.at(-1), { type: 'agent_start' })
  assert.deepEqual(second, [{ type: 'agent_start' }])
})

test('PiRpcProcess: prompt reports how pi took it', posixOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-disposition-'))
  const proc = await PiRpcProcess.spawn({ cwd: root, piCommand: writeFakePi(root) })
  t.after(() => {
    proc.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  assert.equal(await proc.prompt('/blackhole-memory'), 'handled')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { PiRpcProcess, type PiExitInfo } from '../../src/pi-rpc/process.js'

/** A fake `pi --mode rpc`: answers every command, and exits with code 3 on `prompt`. */
function writeFakePi(root: string): string {
  const launcher = join(root, 'pi')
  writeFileSync(
    launcher,
    [
      '#!/usr/bin/env node',
      "const readline = require('node:readline')",
      "readline.createInterface({ input: process.stdin }).on('line', line => {",
      '  const command = JSON.parse(line)',
      "  if (command.type === 'prompt') {",
      '    process.exit(3)',
      '    return',
      '  }',
      "  process.stdout.write(JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data: {} }) + '\\n')",
      '})'
    ].join('\n')
  )
  chmodSync(launcher, 0o755)
  return launcher
}

function nextExit(proc: PiRpcProcess): Promise<PiExitInfo> {
  return new Promise(resolve => proc.onExit(resolve))
}

const posixOnly = { skip: process.platform === 'win32' }

test('PiRpcProcess: reports the exit and refuses requests once pi is gone', posixOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-exit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const proc = await PiRpcProcess.spawn({ cwd: root, piCommand: writeFakePi(root) })
  const exit = nextExit(proc)

  await assert.rejects(proc.prompt('hello'), /pi process exited \(code=3/)
  assert.deepEqual(await exit, { code: 3, signal: null })
  assert.equal(proc.exited, true)
  assert.equal(proc.hasPendingRequests(), false)
  await assert.rejects(proc.getState(), /not running/)

  // A late subscriber still learns about the exit.
  assert.deepEqual(await nextExit(proc), { code: 3, signal: null })
})

test('PiRpcProcess: EPIPE on a write to a dead pi fails the request without crashing', async () => {
  // What a real pipe does when pi is gone: the write callback gets the error and the
  // stream emits 'error'. Unhandled, that 'error' event kills the adapter.
  const child: any = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.kill = () => {}
  child.stdin = new Writable({
    write(_chunk, _encoding, cb) {
      cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    }
  })
  const proc = new (PiRpcProcess as unknown as new (c: unknown) => PiRpcProcess)(child)

  await assert.rejects(proc.getState(), /EPIPE/)
  assert.equal(proc.hasPendingRequests(), false)
  await assert.rejects(proc.getState(), /not running/)
})

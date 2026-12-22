import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { Notice } from '@agentclientprotocol/sdk/unstable'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

function withOutdatedPiOnPath(): () => void {
  const bin = mkdtempSync(join(tmpdir(), 'pi-acp-update-bin-'))
  writeFileSync(join(bin, 'pi'), '#!/bin/sh\necho 1.0.0\n', 'utf-8')
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho 9.9.9\n', 'utf-8')
  chmodSync(join(bin, 'pi'), 0o755)
  chmodSync(join(bin, 'npm'), 0o755)

  const agentDir = mkdtempSync(join(tmpdir(), 'pi-acp-update-agent-'))
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ quietStartup: true }), 'utf-8')

  const prevPath = process.env.PATH
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PATH = `${bin}${delimiter}${prevPath ?? ''}`
  process.env.PI_CODING_AGENT_DIR = agentDir

  return () => {
    process.env.PATH = prevPath
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
  }
}

// The update check spawns `npm` without a shell, which can't run Windows' npm.cmd.
const skipOnWindows = {
  skip: process.platform === 'win32' && 'update check needs a POSIX npm on PATH'
}

async function newSessionWith(notices: boolean) {
  const notified: Notice[] = []
  const startupInfos: string[] = []
  const session = {
    sessionId: 's1',
    cwd: process.cwd(),
    proc: {
      async getAvailableThinkingLevels() {
        return ['medium']
      },
      async getAvailableModels() {
        return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
      },
      async getState() {
        return {
          thinkingLevel: 'medium',
          model: { provider: 'test', id: 'model' }
        }
      }
    },
    setStartupInfo(text: string) {
      startupInfos.push(text)
    },
    announce() {},
    sendNotice(notice: Notice) {
      notified.push(notice)
      return true
    }
  }

  const realSetTimeout = globalThis.setTimeout
  const scheduled: Array<() => void> = []
  ;(globalThis as any).setTimeout = (fn: () => void) => {
    scheduled.push(fn)
    return 0
  }

  try {
    const agent = new PiAcpAgent(asAgentConn(new FakeAgentSideConnection()))
    await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: notices ? { session: { notices: {} } } : {}
    })
    ;(agent as any).sessions = { create: async () => session }
    const res = await agent.newSession({ cwd: process.cwd(), mcpServers: [] })
    // Run the announce callback, but not the available-commands one (needs a real proc).
    scheduled.slice(0, -1).forEach(fn => fn())
    return { res, notified, startupInfos }
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
}

test('newSession: notice-capable clients get the update as a notice, not startup info', skipOnWindows, async () => {
  const restore = withOutdatedPiOnPath()
  try {
    const { res, notified, startupInfos } = await newSessionWith(true)

    assert.deepEqual(notified, [
      {
        severity: 'info',
        title: 'New version available: v9.9.9 (installed v1.0.0).',
        description: 'Run: npm i -g @earendil-works/pi-coding-agent'
      }
    ])
    assert.deepEqual(startupInfos, [])
    assert.equal(res._meta?.piAcp && (res._meta.piAcp as { startupInfo: unknown }).startupInfo, null)
  } finally {
    restore()
  }
})

test('newSession: other clients keep the update line in the startup info', skipOnWindows, async () => {
  const restore = withOutdatedPiOnPath()
  try {
    const { notified, startupInfos } = await newSessionWith(false)

    assert.deepEqual(notified, [])
    assert.equal(startupInfos.length, 1)
    assert.match(startupInfos[0] ?? '', /New version available: v9\.9\.9 \(installed v1\.0\.0\)/)
  } finally {
    restore()
  }
})

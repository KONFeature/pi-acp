import type { CreateElicitationRequest, CreateElicitationResponse, SessionNotification } from '@agentclientprotocol/sdk'
import type { AcpClient } from '../../src/acp/client.js'
import type { PiPromptDisposition, PiRpcEvent, PiSessionStats } from '../../src/pi-rpc/process.js'

type SessionUpdateMsg = SessionNotification

export class FakeAgentSideConnection {
  readonly updates: SessionUpdateMsg[] = []
  readonly permissionRequests: unknown[] = []
  sessionUpdateDelayMs = 0
  nextPermissionResponse: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } = {
    outcome: { outcome: 'selected', optionId: 'allow' }
  }

  async sessionUpdate(msg: SessionUpdateMsg): Promise<void> {
    if (this.sessionUpdateDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.sessionUpdateDelayMs))
    }
    this.updates.push(msg)
  }

  async requestPermission(
    params: unknown
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    this.permissionRequests.push(params)
    return this.nextPermissionResponse
  }

  readonly elicitationRequests: CreateElicitationRequest[] = []
  /** Answers elicitations; the default declines. Receives the abort signal pi-acp passes. */
  elicitationHandler: (params: CreateElicitationRequest, signal?: AbortSignal) => Promise<CreateElicitationResponse> =
    async () => ({ action: 'decline' })

  async createElicitation(params: CreateElicitationRequest, signal?: AbortSignal): Promise<CreateElicitationResponse> {
    this.elicitationRequests.push(params)
    return await this.elicitationHandler(params, signal)
  }
}

export class FakePiRpcProcess {
  private handlers: Array<(ev: PiRpcEvent) => void> = []

  // spies
  readonly prompts: Array<{ message: string; attachments: unknown[] }> = []
  readonly extensionUiResponses: unknown[] = []
  readonly steers: Array<{ message: string; images: unknown[] }> = []
  /** When set, `steer()` rejects with this error. */
  steerError: unknown = null
  abortCount = 0
  getSessionStatsCount = 0

  sessionStats: PiSessionStats = {}
  /** When set, `getSessionStats()` rejects with this error. */
  sessionStatsError: unknown = null

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.handlers.push(handler)
    return () => {
      this.handlers = this.handlers.filter(h => h !== handler)
    }
  }

  emit(ev: PiRpcEvent) {
    for (const h of this.handlers) h(ev)
  }

  /** What `prompt()` reports back, like pi's `data.disposition`. */
  promptDisposition: PiPromptDisposition | undefined = undefined

  async prompt(message: string, attachments: unknown[] = []): Promise<PiPromptDisposition | undefined> {
    this.prompts.push({ message, attachments })
    return this.promptDisposition
  }

  async steer(message: string, images: unknown[] = []): Promise<void> {
    if (this.steerError) throw this.steerError
    this.steers.push({ message, images })
  }

  async clearQueue(): Promise<void> {}

  async abort(): Promise<void> {
    this.abortCount += 1
  }

  async sendExtensionUiResponse(response: unknown): Promise<void> {
    this.extensionUiResponses.push(response)
  }

  state: Record<string, unknown> = {}

  async getState(): Promise<any> {
    return this.state
  }

  readonly autoCompactionCalls: boolean[] = []
  readonly autoRetryCalls: boolean[] = []

  async setAutoCompaction(enabled: boolean): Promise<void> {
    this.autoCompactionCalls.push(enabled)
  }

  async setAutoRetry(enabled: boolean): Promise<void> {
    this.autoRetryCalls.push(enabled)
  }

  async getAvailableModels(): Promise<any> {
    return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    return ['medium', 'high']
  }

  async getMessages(): Promise<any> {
    return { messages: [] }
  }

  async getSessionStats(): Promise<PiSessionStats> {
    this.getSessionStatsCount += 1
    if (this.sessionStatsError) throw this.sessionStatsError
    return this.sessionStats
  }
}

export function asAgentConn(conn: FakeAgentSideConnection): AcpClient {
  return conn as unknown as AcpClient
}

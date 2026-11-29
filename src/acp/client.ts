import {
  methods,
  type AgentContext,
  type ClientCapabilities,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification
} from '@agentclientprotocol/sdk'

/** Optional client features pi-acp adapts its session updates to. */
export type ClientFeatures = {
  /** `compaction_update` / `compaction_summary_chunk` (`clientCapabilities.session.compaction`). */
  compaction: boolean
  /** `notice` (`clientCapabilities.session.notices`). */
  notices: boolean
  /** Form-mode `elicitation/create` (`clientCapabilities.elicitation.form`). */
  elicitation: boolean
  /** `plan_update` / `plan_removed` (`clientCapabilities.plan`). */
  plan: boolean
  /** `type: "boolean"` config options (`clientCapabilities.session.configOptions.boolean`). */
  booleanConfigOptions: boolean
}

export const NO_CLIENT_FEATURES: ClientFeatures = {
  compaction: false,
  notices: false,
  elicitation: false,
  plan: false,
  booleanConfigOptions: false
}

export function clientFeaturesFrom(capabilities: ClientCapabilities | null | undefined): ClientFeatures {
  const session = capabilities?.session
  return {
    compaction: session?.compaction != null,
    notices: session?.notices != null,
    elicitation: capabilities?.elicitation?.form != null,
    plan: capabilities?.plan != null,
    booleanConfigOptions: session?.configOptions?.boolean != null
  }
}

/** Outbound calls pi-acp makes to the ACP client. */
export interface AcpClient {
  sessionUpdate(params: SessionNotification): Promise<void>
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  createElicitation(params: CreateElicitationRequest, signal?: AbortSignal): Promise<CreateElicitationResponse>
}

/**
 * Late-bound `AcpClient`: the agent is built before the connection exists, and the
 * connection's peer context is bound once `connect()` opens it.
 */
export class AcpClientBridge implements AcpClient {
  private context: AgentContext | null = null

  bind(context: AgentContext): void {
    this.context = context
  }

  private require(): AgentContext {
    if (!this.context) throw new Error('ACP client connection is not open')
    return this.context
  }

  async sessionUpdate(params: SessionNotification): Promise<void> {
    await this.require().notify(methods.client.session.update, params)
  }

  async requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    return await this.require().request(methods.client.session.requestPermission, params)
  }

  async createElicitation(params: CreateElicitationRequest, signal?: AbortSignal): Promise<CreateElicitationResponse> {
    return await this.require().request(methods.client.elicitation.create, params, {
      ...(signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : {})
    })
  }
}

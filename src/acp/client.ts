import {
  methods,
  type AgentContext,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification
} from '@agentclientprotocol/sdk'

/** Outbound calls pi-acp makes to the ACP client. */
export interface AcpClient {
  sessionUpdate(params: SessionNotification): Promise<void>
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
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
}

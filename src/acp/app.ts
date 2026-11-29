import { agent, methods, RequestError, type AgentApp } from '@agentclientprotocol/sdk'
import type { PiAcpAgent } from './agent.js'

/** Pre-standard steering extension (agent-client-protocol#1261). */
export const STEERING_METHOD = '_session/steering'

function objectParams(params: unknown): Record<string, unknown> {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw RequestError.invalidParams('params must be an object')
  }
  return params as Record<string, unknown>
}

/** Registers every ACP method pi-acp serves on a stable ACP v1 agent app. */
export function createPiAcpApp(piAgent: PiAcpAgent): AgentApp {
  return agent({ name: 'pi-acp' })
    .onRequest(methods.agent.initialize, ({ params }) => piAgent.initialize(params))
    .onRequest(methods.agent.authenticate, ({ params }) => piAgent.authenticate(params))
    .onRequest(methods.agent.session.new, ({ params }) => piAgent.newSession(params))
    .onRequest(methods.agent.session.load, ({ params }) => piAgent.loadSession(params))
    .onRequest(methods.agent.session.resume, ({ params }) => piAgent.resumeSession(params))
    .onRequest(methods.agent.session.list, ({ params }) => piAgent.listSessions(params))
    .onRequest(methods.agent.session.close, ({ params }) => piAgent.closeSession(params))
    .onRequest(methods.agent.session.delete, ({ params }) => piAgent.deleteSession(params))
    .onRequest(methods.agent.session.prompt, ({ params }) => piAgent.prompt(params))
    .onRequest(methods.agent.session.setMode, ({ params }) => piAgent.setSessionMode(params))
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => piAgent.setSessionConfigOption(params))
    .onRequest(STEERING_METHOD, objectParams, ({ params }) => piAgent.extMethod(STEERING_METHOD, params))
    .onNotification(methods.agent.session.cancel, ({ params }) => piAgent.cancel(params))
}

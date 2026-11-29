import { agent, methods, type AgentApp } from '@agentclientprotocol/sdk'
import type { PiAcpAgent } from './agent.js'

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
    .onNotification(methods.agent.session.cancel, ({ params }) => piAgent.cancel(params))
}

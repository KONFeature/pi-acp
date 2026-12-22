import type { ClientCapabilities } from '@agentclientprotocol/sdk/unstable'

/** Optional client features pi-acp adapts its session updates to. */
export type ClientFeatures = {
  /** `compaction_update` (`clientCapabilities.session.compaction`). */
  compaction: boolean
  /** `notice` (`clientCapabilities.session.notices`). */
  notices: boolean
  /** `plan_update` / `plan_removed` (`clientCapabilities.plan`). */
  plan: boolean
  /** `type: "boolean"` config options (`clientCapabilities.session.configOptions.boolean`). */
  booleanConfigOptions: boolean
}

export const NO_CLIENT_FEATURES: ClientFeatures = {
  compaction: false,
  notices: false,
  plan: false,
  booleanConfigOptions: false
}

export function clientFeaturesFrom(capabilities: ClientCapabilities | null | undefined): ClientFeatures {
  const session = capabilities?.session
  return {
    compaction: session?.compaction != null,
    notices: session?.notices != null,
    plan: capabilities?.plan != null,
    booleanConfigOptions: session?.configOptions?.boolean != null
  }
}

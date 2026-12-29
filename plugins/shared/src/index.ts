import {
  ClientRegistry,
  MainClient,
  Teamwork,
  type Host,
  type HostSessionRef,
} from '@compforge/teamwork'
import { createReader } from '@compforge/teamwork-adapters'

/** Each Main session shares a local reader across all its native and ACP clients. */
export function createTeamwork(host: Host, scope: HostSessionRef) {
  return new Teamwork(new ClientRegistry(), new MainClient(host, createReader()), scope)
}

export { resolveHarnesses, type PluginHarnessConfig } from './harnesses.js'
export { memberClient } from './inbox.js'
export { ModelPreferences } from './models.js'
export { leaderTools, LeaderBoards } from './leader.js'
export { messageTools } from './messages.js'

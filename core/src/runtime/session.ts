import type { Host } from './client.js'

/** One agent's context, independent of its current transport or process. */
export interface Session {
  readonly id: string
  readonly harness: string
}

export interface HostSession extends Session {
  readonly host: Host
}

/** Private resumption metadata. The opaque backend key also namespaces older persisted IDs. */
export interface SessionRef extends Session {
  backend: string
  harnessType?: string
  fingerprint?: string
  models?: string[]
  cwd?: string
}

import type { Host } from './client.js'

export interface ContextSample {
  readonly time: number
  readonly used: number
  readonly window?: number
}

export interface GetSessionOptions {
  /** Defaults to title only. An explicit selection loads just those fields. */
  include?: { title?: boolean; contextUsage?: boolean }
  /** Inclusive lower bound for context samples, in Unix milliseconds. */
  since?: number
  signal?: AbortSignal
}

/** One agent's context, independent of its current transport or process. */
export interface Session {
  readonly id: string
  readonly harness: string
  readonly title?: string
  readonly contextUsage?: readonly ContextSample[]
}

export interface HostSession extends Session {
  readonly host: Host
}

/** Private lookup and resumption metadata. Never project the whole reference into a Session. */
export interface SessionRef {
  readonly id: string
  readonly harness: string
  backend: string
  parentSessionId?: string
  /** Opaque identifier for a locally configured session directory. */
  homeId?: string
  harnessType: string
  fingerprint?: string
  models?: string[]
  cwd?: string
}

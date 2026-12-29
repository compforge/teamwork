import type { SessionRef } from '../runtime/session.js'
import type { MemberActivity, MemberStatus, MemberBinding, MemberCondition } from '../runtime/member.js'
import type { Message } from '../board/message.js'
import { createHash } from 'node:crypto'
import type { RoleConfig, Playbook } from '../loader/index.js'

export interface MessageTrigger {
  kind: 'direct' | 'subscription'
  postId: string
  by: string
  topic?: string
}
export type Trigger =
  | MessageTrigger
  | { kind: 'heartbeat' | 'notice'; postIds: string[] }
  | { kind: 'system'; source: string; systemId: string; postIds: readonly string[]; reminder: boolean }

export interface Participant extends RoleConfig {
  id: string
  name?: string
  role?: string
  watch: string[]
}

export type FaultReason = 'disconnected' | 'stalled' | 'shutdown-failed'

export type Observation =
  | {
      type: 'playbook.opened'
      playbook: string
      specHash: string
      homeId?: string
      files?: Playbook['files']
      roles: Participant[]
      maxMembers?: number
    }
  | { type: 'board.goal_completed'; role: 'main'; goalId: string }
  | { type: 'board.goal_added'; role: 'main'; goalId: string; input?: string }
  | { type: 'board.goal_updated'; role: 'main'; goalId: string; createdAt: string; input?: string }
  | { type: 'playbook.closed'; reason: string }
  | { type: 'user.input'; input?: string }
  | {
      type: 'leader.action'
      action: 'message' | 'followup' | 'interrupt'
      role: string
    }
  | {
      type: 'board.published'
      role: string
      kind: Message['kind']
      postId: string
      topic?: string
      input?: Message
      subscribers: string[]
    }
  | {
      type: 'board.read'
      role: string
      via: 'members' | 'goals' | 'read' | 'list' | 'search'
      postIds: string[]
    }
  | {
      type: 'member.removed'
      role: string
      phase: MemberStatus['phase']
      pending: number
      force: boolean
      fault?: MemberStatus['fault']
    }
  | { type: 'member.created'; role: string; name?: string; definition: string; first?: boolean }
  | ({
      type: 'member.bound'
      role: string
      backend: string
      session?: string
      homeId?: string
    } & MemberBinding)
  | { type: 'member.released'; role: string; session: string }
  | { type: 'member.faulted'; role: string; faultId: string; reason: FaultReason }
  | { type: 'member.probed'; role: string; kind: string; condition: MemberCondition }
  | { type: 'member.reminder' | 'member.busy' | 'member.idle' | 'member.silent'; role: string }
  | { type: 'member.activity'; role: string; activity: MemberActivity }
  | { type: 'member.queued'; role: string; deliveryId: string; trigger: Trigger }
  | {
      type: 'member.delivered' | 'member.delivery_failed'
      role: string
      deliveryId: string
      method: 'run' | 'steer'
      detail?: string
    }
  | {
      type: 'member.steered'
      role: string
      deliveryId: string
      outcome: 'accepted' | 'declined' | 'unknown'
    }
  | { type: 'member.completed' | 'member.failed'; role: string; detail?: string }
  | {
      type: 'controller.triggered'
      source: string
      receivers: readonly string[]
      systemId: string
      postIds?: readonly string[]
    }
  | {
      type: 'controller.suppressed'
      source: string
      receivers: readonly string[]
      reason: string
      postIds?: readonly string[]
    }
  | { type: 'controller.failed'; source: string; reason: string }
  | {
      type: 'system_message.delivered' | 'system_message.expired'
      role: string
      source: string
      systemId: string
      deliveryId?: string
    }

export type PlaybookEvent = Observation & {
  time: string
  bindingId: string
  id: string
}

/**
 * @spec Use the first binding of each distinct member session. A session ID is local to its source.
 * @case id=shared-id,desc=two harnesses reuse one ID,expect=each binding retains its own samples
 * @link docs/observation.md#上下文使用
 */
export function observedSessions(harness: string, main: string, events: readonly PlaybookEvent[]) {
  const sessions: { ref: SessionRef; since: number; eventId?: string }[] = []
  if (!events.length) return sessions
  const first = events.find((e) => e.type === 'playbook.opened')
  sessions.push({
    ref: { id: main, harness, harnessType: harness, backend: 'host', homeId: first?.homeId },
    since: Date.parse(events[0]!.time),
  })
  const seen = new Set<string>()
  for (const e of events) {
    if (e.type !== 'member.bound' || !e.session) continue
    const ref: SessionRef = {
      id: e.session,
      harness: e.harness,
      harnessType: e.harnessType,
      backend: e.backend,
      parentSessionId: main,
      homeId: e.homeId,
    }
    const key = JSON.stringify(ref)
    if (seen.has(key)) continue
    seen.add(key)
    sessions.push({ ref, since: Date.parse(e.time), eventId: e.id })
  }
  return sessions
}

/**
 * @spec Record only the logical path and winning layer of each effective file.
 * @why Physical roots and file contents can expose private workspace data in the journal.
 * @link docs/observation.md#事件契约
 */
export function sessionOpened(playbook: Playbook, homeId?: string): Observation {
  const roles = [playbook.leader, ...playbook.roles.values()]
  const definition = roles.map(({ id, description, instructions, skills, watch, config }) => ({
    id,
    description,
    instructions,
    skills,
    watch,
    config,
  }))
  const specHash = createHash('sha256')
    .update(JSON.stringify([playbook.authority, definition]))
    .update(JSON.stringify(playbook.config))
    .digest('hex')
  return {
    type: 'playbook.opened',
    homeId,
    playbook: playbook.name,
    specHash,
    files: playbook.files.map(({ path, source, layer }) => ({ path, source, layer })),
    maxMembers: playbook.config.maxMembers,
    roles: roles.map(({ id, watch, config }) => ({
      id: id === 'leader' ? 'main' : id,
      watch,
      ...config,
    })),
  }
}

import { PlaybookSession, type SessionOptions } from './playbook-session.js'
import type { ClientRegistry, MainClient } from './client.js'
import { MemberManager } from './manager.js'
import type { Playbook } from '../loader/index.js'
import { PlaybookSessionManager } from './playbook-session-manager.js'
import type { HostSessionRef } from '../board/store.js'
import type { HostSession } from './session.js'
import type { MessageInput } from '../board/message.js'

/** Session-wide indexes share no live bindings with another Main Session.
 * @case id=namespaces,desc=two teams share role and topic names,expect=independent clients and queues
 */
export class Teamwork {
  readonly hostSession?: HostSession
  readonly sessions: PlaybookSessionManager
  readonly members = new MemberManager()
  private closing?: Promise<void>
  constructor(
    readonly clients: ClientRegistry,
    readonly main: MainClient,
    readonly scope?: HostSessionRef,
  ) {
    if (scope) this.hostSession = { id: scope.session, harness: scope.harness, host: main.host }
    this.sessions = new PlaybookSessionManager(scope)
  }
  get closed() {
    return !!this.closing
  }
  open(
    playbook: Playbook,
    options: Omit<SessionOptions, 'clients' | 'main' | 'hostSession'>,
    goal?: string,
  ) {
    if (this.closed) throw new Error('Teamwork session closed')
    const existing = this.sessions.get(playbook.name)
    if (existing) return existing
    return new PlaybookSession(
      playbook,
      goal,
      { ...options, hostSession: this.hostSession, clients: this.clients, main: this.main },
      this.scope,
      this.members,
      this.sessions,
    )
  }
  get busy() {
    return Array.from(this.sessions.values()).some((session) => session.busy)
  }
  close(reason = 'shutdown') {
    this.closing ??= Promise.all([
      this.main.close(),
      ...Array.from(this.sessions.values(), (b) => b.close(reason)),
    ]).then(() => {})
    return this.closing
  }
}

export function resolveAddress(address: string, playbook?: string) {
  if (!address.includes('/')) return { playbook, local: address }
  const [name, role, member, ...extra] = address.split('/')
  if (!name || !role || extra.length || member === '' || role.includes('@') || member?.includes('@'))
    throw new Error('Expected playbook/role or playbook/role/member')
  if (playbook && playbook !== name) throw new Error('All addresses must belong to one Board')
  const local =
    role === 'leader' && (!member || member === 'main')
      ? 'main'
      : member && member !== role
        ? role + '@' + member
        : role
  return { playbook: name, local, role, member }
}

// Keep Board-local addresses on the wire. A qualified default member must
// bypass task routing, which only applies when the caller addressed a role.
export function resolvePost(input: MessageInput, playbook?: string) {
  const receivers = input.receivers?.map((address) => {
    const target = resolveAddress(address, playbook)
    playbook = target.playbook
    if (target.member && target.member === target.role) return target.role + '@' + target.member
    return target.local
  })
  return { playbook, input: { ...input, receivers } }
}

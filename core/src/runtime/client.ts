import type { GetSessionOptions, Session, SessionRef } from './session.js'
import type { FaultReason } from '../observation/events.js'
import type { Member, MemberActivity } from './member.js'

export interface ClientInput {
  readonly playbook: string
  readonly heartbeat: boolean
  /** Aborted when a buffered idle notice no longer describes this Board. */
  readonly idleSignal?: AbortSignal
  readonly deliveryId: string
  readonly postId?: string
  readonly task?: string
  readonly input: string
  readonly signal: AbortSignal
}

// Reject with this error only if the backend might still be working on the input.
export class ExecutionUnconfirmed extends Error {
  constructor(readonly reason: FaultReason) {
    super(
      reason +
        '. Execution may still be active. Verify it has stopped and check side effects before starting new work after reopening the session.',
    )
  }
}

export interface MemberObserver {
  onBusy(input: ClientInput): void
  onActivity(kind: MemberActivity['kind'], name?: string): void
  onIdle(): void
  onResult(result: string): void
  onError(error: unknown): void
  onSteer(input: ClientInput): (outcome: 'accepted' | 'declined' | 'unknown') => void
}

export interface ProbeResult {
  status: 'True' | 'False' | 'Unknown'
  reason: string
  message?: string
}

export interface Probe {
  readonly kind: string
  probe(signal: AbortSignal): Promise<ProbeResult>
}

export interface HarnessInput extends ClientInput {
  ready(): void
  activity: MemberObserver['onActivity']
}

/** A member run resolves with its result. Main only acknowledges delivery to the host. */
export interface Harness<Input extends ClientInput = HarnessInput, Result = string> {
  readonly probes?: readonly Probe[]
  run(input: Input): Promise<Result>
  steer?(text: string): Promise<boolean>
  close(): Promise<void>
}

export type Host = Harness<ClientInput, void>

/** @spec Admission transfers responsibility for one input. Plugins report busy until their own inbox drains.
 * @link docs/harness.md#client-契约
 */
export interface Runner {
  run(input: ClientInput): Promise<void>
  steer(input: ClientInput): Promise<void>
  close(): Promise<void>
}

/**
 * @spec Read a session without admitting work, resuming a member or starting a host.
 * @link docs/harness.md#reader
 */
export interface Reader {
  getSession(ref: SessionRef, opts?: GetSessionOptions): Promise<Session>
}

export interface Client extends Runner, Reader {
  readonly probes?: readonly Probe[]
}

/** @spec Serialize admission to the existing Main Session across all its Boards.
 * @case id=shared-main,desc=one Board closes during another delivery,expect=skip cancelled input and preserve the session
 * @link docs/harness.md#mainclient-与宿主通知
 */
export class MainClient implements Client {
  private tail = Promise.resolve()
  constructor(
    readonly host: Host,
    readonly reader: Reader,
  ) {}

  getSession(ref: SessionRef, opts?: GetSessionOptions) {
    return this.reader.getSession(ref, opts)
  }

  async run(turn: ClientInput): Promise<void> {
    const delivery = this.tail.then(() => {
      turn.signal.throwIfAborted()
      return this.host.run(turn)
    })
    this.tail = delivery.catch(() => {})
    await delivery
  }
  steer(input: ClientInput) {
    return this.run(input)
  }
  async close() {
    await this.host.close()
  }
}

export type ClientFactory = (member: Member, observer: MemberObserver, signal: AbortSignal) => Client

/** @spec Bind client factories by qualified role identity in one Main Session. Named members of a role share a factory, never a client.
 * @link docs/harness.md#clientregistry
 */
export class ClientRegistry {
  private readonly byRole = new Map<string, ClientFactory>()

  constructor(private readonly native?: ClientFactory) {}

  register(roleId: string, factory: ClientFactory) {
    this.byRole.set(roleId, factory)
  }

  create(member: Member, observer: MemberObserver, signal: AbortSignal): Client {
    const factory = this.byRole.get(member.spec.role.identity) ?? this.native
    if (!factory) throw new Error('No client for ' + member.spec.role.identity)
    return factory(member, observer, signal)
  }
}

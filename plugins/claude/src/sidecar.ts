import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import {
  ClientRegistry,
  MainClient,
  Teamwork,
  ExecutionUnconfirmed,
  discover,
  guidance,
  journal,
  listBoards,
  type Harness,
  type HarnessInput,
  type Seat,
} from '@compforge/teamwork'
import {
  LeaderBoards,
  leaderTools,
  memberClient,
  messageTools,
  resolveHarnesses,
} from '@compforge/teamwork-shared'
import { installedAdapters, registerAcpClients } from '@compforge/teamwork-acp'

// One private stdio channel per Claude session. Both ends can issue requests while a
// member is running, including tool calls from the very first subagent turn.
const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
let serial = 0
function send(message: object) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}
function request(method: string, params: object) {
  const id = ++serial
  const reply = Promise.withResolvers<unknown>()
  pending.set(id, reply)
  send({ id, method, params })
  return reply.promise
}

const session = process.argv[2]
if (!session) throw new Error('Missing Claude session ID')
const cwd = process.cwd()
const history = journal('claude', session)
const stop = new AbortController()
const active = new Map<string, ClaudeHarness>()
const team = new Teamwork(
  new ClientRegistry(),
  new MainClient({
    async run({ playbook, input, signal, idleSignal, heartbeat }) {
      signal.throwIfAborted()
      const live = team.sessions.get(playbook)
      if (!live || idleSignal?.aborted || (heartbeat && !live.mainReminderDue)) return
      await request('notify', { text: 'Teamwork [' + playbook + '] ' + input })
    },
    async close() {},
  }),
  { harness: 'claude', session },
)

function instructions(seat: Seat) {
  const skills = seat.run.role(seat.id).skills
  return guidance(
    seat,
    skills.length
      ? 'Check your skill catalog for ' + skills.join(', ') + '. Report unavailable skills.'
      : '',
  )
}

class ClaudeHarness implements Harness {
  private readonly key = randomUUID()
  private agentId?: string
  private current?: HarnessInput
  constructor(readonly seat: Seat) {}
  // First-turn tools can arrive before agent.spawn returns the agent ID.
  bind(agentId: string, model?: string) {
    const { run, id, signal } = this.seat
    signal?.throwIfAborted()
    if (!this.current || !agentId || (this.agentId && this.agentId !== agentId))
      throw new Error('Inactive Claude member')
    if (!this.agentId) {
      if (!run.canBindSession(id, 'claude', agentId))
        throw new Error('Agent already belongs to another member')
      this.agentId = agentId
      run.bound(id, 'claude', agentId, model ?? run.role(id).config.models?.[0])
    }
    return this.current
  }
  tool(agentId: string, name: string, input: unknown) {
    const turn = this.bind(agentId)
    const tool = messageTools.find((t) => t.name === name && name !== 'write_goal')
    if (!tool) throw new Error('Leader only')
    turn.activity('tool', name)
    return tool.call(this.seat, input)
  }
  async run(turn: HarnessInput) {
    const { run, id } = this.seat
    turn.signal.throwIfAborted()
    const params = this.agentId
      ? { agentId: this.agentId, text: turn.input }
      : {
          text: run.newSessionPrompt(id, turn.input),
          description: run.playbook.name + '/' + id,
          prompt:
            instructions(this.seat) +
            '\nUse local Board addresses. Omit playbook from every tool input. Report results to main.',
          model: run.role(id).config.models?.[0],
        }
    active.set(this.key, this)
    this.current = turn
    try {
      const result = (await request('execute', { key: this.key, ...params })) as
        { answer: string } | { denied: string }
      if ('denied' in result) throw new Error(result.denied)
      if (!this.agentId) throw new ExecutionUnconfirmed('disconnected')
      return result.answer
    } finally {
      this.current = undefined
      active.delete(this.key)
    }
  }
  async close() {
    active.delete(this.key)
    if (!stop.signal.aborted) await request('release', { key: this.key })
  }
}

const boards = new LeaderBoards(
  team,
  cwd,
  async (pb, signal) => {
    const harnesses = await resolveHarnesses(pb, 'claude', { adapters: installedAdapters })
    signal.throwIfAborted()
    const run = team.open(pb, {
      cwd,
      harnesses,
      observe: history.record,
      log: (event, detail) => console.error('Teamwork', pb.name, event, detail),
    })
    for (const role of pb.roles.values()) {
      if (harnesses.get(role.id)?.native)
        team.clients.register(role.identity, ({ metadata: { id } }, observer, signal) =>
          memberClient(observer, new ClaudeHarness({ run, id, signal })),
        )
    }
    registerAcpClients(
      team.clients,
      harnesses,
      run,
      (error) => console.error('Teamwork ACP', error),
      (turn, execute) => execute(cwd, turn.signal),
    )
    return run
  },
  (run) =>
    instructions({ run, id: 'main' }) +
    '\nEnd the turn when blocked on members. Claude Code receives Teamwork updates automatically.',
)

type Params = { model?: string; key?: string; agentId?: string; name: string; input: unknown }
async function handle(method: string, { key, agentId, name, input, model }: Params) {
  stop.signal.throwIfAborted()
  if (agentId !== undefined || key !== undefined) {
    const harness = key && active.get(key)
    if (!agentId || !harness) throw new Error('Unknown Claude member')
    if (method === 'bind') {
      harness.bind(agentId, model)
      return true
    }
    if (method === 'tool') return harness.tool(agentId, name, input)
  }
  if (method !== 'tool') throw new Error('Unknown Teamwork request')
  if (name === 'playbook_list')
    return { ...(await discover(cwd)), boards: listBoards('claude', session!).map((b) => b.playbook) }
  if (!leaderTools.some((t) => t.name === name)) throw new Error('Unknown Leader tool')
  return boards.call(name, input, stop.signal)
}

const lines = createInterface({ input: process.stdin })
for await (const line of lines) {
  const { id, method, params, result, error } = JSON.parse(line)
  if (method) {
    void handle(method, params).then(
      (result) => send({ id, result }),
      (e) => send({ id, error: { code: -32000, message: String(e) } }),
    )
  } else {
    const reply = pending.get(id)
    pending.delete(id)
    if (error) {
      console.error('Teamwork Claude request failed', id, error.message)
      reply?.reject(new ExecutionUnconfirmed('disconnected'))
    } else reply?.resolve(result)
  }
}
stop.abort()
for (const reply of pending.values()) reply.reject(new Error('Claude Code disconnected'))
await team.close()
await history.flush()

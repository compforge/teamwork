// Initialize Zod before the bundled MCP SDK evaluates its schemas.
import { z } from 'zod'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import {
  ExecutionUnconfirmed,
  PlaybookSession,
  journal,
  listBoards,
  discover,
  guidance,
  codexHome,
  type Teamwork,
  type Role,
  type Playbook,
} from '@compforge/teamwork'
import { registerAcpClients, installedAdapters, diagnostic, output } from '@compforge/teamwork-acp'
import {
  createTeamwork,
  resolveHarnesses,
  memberClient,
  leaderTools,
  LeaderBoards,
} from '@compforge/teamwork-shared'
import { CodexHost } from './main.js'
import { CodexHarness } from './harness.js'
import { observeLeader } from './observe.js'

const server = new McpServer({ name: 'teamwork-leader', version: '0.30.0' })
const leaders = new Map<string, LeaderSession>()
let stopping = false

// One MCP server may see multiple conversations. Identity comes from Codex, never tool arguments.
function thread(ctx: ServerContext) {
  const id = ctx.mcpReq._meta?.threadId
  if (typeof id !== 'string' || !id) throw new Error('Teamwork requires Codex MCP threadId metadata')
  return id
}

function active(ctx: ServerContext) {
  const seat = leaders.get(thread(ctx))
  if (!seat) throw new Error('No Teamwork session for this thread. Pass cwd to a Board tool.')
  return seat
}

function skills(role: Role) {
  return role.skills.length
    ? 'Check your own skill catalog for ' + role.skills.join(', ') + '. Report unavailable skills.'
    : ''
}

const readInstructions =
  'Read the full instructions before choosing tasks or roles. If clipped, display the decoded instructions field alone in consecutive chunks from the saved result.'

class LeaderSession {
  readonly team: Teamwork
  readonly host: CodexHost
  readonly boards: LeaderBoards
  private hooks?: Promise<(() => void) | undefined>
  private readonly history: ReturnType<typeof journal>
  constructor(
    readonly id: string,
    readonly cwd: string,
  ) {
    this.history = journal('codex', id)
    this.host = new CodexHost((name) => !!this.team.sessions.get(name)?.mainReminderDue)
    this.team = createTeamwork(this.host, {
      harness: 'codex',
      session: id,
    })
    this.boards = new LeaderBoards(
      this.team,
      cwd,
      (pb, signal) => this.open(pb, signal),
      (run) => this.instructions(run),
    )
  }
  private async open(playbook: Playbook, signal: AbortSignal) {
    const harnesses = await resolveHarnesses(playbook, 'codex', {
      adapters: installedAdapters,
      nativeEnv: true,
    })
    const name = playbook.name
    signal.throwIfAborted()
    const run = this.team.open(playbook, {
      cwd: this.cwd,
      harnesses,
      homeId: codexHome().id,
      observe: this.history.record,
      log(event, detail) {
        console.error('Teamwork', name, event, detail)
      },
    })
    for (const role of playbook.roles.values()) {
      const harness = harnesses.get(role.id)
      if (harness?.native)
        this.team.clients.register(role.identity, ({ metadata: { id } }, observer, signal) =>
          memberClient(
            observer,
            new CodexHarness({ run, id, signal }, this.cwd, harness.env),
            this.team.main.reader,
          ),
        )
    }
    registerAcpClients(
      this.team,
      harnesses,
      run,
      (error) => console.error('Teamwork ACP', error),
      async (turn, execute) => {
        try {
          return await execute(this.cwd, turn.signal)
        } catch (error) {
          if (error instanceof ExecutionUnconfirmed) throw error
          throw new Error(diagnostic(error), { cause: error })
        }
      },
    )

    this.hooks ??= observeLeader(this.id, run).catch((error) => {
      console.error('Teamwork hook observation unavailable', this.id, String(error))
      return undefined
    })
    await this.hooks
    console.error('Teamwork opened', name, run.bindingId, 'roles', harnesses.size)
    return run
  }

  /** @spec Recover guidance for the Leader without reopening the Board. */
  instructions(run: PlaybookSession) {
    const instructions = guidance({ run, id: 'main' }, skills(run.role('main')))
    return [
      readInstructions,
      'When only required feedback remains, call wait_updates. Process notices, reassess on timeout and verify results on idle.',
      instructions,
    ].join('\n\n')
  }

  async close(reason: string) {
    const closing = this.team.close(reason)
    const stop = await this.hooks
    stop?.()
    await closing
    await this.history.flush()
  }
}
const str = z.string().trim().min(1)
const cwd = str.refine(isAbsolute, 'Pass the absolute working directory of the current Codex project')

async function session(ctx: ServerContext, path?: string) {
  const id = thread(ctx)
  if (!path) return active(ctx)
  const directory = await realpath(path)
  if (!(await stat(directory)).isDirectory()) throw new Error('Expected a project directory')
  ctx.mcpReq.signal.throwIfAborted()
  if (stopping) throw new Error('Unavailable Leader session')
  const existing = leaders.get(id)
  if (existing && existing.cwd !== directory)
    throw new Error('Workspace changed during Teamwork session')
  if (existing) return existing
  const leader = new LeaderSession(id, directory)
  leaders.set(id, leader)
  return leader
}
server.registerTool(
  'playbook_list',
  {
    description:
      'List Playbooks for the absolute working directory and saved Board names for this Main thread.',
    inputSchema: z.object({ cwd }),
    annotations: { readOnlyHint: true },
  },
  async ({ cwd }, ctx) => {
    await session(ctx, cwd)
    return output({
      ...(await discover(cwd)),
      boards: listBoards('codex', thread(ctx)).map((b) => b.playbook),
    })
  },
)

const waitTool = {
  name: 'wait_updates',
  description:
    'Wait for updates across all teams in this Main Session. Process notices, reassess on timeout and verify results on idle. Use seconds: 0 for an immediate check.',
  inputSchema: z.strictObject({ seconds: z.number().int().min(0).max(45).optional() }),
}
for (const tool of [...leaderTools, waitTool]) {
  server.registerTool(
    tool.name,
    {
      description:
        tool.description +
        ' Leader must pass the absolute project cwd on first use or call playbook_list first. ' +
        (tool.name === 'read_members' ? readInstructions : ''),
      inputSchema: tool.inputSchema.extend({ cwd: cwd.optional() }),
    },
    async (args: Record<string, unknown> & { cwd?: string }, ctx: ServerContext) => {
      const { cwd, ...input } = args
      const leader = await session(ctx, cwd)
      if (tool === waitTool) {
        const { seconds = 45 } = waitTool.inputSchema.parse(input)
        return output(
          await leader.host.wait({ signal: ctx.mcpReq.signal, seconds, busy: () => leader.team.busy }),
        )
      }
      const result = await leader.boards.call(tool.name, input, ctx.mcpReq.signal)
      return output(result)
    },
  )
}
async function shutdown() {
  if (stopping) return
  stopping = true
  const pending = Array.from(leaders.values(), (seat) => seat.close('shutdown'))
  leaders.clear()
  await Promise.all(pending)
  await server.close()
}
process.stdin.once('end', shutdown)
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
await server.connect(new StdioServerTransport())

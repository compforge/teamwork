import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Host, ClientInput, PlaybookSession } from '@compforge/teamwork'

export class DshHost implements Host {
  constructor(
    private readonly agent: Agent,
    private readonly settling: WeakSet<Agent>,
    private readonly session: (name: string) => PlaybookSession | undefined,
  ) {}
  async run({ playbook, input, heartbeat, signal, idleSignal }: ClientInput) {
    // DSH parks steering while an empty initial step settles.
    if (this.settling.has(this.agent)) await this.agent.whenIdle()
    signal.throwIfAborted()
    const run = this.session(playbook)
    if (!run || idleSignal?.aborted || (heartbeat && !run.mainReminderDue)) return
    this.agent.steer(
      createUserMessage({
        content: [{ type: 'text', text: 'Teamwork [' + playbook + '] ' + input }],
        source: { kind: 'teamwork', bindingId: run.bindingId, heartbeat },
      }),
    )
  }
  async close() {} // The user's conversation belongs to DSH.
}

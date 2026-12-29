import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, readFileSync, cpSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { register } from '../plugin/hooks/register.js'

// The real packaged sidecar runs against an in-memory Mods host. Invoke member
// tools and complete the first turn before spawn has returned the agent ID.
test(
  'Claude isolates early member calls, pushes notices and resumes the same agent',
  { timeout: 10000 },
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'teamwork-bridge-'))
    cpSync('examples/patch-review', join(cwd, '.agents/playbooks/patch-review'), { recursive: true })
    mkdirSync(join(cwd, '.teamwork'))
    writeFileSync(
      join(cwd, '.teamwork/config.json'),
      JSON.stringify({
        harnesses: [
          {
            name: 'script',
            type: 'script',
            command: [process.execPath, resolve('plugins/acp/test/acp-fixture.mjs')],
          },
        ],
        roles: { 'patch-review/reviewer': { harness: 'script' } },
      }),
    )
    const hooks = new Map()
    register((name, fn) => hooks.set(name, fn))
    const tools = new Set(),
      notices = [],
      agents = [],
      errors = []
    let child, stream, exit
    const event = (name, e) => hooks.get(name)(host, e, () => ({ forwarded: true }))
    const call = (name, input = {}, agentId) =>
      event('tool.run', { tool: 'mcp__teamwork__' + name, ...input, agentId, tool_use_id: 'use' })
    const agentId = 'agent-1'
    const host = {
      plugin: { root: resolve('dist/claude') },
      fs: { read: (path) => readFileSync(path, 'utf8') },
      tool: {
        register: ({ name }) => {
          tools.add(name)
          return { tool: 'mcp__teamwork__' + name }
        },
      },
      prompt: { submit: ({ text }) => notices.push(text) },
      process: {
        open({ argv }) {
          child = spawn(process.execPath, argv.slice(1), {
            cwd,
            env: { PATH: process.env.PATH, HOME: cwd },
          })
          child.stderr.resume()
          exit = once(child, 'exit')
          stream = child.stdout.setEncoding('utf8')[Symbol.asyncIterator]()
          return { token: 'pipe' }
        },
        async read() {
          const { value, done } = await stream.next()
          return done ? {} : { stream: 'stdout', text: value }
        },
        send({ text }) {
          child.stdin.write(text)
        },
        async close() {
          child.stdin.end()
          await exit
        },
      },
      agent: {
        list: () => agents,
        register: ({ name }) => ({ agent: 'teamwork:' + name, dispose() {} }),
        async spawn({ subagentType }) {
          agents.push({ id: agentId, type: subagentType, spawnedBy: 'teamwork' })
          errors.push(await call('write_goal', { action: 'upsert', text: 'bad' }, agentId))
          errors.push(await call('read_members', { playbook: 'other' }, agentId))
          await call('post_message', { receivers: ['main'], content: 'member update' }, agentId)
          await event('turn.complete', {
            agentId,
            turnId: 'first',
            answer: 'first result',
            reason: 'answer',
          })
          return { agentId }
        },
      },
      session: {
        id: () => 'main-thread',
        async send({ to }) {
          assert.equal(to.agentId, agentId)
          assert.ok((await event('agent.offer', { agent: agents[0].type })).forwarded)
          await event('turn.complete', { agentId, turnId: 'first', answer: 'stale', reason: 'answer' })
          await event('turn.complete', {
            agentId,
            turnId: 'second',
            answer: 'second result',
            reason: 'answer',
          })
          return { isDelivered: true }
        },
      },
    }
    t.after(async () => {
      if (child && child.exitCode === null) {
        child.kill()
        await exit
      }
      rmSync(cwd, { recursive: true, force: true })
    })
    await event('session.start', {})
    assert.equal(tools.has('wait_updates'), false)
    assert.equal(child, undefined)
    assert.ok((await call('read_members', {}, 'foreign')).isError)
    assert.equal(child, undefined)
    const directory = await call('read_members', { playbook: 'patch-review' })
    assert.ok(JSON.parse(directory.result).roles.length)
    assert.equal(
      existsSync(join(cwd, '.teamwork/sessions/claude/main-thread/patch-review/board.sqlite')),
      false,
    )
    const post = (content) => call('post_message', { receivers: ['patch-review/developer'], content })
    const idle = async (id = 'developer') => {
      for (let i = 0; i < 300; i++) {
        const result = await call('read_members', { playbook: 'patch-review' })
        const member = JSON.parse(result.result).members.find((m) => m.id === id)
        if (member?.phase === 'idle') return member
        await sleep(15)
      }
      assert.fail('Claude member still busy')
    }
    await post('first')
    await idle()
    assert.equal(errors.length, 2)
    assert.ok(errors.every((e) => e.isError))
    assert.ok(notices.some((text) => text.includes('member update')))
    assert.ok((await call('read_goals', {}, agentId)).isError)
    const notification = (id) =>
      event('prompt.submit', {
        origin: { kind: 'task-notification' },
        text: '<task-id>' + id + '</task-id>',
      })
    assert.ok((await notification(agentId)).drop)
    assert.ok((await notification('foreign')).forwarded)
    assert.equal((await event('agent.offer', { agent: agents[0].type })).isOffered, false)
    await post('again')
    const member = await idle()
    assert.match(JSON.stringify(member), /second result/)
    assert.equal(agents.length, 1)
    const { artifactRoot } = JSON.parse((await call('read_members')).result)
    mkdirSync(artifactRoot)
    const file = join(artifactRoot, 'review.md')
    writeFileSync(file, 'draft')
    await call('post_message', {
      receivers: ['patch-review/reviewer'],
      artifacts: ['review.md'],
      kind: 'question',
      content: 'inspect',
    })
    assert.equal((await idle('reviewer')).harness, 'script')
    const result = await call('read_messages', {
      playbook: 'patch-review',
      receiver: 'main',
      kind: 'answer',
    })
    const [answer] = JSON.parse(result.result).messages
    assert.equal(answer.preview, 'checked')
    assert.deepEqual(answer.artifacts, ['review.md'])
    assert.equal(readFileSync(file, 'utf8'), 'reviewed')
    assert.ok(notices.some((text) => text.includes('"artifacts":["review.md"]')))
    assert.equal(agents.length, 1)
    await event('session.end', {})
    assert.equal(child.exitCode, 0)
  },
)

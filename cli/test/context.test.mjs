import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { constants, zstdCompressSync } from 'node:zlib'
import { codexHome } from '@compforge/teamwork'
import { createReader } from '@compforge/teamwork-adapters'
import { sessionContext } from '../dist/inspect.js'
import { contextRows, contextSeries } from '../web/views.js'

function setHome(t, key, path) {
  const previous = process.env[key]
  process.env[key] = path
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

const stamp = (n) => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString()
const binding = (session, role = 'editor', backend = 'codex-app-server', harnessType = 'codex') => ({
  id: 'bound-' + session,
  harness: backend === 'acp' ? 'remote' : 'native',
  harnessType,
  type: 'member.bound',
  time: stamp(3),
  role,
  session,
  backend,
})

test('Timeline reads only usage from recorded Codex bindings and resumes at a complete line', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'context-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const folder = join(home, 'sessions', '2026', '12', '01')
  await mkdir(folder, { recursive: true })
  const file = (id) => join(folder, 'rollout-2026-12-01T00-00-00-' + id + '.jsonl')
  const usage = (n, used, window) =>
    JSON.stringify({
      timestamp: stamp(n),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { total_tokens: used },
          total_token_usage: { total_tokens: 900000 },
          model_context_window: window,
          other: 'private',
        },
      },
    }) + '\n'
  const [main, child, other] = [randomUUID(), randomUUID(), randomUUID()]
  const events = [{ time: stamp(1) }, binding(child), binding(other, 'editor', 'acp', 'unknown')]
  setHome(t, 'CODEX_HOME', home)
  const reader = createReader(join(home, 'config.json'))
  const context = (id, events) => sessionContext(reader, 'codex', id, events)
  const partial = usage(5, 20, 400)
  await writeFile(file(main), usage(0, 50) + 'bad\n' + usage(2, 75, 400) + partial.slice(0, 50))
  await writeFile(file(child), 'x'.repeat(130000) + '\n' + usage(2, 22) + usage(4, -5) + usage(4, 35))
  await writeFile(file(other), usage(6, 60))
  const first = {
    main: [{ time: Date.parse(stamp(2)), used: 75, window: 400 }],
    ['bound-' + child]: [{ time: Date.parse(stamp(4)), used: 35, window: undefined }],
  }
  assert.deepEqual(await context(main, events), first)
  await appendFile(file(main), partial.slice(50))
  const next = await context(main, events)
  assert.deepEqual(next.main, [...first.main, { time: Date.parse(stamp(5)), used: 20, window: 400 }])
  assert.deepEqual(await context(main, events), next)
  await rename(file(other), file(child))
  assert.deepEqual(
    (await context(main, events))['bound-' + child].map((p) => p.used),
    [60],
  )
  await rm(file(child))
  assert.deepEqual(await context(main, events), { main: next.main })
})

test('Context keeps one Main trace and separates replacements and same-name members across Playbooks', () => {
  const groups = [
    {
      playbook: 'a',
      main: 'main',
      events: [binding('old'), { ...binding('old'), id: 'repeat' }, binding('new')],
    },
    {
      playbook: 'b',
      main: 'main',
      events: [binding('two', 'editor', 'claude', 'claude'), binding('empty')],
    },
  ]
  const label = (g, id) => g.playbook + '/' + id
  const samples = Object.fromEntries(
    ['main', 'bound-old', 'bound-new', 'bound-two'].map((id) => [id, [{ time: 10, used: 50 }]]),
  )
  const series = (person) =>
    contextSeries(groups, label, 'root', samples, person).map((s) => [s.name, s.session])
  assert.deepEqual(series(), [
    ['Main', 'root'],
    ['a/editor', 'old'],
    ['a/editor', 'new'],
    ['b/editor', 'two'],
  ])
  assert.deepEqual(series('a/editor'), [
    ['a/editor', 'old'],
    ['a/editor', 'new'],
  ])
  assert.deepEqual(series('b/main'), [['Main', 'root']])
  assert.deepEqual(series('dsh/empty'), [])
  assert.deepEqual(contextSeries(groups, label, 'root', undefined), [])
})

test('Context rows use only samples in range and retain separate traces when the range changes', () => {
  const groups = [{ main: 'main', events: [binding('old'), binding('new'), binding('empty', 'other')] }]
  const lines = contextSeries(groups, (_, id) => id, 'root', {
    main: [{ time: 9, used: 900 }],
    'bound-old': [
      { time: 8, used: 800 },
      { time: 10, used: 10 },
    ],
    'bound-new': [
      { time: 20, used: 20 },
      { time: 21, used: 210 },
    ],
  })
  const { rows, peak } = contextRows(lines, { from: 10, to: 20 })
  assert.deepEqual([...rows.keys()], ['editor'])
  assert.deepEqual(
    rows.get('editor').map((s) => [s.session, s.points]),
    [
      ['old', [{ time: 10, used: 10 }]],
      ['new', [{ time: 20, used: 20 }]],
    ],
  )
  assert.equal(peak, 20)
  assert.equal(contextRows(lines, { from: 11, to: 19 }).rows.size, 0)
  const restored = contextRows(lines, { from: 8, to: 21 })
  assert.deepEqual([...restored.rows.keys()], ['Main', 'editor'])
  assert.equal(restored.peak, 900)
  assert.deepEqual(
    restored.rows.get('editor').map((s) => s.points.length),
    [2, 2],
  )
})

test('Inspector resolves journal home IDs against configured Codex homes only', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'context-homes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'config.json')
  const first = join(root, 'first'),
    second = join(root, 'second')
  await writeFile(
    config,
    JSON.stringify({
      harnesses: [first, second].map((home, i) => ({
        name: 'host' + i,
        type: 'codex',
        env: { CODEX_HOME: home },
      })),
    }),
  )
  const homeId = (path) => codexHome({ CODEX_HOME: path }).id
  const main = randomUUID(),
    mainInOtherHome = randomUUID(),
    child = randomUUID(),
    unknown = randomUUID()
  for (const [home, used] of [
    [first, 111],
    [second, 222],
  ]) {
    const dir = join(home, 'sessions', '2026', '12', '01')
    await mkdir(dir, { recursive: true })
    const threads = home === second ? [main, child, unknown, mainInOtherHome] : [main, child, unknown]
    for (const id of threads)
      await writeFile(
        join(dir, 'rollout-ts-' + id + '.jsonl'),
        JSON.stringify({
          timestamp: stamp(5),
          type: 'event_msg',
          payload: { type: 'token_count', info: { last_token_usage: { total_tokens: used } } },
        }) + '\n',
      )
  }
  const events = [
    { type: 'playbook.opened', time: stamp(1), homeId: homeId(first) },
    { ...binding(child, 'editor', 'acp'), homeId: homeId(second) },
    { ...binding(unknown, 'other', 'codex-app-server'), homeId: second },
  ]
  const project = join(root, 'projects', 'demo')
  await mkdir(project, { recursive: true })
  setHome(t, 'CLAUDE_CONFIG_DIR', root)
  await writeFile(
    join(project, 'root.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: stamp(2),
      message: { usage: { input_tokens: 40, output_tokens: 2 } },
    }) + '\n',
  )
  const reader = createReader(config)
  const readContext = (id, events) =>
    sessionContext(reader, id ? 'codex' : 'claude', id ?? 'root', events)
  const context = await readContext(main, events)
  assert.equal(context.main[0].used, 111)
  assert.equal(context['bound-' + child][0].used, 222)
  assert.equal(context['bound-' + unknown], undefined)
  assert.ok(!JSON.stringify(context).includes(root))
  assert.equal((await readContext(mainInOtherHome, events)).main?.[0]?.used, 222)
  assert.deepEqual(await readContext(undefined, events), {
    main: [{ time: Date.parse(stamp(2)), used: 42 }],
    ['bound-' + child]: context['bound-' + child],
  })
})

test('Claude usage includes cached prompt tokens and keeps native subagent lookup scoped to its Main', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-context-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  setHome(t, 'CLAUDE_CONFIG_DIR', home)
  const projects = join(home, 'projects')
  const [main, other, standalone] = [randomUUID(), randomUUID(), randomUUID()]
  const child = 'a1122334455667788'
  const project = join(projects, 'project')
  const subagents = (id) => join(project, id, 'subagents')
  for (const id of [main, other]) await mkdir(subagents(id), { recursive: true })
  const usage = (n, input, extra = {}) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: stamp(n),
      message: { usage: { input_tokens: input, output_tokens: 3, ...extra }, content: 'private' },
    }) + '\n'
  await writeFile(
    join(project, main + '.jsonl'),
    usage(0, 777) +
      usage(4, 8, {
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 100,
      }) +
      usage(5, -1),
  )
  await writeFile(join(project, other + '.jsonl'), usage(4, 900))
  await writeFile(join(project, standalone + '.jsonl'), usage(4, 50))
  await writeFile(join(subagents(main), 'agent-' + child + '.jsonl'), usage(4, 30))
  await writeFile(join(subagents(other), 'agent-' + child + '.jsonl'), usage(4, 900))
  const events = [
    { time: stamp(1) },
    binding(child, 'editor', 'claude', 'claude'),
    binding(standalone, 'reviewer', 'acp', 'claude'),
  ]
  const reader = createReader(join(home, 'config.json'))
  const read = (id, events) => sessionContext(reader, id ? 'claude' : 'dsh', id ?? 'root', events)
  assert.deepEqual(await read(main, events), {
    main: [{ time: Date.parse(stamp(4)), used: 131 }],
    ['bound-' + child]: [{ time: Date.parse(stamp(4)), used: 33 }],
    ['bound-' + standalone]: [{ time: Date.parse(stamp(4)), used: 53 }],
  })
  assert.deepEqual(await read(undefined, events), {
    ['bound-' + standalone]: [{ time: Date.parse(stamp(4)), used: 53 }],
  })
})

test('DSH reads complete batches across refreshes and resolves members under another host', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-context-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const main = 'session-' + randomUUID()
  const child = randomUUID()
  const folder = (id) => join(home, 'sessions', 'project', id)
  for (const id of [main, child]) await mkdir(folder(id), { recursive: true })
  const frame = (log) => zstdCompressSync(log, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const message = (n, usage) =>
    JSON.stringify({ type: 'assistant/message', time: Date.parse(stamp(n)), data: { usage } }) + '\n'
  const window = JSON.stringify({ type: 'request/context', data: { contextWindow: 1000 } }) + '\n'
  const file = join(folder(main), 'session.v4.jsonl.zstd')
  const next = frame(
    message(5, { inputTokens: 40, outputTokens: 5, cacheReadTokens: 10, reasoningTokens: 2 }),
  )
  await writeFile(
    file,
    Buffer.concat([
      frame(window),
      frame(message(0, { totalTokens: 10 }) + message(2, { totalTokens: 20 })),
      next.subarray(0, -1),
    ]),
  )
  await writeFile(join(folder(child), 'session.v3.jsonl'), message(4, { totalTokens: 42 }))
  const events = [{ time: stamp(1) }, binding(child, 'editor', 'acp', 'dsh')]
  setHome(t, 'DSH_HOME', home)
  const reader = createReader(join(home, 'config.json'))
  const read = (id, events) => sessionContext(reader, id ? 'dsh' : 'claude', id ?? 'root', events)
  const first = { time: Date.parse(stamp(2)), used: 20, window: 1000 }
  assert.deepEqual((await read(main, events)).main, [first])
  await appendFile(file, next.subarray(-1))
  const updated = await read(main, events)
  assert.deepEqual(updated.main, [first, { time: Date.parse(stamp(5)), used: 55, window: 1000 }])
  assert.deepEqual(await read(main, events), updated)
  assert.deepEqual(await read(undefined, events), {
    ['bound-' + child]: [{ time: Date.parse(stamp(4)), used: 42, window: undefined }],
  })
})

test('One Timeline keeps identical IDs from independent session sources separate', async () => {
  const events = [
    { type: 'playbook.opened', time: stamp(1) },
    { ...binding('same', 'editor', 'acp', 'one'), id: 'first' },
    { ...binding('same', 'editor', 'acp', 'one'), id: 'repeat', time: stamp(4) },
    { ...binding('same', 'reviewer', 'acp', 'two'), id: 'second' },
  ]
  const reader = {
    async getSession({ id, harness, harnessType }, { include, since }) {
      assert.deepEqual(include, { contextUsage: true })
      return {
        id,
        harness,
        contextUsage: [{ time: since, used: { parent: 1, one: 2, two: 3 }[harnessType] }],
      }
    },
  }
  const context = await sessionContext(reader, 'parent', 'same', events)
  const lines = contextSeries([{ main: 'main', events }], (_, role) => role, 'same', context)
  assert.deepEqual(
    lines.map((line) => [line.name, line.points[0].used, line.points[0].time]),
    [
      ['Main', 1, Date.parse(stamp(1))],
      ['editor', 2, Date.parse(stamp(3))],
      ['reviewer', 3, Date.parse(stamp(3))],
    ],
  )
})

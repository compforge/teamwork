import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { batch } from '../dist/shared/batch.js'
import { createReader } from '../dist/reader.js'

function setHome(t, key, path) {
  const previous = process.env[key]
  process.env[key] = path
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

const stamp = (n) => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString()
test('Offline Reader exposes only selected Session fields and filters by timestamp', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'reader-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  setHome(t, 'CLAUDE_CONFIG_DIR', home)
  const project = join(home, 'projects', 'demo')
  await mkdir(project, { recursive: true })
  const id = randomUUID()
  const ref = {
    id,
    harness: 'claude',
    harnessType: 'claude',
    backend: 'host',
    cwd: home,
    fingerprint: 'private',
  }
  const title = { type: 'custom-title', sessionId: id, customTitle: 'Gallery' }
  const turn = {
    type: 'assistant',
    timestamp: stamp(2),
    message: { usage: { input_tokens: 10, output_tokens: 2 } },
  }
  await writeFile(
    join(project, id + '.jsonl'),
    [title, turn].map((r) => JSON.stringify(r) + '\n').join(''),
  )
  const reader = createReader(join(home, 'config.json'))
  const identity = { id, harness: 'claude' }
  assert.deepEqual(await reader.getSession(ref), { ...identity, title: 'Gallery' })
  assert.deepEqual(
    await reader.getSession(ref, { include: { contextUsage: true }, since: Date.parse(stamp(3)) }),
    {
      ...identity,
      contextUsage: [],
    },
  )
  assert.deepEqual(await reader.getSession(ref, { include: { title: true, contextUsage: true } }), {
    ...identity,
    title: 'Gallery',
    contextUsage: [{ time: Date.parse(stamp(2)), used: 12 }],
  })
  await assert.rejects(reader.getSession(ref, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('A named ACP harness and a same-name host keep separate sessions even for identical IDs', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'reader-config-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const other = join(home, 'other')
  const file = join(home, 'config.json')
  const id = randomUUID()
  setHome(t, 'CLAUDE_CONFIG_DIR', home)
  await writeFile(
    file,
    JSON.stringify({
      harnesses: [
        { name: 'claude', type: 'claude', env: { CLAUDE_CONFIG_DIR: other } },
        { name: 'review', type: 'dsh', env: { DSH_HOME: other } },
      ],
    }),
  )
  for (const [dir, title] of [
    [home, 'Main'],
    [other, 'Member'],
  ]) {
    const project = join(dir, 'projects', 'demo')
    await mkdir(project, { recursive: true })
    await writeFile(
      join(project, id + '.jsonl'),
      JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: title }) + '\n',
    )
  }
  const log = join(other, 'sessions', 'demo', id)
  await mkdir(log, { recursive: true })
  const time = Date.parse(stamp(2))
  await writeFile(
    join(log, 'session.v3.jsonl'),
    JSON.stringify({ type: 'assistant/message', time, data: { usage: { totalTokens: 34 } } }) + '\n',
  )
  const reader = createReader(file)
  const claude = { id, harness: 'claude' }
  assert.deepEqual(
    await Promise.all([
      reader.getSession({ ...claude, harnessType: 'claude', backend: 'host' }),
      reader.getSession({ ...claude, backend: 'acp', harnessType: 'claude' }),
      reader.getSession(
        { id, harness: 'review', harnessType: 'dsh', backend: 'acp' },
        { include: { contextUsage: true }, since: time },
      ),
      reader.getSession({ ...claude, backend: 'acp', harnessType: 'unknown', cwd: home }),
    ]),
    [
      { ...claude, title: 'Main' },
      { ...claude, title: 'Member' },
      { id, harness: 'review', contextUsage: [{ time, used: 34, window: undefined }] },
      claude,
    ],
  )
})

test('Parallel session lookups share a scan and the next refresh waits for it', async () => {
  const scans = []
  const barrier = Promise.withResolvers()
  const lookup = batch(async (ids) => {
    scans.push([...ids])
    if (scans.length === 1) await barrier.promise
    return new Map([...ids].map((id) => [id, id + scans.length]))
  })
  const first = Promise.all([lookup('a'), lookup('b'), lookup('a')])
  await Promise.resolve()
  const next = lookup('a')
  await Promise.resolve()
  assert.deepEqual(scans, [['a', 'b']])
  barrier.resolve()
  assert.deepEqual(await first, ['a1', 'b1', 'a1'])
  assert.equal(await next, 'a2')
})

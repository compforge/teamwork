import { createReader } from '@compforge/teamwork-adapters'
import { inspectorAssets } from './assets.js'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import {
  isMessageKind,
  listBoards,
  readBoardActivity,
  readBoardCounts,
  readBoardArtifacts,
  readBoardPage,
  readEvents,
  sessions,
  observedSessions,
  summarize,
  type BoardQuery,
  type PlaybookEvent,
  type Reader,
} from '@compforge/teamwork'

async function describe(harness: string, session: string) {
  const { events, skipped } = await readEvents(harness, session)
  const runs = summarize(events).map((run) => ({
    playbook: run.playbook,
    bindingId: run.bindingId,
    updated: run.updated,
    members: run.roster.map((m) => m.id),
    posts: run.posts,
  }))
  return { runs, skipped }
}

function boardQuery(params: URLSearchParams): BoardQuery {
  const kind = params.get('kind') ?? undefined
  if (kind !== undefined && !isMessageKind(kind)) throw new Error('Invalid message kind')
  return {
    sender: params.get('sender') ?? undefined,
    role: params.get('role') ?? undefined,
    topic: params.get('topic') ?? undefined,
    kind,
    query: params.get('query') ?? undefined,
    before: params.get('before') ?? undefined,
    after: params.get('after') ?? undefined,
    limit: params.has('limit') ? Number(params.get('limit')) : undefined,
  }
}

type BoardRow = ReturnType<typeof listBoards>[number] &
  Partial<ReturnType<typeof readBoardCounts>> & { unavailable?: boolean }
type SessionRow = Awaited<ReturnType<typeof describe>> & {
  harness: string
  session: string
  name?: string
  updated: string
  recorded: boolean
  unavailable?: boolean
  boards: BoardRow[]
}

// @spec A Main Session is discoverable from either source. Cache counts, never message bodies.
// @case id=board-only,desc=recording disabled,expect=one session even with several Boards
// @link docs/observation.md#查看主会话
function catalog(harness: string, reader: Reader) {
  const cache = new Map<string, { stamp: string; summary: Awaited<ReturnType<typeof describe>> }>()
  const boards = new Map<string, BoardRow>()
  return async () => {
    const rows = await sessions(harness)
    const index = new Map<string, SessionRow>()
    const ids = new Set(rows.map((r) => r.session))
    for (const key of cache.keys()) if (!ids.has(key)) cache.delete(key)
    for (const row of rows) {
      const record: SessionRow = { ...row, harness, recorded: true, runs: [], boards: [], skipped: 0 }
      index.set(row.session, record)
      try {
        if (cache.get(row.session)?.stamp !== row.updated)
          cache.set(row.session, { stamp: row.updated, summary: await describe(harness, row.session) })
        Object.assign(record, cache.get(row.session)!.summary)
      } catch {
        record.unavailable = true
      }
    }
    const stale = new Set(boards.keys())
    for (const info of listBoards(harness)) {
      const { session, playbook, updated } = info
      const key = session + '/' + playbook
      stale.delete(key)
      let board = boards.get(key)
      if (!board || board.updated !== updated || board.bindingId !== info.bindingId) {
        try {
          board = { ...info, ...readBoardCounts(harness, session, playbook) }
          boards.set(key, board)
        } catch {
          board = { ...info, unavailable: true }
        }
      }
      const record: SessionRow = index.get(session) ?? {
        harness,
        session,
        updated,
        recorded: false,
        runs: [],
        boards: [],
        skipped: 0,
      }
      record.boards.push(board)
      if (updated > record.updated) record.updated = updated
      index.set(session, record)
    }
    for (const key of stale) boards.delete(key)
    await Promise.all(
      Array.from(index.values(), async (row) => {
        const session = await reader.getSession({
          id: row.session,
          harness,
          harnessType: harness,
          backend: 'host',
        })
        row.name = session.title
      }),
    )
    return [...index.values()]
  }
}

// @spec Playbook sessions share their main session ID within a host. Keep each host's caches separate.
// @case id=same-id,desc=Claude and Codex share a session ID,expect=distinct rows with names from their own host
// @link docs/observation.md#查看主会话
export function sessionCatalog(harnesses: string[]) {
  const reader = createReader()
  const catalogs = harnesses.map((host) => catalog(host, reader))
  const list = async () => {
    const groups = await Promise.all(catalogs.map((list) => list()))
    return groups.flat().sort((a, b) => b.updated.localeCompare(a.updated))
  }
  return { list, reader }
}

export async function sessionContext(
  reader: Reader,
  harness: string,
  main: string,
  events: PlaybookEvent[],
) {
  const traces = await Promise.all(
    observedSessions(harness, main, events).map(async ({ ref, since, eventId }) => {
      const session = await reader.getSession(ref, { include: { contextUsage: true }, since })
      return [eventId ?? 'main', session.contextUsage] as const
    }),
  )
  return Object.fromEntries(traces.filter(([, samples]) => samples?.length))
}

export async function inspect(harnesses: string[], session?: string) {
  const { list, reader } = sessionCatalog(harnesses)
  const prefix = '/' + randomUUID() + '/'
  const assets = await inspectorAssets()
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    const deny = () => res.writeHead(404).end()
    if (req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith(prefix)) return deny()
    const [route = '', query] = (req.url.slice(prefix.length) || 'index.html').split('?', 2)
    if (assets.has(route)) {
      res.setHeader(
        'Content-Type',
        (route.endsWith('.js') ? 'text/javascript' : route === 'style.css' ? 'text/css' : 'text/html') +
          '; charset=utf-8',
      )
      res.end(assets.get(route))
      return
    }
    try {
      res.setHeader('Content-Type', 'application/json')
      if (route === 'sessions') {
        res.end(JSON.stringify({ harnesses, selected: session, sessions: await list() }))
        return
      }
      const [resource, harness, id, team, extra] = route.split('/')
      if (!harness || !harnesses.includes(harness) || !id || extra !== undefined) return deny()
      const main = decodeURIComponent(id)
      if (resource === 'artifacts' && team) {
        res.end(JSON.stringify(await readBoardArtifacts(harness, main, decodeURIComponent(team))))
      } else if (resource === 'boards' || resource === 'activity') {
        if (!team) return deny()
        const playbook = decodeURIComponent(team)
        const result =
          resource === 'boards'
            ? readBoardPage(harness, main, playbook, boardQuery(new URLSearchParams(query)))
            : readBoardActivity(harness, main, playbook)
        res.end(JSON.stringify(result))
      } else if (team !== undefined) return deny()
      else if (resource === 'context') {
        const { events } = await readEvents(harness, main)
        res.end(JSON.stringify(await sessionContext(reader, harness, main, events)))
      } else if (resource === 'events') {
        const data = await readEvents(harness, main)
        // Saved publications open on the Board. Keep journal-only messages readable here.
        const saved = new Set(new URLSearchParams(query).getAll('board'))
        const linked = new Set<string>()
        for (const event of data.events)
          if (event.type === 'playbook.opened' && saved.has(event.playbook)) linked.add(event.bindingId)
        for (const event of data.events)
          if (event.type === 'board.published' && linked.has(event.bindingId)) delete event.input
        res.end(JSON.stringify({ ...data, runs: summarize(data.events) }))
      } else deny()
    } catch {
      deny()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Inspector did not start')
  const host = '127.0.0.1:' + address.port
  return 'http://' + host + prefix
}

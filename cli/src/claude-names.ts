import { glob, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

type Title = { custom?: string; auto?: string }
type Snapshot = Title & { file: string; ino: number; size: number; modified: number; offset: number }

function update(title: Title, line: string, id: string) {
  if (!line.includes('"aiTitle"') && !line.includes('"customTitle"')) return
  let record
  try {
    record = JSON.parse(line)
  } catch {
    return
  }
  if (record?.sessionId !== id) return
  if (record.type === 'custom-title' && typeof record.customTitle === 'string')
    title.custom = record.customTitle.trim() || undefined
  if (record.type === 'ai-title' && typeof record.aiTitle === 'string')
    title.auto = record.aiTitle.trim() || undefined
}

// @spec Cache only title metadata and a complete-line cursor. A manual rename takes priority over generated titles.
// @case id=partial-title,desc=refresh during a rename,expect=the next refresh reads the completed record
// @link docs/observation.md#查看主会话
async function readTitle(file: string, id: string, prior?: Snapshot): Promise<Snapshot> {
  const handle = await open(file, 'r')
  try {
    const { ino, size, mtimeMs: modified } = await handle.stat()
    if (prior?.ino !== ino || size < prior.size || (size === prior.size && modified !== prior.modified))
      prior = undefined
    if (prior?.size === size) return prior
    const next = { offset: 0, ...prior, file, ino, size, modified }
    if (!size) return next
    const stream = handle.createReadStream({ start: next.offset, end: size - 1, autoClose: false })
    const tail: Buffer[] = []
    for await (const part of stream) {
      const chunk: Buffer = part
      const end = chunk.lastIndexOf(10) + 1
      if (end) {
        tail.push(chunk.subarray(0, end))
        const complete = Buffer.concat(tail)
        for (const line of complete.toString().split('\n')) update(next, line, id)
        next.offset += complete.length
        tail.length = 0
      }
      if (end < chunk.length) tail.push(chunk.subarray(end))
    }
    return next
  } finally {
    await handle.close()
  }
}

export function claudeProjects(home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')) {
  return join(home, 'projects')
}

export function claudeSessionNames(home?: string) {
  const projects = claudeProjects(home)
  const cache = new Map<string, Snapshot>()
  return async (ids: Set<string>) => {
    const names = new Map<string, string>()
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id)
    const read = async (id: string, file: string) => {
      try {
        const snapshot = await readTitle(file, id, cache.get(id))
        cache.set(id, snapshot)
        const name = snapshot.custom ?? snapshot.auto
        if (name) names.set(id, name)
      } catch (error) {
        cache.delete(id)
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT') console.warn('Cannot read Claude session title (%s)', code ?? 'unknown')
      }
    }
    for (const [id, snapshot] of cache) await read(id, snapshot.file)
    if (cache.size < ids.size) {
      for await (const file of glob('*/*.jsonl', { cwd: projects, withFileTypes: true })) {
        if (!file.isFile()) continue
        const id = basename(file.name, '.jsonl')
        if (ids.has(id) && !cache.has(id)) await read(id, join(file.parentPath, file.name))
        if (cache.size === ids.size) break
      }
    }
    return names
  }
}

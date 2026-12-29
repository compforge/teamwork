import { glob } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { PlaybookEvent } from '@compforge/teamwork'
import { claudeProjects } from './claude-names.js'
import { usageReader, type Sample } from './context-samples.js'

function sample(line: Buffer): Sample | undefined {
  if (!line.includes('"usage"')) return
  let record
  try {
    record = JSON.parse(line.toString())
  } catch {
    return
  }
  if (record?.type !== 'assistant' || record.message?.model === '<synthetic>') return
  const usage = record.message?.usage
  const time = Date.parse(record.timestamp)
  // Claude's input_tokens excludes both portions of the prompt cache.
  const counts = [
    usage?.input_tokens,
    usage?.cache_creation_input_tokens ?? 0,
    usage?.cache_read_input_tokens ?? 0,
    usage?.output_tokens,
  ]
  if (!Number.isFinite(time) || !counts.every((count) => Number.isSafeInteger(count) && count >= 0))
    return
  const used = counts.reduce((sum, count) => sum + count, 0)
  if (Number.isSafeInteger(used)) return { time, used }
}

/**
 * @spec Resolve native Claude subagent transcripts within their owning Main session.
 * @case id=claude-subagent,desc=another session contains the same agent ID,expect=only the recorded Main is read
 * @link docs/observation.md#上下文使用
 */
export function claudeContext(projects = claudeProjects()) {
  const read = usageReader('Claude', sample, async function* (keys) {
    const children = new Map<string, string[]>()
    for (const key of keys) {
      const [parent, child] = key.split('/')
      if (!child || !parent) continue
      const ids = children.get(parent) ?? []
      ids.push(child)
      children.set(parent, ids)
    }
    for await (const path of glob('*/*.jsonl', { cwd: projects })) {
      const id = basename(path, '.jsonl')
      if (keys.has(id)) yield [id, join(projects, path)]
      for (const child of children.get(id) ?? []) {
        yield [id + '/' + child, join(projects, dirname(path), id, 'subagents', `agent-${child}.jsonl`)]
      }
    }
  })
  return async (main: string | undefined, events: PlaybookEvent[]) => {
    if (!events.length) return {}
    const starts = new Map<string, number>()
    if (main) starts.set(main, Date.parse(events[0]!.time))
    for (const e of events) {
      if (e.type !== 'member.bound' || !e.session || !/^[a-z\d-]+$/i.test(e.session)) continue
      if (e.backend === 'claude' && main) {
        const key = main + '/' + e.session
        if (!starts.has(key)) starts.set(key, Date.parse(e.time))
      } else if (e.harnessType === 'claude' && e.backend === 'acp' && !starts.has(e.session)) {
        starts.set(e.session, Date.parse(e.time))
      }
    }
    const samples = await read(starts)
    return Object.fromEntries(
      Object.entries(samples).map(([id, points]) => [id.split('/').at(-1), points]),
    )
  }
}

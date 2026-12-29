import { glob } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { claudeProjects } from './names.js'
import type { ContextSample as Sample } from '@compforge/teamwork'
import { usageReader } from '../shared/context-samples.js'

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
  return usageReader('Claude', sample, async function* (keys) {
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
}

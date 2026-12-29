import { glob } from 'node:fs/promises'
import { join } from 'node:path'

import type { ContextSample as Sample } from '@compforge/teamwork'
import { usageReader } from '../shared/context-samples.js'

function sample(line: Buffer): Sample | undefined {
  if (!line.includes('"token_count"')) return
  let record
  try {
    record = JSON.parse(line.toString())
  } catch {
    return
  }
  const event = record?.payload
  if (record?.type !== 'event_msg' || event?.type !== 'token_count') return
  const time = Date.parse(record.timestamp)
  const used = event.info?.last_token_usage?.total_tokens
  const window = event.info?.model_context_window
  if (!Number.isFinite(time) || !Number.isSafeInteger(used) || used < 0) return
  return { time, used, window: Number.isSafeInteger(window) && window > 0 ? window : undefined }
}

export function codexUsage(home: string) {
  const dir = join(home, 'sessions')
  return usageReader('Codex', sample, async function* (ids) {
    for await (const path of glob('????/??/??/rollout-*.jsonl', { cwd: dir })) {
      const id = /-([a-f0-9-]{36})\.jsonl$/.exec(path)?.[1]
      if (id && ids.has(id)) yield [id, join(dir, path)]
    }
  })
}

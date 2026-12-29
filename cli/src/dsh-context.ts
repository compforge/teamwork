import { glob } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { PlaybookEvent } from '@compforge/teamwork'
import { usageReader, type Sample } from './context-samples.js'

// DSH appends one Zstandard frame per batch. Node can return plaintext from
// an unfinished frame, so locate the last block and checksum before decoding.
function frameSize(bytes: Buffer) {
  if (bytes.length < 5) return
  if (bytes.readUInt32LE() !== 0xfd2fb528) throw new Error('Invalid Zstandard frame')
  const flags = bytes[4]!
  const singleSegment = Boolean(flags & 32)
  const contentSize = flags >> 6
  const dictionary = flags & 3
  let cursor = 5 + (singleSegment ? 0 : 1)
  cursor += dictionary ? 1 << (dictionary - 1) : 0
  cursor += contentSize ? 1 << contentSize : Number(singleSegment)
  while (cursor + 3 <= bytes.length) {
    const block = bytes.readUIntLE(cursor, 3)
    cursor += 3 + ((block & 6) === 2 ? 1 : block >> 3)
    if (block & 1) {
      if (flags & 4) cursor += 4
      return cursor <= bytes.length ? cursor : undefined
    }
  }
}

async function* batches(stream: AsyncIterable<Buffer>) {
  let tail: Buffer = Buffer.alloc(0)
  for await (const chunk of stream) {
    tail = tail.length ? Buffer.concat([tail, chunk]) : chunk
    while (tail.length) {
      const size = frameSize(tail)
      if (!size) break
      yield { data: zstdDecompressSync(tail.subarray(0, size)), size }
      tail = tail.subarray(size)
    }
  }
}

function sample(line: Buffer, state: { window?: number }): Sample | undefined {
  if (!line.includes('"request/context"') && !line.includes('"assistant/message"')) return
  let event
  try {
    event = JSON.parse(line.toString())
  } catch {
    return
  }
  if (event?.type === 'request/context') {
    const window = event.data?.contextWindow
    state.window = Number.isSafeInteger(window) && window > 0 ? window : undefined
    return
  }
  if (event?.type !== 'assistant/message' || !Number.isSafeInteger(event.time)) return
  const usage = event.data?.usage
  if (!usage) return
  const used =
    usage.totalTokens ??
    usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  if (Number.isSafeInteger(used) && used >= 0) return { time: event.time, used, window: state.window }
}

/**
 * @spec A DSH batch contributes samples only once its compressed frame is complete.
 * @case id=dsh-append,desc=refresh during the final checksum,expect=next refresh adds the batch once
 * @link docs/observation.md#上下文使用
 */
export function dshContext(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  const dir = join(home, 'sessions')
  const read = usageReader(
    'DSH',
    sample,
    async function* (ids) {
      const logs = new Map<string, { version: number; path: string }>()
      for await (const path of glob('*/*/session.v*.jsonl*', { cwd: dir })) {
        const id = basename(dirname(path))
        if (!ids.has(id)) continue
        const match = /^session\.v(\d+)\.jsonl(?:\.zstd)?$/.exec(basename(path))
        if (!match) continue
        const version = Number(match[1])
        if (version > (logs.get(id)?.version ?? -1)) logs.set(id, { version, path })
      }
      for (const [id, log] of logs) yield [id, join(dir, log.path)]
    },
    batches,
  )
  return async (main: string | undefined, events: PlaybookEvent[]) => {
    if (!events.length) return {}
    const starts = new Map<string, number>()
    if (main) starts.set(main, Date.parse(events[0]!.time))
    for (const e of events) {
      if (e.type !== 'member.bound' || !e.session || starts.has(e.session)) continue
      if (e.harnessType === 'dsh' || e.backend === 'dsh') starts.set(e.session, Date.parse(e.time))
    }
    return read(starts)
  }
}

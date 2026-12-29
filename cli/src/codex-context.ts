import { glob } from 'node:fs/promises'
import { codexHome, readHarnessConfig } from '@compforge/teamwork'
import { join } from 'node:path'
import type { PlaybookEvent } from '@compforge/teamwork'

import { usageReader, type Sample } from './context-samples.js'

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

// The journal supplies opaque IDs only. Resolve directories from the local host config.
export async function codexHomes(file?: string) {
  const current = codexHome()
  const homes = new Map([[current.id, current.path]])
  try {
    const { harnesses } = await readHarnessConfig(file)
    for (const harness of harnesses.values()) {
      if (harness.type !== 'codex') continue
      const { id, path } = codexHome(harness.env)
      homes.set(id, path)
    }
  } catch {
    console.warn('Cannot load Teamwork harnesses. Only current Codex home will be inspected.')
  }
  return homes
}

function codexUsage(home: string) {
  const dir = join(home, 'sessions')
  return usageReader('Codex', sample, async function* (ids) {
    for await (const path of glob('????/??/??/rollout-*.jsonl', { cwd: dir })) {
      const id = /-([a-f0-9-]{36})\.jsonl$/.exec(path)?.[1]
      if (id && ids.has(id)) yield [id, join(dir, path)]
    }
  })
}

/** @why The Leader MCP process can use a different Codex home from the Main thread.
 * @case id=main-other-home,desc=Main rollout is in another configured home,expect=its samples are displayed
 * @link docs/observation.md#上下文使用
 */
export function codexContext(homes: Map<string, string>) {
  const readers = new Map(Array.from(homes, ([id, path]) => [id, codexUsage(path)]))
  const fallback = homes.keys().next().value
  return async (main: string | undefined, events: PlaybookEvent[]) => {
    if (!events.length) return {}
    const groups = new Map<string, Map<string, number>>()
    function include(home: string | undefined, id: string, time: string) {
      if (!home || !readers.has(home)) return
      const starts = groups.get(home) ?? new Map<string, number>()
      if (!starts.has(id)) starts.set(id, Date.parse(time))
      groups.set(home, starts)
    }
    const first = events.find((e) => e.type === 'playbook.opened')
    const mainHome = first?.codexHomeId ?? fallback
    const mainStart = events[0]!.time
    if (main) include(mainHome, main, mainStart)
    for (const e of events) {
      if (
        e.type === 'member.bound' &&
        e.session &&
        (e.harnessType === 'codex' || e.backend === 'codex-app-server' || e.backend === 'codex')
      )
        include(e.codexHomeId ?? fallback, e.session, e.time)
    }
    const result: Record<string, Sample[]> = {}
    for (const [home, starts] of groups) Object.assign(result, await readers.get(home)!(starts))
    if (main && !result[main]) {
      const start = new Map([[main, Date.parse(mainStart)]])
      for (const [home, read] of readers) {
        if (home === mainHome) continue
        const points = (await read(start))[main]
        if (points) {
          result[main] = points
          break
        }
      }
    }
    return result
  }
}

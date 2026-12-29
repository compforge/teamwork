import { open } from 'node:fs/promises'

export type Sample = { time: number; used: number; window?: number }
type SampleState = { window?: number }
type ParseSample = (line: Buffer, state: SampleState) => Sample | undefined
type Decode = (stream: AsyncIterable<Buffer>) => AsyncIterable<{ data: Buffer; size: number }>
type Snapshot = SampleState & { ino: number; offset: number; modified: number; samples: Sample[] }

async function* completeLines(stream: AsyncIterable<Buffer>) {
  const tail: Buffer[] = []
  for await (const chunk of stream) {
    const end = chunk.lastIndexOf(10) + 1
    if (end) {
      const lines = chunk.subarray(0, end)
      const data = tail.length ? Buffer.concat([...tail, lines]) : lines
      tail.length = 0
      yield { data, size: data.length }
    }
    if (end < chunk.length) tail.push(chunk.subarray(end))
  }
}

// @spec Cache only usage samples, the current window and a complete-batch cursor.
// @case id=partial-append,desc=refresh mid-record,expect=next refresh reads the complete sample once
// @link docs/observation.md#上下文使用
async function readUsage(
  file: string,
  sample: ParseSample,
  prior?: Snapshot,
  decode?: Decode,
): Promise<Snapshot> {
  const handle = await open(file, 'r')
  try {
    const { ino, size, mtimeMs: modified } = await handle.stat()
    if (
      prior &&
      (prior.ino !== ino ||
        size < prior.offset ||
        (size === prior.offset && modified !== prior.modified))
    )
      prior = undefined
    let offset = prior?.offset ?? 0
    const samples = prior?.samples ?? []
    if (prior && size === offset) return prior
    const state = { window: prior?.window }
    if (size > offset) {
      const stream = handle.createReadStream({ start: offset, end: size - 1, autoClose: false })
      const added: Sample[] = []
      const batches = decode && file.endsWith('.zstd') ? decode(stream) : completeLines(stream)
      for await (const { data, size } of batches) {
        let start = 0
        for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
          const point = sample(data.subarray(start, end), state)
          if (point) added.push(point)
          start = end + 1
        }
        offset += size
      }
      return { ino, modified, offset, samples: samples.concat(added), ...state }
    }
    return { ino, modified, offset, samples }
  } finally {
    await handle.close()
  }
}

export function usageReader(
  source: string,
  sample: ParseSample,
  locate: (ids: Set<string>) => AsyncIterable<[string, string]>,
  decode?: Decode,
) {
  const files = new Map<string, string>()
  const cache = new Map<string, Snapshot>()
  let retry = 0
  return async (starts: Map<string, number>) => {
    // The caller supplies journal-attested IDs. Locate their transcripts in local configuration.
    if ([...starts.keys()].some((id) => !files.has(id) || (!files.get(id) && Date.now() >= retry))) {
      retry = Date.now() + 15000
      const missing = new Set([...starts.keys()].filter((id) => !files.get(id)))
      for (const id of missing) files.set(id, '')
      for await (const [id, file] of locate(missing)) files.set(id, file)
    }
    const result = new Map<string, Sample[]>()
    for (const [id, start] of starts) {
      const file = files.get(id)
      if (!file) continue
      try {
        const snapshot = await readUsage(file, sample, cache.get(id), decode)
        cache.set(id, snapshot)
        const points = snapshot.samples.filter((p) => p.time >= start)
        if (points.length) result.set(id, points)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT')
          console.warn('%s context samples unavailable (%s)', source, code ?? 'unknown')
        files.set(id, '')
        retry = Date.now() + 15000
        cache.delete(id)
      }
    }
    return Object.fromEntries(result)
  }
}

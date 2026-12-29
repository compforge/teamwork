import { readHarnessConfig, type HarnessConfig, type Reader, type SessionRef } from '@compforge/teamwork'
import { claudeReader } from './claude/reader.js'
import { codexReader } from './codex/reader.js'
import { dshReader } from './dsh/reader.js'

async function loadReaders(file?: string) {
  let harnesses: Map<string, HarnessConfig>
  try {
    harnesses = (await readHarnessConfig(file)).harnesses
  } catch {
    console.warn('Cannot load Teamwork harnesses. Only default session directories are available.')
    harnesses = new Map()
  }
  const readers = new Map<string, Reader>([
    ['codex', codexReader(harnesses)],
    ['claude', claudeReader()],
    ['dsh', dshReader()],
  ])
  const named = new Map<string, Reader>()
  for (const { name, type, env } of harnesses.values()) {
    if (type === 'claude' && env?.CLAUDE_CONFIG_DIR) named.set(name, claudeReader(env.CLAUDE_CONFIG_DIR))
    if (type === 'dsh' && env?.DSH_HOME) named.set(name, dshReader(env.DSH_HOME))
  }
  return (ref: SessionRef) => {
    if (ref.backend !== 'host' && harnesses.get(ref.harness)?.type === ref.harnessType) {
      const reader = named.get(ref.harness)
      if (reader) return reader
    }
    return readers.get(ref.harnessType)
  }
}

/**
 * @spec Resolve the recorded harness independently of the transport and the Main host.
 * @case id=acp-reader,desc=Claude dispatches to Codex via ACP,expect=read the bound Codex rollout
 * @link docs/harness.md#reader
 */
export function createReader(configFile?: string): Reader {
  let registry: ReturnType<typeof loadReaders> | undefined
  return {
    async getSession(ref, opts) {
      opts?.signal?.throwIfAborted()
      const resolve = await (registry ??= loadReaders(configFile))
      opts?.signal?.throwIfAborted()
      const reader = resolve(ref)
      if (!reader) return { id: ref.id, harness: ref.harness }
      const session = await reader.getSession(ref, opts)
      opts?.signal?.throwIfAborted()
      return session
    },
  }
}

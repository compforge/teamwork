import { codexHome, type HarnessConfig, type Reader, type ContextSample } from '@compforge/teamwork'
import { batch } from '../shared/batch.js'
import { codexUsage } from './context.js'
import { codexSessionNames } from './names.js'

function source(home: string) {
  return { title: batch(codexSessionNames(home)), usage: batch(codexUsage(home)) }
}

/**
 * @why The Leader MCP process can use a different Codex home from the Main thread.
 * @case id=main-other-home,desc=Main rollout is in another configured home,expect=only Main can search other homes
 * @link docs/observation.md#上下文使用
 */
export function codexReader(harnesses: ReadonlyMap<string, HarnessConfig>): Reader {
  const current = codexHome()
  const homes = new Map([[current.id, source(current.path)]])
  const named = new Map<string, string>()
  for (const { name, type, env } of harnesses.values()) {
    if (type !== 'codex') continue
    const { id, path } = codexHome(env)
    named.set(name, id)
    if (!homes.has(id)) homes.set(id, source(path))
  }
  return {
    async getSession(ref, { include = { title: true }, since = -Infinity } = {}) {
      const { id, harness } = ref
      const main = ref.backend === 'host'
      const home = ref.homeId ?? (main ? current.id : (named.get(harness) ?? current.id))
      const selected = homes.get(home)
      const candidates = main
        ? [selected, ...Array.from(homes.values()).filter((s) => s !== selected)]
        : [selected]
      let title: string | undefined
      let contextUsage: ContextSample[] | undefined
      for (const candidate of candidates) {
        if (!candidate) continue
        if (include.title && !title) title = await candidate.title(id)
        if (include.contextUsage && !contextUsage?.length) {
          const samples = await candidate.usage(id)
          if (samples) contextUsage = samples.filter((p) => p.time >= since)
        }
        if ((!include.title || title) && (!include.contextUsage || contextUsage?.length)) break
      }
      return { id, harness, ...(title && { title }), ...(contextUsage && { contextUsage }) }
    },
  }
}

import type { Reader } from '@compforge/teamwork'
import { batch } from '../shared/batch.js'
import { claudeContext } from './context.js'
import { claudeProjects, claudeSessionNames } from './names.js'

export function claudeReader(home?: string): Reader {
  const name = batch(claudeSessionNames(home))
  const usage = batch(claudeContext(claudeProjects(home)))
  return {
    async getSession(ref, { include = { title: true }, since = -Infinity } = {}) {
      const { id, harness, parentSessionId } = ref
      const child = ref.backend === 'claude' && parentSessionId
      const title = include.title && !child ? await name(id) : undefined
      const key = child ? parentSessionId + '/' + id : id
      const samples = include.contextUsage && /^[a-z\d-]+$/i.test(id) ? await usage(key) : undefined
      return {
        id,
        harness,
        ...(title && { title }),
        ...(samples && { contextUsage: samples.filter((p) => p.time >= since) }),
      }
    },
  }
}

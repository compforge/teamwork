import type { Reader } from '@compforge/teamwork'
import { batch } from '../shared/batch.js'
import { dshContext } from './context.js'

export function dshReader(home?: string): Reader {
  const usage = batch(dshContext(home))
  return {
    async getSession({ id, harness }, { include, since = -Infinity } = {}) {
      const samples = include?.contextUsage ? await usage(id) : undefined
      return { id, harness, ...(samples && { contextUsage: samples.filter((p) => p.time >= since) }) }
    },
  }
}

// A catalog or Timeline issues one getSession per ID in the same turn.
// Keep one index scan per source and serialize refreshes of its incremental cache.
export function batch<T>(read: (ids: Set<string>) => Promise<Map<string, T> | undefined>) {
  let pending: Set<string> | undefined
  let result: Promise<Map<string, T> | undefined> = Promise.resolve(undefined)
  return async (id: string) => {
    if (!pending) {
      const ids = new Set<string>()
      pending = ids
      const flush = () => {
        pending = undefined
        return read(ids)
      }
      result = result.then(flush, flush)
    }
    pending.add(id)
    return (await result)?.get(id)
  }
}

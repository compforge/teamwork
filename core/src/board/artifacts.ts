import { lstatSync } from 'node:fs'
import { join } from 'node:path'

/** @spec Validate all Board-local references before reserving recipients. Files stay mutable.
 * @case id=artifact-link,desc=one reference traverses a symlink,expect=no post or delivery
 * @link docs/board.md#artifacts
 */
export function checkArtifacts(root: string | undefined, paths: readonly string[]) {
  if (!root) throw new Error('Artifacts require a persistent Board')
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('Expected a Board artifacts directory. Create it before sharing files.')
  for (const path of paths) {
    if (typeof path !== 'string' || !path.trim() || /[\\\0]|^[a-z]:/i.test(path))
      throw new Error('Expected a Board-relative Artifact path')
    let current = root
    const parts = path.split('/')
    for (const [index, part] of parts.entries()) {
      if (!part || part === '.' || part === '..')
        throw new Error('Invalid Board-relative Artifact path: ' + path)
      current = join(current, part)
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (index === parts.length - 1 ? !stat?.isFile() : !stat?.isDirectory())
        throw new Error('Expected an existing Artifact file without symlinks: ' + path)
    }
  }
}

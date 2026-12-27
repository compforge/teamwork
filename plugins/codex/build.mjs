import { bundle } from '../../scripts/bundle.mjs'
import { build } from 'esbuild'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const root = '../../dist/codex'
const catalogPath = '.agents/plugins/marketplace.json'
const marketplace = JSON.parse(await readFile(join('../..', catalogPath), 'utf8'))
const entry = marketplace.plugins.find((plugin) => plugin.name === 'teamwork')
const plugin = join(root, entry.source.path)
await cp('plugin', plugin, { recursive: true })

// Local installs must exercise this build, even when the remote release is older.
marketplace.plugins = [{ ...entry, source: { source: 'local', path: './' + entry.source.path } }]
await mkdir(join(root, dirname(catalogPath)), { recursive: true })
await writeFile(join(root, catalogPath), JSON.stringify(marketplace, null, 2) + '\n')
await build({
  entryPoints: ['src/hook.ts'],
  outfile: join(plugin, 'hooks/observe.mjs'),
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
})
await bundle(build, plugin, 'src/server.ts', 'mcp/server.mjs')

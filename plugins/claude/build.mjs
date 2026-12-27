import { cp, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { z } from 'zod'
import { leaderTools } from '@compforge/teamwork-shared'
import { bundle } from '../../scripts/bundle.mjs'

const plugin = '../../dist/claude'
await cp('plugin', plugin, { recursive: true })
const tools = [
  {
    name: 'playbook_list',
    description: 'Discover Playbooks and saved Boards in this Claude Code session.',
    inputSchema: z.strictObject({}),
  },
  ...leaderTools,
].map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema: z.toJSONSchema(inputSchema),
}))
await writeFile(plugin + '/tools.json', JSON.stringify(tools))
await bundle(build, plugin, 'src/sidecar.ts', 'sidecar.mjs')

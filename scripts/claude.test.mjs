import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'

test('Claude Code bundle includes the registered tools, module, skill and standalone sidecar', () => {
  const dir = 'dist/claude/'
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
  const manifest = json(dir + '.claude-plugin/plugin.json')
  assert.equal(manifest.version, json('plugins/claude/package.json').version)
  assert.equal(manifest.name, 'teamwork')
  for (const module of json(dir + 'hooks/hooks.json').modules)
    assert.ok(existsSync(dir + 'hooks/' + module))
  for (const file of ['sidecar.mjs', 'THIRD_PARTY_NOTICES.txt', 'skills/teamwork/SKILL.md'])
    assert.ok(existsSync(dir + file))
  const tools = json(dir + 'tools.json')
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'playbook_list',
    'post_message',
    'read_goals',
    'read_members',
    'read_messages',
    'remove_member',
    'write_goal',
  ])
  assert.ok(tools.every((t) => t.inputSchema.type === 'object'))
})

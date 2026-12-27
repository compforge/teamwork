import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stageClaude } from './distribution.mjs'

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

test('Claude marketplace installs the standalone Git root and releases each version once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teamwork-claude-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const catalog = JSON.parse(readFileSync('.claude-plugin/marketplace.json', 'utf8'))
  const entry = catalog.plugins.find((p) => p.name === 'teamwork')
  assert.equal(catalog.name, 'teamwork')
  assert.deepEqual(entry.source, {
    source: 'url',
    url: 'https://github.com/compforge/teamwork.git',
    ref: 'dist-claude',
  })
  const head = stageClaude(root, 'dist/claude', 'c'.repeat(40))
  const ref = 'refs/heads/' + entry.source.ref
  assert.equal(git('rev-parse', ref), head)
  const files = git('ls-tree', '-r', '--name-only', ref).split('\n')
  assert.deepEqual(files, [
    '.claude-plugin/plugin.json',
    'THIRD_PARTY_NOTICES.txt',
    'hooks/hooks.json',
    'hooks/register.js',
    'sidecar.mjs',
    'skills/teamwork/SKILL.md',
    'tools.json',
  ])
  for (const file of files)
    assert.deepEqual(
      execFileSync('git', ['show', ref + ':' + file], { cwd: root, maxBuffer: 10000000 }),
      readFileSync(join('dist/claude', file)),
    )
  git('symbolic-ref', 'HEAD', ref)
  const build = () =>
    execFileSync(process.execPath, [resolve('scripts/distribution.mjs'), 'claude', 'out'], { cwd: root })
  cpSync('dist/claude', join(root, 'dist/claude'), { recursive: true })
  const bundle = join(root, 'out/release.bundle')
  build()
  assert.match(git('bundle', 'list-heads', bundle), /^[0-9a-f]+ refs\/heads\/dist-claude$/)
  rmSync(bundle)
  git('update-ref', 'refs/remotes/origin/dist-claude', head)
  build()
  assert.ok(!existsSync(bundle))
  const manifest = join(root, 'dist/claude/.claude-plugin/plugin.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(manifest, JSON.stringify({ ...pkg, version: '999.0.0' }))
  build()
  git('fetch', '-q', bundle, ref + ':refs/heads/next')
  assert.equal(git('rev-parse', 'next^'), head)
})

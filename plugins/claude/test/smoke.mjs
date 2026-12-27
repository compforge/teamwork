// Run with Claude Code installed. All model responses come from this loopback fixture.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stageClaude } from '../../../scripts/distribution.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { listBoards, readBoard } from '@compforge/teamwork'

const dir = mkdtempSync(join(tmpdir(), 'claude-teamwork-'))
const home = join(dir, 'home')
const debug = join(dir, 'claude.log')
const calls = []
let sent = false,
  replied = false,
  followed = false,
  reused = false
const api = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const { messages = [], tools = [], model } = JSON.parse(raw)
  const prompt = JSON.stringify(messages)
  const leader = prompt.includes('PB_INITIAL')
  const names = tools.map((t) => t.name)
  calls.push({ leader, names, native: prompt.includes('<task-notification>') })
  let input
  if (leader && !sent) {
    sent = true
    input = { receivers: ['patch-review/developer'], content: 'PB_FIRST' }
  } else if (!leader && prompt.includes('PB_FIRST') && !replied) {
    replied = true
    input = { receivers: ['main'], content: 'PB_VERDICT' }
  } else if (leader && prompt.includes('PB_VERDICT') && !followed) {
    followed = true
    input = { receivers: ['patch-review/developer'], content: 'PB_FOLLOWUP' }
  } else if (!leader && prompt.includes('PB_FOLLOWUP') && prompt.includes('PB_FIRST')) {
    reused = true
  }
  const id = String(calls.length)
  const message = {
    id: 'msg_' + id,
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 20, output_tokens: 1 },
  }
  const block = input
    ? { type: 'tool_use', id: 'toolu_' + id, name: 'mcp__teamwork__post_message', input: {} }
    : { type: 'text', text: '' }
  const delta = input
    ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
    : { type: 'text_delta', text: 'OK' }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function emit(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  }
  emit('message_start', { message })
  emit('content_block_start', { index: 0, content_block: block })
  emit('content_block_delta', { index: 0, delta })
  emit('content_block_stop', { index: 0 })
  emit('message_delta', {
    delta: { stop_reason: input ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 3 },
  })
  emit('message_stop', {})
  res.end()
})
const env = {
  PATH: process.env.PATH,
  HOME: home,
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  GIT_ALLOW_PROTOCOL: 'file',
}

// Exercise both Git checkouts with an isolated home. Git resolves the published
// URL to the candidate repository, so the test works before the first release.
function install() {
  const repo = join(dir, 'teamwork.git')
  mkdirSync(repo)
  mkdirSync(home)
  const catalog = '.claude-plugin/marketplace.json'
  const url = JSON.parse(readFileSync(catalog, 'utf8')).plugins[0].source.url
  const git = (...args) => execFileSync('git', args, { cwd: repo, env })
  stageClaude(repo, 'dist/claude', 'a'.repeat(40))
  git('symbolic-ref', 'HEAD', 'refs/heads/main')
  git('read-tree', '--empty')
  cpSync(catalog, join(repo, catalog))
  git('add', '--', catalog)
  git('commit', '-qm', 'Teamwork marketplace')
  git(
    'config',
    '--file',
    join(home, '.gitconfig'),
    'url.' + pathToFileURL(repo).href + '.insteadOf',
    url,
  )
  const cli = (...args) => execFileSync('claude', ['plugin', ...args], { cwd: dir, env, timeout: 30000 })
  cli('marketplace', 'add', url)
  cli('install', 'teamwork@teamwork')
}

let child
try {
  install()
  cpSync('examples/patch-review', join(dir, '.agents/playbooks/patch-review'), { recursive: true })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  process.env.HOME = home
  child = spawn(
    'claude',
    [
      '--model',
      'sonnet',
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      'mcp__teamwork__post_message',
      '--tools',
      'Agent,SendMessage,Read',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--debug-file',
      debug,
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
    ],
    {
      cwd: dir,
      stdio: ['pipe', 'ignore', 'inherit'],
      env: {
        ...env,
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.address().port,
        ANTHROPIC_API_KEY: 'local-only',
      },
    },
  )
  const exit = once(child, 'exit')
  child.stdin.write(
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'PB_INITIAL' } }) + '\n',
  )
  for (let i = 0; i < 120 && !reused && child.exitCode === null; i++) await sleep(100)
  await sleep(450)
  child.stdin.end()
  const timer = setTimeout(() => child.kill(), 5000)
  const [status] = await exit
  clearTimeout(timer)
  assert.equal(status, 0)
  const errors = readFileSync(debug, 'utf8')
    .split('\n')
    .filter((line) => line.includes('[ERROR]') && /teamwork(@|:)/.test(line))
  assert.deepEqual(errors, [])
  assert.ok(reused, 'Expected follow-up in the same native agent')
  assert.ok(calls.every((c) => !c.native && !c.names.some((n) => n.endsWith('__wait_updates'))))
  for (const c of calls.filter((c) => !c.leader)) {
    assert.ok(c.names.includes('mcp__teamwork__post_message'))
    assert.ok(!c.names.includes('mcp__teamwork__write_goal'))
  }
  const saved = listBoards('claude')
  assert.equal(saved.length, 1)
  assert.deepEqual(
    readBoard('claude', saved[0].session, 'patch-review').messages.map((m) => [m.sender, m.content]),
    [
      ['main', 'PB_FIRST'],
      ['developer', 'PB_VERDICT'],
      ['main', 'PB_FOLLOWUP'],
    ],
  )
  console.log(
    'Claude Code installed from Git, delegated, received a member post and resumed the same agent.',
  )
} finally {
  if (child?.exitCode === null) child.kill()
  api.close()
  rmSync(dir, { recursive: true, force: true })
}

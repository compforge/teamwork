import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { marketInstallTarget, parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import semver from 'semver'

const repository = 'https://github.com/compforge/teamwork'
const indexUrl = 'https://compforge.github.io/teamwork/index.json'
const json = (value) => JSON.stringify(value, null, 2) + '\n'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

// Each plugin stages only its own release history in an empty, disposable repository.
function init(directory) {
  const run = (...args) => git(directory, ...args)
  run('init', '-q', '-b', 'staging')
  run('config', 'user.name', 'github-actions[bot]')
  run('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com')
}

// The install root contains only built runtime files. Never ship workspace references or build hooks.
function commitFiles(directory, branch, files, history, message) {
  const run = (...args) => git(directory, ...args)
  run('read-tree', '--empty')
  for (const [path, content] of Object.entries(files)) {
    const file = join(directory, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  run('add', '--force', '--', ...Object.keys(files))
  const sha = run('commit-tree', run('write-tree'), ...(history ? ['-p', branch] : []), '-m', message)
  run('update-ref', 'refs/heads/' + branch, sha)
  return sha
}

// @spec The manifest version identifies the immutable build for each host.
// @case id=release-retry,desc=main rebuilds a published version,expect=keep the original distribution commit
// @link AGENTS.md#开发验证与发布
function stagePlugin(directory, root, source, history, ref, host, manifest, files) {
  init(directory)
  const branch = 'dist-' + host
  const { version } = JSON.parse(readFileSync(join(root, manifest), 'utf8'))
  if (history) {
    git(directory, 'fetch', '-q', '--no-tags', history, ref + ':refs/heads/' + branch)
    const latest = JSON.parse(git(directory, 'show', branch + ':' + manifest)).version
    if (latest === version) return git(directory, 'rev-parse', branch)
    if (!semver.gt(version, latest))
      throw new Error('Expected a newer ' + host + ' plugin version than ' + latest)
  }
  return commitFiles(
    directory,
    branch,
    Object.fromEntries([manifest, ...files].map((path) => [path, readFileSync(join(root, path))])),
    history,
    'teamwork-' + host + '@' + version + ' from ' + source,
  )
}

export function stageCodex(directory, root, source, history, ref = 'refs/heads/dist-codex') {
  return stagePlugin(
    directory,
    root,
    source,
    history,
    ref,
    'codex',
    'plugins/teamwork/.codex-plugin/plugin.json',
    [
      '.agents/plugins/marketplace.json',
      'plugins/teamwork/.mcp.json',
      'plugins/teamwork/skills/teamwork/SKILL.md',
      'plugins/teamwork/mcp/server.mjs',
      'plugins/teamwork/hooks/hooks.json',
      'plugins/teamwork/hooks/observe.mjs',
      'plugins/teamwork/THIRD_PARTY_NOTICES.txt',
    ],
  )
}

export function stageClaude(directory, root, source, history, ref = 'refs/heads/dist-claude') {
  return stagePlugin(directory, root, source, history, ref, 'claude', '.claude-plugin/plugin.json', [
    'hooks/hooks.json',
    'hooks/register.js',
    'skills/teamwork/SKILL.md',
    'tools.json',
    'sidecar.mjs',
    'THIRD_PARTY_NOTICES.txt',
  ])
}

export function stageDsh(directory, plugin, source, history, refs = 'refs/heads') {
  init(directory)
  const pkg = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'))
  const { name, version, description, type, main, dsh, engines, dependencies, peerDependencies } = pkg
  const manifest = {
    name,
    version,
    description,
    type,
    main,
    dsh,
    engines,
    dependencies,
    peerDependencies,
    homepage: repository,
    repository: { type: 'git', url: repository + '.git', directory: 'plugins/dsh' },
    gitHead: source,
  }
  const run = (...args) => git(directory, ...args)
  let previous = []
  if (history) {
    run(
      'fetch',
      '-q',
      '--no-tags',
      history,
      refs + '/dist-dsh:refs/heads/dist-dsh',
      refs + '/gh-pages:refs/heads/gh-pages',
    )
    const saved = JSON.parse(run('show', 'gh-pages:index.json'))
    const current = parseMarketIndex(saved, indexUrl).plugins.find((p) => p.name === name)
    if (!current || current.versions[0].source.commit !== run('rev-parse', 'dist-dsh'))
      throw new Error('Distribution branch and market index disagree')
    const latest = current.versions[0].version
    if (version === latest) {
      return saved
    }
    if (!semver.gt(version, latest)) throw new Error('Expected a newer plugin version than ' + latest)
    previous = saved.plugins.find((p) => p.name === name).versions
  }

  const commit = (branch, files) =>
    commitFiles(directory, branch, files, history, name + '@' + version + ' from ' + source)
  const commitId = commit('dist-dsh', {
    'package.json': json(manifest),
    [main]: readFileSync(join(plugin, main)),
    [dsh.bundle.patch]: readFileSync(join(plugin, dsh.bundle.patch)),
  })
  const entry = {
    version,
    publishTimestamp: Number(run('show', '-s', '--format=%ct', commitId)),
    engines: { dsh: engines.dsh },
    source: { type: 'git', url: repository, commit: commitId },
  }
  const index = {
    format: 1,
    title: 'Compforge',
    plugins: [
      {
        name,
        title: 'Teamwork',
        description: {
          en: description,
          zh: '在一个 DSH 会话中委托团队，通过 Board 协调独立的成员会话。',
        },
        author: 'Compforge',
        homepage: repository,
        repository: { url: repository, directory: 'plugins/dsh' },
        metadata: { keywords: ['playbooks', 'agents', 'board', 'codex'] },
        versions: [entry, ...previous],
      },
    ],
  }
  const checked = parseMarketIndex(index, indexUrl).plugins[0]
  console.log('DSH install target', marketInstallTarget(name, checked.versions[0]).spec)
  commit('gh-pages', { 'index.json': json(index) })
  return index
}

/**
 * @spec Each host owns its release refs. A retry of an existing version publishes nothing.
 * @case id=codex-only,desc=DSH is unchanged,expect=Codex stages without a DSH installation or smoke test
 * @link AGENTS.md#开发验证与发布
 */
function distribute(host, output) {
  if (!['codex', 'dsh', 'claude'].includes(host)) throw new Error('Expected codex, dsh or claude')
  const dir = mkdtempSync(join(tmpdir(), 'teamwork-git-'))
  try {
    const branches = host === 'dsh' ? ['dist-dsh', 'gh-pages'] : ['dist-' + host]
    const remote = 'refs/remotes/origin'
    const refs = branches.map((branch) => remote + '/' + branch)
    const history =
      output && git('.', 'for-each-ref', '--format=%(refname)', ...refs) ? resolve('.') : undefined
    const source = git('.', 'rev-parse', 'HEAD')
    if (host === 'codex') stageCodex(dir, 'dist/codex', source, history, refs[0])
    else if (host === 'claude') stageClaude(dir, 'dist/claude', source, history, refs[0])
    else stageDsh(dir, 'plugins/dsh', source, history, remote)

    const sha = git(dir, 'rev-parse', branches[0])
    if (history && sha === git('.', 'rev-parse', refs[0])) {
      console.log(host, 'already published at', sha)
      return
    }
    console.log('Staged', host, sha, 'from', source)
    if (host === 'dsh') {
      git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/dist-dsh')
      execFileSync(
        process.execPath,
        ['plugins/dsh/test/smoke.mjs', 'git+' + pathToFileURL(dir).href + '#' + sha],
        { stdio: 'inherit' },
      )
    }
    if (output) {
      mkdirSync(output, { recursive: true })
      git(
        dir,
        'bundle',
        'create',
        resolve(output, 'release.bundle'),
        ...branches.map((b) => 'refs/heads/' + b),
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) distribute(process.argv[2], process.argv[3])

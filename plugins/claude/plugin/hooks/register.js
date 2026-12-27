const names = new Map()
const members = new Map()
const owned = new Map()
const pending = new Map()
let tokenInUse
let connecting
let serial = 0

// @spec Claude may run tools and complete a turn before agent.spawn resolves.
// @case id=early-tool,desc=first tool arrives before spawn resolves,expect=only the registered member can access the Board
// @link docs/harness.md#claude-code-子-agent
// Accept early events only for the unique registered type spawned by this plugin.
async function memberOf($, agentId) {
  if (agentId === undefined) return
  const known = owned.get(agentId)
  if (known) return known
  if (!members.size) return
  const info = (await $.agent.list()).find((a) => a.id === agentId && a.spawnedBy === 'teamwork')
  if (!info) return
  const member = members.get(info.type)
  if (!member || (member.id && member.id !== agentId)) return
  member.id = agentId
  owned.set(agentId, member)
  return member
}

async function dispatch($, method, p) {
  if (method === 'notify') {
    await $.prompt.submit({ text: p.text })
    return true
  }
  const type = 'teamwork:' + p.key
  if (method === 'release') {
    const m = members.get(type)
    members.delete(type)
    if (m) {
      if (m.id) owned.delete(m.id)
      m.finish?.({ denied: 'Member removed' })
      await m.dispose()
    }
    return true
  }
  if (method !== 'execute') throw Error('Unknown Teamwork request')
  let member = members.get(type)
  if (!member) {
    if (p.agentId) throw Error('Claude member unavailable')
    const registration = await $.agent.register({
      name: p.key,
      description: p.description,
      prompt: p.prompt,
      model: p.model,
      disallowedTools: [
        'Agent',
        'SendMessage',
        ...Array.from(names.keys()).filter((t) =>
          ['playbook_list', 'write_goal', 'remove_member'].includes(names.get(t)),
        ),
      ],
    })
    member = { key: p.key, dispose: registration.dispose }
    members.set(type, member)
  }
  const done = new Promise((resolve) => {
    member.finish = resolve
  })
  try {
    if (p.agentId) {
      if (p.agentId !== member.id) throw Error('Stale Claude member')
      // session.send resolves a completed agent's type through agent.offer again.
      member.resuming = true
      let result
      try {
        result = await $.session.send({ to: { agentId: p.agentId }, text: p.text })
      } finally {
        member.resuming = false
      }
      if (!result.isDelivered) return { denied: 'Claude declined the follow-up. Check member status.' }
    } else {
      const child = await $.agent.spawn({
        subagentType: type,
        description: p.description,
        prompt: p.text,
      })
      if (!child.agentId) return { denied: child.deny || 'Claude did not start the member' }
      if (member.id && member.id !== child.agentId) throw Error('Agent ID mismatch')
      if (members.get(type) !== member) throw Error('Member removed')
      member.id = child.agentId
      owned.set(member.id, member)
      await call($, 'bind', { key: p.key, agentId: member.id, model: child.model })
    }
    return await done
  } finally {
    member.finish = undefined
  }
}

async function send($, token, body) {
  await $.process.send({ token, text: JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n' })
}
async function listen($, token) {
  let buffer = ''
  try {
    while (true) {
      const chunk = await $.process.read({ token })
      if (token !== tokenInUse) break
      if (chunk.stream === 'stderr') continue
      if (chunk.stream !== 'stdout') break
      buffer += chunk.text
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        const { id, method, params, result, error } = JSON.parse(line)
        if (method) {
          void dispatch($, method, params)
            .then(
              (result) => send($, token, { id, result }),
              (e) => send($, token, { id, error: { code: -32000, message: String(e) } }),
            )
            .catch((error) => {
              if (token === tokenInUse) console.error('Teamwork reply failed', String(error))
            })
        } else {
          const reply = pending.get(id)
          pending.delete(id)
          if (error) reply?.reject(Error(error.message))
          else reply?.resolve(result)
        }
      }
    }
  } catch (error) {
    if (token === tokenInUse) console.error('Teamwork sidecar read failed', String(error))
  } finally {
    if (token !== tokenInUse) return
    tokenInUse = undefined
    for (const reply of pending.values())
      reply.reject(Error('Teamwork sidecar disconnected. Check prior effects before retrying.'))
    pending.clear()
  }
}
async function connect($) {
  const { token } = await $.process.open({
    argv: ['node', $.plugin.root + '/sidecar.mjs', await $.session.id()],
  })
  tokenInUse = token
  void listen($, token)
  return token
}
async function call($, method, params) {
  connecting ??= connect($)
  const token = await connecting
  if (token !== tokenInUse)
    throw Error('Teamwork disconnected. Reopen the session and verify prior effects.')
  const id = ++serial
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    send($, token, { id, method, params }).catch((e) => {
      pending.delete(id)
      reject(e)
    })
  })
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    const tools = JSON.parse(await $.fs.read($.plugin.root + '/tools.json'))
    for (const spec of tools) {
      const { tool } = await $.tool.register({ ...spec, isDeferred: false })
      names.set(tool, spec.name)
    }
    return next(e)
  })
  on('agent.offer', ($, e, next) =>
    members.has(e.agent) && !members.get(e.agent).resuming ? { isOffered: false } : next(e),
  )
  on('tool.run', async ($, e, next) => {
    const { tool, tool_use_id, agentId, requestMeta, ...input } = e
    const name = names.get(tool)
    if (!name) return next(e)
    try {
      const member = await memberOf($, agentId)
      if (agentId !== undefined && !member?.finish) throw Error('No active Teamwork binding')
      const result = await call($, 'tool', { name, input, agentId, key: member?.key })
      return { result: JSON.stringify(result) }
    } catch (error) {
      return { result: String(error), isError: true }
    }
  })
  on('turn.complete', async ($, e, next) => {
    const member = await memberOf($, e.agentId)
    if (member?.finish && member.lastTurn !== e.turnId) {
      member.lastTurn = e.turnId
      member.finish(
        e.reason === 'answer' ? { answer: e.answer } : { denied: 'Claude turn ended with ' + e.reason },
      )
      member.finish = undefined
    }
    return next(e)
  })
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'task-notification') {
      const id = /<task-id>([^<]+)<\/task-id>/.exec(e.text)?.[1]
      if (id && (await memberOf($, id))) return { drop: 'Teamwork reports this member on its Board' }
    }
    return next(e)
  })
  on('session.end', async ($, e, next) => {
    // The engine may already have closed the pipe by session.end.
    const token = tokenInUse
    tokenInUse = undefined
    connecting = undefined
    for (const reply of pending.values()) reply.reject(Error('Claude session ended'))
    pending.clear()
    for (const member of members.values()) member.finish?.({ denied: 'Claude session ended' })
    members.clear()
    owned.clear()
    if (token) await $.process.close({ token }).catch(() => {})
    return next(e)
  })
}

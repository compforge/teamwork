import { $, button, el, small, date, table, unique, options, panel } from './ui.js'
import { playbooks, totals, project, sessionFeed } from './session.js'
import { current, rememberBoard } from './feed.js'
import { overview, graph, timeline } from './views.js'

const playbook = $('#playbook'),
  harness = $('#harness'),
  scope = $('#scope'),
  query = $('#session'),
  search = $('#tools input'),
  participant = $('#participant'),
  category = $('#category'),
  live = $('#live'),
  content = $('#content')
let catalog = [],
  selected,
  detail,
  conversation,
  page = 'Overview',
  filter = '',
  mode = 0,
  pending,
  stamp,
  contextStamp,
  linkedInterval,
  revision = 0,
  loading = false,
  initialized = false

function localTime(ms) {
  const date = new Date(ms)
  return new Date(ms - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}

// Keep the two forms mounted while live updates replace the plots. A draft
// belongs to its form and may still be open when the other range changes.
function rangePicker(section, onApply) {
  const form = $('#time-range').content.firstElementChild.cloneNode(true)
  const heading = section.querySelector('h2')
  form.setAttribute('aria-label', heading.textContent + ' time range')
  section.querySelector('.plot').before(form)
  const from = form.elements.namedItem('from')
  const to = form.elements.namedItem('to')
  const presets = form.querySelectorAll('[data-minutes]')
  let editing = false
  let range = { minutes: 0 }

  function apply(next) {
    range = next
    editing = false
    to.setCustomValidity('')
    onApply()
  }
  form.oninput = () => {
    editing = true
    to.setCustomValidity('')
  }
  form.onsubmit = (event) => {
    event.preventDefault()
    const start = Date.parse(from.value)
    const end = Date.parse(to.value)
    if (end <= start) {
      to.setCustomValidity('Choose an end time after the start time.')
      to.reportValidity()
      return
    }
    apply({ start, end })
  }
  for (const button of presets) button.onclick = () => apply({ minutes: Number(button.dataset.minutes) })

  return {
    get range() {
      return range
    },
    reset() {
      range = { minutes: 0 }
      editing = false
      to.setCustomValidity('')
    },
    show(start, end) {
      for (const button of presets)
        button.setAttribute('aria-pressed', String(Number(button.dataset.minutes) === range.minutes))
      if (editing || document.activeElement === from || document.activeElement === to) return
      from.value = localTime(start)
      to.value = localTime(Math.ceil(end / 1000) * 1000)
    },
  }
}

const activity = rangePicker($('#activity'), () => {
  if (detail.view.phaseIntervals.some((b) => b.id === search.value)) search.value = ''
  render()
})
const usage = rangePicker($('#usage'), render)

async function get(path) {
  const response = await fetch(path)
  if (!response.ok) throw new Error('Unable to read ' + path)
  return response.json()
}

function go(tab, text = '', filters) {
  if (tab !== 'Timeline' || page !== tab || detail?.filter !== filter) {
    activity.reset()
    usage.reset()
  }
  conversation = undefined
  page = tab
  mode = 0
  pending = filters
  linkedInterval =
    tab === 'Timeline' && text && detail?.view?.phaseIntervals.some((b) => b.id === text)
      ? text
      : undefined
  search.value = text
  for (const node of document.querySelectorAll('#tools select')) node.value = ''
  if (filters?.kind) $('#kind').value = filters.kind
  $('#download').disabled = true
  void refresh(true)
}
function enter(row, team = playbook.value) {
  selected = row
  filter = team
  detail = undefined
  go('Overview')
}
function openTime(group, id = '', person) {
  if (group) filter = group.playbook
  go('Timeline', id, { participant: person })
}
function openBoard(group, id = '', publisher, topic) {
  if (!group.board) return openTime(group, id || topic || '', publisher)
  filter = group.playbook
  go('Board', id, { participant: publisher, category: topic })
}

function openProgress(member, id = '') {
  filter = member.playbook ?? detail.board.playbook
  go('Board', id, { participant: member.id, kind: 'progress' })
}
function listing() {
  const cutoff = Date.now() - Number($('#range').value) * 86400000
  const needle = query.value.trim().toLowerCase()
  const items = catalog.filter(
    (r) =>
      (!harness.value || r.harness === harness.value) &&
      (!playbook.value || playbooks(r).includes(playbook.value)) &&
      (r.session.toLowerCase().includes(needle) || r.name?.toLowerCase().includes(needle)) &&
      ($('#range').value === '0' || Date.parse(r.updated) >= cutoff),
  )
  const rows = items.map((r) => {
    const { members, goals, messages } = totals(r)
    const link = button(r.name ?? r.session, () => enter(r), 'link session-id')
    return [
      r.name ? el('div', 'session-label', link, small(r.session)) : link,
      el('span', 'role', r.harness),
      el('div', 'row', ...playbooks(r).map((p) => button(p, () => enter(r, p), 'badge'))),
      members,
      goals,
      messages,
      date(r.updated),
    ]
  })
  const box = panel(
    'Sessions · ' + items.length,
    rows.length
      ? table(
          ['Session', 'Harness', 'Playbooks', 'Members', 'Open goals', 'Messages', 'Last activity'],
          rows,
        )
      : small(
          catalog.length
            ? 'No matching sessions.'
            : 'No sessions yet. Post a message or share a goal to start collaborating.',
        ),
  )
  box.querySelectorAll('tbody tr').forEach((tr, i) => {
    tr.onclick = (e) => {
      if (!e.target.closest('button')) enter(items[i])
    }
  })
}
function controls(modes, people, kinds, kindLabel, peopleLabel = 'All participants') {
  if (typeof kinds === 'function') kinds = kinds(mode)
  const switches = $('#modes')
  switches.hidden = !modes.length
  switches.replaceChildren(
    ...modes.map((label, i) => {
      const b = button(
        label,
        () => {
          mode = i
          category.value = ''
          render()
        },
        '',
      )
      b.setAttribute('aria-pressed', String(i === mode))
      return b
    }),
  )
  for (const [node, items, label] of [
    [participant, people, peopleLabel],
    [category, kinds, kindLabel],
  ]) {
    node.hidden = !items.length
    options(
      node,
      [
        ['', label],
        ...unique(items)
          .sort()
          .map((s) => [s, s]),
      ],
      pending?.[node.id] ?? node.value,
    )
  }
  pending = undefined
  const query = search.value.trim().toLowerCase()
  return {
    mode,
    person: participant.value,
    kind: category.value,
    match: (value) => !query || JSON.stringify(value).toLowerCase().includes(query),
  }
}

function render() {
  const expanded = new Set([...content.querySelectorAll('details[open]')].map((n) => n.dataset.id))
  if (!conversation || !selected) content.replaceChildren()
  $('#board').replaceChildren()
  const title = $('#title')
  title.replaceChildren()
  $('.pick').hidden = !!selected
  $('.navigation').hidden = !selected
  $('#metrics').hidden = !selected || page !== 'Overview'
  $('#tools').hidden = !selected || page === 'Overview'
  participant.setAttribute('aria-label', page === 'Board' ? 'Sender' : 'Participant')
  $('#role').hidden = $('#kind').hidden = $('#download').hidden = page !== 'Board'
  $('#zone').hidden = page !== 'Timeline'
  $('#charts').hidden = !selected || page !== 'Timeline'
  if (!selected) {
    title.append(
      el('h1', '', 'Teamwork'),
      small('Select a session to see all teams or a Playbook to focus on one.'),
    )
    listing()
    return
  }
  const { name, session } = selected
  const heading = el('h1', 'session-title', name ?? session)
  title.append(
    button('← Sessions', () => enter(undefined), 'back'),
    name ? el('div', 'session-label', heading, small(session)) : heading,
    el('span', 'badge', selected.harness),
  )
  $('nav').replaceChildren(
    ...['Overview', 'Graph', 'Timeline', 'Board'].map((name) => {
      const b = button(name, () => go(name), '')
      b.setAttribute('aria-current', String(name === page))
      return b
    }),
  )
  const isBoard = page === 'Board'
  const names = playbooks(detail)
  const choices = names.map((p) => [p, p])
  if (!isBoard || names.length > 1) choices.unshift(['', 'All Playbooks'])
  if (!names.includes(filter)) filter = ''
  scope.hidden = !names.length
  options(scope, choices, filter || (isBoard && names.length === 1 ? names[0] : ''))
  search.placeholder = isBoard ? 'Search messages, topics or IDs…' : 'Filter by member, topic or ID…'
  if (isBoard) {
    if (detail.board) {
      conversation = current({ ...detail, controls, openTime, openProgress, conversation })
    } else {
      content.replaceChildren()
      conversation = undefined
      $('#tools').hidden = true
      panel(
        'Board',
        small('No saved Board for this Playbook. Recorded events are available in Timeline.'),
      )
    }
    return
  }
  if (detail.filter !== filter) {
    detail.view = project(detail, filter)
    detail.filter = filter
  }
  const ctx = { ...detail.view, controls, openTime, openBoard, harness: selected.harness }
  if (page === 'Overview') overview(ctx)
  if (page === 'Graph') graph(ctx)
  if (page === 'Timeline') {
    $('#charts').hidden = !ctx.events.length
    timeline({ ...ctx, main: session, context: detail.context, linkedInterval, activity, usage })
  }
  for (const n of content.querySelectorAll('details')) if (expanded.has(n.dataset.id)) n.open = true
}

function sessionPath(row) {
  return row.harness + '/' + encodeURIComponent(row.session)
}
function boardNames(row) {
  const names = row.boards.filter((b) => !b.unavailable).map((b) => b.playbook)
  if (filter && !playbooks(row).includes(filter)) filter = ''
  return names.filter((name) => !filter || name === filter).sort()
}

async function load(row) {
  const session = sessionPath(row)
  if (page === 'Board') {
    const names = boardNames(row)
    if (!names.length) return row
    const filters = {
      sender: pending?.participant ?? participant.value,
      role: $('#role').value,
      kind: $('#kind').value,
      topic: pending?.category ?? category.value,
      query: search.value.trim(),
    }
    const path = JSON.stringify([session, names, filters])
    const read = sessionFeed(names, filters, (name, query) => {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(query)) if (value) params.set(key, value)
      return get('boards/' + session + '/' + encodeURIComponent(name) + '?' + params)
    })
    return { ...row, path, read, board: await read() }
  }
  const boards = row.boards.filter((b) => !b.unavailable)
  const params = new URLSearchParams()
  for (const b of boards) params.append('board', b.playbook)
  const journal =
    row.recorded && !row.unavailable ? get('events/' + session + '?' + params) : { events: [], runs: [] }
  const [recording, ...activities] = await Promise.all([
    journal,
    ...boards.map((b) => get('activity/' + session + '/' + encodeURIComponent(b.playbook))),
  ])
  return { ...recording, boards: activities }
}
async function refresh(navigate = false, filtering = false) {
  if (loading && !navigate && !filtering) return
  loading = true
  const id = ++revision
  try {
    const data = filtering ? { sessions: catalog } : await get('sessions')
    if (id !== revision) return
    catalog = data.sessions
    let notice = ''
    if (!initialized) {
      const hosts = data.harnesses.map((host) => [host, host])
      harness.disabled = hosts.length === 1
      if (!harness.disabled) hosts.unshift(['', 'All harnesses'])
      options(harness, hosts, hosts[0][0])
      if (data.selected) {
        const matches = catalog.filter((r) => r.session === data.selected)
        if (matches.length === 1) selected = matches[0]
        else if (matches.length) {
          query.value = data.selected
          notice = 'This session ID belongs to several harnesses. Select one below.'
        } else notice = 'The requested session is unavailable.'
      }
      initialized = true
    }
    const row =
      selected && catalog.find((r) => r.harness === selected.harness && r.session === selected.session)
    if (selected && !row) notice = 'The requested session is unavailable.'
    selected = row
    // File edits do not advance the Board's SQLite timestamp. Poll only the visible teams.
    const artifacts =
      row && page === 'Board'
        ? await Promise.all(
            boardNames(row).map(async (playbook) => ({
              playbook,
              files: await get(
                'artifacts/' + sessionPath(row) + '/' + encodeURIComponent(playbook),
              ).catch(() => null),
            })),
          )
        : undefined
    if (id !== revision) return
    const version = JSON.stringify([row ?? catalog, artifacts])
    const context =
      page === 'Timeline' && row?.harness === 'codex' && row.recorded
        ? await get('context/' + sessionPath(row)).catch(() => ({}))
        : undefined
    if (id !== revision) return
    const usageStamp = JSON.stringify(context)
    if (
      !navigate &&
      !filtering &&
      stamp === version &&
      usageStamp === contextStamp &&
      (row || $('#range').value === '0')
    )
      return
    const names = unique(catalog.flatMap(playbooks)).sort()
    options(playbook, [['', 'All Playbooks'], ...names.map((p) => [p, p])], playbook.value)
    if (row && (version !== stamp || !detail || page === 'Board' || !detail.events)) {
      const next = await load(row)
      if (id !== revision) return
      detail = { ...next, artifacts }
    }
    if (row) detail.context = context
    contextStamp = usageStamp
    const rows = row ? [row] : catalog
    const skipped = rows.reduce((n, r) => n + r.skipped, 0)
    const unavailable = rows.filter((r) => r.unavailable || r.boards.some((b) => b.unavailable)).length
    $('#notice').textContent = [
      notice,
      skipped ? 'Skipped ' + skipped + ' malformed records.' : '',
      unavailable ? 'Some Boards or recordings could not be read.' : '',
    ]
      .filter(Boolean)
      .join(' ')
    const restore = !navigate && page === 'Board' ? rememberBoard() : undefined
    render()
    restore?.()
    if (navigate) {
      window.scrollTo(0, 0)
      conversation?.resize()
    }
    stamp = version
  } catch (e) {
    if (id === revision) {
      stamp = undefined
      $('#notice').textContent = String(e)
      if (navigate) {
        for (const n of [$('#board'), content, $('#title'), $('nav'), $('#metrics')]) n.replaceChildren()
        $('#charts').hidden = $('#tools').hidden = true
        $('#title').append(button('← Sessions', () => enter(undefined), 'back'))
      }
    }
  } finally {
    if (id === revision) loading = false
  }
}

window.onresize = () => conversation?.resize()
$('#show-reads').onchange = render
scope.onchange = () => {
  filter = scope.value
  go(page)
}
query.oninput = harness.onchange = playbook.onchange = $('#range').onchange = () => render()
search.oninput =
  participant.onchange =
  $('#role').onchange =
  $('#kind').onchange =
  $('#zone').onchange =
  category.onchange =
    (event) => {
      if (event.target === search) linkedInterval = undefined
      if (page === 'Board') {
        $('#download').disabled = true
        void refresh(false, true)
      } else if (!loading) render()
      else refresh(true)
    }
live.onclick = () => {
  const enable = live.getAttribute('aria-pressed') !== 'true'
  live.setAttribute('aria-pressed', String(enable))
  if (enable) refresh()
}
await refresh()
setInterval(() => {
  if (!document.hidden && live.getAttribute('aria-pressed') === 'true') refresh()
}, 2000)

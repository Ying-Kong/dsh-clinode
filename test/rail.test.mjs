#!/usr/bin/env node
/**
 * Tests for the workspace/session rail.
 *
 * The claim this file has to defend is not "the rail renders" — it is "the rail
 * changes nothing until you open it, and only the left column when you do".
 * So the first assertions snapshot the untouched app's frames and compare them
 * byte for byte against the patched class with the rail closed.
 *
 * Usage: node test/rail.test.mjs
 */
import assert from 'node:assert/strict'
import { Workspace, treeWidth } from '../src/ui/workspace.js'
import { pad, stringWidth } from '../src/term/width.js'
import { buildGroups, flatten, normalizePath, sessionView, totals } from '../src/rail/model.js'
import { clampCursor, railCommand } from '../src/rail/keys.js'
import { renderRows, splitCells } from '../src/rail/view.js'
import { installRail, openRail, refresh, state } from '../src/rail/install.js'
import { readTitles, withTitles } from '../src/rail/titles.js'

let passed = 0
/**
 * Run one test, awaited.
 *
 * Awaited on purpose: several tests install/uninstall the rail against shared
 * module state, and an unawaited async body let a later test run while the
 * previous install was still active (its `installRail` then returned a no-op).
 */
const test = async (name, fn) => {
  await fn()
  passed += 1
  process.stdout.write(`ok ${String(passed).padStart(2)} — ${name}\n`)
}

const SIZE = { columns: 100, rows: 20 }

/** A workspace with the real file tree and a couple of chat entries. */
const makeWorkspace = () => {
  const workspace = new Workspace({ cwd: '/proj/alpha', model: 'deepseek-account/deepseek-flash' })
  workspace.nodes = [
    {
      name: 'dsh-clinode', type: 'directory', depth: 0, expanded: true, target: { id: 'root' },
      children: [
        { name: 'src', type: 'directory', depth: 1, expanded: true, target: { id: 'src' }, children: [
          { name: 'plugin.js', type: 'file', depth: 2, target: { id: 'plugin' } },
          { name: '中文目录', type: 'directory', depth: 2, expanded: false, target: { id: 'cjk' }, children: [] },
        ] },
        { name: 'README.md', type: 'file', depth: 1, target: { id: 'readme' } },
      ],
    },
  ]
  workspace.chat = [
    { role: 'system', text: 'dsh-clinode · P1' },
    { role: 'user', text: '把测试跑一遍' },
    { role: 'assistant', text: '好的，先看 package.json。', streaming: false },
  ]
  return workspace
}

const workspaces = [
  { id: 'w1', path: '/proj/alpha', title: 'alpha' },
  { id: 'w2', path: '/proj/beta', title: 'beta' },
]

const sessions = [
  { header: { id: 's-new', title: '用三点说明当前目录', cwd: '/proj/alpha', updatedAt: 300 }, live: false },
  { header: { id: 's-old', title: '把测试跑一遍', cwd: '/proj/alpha', updatedAt: 100 }, live: false },
  { header: { id: 's-beta', title: 'beta 改造', cwd: '/proj/beta', updatedAt: 200 }, live: true },
  { header: { id: 's-orphan', title: '别的目录', cwd: '/proj/gamma', updatedAt: 50 }, live: false },
]

// ── model ────────────────────────────────────────────────────────────────────
await test('sessions attach to the workspace whose path is their cwd', () => {
  const groups = buildGroups({ workspaces, sessions, cwd: '/proj/alpha' })
  const mine = groups.find((group) => group.path === '/proj/alpha')
  assert.equal(mine.sessions.length, 2)
  assert.equal(mine.current, true)
  assert.equal(mine.expanded, true)
})

await test('sessions are newest-first inside a workspace', () => {
  const groups = buildGroups({ workspaces, sessions, cwd: '/proj/alpha' })
  const mine = groups.find((group) => group.path === '/proj/alpha')
  assert.deepEqual(mine.sessions.map((session) => session.id), ['s-new', 's-old'])
})

await test('the current workspace sorts first', () => {
  const groups = buildGroups({ workspaces, sessions, cwd: '/proj/alpha' })
  assert.equal(groups[0].current, true)
})

await test('an unregistered cwd still gets a group with its own history', () => {
  const groups = buildGroups({ workspaces: [], sessions, cwd: '/proj/alpha' })
  assert.equal(groups[0].path, '/proj/alpha')
  assert.equal(groups[0].sessions.length, 2)
})

await test('history outside every workspace is not dropped', () => {
  const groups = buildGroups({ workspaces, sessions, cwd: '/proj/alpha' })
  const other = groups.at(-1)
  assert.equal(other.title, '其他目录')
  assert.deepEqual(other.sessions.map((session) => session.id), ['s-orphan'])
})

await test('trailing slashes and empty values normalize', () => {
  assert.equal(normalizePath('/a/b/'), '/a/b')
  assert.equal(normalizePath('/'), '/')
  assert.equal(normalizePath(undefined), '')
})

await test('sessionView survives a record with no header', () => {
  const view = sessionView({ sessionId: 'x' })
  assert.equal(view.id, 'x')
  assert.equal(view.title, 'x')
  assert.equal(view.live, false)
})

await test('flatten hides collapsed children and totals agree', () => {
  const groups = buildGroups({ workspaces, sessions, cwd: '/proj/alpha' })
  const beta = groups.find((group) => group.title === 'beta')
  beta.expanded = false
  const items = flatten(groups)
  // Current workspace stays expanded (2 rows); beta and 其他目录 stay folded.
  assert.equal(items.filter((item) => item.kind === 'session').length, 2)
  assert.equal(totals(groups).sessions, 4)
})

// ── keys ─────────────────────────────────────────────────────────────────────
await test('keys map to commands, unknown keys map to nothing', () => {
  assert.equal(railCommand('j'), 'down')
  assert.equal(railCommand('\x1b[B'), 'down')
  assert.equal(railCommand('\r'), 'activate')
  assert.equal(railCommand('t'), 'close')
  assert.equal(railCommand('\t'), 'close', 'Tab must leave the rail')
  assert.equal(railCommand('i'), null)
  assert.equal(railCommand('x'), null)
})

await test('the cursor clamps at both ends and on an empty list', () => {
  assert.equal(clampCursor(-3, 5), 0)
  assert.equal(clampCursor(9, 5), 4)
  assert.equal(clampCursor(2, 0), 0)
})

// ── view ─────────────────────────────────────────────────────────────────────
await test('rows are exactly the requested cell width, even with CJK titles', () => {
  const groups = buildGroups({ workspaces, sessions, cwd: '/proj/alpha' })
  const rows = renderRows({ items: flatten(groups), cursor: 0, width: 30, height: 12, counts: totals(groups) })
  assert.equal(rows.length, 12)
  for (const row of rows) assert.equal(stringWidth(row), 30, JSON.stringify(row))
})

await test('the cursor marker sits on exactly one row', () => {
  const groups = buildGroups({ workspaces, sessions, cwd: '/proj/alpha' })
  const rows = renderRows({ items: flatten(groups), cursor: 2, width: 30, height: 8 })
  assert.equal(rows.filter((row) => row.startsWith('❯')).length, 1)
  // Row 0 is the title, so item N lands on row N + 1.
  assert.ok(rows[3].startsWith('❯'), rows[3])
})

await test('splitCells cuts on cells, never inside a wide character', () => {
  const line = `${pad('中文目录', 10)}│right`
  const { left, right } = splitCells(line, 10)
  assert.equal(stringWidth(left), 10)
  assert.equal(right, '│right')
})

await test('splitCells skips SGR escapes instead of charging them as columns', () => {
  // A styled left pane: the padding was computed on visible cells, so the cut
  // has to be too. The old local width table charged `[90m` four cells and
  // `[0m` three, moving the divider seven columns on a 14-cell pane.
  const styled = '\x1b[90m└── src\x1b[0m'
  const line = `${styled}${' '.repeat(14 - stringWidth(styled))}│chat`
  const { left, right } = splitCells(line, 14)
  assert.equal(stringWidth(left), 14)
  assert.equal(right, '│chat')
})

await test('an emoji variation selector does not shift the divider', () => {
  // `U+FE0F` is zero cells in width.js; the rail's own table counted it as one,
  // so a session title with an emoji sheared every row of the rail.
  const line = `${pad('❤️ 写书', 12)}│pane`
  const { left, right } = splitCells(line, 12)
  assert.equal(stringWidth(left), 12)
  assert.equal(right, '│pane')
})

// ── identity: the closed rail changes nothing ────────────────────────────────
const control = makeWorkspace()
const beforeNormal = control.render(SIZE).lines.map((line) => line)
control.handleKey('j', {})
const beforeAfterKey = control.render(SIZE).lines.map((line) => line)

const uninstallRail = installRail(Workspace, {
  loadData: async () => ({ workspaces, sessions, cwd: '/proj/alpha' }),
  reroot: async () => '/proj/alpha',
})
await refresh()

await test('with the rail closed the frame is byte-identical to the untouched app', () => {
  const workspace = makeWorkspace()
  assert.deepEqual(workspace.render(SIZE).lines, beforeNormal)
  workspace.handleKey('j', {})
  assert.deepEqual(workspace.render(SIZE).lines, beforeAfterKey)
})

await test('keys the rail does not own still reach the original handlers', () => {
  const workspace = makeWorkspace()
  const before = workspace.cursor
  workspace.handleKey('j', {})
  assert.equal(workspace.cursor, before + 1)
  workspace.handleKey('i', {})
  assert.equal(workspace.mode, 'INSERT')
})

// ── the rail itself ──────────────────────────────────────────────────────────
// Every rail test re-opens from a known state: cursor 0, current workspace first.
const reopen = (workspace) => {
  state.active = false
  workspace.handleKey('w', {})
}

await test('w opens the rail without touching the chat pane', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  assert.equal(state.active, true)
  const opened = workspace.render(SIZE)
  assert.equal(opened.lines.length, SIZE.rows)
  // Right of the tree rail: identical to the app's own rendering.
  const width = treeWidth(SIZE.columns)
  for (let row = 1; row < SIZE.rows - 2; row += 1) {
    assert.equal(splitCells(opened.lines[row], width).right, splitCells(beforeNormal[row], width).right, `row ${String(row)}`)
  }
  // The left column is now the rail.
  assert.ok(opened.lines[1].includes('WORKSPACES'))
})

await test('Tab closes the rail and focuses the conversation', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  assert.equal(state.active, true)
  workspace.handleKey('\t', {})
  assert.equal(state.active, false)
  assert.equal(workspace.focus, 'chat')
})

await test('the rail keeps the read-only tag on the status row', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  workspace.readOnly = { id: 'session-x', kind: 'busy' }
  workspace.bridge = 'connected'
  const frame = workspace.render(SIZE)
  const status = frame.lines[SIZE.rows - 1]
  assert.match(status, /只读·跟随/, 'the read-only tag survives the rail status row')
})

await test('the rail lists the current workspace and its sessions', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  const text = workspace.render(SIZE).lines.slice(1, -2).join('\n')
  assert.ok(text.includes('dsh-clinode'))
  assert.ok(text.includes('用三点说明当前目录'))
})

await test('j moves inside the rail and i hands the keyboard back to the message box', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  workspace.handleKey('j', {})
  assert.equal(state.cursor, 1)
  workspace.handleKey('i', {})
  // The rail owns the left column, never the keyboard: `i` closes it and reaches
  // the app, so a workspace-first screen is still a screen you can type on.
  assert.equal(state.active, false)
  assert.equal(workspace.mode, 'INSERT')
  assert.equal(workspace.input, '')
})

await test('Enter on a session resumes it through the app own pickSession intent', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  const calls = []
  workspace.handleKey('j', {}) // cursor: current workspace -> its newest session
  workspace.handleKey('\r', { pickSession: (item) => calls.push(item) })
  assert.equal(state.active, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 's-new')
})

await test('Enter on a workspace folds and unfolds its history', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  const group = state.groups[0]
  assert.equal(group.current, true)
  assert.equal(group.expanded, true)
  workspace.handleKey('\r', {})
  assert.equal(group.expanded, false)
  workspace.handleKey('\r', {})
  assert.equal(group.expanded, true)
})

await test('t closes the rail and the frame returns to the file tree', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  workspace.handleKey('t', {})
  assert.equal(state.active, false)
  assert.deepEqual(workspace.render(SIZE).lines, beforeNormal)
})

await test('Ctrl-C quits even while the rail is open', () => {
  const workspace = makeWorkspace()
  reopen(workspace)
  let quit = false
  workspace.handleKey('\x03', { quit: () => { quit = true } })
  assert.equal(quit, true)
})

await test('an empty list still renders a usable rail', () => {
  const rows = renderRows({ items: [], cursor: 0, width: 30, height: 6, counts: { workspaces: 0, sessions: 0 } })
  assert.equal(rows.length, 6)
  assert.ok(rows.join('\n').includes('(没有工作区)'))
})

await test('uninstall restores the original prototype', () => {
  state.active = false
  uninstallRail()
  const workspace = makeWorkspace()
  workspace.handleKey('w', {})
  assert.equal(state.active, false)
  assert.deepEqual(workspace.render(SIZE).lines, beforeNormal)
})

await test('with the rail open, a workspace notice is not overwritten', async () => {
  // The rail paints the status row with its hint. A notice (error, pipe reason)
  // must win, otherwise every failure is invisible on the default screen.
  const mine = installRail(Workspace, {
    loadData: async () => ({ workspaces, sessions, cwd: '/proj/alpha' }),
    reroot: async () => '/proj/alpha',
  })
  await refresh()
  state.active = true
  const workspace = makeWorkspace()
  workspace.notice = '打不开 /dev/tty（没有控制终端）'
  const frame = workspace.render(SIZE).lines.join('\n')
  assert.match(frame, /打不开 \/dev\/tty/)
  assert.doesNotMatch(frame.split('\n').at(-1), /RAIL · j\/k/)
  workspace.notice = ''
  const plain = workspace.render(SIZE).lines.join('\n')
  assert.match(plain.split('\n').at(-1), /RAIL/)
  state.active = false
  mine()
})

// ── cwd: the list follows the tree root ──────────────────────────────────────
await test('opening the rail re-groups by the tree root, so the open workspace is marked', async () => {
  // Launching in $HOME re-roots the tree at the most recent project. The rail
  // used to group by process.cwd() regardless, so no group matched the open
  // root: the project lost its `*` marker and every group opened folded.
  const mine = installRail(Workspace, {
    loadData: async () => ({
      workspaces,
      sessions,
      cwd: state.instance?.cwd ?? '/proj/gamma',
      home: '/home',
    }),
    reroot: async () => '/proj/beta',
  })
  state.instance = { cwd: '/proj/alpha' }
  await refresh()
  assert.equal(state.loadedCwd, '/proj/alpha')

  state.instance = { cwd: '/proj/beta' }
  openRail()
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(state.loadedCwd, '/proj/beta')
  const beta = state.groups.find((group) => group.path === '/proj/beta')
  assert.equal(beta.current, true)
  assert.equal(beta.expanded, true)
  state.active = false
  mine()
})

await test('a list built for this root is not refetched when the rail is opened', async () => {
  // The other half of the rule: no move means no reload. Without this, opening
  // the rail re-read the corpus on every `w` — the surprise reset the rail was
  // written to avoid.
  let calls = 0
  const mine = installRail(Workspace, {
    loadData: async () => {
      calls += 1
      return { workspaces, sessions, cwd: '/proj/alpha' }
    },
    reroot: async () => '/proj/alpha',
  })
  await refresh()
  state.instance = { cwd: '/proj/alpha' }
  state.active = false
  const workspace = makeWorkspace()
  workspace.handleKey('w', {})
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(state.active, true)
  assert.equal(calls, 1)
  state.active = false
  mine()
})

await test('the rail opens on its configured key, not on the default one', async () => {
  const mine = installRail(Workspace, {
    loadData: async () => ({ workspaces, sessions, cwd: '/proj/alpha' }),
    reroot: async () => '/proj/alpha',
    toggleKey: 'R',
  })
  await refresh()
  state.active = false
  const workspace = makeWorkspace()
  workspace.handleKey('w', {})
  assert.equal(state.active, false)
  workspace.handleKey('R', {})
  assert.equal(state.active, true)
  state.active = false
  mine()
})

// ── titles ───────────────────────────────────────────────────────────────────
await test('withTitles fills only the ids it knows and never mutates the records', () => {
  const input = [
    { header: { id: 'a' } },
    { header: { id: 'b', title: 'already' } },
  ]
  const out = withTitles(input, new Map([['a', '折出来的标题'], ['b', 'ignored']]))
  assert.equal(out[0].header.title, '折出来的标题')
  assert.equal(out[1].header.title, 'already')
  assert.equal(input[0].header.title, undefined)
})

await test('readTitles asks once, and a failing fold costs titles but not the list', async () => {
  const asked = []
  const query = {
    readTitleSnapshots: async (ids) => {
      asked.push(ids)
      return ids.map((id) => (id === 'bad'
        ? { sessionId: id, status: 'rejected', reason: new Error('nope') }
        : { sessionId: id, status: 'fulfilled', value: { title: { title: `T:${id}` } } }))
    },
  }
  const titles = await readTitles(query, [{ header: { id: 'x' } }, { header: { id: 'bad' } }])
  assert.equal(asked.length, 1)
  assert.equal(titles.get('x'), 'T:x')
  assert.equal(titles.has('bad'), false)

  const broken = { readTitleSnapshots: async () => { throw new Error('corpus down') } }
  assert.equal((await readTitles(broken, [{ header: { id: 'x' } }])).size, 0)
  assert.equal((await readTitles({}, [{ header: { id: 'x' } }])).size, 0)
})

await test('a record that already has a title is not asked about again', async () => {
  const asked = []
  const query = { readTitleSnapshots: async (ids) => { asked.push(...ids); return [] } }
  await readTitles(query, [{ header: { id: 'titled', title: 'have it' } }, { header: { id: 'untitled' } }])
  assert.deepEqual([...new Set(asked)], ['untitled'])
})

await test('a pending approval outranks the open rail', async () => {
  const local = installRail(Workspace, {
    loadData: async () => ({ workspaces, sessions, cwd: '/proj/alpha' }),
    reroot: async () => '/proj/alpha',
  })
  await refresh()
  const workspace = makeWorkspace()
  reopen(workspace)
  assert.equal(state.active, true)
  const answered = []
  workspace.approval = { request: { toolName: 'bash' }, resolve: (outcome) => answered.push(outcome) }
  workspace.mode = 'INSERT'
  workspace.input = 'draft'
  workspace.handleKey('y', { answerApproval: (outcome) => answered.push(outcome) })
  assert.equal(state.active, false, 'the rail closes so the dialog can take the key')
  assert.equal(workspace.approval, null)
  assert.deepEqual(answered, ['allowed-once'])
  assert.equal(workspace.input, 'draft', 'y never reaches the draft')
  local()
})

await test('Esc resolves the approval instead of only closing the rail', async () => {
  const local = installRail(Workspace, {
    loadData: async () => ({ workspaces, sessions, cwd: '/proj/alpha' }),
    reroot: async () => '/proj/alpha',
  })
  await refresh()
  const workspace = makeWorkspace()
  reopen(workspace)
  const answered = []
  workspace.approval = { request: { toolName: 'bash' }, resolve: (outcome) => answered.push(outcome) }
  workspace.handleKey('\x1b', { answerApproval: (outcome) => answered.push(outcome) })
  assert.equal(state.active, false)
  assert.equal(workspace.approval, null)
  assert.deepEqual(answered, ['cancelled'])
  local()
})

await test('a slow corpus does not block the list, and titles fill in afterwards', async () => {
  // Re-install with a deliberately slow title service, the way a 62-session
  // real corpus behaves: ~167ms per folded title.
  const slow = installRail(Workspace, {
    loadData: async () => ({
      workspaces,
      sessions: sessions.map((record) => ({ ...record, header: { ...record.header, title: null } })),
      cwd: '/proj/alpha',
    }),
    reroot: async () => '/proj/alpha',
    loadTitles: async (ids) => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return new Map(ids.map((id) => [id, `T:${id}`]))
    },
  })
  const started = Date.now()
  await refresh()
  const loadMs = Date.now() - started
  assert.ok(loadMs < 40, `list waited ${String(loadMs)}ms for titles`)
  state.active = true
  state.cursor = 1
  const workspace = makeWorkspace()
  const first = workspace.render(SIZE).lines.join('\n')
  assert.ok(first.includes('WORKSPACES'))
  // Titles are folded after a debounce, never on the paint path.
  await new Promise((resolve) => setTimeout(resolve, 700))
  const later = workspace.render(SIZE).lines.join('\n')
  assert.ok(later.includes('T:s-new'), later.slice(0, 400))
  slow()
})

process.stdout.write(`\n${String(passed)} passed\n`)

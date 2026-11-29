/**
 * The rail's data model: Workspaces (from the registry) → past Sessions.
 *
 * This is the piece the original workspace never had: its left column is one
 * filesystem tree rooted at the launch directory. The rail adds the Web app's
 * navigation shape on top — a list of workspaces, each carrying its session
 * history — without touching that tree.
 *
 * Pure data in, pure data out: no services, no terminal, no DSH imports.
 *
 * @module dsh-clinode/rail/model
 */

/**
 * Drop trailing slashes so two spellings of one directory compare equal.
 * @param {string} path - any path-like string.
 * @returns {string} the normalized spelling.
 */
export function normalizePath(path) {
  const text = String(path ?? '').replace(/\/+$/, '')
  return text === '' ? (String(path ?? '').startsWith('/') ? '/' : '') : text
}

/**
 * Flatten a SessionRecord into what the rail displays.
 *
 * Everything human-readable lives under `header`, not at the top level; a
 * record whose header is missing still gets a stable id so the row is usable.
 * @param {object} record - a SessionRecord from sessionQuery.
 * @returns {object} {id, title, cwd, updatedAt, live}.
 */
export function sessionView(record) {
  const header = record?.header ?? {}
  const id = header.id ?? record?.sessionId ?? ''
  return {
    id,
    title: header.title ?? (id === '' ? '(untitled)' : id),
    cwd: normalizePath(header.cwd ?? ''),
    updatedAt: Number(header.updatedAt ?? header.createdAt ?? 0),
    live: record?.live === true,
  }
}

/**
 * Build the workspace → session groups.
 *
 * A session belongs to the workspace whose path equals its own cwd. Sessions
 * whose directory is not registered still have to be reachable, so the current
 * directory gets a group when the registry does not list it, and everything else
 * lands in one trailing bucket — dropping rows would silently hide history.
 *
 * @param {object} input - {workspaces, sessions, cwd, home}.
 * @returns {object[]} groups: {kind, id, path, title, current, expanded, sessions}.
 */
export function buildGroups({ workspaces = [], sessions = [], cwd = '', home = '' } = {}) {
  const me = normalizePath(cwd)
  // The home directory is not a workspace. DSH registers it whenever a session
  // is started there, but a terminal must not offer "o" on the place you
  // happen to live — re-rooting the tree at $HOME is never what you meant.
  const skip = normalizePath(home)
  const groups = []
  const byPath = new Map()

  for (const workspace of workspaces) {
    const path = normalizePath(workspace?.path ?? '')
    if (skip !== '' && path === skip) continue
    const group = {
      kind: 'workspace',
      id: String(workspace?.id ?? path),
      path,
      title: String(workspace?.title ?? workspace?.path ?? path),
      current: path === me,
      expanded: path === me,
      sessions: [],
    }
    groups.push(group)
    if (path !== '' && !byPath.has(path)) byPath.set(path, group)
  }

  const orphans = []
  for (const record of sessions) {
    const session = sessionView(record)
    const group = byPath.get(session.cwd)
    if (group !== undefined) group.sessions.push(session)
    else orphans.push(session)
  }

  // A workspace the registry has never seen still owns its own history: the
  // launch directory always gets a row, otherwise `:session` would be the only
  // way to reach the conversation you are literally sitting in.
  // The fallback exists so the launch directory is always reachable — but when
  // you launched *in* the home directory it would put $HOME straight back as a
  // reroot target, which is the one row this function exists to hide.
  if (!groups.some((group) => group.current) && me !== '' && me !== skip) {
    const own = orphans.filter((session) => session.cwd === me)
    for (const session of own) orphans.splice(orphans.indexOf(session), 1)
    groups.unshift({
      kind: 'workspace',
      id: me,
      path: me,
      title: me.split('/').filter(Boolean).at(-1) ?? me,
      current: true,
      expanded: true,
      sessions: own,
    })
  }

  if (orphans.length > 0) {
    groups.push({
      kind: 'workspace',
      id: '(other)',
      path: '',
      title: '其他目录',
      current: false,
      expanded: false,
      sessions: orphans,
    })
  }

  for (const group of groups) group.sessions.sort((a, b) => b.updatedAt - a.updatedAt)

  // The workspace you are in should be the first thing under the cursor.
  groups.sort((a, b) => Number(b.current) - Number(a.current))
  return groups
}

/**
 * Expand groups into the single list the cursor walks.
 * @param {object[]} groups - from {@link buildGroups}.
 * @returns {object[]} items: {kind: 'workspace'|'session', group, session?}.
 */
export function flatten(groups) {
  const items = []
  for (const group of groups ?? []) {
    items.push({ kind: 'workspace', group })
    if (group.expanded === true) {
      for (const session of group.sessions ?? []) items.push({ kind: 'session', group, session })
    }
  }
  return items
}

/**
 * Totals for the rail's title line.
 * @param {object[]} groups - from {@link buildGroups}.
 * @returns {{workspaces: number, sessions: number}} counts.
 */
export function totals(groups) {
  let sessions = 0
  for (const group of groups ?? []) sessions += (group.sessions ?? []).length
  return { workspaces: (groups ?? []).length, sessions }
}

/**
 * Mount the Workspaces → Sessions rail inside the app itself.
 *
 * P1 shipped the left column as a file tree rooted at the launch directory, so
 * the one thing the Web UI calls a workspace never showed up. The rail
 * (model/view/keys/titles) already existed, but only as a `--patch` overlay
 * that disabled the app row and inserted a second one — which meant the code
 * you edit and the code that runs could be two different copies.
 *
 * Folding the wiring here removes that split:
 *
 * - a plain `dsh clinode` opens on WORKSPACES, no overlay, no profile surgery;
 * - the file tree stays available as a view (`t` / `o`), rooted at a workspace;
 * - the only copy of this file that matters is the one in this checkout.
 *
 * @module dsh-clinode/rail/mount
 */

import { Workspace } from '../ui/workspace.js'
import { installRail, refresh, state, instance } from './install.js'
import { readTitlesFor } from './titles.js'

/**
 * Read one directory into tree nodes, directories first.
 * Mirrors the shape the app's own tree uses, so the renderer is unchanged.
 * @param {object} fs - the sandboxed fs service.
 * @param {object} target - a resolved FsTarget.
 * @returns {Promise<object[]>} nodes.
 */
async function childrenOf(fs, target) {
  const entries = await fs.listDir(target)
  return entries
    .map((entry) => ({
      name: entry.name,
      type: entry.type === 'directory' ? 'directory' : 'file',
      target: entry.target,
      depth: 1,
      expanded: false,
      children: undefined,
    }))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
}

/**
 * The root each workspace was launched at, captured on its first re-root.
 *
 * Keyed by the Workspace itself, because a tab is a Workspace: a module-level
 * "current origin" made `:root` in tab B restore tab A's tree into tab B — and
 * with the rail closed it restored into whichever tab had last opened the rail.
 */
const origins = new WeakMap()

/**
 * Re-root the file tree at a workspace.
 * The Agent keeps running in the launch directory; only the tree moves, and
 * the status line says so, because a silent reroot would be a lie.
 * @param {object} fs - fs service.
 * @param {object} group - the rail's workspace item.
 * @returns {Promise<string>} the path the tree now shows.
 */
export async function rerootTree(fs, workspace, group) {
  if (workspace === null || workspace === undefined) throw new Error('界面尚未就绪')
  const raw = typeof group?.path === 'string' ? group.path : ''
  if (raw === '') throw new Error('这个分组没有目录')
  // `~` is how people type their own directory; the fs service does not expand it.
  const expanded = raw === '~' || raw.startsWith('~/') ? `${process.env.HOME ?? ''}${raw.slice(1)}` : raw
  const target = await fs.resolve(expanded)
  const children = await childrenOf(fs, target)
  // Capture this tab's launch view once, so `:root` has somewhere to go back to.
  if (!origins.has(workspace)) origins.set(workspace, { nodes: workspace.nodes, cursor: workspace.cursor, path: workspace.cwd })
  workspace.cwd = fs.processPath(target)
  workspace.nodes = [
    { name: group.title, type: 'directory', target, depth: 0, expanded: true, children },
  ]
  workspace.cursor = 0
  return fs.processPath(target)
}

/**
 * Put the tree back at the launch directory.
 * @returns {string|null} the restored path, or null when nothing was re-rooted.
 */
export function restoreRoot(workspace) {
  if (workspace === null || workspace === undefined) return null
  const origin = origins.get(workspace)
  if (origin === undefined) return null
  origins.delete(workspace)
  workspace.nodes = origin.nodes
  workspace.cursor = origin.cursor
  workspace.cwd = origin.path
  return origin.path
}

/**
 * Install the rail and make it the opening view.
 * @param {object} services - {fs, registry, query} from the plugin context.
 */
export function mountRail({ fs, registry, query, toggleKey = 'w', openOnStart = true }) {
  installRail(Workspace, {
    toggleKey,
    async loadData() {
      const workspaces = typeof registry?.list === 'function'
        ? await Promise.resolve(registry.list())
        : []
      // No title folding here: a fold costs ~167ms per session and the list
      // must appear in the first frame. install.js fills titles per viewport.
      const sessions = typeof query?.listSessions === 'function'
        ? await query.listSessions()
        : []
      // Group against the root the pane is actually showing. `process.cwd()` is
      // only correct until the first seed: launching in $HOME re-roots the tree
      // at the most recent project, and grouping by $HOME hid that project's
      // `*` marker and folded every group on the opening screen.
      return { workspaces, sessions, cwd: instance()?.cwd || process.cwd(), home: process.env.HOME ?? '' }
    },
    reroot: (ws, group) => rerootTree(fs, ws, group),
    restore: (ws) => restoreRoot(ws),
    loadTitles: (ids) => readTitlesFor(query, ids),
  })

  // Workspaces first: this is what the Web UI calls the home screen, unless the
  // config asked to open on the file tree instead.
  state.active = openOnStart !== false
}

/**
 * Reload the rail's data against the tree that is open now.
 *
 * The plugin calls this once the opening tab has its real root; mounting alone
 * cannot, because the tree is seeded asynchronously after mount.
 * @returns {Promise<void>} resolves once the list is rebuilt.
 */
export async function refreshRail() {
  await refresh()
}

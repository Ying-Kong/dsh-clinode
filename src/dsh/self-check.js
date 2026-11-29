/**
 * Host self-check: what this build needs from the services it injects.
 *
 * `inject` proves a service exists, not that the shape this build calls is
 * still there — and the two breakages this project has actually suffered were
 * API-shape drift after a host upgrade, not a missing package. So the mount
 * checks the methods it depends on and says which one is missing, in the first
 * frame, instead of failing later with a stack trace in the middle of a turn.
 *
 * Version is reported for context, never used as a gate: a host that renumbers
 * but keeps the shapes should keep working, and a host that keeps the number
 * but drops a method is caught by the capability check anyway.
 *
 * @module dsh-clinode/dsh/self-check
 */

import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Methods without which the app cannot run a conversation. */
export const REQUIRED = {
  agents: ['create', 'resume'],
  sessions: ['flush'],
  agentDefaultModel: ['currentSelection'],
  fs: ['resolve', 'processPath', 'listDir', 'readText', 'writeText'],
  workspaceRegistry: ['list'],
  llm: ['listProviders', 'listModels'],
  sessionQuery: ['listSessions', 'readSession', 'readTitleSnapshots'],
  approval: ['setPolicy'],
  attachments: ['saveImages', 'admitEncodedFile'],
  settings: ['describe', 'mutate'],
}

/** Methods that unlock optional features; a gap degrades one command, not the app. */
export const OPTIONAL = {
  sessionQuery: ['searchSessions', 'searchEvents'],
  agents: ['get'],
}

/**
 * Compare the services in hand against the two tables.
 * @param {(name: string) => object|undefined} read - resolves one service.
 * @returns {{missing: {service: string, methods: string[]}[], warnings: {service: string, methods: string[]}[]}}
 *   `missing` breaks the core loop, `warnings` only disables an extra command.
 */
export function inspectServices(read) {
  const missing = []
  const warnings = []
  const check = (table, into) => {
    for (const [service, methods] of Object.entries(table)) {
      const value = read(service)
      if (value === undefined || value === null) {
        into.push({ service, methods: ['(service absent)'] })
        continue
      }
      const absent = methods.filter((method) => typeof value[method] !== 'function')
      if (absent.length > 0) into.push({ service, methods: absent })
    }
  }
  check(REQUIRED, missing)
  check(OPTIONAL, warnings)
  return { missing, warnings }
}

/**
 * One line per gap, for the transcript.
 * @param {{service: string, methods: string[]}[]} gaps - from {@link inspectServices}.
 * @returns {string[]} human-readable lines.
 */
export function describeGaps(gaps) {
  return gaps.map((gap) => `${gap.service}.${gap.methods.join('/')}`)
}

/**
 * Read the host's own version, if it can be resolved.
 *
 * The plugin is loaded from wherever it was installed, so `import.meta.url` is
 * the wrong base for a profile install; the launcher's real path is beside the
 * installation's `node_modules`, which is where the host packages live.
 * @returns {{version: string, source: string}} `version` is '' when unknown.
 */
export function readHostVersion() {
  const bases = []
  try {
    const argv1 = process.argv[1]
    if (argv1) bases.push(realpathSync(argv1))
  } catch {
    // No readable launcher path: fall through to the module URL.
  }
  try {
    bases.push(fileURLToPath(import.meta.url))
  } catch {
    // Non-file module URL (bundler): nothing to add.
  }
  for (const base of bases) {
    try {
      const require = createRequire(pathToFileURL(base))
      const resolved = require.resolve('@deepseek-ai/dsh-agent/package.json')
      const pkg = require(resolved)
      return { version: String(pkg.version ?? ''), source: resolved }
    } catch {
      // Try the next base.
    }
  }
  return { version: '', source: '' }
}

/**
 * How much to trust the version banner.
 * @param {string} version - from {@link readHostVersion}.
 * @returns {{level: 'ok'|'warn'|'unknown', text: string}} the note.
 */
export function versionNote(version) {
  if (version === '') return { level: 'unknown', text: '宿主版本未知（以能力自检为准）' }
  const match = /^(\d+)\.(\d+)/u.exec(String(version))
  if (match === null) return { level: 'unknown', text: `宿主版本无法解析：${version}` }
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major === 0 && minor === 2) return { level: 'ok', text: `宿主 ${version}（已测试区间）` }
  return { level: 'warn', text: `宿主 ${version} 不在测试区间 0.2.x 内，按能力自检结果为准` }
}

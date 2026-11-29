/**
 * Guard: no absolute developer paths in the shipped or tested code.
 *
 * A path like `/home/<user>/project` in a fixture works on exactly one machine
 * and silently rots everywhere else. The rule is not "never use an absolute
 * path" — runtime code must resolve absolute paths — but "never bake one in":
 * derive it from `import.meta.url`, `$DSH_HOME`, or `os.tmpdir()` instead.
 *
 * `node test/paths.test.mjs`
 *
 * @module dsh-clinode/test/paths.test
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Directories that ship or run: everything else is prose and may use `<repo>`. */
const ROOTS = ['src', 'test', 'scripts']

/** File types worth scanning; docs deliberately use placeholders instead. */
const EXTENSIONS = /\.(?:js|mjs|cjs|sh)$/u

/**
 * A developer home or install prefix, not a runtime path.
 *
 * `/dev/tty` and `/tmp/...` are portable conventions, so they are not matched.
 */
const FORBIDDEN = /(^|[\s"'`(=,])(\/(?:home|Users|opt|root)\/[A-Za-z0-9._-]+)/gu

/**
 * Paths that look developer-specific but are not.
 *
 * `/dev/tty` is a device node; `/home/dev` is the *synthetic* home the rail
 * fixtures use to exercise "the home directory is never offered as a workspace".
 */
const ALLOW = new Set(['/dev/tty', '/home/dev'])

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path)
    return entry.isFile() && EXTENSIONS.test(entry.name) ? [path] : []
  })

const offences = []
for (const root of ROOTS) {
  const start = join(repoRoot, root)
  let exists = true
  try {
    statSync(start)
  } catch {
    exists = false
  }
  if (!exists) continue
  for (const file of walk(start)) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
      for (const match of line.matchAll(FORBIDDEN)) {
        const found = match[2]
        if (ALLOW.has(found)) continue
        offences.push(`${relative(repoRoot, file)}:${String(index + 1)}  ${found}`)
      }
    })
  }
}

if (offences.length > 0) {
  console.error('发现写死的本地路径（请改为 import.meta.url / $DSH_HOME / os.tmpdir()）：')
  for (const offence of offences) console.error(`  ${offence}`)
  process.exit(1)
}

console.log(`paths: 0 处写死的本地路径（扫描 ${ROOTS.join(', ')}）`)

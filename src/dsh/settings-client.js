/**
 * Settings client: turn `settings.describe()` into editable rows, and write back.
 *
 * DSH exposes a *volatile form* per active profile entry — the fields a plugin
 * declares as safe to change at runtime. Everything else stays in the Cordis
 * patch file, which is the right place for it. So this module deliberately
 * enumerates only what `describe()` returned: a panel that could edit ordinary
 * config would be a second, unreviewed config editor.
 *
 * @module dsh-clinode/dsh/settings-client
 */

/** Fields whose value is a secret are not shown, only flagged. */
const SECRET_HINT = /secret|token|key|password/i

/**
 * Flatten one descriptor's values into editable leaves.
 * @param {object} descriptor - one entry of `settings.describe()`.
 * @returns {object[]} rows: {ns, path, label, kind, value, options, revision}.
 */
function rowsOf(descriptor) {
  const rows = []
  const schema = descriptor.schema ?? {}
  const walk = (value, node, path) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const properties = node?.properties ?? {}
      for (const [key, child] of Object.entries(value)) {
        walk(child, properties[key], [...path, key])
      }
      return
    }
    if (Array.isArray(value) && path.length === 0) return
    const type = node?.type
    const options = Array.isArray(node?.enum) ? node.enum : undefined
    const kind =
      type === 'boolean' || typeof value === 'boolean' ? 'boolean'
        : type === 'number' || type === 'integer' || typeof value === 'number' ? 'number'
          : options !== undefined ? 'enum'
            : 'string'
    rows.push({
      ns: descriptor.ns,
      path,
      label: path.join('.'),
      kind,
      options,
      value,
      secret: SECRET_HINT.test(path.join('.')) && typeof value === 'string',
      revision: descriptor.revision ?? 0,
      description: node?.description ?? '',
    })
  }
  walk(descriptor.value ?? {}, schema, [])
  return rows
}

/**
 * Build the panel's row list from a describe() result.
 * @param {object[]} descriptors - the active forms.
 * @returns {object[]} rows, grouped by namespace in describe order.
 */
export function rowsFrom(descriptors) {
  const rows = []
  for (const descriptor of descriptors ?? []) {
    const own = rowsOf(descriptor)
    own.sort((a, b) => a.label.localeCompare(b.label))
    rows.push(...own)
  }
  return rows
}

/**
 * Coerce typed text into the value the schema wants.
 * @param {object} row - a row from {@link rowsFrom}.
 * @param {string|boolean|number} input - the editor's text, or a toggle result.
 * @returns {unknown} the value to send.
 */
export function coerce(row, input) {
  if (row.kind === 'boolean') {
    if (typeof input === 'boolean') return input
    return String(input).trim() === 'true'
  }
  if (row.kind === 'number') {
    const value = Number(String(input).trim())
    if (Number.isNaN(value)) throw new Error('需要一个数字')
    return value
  }
  return String(input)
}

/**
 * Write one row back through the settings service.
 * @param {object} settings - `ctx.get('settings')`.
 * @param {object} row - the row to change.
 * @param {unknown} value - already coerced.
 * @returns {Promise<void>} resolves when the profile patch has been updated.
 */
export async function writeRow(settings, row, value) {
  if (settings === undefined || settings === null) throw new Error('宿主没有提供 settings 服务')
  await settings.mutate(row.ns, [{ op: 'set', path: row.path, value }], row.revision)
}

/** Render a value for the list. @param {object} row @returns {string} */
export function displayValue(row) {
  if (row.secret) return '••••••'
  if (row.kind === 'boolean') return row.value === true ? 'on' : 'off'
  if (row.value === null || row.value === undefined) return '(未设置)'
  if (typeof row.value === 'object') return JSON.stringify(row.value)
  return String(row.value)
}

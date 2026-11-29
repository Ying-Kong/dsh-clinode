/**
 * Offscreen preview of the transcript renderer: a frame with every block kind,
 * printed twice — plain (for layout) and with a width audit.
 *
 *   node scripts/md-preview.mjs [columns] [rows]
 *
 * Exits non-zero when any row is wider than the frame, which is the failure that
 * shears the whole pane.
 *
 * @module dsh-clinode/scripts/md-preview
 */

import { fileURLToPath } from 'node:url'
import { Workspace } from '../src/ui/workspace.js'
import { stringWidth, stripAnsi } from '../src/term/width.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const SAMPLE = [
  '# 渲染检查',
  '这是一段 **粗体** 与 `行内代码`，还有 [链接](https://example.com)。',
  '',
  '## 列表',
  '- 第一项 **重要**',
  '  - 嵌套项 `code`',
  '1. 有序一',
  '2. 有序二',
  '',
  '> 引用一行，说明设计取舍。',
  '',
  '| 语言 | 状态 | 说明 |',
  '| --- | --- | --- |',
  '| JS | done | 高亮 |',
  '| 中文 | 进行中 | 宽字符对齐 |',
  '',
  '```js',
  'const answer = compute(42) // 注释',
  'if (answer === 42) { return "ok" }',
  '```',
  '',
  '```diff',
  '- old line',
  '+ new line',
  '@@ -1,2 +1,3 @@',
  '```',
].join('\n')

const columns = Number(process.argv[2] ?? 100)
const rows = Number(process.argv[3] ?? 40)

const workspace = new Workspace({ cwd: repoRoot, model: 'deepseek-flash' })
workspace.chat = [{ role: 'assistant', text: SAMPLE }]
const frame = workspace.render({ columns, rows })

let overflow = 0
frame.lines.forEach((line, index) => {
  const width = stringWidth(line)
  if (width > columns) {
    overflow += 1
    console.log(`overflow row ${String(index)}: ${String(width)} > ${String(columns)}`)
  }
})

console.log(frame.lines.map((line, index) => `${String(index).padStart(2)}|${stripAnsi(line)}`).join('\n'))
console.log(`\nrows=${frame.lines.length} columns=${columns} overflow=${overflow}`)
process.exitCode = overflow === 0 ? 0 : 1

#!/usr/bin/env node
/**
 * Render one frame at a fixed size and print it with a visible border.
 *
 * The alternate screen hides layout bugs from any tool that captures terminal
 * output (wrapping merges rows), so this renders the same Workspace the app
 * renders, at a size you choose, outside the terminal surface.
 *
 * Usage: node scripts/render-preview.mjs [columns] [rows]
 */
import { fileURLToPath } from 'node:url'
import { Workspace } from '../src/ui/workspace.js'

const columns = Number(process.argv[2] ?? 100)
const rows = Number(process.argv[3] ?? 24)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const workspace = new Workspace({ cwd: repoRoot, model: 'deepseek-flash' })
const root = {
  name: 'dsh-clinode',
  type: 'directory',
  target: {},
  depth: 0,
  expanded: true,
  children: [
    { name: 'src', type: 'directory', depth: 1, expanded: true, target: {}, children: [
      { name: 'term', type: 'directory', depth: 2, expanded: false, target: {}, children: [] },
      { name: 'ui', type: 'directory', depth: 2, expanded: false, target: {}, children: [] },
      { name: 'plugin.js', type: 'file', depth: 2, target: {} },
    ] },
    { name: 'test', type: 'directory', depth: 1, expanded: false, target: {}, children: [] },
    { name: 'package.json', type: 'file', depth: 1, target: {} },
    { name: 'README.md', type: 'file', depth: 1, target: {} },
  ],
}
workspace.nodes = [root]
workspace.chat = [
  { role: 'system', text: 'dsh-clinode · P1\nj/k 移动  l 展开/打开  i 输入  :q 退出' },
  { role: 'user', text: '把这个仓库的测试跑一遍，失败原因列出来' },
  { role: 'assistant', text: '先看 package.json 里有没有 test 脚本。', streaming: false },
  { role: 'system', text: '▸ bash  npm test' },
  { role: 'assistant', text: '没有 test 脚本。这个包目前只有 P0 的探针，P1 还没有测试。', streaming: true },
]
workspace.input = '那把 P1 的测试补上'
workspace.mode = 'INSERT'
workspace.busy = true
workspace.cursor = 2

const frame = workspace.render({ columns, rows })
const top = `┌${'─'.repeat(columns)}┐`
const bottom = `└${'─'.repeat(columns)}┘`
process.stdout.write(`${top}\n`)
for (const line of frame.lines) process.stdout.write(`│${line}│\n`)
process.stdout.write(`${bottom}\n`)
process.stdout.write(`cursor: ${JSON.stringify(frame.cursor)}\n`)

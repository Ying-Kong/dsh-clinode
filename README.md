# dsh-clinode

[English](README.en.md) · 中文

**A vim-style terminal workspace for DeepSeek Harness** — chat, tool calls, sessions and files, in one process, with no browser and no HTTP.

[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-informational.svg)](package.json)
[![CI](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml/badge.svg)](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-clinode.svg)](https://www.npmjs.com/package/dsh-clinode)

`dsh-clinode` 把 DSH（DeepSeek Harness）网页版的能力面在终端里重做一遍：
一个 vim 式工作区，对话、工具调用、会话、文件树和审批全在终端内完成。

它不是一个独立 agent，也不是另一个通用 TUI 框架。它是 **DSH 的终端前端**：
`dsh` 启动时把 `dsh-clinode` 作为一行 Cordis bundle `insert` 到 `dsh-base` 之上，
Agent、Session 存储和 UI 跑在**同一个进程**里。没有 Host、没有 HTTP 服务、没有浏览器鉴权，
所以也没有会随宿主版本过期的传输层。

> 最新源码 tag：`v1.0.1`。npm registry 的公开版本可能滞后于 tag；以
> [npm 页面](https://www.npmjs.com/package/dsh-clinode) 和
> [Release notes](docs/RELEASES/1.0.1.md) 为准。

---

## 为什么是终端

- **SSH 友好**：在远程机器上只要有终端就能工作，不需要端口转发、浏览器或桌面环境。
- **键盘优先**：vim 模态、工具块折叠、半屏滚动、多标签，长时间工作不用离开主键盘。
- **进程内**：Agent、Session 和 UI 同进程，没有额外的本地服务需要启动、保活或鉴权。
- **失败可见**：工具失败、轮次失败、审批被拒、会话被占用都会落在对话栏，而不是静默消失。
- **状态可恢复**：标签和会话 id 记在 `$DSH_HOME/clinode/tabs.json`，下次启动回放历史并接续上下文。

## 它不是什么

- **不是自带模型/工具的 agent runtime**。它调用 DSH 提供的 agents、sessions、llm、approval 等服务；
  模型路由、凭据、工具执行和会话日志都由宿主管。
- **不是 DSH Web 的替代品**。Web 有更丰富的界面、图片和鼠标交互；终端版赢在 SSH、键盘和低延迟。
- **不是跨端实时镜像**。终端能只读旁观另一个进程发布的会话；Web 侧只发布、不订阅终端，
  所以“Web 实时跟随终端”目前不成立。
- **不是 Windows 已验证产品**。主要在 Linux 开发验证，macOS 应可用，Windows 未验证。

## 界面示意

```text
 NORMAL  ~/workspace/dsh-clinode  deepseek-account/deepseek-flash
┌ WORKSPACES 4/5 ──────────────┬──────────────────────────────────────┐
│❯▾ dsh-clinode *             │ 你  把这个仓库的测试跑一遍            │
│   · 上次会话…                │ AI  先看 package.json 里有没有 test…  │
│ ▸ demo                       │ ▸ bash  npm test                      │
│                              │ ↳ tests passed                        │
├──────────────────────────────┴──────────────────────────────────────┤
│ > 那把 P1 的测试补上                                                 │
│ INSERT · idle · deepseek-account/deepseek-flash   [Enter] 发送 …      │
└──────────────────────────────────────────────────────────────────────┘
```

布局不是截图：`docs/OPERATIONS.md` 有完整键位与命令；`node scripts/render-preview.mjs`
可以在不启动真实终端的情况下渲染一帧。

## 状态

| 维度 | 当前 |
| --- | --- |
| 版本 | `1.0.1`（tag `v1.0.1`） |
| 平台 | Linux 优先；macOS 应可用；Windows 未验证 |
| 运行时 | Node `^22.19 || >=24`；零运行时依赖 |
| 测试 | 1,114 项手写断言 + 40,550 个压力/属性用例；真机 boot 7 项 |
| CI | Node 22/24，unit + stress + `npm pack --dry-run` |
| 许可 | MPL-2.0，文件级 copyleft，无网络使用条款 |

1.0.1 的重点是终端安全和跨标签正确性：不可信文本在进入帧之前统一清洗；审批浮层置顶；
附件/审批白名单/策略游标按标签隔离；编辑器按码点/显示 cell 编辑。详见
[CHANGELOG.md](CHANGELOG.md) 和 [1.0.1 release notes](docs/RELEASES/1.0.1.md)。

## 适合谁

**适合：**

- 已经在用 DSH、经常在 SSH/终端里工作的人；
- 同时开多个会话、习惯 vim 模态和键盘流的人；
- 希望会话、工具调用、文件树和审批在一个进程内完成的人；
- 愿意在可信仓库里使用、并能接受 1.0.x 还在演进的人。

**不适合：**

- 主要用 Windows 的人；
- 需要终端内渲染图片、鼠标操作或富交互的人；
- 需要 Web 和终端看到同一批会话、并实时互相同步的团队；
- 需要开箱即用的独立 agent CLI（本项目不自带 agent）。

## 能力

| 面 | 能力 |
| --- | --- |
| 工作区 | `WORKSPACES n/m` 侧栏：工作区 → 历史会话，`Enter` 恢复，`o` 把文件树切到该工作区 |
| 对话 | 流式输出、工具块（调用 + 结果合并、可折叠）、exit code、轮次失败原因、`Ctrl-U/D` 滚动 |
| Markdown | 标题/列表/引用/分隔线、代码块语法高亮、diff 着色、管道表格对齐、行内样式 |
| 附件 | `:attach <路径>` 把图片或文件加入下一条消息，发送前上传，上传失败不发送 |
| 输入 | 括号粘贴（多行不截断）、输入框按需长高、键位可配置 |
| 复制 | `y` 经 OSC 52 把选中条目推到终端剪贴板 |
| 审批 | 弹窗出现时 `y` / `a` / `n` / `Esc` 在**任意模式**下优先，且画在所有面板之上 |
| 管道 | `git diff \| dsh clinode` 预填进输入框，`Enter` 才发送 |
| 会话 | `:session` 列表、`:grep` 跨会话检索、`:replay` 按轮重放、退出后恢复标签 |
| 多标签 | 每个标签一个 Workspace + 一个 Conversation，后台轮次继续写自己的记录 |
| 跨进程 | 第二条终端可通过本地 relay 实时旁观第一条的 token（`readOnly` 视图） |
| 文件 | 文件树、`:e`、`:w`、`:q`、`:q!`、`:wq`；行号、脏标记、tab/CRLF 安全显示 |
| 安全 | 不可信文本剥离 ESC/OSC/DCS 和控制字节；审批框不可被编辑器遮挡 |

## 安装

需要 Node `^22.19 || >=24` 以及已安装的 `dsh`。

```bash
# 1) 从 registry（以 npm 当前公开版本为准）
dsh plugin --profile clinode add dsh-clinode

# 2) 从本地 tgz（适合固定 tag / npm 尚未公开时）
git clone --branch v1.0.1 https://github.com/Ying-Kong/dsh-clinode.git
cd dsh-clinode
npm pack --pack-destination .dist
dsh plugin --profile clinode add .dist/dsh-clinode-1.0.1.tgz

# 3) 开发（源码改动立即生效，写入沙箱 profile）
npm run dev:profile
DSH_HOME=$PWD/.dev/home dsh clinode
```

`dsh plugin add` 之后，profile 的 `package.json` 里会有
`dsh.profile.bundles: ["@deepseek-ai/dsh-base", "dsh-clinode"]`；
启动时 `cordis.patch.yml` 会把两行 insert 进插件树：`workspace`（文件树需要的 registry）
与 `clinode`（本插件）。

> **tgz 是快照。** 改了 `src/` 必须重新 `npm pack` + `add`，否则跑的还是旧代码
> （典型症状：启动即 `ERR_MODULE_NOT_FOUND`）。

## 快速开始

```bash
dsh clinode                       # 打开工作区
dsh clinode --help                # 启动器帮助
git diff | dsh clinode            # 把 diff 预填进输入框（Enter 才发送）
```

首次进入是 **NORMAL** 模式，底部状态栏随模式变化；`:help` 列出全部命令。

审批弹窗出现时键盘归审批：`y` 允许一次、`a` 本标签会话允许、`n` 拒绝、`Esc` 取消。
这组键优先于 INSERT、文件缓冲、设置面板、会话选择器和侧栏，不会被写进草稿。

### 键位

| 上下文 | 键 | 作用 |
| --- | --- | --- |
| 全局 | `i` / `a` | 进入 INSERT（写消息） |
| 全局 | `:` | 进入 COMMAND（命令） |
| 全局 | `Esc` | 回 NORMAL / 取消 |
| 全局 | `Ctrl-C` | 停止当前轮；无运行中轮次则退出 |
| 全局 | `Ctrl-N` / `Ctrl-P` | 新建 / 下一个标签 |
| 全局 | `w` | 开关工作区侧栏 |
| 全局 | `Tab` | 在文件树与对话之间切焦点 |
| 文件树 | `j` `k` | 移动；`l` 打开文件；`h` 折叠 |
| 对话 | `j` `k` | 选条目；`Enter` 展开工具块；`y` 复制 |
| 对话 | `Ctrl-U` / `Ctrl-D` | 半屏滚动（`Ctrl-E` / `Ctrl-Y` 一行） |
| 输入 | `Enter` | 发送；`Esc` 回 NORMAL |

### 命令

| 命令 | 作用 |
| --- | --- |
| `:attach <路径>` / `:att` / `:drop [n]` | 加入、查看、清空待发送附件 |
| `:model [路由/名字]` | 查看路由 / 切换模型（开新会话） |
| `:new` / `:session` | 新会话 / 历史会话列表 |
| `:find <文本>` / `:grep <文本>` | 在本对话内查找 / 跨会话全文检索 |
| `:replay [n\|all]` | 按轮重放当前会话 |
| `:e <路径>` `:w` `:q` `:q!` | 打开 / 保存 / 关闭文件缓冲 |
| `:cd <目录>` / `:root` | 文件树切换目录 / 回到启动目录 |
| `:tabnew` / `:tabclose` | 新建 / 关闭标签 |
| `:policy [ask\|never]` / `:auto [clear]` | 审批策略 / 本标签自动允许名单 |
| `:settings` / `:config` / `:log` | 设置面板 / 配置文件位置 / 被隔离的宿主日志 |
| `:help` | 全部命令 |

完整键位与流程见 **[docs/OPERATIONS.md](docs/OPERATIONS.md)**，安装排障见
**[docs/QUICKSTART.md](docs/QUICKSTART.md)**。

## 安全模型

- **审批是安全边界**：默认 `ask`；`y` 允许一次、`a` 本标签记住该工具、`n` 拒绝、`Esc` 取消。
  `:policy never` 会关闭审批，只在明确知道风险时使用。
- **`a` 是按工具名记住，不是按参数**：同一工具的下一次调用（参数可能不同）也会自动放行；
  它只对当前标签的会话有效，不会跨标签继承。
- **不可信文本不过终端**：模型回答、工具输出、文件名、文件内容、会话标题、设置字段和审批理由
  都会经过 `src/term/sanitize.js`，剥离 ESC/OSC/DCS、控制字节和 `\r`，再进入帧。
- **文件读写走宿主 fs**：`:e` / `:w` 使用 DSH 的 sandboxed `fs`；`:attach` 是用户显式指定的路径，
  直接读取并上传给模型（图片/文件都可能是敏感内容，发送前请确认）。
- **relay 是本机边界**：`$DSH_HOME/clinode/bridge.sock`，目录 `0700`、socket `0600`，
  **没有 token 或密钥校验**；不要把它暴露到网络路径，也不要在不可信的多用户机器上运行。
- **单写者**：被另一个进程占用的会话在终端里是只读的；发送会被明确拒绝，而不是偷偷新建会话。

## 架构

```text
src/plugin.js       Cordis 入口：装配、标签、命令表、渲染调度、崩溃与信号
src/ui/             workspace 状态机、Markdown、设置面板
src/term/           宽度、按键/粘贴、备用屏 diff、OSC 52、stdout 隔离、文本清洗
src/rail/           WORKSPACES → SESSIONS 侧栏（原型补丁挂载，不改 workspace.js）
src/dsh/            会话生命周期、回放、身份、失败归类、自检、状态、设置、附件
src/bridge/         本机 Unix socket relay：长度前缀帧、环形缓冲、背压、断线重连
test/              10 套测试（1,114 项断言 + 40,550 压力用例）
```

`src/` 内不 import 任何 `dsh` 包，也不假设自己被装在哪里：运行时路径由 `$DSH_HOME`
（默认 `~/.dsh`）解析，自身位置用 `import.meta.url` 推导。

设计取舍、启动时序、渲染管线与不可变量见 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**；
踩坑和内部版本演进见 **[docs/HISTORY.md](docs/HISTORY.md)**。

## 配置

单个 JSON 文件，只放**键位**和**布局**；模态语法（`i` / `:` / `Enter` / `Esc` / `Ctrl-C`）
固定不可改：

```json
{
  "keys": { "rail": "w", "newTab": "ctrl-n", "nextTab": "ctrl-p", "scrollUp": "ctrl-u", "scrollDown": "ctrl-d" },
  "ui": { "maxInputRows": 6, "railOnStart": true, "hostLog": true, "replayTurns": 20, "bridge": true }
}
```

位置：`$DSH_HOME/clinode/config.json`（默认 `~/.dsh/clinode/config.json`）。
未知键和非法值不会阻止启动，只会降级为默认值并把警告写进对话区。

运行时数据落在 `$DSH_HOME/clinode/`：`tabs.json`（标签恢复）、`host.log`
（被隔离的 stdout）、`bridge.sock`（relay）。

## 已知限制

- **Web / 终端会话索引还不是同一批**：TUI 新建的会话没有调用
  `workspace.attachSession`，因此 Web 侧栏可能不列出它们；TUI 自己的侧栏按 cwd 兜底仍能看到。
  这是下一阶段的 P1，不是 1.0.1 的修复项。
- **双端实时镜像不对称**：Web 侧的 `dsh-clinode/bridge` 只发布、不订阅；谁先绑定 socket
  谁发布。TUI↔TUI 可以只读旁观，Web 实时跟随 TUI 目前不成立。
- **平台**：Linux 优先；macOS 应可用；Windows 未验证，且依赖 `/dev/tty`、Unix socket 和
  ANSI 终端，不承诺可用。
- **交互**：没有鼠标、终端内图片渲染、主题、输入框行内编辑/撤销；`:grep` 只取第一页。
- **编辑器**：文件缓冲是基础编辑器，没有 undo/搜索/多光标；`:e` 不会覆盖未保存的 buffer。
- **relay 无鉴权**：本机同用户可访问；不要暴露到网络。
- **预览**：`npm run preview` 只是离屏一帧，不代表真实终端的所有能力（OSC 52、图片协议等）。

## 路线图

按优先级，不承诺日期：

1. **P1 会话归属**：TUI 创建的会话登记到 workspace，让 Web 侧栏和终端看到同一批会话。
2. **P1 管道与状态**：多标签恢复时把管道草稿落到活动标签；rail 状态收进 tab。
3. **P1 生命周期**：信号/退出钩子更早注册；关标签清理 relay 与审批；stderr 隔离。
4. **P2 bridge 强化**：握手超时、字节级预算、`lag` 后自动 resnapshot。
5. **P2 平台与交互**：Windows 调研、kitty/sixel 图片、输入行内编辑/undo、`:grep` 分页。
6. **工程化**：lint/typecheck、boot 进 CI、GitHub Release 自动化。

## 开发

```bash
npm run test:unit     # sanitize / keys / rail / render / restore / host / bridge
npm run test:stress   # 40,550 个属性与模糊用例（固定种子）
npm test              # unit + stress
npm run preview       # 离屏渲染一帧，检查布局
npm run test:boot     # 真机启动检查（需要可用的 dsh 安装）
```

CI 在 Node 22/24 上跑 unit + stress + `npm pack --dry-run`；boot 需要真实 `dsh`，默认手动跑。

## 参与

- 提交前跑 `npm test`；涉及渲染的改动请附 `node scripts/render-preview.mjs` 的输出。
- 约定见 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题走 [SECURITY.md](SECURITY.md) 的私密渠道。
- 行为准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 变更记录见 [CHANGELOG.md](CHANGELOG.md)，1.0.1 的发布说明见
  [docs/RELEASES/1.0.1.md](docs/RELEASES/1.0.1.md)。

## 许可证

**[MPL-2.0](LICENSE)** — 文件级 copyleft：分发修改过的 MPL 文件时，需要保持 MPL-2.0
并公开对应源码；可以把本项目与其他许可证的代码组合成更大的作品（larger work），
不要求整体开源。没有网络使用条款。

Copyright (C) 2026 dsh-clinode contributors.

MPL-2.0 同时提供专利授权；商标权不随许可证授予。

# dsh-clinode

[English](README.en.md) · 中文

**A vim-style terminal workspace for DeepSeek Harness** — chat, tool calls, sessions and files, in one process, with no browser and no HTTP.

[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-informational.svg)](package.json)
[![CI](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml/badge.svg)](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-clinode.svg)](https://www.npmjs.com/package/dsh-clinode)

把 DSH 网页版的能力面在终端里重做一遍：一个 vim 式工作区，对话、工具调用、会话、文件树全在终端内。

形态是 **Cordis bundle 插件**：`dsh` 启动时把它作为一行 `insert` 合成到 `dsh-base` 之上，
Agent、Session 存储与 UI 跑在**同一个进程**里——没有 Host、没有 HTTP 服务、没有浏览器鉴权，
因此也不存在会随宿主版本过期的传输层。

---

## 特性

| 面 | 能力 |
| --- | --- |
| 工作区 | `WORKSPACES n/m` 侧栏：工作区 → 历史会话，`Enter` 恢复，`o` 把文件树切到该工作区 |
| 对话 | 流式输出、工具块（调用 + 结果合并、可折叠）、exit code、轮次失败原因、`Ctrl-U/D` 滚动 |
| Markdown | 标题/列表/引用/分隔线、代码块语法高亮、diff 着色、管道表格对齐、行内样式 |
| 附件 | `:attach <路径>` 把图片或文件加入下一条消息，发送前上传，上传失败不发送 |
| 输入 | 括号粘贴（多行不截断）、输入框按需长高、键位可配置 |
| 复制 | `y` 经 OSC 52 把选中条目推到终端剪贴板 |
| 审批 | 弹窗出现时 `y` / `a` / `n` / `Esc` 在**任意模式**下优先，不会被写进草稿；`Esc` 取消但不退出当前模式 |
| 管道 | `git diff \| dsh clinode` 预填进输入框，`Enter` 才发送 |
| 会话 | `:session` 列表、`:grep` 跨会话检索、`:replay` 按轮重放、退出后恢复标签 |
| 多标签 | 每个标签一个 Workspace + 一个 Conversation，后台轮次继续写自己的记录 |
| 跨进程 | 第二条终端可通过本地 relay 实时旁观第一条的 token（`readOnly` 视图） |

## 安装

需要 Node `^22.19 || >=24` 以及已安装的 `dsh`。

```bash
# 1) 从 registry
dsh plugin --profile clinode add dsh-clinode

# 2) 从本地 tgz
npm pack --pack-destination .dist
dsh plugin --profile clinode add .dist/dsh-clinode-1.0.1.tgz

# 3) 开发（源码改动立即生效，写入沙箱 profile）
npm run dev:profile
DSH_HOME=$PWD/.dev/home dsh clinode
```

`dsh plugin add` 之后，profile 的 `package.json` 里会有 `dsh.profile.bundles: ["@deepseek-ai/dsh-base", "dsh-clinode"]`，
启动时 `cordis.patch.yml` 会把两行 insert 进插件树：`workspace`（文件树要的 registry）与 `clinode`（本插件）。

> **tgz 是快照。** 改了 `src/` 必须重新 `npm pack` + `add`，否则跑的还是旧代码
> （典型症状：启动即 `ERR_MODULE_NOT_FOUND`）。

## 快速开始

```bash
dsh clinode                       # 打开工作区
dsh clinode --help                # 启动器帮助；注意 `dsh --profile clinode --help` 会把 --help 交给 app
git diff | dsh clinode            # 把 diff 预填进输入框
```

> 审批弹窗出现时键盘归审批：`y` 允许一次、`a` 本会话允许、`n` 拒绝、`Esc` 取消。
> 这组键优先于 INSERT 输入与侧栏，不会被写进草稿。

首次进入是 **NORMAL** 模式，底部状态栏随模式变化，`:help` 列出全部命令。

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
| `:policy [ask\|never]` / `:auto [clear]` | 审批策略 / 本会话自动允许名单 |
| `:settings` / `:config` / `:log` | 设置面板 / 配置文件位置 / 被隔离的宿主日志 |
| `:help` | 全部命令 |

完整键位与流程见 **[docs/OPERATIONS.md](docs/OPERATIONS.md)**，安装排障见 **[docs/QUICKSTART.md](docs/QUICKSTART.md)**。

## 配置

单个 JSON 文件，只放**键位**和**布局**，模态语法（`i` / `:` / `Enter` / `Esc` / `Ctrl-C`）固定不可改：

```json
{
  "keys": { "rail": "w", "newTab": "ctrl-n", "nextTab": "ctrl-p", "scrollUp": "ctrl-u", "scrollDown": "ctrl-d" },
  "ui": { "maxInputRows": 6, "railOnStart": true, "hostLog": true, "replayTurns": 20, "bridge": true }
}
```

位置：`$DSH_HOME/clinode/config.json`（默认 `~/.dsh/clinode/config.json`）。
未知键和非法值不会阻止启动，只会降级为默认值并把警告写进对话区。

运行时数据全部落在 `$DSH_HOME/clinode/`：`tabs.json`（标签恢复）、`host.log`（被隔离的 stdout）、`bridge.sock`（relay）。

## 目录结构

```
src/plugin.js     Cordis 入口：装配、标签、命令表、渲染调度（唯一的副作用发生地）
src/ui/           workspace（布局/模态/按键状态机）、markdown 渲染、设置面板
src/term/         宽度计算、raw 输入与粘贴、备用屏 diff、OSC 52、stdout 隔离
src/rail/         WORKSPACES→SESSIONS 侧栏（原型补丁挂载，不改 workspace.js）
src/dsh/          与会话服务对接：conversation、回放、持久化、失败归类、自检
src/bridge/       本地 Unix socket relay：长度前缀帧、环形缓冲、慢消费者丢弃、断线重连
test/             10 套测试（1,114 项断言 + 路径守卫 + 40,550 个压力用例）
scripts/          离屏预览、开发 profile
docs/             操作手册、快速上手、设计取舍记录
```

`src/` 内不 import 任何 `dsh` 包，也不假设自己被装在哪里：运行时路径由 `$DSH_HOME`（或 `~/.dsh`）解析，
自身位置一律通过 `import.meta.url` 推导。

模块职责、启动时序、渲染管线与必须守住的不变量，见 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**。

## 开发

```bash
npm run test:unit     # sanitize / keys / rail / render / restore / host / bridge
npm run test:stress   # 40,550 个属性与模糊用例（固定种子）
npm test              # 以上全部
npm run preview       # 离屏渲染一帧，检查布局
npm run test:boot     # 真机启动检查（需要可用的 dsh 安装）
```

## 平台与已知限制

- 主要在 Linux 上开发与验证；macOS 应可用，**Windows 未验证**（无 `/dev/tty`，管道输入会直接报错退出）。
- relay 是**本机** Unix socket，靠 `0700` 目录与 `0600` socket 保护，**没有 token 或密钥校验**。
  不要把它暴露到网络路径上。
- 被另一进程占用的会话在这里是只读的：发送会被明确拒绝，而不是偷偷新建一个会话。

## 许可证

**[MPL-2.0](LICENSE)** — 文件级 copyleft：分发修改过的 MPL 文件时，需要保持 MPL-2.0
并公开对应源码；可以把本项目与其他许可证的代码组合成更大的作品（larger work），
不要求整体开源。没有网络使用条款。

Copyright (C) 2026 dsh-clinode contributors.

MPL-2.0 同时提供专利授权；商标权不随许可证授予。

# 架构

本文描述 `dsh-clinode` 的运行形态、模块边界与几条必须守住的不变量。
只讲**代码里真实存在的结构**；设计取舍的历史原因见 [HISTORY.md](HISTORY.md)。

## 1. 形态与边界

它是 **Cordis bundle 插件**，不是独立程序：

- `package.json` 没有 `bin`；`dsh clinode` 里的 `clinode` 是 **profile 名**。
- `cordis.patch.yml` 在 `dsh-base` 之上 insert 两行：`workspace`（文件树要的 registry）与 `clinode`（本插件）。
- `src/plugin.js` 导出 `name = 'clinode'` 与 `inject = [agents, sessions, agentDefaultModel, fs,
  workspaceRegistry, llm, sessionQuery, approval, attachments, settings]`，由 `apply(ctx)` 装配。

**进程内、无传输层**：Agent、Session 存储、客户端状态与终端 UI 同进程。没有 Host、没有 HTTP 服务、
没有浏览器鉴权——因此也不存在会随宿主版本过期的协议。

## 2. 组件图

```
                       ┌──────────────────────────┐
   dsh profile ───────▶ │  src/plugin.js  (apply)  │  唯一的编排者
                       └────────────┬─────────────┘
             ┌──────────────┬───────┼────────┬──────────────┐
             ▼              ▼       ▼        ▼              ▼
        src/term/       src/ui/  src/rail/ src/dsh/     src/bridge/
        (原语)        (状态机)  (侧栏)   (会话对接)    (跨进程 relay)
             │              │       │        │              │
             └──────────────┴───────┴────────┴──────────────┘
                                    │
                       宿主服务：agents / sessions / fs / llm /
                       sessionQuery / approval / attachments / settings
```

`src/` 内部不 import 任何 `@deepseek-ai/*` 包，也不假设自己被装在哪里：
运行时路径由 `$DSH_HOME`（默认 `~/.dsh`）解析，自身位置一律 `import.meta.url`。

## 3. 启动时序

`apply(ctx)` 的顺序是有意的，改动前先读注释：

1. `loadConfig()` —— 只读键位与布局；模态语法不可配置。
2. `mountRail()` —— 侧栏是应用的一部分，不是启动参数。
3. `readPipedInput()` —— stdin 是上下文不是按键；有管道时再从 `/dev/tty` 抢回键盘。
4. `quarantineStdout()` —— 接管 `process.stdout`，非 painter 写入进环形缓冲 + `host.log`。
5. `startBridge()` —— 起本地 relay；失败只记日志，绝不阻止应用启动。
6. `new Screen()` / `new Workspace()`，注册崩溃与信号钩子。
7. 建第一个标签，`stagePipe()` 预填管道内容（必须在此之后，否则草稿落在被替换的实例上）。
8. `screen.start()` —— 备用屏 + raw mode，此后按键立即可用。
9. `loadState()` 恢复标签条：每个标签先 `seedTab` 再 `loadSession`（重放历史 + 接续上下文）。
10. `inspectServices()` / `readHostVersion()` —— 首帧就报出宿主能力缺口。
11. `refreshRail()` —— 在首帧之后读会话列表（`listSessions()` 可能耗时数百毫秒）。
12. `launchRoot()` —— 从 `$HOME` 启动时改按最近工作区开树。

## 4. 渲染管线

```
按键/事件 ──▶ scheduleRender()  (16ms 去抖，合并突发事件)
                     │
                     ▼
          workspace.render(size) ──▶ { lines, cursor }
                     │
                     ▼
          screen.paint(lines, cursor)
                     │
                     └─ 只重绘 frame[row] !== previous[row] 的行，整帧合并为一次 out.write
```

- `Workspace` 是**纯状态机**：无定时器、无 I/O、不做节流；同样的状态 + 同样的尺寸必然得到同一帧。
- 模型回答、工具输出、文件名、文件内容、会话标题和设置字段都是不可信文本，进入帧之前一律经过
  `src/term/sanitize.js`：ESC/OSC/DCS、C0/C1 控制字节被剥离，`\r` 丢弃，tab 按显示列展开。
  Markdown 的 SGR 在清洗之后由本插件生成，因此帧里的颜色都是自己的。
- 布局：顶栏 1 行 + 主体 `rows - 2 - inputRows` + 输入区 + 状态行；
  左栏宽 `clamp(22, 46, ⌊columns × 0.32⌋)`，右栏是 **panel → buffer → picker → chat 四选一插槽**。
- 折行不在 `ui/markdown.js` 里做，而由 `term/width.js` 的 `wrapAnsi` 按**显示宽度**处理。

## 5. 数据模型（Workspace）

| 字段 | 含义 |
| --- | --- |
| `chat` / `chatCursor` | 对话条目与当前选中项（单选，没有 VISUAL 多选） |
| `scroll` | 距底部的行数；`push()` 归零 |
| `nodes` / `cursor` / `cwd` | 文件树与当前根 |
| `buffer` | 打开的文件（`dirty` / 行号 gutter / `:w` 落盘） |
| `panel` | 设置面板实例 |
| `picker` | 会话列表或跨会话检索结果 |
| `approval` | 待决的审批请求 `{ request, resolve }` |
| `readOnly` / `bridge` | 会话被其他进程占用时的只读视图与 relay 状态 |
| `mode` | `NORMAL` / `INSERT` / `COMMAND` |
| `tab.staged` / `tab.autoApproved` | 附件与 `a` 白名单属于标签，不属于进程 |

## 6. 按键路由

- `plugin.js` 先拦截**标签级**按键（`Ctrl-N` / `Ctrl-P`），它们不进模态，任何弹窗都吞不掉。
- 待决审批优先于所有模态、panel、picker、buffer 和侧栏；`render()` 把审批框画在右侧面板之上，
  不允许编辑器把安全决策挡住。
- 其余交给 `workspace.handleKey(key, intents)`；`intents` 是 `plugin.js` 定义的一张**意图表**，
  是所有副作用（会话、文件、设置）的唯一入口。
- `ui/` 只产出意图，不直接调宿主服务；单键处理异常被 try/catch 兜住并写 `host.log`。
- 粘贴是**事件**不是按键：`term/input.js` 把括号粘贴整体成一个 `{ type: 'paste' }`，
  其换行是内容，绝不当 Enter。

## 7. 会话生命周期

`src/dsh/conversation.js` 是唯一直接调 `agents` / `sessions` 的模块：

| 操作 | 行为 |
| --- | --- |
| `send(text, parts)` | 懒建 agent（`agents.create`）→ `followup(userMessage)`；回答只走流式增量 |
| `adopt(id)` | `agents.resume({ resumeSessionId })`；**失败无副作用**，成功才 `release()` 旧 handle |
| `cancel({ keepInbox })` | 停止当前轮但保留排队消息 |
| `setModel(spec)` | 先解析路由再丢弃旧 agent，名字写错时当前会话不受影响 |
| `dispose()` | 优先 `handle.dispose()`，退化时 `sessions.flush` |

三个监听：`agent/assistant-stream`（增量）、`approval/request`（无人接管时回 `unavailable`）、
`session/event`（`turn/start` → working，`turn/end` → idle 并触发 `persist()`）。

**实时与回放共用一套映射**（`dsh/replay.js`）：`liveEntries()` 处理增量事件，
`replayEntries()` 按轮切分历史，两者产出的条目形状一致——所以恢复出来的记录和刚聊完的长得一样。

## 8. 身份与只读

`Workspace` 只负责显示，**"这个标签代表哪个 session"记在 `tab.identity`**，规则集中在 `dsh/identity.js`：

- 只有**成功 resume**、**首次发送**或 `:new` 能改身份；
- 恢复失败时保留原身份与原对话，不静默新建会话（这正是早期"丢标签"bug 的根因）；
- 会话被另一进程占用时（`busy`）降级为**只读 + follow**：发送被明确拒绝，而不是写坏别人的日志。

## 9. relay 协议

`src/bridge/` 在 `$DSH_HOME/clinode/bridge.sock` 上提供本地旁观通道：

- 帧格式 `[u32 BE 长度][JSON]`，`MAX_FRAME = 1 MiB`，`MAX_CHUNK_TEXT = 64 KiB`。
- 服务端 → 客户端：`welcome` `frame` `event` `lag` `reset` `pong` `bye` `ping`；
  客户端 → 服务端：`hello` `pong` `ping`。
- 环形缓冲 8192 帧 / 4 MiB，`hello.since` 可补发缺口；缺口已滚出则发 `reset`，客户端重取快照。
- 慢订阅者：先合并、后丢弃，并补一条 `lag`；写入积压超过 512 KiB 时等 `drain`。
- 客户端断线按 `[100, 200, 500, 1000, 2000, 5000] ms` + 20% 抖动重连。
- **没有 token 校验**：安全边界是 `0700` 目录 + `0600` socket + 本机 Unix socket。详见 [SECURITY.md](../SECURITY.md)。

## 10. 终端层不变量

- 宽度按**码点**计算（宽字符 2、组合字符 0）；`truncate()` 绝不劈开宽字符。
- `screen.paint()` 只写脏行，整帧一次 `write`；光标位置钳制在可视区内。
- `stdout` 被接管：任何非 painter 的写入都进隔离缓冲，不会撕开已绘制的帧。
- 退出、崩溃、`SIGINT`/`SIGTERM`、乃至任意 `process.exit` 都必须恢复备用屏与 raw mode。
- 剪贴板走 OSC 52，按 UTF-8 字节裁到 100 KiB（终端普遍有上限）。
- 所有不可信文本在进入帧之前经过 `sanitize.js`；只允许本插件自己生成的 SGR。

## 11. 失败处理

| 场景 | 策略 |
| --- | --- |
| `uncaughtException` | 先 `screen.stop()` + `restoreStdout()`，栈写 stderr 与 `host.log`，`exit(1)` |
| `unhandledRejection` | 记日志 + 状态行提示，**不退出**（通常是已处理但忘记 await 的 promise） |
| 单键处理抛错 | 捕获、写 `host.log`、状态行提示，终端继续可用 |
| 宿主服务缺失 | `inspectServices()` 在首帧列出缺失的 `service.method` |
| 目录读取失败 | 在对话区说明原因，而不是留一个空面板 |
| 会话恢复失败 | 保留当前内容与身份，说明是 busy / missing / 其他 |

## 12. 目录职责

| 路径 | 职责 |
| --- | --- |
| `src/plugin.js` | 装配、标签、意图表、渲染调度、崩溃与信号处理 |
| `src/config.js` | 唯一配置文件的解析与校验（键位 + 布局） |
| `src/term/width.js` | ANSI 感知的宽度、截断、折行 |
| `src/term/sanitize.js` | 剥离 ESC/OSC/DCS 与控制字节，展开 tab，保证不可信文本不能指挥终端 |
| `src/term/input.js` `keys.js` | 跨 chunk 的按键/粘贴解码 |
| `src/term/screen.js` | 备用屏、raw mode、脏行 diff、光标 |
| `src/term/stdout.js` | stdout 隔离与回读 |
| `src/term/stdin.js` | 管道读入与 `/dev/tty` 接管 |
| `src/term/clipboard.js` | OSC 52 序列 |
| `src/ui/workspace.js` | 布局、模态、按键、渲染（纯状态机） |
| `src/ui/markdown.js` | 块级分块 + 行内样式 + 代码高亮 |
| `src/ui/settings-panel.js` | 设置面板的编辑状态 |
| `src/rail/*` | 侧栏的模型、视图、按键、挂载（原型补丁，不改 workspace.js） |
| `src/dsh/conversation.js` | 会话生命周期（唯一调 `agents`/`sessions` 的地方） |
| `src/dsh/replay.js` | 实时与回放共用的事件→条目映射 |
| `src/dsh/identity.js` | 标签与会话的身份规则 |
| `src/dsh/session-state.js` | `tabs.json` 的原子读写 |
| `src/dsh/self-check.js` | 宿主能力表与版本检查 |
| `src/dsh/host-log.js` | 被隔离日志的落盘（上限 256 KiB） |
| `src/bridge/*` | 协议、服务端环形缓冲、客户端重连、事件发布白名单 |

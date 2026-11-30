# 设计取舍与踩坑记录

> 本文是公开发布前的开发记录，按阶段写成，**历史性质**。文中的版本号（`0.1.0-alpha`、
> `1.0.0`、`1.1.0`、`2.0.0`）是**内部编号**，从未发布到 registry；公开发布线从 `1.0.0` 起算，
> 两者不是同一套编号。文中出现的 `<repo>`、`<workspace>` 是原开发机路径的占位符，行号与目录名以当前源码为准。
>
> 想了解项目定位与安装：看仓库根目录的 **[README.md](../README.md)**。
> 想知道怎么用：看 **[OPERATIONS.md](OPERATIONS.md)**（键位、命令、配置、排障）。
> 想快速上手：看 **[QUICKSTART.md](QUICKSTART.md)**。

## 项目是什么

| 面 | 能力 |
| --- | --- |
| 工作区 | `WORKSPACES n/m` 侧栏：工作区 → 历史会话，`Enter` 恢复，`o` 把文件树切到该工作区 |
| 对话 | 流式输出、工具块（调用+结果合并、可折叠）、exit code、turn 失败原因与停止、`Ctrl-U/D` 滚动 |
| Markdown | 标题/列表/引用/分隔线、**代码块语法高亮**、diff 着色、管道表格自动对齐、行内代码/粗体/斜体/链接 |
| 附件 | `:attach <路径>` 把图片或文件加入下一条消息；发送前上传，失败不发送 |
| 输入 | 括号粘贴（多行代码不截断）、输入框按需长高、键位可在配置文件里改 |
| 复制 | `y` 把选中条目（回答原文 / 工具完整输出）经 OSC 52 推到终端剪贴板 |
| 管道 | `git diff \| dsh clinode` 把 stdin 预填进输入框，`Enter` 才发送 |
| 宿主日志 | 隔离日志同时落盘到 `$DSH_HOME/clinode/host.log`（有上限、可关） |
| 停止 | 运行中按 `Ctrl-C` 停止本轮，排队消息保留；空闲时才清空/退出 |
| 命令 | `:attach` `:att` `:drop` `:model` `:new` `:session` `:find` `:grep` `:policy` `:auto` `:log` `:config` `:cd/:root` `:e` `:w/:q` `:help` |
| 审批 | `approval/request` 直连，底部黄色模态框：`y` 允许一次 / `a` 本会话允许 / `n` 拒绝 / `Esc` 取消 |
| 多标签 | 每个标签一套 Workspace + Conversation；`Ctrl-N` 新建、`Ctrl-P` 切换、`:tabclose` 关闭，后台标签继续流式接收 |
| 搜索 | `:find <文本>` 命中后自动跳转，`n`/`N` 在命中间走，命中处反色高亮 |
| 高亮 | JS/TS/Python/Shell/YAML/JSON/Go/Rust/SQL/HTML/CSS/diff |
| 恢复 | 退出时记住标签与会话 id（`$DSH_HOME/clinode/tabs.json`），下次启动回放历史并接续上下文 |

渲染是 **ANSI 安全**的：所有宽度/换行/截断都按可见 cell 计算，颜色不参与排版，
所以中英混排、彩色代码块和表格不会把边框撑歪（`test/render.test.mjs` 守着这条线）。

## 状态

| 阶段 | 内容 | 结论 |
| --- | --- | --- |
| P0 | 承重墙 | bundle 能组装挂载；文件树能列；会话通道能建 |
| P1a | 终端框架 | alt-screen + raw mode + 脏行重绘；vim 模态；树/对话/状态三区；`58` 个状态测试 |
| P1b | 连真实模型 | **通过**：走 `deepseek-account` 账号路由拿到真实回复 |
| P2 | Markdown 与附件 | 高亮/表格/diff 渲染；`:attach` 真实上传图片并让模型看见（实测回复描述了截图内容） |

### 2.0.0：跨进程的 token 转发

1.1.0 把"被占用"说清楚了，但它只是只读：另一进程继续写，终端看不到进度。
2.0 增加了**本地桥**：谁拥有 Agent，谁就在本进程内把 `agent/assistant-stream`
的 token 帧和 UI 事件发布到 `$DSH_HOME/clinode/bridge.sock`；另一个进程作为
客户端订阅，只读跟随。宿主的单写者规则没有被破坏——桥只读不写。

| 部件 | 职责 |
| --- | --- |
| `src/bridge/protocol.js` | 4 字节长度前缀 + JSON；1 MiB 帧上限；增量解码，任意字节切分等价 |
| `src/bridge/publish.js` | 宿主帧 → 线帧（文本/推理/起止）、事件筛选与 16 KiB 截断 |
| `src/bridge/server.js` | Unix 套接字发布端：环（8192 帧 / 4 MiB）、每订阅者队列（8192 帧 / 2 MiB）、背压水位、慢消费者丢弃 + `lag`、心跳 |
| `src/bridge/client.js` | 订阅端：`since` 续传、重连退避、序号去重、`reset` 后重取快照 |
| `src/bridge/runtime.js` | 桥的挂载：`agent/assistant-stream` + `session/event` → 发布端 |
| `src/bridge/plugin.js` | 独立插件入口 `dsh-clinode/bridge`，供 web profile 装载发布端 |

终端侧：只读标签会自动订阅本 home 的桥，状态行显示 `只读·跟随`，token 实时长出；
桥不在（web 未装/未重启）时退回快照，`r` 手动重连。

### 1.1.0：恢复是真的恢复，占用是明说的只读

1.0.0 装到真机后暴露的两个问题，根因都在"恢复"这条路径上：回放只重建文本骨架；
resume 失败时静默换成一个新会话，把标签指针也改掉。

| 改动 | 为什么 |
| --- | --- |
| 回放改为**事件级重建**：user/assistant 文本 + 工具块按 `callId` 配对 + 轮次边界 + 失败说明 | 真实会话 223 个事件、32 次工具调用，旧回放只出 2 条；工具是主体，不该消失 |
| 按**轮**截断（`ui.replayTurns`，默认 20），截断显式写出来 | 旧的"最多 30 条消息"会在轮中间截断，且不说 |
| `adopt` **不再回退 create**：resume 失败只返回 `busy/missing/other`，不动当前会话 | 换号就是"聊过的对话在磁盘上、但没有任何指针"的成因 |
| **标签身份**独立于活着的 Agent：只有 resume 成功 / 首次发送 / `:new` 才改 | 失败后再也不会覆盖 `tabs.json` |
| 被占用 → **只读 + `r` 重连**，发送被拒绝并说明原因；`:session` 里标 `⛔` | 双开同一会话在宿主写锁下不允许，必须说出来而不是假装成功 |
| `:replay [n|all]` | 手动按轮重放，只读状态也能用 |

### 1.0.0：第一次正式发布

功能面收敛在这一版：核心循环（发/停/看）闭环，终端深度补齐到"日常不再别扭"。

| 改动 | 为什么 |
| --- | --- |
| OSC 52 复制（`y`） | SSH 下把整段回答或工具输出送进本地剪贴板，不依赖 X11 转发 |
| 隔离日志落盘 | 进程被 SIGKILL 时退出钩子不执行，只有边跑边写才能留下现场 |
| 管道注入（`stdin → 输入框`） | `git diff \| dsh clinode` 这类工作流；预填而非自动发送，避免一轮被悄悄花掉 |
| `truncate` / `wrapAnsi` 窄宽修复 | 1 列宽遇双宽字符不再输出超宽行；`max<=1` 不再溢出 |
| 宽表补齐 emoji 段 | 麻将/扑克/圈字母曾被当成 1 格，导致右侧分栏错位 |
| 五套测试 + 40,550 个压力用例 | 从"逐条举例"升级为"对输入族断言不变量" |

### 0.1.0-alpha.3：把核心循环补全

alpha.2 之后的一轮评审确认：功能面已经闭环，缺的不是面板，是三条不属于"界面"的必修课。
这一版把它们补齐。

| 优先级 | 改动 | 不修的后果 |
| --- | --- | --- |
| P0 | **停止一轮**：`agent.cancel({kind:'user'})`，运行中 `Ctrl-C` 停本轮并保留排队输入 | 跑飞时只能杀进程，正在写的对话一起丢 |
| P0 | **挂载自检**：启动时核对 10 个服务的方法形状并读宿主版本，缺失项第一屏具名写出 | 宿主升级后在第一轮中途抛栈，看着像"模型坏了" |
| P1 | **括号粘贴 + 多行输入**：`\x1b[?2004h` 模式、有状态解码器、输入框按需长高 | 粘多行代码只发出第一行，而且看起来像已接收 |
| P1 | **跨会话检索** `:grep`：走 `sessionQuery.searchSessions`，命中进选择器，`Enter` 恢复 | "我在哪见过这句"只能靠翻会话 |
| P2 | **配置文件** `$DSH_HOME/clinode/config.json`：非语法键绑定、输入行上限、侧栏默认开关 | 键位写死，键位空间用尽后无法扩展 |
| P2 | **审批白名单 `a`**：本会话内该工具自动回 `allowed-once`，状态行 `autoN`、`:auto` 可查清 | 同一工具反复弹窗，或用 `:policy never` 一刀切放开 |
| P2 | **工具块合并**：按 `callId` / `toolCallId` 把调用与结果合成一个可折叠块 | 一次工具调用占两行两处，读一轮要自己对号 |

### 0.1.0-alpha.2 修了什么

一轮交叉评审把"文档里说得很清楚、代码里其实没做到"的地方逐条对齐了：

| 优先级 | 改动 | 不修的后果 |
| --- | --- | --- |
| P0 | 重新 `npm pack` 并升到 `0.1.0-alpha.2` | `.dist` 里的 alpha.1 缺 5 个模块，安装即 `ERR_MODULE_NOT_FOUND` |
| P0 | 保存 `AgentHandle`，切换/恢复/关标签都 `dispose()` | 每开一个新会话就留一个注册中的 Agent，进程活多久留多久 |
| P1 | `splitCells` 复用 `stringWidth`/`ansiEnd`，删掉自抄的宽度表 | 标题带 emoji 变体选择符时把分隔线推歪；SGR 每条多算 3~4 列 |
| P1 | `process.on('exit')` 还原终端 | 抛错退出后留在 alt-screen + raw mode，像是终端卡死 |
| P1 | 被拦下的 stdout 写入回调其 callback | 传 callback 的调用方等一个永不到来的回调，永久挂起 |
| P2 | `:model` 先解析路由（`provider/model` 或唯一模型名），再收掉旧 Agent | 换 provider 的模型仍发往旧路由；写错还会顺手拆掉当前会话 |
| P2 | 冷启动只建一次树；rail 按真实树根分组 | 同一目录 listDir 两次；从 `$HOME` 启动时侧栏没有 `*` 且全折叠 |
| P3 | 新增 `:log`；隔离缓冲从"只写"变成"可读" | 被隔离的日志静默丢失，排查时少一行关键信息 |
| P3 | 文档对齐：测试数、P1f 措辞、恢复实现、"下一步" | 读者按文档操作会得到错误结论 |

### P0 的三面墙（其中一面要打折扣）

1. **bundle 组装并挂载** — 立住。98 行挂载，服务全部到位。
2. **会话通道** — 半立住。Agent 能建、`session/event` 能收到（一轮 14 个事件），
   但那一轮**没有拿到模型回复**，`turn/end` 的 reason 是 `MISSING_CREDENTIAL`。
   P0 报告里"真实一轮"的说法过头了，实际只证明了管道通、没证明跑通。
3. **文件树数据源** — 立住。`workspaceRegistry.list()` + `fs.resolve` + `fs.listDir`。

### P1b 实测：真实一轮带工具调用

```
你  用 bash 跑 echo hi 和 pwd，把两行输出都给我
·   bash  echo hi && pwd
·   ↳ hi
AI  两行输出如下：
    hi
    <repo>
```

- 路由：状态栏显示 `deepseek-account/deepseek-flash`
- 工具：`tool/call` 渲染成 `bash  参数`，`tool/result` 渲染成 `↳ 首行`
- 推理：默认不显示（`CLINODE_SHOW_REASONING=1` 才显示），否则每个分片都带前缀，噪音盖住正文
- 审批：`bash` 在这套 base 策略下没有弹窗，直接执行

### P1f 失败可见（把"为什么失败"写在脸上）

这一节写于 P1d 之前：当时以为审批根本没有注册口，于是把"失败"当正解来设计。
P1d 找到 `approval/request` 瀑布之后，第 1、2 条的旧措辞已经不成立（终端里确实会弹
`⚑ 审批请求`），但"失败必须自己解释清楚"这条原则留了下来——它守的是**没人应答的审批**
和**宿主直接拒绝**这两种情况。

三处"看得见的失败"：

1. **启动第一屏**说明能力边界：
   > 审批：approval/request 已接入，y 允许一次 / n 拒绝 / Esc 取消；`:policy` 在 ask/never 间切换。附件：`:attach <路径>` 加入下一条消息。

2. **工具失败时**（`isError`）不是一行 `[error]`，而是分类解释：
   - 审批 → `⚑ 需要审批但没通过：审批请求被拒绝或无人应答，这个工具没有执行（弹窗出现时 y 允许一次 / n 拒绝；:policy 切到 never 可避免中断）— <原始错误>`
   - 权限 / 网络 / 其他 → 各自的 `⚑` 前缀
   分类靠字符串匹配（`failure.js`），所以它给出的是"最可能是哪一类"，不是对宿主内部原因的断言。

3. **命令非零退出**在摘要行上带出来：`↳ bash: ... 只读文件系统  [exit 1]`，且摘要会跳过 `[stderr]`/`[stdout]` 这类流标记，直接取第一条真信息。

实测（`echo hi > /opt/...`，宿主机根分区是 ro）：

```
你 用 bash 执行 echo hi > /opt/clinode-test.txt
▸ bash  echo hi > /opt/clinode-test.txt
▸ ↳ bash: 行 1: /opt/clinode-test.txt: 只读文件系统  [exit 1]
```

### P1e 文件编辑与 `:w` 落盘

打开文件不再把内容塞进对话，而是进入一个真正的缓冲：

```
scratch.txt [+]
❯ 1 HELLOline-one
  2 line-two
  3
NORMAL  3 行  未保存  :w 保存  :q 关闭
```

| 键 | 作用 |
| --- | --- |
| `j/k` `h/l` `0/$` | 行/列移动 |
| `i` / `a` / `o` | 插入 / 追加 / 下方开新行 |
| `x` | 删字符 |
| 方向键 | 在 INSERT 里移动光标（不会被当文本插入） |
| `:w` `:q` `:q!` `:wq` | 写回 / 关（脏则拒）/ 强关 / 写并关 |

实测：编辑 → `:w` → 磁盘字节变成 `HELLOline-one\nline-two\n`（23 B），界面从「未保存」翻成「已保存」；
再改一笔后 `:q` 被拒（`有未保存改动：:w 保存，:q! 强关`），`:q!` 关掉后磁盘仍是上次写入的内容——
**丢弃的编辑确实没落盘**。

写回走的是 `fs.writeText`（服务层原子替换），不自己拼临时文件。

### P1d 四个能力

| 能力 | 实现 | 状态 |
| --- | --- | --- |
| Markdown 渲染 | `src/ui/markdown.js`：围栏代码 `┌─lang/│/└─`、标题 `▌`、列表 `•`、引用 `│`、行内码去反引号 | 实测通过 |
| 会话切换 | `:session` 列表（`sessionQuery.listSessions`），`j/k` 选、`Enter` 恢复 | 实测通过 |
| 逐行滚动 | `Ctrl-E` / `Ctrl-Y` 一行，`Ctrl-U` / `Ctrl-D` 半屏 | 测试覆盖 |
| 审批 | 监听 `approval/request` 瀑布（Agent scope），终端内 `y/n/Esc` 应答 | 已实现（真机未触发到） |

**审批的接缝是 `approval/request` 瀑布事件**（`dsh-user-approval` 的 `decide()` 里
`this.ctx.waterfall(scopeTarget(agent, agent), 'approval/request', req, …)`）。
它不在 `.d.ts` 里，只在运行时字符串上，所以最初误判成"没有注册口"。

现在 `conversation.attach()` 在 **Agent 自己的 scope** 上监听：

```js
agentCtx.on('approval/request', (request) => new Promise((resolve) => { … }))
```

终端里弹出 `⚑ 审批请求：bash — <理由>`，`y` → `allowed-once`、`n` → `rejected`、`Esc` → `cancelled`；
待决期间键盘归审批所有（`i`/`:` 都不会漏进去），状态行显示"审批待决"。

**没触发到真机的一次**：能触发审批的路径是工具带 `sandbox_permissions` 提权，
但模型拒绝用 `danger-full-access`，而工作区内写入本来就不需要审批——所以这条走查只到单测为止。

会话恢复的实现细节值得记一笔：`agents.create({sessionId})` 对已存在的 id 会拒绝，
所以恢复走的是 `agents.resume({resumeSessionId})`（早先试过 `create` 里带 `resumeSessionId`，
这一版会**静默忽略**它、fork 一个没有历史的新会话，正是恢复功能最不能有的 bug）。
恢复与切换都会 `await handle.dispose()` 收掉旧 Agent，而不是只 flush 一下日志。

### P1c 优化（可用性收口）

| 改动 | 为什么 |
| --- | --- |
| `screen.start()` 提前到加载树之前 | 冷启动时快速敲字不再丢 |
| 对话区滚动 `Ctrl-U` / `Ctrl-D` | 长回答看不全，没有回滚就是残废 |
| `Tab` 切栏 + 对话区光标（`j/k`、`Enter` 展开工具块） | 工具的参数和完整输出要能翻出来 |
| 选中标记只打在条目首行 | 否则一条 6 行的消息会有 6 个 `❯` |
| **stdout 独占**：非绘制写入一律隔离 | 账号适配器会 `console.log`，一行日志就能糊掉整屏 |

最后一条是这轮最值钱的坑：

```
[llm-deepseek-account] model listing from https://api.deepseek.com/models loaded 2 model(s)
```

它出现在满屏界面正中间，因为 TUI 用 alt-screen 绘画，而日志写的是同一路 stdout。
现在所有不属于画笔的写入都进隔离缓冲区（保留最近 200 条），界面再也不会被日志污染。

### P1a 交付了什么

- `src/term/screen.js` — alt screen、raw mode、按行 diff 重绘（只重画变化的行）
- `src/term/width.js` — CJK 宽度表（宽字符不劈开、截断/填充按 cell 算）
- `src/term/keys.js` — 一个输入块解码成单键（终端会把 `i你好` 一次送来）
- `src/ui/workspace.js` — 模态状态机 + 三区布局 + 换行
- `src/dsh/conversation.js` — 唯一接触 DSH 会话服务的层
- `src/plugin.js` — 组装：inject 服务、树加载、键路由、退出清理

实测证据：

- 160×40 终端里整屏渲染正确，树栏、对话栏、状态行对齐
- `i` 输入 → 回车发送 → 用户消息进栏、错误行 `✗ MISSING_CREDENTIAL: …` 换行正确
- Ctrl-C 退出后终端完整还原（`RESTORED ok`，`stty size` = 40 160）
- `node test/keys.test.mjs` → 22 passed

### 凭据：已解决（走账号路由）

网页版本的鉴权是 **DeepSeek 账号 OAuth**，`~/.dsh/.credentials.yaml` 里只有
`deepseek-account-platform/device`、`deepseek-account-platform/default` 两条记录，
**没有 API key**。而 bundle 默认走 `llm-deepseek`（API key 适配器），所以：

```
MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"
```

两行在 base 里其实都已挂载，缺的不是"开行"，而是**默认选择指向了 API key 路由**：

```
[acct] providers: deepseek-official, deepseek-account
[acct] deepseek-official models:            ← 没有 key，零模型
[acct] deepseek-account models: deepseek-flash, deepseek-v4-pro
```

所以 `conversation.selection()` 改成按"能列出模型"来挑：`CLINODE_PROVIDER` 指定 >
`deepseek-account` > 其余 provider，且只接受模型列表非空的路由。实测状态栏显示
`deepseek-account/deepseek-flash`，回复正常流式出来。

覆盖方式：`CLINODE_PROVIDER=… CLINODE_MODEL=… dsh clinode`。

## 开发运行

```bash
bash scripts/dev-profile.sh
DSH_HOME=$PWD/.dev/home dsh clinode
```

## 发布到 npm

```bash
npm login
npm publish --access public               # 1.0.0 正式版，直接发 latest
npm view dsh-clinode dist-tags            # 确认 latest 指到 1.0.0
```

`prepublishOnly` 只跑 `test:unit`（1,107 项）；stress 在 CI/release 里另跑。
发布后安装改用 registry 规格：

```bash
dsh plugin --profile clinode add dsh-clinode@1.0.0
```

## 打包与正式安装

```bash
rm -rf node_modules                        # 去掉开发期的软链，否则会被当成依赖
npm pack --pack-destination .dist          # → .dist/dsh-clinode-1.0.0.tgz

dsh plugin --profile clinode add .dist/dsh-clinode-1.0.0.tgz
dsh clinode
```

**改动源码后必须重新 pack。**`.dist/` 里躺着的旧 tgz 是历史快照，不是"最新的包"：
`0.1.0-alpha.1` 那个就是在 `src/` 又改了 5 个文件之后没重打的，装上去会在加载期
`ERR_MODULE_NOT_FOUND`。发布前先核对两件事：

```bash
tar tzf .dist/dsh-clinode-1.0.0.tgz | grep -c '^package/src/'   # 应为源码文件数
node -e "const p=require('./package.json');console.log(p.version)"       # 与 tgz 名一致
```

实测结果：

- 依赖从 `link:<repo>` 变成 `file:…/dsh-clinode-1.0.0.tgz`
- profile 里是**真实副本**（`node_modules/dsh-clinode/` 是目录，不是符号链接），
  删掉工作区目录也不影响它启动
- 包内只有 `package.json`、`cordis.patch.yml`、`README.md`、`src/**`（20 个源码文件；包内共 24 个文件、62 KB），
  无 `.dev/`、无 `node_modules/`、无缓存

**代价**：tgz 装的是快照，改完代码要重新 `npm pack` + `add` 才生效；
开发期想边改边跑，用 `link` 形式或 `scripts/dev-profile.sh`。

alias：

```bash
alias dsh-cli='dsh clinode'
```

## 工具

```bash
npm test                        # 八套单测：1,107 项 + 40,550 个压力用例
node test/keys.test.mjs        # 75 个模态/布局/按键/粘贴/复制测试
node test/rail.test.mjs        # 36 个侧栏测试（含"关闭侧栏帧逐字节不变"）
node test/render.test.mjs      # 53 个排版/Markdown/工具块/会话回放测试
node test/host.test.mjs        # 52 个宿主边界测试（含意图表静态检查）（路由/自检/配置/剪贴板/日志/管道/stdout 隔离）
node test/restore.test.mjs     # 29 个恢复测试（事件映射/身份规则/锁占用分类）
node test/bridge.test.mjs      # 830 个桥压测（协议/发布/环/背压/续传/端到端/跨进程）
node test/boot.test.mjs        # 7 个真机启动检查（装配/首帧/套接字/二次实例）
node test/stress.test.mjs      # 40,550 个属性/模糊/压力用例（固定种子可复现）
node scripts/render-preview.mjs   # 离屏渲染一帧，看布局（终端抓屏不可靠）
```

`host-test` 守的是两件最容易"静默错"的事：`:model` 的路由解析（裸模型名只在唯一
路由下才被接受，重名要写 `provider/model`，写错就报错且**不动**当前会话），以及 stdout
隔离（被拦下的写入仍要回调其 callback、环形缓冲有上限、`:log` 读回来是纯文本）。

## 踩过的坑

1. 插件必须声明 `inject`，否则 `apply` 早于插件树加载，服务全读到 `absent`。
2. `fs` 由 `fs-sandbox` 行提供，而它 inject `sandboxPolicy`；把 `fs` 写进 `inject` 才会等链就绪。
3. 服务键名是 **`workspaceRegistry`**（行 id 叫 `workspace`、包叫 `dsh-workspace`、服务名是第三个名字）。
4. `workspace` 行不在 dsh-base，要自己 insert。
5. 一个 stdin chunk 可能是一串字符，必须解码成单键（`decodeKeys`）。
6. 目录的 `children` 是空数组不等于"已加载"，要用 `loaded` 标志。
7. raw mode 吞掉 SIGINT，Ctrl-C 必须由应用自己处理。
8. 一轮失败必须在对话栏里显示，否则"静默失败"和"正在工作"看起来一样。
9. `agents.create()` / `agents.resume()` 返回的是 **AgentHandle**（`{agent, dispose}`），
   不是 Agent。只取 `.agent` 把 handle 丢掉，等于每切一次模型/恢复一次会话就泄漏一个
   注册中的 Agent；收尾要用 `await handle.dispose()`（它做的不只是 flush：还会 drain
   循环、关会话、从注册表摘掉）。
10. 宽度只能有一套。`rail/view.js` 曾自抄 `charWidthOf`，与 `term/width.js` 在 `U+FE0F`
   和 `U+303F` 上分歧，标题一带 emoji 就把 `│` 推歪；SGR 还会被当成 3~4 个可见列。
   凡是要量宽度，一律走 `stringWidth` / `ansiEnd`。
11. 被拦下的 `process.stdout.write` 必须自己回调 callback，否则调用方挂在
   "永远不来的回调"上——静默挂起比报错难查得多。
12. 冷启动只该建一次树：`openTab()` 里一次 + 启动末尾再一次 = 同一目录 `listDir` 两遍。
13. 终端的"粘贴"不是快速打字：不请求括号粘贴模式（`\x1b[?2004h`），多行粘贴里的换行就是
    Enter，于是只发出第一行；而且解码器必须跨 chunk 有状态（标记、内容、结束符可以分三次到）。
14. 输入框高度是布局问题：body 行数不能写死 `rows - 3`，rail 覆写左栏时也必须问同一个
   `geometry()`，否则多行输入会长到输入区外面去。

## 下一步

1. **双端实时同步**：`agent/assistant-stream` 是宿主标注的进程内发布，跨进程拿不到；要真正同步需要宿主提供事件订阅或走 web 的远程通道。本版只做到"只读 + `r` 重连"，`ui.followMs` 的慢速轮询尚未实现。
2. 输入框的行内编辑：粘贴与多行显示可用，改稿仍只有追加与退格。
3. `:grep` 只取第一页（20 条），宿主的游标未接。
4. 配置未覆盖主题与模态语法键位。
5. 工程化：无 git / lint / CI / lockfile。

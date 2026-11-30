# dsh-clinode 操作手册

> 版本 `1.0.1` · Node `^22.19 || >=24` · MPL-2.0
> 项目定位与安装：看仓库根目录的 **[README.md](../README.md)**。
> 本文件是"怎么用"的单一入口；设计取舍与踩坑记录在 **[HISTORY.md](HISTORY.md)**。

---

## 0. 一分钟上手

```bash
cd <repo>
bash scripts/dev-profile.sh              # 造一个指向本仓库的沙箱 profile
DSH_HOME=$PWD/.dev/home dsh clinode    # 启动
```

进去以后：`i` 输入问题 → `Enter` 发送；`:help` 看命令；`:q` 退出，`Ctrl-C` 会先停掉正在跑的一轮。
粘贴多行代码是安全的：括号粘贴模式下换行是内容，不会被当 Enter 提前发送。

---

## 1. 安装与启动

### 1.1 三种安装方式

| 方式 | 命令 | 生效范围 | 代价 |
| --- | --- | --- | --- |
| 开发（link 源码） | `bash scripts/dev-profile.sh` 然后 `DSH_HOME=$PWD/.dev/home dsh clinode` | 改 `src/` 立即生效 | 只影响沙箱 `.dev/home`，不动真实 profile |
| 本地 tgz | `npm pack --pack-destination .dist` → `dsh plugin --profile clinode add .dist/dsh-clinode-<版本>.tgz` | 装进真实 profile 的副本 | **快照**：改源码必须重打重装 |
| registry 预发布 | `dsh plugin --profile clinode add dsh-clinode@alpha` | 团队共享 | 需要先 `npm publish --tag alpha` |

**装的必须是当前版本**：`.dist/` 里的旧 tgz 是历史快照（`0.0.1`、`0.1.0-alpha.1`），
装它们不会得到本版代码，还会在加载期 `ERR_MODULE_NOT_FOUND`。

### 1.2 启动

```bash
dsh clinode                       # 真实 home
DSH_HOME=/path/to/home dsh clinode # 指定 DSH home（沙箱/多环境）
alias dsh-cli='dsh clinode'       # 常用别名
```

启动目录有讲究：**在 `$HOME` 里启动**时，文件树会自动切到"最近活跃的项目"并在对话栏说明；
用 `:root` 可回启动目录，`:cd <目录>` 可换。

### 1.3 环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_HOME` | DSH 家目录（默认 `~/.dsh`）。状态、会话、凭据都按它分家 |
| `CLINODE_PROVIDER` | 强制首选 provider（如 `deepseek-account`） |
| `CLINODE_MODEL` | 强制首选模型（如 `deepseek-flash`） |
| `CLINODE_SHOW_REASONING=1` | 显示流式推理分片（默认不显示） |
| `CLINODE_PROBE=1` | 启动后打印目录加载结果（排障用） |
| `CLINODE_ACCOUNT_PROBE=1` | 打印各 provider 的模型列表（凭据排障用） |
| `CLINODE_DEBUG=1` | `:session` 时额外打印记录结构（开发用） |

凭据解析顺序：`CLINODE_PROVIDER` → `deepseek-account`（账号 OAuth）→ 其他 provider；
**只接受模型列表非空的路由**，所以只有 API key 的环境不会静默失败。

---

## 2. 界面地图

```
 NORMAL  <repo>  deepseek-account/deepseek-flash   ← 模式 + 目录 + 路由
┌──────────────────────────┬──────────────────────────────────────────────┐
│ WORKSPACES 4/5           │ · dsh-clinode · 系统消息                      │
│❯▾ dsh-clinode *          │ 你 用户消息                                  │
│     · 说明当前目录…       │ AI 助手回答（Markdown 渲染）                  │
│ ▸ demo                   │ ▸ bash  cd /tmp && ls   ← 工具调用（Enter 展开）│
│ ▸ 其他目录                │ ↳ hi                    ← 工具结果摘要        │
├──────────────────────────┴──────────────────────────────────────────────┤
│ > 输入行（INSERT 时出现 >，COMMAND 时出现 :）                             │
│ NORMAL · idle · deepseek-account/deepseek-flash    [i] 输入 [j/k] 移动 …  ← 状态行 + 按上下文的提示 │
└─────────────────────────────────────────────────────────────────────────┘
```

左栏三种视图：**WORKSPACES 侧栏**（默认）、**文件树**（`t` / `o` / `:cd`）、
打开文件后变成**文件缓冲**（带行号与 `[+]` 脏标记）。

---

## 3. 键位总表

### 3.1 全局（任何上下文）

| 键 | 作用 |
| --- | --- |
| `Ctrl-C` | **运行中：停止本轮**（排队消息保留）；空闲时 INSERT 先清空输入、再按退出；NORMAL 直接退出 |
| `Ctrl-N` | 新建标签（每个标签一套工作区 + 会话） |
| `Ctrl-P` | 切到下一个标签 |
| `Ctrl-U` / `Ctrl-D` | 对话区半屏回看 / 前进 |
| `Ctrl-E` / `Ctrl-Y` | 对话区一行回看 / 前进 |

### 3.2 NORMAL（默认模态）

| 键 | 作用 |
| --- | --- |
| `i` / `a` | 进入 INSERT，光标进输入框 |
| `:` | 进入 COMMAND，输入命令 |
| `Tab` | 切换焦点：文件树 ↔ 对话 |
| `j` `k` / `↓` `↑` | 移动光标（树里移节点，对话里移条目） |
| `Enter` | 对话焦点下：展开/折叠工具块的完整参数与输出 |
| `l` | 树：展开目录 / 打开文件 |
| `h` | 树：折叠目录 / 回到父目录 |
| `g` / `G` | 树：首/末节点；对话：回到最早/最新 |
| `n` / `N` | 执行过 `:find` 后，跳到下一个/上一个命中 |
| `w` | 打开工作区侧栏（NORMAL 下未绑定其它用途） |
| `y` | 把对话区选中条目复制到终端剪贴板（OSC 52；需焦点在对话） |
| `r` | 只读会话（被网页版/另一终端占用）时重连；其它情况不绑定 |

### 3.3 工作区侧栏（RAIL）

| 键 | 作用 |
| --- | --- |
| `j` `k` / `↓` `↑` | 在工作区与会话之间移动 |
| `Enter` | 工作区：展开/折叠历史；会话：**恢复这条会话** |
| `h` `l` / `←` `→` | 同 `k` `j` |
| `o` | 工作区：把左侧文件树切到该目录（**agent 仍在启动目录**） |
| `O` | 树回到本标签的启动目录 |
| `r` | 重新读取工作区与历史 |
| `t` / `w` / `Esc` | 回文件树（关闭侧栏） |
| `i` / `:` | 关闭侧栏并把按键交给对话（不会漏字） |

`Ctrl-C` 在侧栏里仍然退出——退出永远不归侧栏管。

### 3.4 INSERT（输入消息）

| 键 | 作用 |
| --- | --- |
| `Enter` | 发送（发完自动回到 NORMAL） |
| `Esc` | 回 NORMAL |
| `Backspace` | 删一个字符（按码点，中文不会坏） |
| `Tab` | 插入 `@`（引用文件的习惯用法） |
| `Ctrl-C` | 清空当前输入；再按一次退出 |

### 3.5 COMMAND（`:` 之后）

| 键 | 作用 |
| --- | --- |
| `Enter` | 执行命令 |
| `Esc` | 取消 |
| `Backspace` | 删字符 |

### 3.6 文件缓冲（`l` 打开文件或 `:e`）

| 键 | 作用 |
| --- | --- |
| `j` `k` `h` `l` | 行/列移动（方向键也行） |
| `0` / `$` | 行首 / 行尾 |
| `i` / `a` | 插入 / 追加 |
| `o` | 下方开新行并进入 INSERT |
| `x` | 删光标处字符 |
| `:w` `:q` `:q!` `:wq` | 写回 / 关闭（脏则拒）/ 强关 / 写并关 |

写回走 `fs.writeText`（服务层原子替换），不自己拼临时文件。

### 3.7 会话列表（`:session`）与设置面板（`:settings`）

| 上下文 | 键 | 作用 |
| --- | --- | --- |
| 会话列表 | `j` `k` / `↓` `↑` · `Enter`/`l` · `Esc` | 选择 · 恢复 · 取消 |
| 设置面板 | `j` `k` `g` `G` · `Enter`/`Space` · `r` · `Esc`/`q` | 移动 · 编辑或切换开关/枚举 · 重读 · 关闭 |
| 审批弹窗 | `y` / `a` / `n` / `Esc` | 允许一次 / 本会话允许该工具 / 拒绝 / 取消（待决期间键盘归它） |

---

## 4. 命令总表

输入 `:` 后键入，`Enter` 执行。带 `< >` 的是参数。

| 命令 | 作用 |
| --- | --- |
| `:help` / `:?` | 命令与键位速查（写进对话栏，可翻可搜） |
| `:attach <路径>` / `:up <路径>` | 把图片或文件加入**下一条**消息；发送前上传，失败则不发送 |
| `:att` / `:attachments` | 查看待发送附件（编号、大小、路径） |
| `:drop [n]` | 清空待发送附件；给 `n` 只删第 n 个 |
| `:model` | 列出各路由与可用模型，标出当前模型 |
| `:model <模型>` | 换模型：**仅当该模型只属于一个路由**时可用 |
| `:model <路由>/<模型>` | 换模型：显式指定路由（如 `:model deepseek-account/deepseek-flash`） |
| `:new` | 开新会话（旧会话可用 `:session` 找回） |
| `:session` / `:sessions` | 历史会话列表，`Enter` 恢复（回放历史 + 接续上下文） |
| `:find <文本>` / `:search <文本>` | 在对话里搜，命中处反色；之后 `n` / `N` 走 |
| `:grep <文本>` | **跨会话**全文检索（宿主索引）；命中进选择器，`Enter` 恢复该会话 |
| `:replay [n|all]` | 按轮重放当前会话的日志（默认 `ui.replayTurns` 轮；只读状态也可用） |
| `:auto` / `:auto clear` | 查看 / 清除本会话的自动允许工具名单 |
| `:config` | 配置文件位置、当前生效的键位与布局、配置警告 |
| `:settings` / `:set` | 运行时设置面板（只显示 profile 声明为可运行时修改的字段） |
| `:e <路径>` / `:edit <路径>` | 按路径打开文件缓冲（不必先在树里找到） |
| `:cd <目录>` | 文件树切到该目录（**不改变 agent 的 cwd**） |
| `:root` | 文件树回到本标签的启动目录 |
| `:w` / `:write` | 保存当前文件缓冲 |
| `:q` | 有缓冲则关缓冲（脏则拒）；无缓冲则退出程序 |
| `:q!` | 强制关闭缓冲（丢弃未保存改动） |
| `:wq` | 保存并关闭/退出 |
| `:tabnew` · `:tabnext` · `:tabprev` · `:tabclose` · `:tabs` | 标签管理（`Ctrl-N` / `Ctrl-P` 的等价物） |
| `:policy` | 在 `ask` / `never` 之间切换审批策略 |
| `:policy ask` · `:policy never` | 直接指定策略 |
| `:log` / `:logs` | 查看被隔离的宿主日志（最近 40 行，缓冲上限 200 条） |

未知命令只在状态行提示 `unknown command: xxx`，不会打断会话。

---

## 5. 典型流程

**问一个问题并带图**
```
i  这个报错截图里是什么？  Esc
:attach ~/Pictures/err.png
:att            ← 确认已加入（1 个）
i  就按这个报错改  Enter
```

**改文件并落盘**
```
l（在树上选中文件）→ i 编辑 → Esc → :w → :q
```

**接着昨天的会话干**
- 侧栏：`w` → `j/k` 选中会话 → `Enter`
- 命令行：`:session` → 选中 → `Enter`
- 什么都不做：上次的标签会在下次启动自动恢复（历史回放 + 上下文接续）

**从家目录启动后回到项目**
```
$HOME 下 dsh clinode → 自动切到最近项目；:root 回启动目录；:cd ~/某项目 手动换
```

**换模型**
```
:model                              ← 先看有哪些路由和模型
:model deepseek-account/deepseek-v4-pro
```
写错名字只会提示"未切换，当前会话保留"，不会把当前会话拆掉。

**排查"界面某处怪怪的"**
```
:log      ← 宿主日志（适配器 console.log 都被拦在这里）
CLINODE_PROBE=1 dsh clinode   ← 启动时打印目录加载情况
CLINODE_ACCOUNT_PROBE=1 dsh clinode ← 打印各路由的模型列表
```

**多标签并行**
```
Ctrl-N 新建 → 各自独立会话；Ctrl-P 切换；:tabclose 关闭
后台标签的流式回答会继续接收，切回来就在
```

---

## 6. 配置文件（可选）

放在 `$DSH_HOME/clinode/config.json`，不存在就用默认值；写坏了不会挡住启动，只会把警告写进
第一屏（`:config` 随时查看生效值）。

```json
{
  "keys": {
    "rail": "w",
    "newTab": "ctrl-n",
    "nextTab": "ctrl-p",
    "scrollUp": "ctrl-u",
    "scrollDown": "ctrl-d",
    "scrollUpLine": "ctrl-e",
    "scrollDownLine": "ctrl-y"
  },
  "ui": { "maxInputRows": 6, "railOnStart": true, "hostLog": true, "replayTurns": 20, "followMs": 0, "bridge": true, "bridgePath": "" }
}
```

键名写法：`ctrl-a`…`ctrl-z`、`esc`、`tab`、`enter`、`space`，或单个字符。

**只有"没有天然键位"的命令可改**：`i` / `:` / `Enter` / `Esc` / `Ctrl-C` 是模态语法，
刻意不开放——一个能改插入键的 vim 式 shell 没人能教。未知键位项或无法识别的值会被忽略并告警。

`ui.maxInputRows` 限制粘贴时输入框能长多高（1..12），`ui.railOnStart` 决定开局是工作区侧栏还是文件树，
`ui.hostLog` 决定是否把被隔离的宿主日志落盘（默认开）；`ui.replayTurns` 是恢复时回放多少轮（默认 20）；
`ui.bridge` 开关本地 token 转发（默认开），`ui.bridgePath` 覆盖套接字路径。

## 7. 管道与日志

**管道**（Linux/macOS）：

```bash
git diff | dsh clinode
cat err.log | dsh clinode
```

stdin 有数据且不是终端时，内容会被**预填进输入框**（默认最多 64KB，超出会截断并提示），
按 `Enter` 才发送——不会在你看到之前就花掉一轮。键盘从 `/dev/tty` 重新接管；
没有控制终端时（daemon、CI）会写明原因并退出，不留下没有键盘的界面。
`</dev/null` 与"没有管道"完全等价。Windows 不支持管道注入。

**宿主日志**：被隔离的 stdout 写入除了进 `:log` 的环形缓冲，还会同步追加到
`$DSH_HOME/clinode/host.log`（单次运行一份、上限 256KB、可用 `ui.hostLog` 关闭）。
进程被 SIGKILL 时退出钩子不会执行，这份文件是唯一的现场证据。`:log` 抬头会显示路径与写入量。

## 8. 数据放在哪

| 路径 | 内容 |
| --- | --- |
| `$DSH_HOME/clinode/tabs.json` | 标签条：每个标签的会话 id 与树根、当前标签（只存 id，不存消息） |
| `$DSH_HOME/sessions/**` | 会话日志（DSH 管；`replayTranscript` 从这读历史） |
| `$DSH_HOME/storages/workspace.json` | 工作区注册表（侧栏的数据源） |
| `$DSH_HOME/.credentials.yaml` | 凭据（账号 OAuth / API key） |
| `dsh-clinode/.dev/home/` | 开发沙箱的 DSH home（gitignored） |
| `dsh-clinode/.dist/` | 打包产物 |

`tabs.json` 故意很小：消息的唯一真相是会话日志，复制一份到状态文件就会变成第二份会过期的真相。

---

## 9. 测试与预览

```bash
npm test             # 八套单测：1,107 项 + 40,550 个压力用例
npm run test:sanitize # 18 项：终端转义清洗、CJK/emoji/tab/CRLF 与审批浮层
npm run test:keys    # 77 项：模态状态机、按键、布局、文件缓冲、失败分类
npm run test:rail    # 38 项：侧栏模型/视图/键位，含"关闭侧栏帧逐字节不变"
npm run test:render  # 53 项：宽度/CJK/ANSI、Markdown、表格、回放、路由分组
npm run test:restore # 29 项：事件映射、标签身份、锁占用分类
npm run test:bridge  # 830 项：桥协议、环、背压、续传、端到端与跨进程
npm run test:boot    # 7 项：真机启动装配、首帧、套接字权限、二次实例
npm run test:host    # 62 项（含意图表静态检查）：模型路由、自检、配置、剪贴板、日志落盘、管道、stdout 隔离
npm run test:stress  # 40,550 个属性/模糊/压力用例（固定种子，可传参复现）
```

离屏预览（终端抓屏不可靠，用它看布局）：

```bash
node scripts/render-preview.mjs        # 整屏一帧
node scripts/md-preview.mjs            # Markdown 渲染效果
node scripts/render-preview.mjs 100 22   # 指定宽高渲染侧栏
```

四套测试各守一条线：状态机不串味（keys）、侧栏不越界（rail）、
排版不歪（render）、宿主边界不静默错（host）。

---

## 10. 打包与发布

```bash
npm test                                   # 五套全绿再往下
npm_config_cache=$PWD/.npm-cache npm pack --pack-destination .dist
```

打包后自检（三条都过才算数）：

```bash
# 1) 版本与文件名一致
node -e "console.log(require('./package.json').version)"    # 1.0.1

# 2) 源码全部进包（当前 35 个 js + 5 个根文件 = 40 个）
tar tzf .dist/dsh-clinode-1.0.1.tgz | grep -c '^package/src/'

# 3) 包内 import 自洽（解包后 import 每个模块）
TMP=$(mktemp -d); tar xzf .dist/dsh-clinode-1.0.1.tgz -C "$TMP"
diff -r src "$TMP/package/src" && echo "包=源码"
```

发布：

```bash
npm login
npm publish --access public --tag alpha    # 预发布不占 latest
npm view dsh-clinode dist-tags             # 确认 alpha 指向新版本
```

`prepublishOnly` 绑定的是 `test:unit`（1,107 项）；stress 与 boot 在 CI/release 里单独跑。
**改完源码必须重新 pack**——`0.1.0-alpha.1` 就是"源码改了、包没重打"的现场。

---

## 11. 排障速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 安装后启动即 `ERR_MODULE_NOT_FOUND` | 装了旧 tgz | 重跑 `npm pack` 装新版本 |
| 界面某处被一行日志糊掉 | 适配器写在 stdout | 已自动隔离；`:log` 查看 |
| `⚑ 需要审批但没通过` | 审批被拒/无人应答 | 弹窗时 `y`；或 `:policy never` 避开需要审批的操作 |
| 工具报"被权限/网络拦住" | 沙箱或网络 | 看提示里的分类与原始错误，别只按字面猜 |
| 没有回复、只显示 `working` | 一轮还在跑 | 等 `turn/end`；跑飞了就 `Ctrl-C` 停本轮（排队消息保留） |
| 想停但不想丢已写的内容 | `Ctrl-C` 会停轮而不是退出 | 排队消息保留；空闲时再按一次才清空/退出 |
| 一轮直接 `✗ MISSING_CREDENTIAL` | 路由没有凭据 | `:model` 看路由；`CLINODE_ACCOUNT_PROBE=1` 排凭据 |
| `:model` 报"多个路由下都有" | 模型名不唯一 | 写 `:model <路由>/<模型>` |
| 侧栏没有 `*` / 全部折叠 | 树根变了但列表是旧的 | `r` 刷新，或重开侧栏（会自动重读） |
| 从 `$HOME` 启动停在最近项目 | 设计如此 | `:root` 回启动目录，`:cd` 自己换 |
| 终端像卡死（异常退出后） | 旧版本不还原屏幕 | 本版已加 exit 钩子；万一仍坏用 `stty sane` |
| 按 `y` 说已推送但剪贴板没变 | 终端默认禁用 OSC 52 | kitty 需 `clipboard_control` 含 `write-clipboard`；tmux 需 `set-clipboard on`；xterm 需 `allowWindowOps` |
| 管道内容没进来 | stdin 不是管道、或为空、或 Windows | 用 `git diff \| dsh clinode`；`</dev/null` 视为无管道 |
| 会话显示「只读」、发送被拒 | 该会话的写锁被另一进程（网页版/另一终端）持有 | 在那边关闭它，回来按 `r` 重连；`:session` 里带 `⛔` 的是已知被占用的 |
| 恢复后看不到工具调用 | 旧版本只回放文本（已修） | 1.1.0 起按事件重建；仍缺就加大 `ui.replayTurns` 或 `:replay all` |
| 只读但不跟随 | 发布端没在跑：web profile 未装桥或未重启 | 见下方「让网页版发布」；`r` 重试；`host.log` 会有 `bridge:` 行 |
| 跟随中突然退回快照 | 对端进程退出或环已滚过 | 状态行回到 `只读`；`r` 重连；必要时 `:replay` 重取 |
| 恢复失败但对话还在 | 设计如此：失败不换号、不动当前会话 | 看对话栏原因；`r` 重试；`:session` 换一条 |
| 管道进来了但立刻退出 | 没有控制终端，键盘接管失败 | 在真实终端里重跑；文件里已有说明（`PIPE_NO_TTY`） |
| 想看崩溃前的宿主日志 | 退出钩子在 SIGKILL 下不执行 | 看 `$DSH_HOME/clinode/host.log`（上限 256KB） |

---

## 12. 开发约定（改代码前先读）

1. **宽度只有一套**：一切测量走 `term/width.js`（`stringWidth` / `truncate` / `pad` / `wrapAnsi`）。
   不要在别处再抄一张宽度表——那正是 emoji 把分隔线推歪的成因。
2. **颜色不进排版**：SGR 是零宽；每行以 `RESET` 收尾，别让颜色漏到隔壁分栏。
3. **状态只记 id**：会话内容留在会话日志里，本插件只记"哪个 id、哪个目录"。
4. **失败必须可见**：静默失败与"正在工作"看起来一样，所以每轮失败都要落到对话栏。
5. **宿主只在一个地方碰**：`src/dsh/conversation.js` 是唯一接触 Agent/Session 的模块，
   服务接口变了只改这里。
6. **改完跑**：`npm test`（1,107 项 + 40,550 压力用例）→ 需要发布再 `npm pack` 自检。
7. **离屏验证**：TUI 抓屏不可靠，布局问题用 `scripts/render-preview.mjs` 看。

## 让网页版发布（B 的另一半）

终端能跟随的前提是**拥有该会话的进程**在发布。网页版属于 `web` profile，需要装桥插件并重启：

```bash
# 1) 把包加进 web profile（只加依赖，不改 bundles）
dsh plugin --profile web add <repo>/.dist/dsh-clinode-1.0.1.tgz

# 2) 在 ~/.dsh/profiles/web/cordis.patch.yml 追加一行插入
#    - insert:
#        - id: clinode-bridge
#          name: 'dsh-clinode/bridge'

# 3) 重启 dsh web（会中断当前浏览器会话）
# 4) 验证：终端里打开一个被网页占用的会话，状态行应显示 `只读·跟随`
```

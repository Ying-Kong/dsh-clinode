# Changelog

本文件记录所有值得注意的变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [1.0.1] — 2026-11-30

安全与跨标签正确性修复。默认仍是 Linux/SSH 上的终端工作区，不改变命令与键位。

### Security

- **终端转义注入**：模型回答、工具输出、文件名、文件内容、会话标题、设置字段和审批理由在进入
  帧之前统一经过 `term/sanitize.js`：CSI/OSC/DCS、C0/C1 控制字节全部剥离；`\r` 丢弃、tab 按
  显示列展开。此前一段工具输出里的 `ESC]52;c;…BEL` 可以写剪贴板，`ESC[2J` 可以清屏，甚至
  可以画一个假的审批框。Markdown 的 SGR 在清洗之后由本插件生成，不受影响。
- **审批浮层**：审批对话框现在画在所有右侧面板（chat/buffer/picker/panel）之上，且按键优先于
  panel。此前正在编辑文件时按 `y`/`a`/`n` 会被审批吞掉而对话框不可见，等于盲批准/盲拒绝。

### Fixed

- **跨标签状态**：附件暂存、`a` 白名单、审批策略游标改为每个标签独立；在 A 标签 `:attach`
  的文件不会再被 B 标签发送，A 的 `a` 也不会自动放行 B 的工具。
- **异步 send 晚绑定**：`send` 在发起时捕获 tab/workspace/conversation；附件上传期间切换标签
  不会把消息发进另一个会话，也不会让原标签永远停在 `working`。
- **`:model` 身份**：切换模型后清空旧标签的 identity/transcript/只读状态，下一次 send 创建的
  新会话会被正确记住；此前界面显示旧对话、tabs.json 却仍指向旧会话，新会话变成孤儿。
- **发送失败回滚**：上传/建 agent 失败时移除乐观插入的用户消息、恢复输入框和待发附件，不再
  留下一条“看起来发过”的幻影消息。
- **关标签清理**：关闭标签时停止 relay 跟随，并以 `cancelled` 结束待决审批，不再泄漏订阅或挂住
  宿主的审批瀑布。
- **编辑器文本模型**：buffer 光标按显示 cell 计算（中文不再偏一格），Backspace/`x`/`h`/`l`
  按 code point 移动（emoji 不会再被劈成孤立代理），tab 展开、CRLF 的 `\r` 不再破坏边框；
  `:e` 打开另一个文件前会拒绝丢弃未保存的 buffer，读取失败时恢复旧 buffer。
- 新增 `test/sanitize.test.mjs`（18 项）与 `test:unit` 门禁；全量 1,114 项手写断言 +
  40,550 压力用例通过，真机 boot 7 项通过。

## [1.0.0] — 2026-11-29

首次公开发布。功能上等价于开发期的 `2.0.0`，版本号重置为公开线的起点
（此前的编号只在本地使用，从未发布到 registry）。

### Added

- **vim 式工作区**：NORMAL / INSERT / COMMAND 三模态，`i` 输入、`:` 命令、`Esc` 回到 NORMAL。
- **流式对话**：token 增量渲染、工具块（调用与结果合并、可折叠）、exit code、轮次失败原因、可中断的轮次。
- **工作区侧栏**：`WORKSPACES n/m`，工作区 → 历史会话两级，`Enter` 恢复，`o` 把文件树切到该工作区。
- **会话恢复**：退出时记住标签与根目录，下次启动回放最近若干轮历史并接续上下文。
- **只读与跟随**：被其他进程占用的会话以只读视图打开，可通过本地 relay 实时旁观其 token。
- **跨进程 relay**：`$DSH_HOME/clinode/bridge.sock` 上的长度前缀帧协议，支持 `since` 续传、
  环形缓冲（8192 帧 / 4 MiB）、慢消费者合并丢弃并补 `lag`、指数退避重连。
- **Markdown 渲染**：标题、列表、引用、分隔线、代码块语法高亮、diff 着色、管道表格对齐、行内样式。
- **终端细节**：东亚宽字符宽度计算、括号粘贴（多行不截断）、备用屏脏行 diff、OSC 52 复制、
  stdout 隔离（非 painter 写入进 `host.log`）、管道输入预填。
- **多标签**：每个标签独立 Workspace + Conversation，后台轮次继续写自己的记录。
- **附件**：`:attach <路径>`，发送前上传，失败则不发送。
- **设置面板**：`:settings` 读写宿主 `settings` 的 volatile 字段，revision 冲突拒绝写入。
- **文档**：`docs/ARCHITECTURE.md` 描述模块边界、启动时序、渲染管线与不变量。

### Changed

- **许可证采用 MPL-2.0**（文件级 copyleft；允许与其他许可证的代码组合成 larger work；
  无网络使用条款）。开发期曾短暂使用 MIT 与 AGPL-3.0-only，1.0.0 公开发布线以 MPL-2.0 为准。
- 仓库改为标准开源结构：`src/`、`test/`、`scripts/`、`docs/`、`.github/`。
- `tools/*-test.mjs` → `test/*.test.mjs`；预览与开发 profile 脚本移入 `scripts/`。
- `HOWTO.md` → `docs/QUICKSTART.md`；`OPERATIONS.md` → `docs/OPERATIONS.md`；
  原 `README.md` 的长篇开发记录 → `docs/HISTORY.md`。
- 测试不再依赖开发机路径：仓库根由 `import.meta.url` 推导，临时文件写入 `mkdtemp(tmpdir())`，
  夹具改用 `/proj/alpha` 一类合成路径；新增 `test/paths.test.mjs` 守卫。
- `scripts/dev-profile.sh` 不再写死安装前缀，改为 `$DSH_PKG` → `npm root -g` → 从 `dsh`
  可执行文件反查，失败时给出可操作的报错。
- `npm test` 拆为 `test:unit` + `test:stress`；`prepublishOnly` 只跑 `test:unit`（不依赖真实 `dsh` 安装）。

### Removed

- 开发期审计产物 `verify/`（16 MB 抓屏与步骤 JSON，含真实工作区名）。
- `.dev/`、`.dist/`、`.npm-cache/` 与历史打包快照。
- 开发笔记 `remade-*.md`、已标记 LEGACY 的 `RAIL.md` 与 `cordis.rail.patch.yml`。
- `src/rail/plugin.js`（遗留别名行；侧栏自内部版本 1.1.0 起由 `src/plugin.js` 通过
  `src/rail/mount.js` 自行挂载），及其预览脚本 `tools/rail-preview.mjs`。

### Fixed

- **审批按键在任意模式下优先**：此前 `y` / `a` / `n` 只在 NORMAL 模式生效，发完消息仍处于
  INSERT 时会被写入输入框，审批请求一直挂起，下一次回车还会把 `y` / `a` 当成消息发出去；
  侧栏打开时这组键也会被侧栏吞掉。现在 `y` / `a` / `n` / `Esc` 在 INSERT、NORMAL 与侧栏
  打开时都由审批先处理；`Esc` 取消审批但不退出 INSERT。新增 `keys` / `rail` 回归用例。

---

## 内部版本时间线（未公开发布）

以下编号只在本机使用，从未推送到 registry，保留作为设计演进记录。

### 2.0.0

- 跨进程 token 转发：`src/bridge/` 提供本地 relay，支持 `since` 续传、环形缓冲、
  慢消费者合并丢弃、指数退避重连。
- 被其他进程占用的会话以只读视图呈现，并可实时跟随。

### 1.1.0

- 会话恢复：退出后重建标签，回放最近若干轮历史。
- 占用状态明说：恢复失败时保留原对话与标签身份，不静默新建会话。

### 1.0.0

- 首个可用的完整形态：vim 式工作区、流式对话、工具块、Markdown、附件、管道、多标签、审批。

### 0.1.0-alpha.3

- 补全核心循环：发送 / 停止 / 查看失败原因。

### 0.1.0-alpha.1 / alpha.2

- 早期原型。

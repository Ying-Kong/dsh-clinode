# 贡献指南

感谢你愿意改进 dsh-clinode。这个项目刻意保持**零运行时依赖**、**无构建步骤**，
所以贡献流程很短：改源码、跑测试、提 PR。

## 开始之前

- Node `^22.19 || >=24`。
- 需要一个可用的 `dsh` 安装才能做真机启动检查（`npm run test:boot`）；
  其余测试都是纯 Node，不需要宿主。

```bash
git clone <你的仓库地址> dsh-clinode
cd dsh-clinode
npm run dev:profile        # 造一个指向本仓库的沙箱 profile（写 .dev/）
DSH_HOME=$PWD/.dev/home dsh clinode
```

## 代码约定

- **ES modules only**，导入必须带 `.js` 后缀，只用相对路径或 `node:` 内置模块。
- 无第三方运行时依赖。新增依赖需要在 PR 里说明理由。
- 缩进 2 空格、单引号、无分号（与现有代码一致，见 `.editorconfig`）。
- 注释解释**为什么**，不复述代码在做什么；公开函数写 JSDoc（`@param` / `@returns`）。
- 用户可见的文案用中文，代码标识符用英文。
- **不要在源码里写死绝对路径。** 运行时数据一律走 `$DSH_HOME`（见 `src/config.js`），
  自身位置用 `import.meta.url` 推导。CI 会检查这一点。

## 测试

```bash
npm run test:unit     # 按键状态机、侧栏、排版、恢复、宿主边界、relay 协议（断言数见每套输出）
npm run test:stress   # 40,550 个属性与模糊用例（固定种子，可用 node test/stress.test.mjs <seed> 复现）
npm test              # 以上全部
```

- 修 bug 请先补一个会失败的用例，再修。
- 新增渲染行为时，用 `npm run preview` 看一眼离屏帧——终端抓屏不可靠。
- `test/boot.test.mjs` 需要真实 `dsh`，CI 之外手动跑（`npm run test:boot`）。
- 审批相关改动必须覆盖两种状态：**INSERT + 审批** 与 **侧栏打开 + 审批**
  （`test/keys.test.mjs`、`test/rail.test.mjs`），断言按键不进入草稿、审批状态被消解。

## 提交信息

采用 Conventional Commits 的宽松形式：

```
feat(bridge): 支持 since 续传
fix(term): 粘贴内容不再被当作 Enter
docs: 补充只读会话的说明
test(rail): 覆盖空工作区
chore: 升级 CI 到 Node 24
```

一个提交只做一件事。如果改了行为，请同时更新 `CHANGELOG.md` 的 `Unreleased` 段。

## Pull Request

- 描述里写清**问题**与**做法**，附上复现步骤。
- 确保 `npm run test:unit` 与 `npm run test:stress` 全绿。
- 涉及界面布局的改动，附一张离屏预览或截图。
- 不要修改 `LICENSE`；提交即表示你同意以 MPL-2.0 授权你的贡献（inbound=outbound）。
- 发布流程见 [docs/RELEASING.md](docs/RELEASING.md)。

## 报告问题

用 issue 模板。请附上：

- `node --version`、`dsh --version`、操作系统；
- 复现步骤与期望/实际行为；
- 相关日志：`$DSH_HOME/clinode/host.log`（**提交前先检查是否含隐私内容**）。

安全问题请走 [SECURITY.md](SECURITY.md)，不要开公开 issue。

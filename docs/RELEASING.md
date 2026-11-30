# 发布清单

这份清单只做一件事：让 `v1.0.1` 从「本地仓库」变成「可安装、可追溯的公开版本」。

## 0. 发布前门禁

```bash
git status --short          # 必须干净（或只有本次发布要提交的改动）
npm test                    # 单元 8 套 + 40,550 压力用例
npm run test:boot           # 需要可用的 dsh 与凭据；CI 里不跑
npm pack --dry-run          # 只应包含 src/、README、LICENSE、cordis.patch.yml
```

同时确认：

- `package.json` 的 `version` 与 `CHANGELOG.md` 的最新段落一致；
- `package.json` 的 `license`、`LICENSE` 文件与 README 徽章/许可证段一致（当前为 MPL-2.0）；
- `CHANGELOG.md` 已写清本次 `Added / Changed / Fixed / Removed`；
- `SECURITY.md` 指向的 GitHub 私密报告入口可用；
- README 的 CI 徽章指向真实仓库。

## 1. 首次建立远端（只需一次）

```bash
git remote add origin git@github.com:Ying-Kong/dsh-clinode.git
git push -u origin main
```

如果实际仓库名不同，先统一修改 `package.json` 的 `repository` / `bugs` / `homepage`
与 README 的徽章链接，再推送。

## 2. 打标签并推送

```bash
git tag -a v1.0.1 -m "dsh-clinode 1.0.1"
git push origin v1.0.1
```

标签是 npm 发布与 GitHub Release 的唯一锚点；不要在发布后移动它。

## 3. 发布到 npm（2026 规则）

2026 年起，**bypass-2FA granular access token 不能直接 `npm publish`**（会返回 403）。
自动化只有两条路：

- **staged publishing**：CI 用 token 把版本放进暂存队列，维护者在 npmjs.com 用 2FA 批准；
- **Trusted Publishing（OIDC）**：GitHub Actions 直接发布，不需要长期 token（推荐长期使用）。

### 3.1 首次发布（本仓库当前做法：staged）

`.github/workflows/release.yml` 会：

1. 安装 **npm 12**（`npm stage` 子命令要求）；
2. 跑测试与打包检查；
3. `npm stage publish --access public`（使用仓库 Secret `NPM_TOKEN`，只 stage，不直接发布）。

推送标签后：

```bash
git tag -a v1.0.1 -m "dsh-clinode 1.0.1"
git push origin v1.0.1
```

然后到 npmjs.com 右上角头像 → **Staged Packages**
（直接打开 <https://www.npmjs.com/staged-packages>），找到 `dsh-clinode` 的 `1.0.1`，
点 **Approve** 并用 2FA 确认。

命令行等价操作（会提示 OTP）：

```bash
npm login
npx npm@12 stage list
npx npm@12 stage approve <stage-id>
```

批准前 `npm view dsh-clinode` 仍是上一个公开版本（本次为 `1.0.0`，以实际上一版为准）；批准后：

```bash
npm view dsh-clinode version dist.tarball dist.integrity
```

### 3.2 首次发布后：切到 Trusted Publishing（推荐）

包创建后，在 npmjs.com → 包 → **Settings → Trusted Publisher**：

| 字段 | 值 |
| --- | --- |
| Provider | GitHub Actions |
| Organization or user | `Ying-Kong` |
| Repository | `dsh-clinode` |
| Workflow filename | `release.yml` |
| Allowed actions | 勾选 **`npm publish`**（以及 `npm dist-tag`，如需要） |

然后把 `release.yml` 的发布步骤从：

```yaml
run: npm stage publish --access public
env:
  NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

改回：

```yaml
run: npm publish
```

并删除 `NPM_TOKEN` Secret。之后每次推 `v*` 标签都由 OIDC 直接发布，provenance 自动生成。

### 3.3 手动直接发布（可选，仅维护者）

在本地终端交互式执行：

```bash
npm login
npm publish --access public
```

2FA 会提示输入 OTP；**不要**用 bypass-2FA granular token 手动 publish（同样会被 403 拒绝）。
手动发布成功后不要再推同一个标签，否则 workflow 会报版本已存在。

## 4. GitHub About 与 Release

**About 描述**（Repository → About → Edit）：

```text
A vim-style terminal workspace for DeepSeek Harness — in-process chat, tool calls,
sessions and files, plus a local relay for read-only live viewing. Linux/SSH first.
```

Homepage：`https://github.com/Ying-Kong/dsh-clinode#readme`

Topics：

```text
dsh, dsh-plugin, deepseek-harness, deepseek, tui, terminal, terminal-ui, vim,
agent, agent-ui, ssh, session-manager
```

用 `gh` 一次设置（需要已登录，且有 `administration` 权限）：

```bash
gh repo edit Ying-Kong/dsh-clinode \
  --description "A vim-style terminal workspace for DeepSeek Harness — in-process chat, tool calls, sessions and files, plus a local relay for read-only live viewing. Linux/SSH first." \
  --homepage "https://github.com/Ying-Kong/dsh-clinode#readme" \
  --add-topic dsh --add-topic dsh-plugin --add-topic deepseek-harness \
  --add-topic deepseek --add-topic tui --add-topic terminal \
  --add-topic terminal-ui --add-topic vim --add-topic agent \
  --add-topic agent-ui --add-topic ssh --add-topic session-manager
```

**Release**：用 `docs/RELEASES/1.0.1.md` 作为说明，而不是只把 tag 点成 release：

```bash
gh release create v1.0.1 \
  --title "dsh-clinode 1.0.1" \
  --notes-file docs/RELEASES/1.0.1.md \
  --verify-tag
```

没有 `gh` 登录态时，在网页 Releases → Draft a new release 选择 `v1.0.1`，
把 `docs/RELEASES/1.0.1.md` 粘进去即可。GitHub 的 tag 页面不等于带说明的 Release。

## 5. 发布后验证（换一台干净环境）

```bash
dsh plugin --profile clinode add dsh-clinode@1.0.1
dsh clinode
```

冒烟检查：首帧、侧栏、`:help`、发送一条消息、审批弹窗（若可触发）、`:q` 退出为 0。

## 6. 撤回与回滚

npm 不允许覆盖已发布版本：

- 发现严重问题：`npm deprecate dsh-clinode@1.0.0 "原因"`，修复后发 `1.0.2`；
- GitHub Release 可以编辑说明或标记为 pre-release，但不要删除标签；
- 本地安装回滚：把 profile 的依赖改回上一个 tgz 或上一个版本号，再 `dsh plugin add`。

## 7. 发布检查表

| 项 | 完成 |
| --- | --- |
| `npm test` 全绿 | [ ] |
| `npm run test:boot` 通过（本机） | [ ] |
| `npm pack --dry-run` 文件清单正确 | [ ] |
| 版本号 / CHANGELOG 一致 | [ ] |
| remote 与徽章链接指向真实仓库 | [ ] |
| `v1.0.1` 标签已推送 | [ ] |
| npm 已发布且 `npm view` 可见 | [ ] |
| GitHub About / topics 已设置 | [ ] |
| GitHub Release 已创建（使用 `docs/RELEASES/1.0.1.md`） | [ ] |
| 干净环境安装并冒烟 | [ ] |
| 安全报告入口可用 | [ ] |

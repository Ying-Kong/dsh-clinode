# 发布清单

这份清单只做一件事：让 `v1.0.0` 从「本地仓库」变成「可安装、可追溯的公开版本」。

## 0. 发布前门禁

```bash
git status --short          # 必须干净（或只有本次发布要提交的改动）
npm test                    # 单元 7 套 + 40,550 压力用例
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
git remote add origin git@github.com:dsh-clinode/dsh-clinode.git
git push -u origin main
```

如果实际仓库名不同，先统一修改 `package.json` 的 `repository` / `bugs` / `homepage`
与 README 的徽章链接，再推送。

## 2. 打标签并推送

```bash
git tag -a v1.0.0 -m "dsh-clinode 1.0.0"
git push origin v1.0.0
```

标签是 npm 发布与 GitHub Release 的唯一锚点；不要在发布后移动它。

## 3. 发布到 npm

手动：

```bash
npm publish --access public
```

或推送标签后由 [`.github/workflows/release.yml`](../.github/workflows/release.yml)
自动发布：仓库 Secrets 里配置 `NPM_TOKEN`（Automation 类型），并确认 workflow 的
`id-token: write` 权限未被组织策略关闭（provenance 需要它）。

发布后检查：

```bash
npm view dsh-clinode version dist.tarball dist.integrity
```

## 4. GitHub Release

1. Releases → Draft a new release；
2. 选择 `v1.0.0` 标签；
3. 从 `CHANGELOG.md` 复制 `1.0.0` 段作为说明；
4. 可附上 `npm pack` 产物的 shasum 与大小。

## 5. 发布后验证（换一台干净环境）

```bash
dsh plugin --profile clinode add dsh-clinode@1.0.0
dsh clinode
```

冒烟检查：首帧、侧栏、`:help`、发送一条消息、审批弹窗（若可触发）、`:q` 退出为 0。

## 6. 撤回与回滚

npm 不允许覆盖已发布版本：

- 发现严重问题：`npm deprecate dsh-clinode@1.0.0 "原因"`，修复后发 `1.0.1`；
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
| `v1.0.0` 标签已推送 | [ ] |
| npm 已发布且 `npm view` 可见 | [ ] |
| GitHub Release 已创建 | [ ] |
| 干净环境安装并冒烟 | [ ] |
| 安全报告入口可用 | [ ] |

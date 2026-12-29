# 发布到 npm 和 GitHub Release

包名为 `@zyzy8877/dsh-agent-bridge`，插件 ID 为 `dsh-agent-bridge`。插件版本独立于 DSH，宿主兼容范围由 `engines.dsh` 控制。仓库根包标记为私有，仅从通过验收的预构建包发布。

推送 `main`、PR 和手动验收只运行 [CI](ci.md)，无需发布密钥。新建 `v*` 标签才会触发 [release.yml](../.github/workflows/release.yml)。仓库变量 `RELEASE_ENABLED` 缺失或不为 `true` 时，只做验收。

## 首次发布前

仅在准备正式发布时设置。不要把 npm Token、GitHub 令牌、DSH 凭据写入仓库、日志或聊天。

1. 在 [GitHub Environments](https://github.com/zyzy8877/dsh-agent-bridge/settings/environments) 新建 `npm`。部署规则选 **Selected branches and tags**，只添加 **Tag** 模式 `v*`。建议用仓库规则集限制版本标签的创建、更新和删除。
2. 如果 npm 尚无此包，在 [npm](https://www.npmjs.com/) 头像菜单打开 **Access Tokens → Generate New Token**。按 [npm 说明](https://docs.npmjs.com/creating-and-viewing-access-tokens/) 创建短期 Granular Access Token。**Packages and scopes** 选择 **Read and write**，仅授权 `@zyzy8877`，不授予组织管理权限。无人值守首发需勾选 **Bypass two-factor authentication**，有效期尽量短。若无法限定作用域，先停止配置。
3. 进入 GitHub 的 `npm` 环境，在 **Environment secrets** 添加 `NPM_TOKEN`，值为上一步的令牌。在 **Environment variables** 设置 `NPM_AUTH_MODE` 为 `bootstrap`。只有包尚不存在时才允许使用此模式。GitHub Release 使用 Actions 自带的 `GITHUB_TOKEN`，无需个人访问令牌。
4. 检查 `main` 验收、包名、版本、目标提交和保护规则。确认要正式发布时，才在 [Actions 仓库变量](https://github.com/zyzy8877/dsh-agent-bridge/settings/variables/actions) 设置 `RELEASE_ENABLED=true`。仅设置变量不会触发发布。

## 后续发布使用 OIDC

首次成功后撤销临时 npm Token，删除环境中的 `NPM_TOKEN` 与 `NPM_AUTH_MODE`。默认采用 OIDC。下次发布前，在 npm 的包设置 **Trusted publishing → GitHub Actions** 添加以下配置。

| 字段 | 值 |
| --- | --- |
| Organization or user | `zyzy8877` |
| Repository | `dsh-agent-bridge` |
| Workflow filename | `release.yml` |
| Environment name | `npm` |
| Allowed actions | 允许 `npm publish`，无需单独管理 dist-tags |

按 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 的要求，新建配置后需在两天内成功发布一次。临近下次发布时再配置。OIDC 验证通过后，可在 npm 包设置中要求双因素认证并禁止 Token 发布。

## 发布与核验

1. 提交 `package.json` 中的插件版本，等待 `main` 的 Ubuntu 验收通过。用通过验收的当前 `main` 提交创建并推送一个同版本标签。稳定版 `vX.Y.Z` 使用 `latest`，`vX.Y.Z-beta.N` 和 `vX.Y.Z-rc.N` 使用 `next` 并标记为预发布。
2. 工作流重新验收标签，只构建一次。发布作业按本次产物 ID 下载，复核提交、版本、运行编号、源码指纹及 SHA-256。GitHub 草稿附带 `dsh-agent-bridge.tgz`、`SHA256SUMS` 和 `release-manifest.json`。
3. npm 发布相同的 tgz，生成来源证明。工作流回读 npm 的渠道、完整性和实际下载包，核对 GitHub 附件摘要后公开 Release。检查 Actions、npm 包页、Release 和 DSH 安装结果。
4. 需要暂停时，删除仓库变量 `RELEASE_ENABLED` 或设为 `false`，并单独检查是否有正在执行的作业。

## 失败处理

- 验收失败不会创建草稿。发布中断时先查 npm 版本和 GitHub 草稿，再在原运行选择 **Re-run failed jobs**，复用原始产物。确保标签和 `main` 仍指向目标提交。
- npm 已有同版本、同摘要且渠道正确时可跳过写入。GitHub 只补齐当前草稿缺少的附件。同版本摘要、渠道、草稿归属或提交冲突时停止，禁止覆盖附件、移动标签或撤销已公开版本。
- npm 已成功而 Release 未公开时，保留原归档和草稿。若原运行无法恢复，人工核对发布记录后再处理。已发布代码需要修复时使用更高版本。

## 从 Git 切换到 npm

首次发布并确认 npm 可安装后再切换。先停止任务，备份 DSH 配置、凭据和任务数据。在 DSH 中移除 Git 来源的插件，保留用户数据，再安装 `@zyzy8877/dsh-agent-bridge`。同一配置只启用一个来源。

保留 `id: dsh-agent-bridge`、端口、授权目录与数据路径。配置如显式指定包名，改为 `name: "@zyzy8877/dsh-agent-bridge"`。按[客户端说明](clients.md) 更新自动鉴权脚本路径。重启后用 `harness_status`、`session_binding_get` 和 `plan_list` 核对连接、会话绑定和已有任务。发布流程不会改动已安装插件。

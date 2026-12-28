# 双平台测试与发布检查

工作流位于 [ci.yml](../.github/workflows/ci.yml)。推送 `main`、提交面向 `main` 的 PR、推送 `v*` 标签或手动运行均可触发。其他受信任的工作流也能通过 `workflow_call` 复用。当前只有仓库读取权限，不会创建远端、推送标签或发布 Release。

## 需要通过的检查

| 作业 | 环境 | 通过条件 |
| --- | --- | --- |
| `unit` | macOS、Windows，Node 22.22.3 | 锁文件安装、语法检查、全部 `test/*.test.mjs` 通过。取消、跳过、待办、缺文件都失败 |
| `candidate` | Linux，Node 22.22.3 | 仅构建一次。校验清单并上传插件和 SHA-256。标签运行先核对版本与 `main` 提交 |
| `integration` | macOS、Windows，Node 26.15.1 | 在干净检出上验证源码入口，再下载同一个候选包。真实 DSH 分别装入两个入口，完成任务和重启检查，并运行五组原生检查 |
| `verify` | Linux，独立作业 | 两端实际通过的用例集合、提交、插件指纹、DSH 版本、候选包摘要一致。任一作业失败、跳过、取消或漏交报告都会阻止通过 |

单元测试按文件名、行号和名称生成摘要，执行顺序不影响比对。Windows 使用独立临时目录、NTFS 目录联接和访问控制列表，macOS 使用目录链接和 POSIX 权限位。两个系统运行相同的用例集合。`test/scenarios` 是供代理处理的项目样本，包含预设缺陷，不属于插件单测。

## 真实 DSH 和模拟模型

测试使用清单已声明的 `@deepseek-ai/dsh` 版本。通过其 CLI 初始化独立的 `web` profile，调用插件管理命令，使用 `--ignore-scripts` 安装本地 Git 提交或预构建包。宿主绑定回环地址并带 `--no-open`，不会打开浏览器。分别创建全新的用户目录、`DSH_HOME`、模拟密钥和测试项目，退出后移除临时目录。

- 模拟服务仅接受本机 Messages 请求。每次测试独立生成请求标记及预期回复，匹配实际模型请求、会话、插件回执和最终内容。单独的标题生成请求不能作为成功证据。
- 使用插件生成的临时访问令牌，先验证缺少鉴权会被拒绝，再检查宿主契约和工具列表。创建测试绑定并重复提交同一请求，验证任务编号不变、阶段审核、终审、重启恢复和单次派发。
- 原生检查包括宿主兼容性、模型路由、权限策略、工作区恢复和已安装预构建插件的启动预检。`test/cli-anchor.mjs` 仅为这五个子进程映射模块位置。真实 DSH 进程按自己的安装记录加载插件。
- 必要时排查 `reports/unit-*.json`、`reports/dsh-*.json` 和工作流日志。只上传测试摘要与候选包。不得上传临时用户目录、凭据文件、会话原文或模型请求。

## 本机复现

从已提交的干净副本开始。使用 pnpm 12.15.0。先在 Node 22.22.3 上执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run test:ci
pnpm run package:release
```

随后切换到 Node 26.15.1，在同一提交上执行以下命令。CI 的集成作业使用另一份干净检出，在下载候选包前先跑源码安装。

```sh
pnpm run test:smoke source
pnpm run test:smoke release
pnpm run test:dsh
```

首次执行需要能访问 npm 注册表。宿主安装位于临时目录，不修改项目依赖或全局安装。也可以将 `DSH_TEST_RUNTIME` 指向一个包含 `node_modules/@deepseek-ai/dsh` 的可信绝对目录，版本必须与插件清单完全一致。请勿把这个变量设为日常 DSH 用户目录。

## 仓库首页、桌面版与客户端

手动在 `main` 上运行 [desktop.yml](../.github/workflows/desktop.yml)。此项只在一次性托管运行器上执行，避免在 PR 上安装另一份代码。安装时仓库首页指向的提交必须与本次检出一致。若 main 已移动，须在新提交上重跑。脚本校验官方 [DSH Windows 安装程序](https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml)、[macOS 安装包](https://download.deepseek.com/dsh-desk/feeds/mac-arm64/stable-mac.yml)、[Codex CLI](https://github.com/openai/codex/releases/tag/rust-v0.180.0) 和 [Claude Code](https://downloads.claude.ai/claude-code-releases/2.1.358/manifest.json) 的固定摘要。

- 使用独立的桌面用户目录、DSH 主目录和端口。在添加插件输入框校验真实粘贴事件、地址、Git 来源、启用状态、安装锁定提交和源码指纹。没有项目授权时必须拒绝创建绑定。随后只授权临时项目，重启并运行模拟任务、阶段审核和终审，再重启核对记录及模型请求次数。
- Codex CLI 通过实际 app-server 连接，Claude Code CLI 使用只指示两个只读工具的本机 Messages 模拟服务。每种鉴权单独建目录，分别创建两个会话。每个会话均需读到当前端口与同一已终审任务。仅上传脱敏摘要，不上传客户端日志和配置。
- 本地可以用 Node 26.15.1 运行 `pnpm run test:desktop`，正常输入地址以保留系统剪贴板。已安装的 DSH 位置非默认时需设置 `DSH_BRIDGE_EXECUTABLE`。设好 `BRIDGE_TEST_CODEX` 和 `BRIDGE_TEST_CLAUDE` 两个程序的绝对路径后，以 `pnpm run test:clients` 连同这两个 CLI 一起验收。测试使用公开 main，先确认检出与其一致。Windows 客户端使用 DSH 默认安装位置。

## 验收边界

基础 CI 的真实宿主测试使用 CLI 和 web profile，桌面验收单独运行。客户端入口需要分别核对。两种 CLI 的通过不能覆盖其他客户端、桌面登录、会话恢复或分叉。Release 附件在线安装、独立恢复工具和历史升级仍需各自验收。旧版 macOS 安装器的故障注入需单独运行 `pnpm run test:upgrade`。

每日新版宿主兼容性、需要登录的客户端测试和标签自动发布将在后续阶段接入。真实账户和 API 凭据仅用于受保护的独立验证环境，外部 PR 使用无密钥的托管运行环境。

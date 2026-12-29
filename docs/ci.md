# Ubuntu 持续集成与本地桌面验收

[验收工作流](../.github/workflows/ci.yml) 只使用 `ubuntu-latest`。推送 `main`、提交面向 `main` 的 PR 或手动运行只做只读验收和离线演练。新建版本标签由[发布工作流](../.github/workflows/release.yml) 调用同一套验收。默认关闭发布，开关与权限见[发布说明](https://github.com/zyzy8877/dsh-agent-bridge/blob/main/docs/publishing.md)。

## 需要通过的检查

| 作业 | Node 版本 | 通过条件 |
| --- | --- | --- |
| `unit` | 22.22.3 | 按锁文件安装、检查语法、完整运行 `test/*.test.mjs`。缺文件、失败、跳过、取消或待办均失败 |
| `candidate` | 22.22.3 | 构建一次，核对清单并上传归档、SHA-256 和版本清单。标签运行先核对版本与 `main` 提交 |
| `integration` | 26.15.1 | 在干净检出上验证源码入口，再下载候选包。真实 DSH 分别验证两个入口的任务、审核和重启，并验证注册表升级和五组原生检查 |
| `verify` | 22.22.3 | 前三项均成功，两份 Linux 报告齐全，提交、测试用例数与摘要、源码指纹、DSH 版本和包摘要均符合预期，npm 离线试运行、双渠道演练通过 |

单测报告 `reports/unit-linux.json` 记录文件覆盖情况和实际通过数。按文件名、行号和名称排序后生成用例摘要，执行顺序不影响结果。单测作业另行输出用例数与摘要，汇总时与下载的报告比对。`test/scenarios` 是包含预设缺陷的项目样本，不属于插件单测。

## 真实 DSH 和模拟模型

测试使用清单已声明的 `@deepseek-ai/dsh` 版本。通过其 CLI 初始化独立的 `web` profile，调用插件管理命令，使用 `--ignore-scripts` 安装本地 Git 提交或预构建包。宿主绑定回环地址并带 `--no-open`，不会打开浏览器。分别创建全新的用户目录、`DSH_HOME`、模拟密钥和测试项目，退出后移除临时目录。

- 模拟服务仅接受本机 Messages 请求。每次测试独立生成请求标记及预期回复，匹配实际模型请求、会话、插件回执和最终内容。单独的标题生成请求不能作为成功证据。
- 使用插件生成的临时访问令牌，先验证缺少鉴权会被拒绝，再检查宿主契约和工具列表。创建测试绑定并重复提交同一请求，验证任务编号不变、阶段审核、终审、重启恢复和单次派发。
- 在隔离的 Git 安装中，终审并重启后切换到本机注册表。通过真实 DSH 插件管理器安装样本、列出版本、拦截不兼容版本、降级和损坏包，升级到已验收归档。再次启动 Web 宿主，核对原凭据、配置、会话绑定、任务状态和模型次数。测试不依赖桌面窗口或在线 npm 包。
- 原生检查包括宿主兼容性、模型路由、权限策略、工作区恢复和已安装预构建插件的启动预检。`test/cli-anchor.mjs` 仅为这五个子进程映射模块位置。真实 DSH 进程按自己的安装记录加载插件。
- 必要时排查 `reports/unit-linux.json`、`reports/dsh-linux.json` 和工作流日志。只上传测试摘要与候选包。不得上传临时用户目录、凭据文件、会话原文或模型请求。

## 本机复现

从已提交的干净副本开始。使用 pnpm 12.15.0。先在 Node 22.22.3 上执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run test:ci
pnpm run package:release
pnpm run test:release
```

随后切换到 Node 26.15.1，在同一提交上执行以下命令。CI 的集成作业使用另一份干净检出，在下载候选包前先跑源码安装。

```sh
pnpm run test:smoke source
pnpm run test:smoke release
pnpm run test:dsh
```

首次执行需要能访问 npm 注册表。宿主安装位于临时目录，不修改项目依赖或全局安装。也可以将 `DSH_TEST_RUNTIME` 指向一个包含 `node_modules/@deepseek-ai/dsh` 的可信绝对目录，版本必须与插件清单完全一致。请勿把这个变量设为日常 DSH 用户目录。

## 桌面版与客户端的本地验证

Ubuntu CI 使用真实 DSH 的 `web` 配置。桌面应用与已登录客户端单独验证。

- 在装有受支持 DSH 的设备上使用 Node 26.15.1 运行 `pnpm run test:desktop`。脚本在独立用户目录中向安装框输入地址，保留系统剪贴板。它核对 Git 来源、安装提交、源码指纹、未授权项目拒绝、授权后执行和终审记录恢复。要验证系统粘贴操作，请另按 [README](../README.md#从-dsh-安装) 在桌面应用中粘贴地址。
- 用 `BRIDGE_TEST_CODEX` 和 `BRIDGE_TEST_CLAUDE` 指定两个客户端程序的绝对路径，运行 `pnpm run test:clients`。该命令在桌面验证的基础上，分别用自动和手动鉴权检查 Codex CLI 与 Claude Code CLI。每种鉴权创建两个独立聊天，核对当前端口和同一项已终审任务。Claude Code 使用本机 Messages 模拟服务。
- 桌面测试安装公开仓库首页，运行前确认当前检出与线上 `main` 一致。非默认安装位置可用 `DSH_BRIDGE_EXECUTABLE` 指定 DSH 程序。Windows 客户端验收使用 DSH 默认安装位置。

## 验收边界

CLI 测试只覆盖实际运行的客户端。桌面登录、聊天恢复与分叉、Release 附件在线安装需分别验证。真实账户和 API 凭据仅用于受保护的独立环境，外部 PR 使用无密钥的托管运行环境。

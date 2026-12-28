# DSH Agent Bridge

在 Codex 里说清楚要做什么，让 DeepSeek Harness（DSH）改代码、跑测试，再让 Codex 检查改动。

不用在两个窗口之间来回复制需求、日志和测试结果。

## 举个例子

列表里有 53 条数据，每页 20 条。点「导出全部」，Excel 里却只有 20 条。

> 调用 DSH，帮我看下为什么只导出了第一页。先查原因，暂时不要改代码。

原因确认了，再让它改。

> 继续让 DSH 修复，补上回归测试。你再检查一下，确认 53 条都能导出，没有重复，也没有遗漏。

这两次调用共用一个 DSH 会话。每个阶段做完，DSH 都会停下来等 Codex 验收。发现问题，接着在原来的对话里说就行。

## 第一次使用

1. 按 [项目授权说明](https://github.com/zyzy8877/dsh-agent-bridge#从-dsh-安装) 配置 `allowedRoots`，只填要操作的项目目录，然后重启 DSH。
2. 按 [客户端配置说明](https://github.com/zyzy8877/dsh-agent-bridge/blob/main/docs/clients.md) 接入 Codex、Claude Code 或 Antigravity。
3. 在客户端里说「为当前对话新建并绑定一个 DSH 会话」。同一个对话只需绑定一次。

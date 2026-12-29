# DSH Agent Bridge

通过 MCP 将编程任务交给 DeepSeek Harness（DSH）执行，在原对话中分阶段验收。

## 快速配置

1. 将项目目录加入 [`allowedRoots`](https://github.com/zyzy8877/dsh-agent-bridge#从-dsh-安装)，重启 DSH。
2. 为 Codex、Claude Code 或 Antigravity [配置 MCP](https://github.com/zyzy8877/dsh-agent-bridge/blob/main/docs/clients.md)。
3. 在客户端发送「为当前对话新建并绑定 DSH 会话」。每个对话只需绑定一次。

## 调用示例

| 阶段 | 指令 |
| --- | --- |
| 排查 | 共 53 条记录，「导出全部」只导出前 20 条。调用 DSH 排查原因，暂不改代码。 |
| 修复 | 继续调用 DSH 修复并补充回归测试，确认 53 条记录各导出一次。 |

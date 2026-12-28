# DSH Agent Bridge

Ask DSH to work on a task from your coding assistant, then review the changes in the same chat. You can leave the logs and instructions where they are.

## Example

A table has 53 rows, but **Export all** only exports the first 20. Start by asking for a diagnosis.

> Ask DSH to find out why the export only contains the first page. Leave the code unchanged for now.

Once you understand the cause, continue in the same chat.

> Have DSH fix the export and add a regression test. Then review the changes and verify that all 53 rows appear exactly once.

DSH reuses the same session. Each stage waits for review before the next one starts.

## Getting started

1. [Set up project access](https://github.com/zyzy8877/dsh-agent-bridge#从-dsh-安装) by adding the directories you need to `allowedRoots`, then restart DSH.
2. [Connect your client](https://github.com/zyzy8877/dsh-agent-bridge/blob/main/docs/clients.md) using Codex, Claude Code or Antigravity.
3. Ask the client to create a DSH session and bind it to the current chat. You only need to do this once per chat.

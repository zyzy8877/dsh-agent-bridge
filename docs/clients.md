# 本机 MCP 接入

这些模板用于本机验收，覆盖 Codex CLI 和桌面端、Claude Code CLI 和 Claude Desktop 的 Code 模式、Antigravity CLI 和 Antigravity App。真实客户端的聊天标识、恢复行为和完整任务流程仍待验证。`codexThreadId` 必须使用实际会话标识，不能用项目名代替。

## 准备

1. 按 [安装说明](../README.md#从-dsh-安装) 安装并授权项目，完整退出并重新打开 DSH。
2. 只修改你使用的客户端，在用户级配置中合并以下条目。保留其他服务器与无关字段。每个入口只选择一种鉴权方式。
3. 将示例中的 `USERNAME` 替换为系统用户名。自定义 `DSH_HOME` 时，脚本路径应指向该目录的 `profiles/desktop/node_modules/dsh-codex-bridge/scripts`，默认从已安装的脚本路径定位该主目录。部分客户端会过滤环境变量，不要依赖从终端继承 `DSH_HOME`。若显式设置了它，必须使用同一绝对路径。修改过端口时同步替换 URL。

示例采用 Git 安装路径。npm 安装时，把路径中的 `node_modules/dsh-codex-bridge` 换为 `node_modules/@zyzy8877/dsh-agent-bridge`。Windows 使用相应的反斜杠并保留 JSON 转义。两种来源共用插件 ID、端口和本机凭据。

自动模式用已安装插件内的脚本读取本机凭据，依赖桌面应用自带的运行时。脚本默认使用 macOS 的 `/Applications/DeepSeek Harness.app`，Windows 首先按 `%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe` 定位。位置不同时，在客户端环境里将 `DSH_BRIDGE_EXECUTABLE` 指向实际的可信可执行文件。Windows 默认位置与命令行引号仍待实机核对。

手动模式只在本机打开 DSH 主目录下的 `.credentials.yaml`，找到 `records` 下的 `codex-bridge/mcp-access`，用这一项的 `payload.token` 替换 `LOCAL_TOKEN`。不要复制模型密钥、整份凭据文件或远程设备的密钥。不得将令牌写入工作区、截图、工单或聊天。更换令牌后，先同步更新手动配置，再重新连接。

## Codex CLI 与桌面端

编辑用户目录里的 `.codex/config.toml`，或 `CODEX_HOME` 下的 `config.toml`。仅用于本地 HTTP 连接。自动配置前移除这个服务的静态 Authorization 头、显式 bearer 设置和其他冲突的认证设置。

### 自动读取

```toml
[mcp_servers.harness_desktop]
url = "http://127.0.0.1:21986/mcp"
http_headers_helper = '/bin/sh "/Users/USERNAME/.dsh/profiles/desktop/node_modules/dsh-codex-bridge/scripts/mcp-client.sh" headers'
tool_timeout_sec = 60
```

Windows 只替换上面的命令字段。

```toml
http_headers_helper = 'cmd.exe /d /s /c ""C:\Users\USERNAME\.dsh\profiles\desktop\node_modules\dsh-codex-bridge\scripts\mcp-client.cmd" headers"'
```

### 手动配置

```toml
[mcp_servers.harness_desktop]
url = "http://127.0.0.1:21986/mcp"
tool_timeout_sec = 60

[mcp_servers.harness_desktop.http_headers]
Authorization = "Bearer LOCAL_TOKEN"
```

配置字段见 [Codex 的 MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)。

## Claude Code CLI 和桌面 Code 模式

把服务合并到用户主目录的 `.claude.json` 中。以下示例只针对本机 Code 会话，不覆盖 Chat、Cowork 和远程执行环境。

### 自动读取

```json
{
  "mcpServers": {
    "harness_desktop": {
      "type": "http",
      "url": "http://127.0.0.1:21986/mcp",
      "headersHelper": "/bin/sh \"/Users/USERNAME/.dsh/profiles/desktop/node_modules/dsh-codex-bridge/scripts/mcp-client.sh\" headers"
    }
  }
}
```

Windows 把服务中的 `headersHelper` 替换为下列对象中的同名字段。

```json
{
  "headersHelper": "cmd.exe /d /s /c \"\"C:\\Users\\USERNAME\\.dsh\\profiles\\desktop\\node_modules\\dsh-codex-bridge\\scripts\\mcp-client.cmd\" headers\""
}
```

### 手动配置

```json
{
  "mcpServers": {
    "harness_desktop": {
      "type": "http",
      "url": "http://127.0.0.1:21986/mcp",
      "headers": { "Authorization": "Bearer LOCAL_TOKEN" }
    }
  }
}
```

配置字段见 [Claude Code 的 MCP 文档](https://code.claude.com/docs/en/mcp#use-dynamic-headers-for-custom-authentication)。

## Antigravity CLI 和 App

使用用户目录下的 `.gemini/config/mcp_config.json`。也可以从 App 的 MCP Servers 界面复制当前配置文件的路径。

### 自动读取

客户端启动本机 stdio 转接程序。它只向本机桥接端口发送 MCP 消息，每次请求重新读取凭据，不跟随重定向。macOS 示例使用桌面应用内的运行时。

```json
{
  "mcpServers": {
    "harness_desktop": {
      "command": "/bin/sh",
      "args": ["/Users/USERNAME/.dsh/profiles/desktop/node_modules/dsh-codex-bridge/scripts/mcp-client.sh", "stdio"]
    }
  }
}
```

Windows 可直接指定桌面应用可执行文件。应用位置和用户主目录按实际情况替换。

```json
{
  "mcpServers": {
    "harness_desktop": {
      "command": "C:\\Users\\USERNAME\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe",
      "args": ["C:\\Users\\USERNAME\\.dsh\\profiles\\desktop\\node_modules\\dsh-codex-bridge\\scripts\\mcp-client.mjs", "stdio"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

### 手动配置

```json
{
  "mcpServers": {
    "harness_desktop": {
      "serverUrl": "http://127.0.0.1:21986/mcp",
      "headers": { "Authorization": "Bearer LOCAL_TOKEN" }
    }
  }
}
```

配置字段见 [Antigravity 的 MCP 文档](https://antigravity.google/docs/mcp/)。

## 验证和故障定位

- 重新连接，先查看工具列表，再调用 `harness_status`、`plan_list`。确认 `compatible` 和 `running` 为真、`queueFailure` 为空，`allowedRoots` 只含你授权的目录。核对 `distribution` 与 `buildFingerprint`。列表为空是有效结果。
- 连接被拒绝时，确认进程已重启、监听地址和端口一致。自动模式失败时，检查脚本是否存在、客户端是否信任命令、桌面运行时路径是否正确。不要在终端打印动态请求头。
- 返回 401 时，检查客户端是否同时配置了两种认证、是否误用了远程密钥。静态凭据失效后需要手动更新。
- 请求结果不明时先查询任务状态。对有副作用的操作保留原请求编号，不自动重复提交。

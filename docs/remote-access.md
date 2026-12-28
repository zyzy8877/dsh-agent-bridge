# 远程访问与 API key

桥接默认只监听本机 `127.0.0.1:21986`，所有请求（包括 `/health`）都必须带 `Authorization: Bearer <key>`。不校验 Host 与 Origin 头，访问控制完全由 key 承担。需要直连时显式设置 `listenHost` 并重启 DSH。建议优先使用下文的 SSH 隧道并保留本机监听。依赖旧默认监听地址的用户应在升级前检查此项。

| 信息 | 位置 |
|---|---|
| 监听地址与端口 | 插件配置块的 `listenHost`、`port` |
| 远程 key | `~/.dsh/storages/codex_bridge_access.json`（权限 0600，路径可用 `accessKeyPath` 修改） |
| 本机令牌 | 宿主凭据文件 `~/.dsh/.credentials.yaml` 中的 `codex-bridge/mcp-access`，只对回环来源有效 |
| 客户端连接 | 远程设备上 MCP 客户端自己的配置：地址加 `Authorization` 头 |

## 生成与吊销远程 key

在这台 Mac 上运行（仓库与已安装插件包中都有该脚本）：

```sh
node scripts/access-key.mjs add laptop
node scripts/access-key.mjs list
node scripts/access-key.mjs remove laptop
```

`add` 生成 256 位随机 key 写入密钥文件，并打印访问地址（优先 Tailscale 地址）和可直接粘贴的 Codex 配置。插件在下一次请求时发现文件变化即重新读取，无需重启 Harness。`list` 不显示 key；需要再次查看时直接打开密钥文件。可加 `--file` 指定密钥文件、`--port` 指定端口。不提供生成 key 的 MCP 工具，避免代理为自己签发远程权限。

密钥文件缺失等同于没有远程 key；格式不合法时远程 key 全部失效，`harness_status.access` 显示 `keyFileValid: false`，本机访问不受影响。名称须匹配 `^[a-z0-9][a-z0-9-]{0,31}$`，不得为 `local`；token 不少于 32 个字符。

## 远程设备上的 Codex 怎么接入

准备分三步。前两步由人完成，密钥不写进任何提示词：

1. 在运行 Harness 的 Mac 上生成一把 key：`node scripts/access-key.mjs add <设备名>`。它打印访问地址和一段 Codex 配置。
2. 把那段配置粘贴到远程设备的 `~/.codex/config.toml`，并补上两行超时。`plan_wait` 最长等 30 秒，工具超时要比它长：

   ```toml
   [mcp_servers.harness_desktop]
   url = "http://<Mac 的地址>:21986/mcp"
   startup_timeout_sec = 15
   tool_timeout_sec = 40

   [mcp_servers.harness_desktop.http_headers]
   Authorization = "Bearer <脚本打印的 key>"
   ```

3. 重启远程设备上的 Codex，把下面的提示词发给它。发之前把第二部分里的目录换成 Mac 上的真实路径。

连接地址按 Harness Mac 的监听设置选择。

- **Tailscale 直连**。两台设备加入同一个 tailnet，Harness 的 `listenHost` 覆盖 Tailscale 接口，配置中的地址填写 Harness Mac 的 Tailscale IPv4。
- **SSH 隧道**。Harness 可使用 `listenHost: 127.0.0.1`。在客户端运行下面的命令，把 `harness-mac` 换成 Harness Mac 的 SSH 主机名或别名，然后在 MCP 配置中使用 `http://127.0.0.1:21987/mcp`。隧道和 Tailscale 直连都可以使用该客户端的独立远程 key。

```sh
ssh -N -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:21987:127.0.0.1:21986 harness-mac
```

经 SSH 隧道进来的请求，在桥接看来来自本机回环：防爆破对回环来源不封禁、不延迟，本机令牌也会被接受。这时的访问控制实际由 SSH 登录承担，所以只给可信设备 SSH 权限；仍然建议每台设备用自己的远程 key，便于在日志里区分来源和单独吊销。

如果客户端已有名为 `harness_desktop` 的服务，为远程桥接另设名称，例如 `harness_air`，并在下方提示词中使用相同名称。Tailscale 直连时使用客户端的原生 MCP 工具，`scripts/bridge.py` 的目标地址校验仅接受回环。

远程使用与本机使用的差别，也是提示词要解决的问题：

- 所有路径都是 Mac 上的路径，必须落在 `allowedRoots` 之内；远程设备上的目录对 Harness 没有意义。
- 远程 Codex 读不到 Mac 上的文件。带契约的计划要求至少一条 Codex 独立核验的证据（`verifiedBy` 为 `codex` 且不是 `self-report`）才能通过阶段审核，所以它需要一个独立渠道，例如拉取 Harness 推送的 Git 分支；没有渠道时只能如实登记为未核验，由人决定是否通过。
- 本机的技能及其辅助脚本只接受回环地址，在远程设备上不可用，规则因此全部写在提示词里。
- 远程 key 不按工具限制权限，持有它即可新建会话、派发任务；不用时用 `remove` 吊销。
- 等待批准或输入的阶段，只能由人在 Mac 的 Harness 界面里处理。

```text
你通过 MCP 服务 harness_desktop 远程使用另一台 Mac 上的 DeepSeek Harness。连接和密钥已经写在本机的 ~/.codex/config.toml 里。先做连接自检，然后记住下面的规则，之后我说“调用 dsh”时按规则办。

一、连接自检（现在就做，只读）
1. 调用 harness_status。确认 compatible 为 true、hostContract.satisfied 为 true，并且没有 startupFailure 和 queueFailure。
2. 告诉我：插件版本、Harness 版本、allowedRoots 列表、access.keyNames 里的名称。
3. 读取环境变量 CODEX_THREAD_ID，用它调用 session_binding_get，告诉我这个聊天有没有绑定 Harness 会话。读不到这个变量就直接告诉我。
4. 返回 401、429 或连不上时，停下来把原始错误告诉我，不要重试。同一来源 10 分钟内失败 5 次会被封禁。
5. 任何时候都不要输出 config.toml 的内容、Authorization 头或密钥，也不要把它们写进任务、文件或提交。

二、远程使用和本机使用的三点不同
1. 所有路径都是那台 Mac 上的路径。cwd 和 writePaths 必须落在 harness_status.allowedRoots 之内，你当前机器上的目录对 Harness 没有意义。这个聊天对应的 Mac 目录是：<填 Mac 上的绝对路径>
2. 你读不到那台 Mac 上的文件，也不能在那里运行命令。了解执行结果只能靠 plan_get 返回的 Harness 回复和 stage_events。
3. 阶段进入 waiting_approval 或 waiting_input 时，只能由我在那台 Mac 的 Harness 界面里处理。遇到就告诉我，并停止轮询。

三、什么时候可以用
1. 只有我明确说“调用 dsh”，或明确要求在 Harness 里执行某个任务时才派发。任务复杂、适合委派、我说“开始”或“继续”，都不算授权。
2. 查看状态不等于授权派发任务。
3. 一次授权只管那一个任务：它的派发、等待、审核、返工可以连续做，新任务要重新授权。

四、会话绑定
1. 每个 Codex 聊天固定对应一个 Harness 会话，以 CODEX_THREAD_ID 为键。已经绑定就一直用它，不因故障、换阶段或上下文丢失而新建或换绑。
2. 没有绑定时停下来问我。只有我明确说“新建 Harness 会话”才调用 session_create_and_bind：传一个稳定的 requestId、上面的 Mac 目录作为 cwd、codexChatTitle（这个聊天的实际名称）、projectName（实际项目名，不加 codex- 前缀），authorization.quote 填我的原话。
3. 返回超时或状态不明时，用同一个 requestId 和相同参数重试，不要换新的 ID。

五、派发与等待
1. 参数以工具自带的 schema 为准，调用前先读 schema。
2. plan_submit 要带：cwd、codexThreadId、稳定的 requestId（自己保存）、sourceGroup（项目名）、contract（目标、验收条件、权限上限、writePaths），以及每个阶段的 instructions、acceptance、access、writePaths。只读任务用 read-only。
3. 保存返回的计划编号、阶段编号和 revision。提交超时就用同一个 requestId 原样重提，它是幂等的；不要改内容或换 ID 重复派发。
4. 用 plan_wait 等待：timeoutSeconds 取 20 到 30，afterRevision 传最新的 revision。stateChanged 为 false 表示没有新情况，不用汇报，继续等。
5. 阶段停下后用 plan_get 读 Harness 的回复。下一步以返回的 nextAction 为准，排队原因看 dispatchHold。
6. 返工用 stage_review(revise) 或 stage_followup，始终在同一个会话里；调整未完成的阶段用 plan_replan；不要的计划用 plan_cancel。
7. 丢了计划编号，或要对已结束的计划继续：plan_list 传 codexThreadId 找回。finished 里的项要看 completion 和 nextAction，阶段都结束不等于任务完成。
8. 提交被 SESSION_PLAN_ACTIVE 拒绝，说明这个聊天已有未结束的计划，拒绝信息里有它的编号：续跑它，或先取消，不要绕开。

六、审核（远程时最容易出错的部分）
1. awaiting_review 只表示执行结束，不表示做对了。全部阶段通过后还要做 plan_review。
2. 你看不到文件，所以派发时就在 instructions 里要求 Harness 在回复中交付证据：改了哪些文件、关键改动的内容或 diff 摘要、运行的命令、工作目录、退出码、关键输出、没有验证的项。
3. 证据里的 verifiedBy 只有在你通过自己的渠道核对过时才能填 codex，例如拉取了我授权推送的 Git 分支并亲自检查。Harness 的报告将 verifiedBy 填为 harness，自述证据的 kind 填为 self-report。
4. 带契约的计划，阶段通过必须有一条你独立核对过的证据。没有独立渠道时不要把 Harness 的自述标成你核对过的，也不要记通过：告诉我哪些核对过、哪些只是 Harness 自述，由我决定怎么办。
5. plan_review 里没有核对的条件记为 unverified，并写进 limitations。
6. 不要让 Harness 里的子代理替你做审核。

七、汇报
1. 只汇报实质变化：阶段停下、需要我处理、失败、完成。
2. 等我处理期间停止轮询。
3. 出现 needs_attention、failed、interrupted 时，先弄清已经产生的副作用再决定是否续跑，不要原样重试失败的动作。

现在开始第一部分的自检。
```

提示词中的字段名对应当前接口：`harness_status` 的 `compatible`、`hostContract`、`startupFailure`、`queueFailure`、`access.keyNames`、`allowedRoots`，以及证据项的 `verifiedBy` 与终审条件的 `unverified`。接口改名时要同步改这里。

## 防爆破

- 同一来源 10 分钟内失败 5 次封禁 1 分钟，再犯翻倍，最长 60 分钟；封禁期内返回 429 并带 `Retry-After`，不校验 key。
- IPv4 按地址、IPv6 按 /64 网段计数。
- 非回环来源的失败响应延迟 1 秒返回；同时延迟的请求最多 32 个，超出直接断开。
- 最多 128 个并发连接，其中非回环来源最多 64 个，超出直接断开：局域网上的空连接占不满全部名额，本机始终连得上。沿用 10 秒请求头超时、40 秒请求超时与 1 MiB 请求体上限。
- 回环来源不封禁、不延迟，避免本机 Codex 被误伤。
- 封禁时记录一条 `access.blocked`；远程拒绝日志每分钟最多 120 条，超出只计数。

`harness_status.access` 显示监听地址、密钥文件状态、key 名称、封禁来源数与近期失败数。远程调用日志带 key 名称（不含 key 值），拒绝与封禁日志带来访 IP。

## 已知风险

- 监听为 HTTP：经 Tailscale 访问时由隧道加密；经局域网访问时 key 以明文传输，远程客户端应使用 Tailscale 地址。
- 个别 MCP 客户端可能要求非本机地址使用 HTTPS。
- 本机日志记录来访 IP 和所用 key 的名字；导出的诊断包不含这两项。
- 远程 Codex 读不到 Mac 上的文件，无法像本机那样独立验收；见上文“远程设备上的 Codex 怎么接入”。

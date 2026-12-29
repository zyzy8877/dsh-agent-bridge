# DSH Agent Bridge

通过 MCP 将编程任务交给 DeepSeek Harness（DSH）执行，在原对话中分阶段验收。

## 调用示例

| 阶段 | 指令 |
| --- | --- |
| 排查 | 共 53 条记录，「导出全部」只导出前 20 条。调用 DSH 排查原因，暂不改代码。 |
| 修复 | 继续调用 DSH 修复并补充回归测试，确认 53 条记录各导出一次。 |

## 从 DSH 安装

支持 DSH `>=0.4.0-rc.1 <0.5.0-0`。当前从 GitHub 安装，需要 Git 和可访问的 npm 注册表。

npm 首次发布后，可在「添加插件」输入 `@zyzy8877/dsh-agent-bridge` 安装预构建包。两种来源只选一个。

1. 在 DSH 打开「插件 → 添加插件」，粘贴下面的地址，点击「安装」，完成后点「立即启用」。不需要自己编译。

   ```text
   https://github.com/zyzy8877/dsh-agent-bridge.git
   ```

2. 在 DSH 主目录下的 `profiles/desktop/cordis.patch.yml` 配置项目目录。macOS 默认主目录为 `~/.dsh`，Windows 为 `%USERPROFILE%\.dsh`。设置过 `DSH_HOME` 的用自己的路径。

   ```yaml
   - id: dsh-agent-bridge
     config:
       listenHost: 127.0.0.1
       port: 21986
       allowedRoots:
         - "/Users/USERNAME/projects/example"
   ```

   把示例换成你的项目绝对路径。Windows 可以写成 `"D:/Projects/example"`。默认只允许本机连接，不授权任何项目。请只填需要的项目目录。

3. 完整退出并重新打开 DSH，按 [客户端配置说明](docs/clients.md) 接入 Codex、Claude Code 或 Antigravity。调用 `harness_status` 检查连接和授权目录。
4. 在客户端发送「为当前对话新建并绑定 DSH 会话」。每个对话只需绑定一次。

若 DSH 主目录下的 `cordis.patch.yml` 也配置了此插件，其中的 `config` 会完整覆盖 desktop 配置。

[远程访问](docs/remote-access.md) · [测试说明](docs/ci.md)

## 手动更新

**npm 安装**　发布后，在 DSH 插件页选择更高的兼容版本，确认更新。发布新版本不会替你更新本机插件。

**GitHub 安装**　DSH 获取 `main` 的当前提交。重启 DSH 不会自动更新插件。

1. 确认会话和后台作业已停止，备份配置与任务数据，完全退出 DSH。
2. 在已配置 DSH CLI 的终端执行以下命令。

   ```sh
   dsh plugin --profile desktop add --ignore-scripts --save-exact https://github.com/zyzy8877/dsh-agent-bridge.git
   ```

3. 重新打开 DSH，调用 `harness_status` 核对插件版本和构建指纹。

## 接口

| 工具 | 用途 |
|---|---|
| `harness_status` | 运行版本、构建指纹、兼容性、宿主契约、队列故障、活动、沙箱策略、读取计时、远程访问状态 |
| `session_binding_get` | 查当前 Codex 线程的绑定，不创建 |
| `session_create_and_bind` | 用户明确要求新建时，首次创建并绑定会话 |
| `plan_submit` | 幂等提交计划，派发首个阶段 |
| `plan_wait` | 等到状态变化或超时（最长 30 秒），返回状态摘要与 `stateChanged` |
| `plan_get` | 工作视图：状态、下一步、尝试摘要、未通过阶段的检查点与 DSH 回复 |
| `plan_record` | 完整记录，含 Codex 提交的契约、指令、证据、审核意见 |
| `plan_list` | 未结束计划的状态摘要，加最近若干已结束计划；可按 `codexThreadId` 过滤 |
| `stage_events` | 当前尝试的事件摘要，带游标；审批事件带申请理由 |
| `stage_review` | 阶段验收：`pass` 放行下一阶段，`revise` 在原会话返工 |
| `stage_followup` | 在原会话续跑（纠错、环境修复、检查点恢复） |
| `stage_cancel` | 请求停止阶段及其归属工作；或放弃已停止的阶段。可重复调用；带 `attemptRequestId` 时只作用于那一次尝试 |
| `plan_replan` | 替换已停止的未通过阶段，保留已通过阶段和历史 |
| `plan_review` | 按契约的每个完成条件做终审 |
| `plan_pause` / `plan_resume` | 暂停或恢复后续派发，不影响正在执行的阶段 |
| `plan_cancel` | 确认没有阶段在执行后，取消整个计划；带 `expectedRevision` 时计划已变化则拒绝 |
| `diagnostics_export` | 导出只含元数据的诊断包 |

提交、续跑、评审、重排、终审、首次绑定都带稳定的 `requestId`，重试必须用同一个 ID 和相同参数；评审、重排、终审另带 `expectedRevision`。返回超时后先查原请求是否已被接收，不换 ID 重发。续跑与返工的 `requestId` 也是新尝试的编号，不能复用本阶段已有尝试的编号（`ATTEMPT_ID_IN_USE`）。`plan_pause`、`plan_resume`、`stage_cancel`、`plan_cancel` 不带 `requestId`，重复调用是安全的；两个取消分别用 `attemptRequestId`、`expectedRevision` 防止迟到的请求作用到新的工作上。

宿主未就绪（宿主接口缺失、启动失败或服务断开）时，需要宿主的变更（提交、续跑、评审、重排、终审、取消、首次绑定）与 `stage_events` 统一返回 `HOST_NOT_READY`，已记录请求的重放也一样，就绪后用原 ID 重试即可。`plan_pause`、`plan_resume` 只改桥接自己的派发意愿，照常可用。`plan_list`、`plan_wait` 只读状态库；`plan_get`、`plan_record` 另外向宿主查询工作区关联，宿主不可用时该项为 `unavailable`，其余照常返回。宿主挂接后先执行启动对账，未就绪期间已排队的变更不会抢在它前面；启动对账失败时记入 `queueFailure` 并在后续唤醒中重试，期间变更照常受理。宿主断开时已经排队或在途的对账与派发会停手：不对阶段下结论，还没发出的派发留在队列里，重新挂接后继续。

## 计划、阶段与下一步

每个 Codex 线程最多一个未结束计划。阶段按顺序执行，同一个 DSH 会话串行；不同会话可以并行，包括同一目录。

派发前按计划创建顺序，每组最多并发检查 4 个独立会话。较早的会话忙碌、未确认空闲或检查超时，本轮先跳过，下一轮仍保留原优先级。等待期间预读到的空闲结果会在轮到该计划时再核实。写库和实际提交继续串行。对账后的计划只在同一轮派发中复用。

`stage_events` 默认读取当前尝试。分页时指定 `scope=attempt`，将上一页的 `nextSeq` 作为 `afterSeq`，根据 `hasMore` 判断是否继续。指定 `scope=session` 或仅传 `afterSeq` 时，读取范围为整个会话。

阶段状态与默认下一步（`src/stage-states.mjs`）：

| 状态 | 含义 | `nextAction` |
|---|---|---|
| `queued` | 排队；`dispatchHold` 说明在等什么（`paused`、`task-review-revise`、`session-busy`） | `wait`，暂停时为 `resume-when-ready` |
| `submitting`、`running`、`waiting_background`、`cancel_requested` | 已派发，尚未收敛 | `wait` |
| `waiting_approval`、`waiting_input` | DSH 在等用户审批或回答 | `hand-to-user-in-harness` |
| `awaiting_review` | 执行结束，等 Codex 验收 | `review-stage` |
| `needs_attention`、`failed`、`interrupted` | 需要 Codex 先核对副作用 | 按失败分类，例如 `reconcile-without-replay`、`inspect-effects-and-repair` |
| `cancelled` | 阶段已放弃，后续阶段不会越过它 | `replan-or-cancel-plan` |
| `passed` | 已通过，不可再改 | — |

计划状态由 `completion` 表示。阶段全部通过后，计划进入 `ready_for_final_review`。调用 `plan_review` 完成终审，通过后状态为 `completed`。其他状态包括 `in_progress`、`needs_attention` 和 `cancelled`。按 `nextAction` 执行下一步。

`plan_wait` 只在状态变化或出现新的待审成果时提前返回，步数、用量、回复正文这类进度不结束等待。每次以返回的 `revision` 继续等，以 `nextAction` 判断下一步。

### 对象与状态归属

| 对象 | 身份 | 状态从哪来 | 何时结束 |
|---|---|---|---|
| 计划 | `id`；提交幂等键 `requestId` | 阶段与终审推出 `completion`，不单独存 | 阶段全部通过或取消；契约计划还要终审通过才算 `completed` |
| 阶段 | `id` | `executionState` 由对账从 DSH 会话推出；`reviewState` 由 `stage_review` 决定 | 通过后不可再改；被 `plan_replan` 替换后退役，记录保留 |
| 尝试 | 阶段内的 `requestId` | DSH 会话事件 | 续跑或返工时归档，换一次新尝试 |
| 检查点 | 属于结束的那次尝试 | 中断时桥接自动记录，或 Codex 续跑、返工时提供 | 只交给紧接着的下一次尝试；之后有尝试正常完成即作废 |
| 评审、回执 | 追加记录 | Codex 提交 | 只增不改 |

三件事要分开看：尝试结束（DSH 的 `endReason`）不等于阶段通过（`stage_review pass`），阶段全部通过也不等于任务完成（契约计划还要 `plan_review pass` 且之后没有新的尝试）。

新的尝试不继承上一次的执行事实：派发时会话的实际模式（`accessMismatch` 的依据）、备注都从这次重新记录，派发失败或回执丢失时保持未知。

## 契约与证据

新计划带 `contract`：`objective`、带稳定 ID 的 `criteria`、`permissionCeiling`、工作区相对的 `writePaths`。每个阶段声明 `access`（`read-only` 或 `workspace-write`），修改阶段另声明自己的 `writePaths`，范围不能超出契约。

```json
{
  "requestId": "新 UUID", "title": "修复重复事件累计", "cwd": "/absolute/workspace", "codexThreadId": "当前线程 UUID",
  "contract": { "objective": "重复事件只累计一次", "criteria": [{ "id": "behavior", "description": "重复不累计，回归通过" }],
    "permissionCeiling": "workspace-write", "writePaths": ["src"] },
  "stages": [{ "title": "修复并验证", "instructions": "复现并修复", "acceptance": "报告预期与实际行为",
    "access": "workspace-write", "writePaths": ["src"] }]
}
```

`evidenceItems` 每项有唯一 `id`、`kind`（`artifact`/`test`/`source`/`observation`/`self-report`）、`summary`、`verifiedBy`（`codex`/`harness`）。`kind: "test"` 必须有 `command`、`exitCode` 和非空 `assertions`，缺哪项报哪项；`expectedExitCode` 默认 0。契约计划的阶段通过至少需要一条 Codex 独立核验的证据（`verifiedBy: codex` 且不是 `self-report`）。

`plan_review(pass)` 要求所有阶段已通过、每个完成条件都引用了独立证据且测试退出码符合预期。`completed` 记录的是 Codex 的验收决定，不表示查询时重新核验过文件（`fileAudit.evidenceFreshness: not-rechecked`）。

## 会话绑定

- 每个 Codex 线程（`CODEX_THREAD_ID`）固定绑定一个 DSH 会话，一对一，持久保存在 `~/.dsh/storages/codex_bridge_bindings.json`。
- 只有用户本人明确要求新建时，才通过 `session_create_and_bind` 首次创建；需要实际聊天名 `codexChatTitle`、项目名 `projectName` 和用户原话 `authorization.quote`。工作区命名为 `codex-<projectName>`。
- 任务工具不会新建、换绑或重建会话。绑定会话丢失、归档或目录不符时停止，由用户决定。
- 用户删除过的工作区不会被自动重建（`WORKSPACE_RESTORE_REQUIRED`），须用户在 DSH 里恢复。

## 权限与审批

- 阶段的 `access` 和 `writePaths` 是任务约定，桥接不强制、不切换会话模式。每次派发记录会话当时的实际模式，与声明不同时阶段带 `accessMismatch: { declared, actual }`。要硬性只读，在 DSH 里把会话设为只读。
- `workspace-write` 会话只能写工作目录、临时目录和 DSH 配置的额外可写目录。写其他位置时，DSH 的模型会为该命令申请提权，阶段进入 `waiting_approval`，只能由用户在 DSH 里批准。申请理由见 `stage_events` 中 `approval/asked` 的 `reason`。
- 额外可写目录（构建缓存等）写在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的沙箱策略条目里，桥接不持有也不修改：

```yaml
- id: sandbox-policy
  name: "@deepseek-ai/dsh-sandbox-policy"
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
    workspaceRoot: !!js process.cwd()
    additionalWritableRoots:
      - "/Users/<用户>/.gradle/caches"
```

  `config` 是整体替换，`mode` 与 `workspaceRoot` 要照抄内置值；列表里任何一个目录不存在或是符号链接，整条策略被拒绝，所有写入命令都会失败。改完重启 Harness。`harness_status.testCapabilities` 列出运行中生效的目录和默认模式，`node scripts/doctor.mjs` 逐个校验。
- 在沙箱里再调用 `sandbox-exec` 会失败（macOS 限制），这类命令需要提权或交给 Codex。

## 对账、读取延迟与恢复

- 桥接每 2 秒对账一次，会话事件只让对账提前发生；状态的正确性不依赖事件。
- 单次会话读取限时 2 秒。逾时、上一次读取尚未返回、读取期间会话仍在变化，都算读取延迟：同一阶段连续 3 轮才上报为 `needs_attention`，恢复后自动回到执行中。排队阶段读不到会话时只继续排队；待审阶段保持 `awaiting_review`，只在备注说明，审核时会重新核对会话。审核、续跑遇到时得到可重试的拒绝。
- 会话事件逐条折算：一条事件折算出错（缺字段或取值无法解析）时，阶段停在该事件之前并转为 `needs_attention`，备注指出事件类型与序号；插件适配后从同一位置继续，不会跳过它。这期间 `stage_cancel` 仍会请 DSH 停止，宿主确认会话与归属工作都停止后阶段转为 `cancelled`，计划可以照常结束。
- 队列循环出错（例如状态库被锁）记在 `harness_status.queueFailure`，下一轮自动重试，成功即清除。
- 某个阶段对账推出的记录不符合存储结构时（桥接自身缺陷），只把这个阶段记为 `needs_attention`（取消中且宿主已确认停止的记为 `cancelled`），备注写明字段，本轮对它的改动全部丢弃；其他计划照常对账。
- `stage_cancel` 之后阶段停在 `cancel_requested` 且备注写着取消待核对时，再调一次会重新请求停止。宿主确认停止后才变为 `cancelled`。
- 取消生效后，当前尝试的事件最多读到最后确认的位置。续跑沿用原会话和可选的 `expectedRevision`，其他任务的回复和用量不计入本次尝试。显式指定 `scope=session` 仍可读整个会话。
- 阶段交接只列出通过独立核查的成果。自述和退出码不符合预期的测试仍保存在完整评审中。子任务检查失败后暂时视为空闲未确认，间隔 2 秒可再次检查，宿主重挂后重新核实。
- 取消请求可带 `attemptRequestId`（状态摘要里的 `stage.attempt.requestId`）。返工或续跑后，若标识指向上一次尝试，桥接返回 `ATTEMPT_SUPERSEDED`，当前尝试继续执行。阶段尚未派发时返回 `ATTEMPT_UNKNOWN`。
- 重启后从原会话和回执核对，只自动发送明确还没发出的排队阶段，不重放已发出的请求。Harness 重启前做过工具操作的阶段会进入 `needs_attention`，由 Codex 核对副作用。
- 保存派发状态失败时，`queueFailure` 记录故障。下一轮从库里重读，仍为 `queued` 时可以派发，已为 `submitting` 时只对账。客户端重试沿用原请求 ID 和参数。
- 重排后可以用原请求核对退役阶段的续跑和返工回执，不能对退役阶段发起新操作。`latestCheckpoint` 优先展示现行阶段的检查点。

## DSH 兼容性检查

实测 DSH 版本为 `0.4.0-rc.1`。在插件目录运行 `node scripts/doctor.mjs` 可检查宿主版本、插件配置、MCP 连接和状态库。该命令只读，检查失败时返回非零退出码。

| 检查项 | 排查方式 |
| --- | --- |
| 宿主接口 | 查看 `harness_status.hostContract` 中的缺失项。接口不完整时仅提供只读能力。 |
| 会话事件 | 出现 `EVENT_SHAPE_CHANGED` 时，根据 `harness_status.eventShape` 核对事件类型和字段。 |
| 任务队列 | 查看 `harness_status.startupFailure` 和 `harness_status.queueFailure`。 |

## 远程访问

默认监听 `127.0.0.1:21986`。所有请求（含 `/health`）均需提供 `Authorization: Bearer <key>`。本机令牌仅限回环连接。远程设备使用独立密钥，详见[远程接入说明](docs/remote-access.md)。

## 诊断

- `harness_status`：`harnessVersion` 与 `testedHarnessVersion`（两者不同表示当前宿主在声明范围内但未实测）、`compatible`、`queueFailure`、`startupFailure`、`hostContract`、`eventShape`、`activity`（绑定会话是否空闲及原因）、`testCapabilities`、`sessionReadTimings`（会话读取的次数、慢读取次数，以及落盘、读取、活动判定三步的最大耗时；只在内存累计，重启清零）、`access`、`logging`。
- 通过 `harness_status.logging.directory` 查看日志目录。日志仅记录元数据，按大小和天数轮转。使用 `diagnostics_export` 可按 `planId` 导出诊断包。
- `node scripts/collab-usage.mjs --rollout <Codex 会话记录.jsonl> --plan <planId>`：统计一个计划在 Codex 一侧的请求数、用量和等待空转，只在仓库里使用。
- `node scripts/usage-report.mjs [--week YYYY-MM-DD]`：按周汇总执行与审核、DSH 一侧的时间去向（模型、工具、失败请求的等待）以及桥接的调用和运行时间段。只读，只输出数字，只在仓库里使用。会话经宿主自己的持久化插件只读打开，不解析会话文件。

## 状态存储

| 内容 | 位置 |
|---|---|
| 计划、阶段、尝试、审核、回执 | `~/.dsh/storages/codex_bridge.sqlite`（WAL，0600）；关键不变量由约束和触发器强制，已通过阶段与审核记录只增不改 |
| 会话绑定 | `~/.dsh/storages/codex_bridge_bindings.json` |
| 工作区路径历史 | `~/.dsh/storages/codex_bridge_workspaces.json` |
| 远程 key | `~/.dsh/storages/codex_bridge_access.json` |
| 插件配置（`allowedRoots`、`port`、`listenHost` 等） | `~/.dsh/profiles/desktop/cordis.patch.yml` 中的 `id: dsh-agent-bridge` 条目 |

`allowedRoots` 里已删除或未挂载的目录不授权任何目录，其余根目录照常生效；`doctor.mjs` 的“桥接配置”一项会把失效的目录列出来。

## 代码结构

| 模块 | 负责 |
|---|---|
| `src/index.mjs` | 插件入口：配置结构、装配各模块、挂接宿主服务、维护宿主就绪标志 |
| `src/status-report.mjs` | `harness_status` 的内容 |
| `src/mcp.mjs` | 鉴权 HTTP 与 MCP 工具表：入参校验、调用队列、按视图返回 |
| `src/queue.mjs` | 计划队列：串行执行变更、准入、派发、对账、等待通知 |
| `src/session-observations.mjs` | 会话读取的去重、逾时与延迟记账 |
| `src/stage-states.mjs` | 阶段状态机：各状态的性质（可停止、可评审、可续跑等）与由宿主观察推出状态的规则 |
| `src/plan-status.mjs` | 计划级判定：当前阶段、派发等待原因、完成度、下一步、终审是否仍有效 |
| `src/plan-views.mjs` | 返回视图：完整记录、工作视图、状态摘要、计划清单 |
| `src/records.mjs`、`src/stage-prompt.mjs` | 入参与存储记录的结构、失败分类；派发给 DSH 的提示词 |
| `src/plan-store.mjs` | SQLite 状态库：聚合读写、差量提交、约束与触发器 |
| `src/harness.mjs` | 宿主适配器：对 DSH 会话相关服务的全部调用（会话读写、活动判定、取消、宿主通知） |
| `src/host-events.mjs`、`src/host-event-fields.mjs` | 宿主会话事件的全部读取点（折算、取消范围、事件摘要）；读取的事件、字段与取值的登记，以及对照宿主结构定义的核对 |
| `src/host-contract.mjs` | 宿主接口清单与启动自检 |
| `src/session-bindings.mjs`、`src/workspace-registrations.mjs` | 会话绑定登记；工作区路径历史 |
| `src/allowed-roots.mjs`、`src/fingerprint.mjs`、`src/json-file.mjs` | 目录授权判断；请求指纹；整体替换 JSON 文件 |
| `src/errors.mjs`、`src/diagnostics.mjs` | 业务拒绝；元数据日志与诊断包 |

知道宿主长什么样的代码只在 `src/harness.mjs` 和三个 `src/host-*.mjs` 里；队列、MCP 和入口只认桥接自己定义的观察结果与事件摘要。

脚本对桌面版安装布局的认识集中在 `scripts/host-location.mjs`：应用包与自带运行时的路径、内置命令行、Harness 主目录的结构、宿主依赖树里的 YAML 解析器、内置组合包补丁和结构定义文件的位置。这些不是宿主的公开接口，桌面版改了布局时只改这一个文件。

## 测试

开发环境使用 Node 22.22.3 和 pnpm 12.15.0。先执行 `pnpm install --frozen-lockfile`。以下命令相互独立。

- `pnpm test` 只运行单元测试，不构建插件，不启动 DSH。
- `pnpm run package:release` 在临时目录生成独立清单，输出 `dist/dsh-agent-bridge.tgz`、`SHA256SUMS` 和 `release-manifest.json`。
- `pnpm run test:release` 在打包后执行 npm 离线试运行及双渠道发布演练。配置见[发布说明](https://github.com/zyzy8877/dsh-agent-bridge/blob/main/docs/publishing.md)。
- `pnpm run test:smoke source` 从当前本地 Git 提交安装，工作树中的运行源码应与 HEAD 一致。用 `pnpm run test:smoke release` 检查预构建包，两者都在临时目录中使用模拟的 DSH 模块和独立凭据。
- `pnpm run test:ci` 与 `pnpm test` 使用相同的单元测试集合，额外记录实际运行的用例摘要、失败、跳过与取消数量。
- `pnpm run test:dsh` 用真实 DSH 加本地模拟模型，分别从当前 Git 提交和预构建包安装、运行任务、审核并重启。先生成候选包，运行时使用 Node 26.15.1。无需个人 API 密钥。
- [Ubuntu CI](.github/workflows/ci.yml) 每次运行一份通用单测、构建一次，并用真实 DSH 验证 Git 源码和候选包。汇总作业核对提交、用例、宿主与候选包摘要。
- `pnpm run test:desktop` 和 `pnpm run test:clients` 保留为本地桌面验收命令。运行条件和记录范围见[测试分层与复现](docs/ci.md)。
- `pnpm run check`：语法检查。
- 原生测试需要 Harness 自带的运行时，先 `pnpm run build`：

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" test/host-preflight.mjs
```

  同样方式运行 `test/native-policy.mjs`、`test/native-compatibility.mjs`、`test/native-workspace-recovery.mjs`、`test/native-model-route.mjs`。
- `test/scenarios` 是真实模型验收用的样例，复制到隔离目录后使用。

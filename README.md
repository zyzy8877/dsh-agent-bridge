# DSH Agent Bridge

在 Codex 里拆任务，让 DSH 写代码、跑测试，再让 Codex 检查改动。整个过程都在同一个对话里，不用来回复制需求和执行结果。

比如，列表有 53 条数据，点「导出全部」却只导出了第一页。

> 调用 DSH，帮我查下为什么只导出了 20 条。先查原因，暂时不要改代码。

确认原因后，在同一个对话里继续。

> 让 DSH 修复，补上回归测试。你再检查一下，确认 53 条都能导出，没有重复，也没有遗漏。

插件通过 MCP 把当前对话和一个 DeepSeek Harness（DSH）会话绑定起来。每个阶段做完，DSH 会等客户端验收。需要返工，沿用原来的会话。

## 从 DSH 安装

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
4. 第一次用，在客户端里说「为当前对话新建并绑定一个 DSH 会话」。同一个对话只需绑定一次。

已有配置的用户升级后可以继续用原来的端口、授权目录、会话和令牌。主目录的 `cordis.patch.yml` 如果也设置了 `config`，会整块覆盖 desktop 配置。详见 [旧配置升级](#旧配置升级)。

[远程访问](docs/remote-access.md) · [测试说明](docs/ci.md) · [变更记录](CHANGELOG.md)

## 版本号

声明支持的宿主范围写在 `package.json` 的 `engines.dsh`，当前是 `>=0.4.0-rc.1 <0.5.0-0`。同一小版本内的后续 Harness 版本直接可用，不需要更新插件；能否派发由启动自检决定，见“宿主升级后”。

`peerDependencies` 记录实测过的宿主版本，当前是 `0.4.0-rc.1`。插件版本号跟随它：首次发布与宿主同号，之后追加序号（`0.4.0-rc.1-1`、`-2`……，当前是 `0.4.0-rc.1-3`）。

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

`stage_events` 默认只读当前尝试。连续翻页时传 `scope=attempt` 和上一页的 `nextSeq` 作为 `afterSeq`，根据 `hasMore` 判断是否继续。只传 `afterSeq` 仍按旧接口读取整个会话。每页最多向宿主请求 `limit + 1` 条，已知尝试上界时不会读过该位置。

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

计划级 `completion`：`in_progress`、`needs_attention`、`ready_for_final_review`（阶段全部通过，还欠 `plan_review`）、`completed`、`cancelled`；旧版无契约计划全部通过时为 `legacy_completed`。对应的下一步有 `review-task-evidence`、`address-review-findings`、`deliver`、`none`。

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
- 单次会话读取限时 2 秒。逾时、撞上未返回的旧读取、读取期间会话仍在变化，都算读取延迟：同一阶段连续 3 轮才上报为 `needs_attention`，恢复后自动回到执行中。排队阶段读不到会话时只继续排队；待审阶段保持 `awaiting_review`，只在备注说明，审核时会重新核对会话。审核、续跑遇到时得到可重试的拒绝。
- 会话事件逐条折算：一条事件折算出错（缺字段或取值无法解析）时，阶段停在该事件之前并转为 `needs_attention`，备注指出事件类型与序号；插件适配后从同一位置继续，不会跳过它。这期间 `stage_cancel` 仍会请 DSH 停止，宿主确认会话与归属工作都停止后阶段转为 `cancelled`，计划可以照常结束。
- 队列循环出错（例如状态库被锁）记在 `harness_status.queueFailure`，下一轮自动重试，成功即清除。
- 某个阶段对账推出的记录不符合存储结构时（桥接自身缺陷），只把这个阶段记为 `needs_attention`（取消中且宿主已确认停止的记为 `cancelled`），备注写明字段，本轮对它的改动全部丢弃；其他计划照常对账。
- `stage_cancel` 之后阶段停在 `cancel_requested` 且备注写着取消待核对时，再调一次会重新请求停止。宿主确认停止后才变为 `cancelled`。
- 取消生效后，当前尝试的事件最多读到最后确认的位置。续跑沿用原会话和可选的 `expectedRevision`，不把期间其他任务的回复或用量归入旧尝试。显式指定 `scope=session` 仍可读整个会话。
- 阶段交接只列出通过独立核查的成果。自述和退出码不符合预期的测试仍保存在完整评审中。子任务检查失败后暂时视为空闲未确认，间隔 2 秒可再次检查，宿主重挂后重新核实。
- 取消请求可带 `attemptRequestId`（状态摘要里的 `stage.attempt.requestId`）。返工或续跑已开始新的尝试时，带旧标识的请求返回 `ATTEMPT_SUPERSEDED`，不会停止、撤回或放弃新的尝试；阶段还没派发过时返回 `ATTEMPT_UNKNOWN`。
- 重启后从原会话和回执核对，只自动发送明确还没发出的排队阶段，不重放已发出的请求。Harness 重启前做过工具操作的阶段会进入 `needs_attention`，由 Codex 核对副作用。
- 保存派发状态失败时，`queueFailure` 记录故障。下一轮从库里重读，仍为 `queued` 时可以派发，已为 `submitting` 时只对账。客户端重试沿用原请求 ID 和参数。
- 重排后可以用原请求核对退役阶段的续跑和返工回执，不能对退役阶段发起新操作。`latestCheckpoint` 优先展示现行阶段的检查点。

## 安装、升级与回退

| 安装入口 | 地址模板 | 实际加载 |
| --- | --- | --- |
| Git 仓库 | `https://github.com/zyzy8877/dsh-agent-bridge.git` | `main` 上的 JS 源码，可能包含尚未发版的改动。需要 Git 和可用的依赖注册表 |
| 指定版本 | `https://github.com/zyzy8877/dsh-agent-bridge/releases/download/<tag>/dsh-codex-bridge.tgz` | 该版本的预构建附件，已打包 MCP SDK 和 Zod。待首个 Release 发布后可用 |

两个入口都不需要用户编译。DSH 按 Git 来源处理仓库地址，不会自动改用 Release 附件。不要选择 GitHub 自动生成的源码压缩包。详见 [DSH 的组合包与配置覆盖规则](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/user/develop/basic/publish.zh.md)。

通过 DSH 添加的插件请在 DSH 中更新或移除。切换来源前先核对当前版本和数据兼容性，避免重复启用。仓库地址默认安装 `main` 的当前提交。更新需要手动操作，重启 DSH 不会自动拉取后续提交。升级前请妥善备份本地状态。新存储格式的自动迁移仍在计划中。

### 旧配置升级

新插件 ID 为 `dsh-agent-bridge`。升级时，在原有配置里把 `id: codex-bridge` 改为 `id: dsh-agent-bridge` 即可。保留原有的 `name`、`config`、凭据和数据文件。若有多层配置，请一起修改。回退到旧版时把 ID 改回去。

只含原有 `name`、`config` 和启用状态的旧配置可以继续读取，插件不会改写文件。新旧 ID 并存、旧条目被停用或含有其他宿主设置时，桥接会停止加载并提示检查配置。

### 旧版 macOS 手动安装器

以下命令仅用于旧安装器管理的环境或开发者回归，依赖桌面应用内的运行时。已有 DSH 直装记录时不要叠加旧安装器。

从仓库根目录运行升级命令。

```sh
node scripts/upgrade.mjs
```

1. Harness 在运行时，构建前和请求退出前均检查会话、作业和执行中的阶段。绑定会话仅有待处理输入或子任务检查时也会复核，仍忙则不自动退出。
2. 构建并打包。失败时 Harness 不受影响。
3. 请 Harness 退出。它常常不自动退出，这时手动退出即可，脚本最多等 5 分钟，不强杀。
4. 运行安装器 `scripts/install.mjs`：先跑首次绑定隔离回归，再备份、安装、核对构建指纹和受保护文件。
5. 重新打开 Harness（原本没在运行则不打开，需手动 `open -a "DeepSeek Harness"`），等桥接以新构建就绪，再运行安装核验与诊断。

- 升级只更新插件包和必要的安装引用；`cordis.patch.yml`、Codex 配置、白名单、绑定和计划保持原样，安装前后逐字节核对。
- 安装器自身的故障注入回归不在安装时跑。改过 `scripts/` 下的安装、备份或恢复代码后，安装前先运行 `pnpm run test:upgrade`（`adopt-host-version.mjs` 包含这项检查）；`upgrade.mjs` 不会替你检查。
- 安装前和写回时复核插件登记、补丁和锁文件。即使包管理器正常退出，发现其他插件被改动也会停止并保留现场。
- 备份与恢复遵循 `stateDatabasePath`、`bindingRegistryPath` 和 `workspaceRegistrationPath`，库文件与 WAL、SHM 一起处理。完整恢复时发现快照路径与当前配置不同会先停止。
- 快照位于 `~/Documents/backup/dsh-codex-bridge/<时间戳>/`。首次绑定回归通过后才报告安装完成并轮换，保留最近 3 份完整快照。未完成或指纹不符的目录单独保留，退版前的备份不参与轮换。
- 首次安装（配置里还没有 `allowedRoots`）在 Harness 退出后手工执行：

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/install.mjs /absolute/path/dist/dsh-codex-bridge.tgz /authorized/workspace/root
```

- 打开 Harness 后用同样的方式运行 `scripts/verify-install.mjs`，只读核验运行版本、构建指纹、已安装文件和鉴权 MCP。
- 卸载：Harness 停止后运行 `scripts/uninstall.mjs`。先写一份与安装相同的快照（`before-uninstall-*`），只删桥接自己的配置条目，同一块里的其他插件保留；中途失败时写回已改的文件。
- 退版：Harness 停止后运行 `scripts/rollback.mjs <备份目录>`，只切换插件包，保留当前配置、绑定和计划。`--restore-snapshot` 会整份恢复快照，可能覆盖之后的计划和回执，须单独授权。

## 宿主升级后

宿主在声明范围内升级时，桥接照常加载，不需要重装。

1. `node scripts/doctor.mjs`：只读，列出宿主准入、宿主升级说明、已安装插件、配置、令牌、运行状态、会话事件结构、额外可写目录、状态库、远程 key 等检查项，有问题时退出码非零。全部正常就不用处理；“宿主准入”一项会注明当前版本是否实测过。“会话事件结构”一项对着宿主随应用包发布的结构定义，核对桥接读取的事件字段和取值还在不在，不用等任务跑起来才发现。“宿主升级说明”一项在宿主换了版本时，列出上次适配之后宿主新增的升级说明（清单记在 `host-upgrade-notes.json`，适配脚本通过后更新），适配前逐条看。
2. 出现下面任一情况才需要适配：宿主超出声明范围、“运行状态”报宿主接口缺失、“会话事件结构”报不一致、阶段报 `EVENT_SHAPE_CHANGED`。在仓库根目录运行 `node scripts/adopt-host-version.mjs`：脚本将 `peerDependencies` 对齐宿主实际版本并改写 `engines.dsh` 的范围，再跑构建、原生测试、全部单元测试和升级门禁，任一步失败即还原清单。接口确有变化时测试会指出是哪一项，改完代码再运行。
3. 验证通过后按上面的方式安装。若宿主已拒绝加载旧插件，升级脚本无法通过桥接确认空闲。请先在 DSH 确认会话和后台作业已停止，手动退出后再升级，重新打开后运行安装核验。

在未实测的版本上，自检和诊断通过只说明用到的接口、事件字段和取值还在，行为有没有变没有验证过。想确认时运行第 2 步的脚本，它同时把实测版本推进到当前宿主。

桥接只用宿主的公开接口：各包 `exports` 声明的入口、挂在上下文上的服务的公开成员、宿主声明的通知，以及宿主发布了结构定义的会话事件。用到哪些登记在两处：

- `src/host-contract.mjs`：宿主服务的方法与属性、Agent 级接口所在的类、订阅的宿主通知。对这些服务的调用都在 `src/harness.mjs`。
- `src/host-event-fields.mjs`：读取的会话事件、字段和据以分支的取值。读取点都在 `src/host-events.mjs`。

登记与实际访问是否一致由单元测试从源码核对，访问了没登记或登记了没访问都会失败。核对分三个时机：

| 时机 | 核对什么 | 不符时 |
|---|---|---|
| 启动自检 | 服务的方法与属性、Agent 级接口所在的类、事件名 | 桥接保持不兼容，只读工具可用，`harness_status.hostContract` 列出缺失项 |
| 读到事件时 | 必需字段 | 报 `EVENT_SHAPE_CHANGED`：折算时阶段停在该事件处，适配后从原位置继续；取消时能归到本次尝试的工作照常请宿主停止，缺字段的事件在阶段备注里点名 |
| 适配与诊断 | 上面全部成员对着宿主导出的真实类；事件字段、取值和会话头字段对着宿主的结构定义 | 适配脚本的原生测试失败并点名；`doctor.mjs` 的“会话事件结构”报不一致 |

投影（`inbox`、`subagentCatalog`、`userQuestions`）没有事先核对的办法：宿主不提供查询已注册投影的公开方法，改名只会表现为状态不准。

契约只查得到服务自己的成员，查不到服务返回的对象上的成员（工作区、Agent、作业）。这部分靠原生测试对着真实对象核对，以及升级门禁里的首次绑定回归；判断新宿主时要把适配脚本的 8 步跑完，不能只看前几项。

## 远程访问

新安装默认监听 `127.0.0.1:21986`，所有请求（含 `/health`）都要 `Authorization: Bearer <key>`。本机令牌只对回环来源有效；远程 key 用 `node scripts/access-key.mjs add|list|remove <名称>` 管理，修改后无需重启。旧安装若依赖默认的全网卡监听，请在升级前显式选择可信接口。非回环来源最多占 64 个连接，余下的留给本机。防爆破、远程 Codex 的配置和提示词、已知风险见 [docs/remote-access.md](docs/remote-access.md)。

## 诊断

- `harness_status`：`harnessVersion` 与 `testedHarnessVersion`（两者不同表示当前宿主在声明范围内但未实测）、`compatible`、`queueFailure`、`startupFailure`、`hostContract`、`eventShape`、`activity`（绑定会话是否空闲及原因）、`testCapabilities`、`sessionReadTimings`（会话读取的次数、慢读取次数，以及落盘、读取、活动判定三步的最大耗时；只在内存累计，重启清零）、`access`、`logging`。
- 日志：`~/.dsh/logs/codex-bridge/`，只记元数据（不含提示、回复、凭据、工具参数），按大小和天数轮转。`diagnostics_export` 可按 `planId` 导出。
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

状态库为空而旧的 `codex_bridge.json` 仍有计划时拒绝启动（`PLAN_STORE_MIGRATION_REQUIRED`），迁移约定见 CHANGELOG 的“0.5.0：计划状态库”。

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
- `pnpm run package:release` 在临时目录生成独立清单，输出 `dist/dsh-codex-bridge.tgz` 和 `dist/SHA256SUMS`。根目录的 `pnpm pack` 打包源码入口。
- `pnpm run test:smoke source` 从当前本地 Git 提交安装，工作树中的运行源码应与 HEAD 一致。用 `pnpm run test:smoke release` 检查预构建包，两者都在临时目录中使用模拟的 DSH 模块和独立凭据。
- `pnpm run test:upgrade` 另行构建并运行首次绑定回归、安装故障注入和模拟安装成功路径。需要真实 macOS 宿主环境。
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

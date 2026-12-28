# 更新记录

按版本叠加的历史说明，原样保留自 0.2.2-rc.5-8 之前的 README。各节描述的是当时的行为，后续版本可能已改变或撤销；当前行为以 [README](README.md) 为准。

插件版本号曾独立编号（0.4.x–0.7.2），之后改为跟随宿主版本（0.2.2-rc.5、0.2.2-rc.5-N），见 README 的“版本号”。

本插件通过鉴权的 MCP 调度 Harness 会话。Codex 负责保持目标、恢复执行、独立验收和最终交付；Harness 执行已授权阶段。只支持 `package.json` 的 `peerDependencies` 登记的一个 DeepSeek Harness 版本，经原生测试验证。插件在宿主进程内运行。宿主会强制升级，旧版本不再保留兼容。

宿主升级后，先运行 `node scripts/doctor.mjs` 查看哪里不兼容，再用 `node scripts/adopt-host-version.mjs` 改为新版本并完成验证（见下文“0.7.0”）。依赖声明、运行时与安装器共用 `package.json` 中登记的宿主版本；不使用兼容豁免或宽泛版本范围绕过检查。`test/native-compatibility.mjs` 验证宿主实际准入规则，`test/host-preflight.mjs` 验证原生存储、凭据、鉴权 MCP 和队列就绪；另运行原生权限守卫与工作区删除恢复测试。升级保持原会话、绑定及历史数据。0.5.0 将计划状态改存桥接自管的 SQLite 库，插件不自动迁移旧数据，见下文“0.5.0：计划状态库”。

0.4.7 起，已有插件升级只更新本插件包及必要的安装引用。`cordis.patch.yml`、Codex `config.toml`、白名单、会话绑定、工作区和计划状态均保持原样；升级前后核对保护文件字节。传入不同的 `allowedRoots`、缺失升级配置或发现其他插件登记变化时停止，不能借升级自动修复、补建或重写用户配置。其他插件的设置、启用状态和加载顺序保留。配置变更必须获得用户针对该变更的单独明确授权。

> 各历史版本小节记录当时的行为。当前派发、模型、升级和回退规则见本页的“调度、审核与恢复”和“安装与回滚”。

## 版本号规则

插件版本号跟随它适配的宿主版本，看版本号就知道装的是哪个宿主的适配：

- 适配某个宿主版本的首次发布，版本号与宿主相同，例如 `0.2.2-rc.5`。
- 同一宿主版本下再发布，在后面追加序号：`0.2.2-rc.5-1`、`0.2.2-rc.5-2`。
- 宿主换版本时，`scripts/adopt-host-version.mjs` 把版本号改成新宿主版本，旧序号随之丢弃；追加序号由人工修改 `package.json`，适配命令在宿主未换时不改版本号。

此前的 `0.4.x`～`0.7.2` 是独立编号，下文各小节标题保留原样。代码里只比较版本号是否相等，不比较大小，所以从 `0.7.2` 换到 `0.2.2-rc.5` 不影响安装与核验。

## 0.4.0 完成判定

新请求可声明不可被返工修改的 `contract`：`objective`、带稳定 ID 的 `criteria`、`permissionCeiling` 和工作区相对的 `writePaths`。每个阶段必须声明 `access`，修改阶段另声明自身 `writePaths`，范围不能超过契约。

阶段执行完成进入 `awaiting_review`，通过 `stage_review` 后仅表示该阶段验收通过。所有阶段通过后进入 `ready_for_final_review`，必须调用 `plan_review` 对原始完成条件逐项提供当前证据，才能得到 `completed`。用 `plan_cancel` 放弃的计划显示 `completion: cancelled`、`nextAction: none`。旧请求继续兼容，显示 `verification: legacy`，不会补造任务契约或证据。

```json
{
  "requestId": "使用新UUID",
  "title": "修复重复事件累计",
  "cwd": "/absolute/codex/task/workspace",
  "contract": {
    "objective": "重复事件只累计一次，冲突重复需报告错误",
    "criteria": [{"id": "behavior", "description": "重复不累计，冲突被拒绝，原有行为通过回归"}],
    "permissionCeiling": "workspace-write",
    "writePaths": ["src"]
  },
  "stages": [{
    "title": "修复并验证", "instructions": "复现并修复缺陷，保持测试及无关内容不变",
    "acceptance": "运行相关回归，报告预期与实际行为",
    "access": "workspace-write", "writePaths": ["src"]
  }]
}
```

只读任务使用 `permissionCeiling: read-only`、`writePaths: []` 和 `access: read-only`。只读阶段不创建写入探针，结论可直接在回复中交付。

## 接口

| 工具 | 行为 |
|---|---|
| `harness_status` | 运行版本、服务就绪、阶段访问策略、声明的模型能力、宿主活跃会话/作业 |
| `session_binding_get` | 查询当前 Codex ID 的持久绑定；不会创建会话 |
| `session_create_and_bind` | 明确的新建授权后首次创建并持久绑定；重复请求复用原 ID |
| `plan_submit` | 幂等提交；规范化 cwd，按阶段访问模式预检，建立任务契约，不扫描工作区文件 |
| `plan_list` | 计划清单：全部未结束计划的状态摘要，加最近更新的若干已结束计划（每个一行）；可按 `codexThreadId` 只看本聊天，`finishedLimit` 控制已结束的条数（默认 5，最多 50） |
| `plan_get` | 工作视图：状态、下一步、派发等待原因、阻塞、尝试摘要，以及未通过阶段的检查点与 Harness 回复正文；不含 Codex 自己提交的内容 |
| `plan_record` | 完整记录，含 Codex 提交的契约、指令、证据、审核意见，以及全部尝试与已退役阶段；只在丢失上下文或审计时需要 |
| `plan_pause` / `plan_resume` | 控制后续派发，不取消当前执行 |
| `plan_replan` | 在相同目标、目录、权限范围内替换确认停止的未完成阶段，保留已通过阶段和历史 |
| `stage_followup` | 原会话续跑；新契约需先确认旧执行及后台工作停止；检查点恢复也保持原会话 |
| `stage_cancel` | 取消可确认归属的执行与后台工作，并等待实际停止；也可放弃已停止的阶段（含等待审核），不接受其结果 |
| `plan_cancel` | 确认没有阶段仍在运行后，一次取消计划的全部未结束阶段；计划结束，释放目录与 Codex 会话名额 |
| `stage_review` | Codex 阶段验收，支持结构化证据、非计划改动核查和检查点 |
| `plan_review` | 原始目标的最终逐项验收，记录 Codex 验收决定并核对作业状态 |
| `plan_wait` | 等到状态变化或超时，返回状态摘要与 `stateChanged`；进度更新不结束等待 |
| `stage_events` | 带事件游标的精简进度 |
| `diagnostics_export` | 本地元数据日志压缩导出；不包含凭据、原始提示或推理内容 |

变更操作使用稳定 `requestId`；同一请求的重试必须保持相同参数。验收、重排使用 `expectedRevision`。提交响应丢失后先检查请求是否被接收，不能凭超时新建第二个请求。

## 证据与恢复

`evidenceItems` 中每项包含唯一 `id`、`kind`（artifact/test/source/observation/self-report）、`summary`、`verifiedBy`（codex/harness），以及 `artifacts: [{path, sha256}]`、`sources` 或 `assertions: [{expected, observed}]`。测试证据须包含 `command`、`exitCode` 和行为断言；`expectedExitCode` 默认为 0，缺陷复现可明确声明预期的非零退出码。最终条件引用这些证据 ID。Codex 负责核查证据内容、时效和任务结果；桥接仅检查字段、引用与状态，不读取证据文件。

`plan_review` 包含 `verdict`、`criteria: [{criterionId, verdict, evidenceIds, explanation}]`、`evidenceItems`、`backgroundDisposition` 和 `limitations`。语法通过只能证明语法，Codex 仍须判断证据是否覆盖具体业务目标；插件不冒充语义裁判。

每次阶段尝试保留会话、时间、终止原因、结构化故障、成果和验证引用。`stage_followup.recovery` 省略、`{kind: same-session}` 和 `{kind: from-checkpoint, checkpoint: ...}` 均保留原 sessionId。0.4.1 起，检查点恢复不再隐含新建会话；普通修正与环境修复后都续跑原会话。0.4.2 起已删除新会话恢复选项；上下文失效或耗尽也不得自动换绑。检查点包括 summary、confirmedFacts、completedWork、ruledOut、remainingWork、artifacts、evidenceItems、backgroundDisposition。旧尝试及其请求记录可审计。检查点中的文件事实由 Codex 在恢复前按任务范围核对，桥接不自动重算摘要。

文件变化由 Codex 按任务范围检查。`changeReview` 继续兼容并可作为审查记录提交，但桥接不会自动枚举变化或据此回滚文件。`plan_get`/`plan_wait` 只报告已保存的执行与验收状态，`fileAudit.evidenceFreshness` 为 `not-rechecked`，`lastReviewAt` 是最近任务级验收时间；`completed` 表示已记录 Codex 的通过决定，不表示查询时重新核验过文件。

旧 `baseline`、`settledSnapshot`、`workspaceSnapshot` 和变化清单保留为历史数据，不删除、不重算。旧请求字段仍可读取，原派发 payload 和 requestId 无需修改。

## 任务派发与 DSH 权限（0.2.2-rc.5-2）

桥接负责 MCP 鉴权、工作区白名单、会话绑定、阶段调度和验收。DSH 负责 bash、工具可见性、文件沙箱、提权和审批。桥接读取审批事件，通过任务状态报告等待或处理结果。

首次绑定沿用宿主会话设置。阶段派发前核对原会话、目录授权和阶段状态。阶段声明的访问模式是任务约定，桥接不强制、不比对拦截，也不切换会话模式：会话在 DSH 里是什么模式，就按什么模式执行，越界由 DSH 的沙箱与审批处理（0.2.2-rc.5-4 起）。每次派发都会读取会话当时的实际模式；与声明不同时，该阶段的状态里带 `accessMismatch: { declared, actual }`。需要硬性只读时，在 DSH 里把会话设为只读。阶段 writePaths 同样是任务交付和验收约定。模型、供应商和推理强度由 DSH 管理。桥接只记录已观察到的宿主请求配置。

共享缓存目录的白名单是 DSH 的权限配置，写在 DSH 的配置补丁文件 `~/.dsh/profiles/desktop/cordis.patch.yml` 里，桥接不持有、不登记、不追加（0.2.2-rc.5-3 起）。默认情况下 workspace-write 只能写工作目录、`/tmp` 和用户临时目录；构建工具的缓存目录要在沙箱策略条目里列出：

```yaml
- id: sandbox-policy
  name: "@deepseek-ai/dsh-sandbox-policy"
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
    workspaceRoot: !!js process.cwd()
    additionalWritableRoots:
      - "/Users/<用户>/.gradle/caches"
      - "/Users/<用户>/.pub-cache"
```

写这一条时有两点必须注意：

- **`config` 是整体替换，不合并。** `mode` 与 `workspaceRoot` 两行要照抄内置值（见宿主包 `dsh-base` 的 `cordis.patch.yml`），漏掉会让沙箱策略插件起不来，所有工具失效。
- **列表里任何一个目录不存在或是符号链接，整条策略都会被宿主拒绝**（`SANDBOX_INVALID_ROOT`），该 profile 下所有写入模式的命令随之失败。只列稳定存在的具体目录，路径用真实路径。

这是 profile 级配置，对该 profile 的全部会话生效，包括手动会话与子代理；read-only 会话不受影响。单次 headless 启动可改用可重复的 `--add-dir`。改完需要重启 Harness。

桥接只做两件只读的事：`harness_status.testCapabilities.additionalWritableRootCount` 报告运行中生效的条数；`node scripts/doctor.mjs` 的“DSH 额外可写目录”一项用宿主自己的校验函数逐个检验目录，并指出覆盖条目漏掉的内置配置项、桥接块里残留的旧 `testCacheRoots`、配置与运行中条数不一致。



旧接口继续接收 `execution.maxSteps` 与 `execution.reasoningEffort`，执行时忽略并返回 `ignoredExecutionFields`。重试请保留原请求的完整内容和 `requestId`，以复用已保存回执。

## 调度、审核与恢复

桥接只对同一个 DSH 会话串行派发。不同会话可以同时在同一目录执行，发起方负责协调共享文件、设备和外部服务。工作区和会话只在首次绑定时创建、命名或挂接，后续尊重用户分组和归档。

手动消息在当前阶段通过前属于任务补充。待审成果更新会唤醒 `plan_wait`。审核需匹配最新阶段版本和可核实的会话状态。通过后的新对话保留为会话历史，不写回已通过阶段。计划暂停只停止后续派发。主动取消只停止目标阶段及确认归属的工作，宿主未确认停止时保留待核查状态。

重启后从原会话和回执核对，只自动发送明确尚未提交且满足条件的排队任务。单计划诊断仅包含目标计划的相关事件和必要运行信息。全局事件通过独立导出读取。

## 安装与回滚

先确认没有活跃会话/作业，再退出 Harness。安装器拒绝在宿主仍运行时改动配置，将插件、profile、Codex 配置和桥接状态快照（含状态库及其 `-wal`、`-shm` 旁路文件）保存到 `~/Documents/backup/dsh-codex-bridge/`。历史 `~/.dsh/backups/codex-bridge/` 快照仍可恢复，不自动迁移或删除。

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/install.mjs /absolute/path/dsh-codex-bridge-0.4.16.tgz /existing/authorized/workspace/root
```

安装阶段完成后打开应用，再运行 `scripts/verify-install.mjs`，只读核验实际运行版本、构建指纹、已安装文件和鉴权 MCP。核验脚本不生成或更新 Codex MCP 配置；首次客户端配置或凭据更新属于独立授权操作。安装与运行态验证分开，应用未启动不会被误报为已验证。升级传入的目录必须与现有白名单一致，不批量扩大白名单，不修改模型供应商配置。

安装器将包按内容 SHA-256 暂存到 profile 的 `.codex-bridge-packages/`，防止宿主复用相同 `file:` 路径的旧包缓存；安装后先核对文件指纹，再进入启动核验。请从目标版本的脚本目录执行安装，不用旧版本脚本安装新构建。

日常退版请在宿主停止后运行 `scripts/rollback.mjs /absolute/backup-directory`。目标需兼容当前宿主和桥接状态数据。只切换插件包及必要引用，保留最新配置、绑定和任务历史。若目标太旧或其他锁文件条目变化，脚本停止并报告原因。另行授权的整份历史恢复使用 `--restore-snapshot`，恢复后先核对已执行和待派发任务再启动宿主。

## 验证

- `pnpm test`：单元/集成测试通过后自动构建，并执行固定命名/绑定隔离回归（含两次重启）以及安装失败故障注入。
- `pnpm run test:upgrade`：单独构建并执行全部升级必需回归。安装包入口为 `node scripts/upgrade-regression.mjs`。
- `pnpm run test:binding`：单独构建并运行此隔离回归。已安装包也可直接运行 `node scripts/binding-regression.mjs`，无需源码树。
- `pnpm run check` 与 `pnpm run build`。
- 以 `ELECTRON_RUN_AS_NODE=1` 和应用可执行文件运行 `test/native-policy.mjs`、`test/host-preflight.mjs`。
- 将 `test/scenarios` 复制到隔离任务目录运行真实模型验收；测试目录不是业务仓库。

只读调查、缺陷修复、跨模块修改、恢复、结果验收和鹈鹕完整骑行关系均需明确的独立证据。不得为通过验收削弱原始目标，也不以 token 降幅代替完成判定。

## 0.4.2 聊天与会话一对一

运行配置 `sessionBindings: [{codexThreadId, sessionId, cwd}]` 保存明确映射；不同 Codex ID 不得绑定同一个 Harness ID。工作目录只是约束，不是绑定键。新计划提交必须提供当前 Codex 会话 ID；无绑定、目录不符或绑定会话丢失时停止，不创建替代会话。所有阶段、重排、后续计划、普通返工和检查点恢复复用该映射。

删除 `new-session` 恢复选项，上下文失效/耗尽不再构成例外。普通任务 MCP 不自动创建或换绑。0.4.3 提供独立的首次绑定接口，仅在用户明确要求新建时由 Codex 调用，并记录简短授权原话；助手不得伪造授权。旧计划可读，未绑定的旧计划不再自动派发。

## 0.4.3 首次绑定

先调用 `session_binding_get` 查询当前 Codex ID。已有绑定直接复用；未绑定且用户只要求执行任务时，保持未绑定，不自动创建。用户本人明确要求新建 Harness 会话后，由 Codex 调用 `session_create_and_bind`：

```json
{"codexThreadId":"当前Codex会话UUID","requestId":"稳定请求UUID","cwd":"当前Codex实际绝对目录","codexChatTitle":"pos app update","projectName":"pos","authorization":{"kind":"explicit-user-request","quote":"用户明确要求新建的简短原话"}}
```

授权由 Codex 根据用户直接指令核对；后端要求授权记录，但不会假装能够自行证明原话来自人类。创建不会向模型派发任务。首次绑定采用宿主初始设置。随后任务按原契约执行，沙箱和审批遵循 DSH。

绑定自动持久保存在 `~/.dsh/storages/codex_bridge_bindings.json`，文件权限为 0600；旧配置中的已有绑定自动导入且不得冲突覆盖。创建前预留并保存 sessionId，确认丢失或重启后使用同一 requestId 继续同一 ID。已有绑定无论调用多少次都返回原会话；丢失的已绑定会话不会自动新建替代。`reserved` 状态必须先核查创建结果，普通任务无法使用半完成绑定。备份和回滚包含此登记文件，用户无需手工编辑配置。

## 0.4.4：工作区删除与恢复

启动恢复只处理未结束计划的现有工作区关联，普通计划提交也不再创建工作区。已完成和已取消计划不会因旧会话存在而重新登记。工作区缺席时保留会话、计划和绑定，原有执行/恢复逻辑继续；`plan_get` / `plan_wait` 的 `workspaceAssociation` 返回 `unregistered` 及 `explicit-user-workspace-restore`，查询本身不写工作区。

Harness 0.2.1-rc.3 的原生 `workspace.json` 持久保存登记缺席及 `initialized` 状态，但没有一般目录的删除标记。本插件使用 `codex_bridge_workspaces.json` 保存最小的 `knownPaths` 集合：曾登记目录或已有计划/绑定历史的目录，若在原生登记中缺席，首次会话创建入口也会返回 `WORKSPACE_RESTORE_REQUIRED`，不会把历史缺席当作首次使用。旧数据初次加载时仅播种路径历史，不创建工作区、不改写计划。

用户明确通过 Harness“添加工作区”等原生入口恢复同一目录后，原生登记重新存在，桥接才可挂接必要的未归档会话。该操作不换绑、不新建会话、不重命名用户工作区。路径历史持续保留，因此再次删除仍受保护。真正首次使用、没有登记或任务历史的新目录，仍可在明确的新建会话授权入口创建工作区。

路径历史文件通过私有临时文件、fsync 和原子替换持久化，纳入升级备份；加载损坏文件时不会退回自动创建；状态显示 `workspaceHistoryAvailable: false`，仅关闭创建能力，已有会话的恢复与关联继续。`sourceGroup` 在关联状态中保留，只有显式首次创建路径用于生成新名称。已有工作区名称、会话归档状态和 `allowedRoots` 不被恢复流程更改。

补充验证：`node --test test/workspace-recovery.test.mjs`；用 Harness 的 Electron Node 运行 `test/native-workspace-recovery.mjs`，在隔离存储中验证原生删除、重复重载及显式恢复。

## 0.4.5：Codex 按任务范围审查

桥接负责会话绑定、权限、幂等派发、状态和 Codex 决定的记录。Codex 负责识别涉及的仓库、保护已有改动、检查实际 diff、运行相关测试，并按需要核对目标文件；不得为补偿移除审计而再次强制全目录哈希。桥接不会自动发现范围外文件变化，旧证据的新鲜度也由 Codex 判断。

本版保留工作区白名单和会话 ID 一对一绑定，当前工具权限说明见“任务派发与 DSH 权限”。

只读就绪验证可运行 `node test/dispatch-readiness.mjs <原始请求文件>`：核对请求结构、已有绑定及真实目录的只读访问，复用实际派发前的目录和绑定检查，不登记计划、不调用模型、不执行原生写探针。它不能替代原聊天的真实派发和业务验收。

## 历史缓存配置（0.4.8）

0.2.2-rc.5-2 起停用旧缓存授权与 harness_test_environment 探针，见上方“任务派发与 DSH 权限”。下文带旧版本号的内容为当时的行为记录。

## 权限说明与当前尝试事件（0.4.9）

`plan_get` 与 `plan_record` 的 `permissionBoundaries` 明示：阶段 `writePaths` 是 edit/write 工具与任务约束，Bash 仍受工作目录、宿主临时目录及配置缓存的系统边界限制；不提供源码文件级只读隔离。本版不改变任何实际写入权限。

`stage_events` 省略 `afterSeq` 默认只返回当前尝试，从该请求的 promptSeq 到已结束尝试的 endSeq，避免原会话历史混入。后续以 `scope:"attempt"` 和返回的 `nextSeq` 增量读取，并核对 `attemptRequestId`；尝试更换时重新省略游标开始。`hasMore` 表示该页之后还有事件，`pageEventCounts` 只统计本页，tool/call 仅附工具名，不输出参数。

需要历史时显式 `scope:"session"`；旧调用显式传 `afterSeq` 且省略 scope 时继续保持原会话语义。尚未定位到当前尝试的 promptSeq 时返回空页，不回退读取全部历史。等待用户时由调用方结束持续轮询，无变化不报告。


## 0.4.10 审核与活动状态

- 已停止任务可直接 `plan_review(revise)`，无需先将失败阶段标为通过；最终 `pass` 仍要求阶段、条件及独立证据全部满足。
- 当前工作的最终 `revise` 返回 `needs_attention` / `address-review-findings`，不自动派发。显式续跑保留历史结论，旧审核不再约束新尝试。
- `plan_get` / `plan_wait` 增加 `finalReview`：`verdict`、`reviewedAt`、`current`、`unmetCriteria`。这是记录状态，不代表查询时重新核验文件。
- `harness_status.activity.boundSessions` 给出绑定会话的 `idle/busy/unknown` 和 `busyReasons`，与派发使用同一活动判定。状态查询不读取会话事件全文。
- 活动原因包括 `model`、`job`、`inbox`、`descendant-running`、`descendant-check`、`observation-failed` 和 `session-missing`；未知状态仍阻止派发。
- 工具入参、现有状态字段、配置、绑定和旧计划保持兼容。安装沿用原配置保护入口。


## 0.4.11 宿主兼容

- 精确增加 DSH `0.2.2-rc.1`、Cordis `4.1.0`、Schemastery `3.19.0`；保留旧验证版本，不设置兼容豁免。
- 新宿主权限回归通过公开 `defineTool`、原生执行器和批次调用接口运行，保留原有提权、模式漂移及浏览器沙箱断言。
- 环境探针等待异步活动查询，继续拒绝忙碌或无法确认的状态。
- 配置、会话绑定、任务历史及权限策略保持；原生测试只使用临时存储和工具夹具，不创建真实会话或调用模型。


## 0.4.12 首次绑定命名

首次新建工作区使用 `codex-<projectName>`，项目名称取 Codex 实际项目名称；未加入项目的聊天省略 `projectName`，使用已确认 cwd 的目录名。会话直接采用实际 Codex 聊天名称 `codexChatTitle`，不添加 `Codex` 前缀，不使用 threadId/sessionId 或计划标题代替。首次创建缺少聊天名称或传入 ID 形式标题时，在预留 ID 和创建会话前拒绝。

新字段仅为显示元数据，持久绑定仍由 codexThreadId/sessionId/cwd 决定，沿用原存储版本。已有 ready 绑定允许旧请求继续使用，不因缺少名称字段重新创建或改名。重试必须保留原 requestId、payload 与已预留 ID；新记录保存命名元数据用于中断恢复。历史预留记录若尚未创建且缺少标题，明确报告命名缺口，不能回退用 ID 创建。已有工作区、已有会话及用户手动修改过的名称均不在升级/恢复时自动覆盖。Codex 聊天后续改名不隐式触发批量同步。


## 0.4.13 升级必需回归

安装器在任何安装写入之前自动执行 `scripts/binding-regression.mjs`。它验证随包提供的隔离回归构建指纹，再以三个独立 Electron Node 进程验证首次绑定、命名、重复请求、两次重启恢复、旧请求兼容和一对一冲突拒绝。任一阶段失败、回归构建缺失或被改动，安装停止；成功报告保存到本次升级备份中的 `binding-regression.json`。

隔离回归只使用唯一临时目录、原生工作区存储和虚拟会话适配器，不创建真实 Harness 会话、不调用模型、不启动或重启桌面应用，不替换 HOME 或 CODEX_THREAD_ID。运行前后检查现有 Harness/Codex 配置、插件登记、工作区、计划及绑定文件字节一致，临时文件和测试 MCP 连接在结束时清理。并发用户修改会使核验失败并保留用户现场，不能静默覆盖或回滚。

升级过程中继续执行原有配置与状态保护，并核对实际安装的运行构建及回归构建哈希。应用重启后运行只读 `verify-install.mjs` 确认版本、接口和两份构建指纹。升级门禁不等于真实模型任务或桌面 UI 验收，也不构成新建真实会话的授权。


安装器失败路径可另行运行 `ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" test/installer-fault-injection.mjs /absolute/output/report.json`。测试在临时 home 夹具中执行未修改的安装器，注入回归文件缺失、指纹错误和第二进程重启断言失败，断言非零退出、未到达包管理器及整个夹具目录不变；另设正向对照证明无故障时会通过门禁。进程清单和包管理器是测试替身，不查询或停止真实桌面进程，不执行真实安装。


## 0.4.14 固定故障回归与安装门禁

`pnpm test` 和 `pnpm run test:upgrade` 必须同时通过绑定/命名/两次重启回归与安装失败故障回归。两份测试构建均随包发布并验证哈希，正式包无需源码或 node_modules 即可执行全部回归。

公开安装入口 `scripts/install.mjs` 先强制通过故障回归，再调用共享的 `scripts/install-checked-package.mjs` 安装步骤；该步骤仍在任何安装写入前强制执行命名与绑定回归。故障测试直接验证同一安装步骤，并用缺失/损坏的故障构建验证公开入口拒绝继续，避免递归执行自身；没有跳过测试的参数。正常升级只使用公开入口，不直接调用内部安装步骤。

固定故障包括：绑定回归构建缺失、指纹错误、重启阶段断言失败，以及公开入口的故障回归构建缺失/指纹错误。五种失败均须非零退出、包管理器未被调用、整个模拟目录（含名称与绑定）字节与目录集合不变。正向对照必须通过三阶段回归后到达被测试替身阻断的包管理器入口。真实 HOME/CODEX_THREAD_ID 不变，不停止或重启真实应用，不操作真实会话。

安装器保存 `binding-regression.json` 与 `installer-failure-regression.json` 到本次升级备份；既有配置、白名单、绑定和名称仍受原保护。只读 `verify-install.mjs` 同时核对运行文件及两份回归构建，不修改配置。故障测试替身仅存在于一次性夹具子进程中，不进入正常安装路径。


## 0.4.15：0.2.2-rc.2 初始兼容（已由 0.4.16 修正）

本版基于当前已安装 0.4.14 的匹配源码（原构建指纹 `8d988748df8644aa5055d675dd6c668b7b66282aa17f4c20a073d7fa4d76100e`），保留冷启动恢复 Agent 后读取 `agent.model.current()`、首次绑定使用 `agent.model.select()` 的修复及旧接口回退，不以本聊天更早的 0.4.14 源码覆盖它们。

兼容清单新增 `0.2.2-rc.2`，宿主准入、运行时和安装器使用同一声明；未知的 `0.2.2-rc.3` 及其他未验证版本继续拒绝。安装前仍运行固定命名/绑定/两次重启及故障注入，安装和重载前后核对现有配置、名称、模型路由与绑定。仅更新插件及必要安装引用，不改白名单、其他插件设置或全局模型默认，不创建真实测试会话。


0.4.15 在真实会话恢复/新建中暴露旧代理归属与等待接口问题，不能作为完整 rc.2 适配版本使用；应使用 0.4.16。

## 0.4.16：rc.2 代理归属与子任务等待

rc.2 不再提供 `agents.isOwnedBy()`，子代理运行时归属由 `subagents.rootOf()` 提供。权限守卫保留旧接口兼容；新宿主下只对子代理查询归属，普通手动会话和独立分叉不会继承桥接权限，已绑定根及其子代理仍受原权限约束。

子任务等待优先使用 `waitForTreeWork()`，旧宿主继续使用 `waitForChildren()`；缺失接口或同步异常纳入异步检查失败记录，不留下永不结束的检查点。`test/native-policy.mjs` 使用真实 AgentRegistry 的注册/创建事件及原生子任务等待接口，不再用包含旧方法的替身掩盖宿主接口缺失。模型路由修复与配置保留规则不变。

0.4.16 起真实 AgentRegistry 生命周期/权限/子任务等待测试也随包构建，纳入 `binding-regression` 的安装前强制检查并核对哈希，不能只依赖包含旧 API 的模拟注册器。该测试只使用内存虚拟 Agent，不创建真实 Harness 会话。


## 0.5.0：计划状态库

计划、阶段、尝试、评审与回执改存 SQLite，默认路径 `~/.dsh/storages/codex_bridge.sqlite`（配置项 `stateDatabasePath`，须为绝对路径）。使用宿主运行时自带的 `node:sqlite`，不新增依赖。会话绑定与工作区路径历史仍是原来的 JSON 文件。MCP 工具的入参与返回结构不变。

库文件权限 0600，WAL 模式、`synchronous=FULL`。每次保存只写发生变化的行，并与计划修订号核对，过期的读取不能覆盖新状态。打开时拒绝属于其他应用或版本更高的库，并校验所有未结束计划；任何一个不合格即拒绝启动并指明计划 ID。已结束计划在被访问时才校验。

| 表 | 内容 |
|---|---|
| `plans` | 计划标量字段；`execution`、`contract`、`workspace_check` 为 JSON 列；`seq` 为创建顺序即派发优先级；`unfinished` 由触发器维护 |
| `stages` | 现行与已退役阶段；`ordinal` 一经分配不变；`retired_seq` 为空表示现行阶段 |
| `stage_legacy` | 旧版快照字段（`baseline`、`changes`、`settledSnapshot`、`snapshotAttemptId`、`continuationChangeReview`），原样保留 |
| `attempts` | 每次尝试一行；`is_current` 为当前尝试，`archived` 为已进入尝试历史，两者可同时为真；其余字段在 `detail` |
| `stage_reviews`、`stage_receipts` | 阶段评审与幂等回执 |
| `task_reviews`、`plan_receipts`、`replans` | 终审、计划级回执与重排记录 |

由库强制的规则：

- `requestId` 全局唯一；同一阶段、同一计划内回执不重复。
- 状态与结论只能取记录 schema 定义的值；“已通过”在执行状态和审核状态上同时成立。
- 每个阶段最多一个当前尝试；每个 Codex 会话 ID 最多一个未结束计划（存在未通过且未取消的现行阶段即未结束）。
- 进入 `submitting` 时，检查同一会话的其他现行阶段及同计划前序阶段的审核。已有库开库时更新触发器。状态对账仍记录宿主实际发生的执行。
- 已通过阶段及其尝试不可修改；评审、终审、回执、重排记录只增不改不删。

目录占用、暂停与终审 revise 门仍在派发代码中判断。

相对 0.4.x 的行为变化：

- 旧版无契约计划在会话忙时续跑，若另一阶段正在执行，会被拒绝且状态不变。
- 复活已取消阶段或重排时，若同一 Codex 会话已有另一个未结束计划，会被拒绝。
- 已通过或已退役阶段不再被后续会话活动改写；终审与重排前只折叠活动阶段的事件。
- 当前尝试与尝试历史中的同一尝试只存一份，以当前尝试为准。
- 写入时即按记录 schema 校验，不合格的计划在提交时被拒绝。

### 人工迁移

插件不读取、不转换旧 `codex_bridge.json`。状态库没有任何计划、而同目录的旧文件仍有计划时，插件拒绝启动并提示 `PLAN_STORE_MIGRATION_REQUIRED`；人工迁移完成或把旧文件移走后再启动。首次启动会先建好空库和表。

迁移时须在 Harness 退出后进行，并按下列约定写入：

- 字段名与 `src/plan-store.mjs` 中各表的列清单一一对应，驼峰字段对应下划线列；布尔值写 0/1；可选字段缺省写 NULL。
- `stages.ordinal` 每计划内唯一；现行阶段 `retired_seq` 为 NULL，退役阶段按 `retiredStages` 顺序从 0 编号。
- `attempts` 合并 `attempt` 与 `attemptHistory` 中相同 `requestId` 的条目为一行，`ordinal` 按创建顺序。
- `stage_reviews`、`stage_receipts`、`task_reviews`、`plan_receipts`、`replans` 的 `ordinal` 必须从 0 连续编号，否则加载时报 `PLAN_RECORD_INVALID`。
- 已通过的阶段及其尝试可以直接插入，插入后不可再更新，评审等记录也不能删除；建议先在副本库中迁移并启动校验，确认无误后再放到正式路径。
- 迁移完成后启动插件，启动校验通过即表示所有未结束计划可读。

## 0.6.0：远程访问与 API key

桥接默认监听所有网卡 `0.0.0.0:21986`，所有请求（包括 `/health`）都必须带 `Authorization: Bearer <key>`。不校验 Host 与 Origin 头，访问控制完全由 key 承担。配置项 `listenHost` 设为 `127.0.0.1` 即恢复只听本机。

| 信息 | 位置 |
|---|---|
| 监听地址与端口 | 插件配置块的 `listenHost`、`port` |
| 远程 key | `~/.dsh/storages/codex_bridge_access.json`（权限 0600，路径可用 `accessKeyPath` 修改） |
| 本机令牌 | 宿主凭据文件 `~/.dsh/.credentials.yaml` 中的 `codex-bridge/mcp-access`，只对回环来源有效 |
| 客户端连接 | 远程设备上 MCP 客户端自己的配置：地址加 `Authorization` 头 |

### 生成与吊销远程 key

在这台 Mac 上运行（仓库与已安装插件包中都有该脚本）：

```sh
node scripts/access-key.mjs add laptop
node scripts/access-key.mjs list
node scripts/access-key.mjs remove laptop
```

`add` 生成 256 位随机 key 写入密钥文件，并打印访问地址（优先 Tailscale 地址）和可直接粘贴的 Codex 配置。插件在下一次请求时发现文件变化即重新读取，无需重启 Harness。`list` 不显示 key；需要再次查看时直接打开密钥文件。可加 `--file` 指定密钥文件、`--port` 指定端口。不提供生成 key 的 MCP 工具，避免代理为自己签发远程权限。

密钥文件缺失等同于没有远程 key；格式不合法时远程 key 全部失效，`harness_status.access` 显示 `keyFileValid: false`，本机访问不受影响。名称须匹配 `^[a-z0-9][a-z0-9-]{0,31}$`，不得为 `local`；token 不少于 32 个字符。

### 远程设备上的 Codex 怎么接入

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

### 防爆破

- 同一来源 10 分钟内失败 5 次封禁 1 分钟，再犯翻倍，最长 60 分钟；封禁期内返回 429 并带 `Retry-After`，不校验 key。
- IPv4 按地址、IPv6 按 /64 网段计数。
- 非回环来源的失败响应延迟 1 秒返回；同时延迟的请求最多 32 个，超出直接断开。
- 最多 128 个并发连接，沿用 10 秒请求头超时、40 秒请求超时与 1 MiB 请求体上限。
- 回环来源不封禁、不延迟，避免本机 Codex 被误伤。
- 封禁时记录一条 `access.blocked`；远程拒绝日志每分钟最多 120 条，超出只计数。

`harness_status.access` 显示监听地址、密钥文件状态、key 名称、封禁来源数与近期失败数。远程调用日志带 key 名称（不含 key 值），拒绝与封禁日志带来访 IP。

### 已知风险

- 监听为 HTTP：经 Tailscale 访问时由隧道加密；经局域网访问时 key 以明文传输，远程客户端应使用 Tailscale 地址。
- 个别 MCP 客户端可能要求非本机地址使用 HTTPS。
- 导出的诊断包包含来访 IP。
- 远程 Codex 读不到 Mac 上的文件，无法像本机那样独立验收；见“远程设备上的 Codex 怎么接入”。


## 0.7.0：宿主升级适配

DSH 的接口仍在变化，桥接继续直接使用宿主内部服务。本版目标是让宿主每次升级时更早发现、更准定位、更快适配。

### 宿主升级后怎么做

1. 运行只读诊断，一次列出全部检查项，有问题时退出码非零：

   ```sh
   node scripts/doctor.mjs
   ```

   检查项：宿主准入、已安装插件与构建指纹、桥接配置、本机令牌、Codex 配置中的令牌、桥接进程、运行状态（兼容性、队列、宿主契约、测试缓存授权）、状态库、远程 key。桥接没起来时也能运行。

2. 若提示已安装插件只支持另一个宿主版本，在仓库根目录运行：

   ```sh
   node scripts/adopt-host-version.mjs
   ```

   它把 `package.json` 的 `peerDependencies` 每一项改成已安装宿主里该包的实际版本（旧版本随之移除，不追加），宿主版本变了时把插件版本号也改成宿主版本（见“版本号规则”），再依次运行构建、5 个原生测试、宿主运行时下的全部单元测试和升级门禁。任一步失败即还原 `package.json` 并重新构建，报告失败的步骤与输出。声明已与宿主一致时只做验证。脚本不安装、不提交、不改宿主配置；通过后按“安装与回滚”打包安装。

两个脚本都需要宿主自带的 Node 读取应用包内的模块；用普通 `node` 启动时会自动改用 Harness 自带的运行时重新执行。

### 启动自检

`src/host-contract.mjs` 列出桥接用到的每个宿主服务及其方法。宿主服务就绪时逐项检查：

- 全部满足：照常启动队列与执行策略。
- 有缺失：不启动队列、不安装执行策略，桥接保持不兼容；MCP 只读工具仍可用，变更类工具被拒绝。`harness_status.hostContract` 列出缺失项，日志记录 `host.contract.unsatisfied`。

只存在于单个 Agent 对象上的接口（`AgentModel.current/select`、`SubagentRuntime.waitForTreeWork/rootOf`）无法在启动时检查，列在 `agentScopedContract` 中，由原生兼容测试对宿主导出的类逐项核对；运行时缺失由 `src/host-compat.mjs` 给出明确错误码。

### 宿主接口集中调用

会话 Agent 恢复、模型选择的读写、子代理等待、Agent 归属这几处挂在单个 Agent 上的宿主接口只在 `src/host-compat.mjs` 调用，每个接口只有当前宿主的一种写法，缺失时报明确错误码，不回退到猜测的行为。宿主再改这些接口时只改这一个文件。

### 其他

- `test/native-compatibility.mjs` 断言每个依赖声明都等于宿主实际版本，并核对桥接依赖的 9 种会话事件仍在宿主导出的事件清单中；宿主改名或删除事件时直接指出是哪个。
- 不再支持 0.2.1-rc.3、0.2.1-rc.5、0.2.2-rc.1、0.2.2-rc.2；旧宿主写法与早期的 `tool/start` 事件判断已删除。
- 测试缓存授权遇到未知的沙箱后端或策略格式时停用，不再让绑定阶段的 bash 命令失败；命令在宿主原有沙箱内执行，只会更严。`harness_status.testCapabilities.degraded` 显示原因，日志记录一次 `test-cache.degraded`。
- MCP 工具的入参与返回结构不变，`harness_status` 新增 `hostContract` 字段。

## 0.7.0：队列恢复与放弃计划

### 队列出错后自动恢复

以前队列循环出一次错（例如状态库被锁）就永久停止派发，只能重启 Harness。现在：

- 失败原因记在 `harness_status.queueFailure`，日志记 `queue.failed`；同一原因重复失败只记一次。
- 下一次唤醒（会话事件，或每 2 秒的对账）自动重试；完整成功一轮即清除，日志记 `queue.resumed`。
- 启动时的对账失败也按此处理，桥接不再停在不兼容状态。
- 失败期间不会多派发：未对账的执行中阶段仍占着全局通道。

### 需要关注只锁自己的目录

以前任何一个阶段处于 `needs_attention`，所有计划都停止派发。现在按宿主观察到的会话活动区分：

| 会话状态 | 全局通道 | 同一目录 |
|---|---|---|
| 仍在运行、有后台工作，或无法确认 | 占用，其他计划都不派发 | 锁住 |
| 已确认无活动，或会话已不存在 | 不占用，其他目录照常派发 | 锁住 |

“已确认无活动”绑定到该阶段的当前尝试与事件位置，会话一有新事件或换了新尝试就重新判断。

状态库的派发约束只挡仍在执行的阶段；需要关注的阶段是否占通道取决于宿主观察，库看不到，由队列判断。打开已有的状态库时会原地替换旧的派发约束：只改触发器，不改数据、不升版本号，回退到旧插件也能照常打开。

### 放弃等待审核的阶段与整个计划

- `stage_cancel` 现在可以放弃等待审核的阶段：确认会话已无活动后标记为 `cancelled`，不接受其结果；会话在完成后又有活动时拒绝，并说明原因。
- 新增 `plan_cancel`：先确认所有未结束阶段都已停止，再一次性标记取消。任何一个阶段仍在执行就整体拒绝，不留半取消状态；请先用 `stage_cancel` 停止它。
  - 已通过的阶段和全部历史保留。
  - 计划随之结束：释放所占目录，同一 Codex 会话可以提交新计划，同目录排队的计划开始执行。
  - 重复调用不改动。

## 0.7.0：按需返回与下一步建议

### 只把 Codex 不知道的内容返回给它

一份计划里有两类内容：Codex 自己写的（契约、阶段指令、验收条件、证据、审核意见），和桥接与 Harness 产生的（执行状态、回复正文、失败、下一步）。前者 Codex 本来就知道，平时不再回传：

| 层 | 内容 | 用在哪里 |
|---|---|---|
| 状态摘要（约 1 KB） | 计划与各阶段状态、下一步、派发等待原因、阻塞、当前尝试的步数与结束原因、待审批、revision | `plan_wait`；`plan_submit`、`plan_replan`、`plan_review`、`plan_pause`、`plan_resume`、`plan_cancel`、`stage_followup`、`stage_review`、`stage_cancel` 的返回 |
| 工作视图 | 状态摘要，加尝试摘要、工作区关联、权限说明，以及未通过阶段的检查点与 Harness 回复正文 | `plan_get` |
| 完整记录 | 全部内容 | `plan_record` |

- 键名沿用完整记录（`id`、`attempt.finalText`、`checkpoint`）。
- 状态字段在前，阶段明细与回复正文在后：客户端从中间截断长返回时，计划级状态不会丢。
- 每次调用的日志记录返回字节数（`byte_count`），便于观察 Codex 实际拿到多少内容。

### 等待只在状态变化时返回

- 阶段执行或审核状态变化、暂停与恢复、重排、任务审核会结束等待；事件位置、步数、用量、回复正文这类进度更新不会。
- 返回带 `stateChanged`：`false` 表示超时且没有新情况。下次等待传本次返回的 `revision`。
- 最近一次状态变化所在的 revision 只记在内存中。插件重启后的第一次等待可能多返回一次。

### 下一步建议按当前阶段取值

当前阶段是第一个未通过的阶段。失败分类给出的建议优先，其余按状态：

| 当前阶段状态 | `nextAction` |
|---|---|
| 排队，计划已暂停 | `resume-when-ready` |
| 排队，其他情况 | `wait`，并由 `dispatchHold` 说明在等什么 |
| 执行中、等待后台、取消中 | `wait` |
| 等待审批、等待用户输入 | `hand-to-user-in-harness` |
| 等待审核 | `review-stage` |
| 需要关注 | `reconcile-without-replay` |
| 已取消（放弃了单个阶段） | `replan-or-cancel-plan` |

`dispatchHold` 的取值：`paused`、`task-review-revise`、`channel-busy`、`directory-locked`，后两种带占用方的 `planId`。派发与状态报告共用同一个判断。

各状态的性质（是否占通道、是否每轮核对、是否锁目录、能否放弃、默认下一步）集中在 `src/stage-states.mjs` 一张表里，状态库的派发约束也从这里取占通道的状态。

同一 Codex 会话已有未结束计划时，`SESSION_PLAN_ACTIVE` 拒绝消息会带上该计划的 ID、当前阶段状态与下一步，并提示可用 `plan_cancel` 放弃。

### 宿主事件字段自检

`src/records.mjs` 的 `sessionEventFields` 列出折算依赖的每种会话事件及其必需字段。宿主没有导出事件结构定义，因此在运行时检查：

- 字段缺失时，在推进事件位置之前报错 `EVENT_SHAPE_CHANGED`，写明事件与字段。阶段停在该事件处、状态为需要关注；插件适配后从同一位置继续，不会跳过这条事件。
- `harness_status.eventShape.issues` 列出发现的问题，`scripts/doctor.mjs` 的“运行状态”一项同步显示。

### 启动加固

- 宿主服务就绪后读取默认模型能力失败时，只记一条警告 `model.capabilities.unavailable`，桥接照常就绪。例如 `newapi` 这类服务商由 `llm-pi-ai` 插件在读到配置后才注册，可能晚于 `llm` 服务出现，此时宿主报 `NO_ADAPTER`。启动完成后，状态查询时按需重读；提交计划的预检仍按实际路由读取。
- 启动步骤的任何失败都记录 `plugin.services.failed`，并在 `harness_status.startupFailure` 与诊断命令中给出时间和报错信息。此时 Cordis 会撤销已安装的约束，桥接保持不兼容。
- 原生预检覆盖这两种情况：首次读取模型信息报 `NO_ADAPTER` 时照常就绪；启动步骤失败时状态与日志给出原因。

### 其他

- 事件密集时核对轮次合并：最多一轮在跑、一轮在等。
- `pnpm run check` 改为遍历 `src` 与 `scripts`。
- `scripts/verify-install.mjs` 按桥接配置读取端口。
- `scripts/adopt-host-version.mjs` 通过后打印打包与安装命令，目录参数从现有配置读出。

## 0.7.1：阶段完成时不再先报“等待后台”

会话一有新事件，桥接就重新发起一次“子代理是否都已结束”的检查。检查是异步的，以前首次询问一律当作“后台仍有活动”，于是每个阶段完成时都先变成 `waiting_background`、下一轮核对才变成 `awaiting_review`；完成后会话再有零星事件，也会从等待审核跳回去。

现在发现检查尚无结果时，先让出一个事件循环节拍再问一次。宿主在没有子任务时只经过微任务就给出结果，因此直接按空闲处理；真有子任务在跑时仍报告 `descendant-check`，不冒充空闲。效果：

- 阶段完成时直接进入 `awaiting_review`，`plan_wait` 只被叫醒一次。
- 等待审核期间不再因零星事件跳回 `waiting_background`，审核不会因此被拒。

## 0.7.2：计划都结束后放开会话

以前一个 Harness 会话只要在任何计划里出现过，桥接就一直认为它归自己管；计划全部结束后，在 Harness 里直接使用这个会话，模型请求会被 `CODEX_STAGE_INACTIVE` 拒绝，直到下一个计划开始。

现在按会话所在计划区分：

| 情况 | 处理 |
|---|---|
| 有正在进行的阶段 | 照旧施加执行约束 |
| 没有当前阶段，但仍有未结束计划（例如放弃了单个阶段、阶段被重排替换） | 照旧以 `CODEX_STAGE_INACTIVE` 拦截，防止旧尝试自行继续执行 |
| 该会话的计划都已结束（全部通过或已取消） | 放开，按普通 Harness 会话处理，不再约束或拦截 |

结束计划前已要求确认会话与归属工作停止，放开时不会有旧任务仍在执行。下一个计划开始时重新接管。

已知局限：放开时 Harness 中仍打开着的会话，工具清单保持任务期间收窄后的范围；重新打开会话或重启 Harness 后恢复。

## 一条命令升级

在仓库根目录用普通 `node` 运行：

```sh
node scripts/upgrade.mjs
```

它依次执行，任何一步失败即停下并说明原因：

1. **确认空闲**。Harness 在运行时，通过桥接检查宿主的全部会话与作业（不只是桥接派发的）以及执行中的阶段。有运行中的会话、后台作业、执行中的阶段，或桥接无响应而无法确认时，不退出 Harness。
2. **构建并打包**当前代码。放在退出之前，失败时 Harness 不受影响。
3. **让 Harness 正常退出**并等进程结束。90 秒仍未退出就停下，不强杀，也不安装。
4. **运行安装器** `scripts/install.mjs`，目录参数取自现有配置。安装器的故障回归、绑定回归、备份和配置保护照旧。
5. **重新打开 Harness**。安装器失败时也会打开，并以非零退出码结束。
6. **等桥接以新构建就绪**，再运行安装核验与诊断。

说明：

- 只在手动运行时执行，没有任何自动触发。
- 首次运行时 macOS 可能询问是否允许控制 Harness，需要允许一次。
- Harness 没有在运行时跳过第 1、3 步，直接安装后打开。
- 首次安装（配置里还没有 `allowedRoots`）仍按“安装与回滚”手工执行。
- 脚本不随插件包发布，只在仓库里使用。

## 0.2.2-rc.5-1：计划清单按需返回

`plan_list` 原先没有参数，一次返回全部计划和每个阶段的状态。44 个计划时是 21 KB，其中未结束的为 0，全部是历史，并且随计划数继续增长。真实任务里 Codex 不调用它，调用方是升级脚本和人工排查；而真要用它找计划时，返回里没有线程编号，也超过了 Codex 的截断线。

现在的返回：

```json
{
  "finishedOmitted": 39,
  "unfinished": [{ "codexThreadId": "…", "id": "…", "completion": "in_progress", "nextAction": "review-stage", "stages": ["…"] }],
  "finished": [{ "id": "…", "title": "…", "cwd": "…", "codexThreadId": "…", "completion": "completed", "nextAction": "deliver", "updatedAt": "…" }]
}
```

- `unfinished`：还有阶段既没通过也没取消的计划，全部返回。每项与 `plan_wait` 的状态摘要同形，另带所属线程。每个线程最多一个未结束计划，这部分有上限。
- `finished`：按最后更新时间倒序的最近若干个，每个一行。“已结束”指阶段工作都结束，不等于任务办完：`completion` 为 `ready_for_final_review` 时还欠终审，终审要求修改时为 `needs_attention`。
- `finishedOmitted`：没有列出的已结束计划数，放在最前，返回被截断时也不会丢。
- 参数 `codexThreadId` 只看一个聊天的计划，用于丢了计划编号、或要对已结束的计划续跑时找回；`finishedLimit` 取 0 到 50，默认 5。更早的计划按编号用 `plan_get` 或 `plan_record` 查。

返回大小只取决于未结束计划数与条数上限，不随历史增长。

内部同时改了三处：

- `harness_status.planCount` 与启动日志的计划数改用计数查询，不再为一个数字读出全部计划及其阶段。
- 启动时登记工作区历史改为直接查询去重后的计划目录。
- 升级脚本从清单的 `unfinished` 判断有无执行中的阶段，并继续认得旧版返回的数组：升级脚本总比运行中的桥接新，否则从旧版升上来的那一次会被当成桥接无响应。

按线程过滤已结束计划时没有索引可用，是全表扫描；计划表每年约增 700 行，耗时可以忽略，因此没有为它改表结构。

## 0.2.2-rc.5-3：缓存目录白名单写进 DSH 配置

0.2.2-rc.5-2 删除了桥接自己的缓存授权，但没有把缓存目录接到 DSH：桥接配置里的 `testCacheRoots` 已不生效，DSH 的沙箱策略也没有额外可写目录，Flutter、Gradle、Go、pnpm 写缓存会被拒绝。本版把白名单的归属定下来：它是权限配置，只写在 DSH 的配置文件里，写法见“任务派发与 DSH 权限”。

- 桥接配置项 `testCacheRoots` 删除。配置里残留这个键不会报错，诊断命令会提示迁移。
- `harness_status.testCapabilities` 改为 `{ managedBy: 'dsh', additionalWritableRootCount }`，只读报告宿主运行中生效的条数。宿主遇到名称不匹配的覆盖条目只告警并跳过，这个数字用来确认配置真的生效。
- `scripts/doctor.mjs` 新增“DSH 额外可写目录”一项。

### 旧缓存授权为什么删除：2026-11-23 的 bash 全部失败

当天 Harness 里每条 bash 都返回 `cannot start "bash": statement has been finalized`，原因在旧模块：

1. 它改写宿主的命令执行入口（`shell.confine`）来追加缓存目录。
2. 撤销时用 `shell.confine === confined` 判断是否仍是自己装的补丁。宿主的服务对象每次访问都返回新的包装，这个判断在真实宿主里永远不成立，补丁从未被撤销过。
3. 修改配置文件触发插件在进程内重载后，旧实例的补丁仍在执行链上，它查询的状态库已随旧实例关闭，于是每条命令都报错。受影响的是所有 workspace-write 会话，不只是桥接任务，直到完整重启 Harness。

结论是不再改写宿主服务的方法；需要宿主能力时只用它公开的接口和配置。

### 仍然存在的两类 bash 限制

- 写工作目录和白名单之外的路径会被拒绝（`Operation not permitted`）。模型可以带理由为单条命令申请提权，由用户在 DSH 里审批，阶段进入 `waiting_approval`。
- 在沙箱里再调用 `sandbox-exec` 会失败（`sandbox_apply: Operation not permitted`，退出码 71）。这是 macOS 的限制，白名单解决不了；项目自带沙箱运行器的命令需要提权审批或交给 Codex。

## 0.2.2-rc.5-4：阶段访问模式改为约定，不再因模式不符拒绝派发

0.2.2-rc.5-2 起桥接不再替会话切换沙箱模式，但保留了比对：阶段声明的访问模式与 DSH 会话当前模式不同就拒绝派发。实际效果是任务停下来等人：

- 以只读阶段开头的计划（历史上约 14%）提交时被拒，须先到 DSH 里手动切换模式。
- 中途切换模式的计划，后一个阶段落入 `needs_attention`；用户改好模式后也不会自动继续，要 Codex 再发一次续跑。
- 给 Codex 的下一步是 `repair-environment`，备注被改写成“提交未被确认”，与真实原因不符。

会话模式是 DSH 的权限设置，桥接既不拥有它也不修改它，所以本版去掉这道比对：

- **照常派发。** 会话是什么模式就按什么模式执行。写入阶段遇到只读会话时，由 DSH 的提权与审批流程处理，阶段进入 `waiting_approval`。
- **如实报告。** 每次派发（含续跑）都读取会话当时的实际模式并记在阶段上；与声明不同时，状态摘要、工作视图和清单里该阶段带 `accessMismatch: { declared, actual }`，一致或未声明时不带。
- **只读约定写进提示词。** 只读阶段的提示词明确要求不创建、修改或删除文件，因为会话可写时只读不再有沙箱保证。
- **目录不符仍然拒绝。** 会话目录与计划目录不同属于绑定关系被破坏，不是权限设置。

需要知道的取舍：只读阶段跑在可写会话上时没有硬保证，Codex 应根据 `accessMismatch` 决定是否核对有无意外改动；要硬性只读，就在 DSH 里把会话设为只读。会话处于全权限模式时桥接同样不拦截，签发远程 key 前应单独决定是否接受。

`harness_status.executionPolicy` 相应改为 `workspacePreflight: 'directory'`，并新增 `stageAccess` 说明。错误码 `CODEX_SANDBOX_REQUIRED` 不再产生。

## 0.2.2-rc.5-6：会话读取逾时不再误报需要关注

2026-12-06 的一个五阶段任务里，阶段在 `running` 与 `needs_attention` 之间来回翻转了 74 次，每次都在 2.01 秒内恢复。原因是对账读取会话限时 2 秒，宿主繁忙时偶尔超时，一次超时就被记成状态迁移：revision 加 2，等待方被叫醒两次，调用方还要自己判断这是不是真故障。

本版修了三处：

- **读取延迟先不下结论。** 读取逾时或撞上另一次未返回的旧读取，统一为 `SessionObservationDelayed`。同一阶段连续第 1、2 次延迟时本轮跳过该阶段，不改状态、不加 revision、不唤醒等待方；第 3 次起照旧记为 `needs_attention`。按 2 秒一轮，持续约 6 秒的读取故障仍会上报。读取成功即清零，计数只在内存中。首次延迟写一条 `WARN stage.observation.delayed`，带 `failure_count`。
- **派发失败分支不再抛内部错误。** 首次派发前就失败的阶段还没有尝试记录，记录日志时读取 `stage.attempt.requestId` 会抛空指针。表现为 `stage_review(pass)` 已记录在案却向调用方返回 `TypeError`，失败原因持续时队列循环反复出错。现在派发前的读取延迟同样按上面的规则留给下一轮；其他失败照旧记为 `needs_attention` 并带失败分类。
- **`plan_wait` 先读摘要再取 `stateChanged`。** 以前两步之间若发生状态变化，会返回已是新状态的摘要和为假的 `stateChanged`，只看后者的调用方会多等一个周期。现在最多让下一次等待多返回一次，不会漏。调用方仍应以每次返回的 `nextAction` 为准。

行为变化：短于约 6 秒的读取逾时不再出现在状态与日志的迁移记录里，只留 `stage.observation.delayed`。接口、参数和返回字段都不变。

仓库新增 `scripts/collab-usage.mjs`，按计划统计 Codex 一侧的用量与等待空转，用于改动前后对照，不随插件包发布：

```sh
node scripts/collab-usage.mjs --rollout <Codex 会话记录.jsonl> --plan <planId>
```

## 0.2.2-rc.5-7：读取期间会话变化不再让队列报错，审批与证据要求可查

依据是 12 月 7 日对一个两阶段任务的复核，以及 12 月 1–7 日的 Bridge 日志。

- **读取期间会话一直在变，按读取延迟处理。** 宿主读取时会话两次都在追加事件，旧实现返回一份缺字段的快照，对账把 `backgroundObserved` 写成 `undefined`，整条计划记录校验失败，队列报 `PLAN_RECORD_INVALID` 并唤醒所有等待方。12 月 3–7 日共出现 5 次，每次几毫秒到 2 秒后自行恢复。字段原本为 `true` 时则变成一次 `needs_attention` 翻转。现在这种情况与读取逾时、旧游标一样抛出 `SessionObservationDelayed`，走“连续三轮才上报”。该类改为继承 `PlanRequestRejected`：审核、续跑等调用遇到时得到可重试的拒绝，日志记为 `mcp.call.rejected`，不再记成内部错误。
- **读取延迟日志按段记录。** 宿主在工具作业启动时常卡住 2 秒以上，一个 15 分钟的任务就有 37 条 `WARN`，对状态、完成检测和用量都没有影响。现在一段延迟恢复时记一条 `INFO stage.observation.delayed`，到上限交给失败路径时记一条 `WARN`。两者都带 `failure_count`、`duration_ms` 和 `reason`（`timeout`、`stale-cursor`、`session-changing`）。
- **测试证据逐项报错。** `kind: "test"` 的证据缺 `command`、`exitCode` 或 `assertions` 时，报错分别指到对应字段，参数说明里也写明这三项在 `kind=test` 时必填。以前只报“第几条证据”，调用方要猜缺了哪项。要求本身不变。
- **审批理由和可写目录可查。** `stage_events` 中 `approval/asked` 的摘要带上 DSH 给出的申请理由（截断到 500 字）。`harness_status.testCapabilities` 在条数之外列出 `additionalWritableRoots` 和 `defaultMode`。Codex 派发前据此判断哪些步骤会触发提权审批，提前请用户处理；远端设备不能在本机跑诊断脚本，以前只能看到条数。

度量脚本 `scripts/collab-usage.mjs` 同步调整：默认窗口从派发所在的 Codex 轮次开头算起，`segments` 拆出派发准备与计划登记之后两段；`relatedThreads` 单列同一聊天派生的自动审批、子代理线程，没有公开费率的模型只报 token；credits 保留两位小数。

接口与参数不变，返回字段只增不减。

## 0.2.2-rc.5-8：取消可重试，排队与运行中的状态不再误报

依据是对 rc.5-7 源码的复核。下面三项都用测试替身复现过，真实 Harness 上没有复现。

- **`stage_cancel` 可以重试。** 取消时先把阶段记为 `cancel_requested`，再读会话并请宿主停止。读取延迟，或宿主回复“会话刚发生变化，请重新核对后取消”时，停止请求没有发出，只留下备注“Cancellation needs reconciliation”。旧实现对已是 `cancel_requested` 的阶段直接返回，重试永远不会再请求停止，DSH 会一直干到自己结束。现在再调一次会重新请求停止。宿主对已停止的会话不做任何事，重复请求是安全的。
- **排队阶段读不到会话时继续排队。** 派发前读会话连续三轮延迟，旧实现把阶段记为 `needs_attention`，并生成一条从未发出的尝试，之后备注变成“提交未得到确认，未重发”，必须 `stage_followup` 才能继续。现在阶段保持 `queued`，下一轮再试。日志照旧：到第三轮记一条 `WARN`，恢复时记一条 `INFO`。
- **运行中的下一步只会是等待。** 派发报错但宿主其实收下了提示时，派发那一刻记下的失败一直留到本轮结束，`running` 阶段的 `nextAction` 因此是 `reconcile-without-replay`，Codex 的等待循环会被打断。宿主先写 `turn/start` 再写 `user/message`，原有的“新一轮清除失败”清不到它。现在匹配到本次提示的 `user/message` 时清除这条失败；会话确实在工作时，同时清掉派发失败或读取延迟留下的备注（取消中的备注保留）。

新增只读状态 `harness_status.sessionReadTimings`：会话读取次数、超过 500 毫秒的次数，以及宿主落盘、读取事件、活动判定三步各自的最大耗时和最近一次慢读取。同一个会话的读取有时几十毫秒、有时一两秒，原因尚未确定；只在内存里累计，重启清零，不写日志。

脚本：

- 安装成功后只保留 `~/Documents/backup/dsh-codex-bridge/` 下最近 3 份安装快照（目录名为 ISO 时间戳）；`before-rollback-*` 等其他目录不动，安装失败时不清理。
- `scripts/upgrade.mjs` 请 Harness 退出后立即提示可手动退出，等待上限从 90 秒延到 5 分钟。

清理：删除无人调用的 `pathPlanned` 和日志白名单中从未写入的 3 个事件名；启动日志如实打印监听地址。

接口与参数不变，返回字段只增不减。

## 0.2.2-rc.5-9：状态边界修复与架构整理

依据是对 ea437ec 的独立架构复核。下面的缺陷都先用测试替身复现再修复，真实 Harness 上没有复现。

- **单条事件要么整条生效，要么不生效。** 旧实现先推进事件位置再折算；折算到一半出错（如 `turn/end` 的时间无法解析）时，终止原因已写入、位置已越过该事件，下一轮可能直接进入 `awaiting_review`。现在每条事件在副本上折算，成功后才替换尝试并推进位置；出错时阶段停在该事件之前，备注指出事件类型与序号。宿主历史不可改，这期间取消仍会请宿主停止，宿主确认归属工作停止后阶段转为已取消，计划不会卡死。
- **迟到的取消不再停掉新的尝试。** `stage_cancel` 新增可选入参 `attemptRequestId`。返工或续跑开始新的尝试后，带旧标识的取消返回 `ATTEMPT_SUPERSEDED`，新尝试无论在运行、排队还是待审都不受影响；阶段还没派发过时返回 `ATTEMPT_UNKNOWN`。`plan_cancel` 新增可选入参 `expectedRevision`，计划已变化时拒绝。不带这两个参数时行为不变。
- **宿主未就绪时的准入统一。** 需要宿主的变更统一返回 `HOST_NOT_READY`，包括已记录请求的重放；以前 `plan_review` 不检查，`stage_review` 与其他工具的检查顺序也不一致，文案只写“版本不受支持”。`stage_events` 要读宿主，同样明确拒绝。`plan_pause`、`plan_resume` 照常可用。就绪只在启动对账的同一个串行操作里置真，未就绪期间已排队的变更不会抢在启动对账之前执行；服务断开或启动步骤失败时退回未就绪。
- **待审阶段读不到会话时保持待审。** 以前连续 3 轮读取延迟会把待审阶段降为 `needs_attention`；Desktop 重启后会话未加载，读取恢复时又被当作“重启前做过工具操作”，阶段再也回不到待审。
- **新的尝试不继承上一次的执行事实。** 续跑或返工的尝试派发失败、回执丢失时，不再沿用上一次派发记下的会话模式报告 `accessMismatch`。一次尝试正常完成之后的续跑与返工，提示词不再带更早一次中断留下的检查点；续跑与重排也不再把阶段上的旧检查点补写到后一次尝试的记录上。

读取：

- `plan_list` 不再在循环里反复装配全部未结束计划：8 个排队计划时整份计划装配从 72 次降到 9 次，按线程过滤且没有排队计划时只读本线程的计划。
- 状态摘要（`plan_wait` 与各变更操作的返回、`plan_list`）只读状态库，不再为每个计划问宿主工作区关联；`plan_get`、`plan_record` 照旧带这一项。
- 绑定会话上，后续计划的空闲预检、后续阶段的派发从状态库已知的最新事件位置读起，不再读完整会话历史；`plan_review`、`plan_replan` 对同一会话只核对一次（三阶段计划从 3 次降到 1 次）。

结构：

- 阶段状态机集中在 `src/stage-states.mjs`：新增 `stoppable`、`reviewable`、`continuable` 三列，以及由宿主观察推出状态的纯函数；队列里 8 处“会话是否仍有活动”的判断合成一个函数。
- 计划级判定（当前阶段、派发等待原因、完成度、下一步、终审是否仍有效）移到 `src/plan-status.mjs`；返回视图的完整记录投影移到 `src/plan-views.mjs`；业务拒绝类移到 `src/errors.mjs`，不再定义在日志模块里。
- 队列直接持有会话绑定登记，不再传入数组后另设登记、靠原地更新数组同步；就绪标志只经队列的 `start()`、`detachHost()` 改变，插件入口与测试都不再直接改写队列字段；`stage_events` 的读取移入队列，MCP 层不再访问队列内部的宿主适配器。
- 脚本：三份受保护状态文件清单、安装快照目录命名、安装恢复退出码各收成一处定义。

接口：新增 `stage_cancel.attemptRequestId`、`plan_cancel.expectedRevision`，其余参数不变，返回字段只增不减。持久化格式不变。

## 0.2.2-rc.5-10：宿主断开、单阶段记录与尝试编号的可靠性修复

依据是对 rc.5-9 的再次复核（Codex 提出、独立核实）。三项都是早于 rc.5-9 的问题，下面的场景都先用测试替身与生产状态库复现，再修复；真实 Harness 上没有复现。

- **宿主断开时在途的对账与派发停手。** 宿主服务撤掉后，旧上下文取服务会直接抛错。以前已经排队的一轮对账会把正在运行的阶段记成 `needs_attention`；派发预检期间断开会给从未发出的排队阶段造出一条尝试并记成需要核对，预检通过后断开则仍会发出提交。现在对账与派发在每个等待宿主的步骤之后重新确认宿主就绪，断开后不下结论、不发出提交，阶段留在原状态，重新挂接后继续；断开期间的空转也不再清除 `queueFailure`。
- **一个阶段的记录存不进库，不再拖住所有计划。** 对账推出的阶段记录不符合存储结构时（rc.5-7 出过一次，源于桥接自身缺陷），以前整轮对账中断，其他计划也不对账、不派发，且每轮重复。现在写库前检查，只把这个阶段记为需要关注（取消中且宿主已确认停止的记为已取消），丢弃本轮对它的改动；状态库本身的错误仍按队列故障处理。
- **续跑与返工不能复用已有尝试的编号。** 首次派发的尝试编号由桥接生成、不在回执里；以前把它当作续跑或返工的 `requestId` 会覆盖历史尝试，带旧编号的取消也能命中新尝试。现在返回 `ATTEMPT_ID_IN_USE`，幂等重放不受影响。

文档：README 改正三处与实现不符的描述——哪些工具带 `requestId`、`plan_get`/`plan_record` 会向宿主查询工作区关联、启动对账失败时变更照常受理。

接口与参数不变，返回字段不变，持久化格式不变。

## 0.3.0-rc.1 适配 DeepSeek Harness 0.3.0-rc.1

2026-12-14（UTC+8）

- 宿主依赖精确匹配 DSH `0.3.0-rc.1`、Cordis `4.2.0` 和 Schemastery `3.20.0`。旧版插件无法在新版宿主加载。
- 原会话恢复改用公开的 `sessionController.resolveAgent`。原生兼容测试直接核对宿主导出的会话控制器方法。
- 原生工具分派回归使用宿主的 `@deepseek-ai/dsh-tool-registry-native`，替换已移除的工具执行器。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.3.0-rc.1-1 任务记录、升级恢复与多会话调度

2026-12-14（UTC+8）

- 取消生效时固定旧尝试的事件范围，防止同一会话上的后续计划改写旧回复和用量。续跑沿用原绑定会话，`expectedRevision` 仍可选。
- 阶段交接按终审规则筛选独立核验的证据。子任务检查失败后可重试，升级前复核绑定会话是否仍在忙碌。
- 派发保存失败后从库中重读状态，已进入提交阶段的请求先对账，避免重复发送。重排后仍可凭原请求核对回执，优先展示现行阶段的检查点。
- 安装前后核对配置和锁文件，按实际存储路径备份与恢复。两份回归报告写入后才轮换，保留最近三份完整快照。
- 每组最多同时预检四个独立会话，按计划创建顺序派发，本轮跳过忙碌或超时的会话。准备完成后再次确认空闲。事件读取按页限制条数，已对账的计划只在本轮复用。

宿主仍为 DSH `0.3.0-rc.1`。MCP 接口和计划库结构不变，无需迁移数据或重新绑定。

## 0.3.0-rc.2 适配 DeepSeek Harness 0.3.0-rc.2

2026-12-16（UTC+8）

- 宿主依赖精确匹配 DSH `0.3.0-rc.2`，Cordis `4.2.0` 和 Schemastery `3.20.0` 不变。桥接源码未改动，只对齐版本声明；`0.3.0-rc.1` 的插件在新版宿主上不会被加载。
- 逐文件对比了 npm 上的 `0.3.0-rc.1` 与应用包内的 `0.3.0-rc.2`：桥接依赖的会话控制、会话读写、Agent、子任务、作业、工作区、沙箱策略和凭据各包逐字节相同，宿主持久化结构清单的摘要一致。有变化的两个相关包中，`dsh-agent-loop` 只改了配置项声明，`dsh-app-boot` 把内置的 yaml 库改为外部依赖，准入判定未变。`dsh-desktop-host` 未发布到 npm，未能对比。
- 原生兼容测试的拒绝样本加入 `0.3.0-rc.1`。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.3.0-rc.4 适配 DeepSeek Harness 0.3.0-rc.4

2026-12-22（UTC+8）

- 宿主依赖精确匹配 DSH `0.3.0-rc.4`、Cordis `4.2.1` 和 Schemastery `3.20.1`。桥接源码未改动，只对齐版本声明；`0.3.0-rc.2` 的插件在新版宿主上不会被加载。没有单独适配 `0.3.0-rc.3`。
- 逐文件对比了 npm 上的 `0.3.0-rc.2` 与应用包内的 `0.3.0-rc.4`：Cordis `4.2.1` 和 Schemastery `3.20.1` 只改了版本号，代码逐字节相同；桥接依赖的会话控制、会话读写、Agent、子任务、作业、工作区、沙箱策略、凭据和插件准入各包只有清单里的依赖版本号变化；宿主持久化结构清单逐字节相同。`dsh-user-questions` 新增可选的提问超时，桥接读取的提问投影未变。`dsh-desktop-host` 未发布到 npm，未能对比。
- 宿主自身的行为变化，不影响桥接接口：macOS 上电脑操作默认开启，配置里没有显式设置 `ui-cua.enabled` 时，会话（包括桥接派发的任务）默认可用 `cua` 和 `cua_run_code` 工具；内置聊天预设只提供网页搜索和抓取工具，标准预设不受影响。
- 原生兼容测试的拒绝样本加入 `0.3.0-rc.2` 和 `0.3.0-rc.3`。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.3.0-rc.5 适配 DeepSeek Harness 0.3.0-rc.5

2026-12-24（UTC+8）

- 宿主依赖精确匹配 DSH `0.3.0-rc.5`，Cordis `4.2.1` 和 Schemastery `3.20.1` 不变。桥接源码未改动，只对齐版本声明；`0.3.0-rc.4` 的插件在新版宿主上不会被加载。
- 逐文件对比了 npm 上的 `0.3.0-rc.4` 与应用包内的 `0.3.0-rc.5`：桥接依赖的会话控制、会话读写、Agent、子任务、作业、工作区、沙箱策略、凭据、用户提问和插件准入各包全部相同；宿主主包 `dsh` 相同，文档、升级指南和持久化结构清单都没有变化。有变化的主要是界面包和电脑操作的原生程序，界面之外的逻辑改动只有 PowerShell 工具。`dsh-desktop-host` 未发布到 npm，未能对比。
- 原生兼容测试的拒绝样本加入 `0.3.0-rc.4`。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.3.0-rc.5-1 宿主在声明范围内升级时不必更新插件

2026-12-25（UTC+8）

此前桥接只支持一个精确的宿主版本，Harness 每次自动更新后都被拒绝加载，要重新适配并重装；最近三次更新桥接源码都没有改动。

- 宿主准入改为按范围声明：`engines.dsh` 写成 `>=0.3.0-rc.5 <0.4.0-0`，同一小版本内的后续 Harness 版本直接加载。上限带 `-0`，下一个小版本的预发布版不会被放行。`peerDependencies` 仍是精确版本，含义改为实测过的宿主版本。
- 桥接不再比较版本号，能否派发只看启动自检。自检新增两项：桥接折算用到的会话事件名是否还在宿主导出的事件清单里，子任务等待接口所在的类是否还在。这两项以前只在适配时由测试核对。缺失时与原有的服务方法缺失一样处理：队列不启动，`harness_status.hostContract.missing` 列出具体缺了什么。
- `harness_status` 增加 `testedHarnessVersion`；`doctor.mjs` 的“宿主准入”显示声明范围，并注明当前宿主是否实测过。未实测不算问题。
- 安装器和退版脚本改用宿主自己的准入函数判断，不再比较版本字符串。
- `adopt-host-version.mjs` 在宿主换版本时同时改写 `engines.dsh`：下限是实测版本，上限是下一个小版本。它不再是每次宿主更新后的必经步骤，用于复核行为和推进实测版本。
- 新声明了运行时用到的两个宿主包：`@deepseek-ai/dsh-session` 和 `@deepseek-ai/dsh-subagent`。

仍需适配的情况：宿主进入下一个小版本、启动自检报缺失、阶段报 `EVENT_SHAPE_CHANGED`。名字没变但行为变了的情况自检发现不了，在未实测的版本上需要运行适配脚本才能确认。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.3.0-rc.5-2 用量周报与阶段提示

2026-12-25（UTC+8）

分析了 12-21 这一周的使用数据。DSH 执行的 507 分钟里，88% 是模型生成，19% 是在等失败的模型请求，其中 15 次流空闲超时各等满 300 秒。历史上约一成的执行没做完就以进展交回。桥接自身的调用没有失败。

- 新增 `scripts/usage-report.mjs`：按周汇总计划、执行、审核、一次通过率和返工占比，DSH 会话里模型、工具与失败请求各占多少时间，以及桥接的调用和运行时间段。只读，只输出数字，只在仓库里使用，不随插件包发布。
- 阶段提示增加一句：验收标准尚未全部满足、又没有自己解决不了的阻碍时继续工作，不以进展汇报结束本轮。
- 模型请求挂住的问题在宿主配置里处理，不在本仓库：给 DSH 的模型路由设 `streamIdleTimeoutMs`，默认是 300 秒。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.3.0-rc.5-3 宿主边界收拢与契约补全

2026-12-25（UTC+8）

对照宿主 0.3.0-rc.5 的公开接口把桥接核查了一遍。运行时代码没有用到宿主的私有成员；问题在结构上：知道宿主长什么样的代码散在 6 个文件，契约清单因此漏登记了 4 项，适配时也只有 `sessionController` 一个服务是对着宿主真实的类核对的。

- 宿主边界收拢。对宿主会话相关服务的调用都在 `src/harness.mjs`：并入原 `host-compat.mjs`，接管入口里的宿主通知订阅、沙箱策略摘要和工作区路径读取。会话事件的读取都在新的 `src/host-events.mjs`：折算、取消范围、事件摘要。读取的事件、字段与取值登记在新的 `src/host-event-fields.mjs`。`src/records.mjs` 只留结构定义与失败分类，派发提示词移到 `src/stage-prompt.mjs`。
- 契约补全。启动自检新增 `workspaceRegistry.archivedSessionIds`、`SubagentRuntime.interruptByUser`，以及取消范围核对读的 `subagent/catalog`、`job/registered` 两种事件。单元测试从 `harness.mjs` 和 `host-events.mjs` 的源码里找出实际访问，与清单逐项对照，访问了没登记或登记了没访问都会失败。
- 取消时遇到缺字段的事件：能归到本次尝试的工作照常请宿主停止，缺字段的事件在阶段备注和 `harness_status.eventShape` 里点名（`EVENT_SHAPE_CHANGED`），不再只表现为“未确认停止”。
- 适配时对着宿主发布的定义核对。`test/native-compatibility.mjs` 把契约清单的 7 个服务、20 个成员对着宿主导出的真实类核对；把 11 种事件的 27 个字段、据以分支的取值和会话头字段对着宿主随应用包发布的 `persistence-schema.json` 核对。此前事件字段只能等事件到了才发现缺失。
- `doctor.mjs` 增加“会话事件结构”一项，共 11 项：宿主自动更新后，不用等任务跑起来就能知道桥接读取的字段还在不在。宿主没有附带结构定义文件或格式版本不认识时显示未核对，不算失败。
- 派发时报告的时区改为取本机时区，此前写死 `Asia/Singapore`；本机时区不是宿主接受的写法时不报告。宿主的 `agent/error` 可能带任意值，不再假定是 Error 对象。
- 桥接内部。`harness_status` 的拼装移到 `src/status-report.mjs`，入口只做装配与生命周期；会话读取的去重、逾时与延迟记账移到 `src/session-observations.mjs`；目录授权、请求指纹、整体替换 JSON 文件各合并为一份（`allowed-roots.mjs`、`fingerprint.mjs`、`json-file.mjs`）。
- 脚本。应用包路径、内置命令行、主目录结构、宿主的 YAML 解析器只在新的 `scripts/host-location.mjs` 定义，此前 8 个脚本和 7 个测试各写一份；`verify-install.mjs`、`uninstall.mjs` 随之认 `DSH_HOME`。`usage-report.mjs` 改为经宿主的 JSONL 持久化插件只读打开会话，不再手工解析会话文件。
- 删除已不使用的 `@deepseek-ai/dsh-storage-domain` 依赖声明。

仍然存在、不属于宿主公开接口的依赖都在脚本和测试里，集中在 `scripts/host-location.mjs`：桌面应用的内部路径、宿主依赖树里的 `yaml`、本地凭据文件、内置组合包的补丁文件、结构定义文件的位置。投影（`inbox`、`subagentCatalog`、`userQuestions`）没有事先核对的办法。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.4.0-rc.1 适配工作区环境模型

2026-12-27（UTC+8）

Harness 自动更新到 0.4.0-rc.1，进入下一个小版本，超出 `>=0.3.0-rc.5 <0.4.0-0`，桥接不再被加载。这次宿主确有一处接口变化：工作区不再记一个目录，改为拥有一个列出其目录的环境，`Workspace.path` 被移除；同一个目录可以有多个工作区，会话属于给它记账的工作区，与目录无关。不适配的话，桥接读不出已登记工作区的目录，路径历史加载失败，新建会话和首次绑定会被拒绝。

- 已登记工作区的目录改为读环境的主目录（`workspaceRegistry.environments.mainDirectory`）；工作区关联先按会话查归属（`resolveBySession`），查不到再按目录找。这两个成员加入契约清单，属性上再调用的方法也在启动自检里核对。
- 原生测试对着真实的工作区对象核对适配器读取的成员和读出的目录。此前契约只查服务自己的成员，`Workspace.path` 被移除时契约核对与其余原生测试都没有发现，只有升级门禁里的首次绑定回归失败。
- 新增 `host-upgrade-notes.json`：适配脚本通过后记下这一版宿主的升级说明条目。`doctor.mjs` 增加“宿主升级说明”一项，宿主换了版本时列出新增的条目。新版本的条目会散在多个更早的版本目录里，没有上一版的清单就分不出哪些是新的。
- 依赖声明对齐 DSH 0.4.0-rc.1、Cordis 4.3.0、Schemastery 3.21.0；准入范围改为 `>=0.4.0-rc.1 <0.5.0-0`，不再支持 0.3.x。宿主的工作区存储在新版本首次启动时已升到版本 3，旧版读不了。
- 其余接口逐项核对过没有变化：会话控制器的请求、Agent 与收件箱、作业、子代理、沙箱策略、持久化读取、11 种会话事件的 27 个字段。前台 shell 调用在新宿主里先登记为附着作业。（更正，见 0.4.0-rc.1-1：当时写的“转入后台前不出现在作业列表里”不对，宿主的作业登记照样返回它们，只是带 `attached` 标记。）

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.4.0-rc.1-1 独立审核发现的修复

2026-12-27（UTC+8）

请另一个审核者只读审了一遍，对照源码和宿主源码复核后 14 条发现都成立或部分成立。这一版逐条修复，每条先有会失败的测试。

状态与取消：

- 提示被接收之前，同一个会话先跑完的其他轮次不再算到本次尝试上。此前那一轮的结束原因、结束位置和失败会留在尝试上：按尝试读事件整页为空，本轮异常中断时还会被当成已正常结束。真实会话里的顺序是轮次开始、第一步开始、收到提示，所以步数在轮次开始时重新数，结束信息在收到提示时清掉。
- 取消范围只算到本次尝试最后一轮结束、或更晚的轮次开始为止。此前轮次已过时虽然不取消会话，却仍把后续轮次起的后台作业和子任务算进来并请求停止。
- 宿主的作业登记会返回前台命令（带 `attached`），桥接此前把它们当成后台作业：前台命令执行期间活动里多报一个作业，“观察到后台工作”恒为真。现在与宿主自己的作业列表、作业工具一样跳过它们。原生测试对着真实的作业登记核对这个标记。
- `nextAction` 只在阶段卡住（需要关注、失败、中断）时采用失败分类给的建议。此前执行中、等审批、等输入时残留的旧失败也会覆盖下一步，打断调用方的等待。
- 会话历史上出现过外部子任务后，之后每次 `stage_cancel` 都报 `CANCEL_SCOPE_UNKNOWN`。现在只有本次尝试建的、或仍有活动作业的才报未确认。活动判定第二次读投影读不到时按读取延迟处理，不再当成收件箱为空。

目录授权与访问：

- `allowedRoots` 里有一个目录被删除或未挂载时，此前所有目录的提交、首次绑定和排队派发都被拒。现在跳过失效的根目录，`doctor.mjs` 把它们列出来。
- 非回环来源最多占 64 个连接（总上限仍是 128）。默认监听所有网卡不变；此前局域网上 128 条空连接就能让本机的 Codex 连不上。

安装、卸载与备份：

- 升级时安装器先摘掉插件登记再运行宿主的命令行；这中间发现别人改了锁文件或补丁时，此前直接停下，登记就一直停在被摘掉的状态。现在清单仍是安装器写的那一份时写回原文。命令行运行之后的并发修改仍保留现场，不自动恢复。故障注入回归增加这个场景，共 13 个。
- 快照与完整恢复包含远程 key 文件；没有这一项的旧快照照常恢复，不动现有的 key 文件。
- `uninstall.mjs` 重写：检查 Harness 已停止，认 `CODEX_HOME`，用与安装相同的快照，补丁文件里只删桥接自己的条目（此前整块删除，会连带删掉用户放在同一块里的其他插件），配置文件不存在不再报错，中途失败时写回已改的文件。
- 退版准备到一半失败时清理临时副本；`rollback.mjs` 比较路径前对备份根目录和安装包目录也取真实路径；`upgrade.mjs` 遇到绑定会话状态看不清时不再自动退出 Harness，只有会话已不存在才放行。

诊断与边界：

- 诊断包的缺失服务过滤改用契约清单，此前写死 6 个服务名，漏掉 `sandboxPolicy`；`stage.cancel.invalid_record` 加入日志白名单，此前被静默丢弃；取消前对账的两条日志补上计划标识。
- `stage_events` 先做摘要再统计，MCP 层不再读原始事件；摘要遇到读不出的字段省略那一项，不让整页读取失败。
- 工作区核对记录里的 `mode` 不再限定为三个取值：它如实记录宿主返回的模式，宿主新增模式时不该让已派发的阶段落不了库。
- `docs/remote-access.md` 更正：导出的诊断包不含来访 IP。

没有做的：默认监听地址不改成只听本机；`ctx.credentials` 不加入契约核对（启动预检已经用真实的凭据服务）；契约的源码扫描不扩大到全部模块。别人的轮次报错结束、而桥接的提示还没被接收时，阶段会有一小段显示失败，提示被接收后自动纠正；宿主事件里没有“这一轮是谁发起的”，无法在此之前区分。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.4.0-rc.1-2 故障注入回归移出安装流程

2026-12-27（UTC+8）

安装器的故障注入回归验证的是安装器代码本身，此前每次安装都先跑一遍，单独耗时约 21 秒。装同一份代码时重跑得不到新的结论，现在只在开发时跑。

- `install.mjs` 不再跑故障注入，快照里不再写 `installer-failure-regression.json`。首次绑定隔离回归、备份、逐字节核对和失败恢复不变。
- 故障注入脚本不再打进 `dist/`，`scripts/upgrade-regression.mjs` 不再随包发布，安装与核验去掉对应的指纹核对。
- `pnpm run test:upgrade` 直接运行 `test/installer-fault-injection.mjs`，适配脚本的“升级门禁”照旧包含它。删去“故障回归文件缺失”“故障回归文件损坏”两个场景：它们验证的环节已不存在。其余 11 个场景保留。

代价：改了安装器却没跑 `pnpm run test:upgrade` 就直接安装时，故障注入不会替你把关。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

## 0.4.0-rc.1-3 取消不再卡在作业结束通知

2026-12-27（UTC+8）

真实任务验证发现：一轮正在执行、同时有后台作业时取消，工作都停下了，阶段却一直停在 `cancel_requested`，重发取消也没用；同一会话派不出新任务，`upgrade.mjs` 也因“会话忙”不退出宿主。

原因是宿主在作业被停掉后往收件箱的 `next-step` 放一条结束通知，但不唤醒会话；这一轮已中止，没人读它，而桥接把收件箱非空一律当作还有工作。

- 活动判定不再计入 `next-step` 里来源为 `tool-jobs` 的通知。用户消息、`next-turn` 里的内容和来源认不出的条目照旧计入。
- 留在收件箱里的通知不删除，会话下次执行时模型会读到它。
- 原生测试用真实的作业工具核对投递规则：会话执行中只放入、不唤醒，空闲时才唤醒。

没有改的：这一轮已经结束、只剩后台作业在跑时取消，作业会停下，但宿主会用作业结束通知唤醒会话再跑一轮。这一轮正常结束后，阶段停在 `awaiting_review` 而不是已取消，需要再调一次 `stage_cancel` 放弃（真实任务实测）。

MCP 接口、配置和持久化格式不变，无需迁移计划或重新绑定会话。

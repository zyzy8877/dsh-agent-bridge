import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { EventEmitter } from 'node:events';
import { newAttempt, newStage, classifyFailure, stageRecordSchema } from './records.mjs';
import { foldStage } from './host-events.mjs';
import { stagePrompt } from './stage-prompt.mjs';
import { validateStageContract } from './contracts.mjs';
import { validateEvidenceReferences, independentlyVerified } from './evidence.mjs';
import { silentJournal } from './diagnostics.mjs';
import { PlanRequestRejected, SessionObservationDelayed } from './errors.mjs';
import { stageStates, executing, reconciled, abandonable, ownedWorkActive, observedStageState } from './stage-states.mjs';
import { planStatus, dispatchHold, currentStage, finalReviewStamp } from './plan-status.mjs';
import { recordView } from './plan-views.mjs';
import { SessionObservations } from './session-observations.mjs';
import { withinAllowedRoots } from './allowed-roots.mjs';
import { fingerprint } from './fingerprint.mjs';

const now = () => new Date().toISOString();
// 每组只并发读取独立会话。限制预读数量，避免一次唤醒打开所有排队会话。
const dispatchWindowSize = 4;

function busyDescription(observation) {
  return observation.busyReasons?.join(', ') || (observation.uncertainty ? 'observation-failed' : 'unknown');
}

const hostNotReady = 'HOST_NOT_READY: 宿主未就绪（宿主接口缺失、启动失败或服务已断开），见 harness_status 的 compatible、hostContract、startupFailure；plan_list、plan_wait 只读状态库，plan_get、plan_record 的工作区关联显示为不可用，其余照常';

export class PlanQueue {
  constructor({ store, executor, allowedRoots, sessionBindings, compatible, reportFailure, journal = silentJournal }) {
    this.store = store;
    this.executor = executor;
    this.allowedRoots = allowedRoots;
    // 会话绑定登记（session-bindings.mjs）：任务按 Codex 线程取它此刻的就绪绑定，首次绑定也经它创建。
    // 一对一由登记在加载和写盘时保证。省略时不按线程绑定、每个阶段用自己的会话，只用于测试。
    // 旧版本传入的是绑定数组，靠原地更新让队列看到新绑定；数组会被当作“不绑定”而自动建会话，直接拒绝。
    if (Array.isArray(sessionBindings)) throw new TypeError('sessionBindings 须为绑定登记对象，不接受绑定数组');
    this.sessionBindings = sessionBindings;
    // 宿主已就绪：版本受支持、宿主契约齐全且服务已挂接。只由 start() 在串行队列里置真、由 detachHost() 置假；
    // 插件入口构造时传 false，测试直接传 true。harness_status 读取它。
    this.compatible = compatible;
    this.reportFailure = reportFailure;
    this.journal = journal;
    this.events = new EventEmitter();
    this.events.setMaxListeners(100);
    this.pending = Promise.resolve();
    this.closed = false;
    // 已有一轮核对在排队等待执行时，后续唤醒并入它：最多“一轮在跑、一轮在等”，事件密集时不逐个排队。
    this.reconcileQueued = false;
    this.failure = null;
    // 会话读取的去重、逾时与延迟记账（session-observations.mjs）。
    this.observations = new SessionObservations(executor, journal);
    // 各计划最近一次状态变化所在的 revision。只在内存中维护；重启后首次等待时以当时的 revision 为起点。
    this.stateRevisions = new Map();
    // 运行中发现的宿主事件字段缺失，按事件类型记录，供 harness_status 与诊断命令报告。
    this.eventShapeIssues = new Map();
  }

  bindingGet(request) {
    if (!this.sessionBindings) throw new PlanRequestRejected('BINDING_REGISTRY_UNAVAILABLE');
    return this.sessionBindings.get(request.codexThreadId);
  }

  bindingCreate(request) {
    return this.change(async () => {
      if (!this.sessionBindings) throw new PlanRequestRejected('BINDING_REGISTRY_UNAVAILABLE');
      return this.sessionBindings.create(request, this.executor, this.allowedRoots);
    });
  }

  // 宿主服务已挂接且版本受支持时由插件入口调用：在串行队列里先标为就绪，再对账、派发。
  // 此前排进队列的变更执行时宿主仍未就绪，会被统一拒绝，不会抢在启动对账之前改动状态。
  // 启动对账失败时仍保持就绪：失败记入 queueFailure，由后续唤醒重试，变更照常受理。
  // 前提：detachHost() 只会在 start() 返回之后被调用。插件入口在宿主挂接回调里 await 本方法，
  // Cordis 在挂接回调完成前不运行同一纤程的清理效果，由此保证这个顺序。
  async start() {
    await this.exclusive(async () => {
      this.compatible = true;
      const plans = await this.reconcilePending();
      this.journal.record('INFO', 'queue.recovered', { plan_count: this.store.stageOverview({ limit: 0 }).planCount });
      await this.dispatch(plans);
    }).catch(error => this.noteFailure(error));
  }

  // 宿主服务断开或启动步骤失败时由插件入口调用。之后需要宿主的变更与读取统一拒绝，直到再次 start()。
  // 断开后旧上下文取服务会同步抛错；已经排队或在途的对账与派发在异步边界之后重新读就绪标志，
  // 未就绪就停手，不把这类错误当作会话的事实。
  detachHost() {
    this.compatible = false;
    this.observations.abandonInFlight();
  }

  // 队列循环失败时保留原因，由下一次唤醒（含 2 秒对账定时器）重试，成功一轮即清除；不再要求重启 Harness。
  // 同一原因重复失败只记一次日志，避免每 2 秒刷屏。派发只依据库中的阶段状态，失败期间未对账的执行阶段仍占着通道。
  noteFailure(error) {
    if (this.closed) return;
    const repeated = this.failure === error.message;
    this.failure = error.message;
    if (repeated) return;
    this.journal.record('ERROR', 'queue.failed', { fault: error });
    this.reportFailure?.(error);
    this.events.emit('changed');
  }

  // 宿主事件缺字段时按事件类型记下，供 harness_status 与诊断命令报告。
  noteEventShape(fault) {
    if (fault.eventShape) this.eventShapeIssues.set(fault.eventShape.type, { ...fault.eventShape, detectedAt: now() });
  }

  noteRecovered() {
    if (!this.failure) return;
    this.failure = null;
    this.journal.record('INFO', 'queue.resumed');
    this.events.emit('changed');
  }

  exclusive(operation) {
    const pending = this.pending.then(() => {
      if (this.closed) throw new PlanRequestRejected('Harness plugin is stopping');
      return operation();
    });
    this.pending = pending.catch(() => {});
    return pending;
  }

  // 需要宿主的变更都从这里进入：先排进串行队列，再确认宿主就绪。已记录请求的重放同样要求就绪，
  // 各入口不再各自判断。就绪只看标志、不探测宿主；暂停与恢复只改桥接自己的派发意愿，不经此处。
  change(operation) {
    return this.exclusive(() => {
      if (!this.compatible) throw new PlanRequestRejected(hostNotReady);
      return operation();
    });
  }

  wake() {
    if (this.closed || this.reconcileQueued || !this.compatible) return;
    this.reconcileQueued = true;
    setImmediate(() => {
      if (this.closed) { this.reconcileQueued = false; return; }
      this.exclusive(async () => {
        // 开始执行即让出排队位：执行期间到来的唤醒会再排一轮，保证不漏掉新事件。
        this.reconcileQueued = false;
        // 唤醒排队期间宿主可能已断开：不读会话、不下结论，断开期间的空转也不能当作队列已恢复。
        if (!this.compatible) return;
        const plans = await this.reconcilePending();
        await this.dispatch(plans);
        if (this.compatible) this.noteRecovered();
      }).catch(error => this.noteFailure(error));
    });
  }

  // 计划清单：未结束的计划给完整判定，已结束的只取最近若干个。全部同步完成，清单反映同一时刻的状态，不调宿主。
  // 有计划在排队时才需要读全部未结束计划（判断会话是否被占用），读到后同一次查询的其他计划直接复用。
  list({ codexThreadId, finishedLimit }) {
    const roster = this.store.planRoster({ codexThreadId, finishedLimit });
    let unfinished;
    const unfinishedPlans = () => unfinished ??= this.store.unfinishedPlans();
    const load = planId => unfinished?.find(plan => plan.id === planId) ?? this.get(planId);
    const judged = plan => recordView(plan, planStatus(plan, unfinishedPlans));
    return {
      finishedOmitted: roster.finishedCount - roster.recentFinishedIds.length,
      unfinished: roster.unfinishedIds.map(planId => judged(load(planId))),
      finished: roster.recentFinishedIds.map(planId => judged(this.get(planId))),
    };
  }

  // 每次读取都返回独立的新聚合，调用方修改后经 save 提交。
  get(planId) {
    const plan = this.store.load(planId);
    if (!plan) throw new PlanRequestRejected('Unknown bridge plan');
    return plan;
  }

  // 会话是否正被某个未结束计划的当前阶段使用；宿主报告的会话错误只关联到这样的会话。
  ownsSession(sessionId) {
    return Boolean(this.bindingForSession(sessionId));
  }

  bindingForSession(sessionId) {
    const current = this.store.stagesForSession(sessionId).findLast(({ plan, stage, current }) =>
      plan.unfinished && current && stage.sessionId === sessionId && reconciled.has(stage.executionState));
    return current && { ...current, active: true };
  }

  configuredSession(plan) {
    if (!this.sessionBindings) return undefined;
    const binding = this.sessionBindings.ready.find(item => item.codexThreadId === plan.codexThreadId);
    if (!binding) throw new PlanRequestRejected('SESSION_BINDING_REQUIRED: 此 Codex 会话 ID 尚未绑定 Harness 会话；不能自动创建');
    if (binding.cwd !== plan.cwd) throw new PlanRequestRejected('SESSION_BINDING_CWD: 绑定会话目录不匹配；保持绑定，不能自动另建会话');
    return binding;
  }

  // 计划此刻的完整记录与判定：只读状态库，不调宿主。状态摘要、等待与变更操作的返回用它。
  status(planId) {
    const plan = this.get(planId);
    return recordView(plan, this.judge(plan));
  }

  // 完整记录，另带工作区关联（需要问宿主）。plan_get 与 plan_record 用它。
  async inspect(planId) {
    const plan = this.get(planId);
    let workspaceAssociation;
    if (this.executor.workspaceAssociation) {
      try { workspaceAssociation = await this.executor.workspaceAssociation(plan); }
      catch (fault) { workspaceAssociation = { state: 'unavailable', reason: fault.message }; }
    }
    return recordView(plan, this.judge(plan), workspaceAssociation);
  }

  // 只有当前阶段排队时才需要其他未结束计划，判定函数按需调用这里的读取。
  judge(plan) {
    return planStatus(plan, () => this.store.unfinishedPlans());
  }

  // 把当前尝试归档进历史。checkpoint 是这次请求随附的、描述刚结束那次尝试的交接记录，只在提供时写到该尝试上，
  // 不把阶段上更早的检查点补写过去。
  archiveAttempt(stage, checkpoint) {
    if (checkpoint) stage.checkpoint = structuredClone(checkpoint);
    if (!stage.attempt) return;
    stage.attempt.sessionId ??= stage.sessionId;
    if (checkpoint) stage.attempt.checkpoint = structuredClone(checkpoint);
    stage.attemptHistory ??= [];
    if (!stage.attemptHistory.some(attempt => attempt.requestId === stage.attempt.requestId)) stage.attemptHistory.push(structuredClone(stage.attempt));
  }

  // 续跑与返工都在原会话开始下一次尝试。新尝试不继承上一次的执行事实：派发时的会话模式与备注清掉，
  // 派发成功后再按实际写入，未知就保持未知。交接给新尝试的检查点：本次提供的优先；否则沿用阶段上已有的，
  // 但上一次尝试若已正常完成，旧检查点描述的中断已经过去，随之作废。
  // 同一阶段内尝试编号唯一：存储层按编号把当前尝试与历史中的同一尝试合并成一行，复用编号会覆盖历史尝试，
  // 带旧编号的取消也会命中新尝试。首次派发的编号由桥接生成、不在回执里，回执查重拦不住，所以在这里检查。
  startNextAttempt(stage, { requestId, instructions, checkpoint }) {
    if (stage.attempt?.requestId === requestId || stage.attemptHistory?.some(attempt => attempt.requestId === requestId)) {
      throw new PlanRequestRejected('ATTEMPT_ID_IN_USE: 该 requestId 已是本阶段某次尝试的编号；续跑或返工请使用新的 UUID');
    }
    const endedNormally = stage.attempt?.endReason === 'completed';
    this.archiveAttempt(stage, checkpoint);
    if (!checkpoint && endedNormally) delete stage.checkpoint;
    if (stage.workspaceCheck?.mode) {
      const { mode, ...earlierChecks } = stage.workspaceCheck;
      stage.workspaceCheck = earlierChecks;
    }
    stage.attempt = newAttempt(requestId, instructions, stage.sessionId);
    stage.executionState = 'queued';
    stage.reviewState = 'changes_requested';
    stage.note = '';
  }

  // 确认这些阶段用过的会话都已停止，每个会话只核对一次（绑定模式下所有阶段共用一个会话）。
  // 会话已不存在时，只要其上有阶段做过尝试，就必须先核对遗留副作用。
  async requireSettled(stages) {
    const bySession = new Map();
    for (const stage of stages) bySession.set(stage.sessionId, [...(bySession.get(stage.sessionId) ?? []), stage]);
    for (const [sessionId, group] of bySession) {
      if (!await this.executor.exists(sessionId)) {
        if (group.some(stage => stage.attempt)) throw new PlanRequestRejected('SESSION_MISSING: 必须核对遗留副作用后再恢复');
        continue;
      }
      // 只折算占用该会话的当前阶段：已通过或已退役阶段的记录是审核结论的依据，后续会话活动不应改写它们。
      // 其他阶段只需确认会话空闲，从已知的最新位置读起，不读完整历史。
      const binding = this.bindingForSession(sessionId);
      const owner = binding?.active && group.find(stage => stage.id === binding.stage.id);
      const observed = await this.observations.read(sessionId, owner ? owner.cursor : this.store.latestSessionCursor(sessionId));
      if (owner) foldStage(owner, observed.events);
      if (ownedWorkActive(observed)) throw new PlanRequestRejected('OWNED_WORK_ACTIVE: 当前会话或归属工作尚未确认停止 (' + busyDescription(observed) + ')');
    }
  }

  async authorizedDirectory(cwd) {
    if (!isAbsolute(cwd)) throw new PlanRequestRejected('cwd must be an absolute directory');
    const resolved = await realpath(cwd);
    if (!(await stat(resolved)).isDirectory()) throw new PlanRequestRejected('cwd is not a directory');
    if (!await withinAllowedRoots(this.allowedRoots, resolved)) throw new PlanRequestRejected('cwd is outside the configured allowedRoots');
    return resolved;
  }

  async requireReviewSnapshot(stage) {
    const snapshot = await this.observations.read(stage.sessionId, stage.cursor);
    if (!snapshot.exists || ownedWorkActive(snapshot)) {
      throw new PlanRequestRejected('Harness session changed after completion; reconcile before review');
    }
    const checked = structuredClone(stage);
    foldStage(checked, snapshot.events);
    if (JSON.stringify(checked.attempt) !== JSON.stringify(stage.attempt)) {
      this.wake();
      throw new PlanRequestRejected('Harness session changed after completion; reconcile before review');
    }
    stage.cursor = checked.cursor;
  }

  validateStageReview(plan, request) {
    const proofs = request.evidenceItems ?? [];
    if (plan.contract && (!proofs.length || !proofs.some(independentlyVerified))) {
      throw new PlanRequestRejected('INDEPENDENT_EVIDENCE_REQUIRED: 新契约需要 Codex 独立核验的结构化证据');
    }
    validateEvidenceReferences(proofs);
  }

  diagnosticSnapshot(planId) {
    const { planCount, plans } = this.store.stageOverview({ planId: planId ?? null, limit: 200 });
    if (planId && !planCount) throw new PlanRequestRejected('Unknown bridge plan');
    return {
      plan_count: planCount,
      omitted_plan_count: Math.max(0, planCount - 200),
      plans: plans.map(plan => ({
        plan_id: plan.id, paused: plan.paused, revision: plan.revision,
        stages: plan.stages.map(stage => ({
          stage_id: stage.id, session_id: stage.sessionId, execution_state: stage.executionState,
          review_state: stage.reviewState, cursor: stage.cursor, request_id: stage.requestId,
          pending_approval_count: stage.pendingApprovalCount,
        })),
      })),
    };
  }

  // 阶段事件的一页原始事件，摘要由调用方投影。scope=attempt 只读当前尝试从提示到结束之间的事件，
  // 尝试还没被宿主接收时为空；scope=session 读整个会话历史。
  // 事件要从宿主读取，宿主未就绪时给出明确拒绝，而不是宿主服务缺失时的内部错误。
  async stageEvents({ planId, stageId, afterSeq: requestedAfter, scope, limit }) {
    if (!this.compatible) throw new PlanRequestRejected(hostNotReady);
    const stage = this.findStage(this.get(planId), stageId);
    const attempt = stage.attempt;
    const floor = scope === 'attempt' ? attempt?.promptSeq : 0;
    const afterSeq = Math.max(requestedAfter ?? -1, scope === 'attempt' && floor >= 0 ? floor - 1 : -1);
    const page = { scope, sessionId: stage.sessionId, attemptRequestId: scope === 'attempt' ? attempt?.requestId ?? null : null };
    // 取消已经释放会话。即便宿主没留下 turn/end，旧尝试也只读到最后确认的事件。
    let ceiling = Infinity;
    if (scope === 'attempt' && attempt) {
      if (attempt.endReason && attempt.endSeq >= 0) ceiling = attempt.endSeq;
      else if (stage.executionState === 'cancelled') ceiling = stage.cursor;
    }
    if ((scope === 'attempt' && !(floor >= 0)) || afterSeq >= ceiling || !await this.executor.exists(stage.sessionId)) {
      return { ...page, events: [], nextSeq: afterSeq, hasMore: false };
    }
    // 多看一条判定 hasMore。即使旧读取器忽略条数，也只处理本页范围。
    const length = Math.min(limit + 1, ceiling - afterSeq);
    const bounded = (await this.executor.read(stage.sessionId, afterSeq, length)).slice(0, length).filter(event => event.seq <= ceiling);
    const events = bounded.slice(0, limit);
    return { ...page, events, nextSeq: events.at(-1)?.seq ?? afterSeq, hasMore: bounded.length > events.length };
  }

  findStage(plan, stageId) {
    const stage = plan.stages.find(candidate => candidate.id === stageId);
    if (!stage) throw new PlanRequestRejected('Unknown stage in this plan');
    return stage;
  }

  async save(plan) {
    plan.updatedAt = now();
    plan.revision += 1;
    // 提交只写变化的行；返回的变化摘要相对本聚合上次落盘的状态，用于诊断日志。
    const change = this.store.commit(plan);
    if (change.created) this.journal.record('INFO', 'plan.created', { plan_id: plan.id, request_id: plan.requestId, revision: plan.revision });
    else if (change.pausedChanged) this.journal.record('INFO', plan.paused ? 'plan.paused' : 'plan.resumed', { plan_id: plan.id, revision: plan.revision });
    if (change.replanned) this.journal.record('INFO', 'plan.replanned', { plan_id: plan.id, revision: plan.revision });
    if (change.reviewed) this.journal.record('INFO', 'plan.reviewed', { plan_id: plan.id, revision: plan.revision, review_verdict: plan.taskReviews.at(-1).verdict });
    for (const { stageId, previousState } of change.transitions) {
      const stage = plan.stages.find(candidate => candidate.id === stageId);
      this.journal.record('INFO', 'stage.transition', {
        plan_id: plan.id, stage_id: stage.id, session_id: stage.sessionId, request_id: stage.attempt?.requestId,
        previous_state: previousState, execution_state: stage.executionState, review_state: stage.reviewState,
        revision: plan.revision, cursor: stage.cursor,
      });
    }
    // 只有状态变化才唤醒等待方；进度更新（事件位置、步数、用量、回复正文）不结束等待。
    if (change.created || change.pausedChanged || change.replanned || change.reviewed || change.transitions.length) {
      this.stateRevisions.set(plan.id, plan.revision);
      this.events.emit('changed', plan.id);
    }
  }

  async submit(request) {
    const digest = fingerprint(request);
    return this.change(async () => {
      const existing = this.store.findPlanByRequest(request.requestId);
      if (existing) {
        if (existing.fingerprint !== digest) throw new PlanRequestRejected('requestId already belongs to a different plan');
        return this.get(existing.id);
      }
      const cwd = await this.authorizedDirectory(request.cwd);
      const binding = this.configuredSession({ codexThreadId: request.codexThreadId, cwd });
      if (binding) {
        // 库的唯一约束兜底；这里先查，给出可操作的提示，也省掉注定失败的会话读取。
        const [activeId] = this.store.planRoster({ codexThreadId: request.codexThreadId, finishedLimit: 0 }).unfinishedIds;
        if (activeId) {
          const active = this.get(activeId);
          throw new PlanRequestRejected('SESSION_PLAN_ACTIVE: 此 Codex 会话已有未结束计划 ' + active.id + '（当前阶段 ' + currentStage(active).executionState
            + '，下一步 ' + this.judge(active).nextAction + '）；请续跑它，或用 plan_cancel 放弃后再提交');
        }
        if (!await this.executor.exists(binding.sessionId)) throw new PlanRequestRejected('SESSION_MISSING: 绑定会话不存在，不能自动重建');
        // 只判断是否空闲，不需要事件内容，从已知的最新位置读起。
        const state = await this.observations.read(binding.sessionId, this.store.latestSessionCursor(binding.sessionId));
        if (ownedWorkActive(state)) throw new PlanRequestRejected('OWNED_WORK_ACTIVE: 绑定会话尚未确认空闲 (' + busyDescription(state) + ')');
      }
      const plan = {
        ...(request.codexThreadId ? { codexThreadId: request.codexThreadId } : {}),
        id: randomUUID(), requestId: request.requestId, fingerprint: digest, title: request.title, cwd,
        ...(request.execution ? { execution: request.execution } : {}),
        ...(request.contract ? { contract: request.contract, taskReviews: [], receipts: [], retiredStages: [] } : {}),
        ...(request.sourceGroup ? { sourceGroup: request.sourceGroup } : {}),
        ...(request.relatedPlanId ? { relatedPlanId: request.relatedPlanId } : {}),
        paused: false, revision: 0, createdAt: now(), updatedAt: now(),
        stages: request.stages.map(stage => newStage(stage, binding?.sessionId ?? randomUUID())),
      };
      validateStageContract(plan.contract, plan.stages, { addIssue: issue => { throw new PlanRequestRejected(issue.message); } });
      await this.save(plan);
      await this.dispatch();
      return this.get(plan.id);
    });
  }

  pause(planId) {
    return this.exclusive(async () => { const plan = this.get(planId); plan.paused = true; await this.save(plan); return plan; });
  }

  resume(planId) {
    return this.exclusive(async () => {
      const plan = this.get(planId); plan.paused = false; await this.save(plan); await this.dispatch(); return this.get(planId);
    });
  }

  // 入库失败只报告队列故障，不把内存中的临时阶段再写一遍。下一轮从库里读取，
  // queued 才能重试，submitting 只能对账。直接提交和定时唤醒都要报告这类故障。
  async persistDispatch(plan) {
    try { await this.save(plan); }
    catch (fault) { this.noteFailure(fault); throw fault; }
  }

  recordDispatchFailure(plan, stage, fault) {
    this.journal.record('ERROR', 'stage.dispatch.failed', { plan_id: plan.id, stage_id: stage.id, session_id: stage.sessionId, request_id: stage.attempt?.requestId, fault });
    stage.attempt ??= newAttempt(randomUUID(), stage.instructions, stage.sessionId);
    stage.executionState = 'needs_attention';
    stage.attempt.failure = classifyFailure(fault.code ?? '', fault.message);
    stage.note = 'Submission needs reconciliation: ' + fault.message;
  }

  async observeCandidate(plan, stage, cursor = stage.cursor) {
    const binding = this.configuredSession(plan);
    if (binding && stage.sessionId !== binding.sessionId) throw new PlanRequestRejected('SESSION_BINDING_MISMATCH');
    if (await this.authorizedDirectory(plan.cwd) !== plan.cwd) throw new PlanRequestRejected('SESSION_BINDING_CWD: 工作目录已改变');
    if (!this.compatible || this.closed) throw new PlanRequestRejected(hostNotReady);
    const from = Math.max(cursor, this.store.latestSessionCursor(stage.sessionId));
    const snapshot = await this.observations.read(stage.sessionId, from);
    if (!snapshot.exists && binding) throw new PlanRequestRejected('SESSION_MISSING: 不能自动重建会话');
    return { present: snapshot.exists, busy: ownedWorkActive(snapshot), cursor: snapshot.events?.at(-1)?.seq ?? from };
  }

  *dispatchChecks(plans) {
    const seen = new Set();
    const window = [];
    for (const plan of plans) {
      const stage = currentStage(plan);
      if (!stage || stage.executionState !== 'queued' || dispatchHold(plan, () => plans)) continue;
      if (seen.has(stage.sessionId)) continue;
      seen.add(stage.sessionId);
      // 按创建顺序取结果。前面的计划一旦派发，后续即使读取失败也不能改写阶段状态。
      const check = this.observeCandidate(plan, stage).then(observation => ({ observation }), failure => ({ failure }));
      window.push({ plan, stage, check });
      if (window.length === dispatchWindowSize) {
        yield* window;
        window.length = 0;
      }
    }
    yield* window;
  }

  async dispatch(plans) {
    if (!this.compatible || this.closed) return;
    plans ??= this.store.unfinishedPlans();
    for (const { plan, stage, check } of this.dispatchChecks(plans)) {
      const { observation, failure } = await check;
      if (!this.compatible || this.closed) return;
      let present;
      try {
        if (failure) throw failure;
        if (observation.busy) {
          this.observations.deferred(plan, stage, null);
          continue;
        }
        present = observation.present;
        if (present) {
          await this.executor.prepareExisting(stage.sessionId, plan.cwd);
          if (!this.compatible || this.closed) return;
        }
        // 即使排第一，也可能收到上一轮尚未结束的预读。准备 Agent 期间还可能有新工作，
        // 真正轮到提交时再从刚读到的末尾核实，不能直接根据预读结果发送。
        const current = await this.observeCandidate(plan, stage, observation.cursor);
        if (!this.compatible || this.closed) return;
        this.observations.deferred(plan, stage, null);
        if (current.present !== present || current.busy || currentStage(plan) !== stage
          || stage.executionState !== 'queued' || dispatchHold(plan, () => plans)) continue;
        if (present) stage.cursor = current.cursor;
      } catch (fault) {
        if (!this.compatible || this.closed) return;
        this.observations.deferred(plan, stage, fault);
        if (fault instanceof SessionObservationDelayed || (fault instanceof PlanRequestRejected && fault.message === 'OWNED_WORK_ACTIVE')) continue;
        this.recordDispatchFailure(plan, stage, fault);
        await this.persistDispatch(plan);
        this.wake();
        return;
      }
      stage.attempt ??= newAttempt(randomUUID(), stage.instructions, stage.sessionId);
      stage.executionState = 'submitting';
      await this.persistDispatch(plan);
      try {
        if (!present) await this.executor.create(stage.sessionId, plan.cwd, stage.title);
        const mode = await this.executor.submit(stage.sessionId, stage.attempt.requestId, stagePrompt(plan, stage), plan.cwd);
        // 派发那一刻会话的实际沙箱模式属于这次尝试，返回里据此与阶段声明对照；宿主没有返回就保持未知。
        if (mode) stage.workspaceCheck = { ...stage.workspaceCheck, checkedAt: now(), mode };
        this.journal.record('INFO', 'stage.submitted', { plan_id: plan.id, stage_id: stage.id, session_id: stage.sessionId, request_id: stage.attempt.requestId });
        stage.executionState = 'running';
      } catch (fault) { this.recordDispatchFailure(plan, stage, fault); }
      await this.persistDispatch(plan);
      this.wake();
      return;
    }
  }

  async reconcilePending() {
    const plans = this.store.unfinishedPlans();
    const pending = plans.flatMap(plan => plan.stages
      .filter(stage => reconciled.has(stage.executionState))
      .map(stage => ({ plan, stage, observation: this.observations.read(stage.sessionId, stage.cursor).then(
        snapshot => ({ snapshot }), failure => ({ failure })) })));
    // 计数覆盖排队阶段：派发前的读取延迟也在这里累计。
    this.observations.retainDelays(new Set(plans.flatMap(plan => plan.stages.map(stage => stage.id))));
    // 宿主读操作独立进行，状态仍在同一队列中按序提交。
    for (const { plan, stage, observation } of pending) {
      const observed = await observation;
      // 等读取期间宿主可能已断开：此后读到的失败不是会话的事实，本轮不再对任何阶段下结论。
      if (!this.compatible) return;
      if (this.observations.deferred(plan, stage, observed.failure)) continue;
      await this.reconcile(plan, stage, observed);
    }
    // 对账和紧随其后的派发同属一次串行操作。修改已反映在这些计划上，不跨轮缓存。
    return plans;
  }

  async reconcile(plan, stage, observed) {
    const entered = structuredClone(stage);
    const before = JSON.stringify({ ...stage, cursor: undefined });
    const previousCursor = stage.cursor;
    const previousEnd = stage.attempt?.endSeq;
    const savedExecution = stage.executionState;
    let reconciliationFailure;
    let workSettled = false;
    const { snapshot } = observed;
    // 这一轮无法对账时如何记录阶段。
    // 读不到会话不是新事实：待审阶段保持待审，只在备注说明，审核入口会重新观察会话；降为需要关注会丢掉
    // “会话加载时已确认完成”这一点，Desktop 重启后读取恢复时就再也回不到待审。
    // 其他失败（事件折算失败、推出的记录存不进库）每轮都会重复：取消中的阶段若宿主已确认会话与归属工作都停止，
    // 停止请求已经生效，照常结束为已取消，否则计划永远无法结束。
    const cannotReconcile = error => {
      reconciliationFailure = error;
      this.noteEventShape(error);
      const readFailedAwaitingReview = error === observed.failure && savedExecution === 'awaiting_review';
      const stoppedDespiteFailure = error !== observed.failure && savedExecution === 'cancel_requested' && workSettled;
      if (stoppedDespiteFailure) stage.executionState = 'cancelled';
      else if (!readFailedAwaitingReview && savedExecution !== 'cancel_requested') stage.executionState = 'needs_attention';
      stage.note = (stoppedDespiteFailure ? 'Cancellation observed after owned work settled; ' : 'Cannot reconcile session: ') + error.message;
    };
    try {
      if (observed.failure) throw observed.failure;
      workSettled = snapshot.exists && !ownedWorkActive(snapshot);
      if (snapshot.exists) {
        foldStage(stage, snapshot.events);
        stage.attempt.backgroundObserved ||= snapshot.backgroundObserved ?? snapshot.backgroundBusy;
      }
      Object.assign(stage, observedStageState(stage, snapshot));
    } catch (error) { cannotReconcile(error); }
    if (plan.contract && stage.attempt?.endReason && stage.attempt.endReason !== 'completed' && !stage.attempt.checkpoint && !executing.has(stage.executionState)) {
      // 只记录执行事实；文件改动由 Codex 检查，桥接不能生成未经核验的成果清单。
      stage.checkpoint = {
        summary: '执行中断：' + stage.attempt.endReason + '；等待 Codex 按任务范围检查后恢复',
        confirmedFacts: ['工作目录：' + plan.cwd, '阶段访问模式：' + stage.access, '终止原因：' + (stage.attempt.failure?.code ?? stage.attempt.endReason)],
        completedWork: [], ruledOut: [], remainingWork: ['由 Codex 按任务范围核对已有成果和副作用后继续原会话'],
        artifacts: [], evidenceItems: [], backgroundDisposition: workSettled ? '宿主已确认会话与归属作业停止' : '后台工作尚未确认停止，恢复前必须核查',
      };
      stage.attempt.checkpoint = structuredClone(stage.checkpoint);
    }
    // 推出的阶段记录存不进库时，只停这一个阶段：写库被拒会中断整轮对账，其余计划也跟着停住。
    // 丢弃本轮对它的全部改动（事件位置也不前移），按无法对账记录；下一轮得出同样的结论，不再写库。
    const checked = stageRecordSchema.safeParse(stage);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      for (const key of Object.keys(stage)) delete stage[key];
      Object.assign(stage, entered);
      cannotReconcile(new Error('STAGE_RECORD_INVALID: 推出的阶段记录不符合存储结构（' + issue.path.join('.') + ': ' + issue.message + '）；本轮改动已丢弃'));
    }
    if (JSON.stringify({ ...stage, cursor: undefined }) !== before) {
      await this.save(plan);
      if (stage.executionState === 'awaiting_review' && stage.attempt.endSeq !== previousEnd) {
        this.stateRevisions.set(plan.id, plan.revision);
        this.events.emit('changed', plan.id);
      }
      if (reconciliationFailure) this.journal.record('ERROR', 'stage.reconcile.failed', { plan_id: plan.id, stage_id: stage.id, session_id: stage.sessionId, fault: reconciliationFailure });
    } else if (stage.cursor !== previousCursor) this.store.commit(plan);
  }

  // 重排不能让已经持久化的回执失效。退役阶段只能命中已有请求，仍须由调用处核对指纹。
  stageForReceipt(plan, { stageId, requestId }) {
    const retired = plan.retiredStages?.find(stage => stage.id === stageId);
    if (retired?.receipts.some(receipt => receipt.requestId === requestId)) return retired;
    return this.findStage(plan, stageId);
  }

  followup(request) {
    return this.change(async () => {
      const plan = this.get(request.planId);
      const stage = this.stageForReceipt(plan, request);
      const bound = this.configuredSession(plan);
      if (bound && bound.sessionId !== stage.sessionId) throw new PlanRequestRejected('SESSION_BINDING_MISMATCH');
      const digest = fingerprint(request);
      const receipt = stage.receipts.find(receipt => receipt.requestId === request.requestId);
      if (receipt) {
        if (receipt.fingerprint !== digest) throw new PlanRequestRejected('requestId already used with different instructions');
        return plan;
      }
      if (request.expectedRevision !== undefined && request.expectedRevision !== plan.revision) throw new PlanRequestRejected('Plan changed; read it again before continuing');
      if (!stageStates[stage.executionState].continuable) throw new PlanRequestRejected('Stage cannot accept follow-up in its current state');
      // 取消后会话可能已由另一个计划使用。这里只核实空闲，派发新尝试时再取会话末尾。
      const released = stage.executionState === 'cancelled';
      const snapshot = await this.observations.read(stage.sessionId, released ? this.store.latestSessionCursor(stage.sessionId) : stage.cursor);
      if (!snapshot.exists) throw new PlanRequestRejected('Original session is unavailable; restore it before continuing');
      if (!released) foldStage(stage, snapshot.events);
      if (ownedWorkActive(snapshot)) {
        throw new PlanRequestRejected('OWNED_WORK_ACTIVE: 当前会话或归属工作尚未确认停止 (' + busyDescription(snapshot) + ')');
      }
      const checkpoint = request.recovery?.checkpoint ?? request.checkpoint;
      if (checkpoint) validateEvidenceReferences(checkpoint.evidenceItems);
      stage.receipts.push({ requestId: request.requestId, fingerprint: digest });
      this.startNextAttempt(stage, { requestId: request.requestId, instructions: request.instructions, checkpoint });
      await this.save(plan);
      await this.dispatch();
      return this.get(plan.id);
    });
  }

  // 阶段评审：pass 放行下一阶段；revise 记下意见并在原会话开始下一次尝试。两者共用幂等、版本与成果复核。
  review(request) {
    return this.change(async () => {
      const plan = this.get(request.planId);
      const stage = this.stageForReceipt(plan, request);
      const digest = fingerprint(request);
      const receipt = stage.receipts.find(receipt => receipt.requestId === request.requestId);
      if (receipt) {
        if (receipt.fingerprint !== digest) throw new PlanRequestRejected('Review requestId conflict');
        return plan;
      }
      if (plan.revision !== request.expectedRevision) throw new PlanRequestRejected('Plan changed; read it again before reviewing');
      if (!stageStates[stage.executionState].reviewable) throw new PlanRequestRejected('Stage is not ready for review');
      await this.requireReviewSnapshot(stage);
      if (request.verdict === 'pass') this.validateStageReview(plan, request);
      else if (request.evidenceItems) validateEvidenceReferences(request.evidenceItems);
      stage.receipts.push({ requestId: request.requestId, fingerprint: digest });
      stage.reviews.push({ verdict: request.verdict, evidence: request.evidence, reviewedAt: now(), ...(request.evidenceItems ? { evidenceItems: request.evidenceItems } : {}),
        ...(request.verdict === 'pass' && request.changeReview ? { changeReview: request.changeReview } : {}) });
      if (request.verdict === 'pass') {
        // 评审证据在评审记录里；尝试上的这份副本是旧版本就有的返回字段，保留。
        if (request.evidenceItems) stage.attempt.evidenceItems = request.evidenceItems;
        if (request.checkpoint) stage.checkpoint = request.checkpoint;
        stage.reviewState = 'passed';
        stage.executionState = 'passed';
        // 待审期间读取故障留下的备注到此不再成立；通过后的阶段不可再改。
        stage.note = '';
      } else {
        this.startNextAttempt(stage, { requestId: request.requestId, instructions: 'Correct these review findings:\n' + request.evidence, checkpoint: request.checkpoint });
      }
      await this.save(plan);
      await this.dispatch();
      return this.get(plan.id);
    });
  }

  replan(request) {
    return this.change(async () => {
      const plan = this.get(request.planId);
      if (!plan.contract) throw new PlanRequestRejected('CONTRACT_REQUIRED: 旧计划不补造契约，请建立关联的新计划');
      const digest = fingerprint(request);
      const receipt = plan.receipts?.find(item => item.requestId === request.requestId);
      if (receipt) {
        if (receipt.fingerprint !== digest) throw new PlanRequestRejected('requestId already belongs to a different replan');
        return plan;
      }
      if (plan.revision !== request.expectedRevision) throw new PlanRequestRejected('Plan changed; read it again before replanning');
      if (this.judge(plan).completion === 'completed') throw new PlanRequestRejected('PLAN_COMPLETED: 已完成任务的新增目标需要关联的新计划');
      validateStageContract(plan.contract, request.stages, { addIssue: issue => { throw new PlanRequestRejected(issue.message); } });
      await this.requireSettled(plan.stages);
      const remaining = plan.stages.filter(stage => stage.reviewState !== 'passed');
      for (const stage of remaining) this.archiveAttempt(stage);
      plan.retiredStages ??= []; plan.retiredStages.push(...remaining);
      const binding = this.configuredSession(plan);
      plan.stages = [...plan.stages.filter(stage => stage.reviewState === 'passed'), ...request.stages.map(stage => newStage(stage, binding?.sessionId ?? randomUUID()))];
      plan.receipts ??= []; plan.receipts.push({ requestId: request.requestId, fingerprint: digest });
      plan.replans ??= []; plan.replans.push({ reason: request.reason, recordedAt: now(), retiredStageIds: remaining.map(stage => stage.id) });
      await this.save(plan); await this.dispatch();
      return this.get(plan.id);
    });
  }

  reviewPlan(request) {
    return this.change(async () => {
      const plan = this.get(request.planId);
      if (!plan.contract) throw new PlanRequestRejected('CONTRACT_REQUIRED: 旧计划只能标注旧版验收，不能补造完成证据');
      const digest = fingerprint(request);
      const receipt = plan.receipts?.find(item => item.requestId === request.requestId);
      if (receipt) {
        if (receipt.fingerprint !== digest) throw new PlanRequestRejected('requestId already belongs to a different task review');
        return this.status(plan.id);
      }
      if (plan.revision !== request.expectedRevision) throw new PlanRequestRejected('Plan changed; read it again before task review');
      if (request.verdict === 'pass' && !plan.stages.every(stage => stage.reviewState === 'passed')) throw new PlanRequestRejected('STAGES_INCOMPLETE: 必须先完成所有当前阶段的验收');
      await this.requireSettled([...plan.stages, ...(plan.retiredStages ?? [])]);
      const required = plan.contract.criteria.map(item => item.id).sort();
      const supplied = request.criteria.map(item => item.criterionId).sort();
      if (JSON.stringify(required) !== JSON.stringify(supplied)) throw new PlanRequestRejected('CRITERIA_MISMATCH: 必需完成条件不得遗漏、增加或重复');
      if (request.verdict === 'pass') {
        validateEvidenceReferences(request.evidenceItems);
        for (const criterion of request.criteria) {
          if (criterion.verdict !== 'pass' || !criterion.evidenceIds.length) throw new PlanRequestRejected('CRITERION_UNVERIFIED: 关键完成条件尚未通过');
          const proofs = criterion.evidenceIds.map(id => request.evidenceItems.find(proof => proof.id === id));
          if (proofs.some(proof => !proof)) throw new PlanRequestRejected('EVIDENCE_REFERENCE_MISSING: 完成条件引用了不存在的证据');
          if (!proofs.some(independentlyVerified) || proofs.some(proof => proof.kind === 'test' && proof.exitCode !== (proof.expectedExitCode ?? 0))) throw new PlanRequestRejected('INDEPENDENT_EVIDENCE_REQUIRED: 自述或尚未满足预期的测试不足以完成任务');
        }

      }
      const { planId, requestId, expectedRevision, ...review } = request;
      plan.taskReviews ??= []; plan.taskReviews.push({ ...review, reviewedAt: now(), stageFingerprint: finalReviewStamp(plan) });
      plan.receipts ??= []; plan.receipts.push({ requestId: request.requestId, fingerprint: digest });
      await this.save(plan);
      return this.status(plan.id);
    });
  }

  // 用户可能刚在待审会话中补充了内容，定时对账尚未执行。先收下仍归本次尝试的事件，
  // 遇到坏事件则保留最后能落库的位置，不能让已确认停止的阶段无法取消。
  captureBeforeRelease(plan, stage, snapshot) {
    if (!snapshot.events?.length) return;
    const candidate = { ...stage };
    try {
      foldStage(candidate, snapshot.events);
    } catch (fault) {
      this.journal.record('ERROR', 'stage.reconcile.failed', { plan_id: plan.id, stage_id: stage.id, session_id: stage.sessionId, fault });
    }
    if (stageRecordSchema.safeParse(candidate).success) Object.assign(stage, candidate);
    else this.journal.record('WARN', 'stage.cancel.invalid_record', { plan_id: plan.id, stage_id: stage.id, session_id: stage.sessionId });
  }

  cancel(request) {
    return this.change(async () => {
      const plan = this.get(request.planId);
      const stage = this.findStage(plan, request.stageId);
      // 先于任何分支比较：新尝试排队时会被直接取消、待审时会被放弃成果，同样不能由旧请求触发。
      if (request.attemptRequestId && !stage.attempt) throw new PlanRequestRejected('ATTEMPT_UNKNOWN: 该阶段还没有派发过尝试；不带 attemptRequestId 可直接取消排队阶段');
      if (request.attemptRequestId && stage.attempt.requestId !== request.attemptRequestId) {
        throw new PlanRequestRejected('ATTEMPT_SUPERSEDED: 要取消的尝试已被新的尝试取代；读取当前状态后再决定是否取消');
      }
      if (stage.executionState === 'cancelled') return plan;
      if (stage.executionState === 'queued') {
        stage.executionState = 'cancelled'; stage.note = 'Cancelled before dispatch';
      } else {
        if (abandonable.has(stage.executionState)) {
          const snapshot = await this.observations.read(stage.sessionId, stage.cursor);
          if (!snapshot.exists || !ownedWorkActive(snapshot)) {
            this.captureBeforeRelease(plan, stage, snapshot);
            stage.note = stage.executionState === 'awaiting_review' ? 'Abandoned at review; result not accepted' : 'Stopped stage explicitly abandoned after reconciliation';
            stage.executionState = 'cancelled';
            await this.save(plan); this.wake(); return plan;
          }
          if (stage.executionState === 'awaiting_review') throw new PlanRequestRejected('STAGE_SESSION_ACTIVE: 会话在完成后仍有活动（' + busyDescription(snapshot) + '），等对账后再放弃');
        }
        if (!stageStates[stage.executionState].stoppable) throw new PlanRequestRejected('Stage is not executing');
        // 已是 cancel_requested 时再次请求停止：上一次可能因读取延迟或宿主要求重新核对而没有发出。
        // 宿主对已停止的会话不做任何事，重复请求是安全的。
        if (stage.executionState !== 'cancel_requested') {
          stage.executionState = 'cancel_requested';
          await this.save(plan);
        }
        stage.note = '';
        try {
          const observed = await this.observations.read(stage.sessionId, stage.cursor);
          if (!observed.exists || observed.uncertainty) throw new PlanRequestRejected('CANCEL_SCOPE_UNKNOWN: 无法核实目标会话');
          // 折算失败时尝试停在上一条成功的事件，仍可据此请求停止；宿主自己会读事件核对停止范围。
          let foldFailure;
          try { foldStage(stage, observed.events); } catch (fault) { foldFailure = fault; }
          const cancellation = await this.executor.cancel(stage.sessionId, stage.attempt);
          if (foldFailure) stage.note = 'Cannot reconcile session: ' + foldFailure.message;
          if (cancellation?.withdrawn) {
            stage.executionState = 'cancelled';
            stage.note = 'Harness confirmed removal of the queued task input';
          }
        }
        catch (error) { this.noteEventShape(error); stage.note = 'Cancellation needs reconciliation: ' + error.message; }
      }
      await this.save(plan);
      this.wake();
      return plan;
    });
  }

  // 任何阶段仍在运行时整体拒绝取消，避免留下半取消状态。
  // expectedRevision 可选：带上时，读取之后计划又变过（例如返工开始了新的尝试）就拒绝，迟到的请求不会放弃新的工作。
  cancelPlan({ planId, expectedRevision }) {
    return this.change(async () => {
      const plan = this.get(planId);
      const open = plan.stages.filter(stage => stage.reviewState !== 'passed' && stage.executionState !== 'cancelled');
      if (!open.length) return this.get(planId);
      if (expectedRevision !== undefined && expectedRevision !== plan.revision) throw new PlanRequestRejected('Plan changed; read it again before cancelling');
      const active = open.find(stage => executing.has(stage.executionState));
      if (active) throw new PlanRequestRejected('PLAN_STAGE_ACTIVE: 阶段「' + active.title + '」仍在执行；先用 stage_cancel 停止并确认后再取消计划');
      for (const stage of open.filter(stage => abandonable.has(stage.executionState))) {
        const snapshot = await this.observations.read(stage.sessionId, stage.cursor);
        if (snapshot.exists && ownedWorkActive(snapshot)) {
          throw new PlanRequestRejected('PLAN_STAGE_ACTIVE: 阶段「' + stage.title + '」的会话仍有活动（' + busyDescription(snapshot) + '）；确认停止后再取消计划');
        }
        this.captureBeforeRelease(plan, stage, snapshot);
      }
      for (const stage of open) { stage.executionState = 'cancelled'; stage.note = 'Cancelled with the plan'; }
      await this.save(plan);
      this.journal.record('INFO', 'plan.cancelled', { plan_id: plan.id, revision: plan.revision });
      this.wake();
      return this.get(planId);
    });
  }

  // 等到 afterRevision 之后发生状态变化，或超时、断开。返回是否有状态变化。
  stateChangedSince(planId, afterRevision) {
    if (!this.stateRevisions.has(planId)) this.stateRevisions.set(planId, this.get(planId).revision);
    return this.stateRevisions.get(planId) > afterRevision;
  }

  async wait({ planId, afterRevision, timeoutSeconds }, signal) {
    const changedSince = () => this.stateChangedSince(planId, afterRevision);
    if (changedSince() || timeoutSeconds === 0) return changedSince();
    await new Promise(resolve => {
      const finish = () => { clearTimeout(timer); this.events.off('changed', changed); signal?.removeEventListener('abort', finish); resolve(); };
      const changed = id => { if (!id || id === planId) finish(); };
      const timer = setTimeout(finish, timeoutSeconds * 1000);
      this.events.on('changed', changed);
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted || changedSince() || this.closed) finish();
    });
    return changedSince();
  }

  async close() {
    this.closed = true;
    this.events.emit('changed');
    await this.pending;
  }
}

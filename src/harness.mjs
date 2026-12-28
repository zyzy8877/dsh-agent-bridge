import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { PlanRequestRejected, SessionObservationDelayed } from './errors.mjs';
import { hostMethod } from './host-contract.mjs';
import { attemptFootprint } from './host-events.mjs';

// 宿主适配器：桥接对 DSH 会话相关服务的调用都在本文件，用到的服务与成员登记在 host-contract.mjs。
// 宿主改名或改签名时只改这里；接口缺失时抛出明确错误码，不回退到猜测的行为。
// 访问宿主服务一律写成 ctx.<服务>.<成员>，不另起别名：单元测试据此核对每一处访问都已登记。

const quietSignal = () => new AbortController().signal;
// 超过这个时长算一次慢读取。队列对单次会话读取只等 2 秒，500 毫秒足以提前看出趋势。
const slowStepMs = 500;
const childCheckRetryMs = 2000;
const elapsed = since => Math.round(performance.now() - since);
// 后台作业还没有收敛：在跑，或已请求停止但尚未停下。
// 宿主把前台命令也登记为作业（attached），转入后台前不算后台工作；宿主自己的作业列表与作业工具同样跳过它们。
const jobActive = job => !job.attached && ['running', 'stopping'].includes(job.status);

// 收件箱里是否有还会被执行的输入。宿主把后台作业的结束通知放进 next-step 时不唤醒会话：执行中的会话会在下一步读走它，
// 已停止的会话则一直留着，直到下次有人发消息。把这种残留算作待处理，取消就永远等不到停止。
// 会唤醒会话的通知进 next-turn，照常计入；来源认不出的条目也计入，宁可多等。投递规则由 native-policy.mjs 对着真实宿主核对。
const pendingInputIn = inbox => Boolean(inbox && (inbox['next-turn'].length
  || inbox['next-step'].some(message => message.source?.kind !== 'tool-jobs')));

// 冷启动时由会话控制器恢复 Agent。控制器内部的 agents 是私有实现。
async function resolveSessionAgent(ctx, sessionId) {
  const resolved = await ctx.sessionController.resolveAgent(sessionId);
  if (resolved?.error) throw resolved.error;
  return resolved?.agent ?? ctx.agents.get(sessionId);
}

// 等待整棵活动子代理树。接口缺失时抛出明确错误，由调用方计入观察失败。
function waitForDescendantWork(subagents, agent) {
  if (typeof subagents.waitForTreeWork !== 'function') throw new Error('CODEX_SUBAGENT_WAIT_UNAVAILABLE: 宿主子任务等待接口不可用');
  return subagents.waitForTreeWork(agent);
}

// 派发时随提示报告的时区。宿主只接受 UTC 或“地区/城市”形式的名称，其他写法会让派发被拒，
// 所以本机时区不是这两种形式时不报告。
export function reportableTimeZone(zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return zone === 'UTC' || /^(?!Etc\/)[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(zone ?? '') ? zone : undefined;
}

// 宿主默认的沙箱策略：未指定会话时的模式与额外可写目录，供 harness_status 报告。服务未就绪时各项为空。
// 用插件自己的上下文查询：状态查询在宿主服务断开期间也要能回答。
export function defaultSandboxPolicy(ctx) {
  const policy = ctx.get('sandboxPolicy')?.resolve({});
  return { mode: policy?.mode ?? null, additionalWritableRoots: policy?.additionalWritableRoots ?? [] };
}

export class HarnessSessions {
  // workspaceRegistrations：工作区路径历史（workspace-registrations.mjs）。省略时不做首次使用检查，只用于测试。
  constructor(ctx, notify, workspaceRegistrations) {
    this.attachHost(ctx);
    this.notify = notify;
    this.workspaceRegistrations = workspaceRegistrations;
    this.runtimeErrors = new Map();
    // 会话读取分段耗时，只在内存里累计，由 harness_status 报告，重启清零。
    // 同一个会话的读取有时几十毫秒、有时一两秒，需要知道慢在宿主落盘、读取事件还是活动判定，再决定要不要改读取方式。
    this.readTimings = { since: new Date().toISOString(), reads: 0, slowReads: 0, maxFlushMs: 0, maxReadMs: 0,
      activityChecks: 0, slowActivityChecks: 0, maxActivityMs: 0, lastSlow: null };
  }

  attachHost(ctx) {
    this.ctx = ctx;
    // 重挂后会话序号可能不变，但旧宿主的等待结果已不能证明新宿主空闲。
    this.childChecks = new Map();
  }

  // 订阅宿主的活动通知，返回各订阅的撤销函数。会话有新事件或 Agent 状态变化时唤醒队列；
  // Agent 报错时把会话与错误交给 agentFailed，由它决定这个会话是否归桥接管。
  watchHost(ctx, agentFailed) {
    return [
      ctx.on('session/event', () => this.notify()),
      ctx.on('agent/status', () => this.notify()),
      ctx.on('agent/error', ({ agent, error }) => agentFailed(agent.id, error)),
    ];
  }

  // 宿主把这个错误声明为任意值，不一定是 Error。其他形状的值内容不可预期，不写进阶段备注。
  noteRuntimeError(sessionId, fault) {
    const described = typeof fault?.message === 'string' && fault.message ? fault.message
      : typeof fault === 'string' && fault ? fault : 'Agent failed without an error message';
    this.runtimeErrors.set(sessionId, described);
  }

  // 适配器自身的运行情况，供 harness_status 报告。
  selfReport() {
    return { workspaceHistoryAvailable: this.workspaceRegistrations?.loaded ?? false, sessionReadTimings: structuredClone(this.readTimings) };
  }

  // 宿主已登记的工作区目录，用于初始化工作区路径历史。
  // 工作区自己不记目录：它拥有一个环境，新会话从环境的主目录开始。
  registeredWorkspacePaths() {
    return this.ctx.workspaceRegistry.list().map(workspace => this.ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId));
  }

  async exists(sessionId) {
    return Boolean(this.ctx.sessions.get(sessionId) || await this.ctx.sessionPersistence.stat(sessionId));
  }

  // 读取会话此刻的沙箱模式，供返回里如实报告。模式是用户在 DSH 里设置的权限，桥接不比对、不拒绝、也不切换：
  // 会话是什么模式就按什么模式执行，越界由 DSH 的沙箱与审批处理。
  // 会话目录不符仍然拒绝：那是绑定关系被破坏，不是权限设置。
  sessionMode(session, cwd) {
    if (session.header.cwd !== cwd) throw new PlanRequestRejected('SESSION_BINDING_CWD: 会话目录与计划不符');
    return this.ctx.sandboxPolicy.resolve({ session }).mode;
  }

  async activity(bindings = []) {
    const checks = this.childChecks;
    // 状态查询在宿主服务就绪之前也会进来，取不到方法时如实报告无法核实。
    const listAgents = hostMethod(this.ctx, 'agents', 'list');
    const listJobs = hostMethod(this.ctx, 'jobs', 'list');
    if (!listAgents || !listJobs) return { verified: false };
    const agents = listAgents();
    const running = agents.filter(agent => agent.status === 'running');
    const jobs = [...new Map([...listJobs(), ...agents.flatMap(agent => listJobs(agent.id))].map(job => [job.id, job])).values()]
      .filter(jobActive);
    const boundSessions = await Promise.all(bindings.map(async ({ sessionId }) => {
      try {
        const work = await this.observeWork(sessionId);
        return { sessionId, state: !work.exists || work.uncertainty ? 'unknown' : work.running || work.backgroundBusy ? 'busy' : 'idle',
          busyReasons: work.busyReasons ?? ['session-missing'] };
      } catch {
        return { sessionId, state: 'unknown', busyReasons: ['observation-failed'] };
      }
    }));
    if (checks !== this.childChecks) return { verified: false };
    return { verified: true, runningSessions: running.map(agent => agent.id), activeJobs: jobs.map(job => ({ id: job.id, owner: job.owner, status: job.status })), boundSessions };
  }

  async createWorkspace(cwd, sourceGroup) {
    const existing = await this.ctx.workspaceRegistry.resolveByPath(cwd);
    const requestedTitle = 'codex-' + (sourceGroup ?? (basename(cwd) || 'root'));
    if (existing) { await this.workspaceRegistrations?.remember(cwd); return existing; }
    this.workspaceRegistrations?.assertFirstUse(cwd);
    const occupiedTitles = new Set(this.ctx.workspaceRegistry.list().map(workspace => workspace.title));
    let title = requestedTitle;
    if (occupiedTitles.has(title)) title += ' · ' + (basename(cwd) || 'root');
    if (occupiedTitles.has(title)) title += ' (' + createHash('sha256').update(cwd).digest('hex').slice(0, 8) + ')';
    const created = await this.ctx.workspaceRegistry.create(cwd, title);
    await this.workspaceRegistrations?.remember(cwd);
    return created;
  }

  async workspaceAssociation(plan) {
    const stage = plan.stages.find(candidate => candidate.reviewState !== 'passed' && candidate.executionState !== 'cancelled');
    const sessionId = stage?.sessionId ?? plan.stages.at(-1)?.sessionId;
    // 会话属于给它记账的那个工作区，与目录无关；同一个目录可以有多个工作区，按目录找到的不一定是它所在的那个。
    const attached = this.ctx.workspaceRegistry.resolveBySession(sessionId);
    const workspace = attached ?? await this.ctx.workspaceRegistry.resolveByPath(plan.cwd);
    const archived = new Set(this.ctx.workspaceRegistry.archivedSessionIds ?? []).has(sessionId);
    return { state: archived ? 'archived' : attached ? 'registered' : workspace ? 'detached' : 'unregistered',
      ...(workspace ? { workspaceId: workspace.id, title: workspace.title } : {}), sourceGroup: plan.sourceGroup ?? null };
  }

  async prepareExisting(sessionId, cwd) {
    if (!await this.exists(sessionId)) throw new PlanRequestRejected('SESSION_MISSING: 不自动创建绑定会话');
    if (new Set(this.ctx.workspaceRegistry?.archivedSessionIds ?? []).has(sessionId)) throw new PlanRequestRejected('SESSION_ARCHIVED: 请先在 DSH 恢复原会话');
    await resolveSessionAgent(this.ctx, sessionId);
    const session = this.ctx.sessions.get(sessionId);
    if (!session || session.header.cwd !== cwd) throw new PlanRequestRejected('SESSION_BINDING_CWD: 原会话无法恢复或目录不符');
    if (this.ctx.agents.get(sessionId)?.status === 'running') throw new PlanRequestRejected('OWNED_WORK_ACTIVE');
  }

  async create(sessionId, cwd, title, projectName) {
    const workspace = await this.createWorkspace(cwd, projectName);
    const created = await this.ctx.sessionController.create({ sessionId, workspaceId: workspace.id });
    if (created.sessionId !== sessionId) throw new Error('Harness returned a different session identity; dispatch stopped');
    const session = this.ctx.sessions.get(sessionId);
    if (session.header.cwd !== cwd) throw new PlanRequestRejected('CODEX_WORKSPACE_MISMATCH: 新会话实际目录与提交目录不同');
    await this.ctx.sessions.flush(session);
    await this.ctx.sessionController.rename({ sessionId, title });
  }

  // 返回派发那一刻会话的沙箱模式。预检与派发之间、两次续跑之间用户都可能在 DSH 里改过模式，所以每次派发都重新读取。
  async submit(sessionId, requestId, text, cwd) {
    const agent = this.ctx.agents.get(sessionId) ?? await resolveSessionAgent(this.ctx, sessionId);
    const session = agent?.session ?? this.ctx.sessions.get(sessionId);
    if (!session) throw new PlanRequestRejected('SESSION_MISSING: 无法读取待派发会话');
    if (session.header.cwd !== cwd) throw new PlanRequestRejected('SESSION_BINDING_CWD: 派发时会话目录不匹配');
    const mode = this.sessionMode(session, cwd);
    this.runtimeErrors.delete(sessionId);
    const zone = reportableTimeZone();
    await this.ctx.sessionController.prompt({
      sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }], ...(zone ? { clientTimeZone: zone } : {}),
    }, AbortSignal.timeout(10_000));
    await this.ctx.sessions.flush(this.ctx.sessions.get(sessionId));
    return mode;
  }

  async read(sessionId, afterSeq, length) {
    const started = performance.now();
    const live = this.ctx.sessions.get(sessionId);
    if (live) await this.ctx.sessions.flush(live);
    const flushMs = elapsed(started);
    const reading = performance.now();
    const reader = await this.ctx.sessionPersistence.open(sessionId, 'read');
    try {
      // 宿主第二个参数是条数。对账和取消不传上限，仍读到会话末尾。
      const events = (await reader.read(afterSeq + 1, length)).events;
      const readMs = elapsed(reading);
      const timings = this.readTimings;
      timings.reads += 1;
      timings.maxFlushMs = Math.max(timings.maxFlushMs, flushMs);
      timings.maxReadMs = Math.max(timings.maxReadMs, readMs);
      if (flushMs + readMs > slowStepMs) {
        timings.slowReads += 1;
        timings.lastSlow = { at: new Date().toISOString(), step: 'read', flushMs, readMs, fromStart: afterSeq < 0, eventCount: events.length };
      }
      return events;
    }
    finally { await reader.close(); }
  }

  childrenPending(agent) {
    const subagents = agent.ctx.get('subagents');
    if (!subagents) return false;
    const key = agent.id;
    const previous = this.childChecks.get(key);
    if (previous?.seq === agent.session.seq && (!previous.failure || Date.now() < previous.retryAt)) return !previous.settled;
    const checkpoint = { seq: agent.session.seq, settled: false, failure: null };
    this.childChecks.set(key, checkpoint);
    // 放在异步边界内调用，接口缺失或同步异常也会被捕获，避免留下永不结束的检查点。
    Promise.resolve().then(() => waitForDescendantWork(subagents, agent)).then(() => {
      checkpoint.settled = true;
      if (this.childChecks.get(key) === checkpoint) this.notify();
    }, error => {
      checkpoint.settled = true;
      checkpoint.failure = error?.message || 'Child work check failed';
      // 失败本身也会唤醒队列，限频到下次对账再试，避免反复唤醒。
      checkpoint.retryAt = Date.now() + childCheckRetryMs;
      if (this.childChecks.get(key) === checkpoint) this.notify();
    });
    return true;
  }

  // 会话一有新事件就重新发起子代理检查，检查是异步的，首次询问必然“还在查”。宿主在没有子任务时
  // 只经过微任务就给出结果，所以让出一个事件循环节拍再问一次：没有子任务时直接按空闲处理，
  // 避免每次完成都先报一次“后台有活动”再改回来；真有子任务在跑时仍报告检查中。
  async descendantCheckPending(agent) {
    if (!this.childrenPending(agent)) return false;
    const checks = this.childChecks;
    await new Promise(resolve => setImmediate(resolve));
    if (checks !== this.childChecks) return true;
    return this.childrenPending(agent);
  }

  async descendants(sessionId) {
    const children = [];
    const visited = new Set([sessionId]);
    const pending = [sessionId];
    while (pending.length) {
      const parentId = pending.shift();
      const projection = await this.ctx.sessionController.projections({ sessionId: parentId }, quietSignal());
      if (!projection || projection.kind === 'migration-required') throw new Error('Descendant history cannot be inspected');
      for (const child of projection.values.subagentCatalog ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        children.push({ id: child.id, mode: child.mode });
        if (child.mode !== 'external') pending.push(child.id);
      }
    }
    return children;
  }

  async observe(sessionId, afterSeq) {
    if (!await this.exists(sessionId)) return { exists: false };
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = this.ctx.sessions.get(sessionId)?.seq;
      const events = await this.read(sessionId, afterSeq);
      const checking = performance.now();
      const work = await this.observeWork(sessionId);
      this.noteActivityTiming(elapsed(checking));
      if (before === this.ctx.sessions.get(sessionId)?.seq) return { ...work, events };
    }
    // 两次读取中会话都在追加事件，不能用读到的结果通过审核或确认空闲。按读取延迟处理，由对账下一轮再读。
    throw new SessionObservationDelayed('SESSION_OBSERVATION_CHANGED');
  }

  noteActivityTiming(activityMs) {
    const timings = this.readTimings;
    timings.activityChecks += 1;
    timings.maxActivityMs = Math.max(timings.maxActivityMs, activityMs);
    if (activityMs > slowStepMs) {
      timings.slowActivityChecks += 1;
      timings.lastSlow = { at: new Date().toISOString(), step: 'activity', activityMs };
    }
  }

  // 状态与派发共用活动判定；状态查询不读取会话事件历史。
  async observeWork(sessionId) {
    const checks = this.childChecks;
    if (!await this.exists(sessionId)) return { exists: false, busyReasons: ['session-missing'] };
    const agent = this.ctx.agents.get(sessionId);
    const descendants = await this.descendants(sessionId);
    if (checks !== this.childChecks) throw new SessionObservationDelayed('SESSION_OBSERVATION_CHANGED');
    const owners = [sessionId, ...descendants.filter(child => child.mode !== 'external').map(child => child.id)];
    const jobs = owners.flatMap(owner => this.ctx.jobs.list(owner).filter(job => job.owner === owner && !job.attached));
    const busyReasons = [];
    if (agent?.status === 'running') busyReasons.push('model');
    if (jobs.some(jobActive)) busyReasons.push('job');
    if (owners.slice(1).some(owner => this.ctx.agents.get(owner)?.status === 'running')) busyReasons.push('descendant-running');
    const checking = agent && agent.status !== 'running' && await this.descendantCheckPending(agent);
    const projections = await this.ctx.sessionController.projections({ sessionId }, quietSignal());
    // 读不到投影时不能当作“收件箱为空”，否则会把有待处理消息的会话判成空闲。
    if (checks !== this.childChecks || !projections || projections.kind === 'migration-required') throw new SessionObservationDelayed('SESSION_OBSERVATION_CHANGED');
    // 读取收件箱时其他观察可能已启动重试，必须同时使用同一份检查的等待状态与失败原因。
    const checkpoint = checks.get(sessionId);
    if (checking || checkpoint?.settled === false) busyReasons.push('descendant-check');
    const backgroundBusy = busyReasons.some(reason => reason !== 'model');
    const pendingInput = pendingInputIn(projections?.values?.inbox);
    const waitingInput = Boolean(projections?.values?.userQuestions?.active?.some(question => question.state === 'open'));
    if (pendingInput) busyReasons.push('inbox');
    const uncertainty = descendants.some(child => child.mode === 'unknown') || (descendants.some(child => child.mode === 'external') && !agent?.ctx.get('subagents'))
      ? 'Some descendant sessions could not be inspected' : checkpoint?.failure;
    if (uncertainty) busyReasons.push('observation-failed');
    return {
      exists: true, live: Boolean(agent), running: agent?.status === 'running' || pendingInput,
      backgroundBusy, backgroundObserved: jobs.length > 0 || descendants.length > 0, waitingInput, busyReasons, uncertainty,
      runtimeError: this.runtimeErrors.get(sessionId),
    };
  }

  async cancel(sessionId, attempt) {
    const root = this.ctx.agents.get(sessionId);
    const sequence = root?.session.seq;
    if (attempt.promptSeq < 0) {
      const item = [...(root?.inbox?.nextTurn ?? []), ...(root?.inbox?.nextStep ?? [])]
        .find(message => message.source?.kind === 'user' && message.source.rpcId === attempt.requestId);
      if (!item) throw new PlanRequestRejected('CANCEL_SCOPE_UNKNOWN: 原请求尚未确认，请在 DSH 检查收件箱');
      // 宿主按消息 ID 只移除这一项，若已开始执行会拒绝撤回。
      await this.ctx.sessionController.updateQueue({ sessionId, itemId: item.id, action: { kind: 'remove' } });
      return { withdrawn: true };
    }
    const events = await this.read(sessionId, attempt.promptSeq - 1);
    const descendants = await this.descendants(sessionId);
    const footprint = attemptFootprint(events, sessionId, attempt.currentTurn);
    // 缺字段的事件无法据以归属工作：对应的工作不会被请求停止，点名报告出来。
    const unresolved = footprint.malformed.map(issue =>
      '宿主事件 ' + issue.type + ' 缺少字段 ' + issue.fields.join(', ') + '（EVENT_SHAPE_CHANGED，seq ' + issue.seq + '）');
    const stopOwnedWork = (description, stop) => {
      try { stop(); } catch (fault) { unresolved.push(description + '（' + fault.message + '）'); }
    };
    const subagents = root?.ctx.get('subagents');
    // 宿主中断以会话为单位。核对事件边界后同步请求停止，避免误停核对后开始的下一轮。
    if (this.ctx.agents.get(sessionId) !== root || root?.session.seq !== sequence) {
      throw new PlanRequestRejected('CANCEL_SCOPE_UNKNOWN: 会话刚发生变化，请重新核对后取消');
    }
    if (root?.status === 'running') {
      if (footprint.turnPassed) unresolved.push('当前会话轮次');
      else stopOwnedWork('当前轮次', () => this.ctx.sessionController.cancel({ sessionId }));
    }
    for (const job of this.ctx.jobs.list(sessionId).filter(job => job.owner === sessionId && jobActive(job))) {
      if (!footprint.jobsStarted.has(job.id)) unresolved.push('后台作业 ' + job.id);
      else stopOwnedWork('后台作业 ' + job.id, () => this.ctx.jobs.kill(job.id, sessionId, 'Cancelled by Codex bridge task owner'));
    }
    for (const child of descendants) {
      const live = this.ctx.agents.get(child.id);
      const activeJobs = this.ctx.jobs.list(child.id).filter(job => job.owner === child.id && jobActive(job));
      if (!live || live.status !== 'running') {
        if (!activeJobs.length && ['one-shot', 'continuable'].includes(child.mode)) continue;
        // 外部子任务桥接看不到也停不了。会话历史上有过、但不是本次尝试建的，不该让之后每次取消都报未确认。
        if (!activeJobs.length && child.mode === 'external' && !footprint.childrenCreated.has(child.id)) continue;
      }
      if (child.mode !== 'one-shot' || !footprint.childrenCreated.has(child.id) || (live?.status === 'running' && typeof subagents?.interruptByUser !== 'function')) {
        unresolved.push('子任务 ' + child.id);
        continue;
      }
      if (live?.status === 'running') stopOwnedWork('子任务 ' + child.id, () => subagents.interruptByUser(child.id));
      for (const job of activeJobs) stopOwnedWork('子任务作业 ' + job.id, () => this.ctx.jobs.kill(job.id, child.id, 'Cancelled by Codex bridge task owner'));
    }
    if (!unresolved.length) return;
    const rejection = new PlanRequestRejected('CANCEL_SCOPE_UNKNOWN: 以下工作未确认停止，请在 DSH 核查：' + unresolved.join('、'));
    // 带上缺字段的事件，队列据此在 harness_status 报告宿主事件结构的变化。
    const [shapeIssue] = footprint.malformed;
    if (shapeIssue) rejection.eventShape = { type: shapeIssue.type, fields: shapeIssue.fields };
    throw rejection;
  }
}

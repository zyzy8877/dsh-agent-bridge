import { SessionObservationDelayed } from './errors.mjs';

// 单次会话读取最多等这么久。逾时不代表会话空闲，按读取延迟处理。
const readTimeoutMs = 2_000;
// 同一阶段连续这么多轮读取延迟才交给原有失败路径。按 2 秒一轮，持续约 6 秒的读取故障仍会上报。
const observationDelayLimit = 3;
const observationDelayReasons = { SESSION_OBSERVATION_TIMEOUT: 'timeout', SESSION_OBSERVATION_STALE: 'stale-cursor', SESSION_OBSERVATION_CHANGED: 'session-changing' };

// 会话读取的去重、逾时与延迟记账。读取本身由执行器完成；这里保证同一会话同时只有一个读取在途、单次等待有上限，
// 并把连续的读取延迟按“一段”记账，决定何时交给失败路径。与计划规则无关，状态只在内存里：重启后从零计，最多晚一轮上报。
export class SessionObservations {
  constructor(executor, journal) {
    this.executor = executor;
    this.journal = journal;
    // 各会话在途的读取。
    this.inFlight = new Map();
    // 各阶段连续读取延迟的次数，读取成功即清零。
    this.delays = new Map();
  }

  async read(sessionId, cursor) {
    // 同一会话若有未返回的读取，不反复堆积宿主请求。逾时和迟到的旧游标都不可当作空闲证据。
    let observation = this.inFlight.get(sessionId);
    if (!observation) {
      const pending = Promise.resolve().then(() => this.executor.observe(sessionId, cursor));
      observation = { cursor, pending };
      this.inFlight.set(sessionId, observation);
      // 只删自己登记的那一项：宿主断开时表已清空，重新挂接后同一会话可能已有新的读取。
      const registered = observation;
      const release = () => { if (this.inFlight.get(sessionId) === registered) this.inFlight.delete(sessionId); };
      pending.then(release, release);
    }
    let timer;
    try {
      const snapshot = await Promise.race([observation.pending, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new SessionObservationDelayed('SESSION_OBSERVATION_TIMEOUT')), readTimeoutMs);
      })]);
      if (observation.cursor !== cursor) throw new SessionObservationDelayed('SESSION_OBSERVATION_STALE');
      return snapshot;
    } finally { clearTimeout(timer); }
  }

  // 返回 true 表示这次读取延迟尚未连续到上限，本轮不对该阶段下结论，留给下一轮核对。
  // 其他失败或读取成功都清零计数。
  // 日志按“一段延迟”记：短暂延迟恢复时记一条 INFO；到上限交给失败路径时记一条 WARN，恢复时再记一条 INFO。
  // 宿主在工具作业启动时经常卡 2 秒以上，逐次记 WARN 会让告警级别失去意义。
  deferred(plan, stage, failure) {
    let episode = this.delays.get(stage.id);
    const fields = () => ({ plan_id: plan.id, stage_id: stage.id, session_id: stage.sessionId, failure_count: episode.count,
      duration_ms: Date.now() - episode.since, reason: episode.reason });
    if (!(failure instanceof SessionObservationDelayed)) {
      if (episode && !failure) this.journal.record('INFO', 'stage.observation.delayed', fields());
      this.delays.delete(stage.id);
      return false;
    }
    if (!episode) { episode = { count: 0, since: Date.now() }; this.delays.set(stage.id, episode); }
    episode.count += 1;
    episode.reason = observationDelayReasons[failure.message] ?? 'timeout';
    if (episode.count === observationDelayLimit) this.journal.record('WARN', 'stage.observation.delayed', fields());
    return episode.count < observationDelayLimit;
  }

  // 只保留仍在未结束计划里的阶段的延迟记账。
  retainDelays(liveStageIds) {
    for (const stageId of this.delays.keys()) if (!liveStageIds.has(stageId)) this.delays.delete(stageId);
  }

  // 宿主服务断开后，旧上下文上没返回的读取不再作数：重新挂接后同一会话重新读，不撞上它而被判为读取延迟。
  abandonInFlight() {
    this.inFlight.clear();
  }
}

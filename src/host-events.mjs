import { classifyFailure } from './records.mjs';
import { foldedEventFields, cancelScopeEventFields } from './host-event-fields.mjs';

// 宿主会话事件的全部读取点：折算阶段进度、取消前核对停止范围、给 Codex 的事件摘要。
// 事件结构由宿主决定；其他模块只传递事件，除序号外不读它的字段。读取的事件与字段登记在 host-event-fields.mjs。

export class EventShapeChanged extends Error {
  name = 'EventShapeChanged';
  code = 'EVENT_SHAPE_CHANGED';
  constructor(type, fields, seq) {
    super('EVENT_SHAPE_CHANGED: 宿主会话事件 ' + type + ' 缺少字段 ' + fields.join(', ') + '（seq ' + seq + '）；已停在该事件，插件适配后从此处继续');
    this.eventShape = { type, fields };
  }
}

function missingEventFields(requiredFields, event) {
  return (requiredFields[event.type] ?? []).filter(path => path.split('.').reduce((value, key) => value?.[key], event.data) == null);
}

// 逐条折算会话事件。每条事件先在尝试的副本上折算，整条成功后才替换尝试并推进位置：
// 折算中途出错时尝试与位置都停在上一条事件，下一轮从出错的事件重新开始，不会跳过它或留下半条结果。
export function foldStage(stage, events) {
  for (const event of events) {
    if (event.seq <= stage.cursor) continue;
    if (event.seq !== stage.cursor + 1) throw new Error('Session event gap at sequence ' + event.seq);
    const missing = missingEventFields(foldedEventFields, event);
    if (missing.length) throw new EventShapeChanged(event.type, missing, event.seq);
    if (stage.attempt) {
      try { stage.attempt = foldEvent(stage.attempt, event); }
      catch (fault) {
        throw new Error('EVENT_FOLD_FAILED: 宿主会话事件 ' + event.type + '（seq ' + event.seq + '）无法折算：' + fault.message + '；已停在该事件', { cause: fault });
      }
    }
    stage.cursor = event.seq;
  }
}

// 返回折算后的新尝试，不修改传入的尝试：嵌套的数组与用量也换成新值。键的增删顺序与原地修改时一致，
// 审核前的复核按序列化结果比较尝试是否变化。
function foldEvent(previous, event) {
  const attempt = { ...previous };
  if (event.type === 'turn/start') {
    attempt.currentTurn = event.data.turn;
    if (attempt.promptSeq >= 0) {
      attempt.endReason = null;
      delete attempt.failure;
      delete attempt.endedAt;
      attempt.finalText = '';
    } else {
      // 提示还没被接收时，这之前的轮次都不是本次尝试的；宿主先写 step/start 再写 user/message，所以步数从轮次开始处重新数。
      attempt.steps = 0;
    }
  }
  if (event.type === 'user/message' && event.data.source?.rpcId === attempt.requestId) {
    attempt.promptSeq = event.seq;
    // 宿主在 user/message 之前就写了 turn/start，所以上面的“新一轮清除失败”清不到派发那一刻记下的失败
    // （例如发送逾时但宿主其实收下了）。提示既已持久接收，那条失败不再成立；本轮真实的终止失败另有 turn/end。
    // 接收之前记下的结束也都属于别的轮次（同一会话里先跑完的其他消息）：留着会让按尝试读事件的上界早于提示，
    // 本轮异常中断时还会被当成已正常结束。
    attempt.endReason = null; attempt.endSeq = -1;
    delete attempt.endedAt;
    delete attempt.failure;
  }
  if (event.type === 'step/start' && attempt.currentTurn === event.data.turn) attempt.steps = (attempt.steps ?? 0) + 1;
  // 参数校验可能在 user/message 持久化前失败；保留该轮真实终止原因，避免误报为未知接收状态。
  if (event.type === 'turn/end' && attempt.currentTurn === event.data.turn) {
    const endedAt = new Date(event.time).toISOString();
    attempt.endReason = event.data.reason.kind; attempt.endSeq = event.seq;
    attempt.endedAt = endedAt;
    const error = event.data.reason.error;
    if (attempt.endReason === 'completed') delete attempt.failure;
    else attempt.failure = classifyFailure(error?.code ?? attempt.endReason, error?.message ?? '');
    attempt.pendingApprovals = []; attempt.pendingQuestions = [];
  }
  if (attempt.promptSeq < 0) return attempt;
  if (event.type === 'request/header') {
    const config = event.data.header.config;
    attempt.observedRoute = { provider: config.provider, model: config.model, ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) };
  }
  if (event.type === 'assistant/message') {
    const messageText = event.data.message.content
      .filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (messageText) attempt.finalText = messageText.slice(-48000);
    const usage = event.data.usage;
    if (usage) {
      const total = attempt.usage ?? { input: 0, output: 0, cacheRead: 0 };
      attempt.usage = { input: total.input + (usage.inputTokens ?? 0), output: total.output + (usage.outputTokens ?? 0), cacheRead: total.cacheRead + (usage.cacheReadTokens ?? 0) };
    }
  }
  if (event.type === 'tool/call') attempt.toolObserved = true;
  if (event.type === 'tool/call') attempt.toolCalls = (attempt.toolCalls ?? 0) + 1;
  if (event.type === 'approval/asked') attempt.pendingApprovals = [...attempt.pendingApprovals, event.data.id];
  if (event.type === 'approval/decided') attempt.pendingApprovals = attempt.pendingApprovals.filter(id => id !== event.data.id);
  return attempt;
}

// 取消前核对停止范围：从本次尝试的提示起读到的事件里，找出它建的子任务、它的工具调用起的后台作业，
// 以及会话是否已经离开这一轮（本轮已结束，或之后又开始了别的轮次）。
// 宿主的中断以会话为单位，只有能归到本次尝试的工作才请宿主停止，其余由调用方报告为未确认。
// 缺字段的事件列在 malformed 里：它们照常参与下面的判断，结果只会偏向“不归本次尝试”，不会误停别的工作。
export function attemptFootprint(events, sessionId, currentTurn) {
  const malformed = events.flatMap(event => {
    const fields = missingEventFields(cancelScopeEventFields, event);
    return fields.length ? [{ type: event.type, fields, seq: event.seq }] : [];
  });
  const childrenCreated = new Set();
  const toolCalls = new Set();
  const jobsStarted = new Set();
  let turnPassed = false;
  for (const event of events) {
    // 本次尝试到它最后一轮结束为止，或到更晚的轮次开始为止；之后的工作是别人的，不能算进停止范围。
    // 轮次号递增：同一次尝试里较早的轮次（后台作业完成后宿主自动续的轮）不是边界。读不出轮次号时按已越界处理，宁可少停。
    if ((event.type === 'turn/end' && event.data.turn === currentTurn) || (event.type === 'turn/start' && !(event.data.turn <= currentTurn))) turnPassed = true;
    if (turnPassed) continue;
    if (event.type === 'subagent/catalog') childrenCreated.add(event.data.childId);
    if (event.type === 'tool/call' && typeof event.data.callId === 'string') toolCalls.add(event.data.callId);
    if (event.type === 'job/registered' && event.data.owner === sessionId && toolCalls.has(event.data.toolCall?.rootCallId)) jobsStarted.add(event.data.jobId);
  }
  return { childrenCreated, jobsStarted, turnPassed, malformed };
}

export function summarizeEvent(event) {
  const summary = { seq: event.seq, eventType: event.type, time: event.time };
  // 摘要只给调用方看进度，这里的字段不参与状态判断：宿主改了某个字段时省略那一项，不让整页读取失败。
  const data = event.data ?? {};
  if (event.type === 'assistant/message' && Array.isArray(data.message?.content)) {
    summary.text = data.message.content.filter(part => part.type === 'text').map(part => part.text).join('\n').slice(-16000);
  }
  if (event.type === 'tool/call') summary.toolName = data.name;
  if (event.type === 'turn/end') summary.reason = data.reason?.kind;
  if (event.type === 'approval/asked') {
    summary.toolName = data.toolName;
    // 申请理由由 DSH 里的模型写，说明要提权做什么。Codex 据此告诉用户批的是什么、同类申请会不会再来。
    if (typeof data.reason === 'string') summary.reason = data.reason.slice(0, 500);
  }
  if (event.type === 'approval/decided') summary.outcome = data.outcome;
  return summary;
}

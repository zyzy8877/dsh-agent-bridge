// 桥接读取的宿主会话事件：事件名、字段（相对 event.data 的路径）与据以分支的取值，以及对照宿主结构定义的核对函数。
// 不依赖其他模块，随包发布：启动自检核对事件名（host-contract.mjs 的 inspectHostExports），读到事件时核对必需字段
// （host-events.mjs），适配测试与诊断脚本用 eventSchemaIssues 对着宿主发布的结构定义事先核对全部内容。
// 读取点都在 host-events.mjs；那里新增读取时在这里登记。

// 折算阶段进度时读取的事件及其必需字段。缺失时在推进事件位置之前报错，阶段停在该事件处，
// 插件适配后从同一位置继续，不会跳过它。
// user/message 的请求标识允许缺失（他人发的消息没有），无法区分改名与正常缺失，列在下面的 optionalEventFields。
export const foldedEventFields = {
  'turn/start': ['turn'],
  'user/message': [],
  'step/start': ['turn'],
  'turn/end': ['turn', 'reason.kind'],
  'request/header': ['header.config.provider', 'header.config.model'],
  'assistant/message': ['message.content'],
  'tool/call': [],
  'approval/asked': ['id'],
  'approval/decided': ['id'],
};

// 取消前核对停止范围时读取的事件：轮次边界、本次尝试的工具调用、它建的子任务、它的工具调用起的后台作业。
// 这里缺字段不阻止停止请求：能归到本次尝试的工作照常请宿主停止，缺字段的事件点名报告为未确认。
export const cancelScopeEventFields = {
  'turn/start': ['turn'],
  'turn/end': ['turn'],
  'tool/call': ['callId'],
  'subagent/catalog': ['childId'],
  'job/registered': ['owner', 'jobId'],
};

// 读到才用的字段：事件里没有时不报错，所以宿主改名只会让桥接悄悄丢信息（认不出自己派发的提示、
// 用量记为零、回复正文为空），运行时发现不了，只能对着结构定义事先核对。
export const optionalEventFields = {
  'user/message': ['source.rpcId'],
  'turn/end': ['reason.error.code', 'reason.error.message'],
  'request/header': ['header.config.reasoningEffort'],
  'assistant/message': ['message.content.type', 'message.content.text', 'usage.inputTokens', 'usage.outputTokens', 'usage.cacheReadTokens'],
  'tool/call': ['name'],
  'approval/asked': ['toolName', 'reason'],
  'approval/decided': ['outcome'],
  'job/registered': ['toolCall.rootCallId'],
};

// 桥接据以分支的取值。turn/end 的结束原因宿主另有 blocked、forked，桥接按一般失败处理，不单独分支。
export const expectedEventLiterals = {
  'turn/end': { 'reason.kind': ['completed', 'error', 'aborted', 'interrupted', 'max-tokens'] },
  'assistant/message': { 'message.content.type': ['text'] },
};

// 会话头里读取的字段：核对会话目录与计划、绑定是否一致。
export const consumedHeaderFields = ['cwd'];

export const consumedSessionEventTypes = [...new Set([...Object.keys(foldedEventFields), ...Object.keys(cancelScopeEventFields)])];

const requiredFieldsOf = type => [...new Set([...(foldedEventFields[type] ?? []), ...(cancelScopeEventFields[type] ?? [])])];

// 登记的全部事件字段，按 [事件名, 路径] 列出；诊断脚本用它报告核对了多少项。
export const consumedEventFields = consumedSessionEventTypes.flatMap(type =>
  [...new Set([...requiredFieldsOf(type), ...(optionalEventFields[type] ?? [])])].map(path => [type, path]));

// eventSchemaIssues 认识的结构定义格式版本。宿主换了格式时由调用方报告为未核对，而不是给出不可靠的结论。
export const supportedSchemaFormat = 2;

// 沿字段路径在结构定义里向下走：联合类型分头走每个成员，数组走元素类型。
// 每条分支返回一个结果：走到了哪个节点、途中是否经过可选属性；走不通的分支标为 missing。
function reachableNodes(schema, nodeKey, segments, optional = false) {
  const node = schema.nodes[nodeKey];
  if (!node) return [{ missing: true }];
  if (node.kind === 'union') return node.types.flatMap(member => reachableNodes(schema, member, segments, optional));
  if (node.kind === 'array') return reachableNodes(schema, node.element, segments, optional);
  if (!segments.length) return [{ node, optional }];
  const property = node.kind === 'object' ? node.properties.find(candidate => candidate.name === segments[0]) : undefined;
  if (!property) return [{ missing: true }];
  return reachableNodes(schema, property.type, segments.slice(1), optional || property.optional);
}

// 对着宿主随应用包发布的持久化结构定义（docs/persistence-schema.json 解析后的对象）核对上面登记的内容。
// 返回问题列表，空表示都能找到。必需字段要在事件的每种形态里都存在且不是可选；读到才用的字段只要某种形态里有。
export function eventSchemaIssues(schema) {
  const issues = [];
  const rootKey = root => root.digest.slice(0, 16);
  const header = schema.roots.find(root => root.kind === 'header' && root.key === 'SessionHeader');
  if (!header) issues.push('会话头不在结构定义里');
  else {
    for (const field of consumedHeaderFields) {
      if (reachableNodes(schema, rootKey(header), field.split('.')).every(branch => branch.missing)) issues.push('会话头的 ' + field + ' 不存在');
    }
  }
  for (const type of consumedSessionEventTypes) {
    const root = schema.roots.find(candidate => candidate.kind === 'event' && candidate.event === type);
    if (!root) { issues.push('事件 ' + type + ' 不在结构定义里'); continue; }
    const reach = path => reachableNodes(schema, rootKey(root), ['data', ...path.split('.')]);
    for (const path of requiredFieldsOf(type)) {
      const branches = reach(path);
      if (branches.every(branch => branch.missing)) issues.push(type + ' 的 ' + path + ' 不存在');
      else if (branches.some(branch => branch.missing)) issues.push(type + ' 的 ' + path + ' 只在部分形态里存在');
      else if (branches.some(branch => branch.optional)) issues.push(type + ' 的 ' + path + ' 变成了可选');
    }
    for (const path of optionalEventFields[type] ?? []) {
      if (reach(path).every(branch => branch.missing)) issues.push(type + ' 的 ' + path + ' 不存在');
    }
    for (const [path, expected] of Object.entries(expectedEventLiterals[type] ?? {})) {
      const branches = reach(path);
      // 路径本身找不到时上面已经报过，不再逐个取值重复报。
      if (branches.every(branch => branch.missing)) continue;
      const present = new Set(branches.filter(branch => branch.node?.kind === 'literal').map(branch => branch.node.value));
      for (const value of expected) {
        if (!present.has(value)) issues.push(type + ' 的 ' + path + ' 不再有取值 ' + value);
      }
    }
  }
  return issues;
}

import { independentlyVerified } from './evidence.mjs';

// 派发给 DSH 的完整提示词：固定的执行约定、阶段信息，以及本次尝试的任务（见 attemptInstructions）。
export function stagePrompt(plan, stage) {
  const instructions = attemptInstructions(plan, stage);
  return [
    '完成本阶段约定的成果，保持原始目标和已授权范围。工具、文件沙箱与审批遵循 DSH 会话设置。',
    '文件变更和业务验收由 Codex 按任务范围核查；桥接不做全目录扫描，也不自动验证文件证据。',
    'Stage: ' + stage.title,
    // 只读阶段不再由桥接强制：会话可写时，只读只靠这句约定，必须说清楚。
    'Access: ' + (stage.access ?? 'DSH session policy') + (stage.access === 'read-only' ? '（本阶段约定只读：即使会话允许写入，也不要创建、修改或删除文件）' : ''),
    ...(stage.writePaths ? ['Planned writes: ' + stage.writePaths.join(', ')] : []),
    'Task:\n' + instructions,
    'Acceptance criteria:\n' + stage.acceptance,
    '验证方法和次数应覆盖实际风险；调查结论、复现测试、补丁均可作为阶段成果。遵守任务授权范围。验收标准尚未全部满足、又没有自己解决不了的阻碍时，继续工作，不要以进展汇报结束本轮。遇到阻碍时说明原因、已完成工作、证据和建议下一步，不把未验证内容报告为完成。最终由 Codex 独立验收。',
    '命令验证应保留被测命令本身的退出码；管道末尾的 head、tail 或后续命令成功，不能证明前面的测试成功。报告实际行为断言及失败输出，不以工具调用成功替代任务验证。',
  ].join('\n\n');
}

// 本次尝试的任务：尝试自己的指令，加上契约目标与完成条件、交接给它的检查点、前序阶段已由 Codex 核查的成果。
function attemptInstructions(plan, stage) {
  const sections = [stage.attempt.instructions];
  if (plan.contract) sections.push('原始任务目标：' + plan.contract.objective, '必需完成条件：\n' + plan.contract.criteria.map(item => item.id + ': ' + item.description).join('\n'));
  if (stage.checkpoint) sections.push('恢复检查点（桥接仅记录执行状态；文件事实须由Codex核对）：\n' + JSON.stringify(stage.checkpoint));
  const prior = plan.stages.slice(0, plan.stages.findIndex(item => item.id === stage.id)).filter(item => item.reviewState === 'passed');
  const handoff = prior.flatMap(item => item.reviews.filter(review => review.verdict === 'pass').at(-1)?.evidenceItems ?? [])
    .filter(independentlyVerified).map(proof => ({ summary: proof.summary, artifacts: proof.artifacts, sources: proof.sources }));
  if (handoff.length) sections.push('前序阶段已独立核查的成果（若文件已变化，应重新核对相关事实）：\n' + JSON.stringify(handoff));
  return sections.join('\n\n');
}

import { z } from 'zod';

export const boundedText = z.string().trim().min(1).max(64000);
export const accessSchema = z.enum(['read-only', 'workspace-write']);
export const relativePathSchema = boundedText.refine(path => path === '.' || (
  !path.startsWith('/') && !path.includes('\\') && !path.split('/').some(part => !part || part === '.' || part === '..')
), '必须是规范的工作区相对路径，不能越界');
const identifier = z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const contractSchema = z.object({
  objective: boundedText,
  criteria: z.array(z.object({ id: identifier, description: boundedText }).strict()).min(1).max(100),
  permissionCeiling: accessSchema,
  writePaths: z.array(relativePathSchema).max(200).default([]),
}).strict().refine(contract => new Set(contract.criteria.map(item => item.id)).size === contract.criteria.length, '完成条件 ID 必须唯一');

export const stageInputSchema = z.object({
  title: boundedText.max(200), instructions: boundedText, acceptance: boundedText,
  access: accessSchema.optional(), writePaths: z.array(relativePathSchema).max(200).optional(),
}).strict();

export const artifactSchema = z.object({ path: relativePathSchema, sha256: digest }).strict();
export const evidenceItemSchema = z.object({
  id: identifier, kind: z.enum(['artifact', 'test', 'source', 'observation', 'self-report']),
  summary: boundedText, verifiedBy: z.enum(['codex', 'harness']),
  artifacts: z.array(artifactSchema).max(200).default([]),
  sources: z.array(boundedText).max(100).default([]),
  command: boundedText.optional().describe('Required when kind=test: the exact command that was run.'),
  exitCode: z.number().int().optional().describe('Required when kind=test: the exit code of the tested command itself.'),
  expectedExitCode: z.number().int().default(0),
  assertions: z.array(z.object({ expected: boundedText, observed: boundedText }).strict()).max(100).default([])
    .describe('Required (non-empty) when kind=test or kind=observation: expected vs observed behavior.'),
}).strict().superRefine((proof, context) => {
  if (proof.kind === 'artifact' && !proof.artifacts.length) context.addIssue({ code: 'custom', message: '文件证据必须带指纹' });
  // 逐项报错并带字段路径：合并成一条时调用方只知道第几条证据不对，要猜缺了哪项。
  if (proof.kind === 'test') {
    if (!proof.command) context.addIssue({ code: 'custom', path: ['command'], message: '测试证据缺少 command（实际执行的命令）' });
    if (proof.exitCode === undefined) context.addIssue({ code: 'custom', path: ['exitCode'], message: '测试证据缺少 exitCode（被测命令本身的退出码）' });
    if (!proof.assertions.length) context.addIssue({ code: 'custom', path: ['assertions'], message: '测试证据缺少 assertions（实际行为断言：预期与实际）' });
  }
  if (proof.kind === 'source' && !proof.sources.length && !proof.artifacts.length) context.addIssue({ code: 'custom', message: '调查结论必须关联来源' });
  if (proof.kind === 'observation' && !proof.assertions.length) context.addIssue({ code: 'custom', message: '行为观察必须说明预期与实际表现' });
});

export const changeReviewSchema = z.object({
  path: relativePathSchema, sha256: digest.nullable(),
  mode: z.number().int().nullable().optional(),
  origin: z.enum(['user', 'codex', 'environment']), explanation: boundedText,
}).strict();

export const checkpointSchema = z.object({
  summary: boundedText, confirmedFacts: z.array(boundedText).max(100),
  completedWork: z.array(boundedText).max(100), ruledOut: z.array(boundedText).max(100),
  remainingWork: z.array(boundedText).min(1).max(100),
  artifacts: z.array(artifactSchema).max(200),
  evidenceItems: z.array(evidenceItemSchema).max(100),
  backgroundDisposition: boundedText,
}).strict();

export const failureSchema = z.object({
  category: z.enum(['permission', 'configuration', 'output-limit', 'explicit-limit', 'interrupted', 'execution', 'uncertain', 'workspace-changed']),
  code: z.string(), message: z.string(), nextAction: z.string(),
}).strict();
export const routeSchema = z.object({ provider: boundedText, model: boundedText, reasoningEffort: z.string().optional() }).strict();
export const workspaceCheckSchema = z.object({
  // mode 如实记录宿主沙箱策略返回的模式。宿主新增模式时不该让已经派发的阶段落不了库，所以不限定取值。
  checkedAt: z.string(), mode: boundedText.optional(),
  route: routeSchema.optional(), capabilitySource: z.literal('harness-catalog').optional(),
  declaredReasoningEfforts: z.array(z.string()).optional(),
}).strict();
export const snapshotSchema = z.object({
  capturedAt: z.string(), files: z.record(z.string(), digest), excludedDirectories: z.array(z.string()),
  modes: z.record(z.string(), z.number().int()).optional(),
}).strict();
export const changeSchema = z.object({ path: z.string(), before: digest.nullable(), after: digest.nullable(), beforeMode: z.number().int().nullable().optional(), afterMode: z.number().int().nullable().optional() }).strict();

export function validateStageContract(contract, stages, context) {
  if (!contract) return;
  for (const [index, stage] of stages.entries()) {
    const fail = message => context.addIssue({ code: 'custom', path: ['stages', index], message });
    if (!stage.access) fail('新契约阶段必须明确访问模式');
    if (contract.permissionCeiling === 'read-only' && stage.access === 'workspace-write') fail('阶段不能扩大契约权限');
    if (stage.access === 'read-only' && stage.writePaths?.length) fail('只读阶段不能声明写入路径');
    if (stage.access === 'workspace-write' && !stage.writePaths?.length) fail('修改阶段必须明确计划修改范围');
    for (const path of stage.writePaths ?? []) {
      if (!contract.writePaths.some(root => root === '.' || path === root || path.startsWith(root + '/'))) fail('阶段不能扩大契约中的写入范围');
    }
  }
}

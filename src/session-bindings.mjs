import { randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { PlanRequestRejected } from './errors.mjs';
import { withinAllowedRoots } from './allowed-roots.mjs';
import { fingerprint } from './fingerprint.mjs';
import { replaceJsonFile } from './json-file.mjs';

export const bindingAddressSchema = z.object({ codexThreadId: z.string().uuid() }).strict();
const displayNameSchema = z.string().trim().min(1).max(200).regex(/^[^\r\n]+$/);
export const bindingCreateSchema = bindingAddressSchema.extend({
  requestId: z.string().uuid(), cwd: z.string().min(1),
  codexChatTitle: displayNameSchema.optional().describe('Exact Codex chat display title; required for a new binding. Do not add a Codex prefix or substitute an ID.'),
  projectName: displayNameSchema.optional().describe('Exact Codex project name, without a codex- prefix. For a projectless chat, the cwd basename is used.'),
  authorization: z.object({ kind: z.literal('explicit-user-request'), quote: z.string().trim().min(1).max(2000) }).strict().optional(),
});
const registrationSchema = z.object({
  codexThreadId: z.string().uuid(), sessionId: z.string().uuid(), cwd: z.string().min(1),
  state: z.enum(['reserved', 'ready']), createdAt: z.string(),
  requestId: z.string().uuid().optional(), fingerprint: z.string().optional(),
  codexChatTitle: displayNameSchema.optional(), projectName: displayNameSchema.optional(),
  authorization: bindingCreateSchema.shape.authorization,
  route: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).strict().optional(),
}).strict();
const registrySchema = z.object({ version: z.literal(1), registrations: z.array(registrationSchema) }).strict().superRefine((registry, context) => {
  for (const key of ['codexThreadId', 'sessionId', 'requestId']) {
    const identifiers = registry.registrations.map(entry => entry[key]).filter(Boolean);
    if (new Set(identifiers).size !== identifiers.length) context.addIssue({ code: 'custom', message: 'SESSION_BINDING_CONFLICT: 重复的 ' + key });
  }
});

export class SessionBindings {
  constructor(path) { this.path = path; this.registrations = []; }

  // 可供任务使用的绑定：只含已完成创建的登记。每次由登记推出，没有第二份需要同步的副本。
  get ready() {
    return this.registrations.filter(entry => entry.state === 'ready').map(({ codexThreadId, sessionId, cwd }) => ({ codexThreadId, sessionId, cwd }));
  }

  async load(configured = []) {
    let stored;
    try { stored = registrySchema.parse(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (fault) { if (fault.code !== 'ENOENT') throw fault; }
    const registrations = structuredClone(stored?.registrations ?? []);
    for (const binding of configured) {
      const existing = registrations.find(entry => entry.codexThreadId === binding.codexThreadId);
      if (existing) {
        if (existing.sessionId !== binding.sessionId || existing.cwd !== binding.cwd) throw new PlanRequestRejected('SESSION_BINDING_CONFLICT: 磁盘登记与旧配置冲突，不能自动换绑');
      } else registrations.push({ ...binding, state: 'ready', createdAt: new Date().toISOString() });
    }
    const validated = registrySchema.parse({ version: 1, registrations });
    if (!stored || JSON.stringify(validated) !== JSON.stringify(stored)) await this.persist(validated.registrations);
    else this.registrations = validated.registrations;
  }

  async persist(registrations) {
    const snapshot = registrySchema.parse({ version: 1, registrations });
    await replaceJsonFile(this.path, snapshot);
    // 写盘成功后才更新内存登记，半完成的登记不会被任务使用。
    this.registrations = snapshot.registrations;
  }

  get(codexThreadId) {
    const registration = this.registrations.find(entry => entry.codexThreadId === codexThreadId);
    if (!registration) return { codexThreadId, state: 'unbound', nextAction: 'await-explicit-user-request' };
    const { sessionId, cwd, state } = registration;
    return { codexThreadId, sessionId, cwd, state, ...(registration.requestId ? { requestId: registration.requestId } : {}), nextAction: state === 'ready' ? 'reuse-session' : 'reconcile-same-session-id' };
  }

  async create(request, executor, allowedRoots) {
    const digest = fingerprint(request);
    const receipt = this.registrations.find(entry => entry.requestId === request.requestId);
    if (receipt && receipt.fingerprint !== digest) throw new PlanRequestRejected('BINDING_REQUEST_CONFLICT: requestId 不得用于不同请求');
    const existing = this.registrations.find(entry => entry.codexThreadId === request.codexThreadId);
    if (!isAbsolute(request.cwd)) throw new PlanRequestRejected('cwd must be absolute');
    const cwd = await realpath(request.cwd);
    if (existing && existing.cwd !== cwd) throw new PlanRequestRejected('SESSION_BINDING_CWD: 已绑定的目录不能通过首次绑定接口更换');
    if (existing?.state === 'ready') {
      if (!await executor.exists(existing.sessionId)) throw new PlanRequestRejected('SESSION_MISSING: 已绑定会话丢失，不能自动新建替代');
      return { ...this.get(request.codexThreadId), outcome: 'reused' };
    }
    if (!existing && !request.authorization) throw new PlanRequestRejected('EXPLICIT_USER_REQUEST_REQUIRED: 只有用户明确要求新建 Harness 会话才能首次创建');
    if (existing && existing.requestId !== request.requestId) throw new PlanRequestRejected('BINDING_PENDING: 创建结果待核查，请使用原 requestId；不能分配第二个会话 ID');
    const codexChatTitle = existing?.codexChatTitle ?? request.codexChatTitle;
    if ((!codexChatTitle && (!existing || !await executor.exists(existing.sessionId)))
        || /^(?:Codex\s*[·:]?\s*)*[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(codexChatTitle ?? '')) {
      throw new PlanRequestRejected('CODEX_CHAT_TITLE_REQUIRED: 首次绑定须提供实际 Codex 聊天名称，不能用会话 ID 作为标题');
    }
    if (!(await stat(cwd)).isDirectory() || !await withinAllowedRoots(allowedRoots, cwd)) throw new PlanRequestRejected('BINDING_WORKSPACE_DENIED: 当前目录未获授权，请先由 Codex 核对精确目录白名单');
    const registration = existing ?? { codexThreadId: request.codexThreadId, sessionId: randomUUID(), cwd,
      state: 'reserved', requestId: request.requestId, fingerprint: digest, authorization: request.authorization,
      codexChatTitle, ...(request.projectName ? { projectName: request.projectName } : {}),
      createdAt: new Date().toISOString() };
    // 外部副作用之前持久保留 ID；断线、异常或重启后只能继续这一身份，不能再 mint 一个。
    if (!existing) await this.persist([...this.registrations, registration]);
    if (!await executor.exists(registration.sessionId)) await executor.create(registration.sessionId, cwd, codexChatTitle, registration.projectName ?? request.projectName);
    await executor.prepareExisting(registration.sessionId, cwd);
    const workspaceAssociation = await executor.workspaceAssociation?.({ cwd, stages: [{ sessionId: registration.sessionId }] });
    await this.persist(this.registrations.map(entry => entry.codexThreadId === request.codexThreadId ? { ...entry, state: 'ready' } : entry));
    return { ...this.get(request.codexThreadId), outcome: existing ? 'recovered' : 'created',
      ...(workspaceAssociation ? { workspaceAssociation } : {}) };
  }
}

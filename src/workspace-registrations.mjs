import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { PlanRequestRejected } from './errors.mjs';
import { replaceJsonFile } from './json-file.mjs';

const registrationHistorySchema = z.object({
  version: z.literal(1), knownPaths: z.array(z.string().refine(isAbsolute)),
}).strict();

// 原生登记的缺席是真值；这里只补充路径历史，禁止把历史缺席误判成首次使用。
export class WorkspaceRegistrations {
  constructor(path) { this.path = path; this.knownPaths = new Set(); this.loaded = false; }

  async load(paths) {
    // 宿主服务重新挂接时会再次加载：这一次读不出来就不能沿用上一次的结果。
    this.loaded = false;
    let saved;
    try { saved = registrationHistorySchema.parse(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (fault) { if (fault.code !== 'ENOENT') throw fault; }
    this.knownPaths = new Set(saved?.knownPaths ?? []);
    const combined = new Set([...this.knownPaths, ...paths]);
    if (!saved || combined.size !== this.knownPaths.size) await this.persist(combined);
    this.loaded = true;
  }

  assertFirstUse(cwd) {
    if (!this.loaded) throw new PlanRequestRejected('WORKSPACE_HISTORY_UNAVAILABLE: 路径历史不可用，仅允许关联现有工作区，禁止创建');
    if (this.knownPaths.has(cwd)) throw new PlanRequestRejected('WORKSPACE_RESTORE_REQUIRED: 此目录已有登记或任务历史，但工作区当前不存在；须由用户明确恢复工作区，不能自动重建');
  }

  async remember(cwd) {
    if (!this.loaded) throw new PlanRequestRejected('WORKSPACE_HISTORY_UNAVAILABLE: 保留现有数据，先修复路径历史存储');
    if (!this.knownPaths.has(cwd)) {
      // 创建后的落盘故障也不能让同一进程把该目录重新视作首次使用。
      this.knownPaths.add(cwd);
      await this.persist(this.knownPaths);
    }
  }

  async persist(paths) {
    const snapshot = registrationHistorySchema.parse({ version: 1, knownPaths: [...paths].sort() });
    await replaceJsonFile(this.path, snapshot);
    this.knownPaths = new Set(snapshot.knownPaths);
  }
}

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { planRecordSchema } from '../src/records.mjs';
import { PlanQueue } from '../src/queue.mjs';
import { openPlanStore, canonicalJson } from '../src/plan-store.mjs';

// 测试使用真实内存库；每次提交后重读并与提交内容比较，确保分表往返不丢字段。
export function testStore() {
  const store = openPlanStore(':memory:');
  const commit = store.commit.bind(store);
  store.commit = plan => {
    const change = commit(plan);
    assert.equal(canonicalJson(store.load(plan.id)), canonicalJson(planRecordSchema.parse(plan)), '状态库往返改变了计划内容');
    return change;
  };
  return store;
}

export class TestSessions {
  constructor() { this.sessions = new Map(); this.submissions = []; this.loseAcknowledgement = false; }
  async exists(id) { return this.sessions.has(id); }
  async prepareExisting() {}
  async prepareWorkspace() {}
  async create(id) { this.sessions.set(id, { events: [], live: true, running: false, backgroundBusy: false, turn: 0 }); }
  event(id, eventType, payload) {
    const session = this.sessions.get(id);
    session.events.push({ seq: session.events.length, type: eventType, data: payload, time: Date.now() });
  }
  async submit(id, requestId, instructions) {
    if (this.submissions.some(submission => submission.requestId === requestId)) return;
    this.submissions.push({ id, requestId, instructions });
    const session = this.sessions.get(id);
    session.running = true;
    session.turn += 1;
    this.event(id, 'turn/start', { turn: session.turn });
    this.event(id, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: instructions }] });
    if (this.loseAcknowledgement) throw new Error('Simulated lost acknowledgement');
  }
  finish(id, reason = 'completed') {
    const session = this.sessions.get(id);
    this.event(id, 'assistant/message', { message: { content: [{ type: 'text', text: 'Finished stage' }] } });
    this.event(id, 'turn/end', { turn: session.turn, reason: { kind: reason } });
    session.running = false;
  }
  async observe(id, cursor) {
    const session = this.sessions.get(id);
    return session ? { exists: true, ...session, events: session.events.filter(event => event.seq > cursor) } : { exists: false };
  }
  async read(id, cursor) { return this.sessions.get(id).events.filter(event => event.seq > cursor); }
  async cancel(id) { this.finish(id, 'aborted'); }
}

export function testQueue(cwd, existing = {}) {
  const store = existing.store ?? testStore();
  const executor = existing.executor ?? new TestSessions();
  const failures = [];
  const queue = new PlanQueue({ store, executor, allowedRoots: [cwd], sessionBindings: existing.sessionBindings, compatible: true, reportFailure: error => failures.push(error) });
  return { queue, store, executor, failures };
}

// 只提供就绪绑定的登记替身，用于不涉及首次绑定的测试；首次绑定用真实的 SessionBindings。
export const staticBindings = (...ready) => ({ ready });

export function planRequest(cwd, count = 2) {
  return {
    requestId: randomUUID(), title: 'Integration plan', cwd,
    stages: Array.from({ length: count }, (_, index) => ({ title: 'Stage ' + index, instructions: 'Implement a bounded change', acceptance: 'Verify the specified output' })),
  };
}

export async function refresh(queue) {
  queue.wake();
  await new Promise(resolve => setImmediate(resolve));
  await queue.pending;
}

export function reviewRequest(plan, verdict = 'pass') {
  return { requestId: randomUUID(), planId: plan.id, stageId: plan.stages[0].id, expectedRevision: plan.revision, verdict, evidence: 'Independent check passed with recorded command output' };
}

// 仅测试调用方生成证据摘要；生产桥接不读取这些文件。
export async function artifactDigest(cwd, path) { return createHash('sha256').update(await readFile(join(cwd, path))).digest('hex'); }

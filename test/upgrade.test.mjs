import test from 'node:test';
import assert from 'node:assert/strict';
import { upgradeBlockers, executingStagesIn } from '../scripts/upgrade.mjs';

const idle = { bridge: 'reachable', activity: { verified: true, runningSessions: [], activeJobs: [], boundSessions: [] }, executing: [] };

test('空闲时允许退出 Harness；绑定的会话已不存在不构成阻碍，其余看不清的状态阻止自动退出', () => {
  assert.deepEqual(upgradeBlockers(idle), []);
  const withBound = session => ({ ...idle, activity: { ...idle.activity, boundSessions: [{ sessionId: 's', ...session }] } });
  assert.deepEqual(upgradeBlockers(withBound({ state: 'unknown', busyReasons: ['session-missing'] })), []);
  for (const busyReasons of [['observation-failed'], ['job', 'observation-failed'], undefined]) {
    const blockers = upgradeBlockers(withBound({ state: 'unknown', busyReasons }));
    assert.equal(blockers.length, 1, JSON.stringify(busyReasons));
    assert.match(blockers[0], /无法确认/);
  }
});

test('升级前仅有收件箱消息或待完成的子任务检查也阻止自动退出，兼容旧版本', () => {
  for (const reason of ['inbox', 'descendant-check']) {
    const boundSessions = [{ sessionId: 's', state: 'busy', busyReasons: [reason] }];
    const blockers = upgradeBlockers({ ...idle, activity: { ...idle.activity, boundSessions } });
    assert.equal(blockers.length, 1);
    assert.ok(blockers[0].includes(reason));
  }
  assert.deepEqual(upgradeBlockers({ ...idle, activity: { verified: true } }), []);
});

test('桥接无响应、活动无法核实、有运行中的会话或作业、有执行中的阶段时都不退出', () => {
  assert.match(upgradeBlockers({ bridge: 'unreachable' })[0], /无法确认/);
  assert.match(upgradeBlockers({ ...idle, activity: { verified: false } })[0], /无法核实/);
  const busy = upgradeBlockers({ ...idle,
    activity: { verified: true, runningSessions: ['a', 'b'], activeJobs: [{ id: 'j' }] },
    executing: [{ title: '修复缺陷', executionState: 'waiting_approval' }] });
  assert.equal(busy.length, 3);
  assert.match(busy[0], /2 个会话/); assert.match(busy[1], /1 个后台作业/); assert.match(busy[2], /修复缺陷.*waiting_approval/);
});

test('清单里执行中的阶段：新返回读 unfinished，旧版桥接的数组同样认得', () => {
  const plans = [{ title: '修复缺陷', stages: [{ executionState: 'passed' }, { executionState: 'running' }] }, { title: '排队中', stages: [{ executionState: 'queued' }] }];
  const expected = [{ title: '修复缺陷', executionState: 'running' }];
  assert.deepEqual(executingStagesIn({ finishedOmitted: 3, unfinished: plans, finished: [] }), expected);
  assert.deepEqual(executingStagesIn(plans), expected);
  assert.deepEqual(executingStagesIn({ finishedOmitted: 0, unfinished: [], finished: [] }), []);
});

import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { planRecordSchema } from './records.mjs';
import { PlanRequestRejected } from './errors.mjs';
import { executingStates } from './stage-states.mjs';

// 计划状态库：计划、阶段、尝试、评审、回执分表保存，关键不变量由约束与触发器强制。
// 对上层仍以“一个计划聚合”读写；提交时只写与基线不同的行，并在同一事务内完成。

const applicationId = 0x43425250;
const schemaVersion = 1;
const stageShape = planRecordSchema.shape.stages.element.shape;
// 枚举取自记录 schema，避免库约束与记录校验各维护一份。
const executionStates = stageShape.executionState.options;
const reviewStates = stageShape.reviewState.options;
const accessModes = stageShape.access.unwrap().options;
const verdicts = stageShape.reviews.element.shape.verdict.options;

const legacyStageFields = ['baseline', 'changes', 'settledSnapshot', 'snapshotAttemptId', 'continuationChangeReview'];

const sqlList = values => values.map(value => `'${value}'`).join(', ');
const jsonCheck = column => `CHECK (${column} IS NULL OR json_valid(${column}))`;
const unfinishedExpression = `EXISTS (SELECT 1 FROM stages WHERE plan_id = NEW.plan_id AND retired_seq IS NULL
  AND review_state <> 'passed' AND execution_state <> 'cancelled')`;
const appendOnlyTables = ['stage_reviews', 'stage_receipts', 'task_reviews', 'plan_receipts', 'replans'];

// 事务内阻止同一会话重复派发，前序审核约束仍按计划检查。开库时原位刷新触发器。
const dispatchGuardSql = `CREATE TRIGGER stages_dispatch_guard BEFORE UPDATE OF execution_state ON stages
WHEN NEW.execution_state = 'submitting' AND OLD.execution_state <> 'submitting' BEGIN
  SELECT RAISE(ABORT, 'DISPATCH_GUARD: 同一会话已有阶段，不能重复派发')
  WHERE EXISTS (SELECT 1 FROM stages WHERE id <> NEW.id AND session_id = NEW.session_id AND retired_seq IS NULL
    AND execution_state IN (${sqlList([...executingStates, 'awaiting_review', 'needs_attention', 'failed', 'interrupted'])}));
  SELECT RAISE(ABORT, 'DISPATCH_GUARD: 前序阶段尚未通过，不能越序派发')
  WHERE EXISTS (SELECT 1 FROM stages WHERE plan_id = NEW.plan_id AND retired_seq IS NULL
    AND ordinal < NEW.ordinal AND review_state <> 'passed');
  SELECT RAISE(ABORT, 'DISPATCH_GUARD: 已退役阶段不能派发') WHERE NEW.retired_seq IS NOT NULL;
END`;

const schemaSql = `
CREATE TABLE plans (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  request_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  codex_thread_id TEXT,
  source_group TEXT,
  related_plan_id TEXT,
  paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  unfinished INTEGER NOT NULL DEFAULT 0 CHECK (unfinished IN (0, 1)),
  execution TEXT ${jsonCheck('execution')},
  contract TEXT ${jsonCheck('contract')},
  workspace_check TEXT ${jsonCheck('workspace_check')}
) STRICT;
CREATE UNIQUE INDEX plans_one_unfinished_per_thread ON plans(codex_thread_id)
  WHERE unfinished = 1 AND codex_thread_id IS NOT NULL;

CREATE TABLE stages (
  id TEXT NOT NULL PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  ordinal INTEGER NOT NULL,
  retired_seq INTEGER,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  access TEXT CHECK (access IS NULL OR access IN (${sqlList(accessModes)})),
  write_paths TEXT ${jsonCheck('write_paths')},
  session_id TEXT NOT NULL,
  execution_state TEXT NOT NULL CHECK (execution_state IN (${sqlList(executionStates)})),
  review_state TEXT NOT NULL CHECK (review_state IN (${sqlList(reviewStates)})),
  cursor INTEGER NOT NULL,
  note TEXT NOT NULL,
  checkpoint TEXT ${jsonCheck('checkpoint')},
  workspace_check TEXT ${jsonCheck('workspace_check')},
  route TEXT ${jsonCheck('route')},
  UNIQUE (plan_id, ordinal),
  UNIQUE (plan_id, retired_seq),
  CHECK ((review_state = 'passed') = (execution_state = 'passed'))
) STRICT;
CREATE INDEX stages_by_session ON stages(session_id);

CREATE TABLE stage_legacy (
  stage_id TEXT NOT NULL PRIMARY KEY REFERENCES stages(id),
  detail TEXT NOT NULL CHECK (json_valid(detail))
) STRICT;

CREATE TABLE attempts (
  stage_id TEXT NOT NULL REFERENCES stages(id),
  request_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
  archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
  session_id TEXT,
  instructions TEXT NOT NULL,
  prompt_seq INTEGER NOT NULL,
  current_turn INTEGER,
  end_reason TEXT,
  end_seq INTEGER NOT NULL,
  final_text TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  tool_observed INTEGER NOT NULL CHECK (tool_observed IN (0, 1)),
  background_observed INTEGER NOT NULL CHECK (background_observed IN (0, 1)),
  steps INTEGER,
  tool_calls INTEGER,
  detail TEXT NOT NULL CHECK (json_valid(detail)),
  PRIMARY KEY (stage_id, request_id),
  UNIQUE (stage_id, ordinal),
  CHECK (is_current = 1 OR archived = 1)
) STRICT;
CREATE UNIQUE INDEX attempts_one_current ON attempts(stage_id) WHERE is_current = 1;
CREATE INDEX attempts_archived_by_session ON attempts(session_id) WHERE archived = 1;

CREATE TABLE stage_reviews (
  stage_id TEXT NOT NULL REFERENCES stages(id),
  ordinal INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN (${sqlList(verdicts)})),
  evidence TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  evidence_items TEXT ${jsonCheck('evidence_items')},
  change_review TEXT ${jsonCheck('change_review')},
  PRIMARY KEY (stage_id, ordinal)
) STRICT;

CREATE TABLE stage_receipts (
  stage_id TEXT NOT NULL REFERENCES stages(id),
  request_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (stage_id, request_id),
  UNIQUE (stage_id, ordinal)
) STRICT;

CREATE TABLE task_reviews (
  plan_id TEXT NOT NULL REFERENCES plans(id),
  ordinal INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN (${sqlList(verdicts)})),
  reviewed_at TEXT NOT NULL,
  stage_fingerprint TEXT,
  detail TEXT NOT NULL CHECK (json_valid(detail)),
  PRIMARY KEY (plan_id, ordinal)
) STRICT;

CREATE TABLE plan_receipts (
  plan_id TEXT NOT NULL REFERENCES plans(id),
  request_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (plan_id, request_id),
  UNIQUE (plan_id, ordinal)
) STRICT;

CREATE TABLE replans (
  plan_id TEXT NOT NULL REFERENCES plans(id),
  ordinal INTEGER NOT NULL,
  reason TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  retired_stage_ids TEXT NOT NULL CHECK (json_valid(retired_stage_ids)),
  PRIMARY KEY (plan_id, ordinal)
) STRICT;

-- “未结束”与队列判断一致：存在未通过且未取消的现行阶段。由触发器维护，供每线程唯一约束使用。
CREATE TRIGGER stages_unfinished_after_insert AFTER INSERT ON stages BEGIN
  UPDATE plans SET unfinished = ${unfinishedExpression} WHERE id = NEW.plan_id;
END;
CREATE TRIGGER stages_unfinished_after_update AFTER UPDATE OF execution_state, review_state, retired_seq ON stages BEGIN
  UPDATE plans SET unfinished = ${unfinishedExpression} WHERE id = NEW.plan_id;
END;

-- 只约束桥接发起的派发；核对得到的运行状态是宿主事实，库不否决。
${dispatchGuardSql};

CREATE TRIGGER stages_passed_immutable BEFORE UPDATE ON stages WHEN OLD.review_state = 'passed' BEGIN
  SELECT RAISE(ABORT, 'STAGE_PASSED_IMMUTABLE: 已通过阶段不可修改');
END;
CREATE TRIGGER attempts_passed_immutable BEFORE UPDATE ON attempts
WHEN (SELECT review_state FROM stages WHERE id = OLD.stage_id) = 'passed' BEGIN
  SELECT RAISE(ABORT, 'STAGE_PASSED_IMMUTABLE: 已通过阶段的尝试不可修改');
END;
${appendOnlyTables.map(name => `
CREATE TRIGGER ${name}_no_update BEFORE UPDATE ON ${name} BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY: ${name}'); END;
CREATE TRIGGER ${name}_no_delete BEFORE DELETE ON ${name} BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY: ${name}'); END;`).join('')}
`;

// 嵌套值对象按键排序序列化，使同一内容的行比较结果稳定，不因键顺序产生多余写入。
function canonical(value) {
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : canonical(item));
  if (value === null || typeof value !== 'object') return value;
  const ordered = {};
  for (const key of Object.keys(value).sort()) if (value[key] !== undefined) ordered[key] = canonical(value[key]);
  return ordered;
}
export const canonicalJson = value => JSON.stringify(canonical(value));

const codecs = {
  value: { write: value => value, read: value => value },
  optional: { write: value => value ?? null, read: value => value ?? undefined },
  bool: { write: value => value ? 1 : 0, read: value => value === 1 },
  json: { write: value => canonicalJson(value), read: value => JSON.parse(value) },
  optionalJson: { write: value => value === undefined ? null : canonicalJson(value), read: value => value === null ? undefined : JSON.parse(value) },
};
const field = (column, name, kind = 'value') => ({ column, name, kind });
const detail = (column, names) => ({ column, names });

function defineTable(name, key, context, fields) {
  const columns = [...context, ...fields.map(item => item.column)];
  const assigned = columns.filter(column => !key.includes(column));
  return {
    name,
    insertSql: `INSERT INTO ${name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    updateSql: `UPDATE ${name} SET ${assigned.map(column => column + ' = ?').join(', ')} WHERE ${key.map(column => column + ' = ?').join(' AND ')}`,
    insertValues: row => columns.map(column => row[column]),
    updateValues: row => [...assigned.map(column => row[column]), ...key.map(column => row[column])],
    rowKey: row => JSON.stringify(key.map(column => row[column])),
    equal: (first, second) => columns.every(column => first[column] === second[column]),
    toRow(entity, contextValues) {
      const row = { ...contextValues };
      for (const item of fields) {
        if (item.names) {
          const picked = {};
          for (const name of item.names) if (entity[name] !== undefined) picked[name] = entity[name];
          row[item.column] = canonicalJson(picked);
        } else row[item.column] = codecs[item.kind].write(entity[item.name]);
      }
      return row;
    },
    fromRow(row) {
      const entity = {};
      for (const item of fields) {
        if (item.names) { Object.assign(entity, JSON.parse(row[item.column])); continue; }
        const value = codecs[item.kind].read(row[item.column]);
        if (value !== undefined) entity[item.name] = value;
      }
      return entity;
    },
  };
}

const tables = {
  plans: defineTable('plans', ['id'], [], [
    field('id', 'id'), field('request_id', 'requestId'), field('fingerprint', 'fingerprint'), field('title', 'title'), field('cwd', 'cwd'),
    field('codex_thread_id', 'codexThreadId', 'optional'), field('source_group', 'sourceGroup', 'optional'),
    field('related_plan_id', 'relatedPlanId', 'optional'), field('paused', 'paused', 'bool'), field('revision', 'revision'),
    field('created_at', 'createdAt'), field('updated_at', 'updatedAt'), field('execution', 'execution', 'optionalJson'),
    field('contract', 'contract', 'optionalJson'), field('workspace_check', 'workspaceCheck', 'optionalJson'),
  ]),
  stages: defineTable('stages', ['id'], ['plan_id', 'ordinal', 'retired_seq'], [
    field('id', 'id'), field('title', 'title'), field('instructions', 'instructions'), field('acceptance', 'acceptance'),
    field('access', 'access', 'optional'), field('write_paths', 'writePaths', 'optionalJson'), field('session_id', 'sessionId'),
    field('execution_state', 'executionState'), field('review_state', 'reviewState'), field('cursor', 'cursor'), field('note', 'note'),
    field('checkpoint', 'checkpoint', 'optionalJson'), field('workspace_check', 'workspaceCheck', 'optionalJson'), field('route', 'route', 'optionalJson'),
  ]),
  stage_legacy: defineTable('stage_legacy', ['stage_id'], ['stage_id'], [detail('detail', legacyStageFields)]),
  attempts: defineTable('attempts', ['stage_id', 'request_id'], ['stage_id', 'ordinal', 'is_current', 'archived'], [
    field('request_id', 'requestId'), field('session_id', 'sessionId', 'optional'), field('instructions', 'instructions'),
    field('prompt_seq', 'promptSeq'), field('current_turn', 'currentTurn'), field('end_reason', 'endReason'), field('end_seq', 'endSeq'),
    field('final_text', 'finalText'), field('started_at', 'startedAt', 'optional'), field('ended_at', 'endedAt', 'optional'),
    field('tool_observed', 'toolObserved', 'bool'), field('background_observed', 'backgroundObserved', 'bool'),
    field('steps', 'steps', 'optional'), field('tool_calls', 'toolCalls', 'optional'),
    detail('detail', ['pendingApprovals', 'pendingQuestions', 'failure', 'observedRoute', 'evidenceItems', 'checkpoint', 'usage']),
  ]),
  stage_reviews: defineTable('stage_reviews', ['stage_id', 'ordinal'], ['stage_id', 'ordinal'], [
    field('verdict', 'verdict'), field('evidence', 'evidence'), field('reviewed_at', 'reviewedAt'),
    field('evidence_items', 'evidenceItems', 'optionalJson'), field('change_review', 'changeReview', 'optionalJson'),
  ]),
  stage_receipts: defineTable('stage_receipts', ['stage_id', 'request_id'], ['stage_id', 'ordinal'], [
    field('request_id', 'requestId'), field('fingerprint', 'fingerprint'),
  ]),
  task_reviews: defineTable('task_reviews', ['plan_id', 'ordinal'], ['plan_id', 'ordinal'], [
    field('verdict', 'verdict'), field('reviewed_at', 'reviewedAt'), field('stage_fingerprint', 'stageFingerprint', 'optional'),
    detail('detail', ['evidence', 'criteria', 'evidenceItems', 'changeReview', 'backgroundDisposition', 'limitations', 'workspaceSnapshot']),
  ]),
  plan_receipts: defineTable('plan_receipts', ['plan_id', 'request_id'], ['plan_id', 'ordinal'], [
    field('request_id', 'requestId'), field('fingerprint', 'fingerprint'),
  ]),
  replans: defineTable('replans', ['plan_id', 'ordinal'], ['plan_id', 'ordinal'], [
    field('reason', 'reason'), field('recorded_at', 'recordedAt'), field('retired_stage_ids', 'retiredStageIds', 'json'),
  ]),
};
// 新阶段先于其子行写入（外键）；子行先于阶段更新写入，因为阶段转为通过后其尝试即不可再改。
const childTables = ['stage_legacy', 'attempts', 'stage_reviews', 'stage_receipts', 'task_reviews', 'plan_receipts', 'replans'];

const attemptKey = (stageId, requestId) => stageId + '\u0000' + requestId;
const emptyHints = () => ({ stages: new Map(), attempts: new Map() });

function hintsFrom(stageRows, attemptRows) {
  const hints = emptyHints();
  for (const row of stageRows) hints.stages.set(row.id, { ordinal: row.ordinal, retiredSeq: row.retired_seq });
  for (const row of attemptRows) hints.attempts.set(attemptKey(row.stage_id, row.request_id), row.ordinal);
  return hints;
}

// 位置类列（阶段序号、退役顺序、尝试序号）一经分配不再变化，已有值取自基线，新值顺延。
function decompose(plan, hints) {
  const rows = new Map(Object.keys(tables).map(name => [name, new Map()]));
  const add = (name, row) => rows.get(name).set(tables[name].rowKey(row), row);
  add('plans', tables.plans.toRow(plan, {}));
  const known = [...hints.stages.values()];
  let nextOrdinal = Math.max(-1, ...known.map(stage => stage.ordinal)) + 1;
  let nextRetired = Math.max(-1, ...known.map(stage => stage.retiredSeq ?? -1)) + 1;
  const place = (stage, retired) => {
    const previous = hints.stages.get(stage.id);
    const ordinal = previous?.ordinal ?? nextOrdinal++;
    const retiredSeq = retired ? previous?.retiredSeq ?? nextRetired++ : null;
    add('stages', tables.stages.toRow(stage, { plan_id: plan.id, ordinal, retired_seq: retiredSeq }));
    if (legacyStageFields.some(name => stage[name] !== undefined)) add('stage_legacy', tables.stage_legacy.toRow(stage, { stage_id: stage.id }));
    // 当前尝试与历史中的同一尝试只存一行，以当前对象为准。前提是同一阶段内编号唯一，由队列开始新尝试时检查。
    const attempts = new Map();
    for (const attempt of stage.attemptHistory ?? []) attempts.set(attempt.requestId, { attempt, current: false, archived: true });
    if (stage.attempt) attempts.set(stage.attempt.requestId, { attempt: stage.attempt, current: true, archived: attempts.has(stage.attempt.requestId) });
    const ordinals = [...attempts.keys()].map(requestId => hints.attempts.get(attemptKey(stage.id, requestId)));
    let nextAttempt = Math.max(-1, ...ordinals.filter(value => value !== undefined)) + 1;
    [...attempts.values()].forEach(({ attempt, current, archived }, index) => add('attempts', tables.attempts.toRow(attempt, {
      stage_id: stage.id, ordinal: ordinals[index] ?? nextAttempt++, is_current: current ? 1 : 0, archived: archived ? 1 : 0,
    })));
    stage.receipts.forEach((receipt, index) => add('stage_receipts', tables.stage_receipts.toRow(receipt, { stage_id: stage.id, ordinal: index })));
    stage.reviews.forEach((review, index) => add('stage_reviews', tables.stage_reviews.toRow(review, { stage_id: stage.id, ordinal: index })));
  };
  for (const stage of plan.stages) place(stage, false);
  for (const stage of plan.retiredStages ?? []) place(stage, true);
  (plan.receipts ?? []).forEach((receipt, index) => add('plan_receipts', tables.plan_receipts.toRow(receipt, { plan_id: plan.id, ordinal: index })));
  (plan.taskReviews ?? []).forEach((review, index) => add('task_reviews', tables.task_reviews.toRow(review, { plan_id: plan.id, ordinal: index })));
  (plan.replans ?? []).forEach((replan, index) => add('replans', tables.replans.toRow(replan, { plan_id: plan.id, ordinal: index })));
  return rows;
}

function summarize(baseline, next) {
  const planRow = next.get('plans').values().next().value;
  const basePlan = baseline?.get('plans').values().next().value;
  const inserted = name => [...next.get(name).keys()].some(key => !baseline?.get(name).has(key));
  const transitions = [];
  for (const [key, row] of next.get('stages')) {
    if (row.retired_seq !== null) continue;
    const before = baseline?.get('stages').get(key);
    if (!before || before.execution_state !== row.execution_state || before.review_state !== row.review_state) {
      transitions.push({ stageId: row.id, previousState: before?.execution_state });
    }
  }
  return { created: !baseline, pausedChanged: Boolean(basePlan) && basePlan.paused !== planRow.paused,
    replanned: inserted('replans'), reviewed: inserted('task_reviews'), transitions };
}

function translateFault(fault) {
  const message = String(fault?.message ?? '');
  if (message.includes('UNIQUE constraint failed: plans.request_id')) return new PlanRequestRejected('requestId already belongs to a different plan');
  if (message.includes('UNIQUE constraint failed: plans.codex_thread_id')) return new PlanRequestRejected('SESSION_PLAN_ACTIVE: 此 Codex 会话已有未结束计划；请续跑当前计划，不能并存');
  if (message.startsWith('DISPATCH_GUARD')) return new PlanRequestRejected(message);
  return fault;
}

function invalid(planId, issue) {
  return new Error('PLAN_RECORD_INVALID: ' + planId + ' ' + issue);
}

class PlanStore {
  constructor(db) {
    this.db = db;
    this.closed = false;
    // 基线以聚合对象为键：只有由 load 读出或刚提交成功的对象才能做差量提交。
    this.baselines = new WeakMap();
    this.statements = new Map();
  }

  statement(sql) {
    let prepared = this.statements.get(sql);
    if (!prepared) { prepared = this.db.prepare(sql); this.statements.set(sql, prepared); }
    return prepared;
  }

  assemble(planRow) {
    const planId = planRow.id;
    const byStage = sql => {
      const grouped = new Map();
      for (const row of this.statement(sql).all(planId)) {
        if (!grouped.has(row.stage_id)) grouped.set(row.stage_id, []);
        grouped.get(row.stage_id).push(row);
      }
      return grouped;
    };
    const ordered = (rows, table) => rows.map((row, index) => {
      if (row.ordinal !== index) throw invalid(planId, table + ' ordinal must be contiguous from 0');
      return tables[table].fromRow(row);
    });
    const stageRows = this.statement('SELECT * FROM stages WHERE plan_id = ? ORDER BY retired_seq IS NOT NULL, retired_seq, ordinal').all(planId);
    const attemptRows = this.statement('SELECT a.* FROM attempts a JOIN stages s ON s.id = a.stage_id WHERE s.plan_id = ? ORDER BY a.ordinal').all(planId);
    const attemptsByStage = new Map();
    for (const row of attemptRows) {
      if (!attemptsByStage.has(row.stage_id)) attemptsByStage.set(row.stage_id, []);
      attemptsByStage.get(row.stage_id).push(row);
    }
    const legacy = byStage('SELECT l.* FROM stage_legacy l JOIN stages s ON s.id = l.stage_id WHERE s.plan_id = ?');
    const reviews = byStage('SELECT r.* FROM stage_reviews r JOIN stages s ON s.id = r.stage_id WHERE s.plan_id = ? ORDER BY r.ordinal');
    const receipts = byStage('SELECT r.* FROM stage_receipts r JOIN stages s ON s.id = r.stage_id WHERE s.plan_id = ? ORDER BY r.ordinal');
    const plan = tables.plans.fromRow(planRow);
    const current = []; const retired = [];
    for (const row of stageRows) {
      const stage = tables.stages.fromRow(row);
      const legacyRow = legacy.get(row.id)?.[0];
      if (legacyRow) Object.assign(stage, tables.stage_legacy.fromRow(legacyRow));
      const attempts = attemptsByStage.get(row.id) ?? [];
      const currentAttempt = attempts.find(attempt => attempt.is_current === 1);
      stage.attempt = currentAttempt ? tables.attempts.fromRow(currentAttempt) : null;
      stage.attemptHistory = attempts.filter(attempt => attempt.archived === 1).map(attempt => tables.attempts.fromRow(attempt));
      stage.receipts = ordered(receipts.get(row.id) ?? [], 'stage_receipts');
      stage.reviews = ordered(reviews.get(row.id) ?? [], 'stage_reviews');
      (row.retired_seq === null ? current : retired).push(stage);
    }
    plan.stages = current;
    const collections = {
      retiredStages: retired,
      receipts: ordered(this.statement('SELECT * FROM plan_receipts WHERE plan_id = ? ORDER BY ordinal').all(planId), 'plan_receipts'),
      taskReviews: ordered(this.statement('SELECT * FROM task_reviews WHERE plan_id = ? ORDER BY ordinal').all(planId), 'task_reviews'),
      replans: ordered(this.statement('SELECT * FROM replans WHERE plan_id = ? ORDER BY ordinal').all(planId), 'replans'),
    };
    // 契约计划创建时即带这三个集合；旧版计划只有实际存在记录时才出现，保持与原记录形状一致。
    for (const [name, items] of Object.entries(collections)) {
      if (items.length || (plan.contract !== undefined && name !== 'replans')) plan[name] = items;
    }
    const parsed = planRecordSchema.safeParse(plan);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw invalid(planId, issue.path.join('.') + ': ' + issue.message);
    }
    this.baselines.set(parsed.data, decompose(parsed.data, hintsFrom(stageRows, attemptRows)));
    return parsed.data;
  }

  load(planId) {
    const row = this.statement('SELECT * FROM plans WHERE id = ?').get(planId);
    return row ? this.assemble(row) : undefined;
  }

  unfinishedPlans() {
    return this.statement('SELECT * FROM plans WHERE unfinished = 1 ORDER BY seq').all().map(row => this.assemble(row));
  }

  findPlanByRequest(requestId) {
    return this.statement('SELECT id, fingerprint FROM plans WHERE request_id = ?').get(requestId);
  }

  // 计划清单的骨架：未结束计划的编号，与最近结束的若干计划的编号。只读 plans 表、不装配聚合，
  // 因此开销不随历史增长。已结束的按最后更新时间倒序：创建得早但刚结束的计划应排在前面。
  planRoster({ codexThreadId = null, finishedLimit }) {
    const inScope = '(?1 IS NULL OR codex_thread_id = ?1)';
    return {
      unfinishedIds: this.statement(`SELECT id FROM plans WHERE unfinished = 1 AND ${inScope} ORDER BY seq`).all(codexThreadId).map(row => row.id),
      recentFinishedIds: this.statement(`SELECT id FROM plans WHERE unfinished = 0 AND ${inScope} ORDER BY updated_at DESC, seq DESC LIMIT ?2`)
        .all(codexThreadId, finishedLimit).map(row => row.id),
      finishedCount: this.statement(`SELECT count(*) AS count FROM plans WHERE unfinished = 0 AND ${inScope}`).get(codexThreadId).count,
    };
  }

  // 所有计划用过的目录，去重；启动时据此登记工作区历史。
  planWorkingDirectories() {
    return this.statement('SELECT DISTINCT cwd FROM plans').all().map(row => row.cwd);
  }

  stageOverview({ planId = null, limit = -1 } = {}) {
    const planCount = this.statement('SELECT count(*) AS count FROM plans WHERE ?1 IS NULL OR id = ?1').get(planId).count;
    const plans = this.statement(`SELECT * FROM (SELECT seq, id, title, cwd, paused, revision, contract IS NOT NULL AS has_contract
      FROM plans WHERE ?1 IS NULL OR id = ?1 ORDER BY seq DESC LIMIT ?2) ORDER BY seq`).all(planId, limit);
    const stages = this.statement(`SELECT s.id, s.title, s.session_id, s.execution_state, s.review_state, s.cursor,
      a.request_id, json_array_length(a.detail, '$.pendingApprovals') AS pending_approvals
      FROM stages s LEFT JOIN attempts a ON a.stage_id = s.id AND a.is_current = 1
      WHERE s.plan_id = ? AND s.retired_seq IS NULL ORDER BY s.ordinal`);
    return {
      planCount,
      plans: plans.map(row => ({
        id: row.id, title: row.title, cwd: row.cwd, paused: row.paused === 1, revision: row.revision, hasContract: row.has_contract === 1,
        stages: stages.all(row.id).map(stage => ({
          id: stage.id, title: stage.title, sessionId: stage.session_id, executionState: stage.execution_state,
          reviewState: stage.review_state, cursor: stage.cursor, requestId: stage.request_id ?? null,
          pendingApprovalCount: stage.pending_approvals ?? 0,
        })),
      })),
    };
  }

  // 状态库记录的该会话最新事件位置（各阶段游标的最大值，含已退役阶段），没有记录时为 -1。
  // 只需判断会话是否空闲、或新派发要从会话末尾起算时，从这里读起，不必读完整的会话历史。
  latestSessionCursor(sessionId) {
    return this.statement('SELECT max(cursor) AS cursor FROM stages WHERE session_id = ?').get(sessionId).cursor ?? -1;
  }

  // 策略守卫在每次工具调用时同步查询；只返回判定归属与权限所需的字段。
  stagesForSession(sessionId) {
    const rows = this.statement(`SELECT p.id AS plan_id, p.cwd, p.execution, p.contract, p.unfinished, s.id, s.session_id, s.execution_state,
      s.review_state, s.access, s.write_paths, s.route, s.retired_seq,
      s.id = (SELECT c.id FROM stages c WHERE c.plan_id = s.plan_id AND c.retired_seq IS NULL AND c.review_state <> 'passed'
        ORDER BY c.ordinal LIMIT 1) AS is_current_stage
      FROM stages s JOIN plans p ON p.id = s.plan_id
      WHERE s.session_id = ?1 OR EXISTS (SELECT 1 FROM attempts a WHERE a.stage_id = s.id AND a.archived = 1 AND a.session_id = ?1)
      ORDER BY p.seq, s.retired_seq IS NOT NULL, s.retired_seq, s.ordinal`).all(sessionId);
    const plans = new Map();
    return rows.map(row => {
      if (!plans.has(row.plan_id)) {
        plans.set(row.plan_id, { id: row.plan_id, cwd: row.cwd, unfinished: row.unfinished === 1,
          ...(row.execution !== null ? { execution: JSON.parse(row.execution) } : {}),
          ...(row.contract !== null ? { contract: JSON.parse(row.contract) } : {}) });
      }
      return {
        plan: plans.get(row.plan_id),
        stage: { id: row.id, sessionId: row.session_id, executionState: row.execution_state, reviewState: row.review_state,
          ...(row.access !== null ? { access: row.access } : {}),
          ...(row.write_paths !== null ? { writePaths: JSON.parse(row.write_paths) } : {}),
          ...(row.route !== null ? { route: JSON.parse(row.route) } : {}) },
        current: row.is_current_stage === 1 && row.retired_seq === null,
      };
    });
  }

  commit(plan) {
    const checked = planRecordSchema.safeParse(plan);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      throw invalid(plan.id, issue.path.join('.') + ': ' + issue.message);
    }
    const baseline = this.baselines.get(plan);
    const hints = baseline ? hintsFrom([...baseline.get('stages').values()], [...baseline.get('attempts').values()]) : emptyHints();
    const next = decompose(checked.data, hints);
    const change = summarize(baseline, next);
    const writes = name => {
      const inserts = []; const updates = [];
      for (const [key, row] of next.get(name)) {
        const before = baseline?.get(name).get(key);
        if (!before) inserts.push(row);
        else if (!tables[name].equal(before, row)) updates.push(row);
      }
      for (const key of baseline?.get(name).keys() ?? []) {
        if (!next.get(name).has(key)) throw new Error('PLAN_STORE_ROW_REMOVED: ' + name + ' 记录只增不删');
      }
      return { inserts, updates };
    };
    const run = (sql, rows, values) => { for (const row of rows) this.statement(sql).run(...values(row)); };
    const planned = Object.fromEntries(Object.keys(tables).map(name => [name, writes(name)]));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stored = this.statement('SELECT revision FROM plans WHERE id = ?').get(plan.id);
      if (baseline) {
        const expected = baseline.get('plans').values().next().value.revision;
        if (stored?.revision !== expected) throw new Error('PLAN_STORE_STALE: 计划已被其他提交修改，请重新读取');
      } else if (stored) throw new Error('PLAN_STORE_BASELINE_MISSING: 已存在的计划必须先读取再提交');
      const { plans, stages } = planned;
      run(tables.plans.insertSql, plans.inserts, tables.plans.insertValues);
      run(tables.stages.insertSql, stages.inserts, tables.stages.insertValues);
      // 先更新再插入：旧尝试先卸下“当前”标记，新尝试才能满足每阶段唯一当前尝试的约束。
      for (const name of childTables) {
        run(tables[name].updateSql, planned[name].updates, tables[name].updateValues);
        run(tables[name].insertSql, planned[name].inserts, tables[name].insertValues);
      }
      run(tables.stages.updateSql, stages.updates, tables.stages.updateValues);
      run(tables.plans.updateSql, plans.updates, tables.plans.updateValues);
      this.db.exec('COMMIT');
    } catch (fault) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw translateFault(fault);
    }
    this.baselines.set(plan, next);
    return change;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

function userTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'").all().map(row => row.name);
}

function refreshDispatchGuard(db) {
  const current = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'stages_dispatch_guard'").get()?.sql;
  if (current === dispatchGuardSql) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DROP TRIGGER IF EXISTS stages_dispatch_guard');
    db.exec(dispatchGuardSql);
    db.exec('COMMIT');
  } catch (fault) { db.exec('ROLLBACK'); throw fault; }
}

export function openPlanStore(path) {
  if (path !== ':memory:') {
    if (!isAbsolute(path)) throw new Error('stateDatabasePath must be absolute');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // 先以 0600 建空文件，避免 SQLite 按默认 umask 创建可被他人读取的状态库。
    try { closeSync(openSync(path, 'wx', 0o600)); }
    catch (fault) { if (fault.code !== 'EEXIST') throw fault; }
  }
  const db = new DatabaseSync(path);
  try {
    const storedApplication = db.prepare('PRAGMA application_id').get().application_id;
    const storedVersion = db.prepare('PRAGMA user_version').get().user_version;
    if (storedApplication !== 0 && storedApplication !== applicationId) throw new Error('PLAN_STORE_FOREIGN: 状态库属于其他应用，拒绝打开');
    if (storedApplication === 0 && userTables(db).length) throw new Error('PLAN_STORE_FOREIGN: 状态库含未知表，拒绝打开');
    if (storedApplication === applicationId && storedVersion !== schemaVersion) {
      throw new Error('PLAN_STORE_VERSION_UNSUPPORTED: 状态库版本 ' + storedVersion + '，本插件只支持 ' + schemaVersion);
    }
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
    if (storedApplication === 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(schemaSql);
        db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${schemaVersion}`);
        db.exec('COMMIT');
      } catch (fault) { db.exec('ROLLBACK'); throw fault; }
    }
    if (storedApplication === applicationId) refreshDispatchGuard(db);
    const store = new PlanStore(db);
    // 启动即校验所有未结束计划；已结束计划在被访问时才校验，不让历史坏记录阻断新任务。
    store.unfinishedPlans();
    return store;
  } catch (fault) {
    db.close();
    throw fault;
  }
}

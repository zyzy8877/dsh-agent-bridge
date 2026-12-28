import { stageStates } from './stage-states.mjs';
import { PlanRequestRejected } from './errors.mjs';
import { hostServiceNames } from './host-contract.mjs';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, stat, chmod, open, rename, unlink, readFile, writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';
import { createGzip, gzip, gunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const gzipBytes = promisify(gzip);
const gunzipBytes = promisify(gunzip);
const events = new Set([
  'plugin.starting', 'plugin.listening', 'plugin.ready', 'plugin.services.detached', 'plugin.stopping', 'plugin.stopped', 'plugin.start.failed', 'plugin.stop.failed',
  'mcp.call.started', 'mcp.call.completed', 'mcp.call.rejected', 'mcp.call.failed', 'mcp.request.rejected', 'mcp.transport.failed',
  'plan.created', 'plan.paused', 'plan.resumed', 'plan.replanned', 'plan.reviewed', 'stage.transition', 'stage.submitted', 'stage.dispatch.failed',
  'stage.reconcile.failed', 'stage.cancel.invalid_record', 'stage.observation.delayed', 'stage.agent.failed', 'queue.failed', 'queue.recovered', 'queue.resumed', 'plan.cancelled', 'plugin.services.failed',
  'diagnostics.exported', 'diagnostics.export.failed',
  'workspace.grouping.failed',
  'access.blocked', 'access.keys.invalid', 'host.contract.unsatisfied',
]);
// 日志只接受已知工具名；测试保证它与 MCP 实际提供的工具一致。
export const loggedTools = new Set(['harness_status', 'session_binding_get', 'session_create_and_bind', 'plan_submit', 'plan_list', 'plan_get', 'plan_record', 'plan_replan', 'plan_review', 'plan_pause', 'plan_resume', 'plan_cancel', 'stage_followup', 'stage_cancel', 'stage_review', 'plan_wait', 'stage_events', 'diagnostics_export']);
const states = new Set(Object.keys(stageStates));
const levels = new Set(['INFO', 'WARN', 'ERROR']);
const reasons = new Set(['authority', 'authentication', 'rate_limit', 'policy-format-unknown', 'backend-unsupported', 'endpoint', 'method', 'body_limit', 'invalid_request', 'validation', 'precondition', 'internal',
  'timeout', 'stale-cursor', 'session-changing']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const version = /^[0-9][0-9a-z.+-]{0,48}$/i;
const archivePattern = /^bridge-[0-9TZ-]+-[0-9a-f-]+\.jsonl(?:\.gz)?$/;
const bundlePattern = /^diagnostics-[0-9TZ-]+-[0-9a-f-]+\.json\.gz$/;
// 日志里只保留本插件模块的调用位置，依赖库一律记为 [dependency]；写入与导出时都按这一份清单校验。
const ownModules = new Set(['index.js', 'index.mjs', 'queue.mjs', 'records.mjs', 'harness.mjs', 'mcp.mjs', 'diagnostics.mjs', 'plan-store.mjs',
  'access-guard.mjs', 'access-keys.mjs', 'host-compat.mjs', 'host-contract.mjs', 'errors.mjs', 'stage-states.mjs', 'plan-status.mjs', 'plan-views.mjs',
  'session-bindings.mjs', 'workspace-registrations.mjs', 'evidence.mjs', 'contracts.mjs']);
const ownFrame = frame => {
  const matched = /^(.+):\d+:\d+$/.exec(frame);
  return Boolean(matched) && (matched[1] === '[dependency]' || ownModules.has(matched[1]));
};

export function summarizeFault(fault) {
  const errorName = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ZodError', 'PlanRequestRejected', 'AggregateError', 'EventShapeChanged', 'SessionObservationDelayed'].includes(fault?.name) ? fault.name : 'Error';
  const errorCode = typeof fault?.code === 'string' && /^(?:E[A-Z0-9_]{1,40}|ERR_[A-Z0-9_]{1,48})$/.test(fault.code) ? fault.code : null;
  const frames = String(fault?.stack ?? '').split('\n').slice(1, 13).flatMap(line => {
    const matched = line.match(/([A-Za-z0-9_.-]+\.(?:mjs|cjs|js|ts)):(\d+):(\d+)\)?$/);
    return matched ? [(ownModules.has(matched[1]) ? matched[1] : '[dependency]') + ':' + matched[2] + ':' + matched[3]] : [];
  });
  return { error_name: errorName, error_code: errorCode, error_frames: frames };
}

function safeFields(fields) {
  const safe = {};
  for (const key of ['harness_version', 'tested_harness_version']) if (version.test(fields[key] ?? '')) safe[key] = fields[key];
  for (const key of ['call_id', 'plan_id', 'stage_id', 'session_id', 'request_id']) {
    if (typeof fields[key] === 'string' && uuid.test(fields[key])) safe[key] = fields[key];
  }
  for (const key of ['duration_ms', 'revision', 'cursor', 'port', 'event_count', 'byte_count', 'plan_count', 'missing_count']) {
    if (Number.isFinite(fields[key]) && fields[key] >= -1) safe[key] = Math.round(fields[key]);
  }
  for (const key of ['execution_state', 'previous_state']) if (states.has(fields[key])) safe[key] = fields[key];
  if (['pending', 'passed', 'changes_requested'].includes(fields.review_state)) safe.review_state = fields.review_state;
  if (['pass', 'revise'].includes(fields.review_verdict)) safe.review_verdict = fields.review_verdict;
  if (loggedTools.has(fields.tool_name)) safe.tool_name = fields.tool_name;
  if (typeof fields.access_key === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(fields.access_key)) safe.access_key = fields.access_key;
  if (typeof fields.peer === 'string' && isIP(fields.peer)) safe.peer = fields.peer;
  if (Number.isInteger(fields.failure_count) && fields.failure_count >= 0) safe.failure_count = fields.failure_count;
  if (reasons.has(fields.reason)) safe.reason = fields.reason;
  if (Number.isInteger(fields.http_status) && fields.http_status >= 100 && fields.http_status <= 599) safe.http_status = fields.http_status;
  if (fields.fault) Object.assign(safe, summarizeFault(fields.fault));
  else if (fields.error_name) {
    // Revalidate persisted metadata so edited or corrupt logs cannot inject
    // arbitrary text into an export.
    const normalized = summarizeFault({ name: fields.error_name, code: fields.error_code });
    normalized.error_frames = Array.isArray(fields.error_frames) ? fields.error_frames.filter(frame => typeof frame === 'string' && ownFrame(frame)).slice(0, 12) : [];
    Object.assign(safe, normalized);
  }
  return safe;
}

function safeRecord(candidate) {
  if (!events.has(candidate.event) || !levels.has(candidate.level) || !uuid.test(candidate.boot_id ?? '') || !version.test(candidate.plugin_version ?? '')
    || typeof candidate.timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(candidate.timestamp)) return null;
  return {
    timestamp: candidate.timestamp, level: candidate.level, event: candidate.event, boot_id: candidate.boot_id,
    plugin_version: candidate.plugin_version, ...safeFields(candidate),
  };
}

export const silentJournal = Object.freeze({
  record() {},
  state: () => ({ available: false }),
  async exportBundle() { throw new PlanRequestRejected('Diagnostics are unavailable'); },
});

export class DiagnosticJournal {
  constructor({ directory, pluginVersion, maxFileBytes = 1024 * 1024, retentionDays = 7, retainedArchives = 5, retainedBundles = 3, onFailure = () => {} }) {
    this.directory = directory;
    this.bundleDirectory = join(directory, 'bundles');
    this.activePath = join(directory, 'bridge.jsonl');
    this.pluginVersion = pluginVersion;
    this.bootId = randomUUID();
    this.maxFileBytes = maxFileBytes;
    this.retentionDays = retentionDays;
    this.retainedArchives = retainedArchives;
    this.retainedBundles = retainedBundles;
    this.onFailure = onFailure;
    this.pending = Promise.resolve();
    this.pendingRecords = 0;
    this.droppedEvents = 0;
    this.writeFault = null;
    this.opened = false;
    this.closed = false;
    this.activeBytes = 0;
    this.activeDay = '';
    this.lastPrunedDay = '';
  }

  async initialize() {
    try { await this.prepareDirectory(); }
    catch (fault) { this.captureWriteFault(fault); }
    return this;
  }

  async prepareDirectory() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    await mkdir(this.bundleDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.bundleDirectory, 0o700);
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (entry.isFile() && archivePattern.test(entry.name) && entry.name.endsWith('.jsonl')) await this.compressArchive(join(this.directory, entry.name));
    }
    try {
      const active = await stat(this.activePath);
      await chmod(this.activePath, 0o600);
      this.activeBytes = active.size;
      this.activeDay = active.mtime.toISOString().slice(0, 10);
      if (active.size) {
        const file = await open(this.activePath, constants.O_RDWR | constants.O_NOFOLLOW);
        try {
          const tail = Buffer.alloc(1);
          await file.read(tail, 0, 1, active.size - 1);
          if (tail[0] !== 10) { await file.write(Buffer.from('\n'), 0, 1, active.size); this.activeBytes += 1; }
        } finally { await file.close(); }
      }
    } catch (fault) { if (fault.code !== 'ENOENT') throw fault; }
    await this.prune();
    this.opened = true;
  }

  captureWriteFault(fault) {
    const firstFailure = !this.writeFault;
    this.writeFault = summarizeFault(fault);
    if (firstFailure) {
      try { this.onFailure(this.writeFault); } catch {}
    }
  }

  state() {
    return {
      available: this.opened && !this.writeFault && !this.closed, directory: this.directory,
      max_file_bytes: this.maxFileBytes, retention_days: this.retentionDays,
      retained_archives: this.retainedArchives, retained_bundles: this.retainedBundles,
      dropped_events: this.droppedEvents, pending_records: this.pendingRecords, write_failure: this.writeFault,
    };
  }

  record(level, event, fields = {}) {
    if (this.closed || this.pendingRecords >= 512) { this.droppedEvents += 1; return; }
    const entry = safeRecord({
      timestamp: new Date().toISOString(), level, event, boot_id: this.bootId,
      plugin_version: this.pluginVersion, ...safeFields(fields),
    });
    if (!entry) { this.droppedEvents += 1; return; }
    const line = JSON.stringify(entry) + '\n';
    this.pendingRecords += 1;
    this.pending = this.pending.then(async () => {
      try {
        if (!this.opened) await this.prepareDirectory();
        await this.appendLine(line);
        this.writeFault = null;
      } catch (fault) {
        this.droppedEvents += 1;
        this.captureWriteFault(fault);
      } finally { this.pendingRecords -= 1; }
    });
  }

  async appendLine(line) {
    const today = new Date().toISOString().slice(0, 10);
    const lineBytes = Buffer.byteLength(line);
    if (this.activeBytes && (this.activeBytes + lineBytes > this.maxFileBytes || this.activeDay !== today)) {
      const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
      const archive = join(this.directory, 'bridge-' + stamp + '-' + randomUUID() + '.jsonl');
      await rename(this.activePath, archive);
      this.activeBytes = 0;
      try { await this.compressArchive(archive); }
      finally { await this.prune(); }
    }
    const file = await open(this.activePath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(line); }
    finally { await file.close(); }
    this.activeBytes += lineBytes;
    this.activeDay = today;
    if (this.lastPrunedDay !== today) await this.prune();
  }

  async compressArchive(archive) {
    const modified = (await stat(archive)).mtime;
    const compressed = archive + '.gz';
    const temporary = compressed + '.part';
    // The uncompressed source remains until the complete gzip is published.
    // A restart can safely retry a rotation interrupted at any prior point.
    await unlink(temporary).catch(fault => { if (fault.code !== 'ENOENT') throw fault; });
    await pipeline(createReadStream(archive), createGzip(), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    await rename(temporary, compressed);
    await utimes(compressed, modified, modified);
    await unlink(archive);
  }

  async pruneFiles(directory, pattern, keep) {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && pattern.test(entry.name)) {
        const path = join(directory, entry.name);
        files.push({ path, modified: (await stat(path)).mtimeMs });
      }
    }
    files.sort((first, second) => second.modified - first.modified || second.path.localeCompare(first.path));
    const cutoff = Date.now() - this.retentionDays * 86400000;
    for (const [index, file] of files.entries()) if (index >= keep || file.modified < cutoff) await unlink(file.path);
  }

  async prune() {
    await this.pruneFiles(this.directory, archivePattern, this.retainedArchives);
    await this.pruneFiles(this.bundleDirectory, bundlePattern, this.retainedBundles);
    this.lastPrunedDay = new Date().toISOString().slice(0, 10);
  }

  async flush() {
    await this.pending;
    if (!this.opened || this.writeFault) return;
    try {
      // Windows 的 FlushFileBuffers 需要可写句柄。仅打开现有日志，不创建或截断。
      const file = await open(this.activePath, constants.O_WRONLY | constants.O_NOFOLLOW);
      try { await file.sync(); } finally { await file.close(); }
    } catch (fault) { if (fault.code !== 'ENOENT') this.captureWriteFault(fault); }
  }

  exportBundle(snapshot, planId) {
    // Serialize export with append/rotation so no source disappears halfway
    // through a diagnostic capture.
    const exported = this.pending.then(async () => {
      if (!this.opened || this.writeFault) throw new PlanRequestRejected('Diagnostic storage is unavailable; inspect harness_status.logging');
      await this.prune();
      const records = [];
      let skippedRecords = 0;
      let readBytes = 0;
      const readFailures = [];
      const names = (await readdir(this.directory, { withFileTypes: true }))
        .filter(entry => entry.isFile() && (entry.name === 'bridge.jsonl' || archivePattern.test(entry.name))).map(entry => entry.name).sort();
      for (const filename of names) {
        try {
          const compressed = await readFile(join(this.directory, filename));
          const bytes = filename.endsWith('.gz') ? await gunzipBytes(compressed, { maxOutputLength: 8 * 1024 * 1024 }) : compressed;
          readBytes += bytes.length;
          if (readBytes > 8 * 1024 * 1024) throw new PlanRequestRejected('Retained logs exceed the 8 MiB export limit; lower retention before exporting');
          for (const line of bytes.toString('utf8').split('\n')) {
            if (!line) continue;
            let entry;
            try { entry = safeRecord(JSON.parse(line)); } catch {}
            if (!entry) { skippedRecords += 1; continue; }
            if (Date.parse(entry.timestamp) < Date.now() - this.retentionDays * 86400000) continue;
            if (planId && entry.plan_id !== planId) continue;
            const { peer, access_key, ...exported } = entry;
            records.push(exported);
          }
        } catch (fault) {
          if (fault instanceof PlanRequestRejected) throw fault;
          readFailures.push({ archive_name: filename, ...summarizeFault(fault) });
        }
      }
      records.sort((first, second) => first.timestamp.localeCompare(second.timestamp));
      const capture = {
        format_version: 1, created_at: new Date().toISOString(), privacy: 'metadata-only; no prompts, replies, credentials, raw paths or tool arguments',
        runtime: {
          plugin_version: this.pluginVersion,
          harness_version: version.test(snapshot.harness_version ?? '') ? snapshot.harness_version : 'unknown',
          node_version: process.versions.node, platform: process.platform, architecture: process.arch,
          uptime_seconds: Math.round(process.uptime()), compatible: snapshot.compatible === true,
          missing_services: (snapshot.missing_services ?? []).filter(service => hostServiceNames.includes(service)),
        },
        plans: snapshot.plans,
        logging: {
          retained_archives: this.retainedArchives, retention_days: this.retentionDays,
          dropped_events: this.droppedEvents, skipped_records: skippedRecords, read_failures: readFailures,
        },
        events: records,
      };
      const json = Buffer.from(JSON.stringify(capture));
      if (json.length > 8 * 1024 * 1024) throw new PlanRequestRejected('Diagnostic bundle exceeds 8 MiB; export one plan');
      const bytes = await gzipBytes(json);
      const filename = 'diagnostics-' + new Date().toISOString().replaceAll(/[:.]/g, '-') + '-' + randomUUID() + '.json.gz';
      const path = join(this.bundleDirectory, filename);
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
      await this.prune();
      return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), event_count: records.length, skipped_records: skippedRecords, read_failure_count: readFailures.length };
    });
    this.pending = exported.catch(() => {});
    return exported;
  }

  async close() {
    this.closed = true;
    await this.flush();
  }
}

import { readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { updateJobWithCenters } from './center-queue.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const defaultEnvFile = 'C:/Users/woori/.membership-order/worker.env';
export function loadEnvironment(file = defaultEnvFile) {
  const env = { ...process.env };
  for (const line of readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) throw new Error('환경 파일 형식 오류');
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    env[match[1]] = value;
  }
  env.FIREBASE_SERVICE_ACCOUNT_JSON = readFileSync(resolve(dirname(file), env.FIREBASE_SERVICE_ACCOUNT_FILE), 'utf8');
  env.B2B_HTTP_PYTHON = 'C:/Users/woori/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe';
  return env;
}
export function eligible(id, job, env, now = Date.now()) {
  const norm = value => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const bofeel = value => ['보필', 'bofeel'].includes(norm(value));
  if (!/^[-0-9A-Za-z_]{1,64}$/.test(id) || !job || job.orderKind === 'UNASSIGNED_PARTS' || !['QUEUED', 'SUBMIT_QUEUED'].includes(job.status)) return false;
  if ((norm(job.sourceSystem) && !bofeel(job.sourceSystem)) || !Array.isArray(job.rows) || !job.rows.length ||
      !job.rows.every(row => row && row.orderKind !== 'UNASSIGNED_PARTS' && bofeel(norm(row.sourceSystem) ? row.sourceSystem : job.sourceSystem))) return false;
  if (!job.scheduledPreparation) return true;
  const time = Date.parse(job.scheduledPreparation.runAt);
  return env.ENABLE_ORDER_PREPARATION_SCHEDULING === 'true' && (job.status === 'SUBMIT_QUEUED' || !Number.isFinite(time) || time <= now);
}
export const generation = job => [job.status, job.dashboardReview?.submissionRequestId || '', job.dashboardReview?.updatedAt || job.updatedAt || ''].join('|');

// 자식 종료가 확인된 자기 실행만 복구한다. 제출 잠금·원장은 수정하지 않는다.
export async function recoverAttempt(database, queuePath, attempt) {
  const ref = database.ref(queuePath.split('/').slice(0, -1).join('/'));
  let transactionError;
  const result = await ref.transaction(root => {
    transactionError = undefined;
    if (root === null) return root;
    const job = root.jobs?.[attempt.id];
    if (job?.status !== 'RUNNING' || job.localDaemonAttempt !== attempt.token) return;
    const submit = job.executionMode === 'SUBMIT' || job.claimedFromStatus === 'SUBMIT_QUEUED';
    const at = new Date().toISOString();
    const reason = submit ? '로컬 워커 종료: 제출 결과 UNKNOWN 가능성. 원장·주문내역 수동 확인 전 재시도 금지.' : '로컬 워커 종료: 준비 중단. 장바구니 확인 후 사람이 다시 요청해야 합니다.';
    const report = { startedAt: job.localStartedAt || at, finishedAt: at, totalRows: (job.rows || []).length, successRows: 0, failedRows: 0, holdRows: (job.rows || []).length, submittedRows: 0, shippingNoticeRows: 0, reviewState: 'ON_HOLD', workerId: job.workerId || '', details: (job.rows || []).map((row, index) => ({ lineNo: row.lineNo ?? index + 1, status: 'HOLD', reason, ...(submit ? { submissionState: 'UNKNOWN' } : {}) })) };
    const patch = {
      status: 'HOLD', updatedAt: at,
      error: submit ? '로컬 워커 종료: 제출 결과 UNKNOWN 가능성. 원장·주문내역 수동 확인 전 재시도 금지.' : '로컬 워커 종료: 준비 중단. 장바구니 확인 후 사람이 다시 요청해야 합니다.',
      ...(submit ? { localRecovery: { state: 'UNKNOWN', at }, submission: { ...(job.submission || {}), rows: { ...(job.submission?.rows || {}), localDaemonRecovery: { state: 'UNKNOWN', reason: '로컬 실행 중단: 수동 주문 확인 필요', startedAt: at } } } } : {}),
      report, dashboardReview: { state: 'ON_HOLD', required: true, finalSubmissionApproved: false, updatedAt: at },
    };
    try {
      const next = updateJobWithCenters(structuredClone(root), attempt.id, patch, at, true);
      next.jobs[attempt.id].report = report; // 센터 반납 시 초기화된 보고서 대신 중단 사유를 표시한다.
      return next;
    } catch {
      // 센터 불일치 복구에서는 예약을 반납하거나 원장을 바꾸지 않고 작업만 보류한다.
      try {
        root.jobs[attempt.id] = { ...job, ...patch, localRecovery: { state: submit ? 'UNKNOWN' : 'RECOVERY_FAILED', at } };
        return root;
      } catch (error) { transactionError = error; return; }
    }
  }, undefined, false);
  if (transactionError) throw new Error('복구 트랜잭션 실패');
  return result?.committed === true;
}

// 운영 페이지가 회사 PC의 마지막 응답 시각을 볼 수 있게 큐 옆 경로에 짧은 상태만 남긴다.
// 작업 내용·고객정보·비밀값은 넣지 않는다. 서비스 계정(Admin SDK)으로만 쓴다.
export const HEARTBEAT_INTERVAL_MS = 60_000;
export function heartbeatPath(queuePath = 'order-ops/jobs') {
  const parts = String(queuePath).split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('큐 경로 형식 오류');
  return [...parts.slice(0, -1), 'worker-status', 'local-daemon'].join('/');
}
export function heartbeatValue({ busy = false, startedAt, now = new Date() } = {}) {
  return { lastSeenAt: now.toISOString(), state: busy ? 'RUNNING' : 'IDLE', ...(startedAt ? { startedAt } : {}) };
}
export function startHeartbeat({ database, queuePath, isBusy = () => false, intervalMs = HEARTBEAT_INTERVAL_MS, schedule = setInterval, now = () => new Date() }) {
  const ref = database.ref(heartbeatPath(queuePath));
  const startedAt = now().toISOString();
  // 기록 실패는 주문 처리에 영향을 주지 않는다. 페이지는 기록이 오래되면 응답 없음으로 표시한다.
  const beat = () => Promise.resolve().then(() => ref.set(heartbeatValue({ busy: isBusy(), startedAt, now: now() }))).catch(() => undefined);
  beat();
  const timer = schedule(beat, intervalMs);
  timer?.unref?.();
  return { beat, timer };
}

export function createDispatcher({ database, env, spawnWorker = spawn, journal, log, recover = recoverAttempt }) {
  const jobs = new Map();
  let busy = false, stopped = false;
  async function drain() {
    if (busy || stopped) return;
    busy = true;
    try {
      for (const [id, job] of [...jobs].sort(([a], [b]) => a.localeCompare(b))) {
        if (stopped) break;
        if (!eligible(id, job, env) || journal.data.seen[id] === generation(job)) continue;
        const started = Date.now();
        const attempt = { id, token: randomUUID(), generation: generation(job), pid: null };
        // 시작 전 디스크에 기록. 이 사이 죽으면 자동 복구 대신 운영자 확인을 요구한다.
        journal.data.active = attempt;
        journal.data.seen[id] = attempt.generation;
        journal.save();
        log(id, 'STARTING', 0);
        await new Promise((done, reject) => {
          let child;
          try {
            child = spawnWorker(process.execPath, [join(here, 'dist/index.js')], {
              cwd: here, env: { ...env, ORDER_JOB_ID: id, LOCAL_DAEMON_ATTEMPT: attempt.token }, windowsHide: true, stdio: 'ignore',
            });
            attempt.pid = child.pid || null;
            journal.save();
          } catch { reject(new Error('워커 시작 실패')); return; }
          child.once('error', () => reject(new Error('워커 시작 실패')));
          child.once('close', done);
        });
        const interrupted = await recover(database, env.FIREBASE_QUEUE_PATH || 'order-ops/jobs', attempt);
        journal.data.active = null;
        if (interrupted) journal.data.blocked = true;
        journal.save();
        if (interrupted) throw new Error('중단된 작업의 장바구니 수동 확인 필요');
        log(id, 'FINISHED', Date.now() - started);
      }
    } catch {
      stopped = true;
      log('', 'DAEMON_FAILED', 0);
      // 복구 실패 시 다음 작업을 시작하지 않는다. 스케줄러가 재시작한다.
      process.exitCode = 1;
      throw new Error('로컬 감시기 중단');
    } finally { busy = false; }
  }
  return {
    update(id, job) { if (job) jobs.set(id, job); else jobs.delete(id); },
    drain,
    isBusy() { return busy; },
    stop() { stopped = true; return !busy; },
  };
}

export async function main() {
  const localDir = dirname(process.argv[2] || defaultEnvFile);
  mkdirSync(join(localDir, 'logs'), { recursive: true });
  const log = (id, status, durationMs) => appendFileSync(join(localDir, 'logs', `${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ at: new Date().toISOString(), jobId: id, status, durationMs }) + '\n');
  const stop = status => { log('', status, 0); throw new Error(status); };
  try {
  const env = loadEnvironment(process.argv[2] || defaultEnvFile);
  // OS 소켓 독점: 오래된 PID 파일 때문에 중복 실행하지 않는다.
  const singleton = createServer();
  await new Promise((ok, fail) => { singleton.once('error', () => { log('', 'DAEMON_ALREADY_RUNNING', 0); fail(new Error('포트 사용 중')); }); singleton.listen(17463, '127.0.0.1', ok); });
  const file = join(localDir, 'local-daemon-state.json');
  const journal = { data: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { seen: {}, active: null }, save() {
    writeFileSync(file + '.tmp', JSON.stringify(this.data)); renameSync(file + '.tmp', file);
  } };
  const { initializeApp, cert } = await import('firebase-admin/app');
  const { getDatabase } = await import('firebase-admin/database');
  initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON)), databaseURL: env.FIREBASE_DATABASE_URL });
  const database = getDatabase();
  const queuePath = env.FIREBASE_QUEUE_PATH || 'order-ops/jobs';
  if (journal.data.blocked) stop('DAEMON_BLOCKED');
  if (journal.data.active) {
    const attempt = journal.data.active;
    if (!attempt.pid) stop('DAEMON_START_UNCERTAIN');
    let alive = true;
    try { process.kill(attempt.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    if (alive) stop('DAEMON_WAIT_CHILD');
    const interrupted = await recoverAttempt(database, queuePath, attempt);
    journal.data.active = null;
    if (interrupted) journal.data.blocked = true;
    journal.save();
    if (interrupted) stop('DAEMON_BLOCKED');
  }
  const dispatcher = createDispatcher({ database, env, journal, log });
  const fail = () => { log('', 'DAEMON_FAILED', 0); process.exit(1); };
  const stopFile = join(localDir, 'local-daemon-stop');
  const tick = () => {
    if (existsSync(stopFile)) {
      if (dispatcher.stop()) { log('', 'DAEMON_STOPPED', 0); process.exit(0); }
      return;
    }
    dispatcher.drain().catch(fail);
  };
  const ref = database.ref(queuePath);
  for (const event of ['child_added', 'child_changed', 'child_removed']) ref.on(event, snapshot => {
    dispatcher.update(snapshot.key, event === 'child_removed' ? null : snapshot.val()); tick();
  }, fail);
  setInterval(tick, 1000); // 예약 시각 도달도 확인. 큐 읽기는 실시간 구독만 사용한다.
  startHeartbeat({ database, queuePath, isBusy: () => dispatcher.isBusy() });
  log('', 'DAEMON_READY', 0);
  } catch { log('', 'DAEMON_START_FAILED', 0); throw new Error('감시기 시작 실패'); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(() => process.exit(1));

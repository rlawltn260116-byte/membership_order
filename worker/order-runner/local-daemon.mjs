import { readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { updateJobWithCenters } from './center-queue.mjs';
import { defaultEnvFile, loadEnvironmentDetailed, SecretVaultError } from './secret-vault.mjs';
import { createLoginGuard } from './login-guard.mjs';
import { eroumPreparationJob, eroumSubmissionJob } from './b2b-orders.mjs';
import { isEcountJob } from './ecount-guard.mjs';
import { applyRecipientRetention, isRecipientPurged, retentionSummary, RECIPIENT_RETENTION_LIMIT } from './recipient-retention.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export { defaultEnvFile };
// 비밀값은 Windows 암호화 보관소(secret-vault.mjs)를 우선 읽는다. 보관소가 없을 때만 기존 평문 worker.env를 쓴다.
export function loadEnvironment(file = defaultEnvFile, options) {
  return loadEnvironmentDetailed(file, options).env;
}
export function eligible(id, job, env, now = Date.now()) {
  const norm = value => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const bofeel = value => ['보필', 'bofeel'].includes(norm(value));
  // 이카운트 업체 작업은 이번 단계에서 감시기가 집어 들지 않는다(보필·이로움 판별은 그대로).
  if (!/^[-0-9A-Za-z_]{1,64}$/.test(id) || !job || isEcountJob(job) || isRecipientPurged(job) || job.orderKind === 'UNASSIGNED_PARTS' || !['QUEUED', 'SUBMIT_QUEUED'].includes(job.status)) return false;
  const bofeelJob = (!norm(job.sourceSystem) || bofeel(job.sourceSystem)) && Array.isArray(job.rows) && job.rows.length > 0 &&
    job.rows.every(row => row && row.orderKind !== 'UNASSIGNED_PARTS' && bofeel(norm(row.sourceSystem) ? row.sourceSystem : job.sourceSystem));
  if (!bofeelJob && !eroumPreparationJob(job, env) && !eroumSubmissionJob(job, env)) return false;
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

// 수령인 정보 자동 삭제(완료 후 90일). 1시간마다 확인하고 마지막 실행이 하루 안이면 건너뛴다.
// 상태 기록에는 시각·모드·건수·이유 코드만 남긴다. 실패해도 주문 처리에는 영향을 주지 않는다.
export const RETENTION_CHECK_MS = 60 * 60_000;
export const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
export const RETENTION_FIRST_DELAY_MS = 2 * 60_000;
export function retentionStatusPath(queuePath = 'order-ops/jobs') {
  return [...heartbeatPath(queuePath).split('/').slice(0, -1), 'recipient-retention'].join('/');
}
const parentPath = queuePath => queuePath.split('/').filter(Boolean).slice(0, -1).join('/');
export function retentionMode(env = {}) {
  const mode = String(env.RECIPIENT_RETENTION_MODE ?? '').trim().toLowerCase();
  return ['off', 'preview'].includes(mode) ? mode : 'apply';
}
// 감시기 자신이 만드는 임시 파일만 지운다(원자적 저장 중 비정상 종료로 남은 .tmp). 사람이 둔 파일은 건드리지 않는다.
export const DAEMON_TEMP_FILES = Object.freeze(['local-daemon-state.json.tmp', 'login-stop.json.tmp']);
export function cleanupDaemonTempFiles(localDir, { now = Date.now(), minAgeMs = 10 * 60_000 } = {}) {
  const removed = [];
  for (const name of DAEMON_TEMP_FILES) {
    const file = join(localDir, name);
    try {
      if (existsSync(file) && now - statSync(file).mtimeMs >= minAgeMs) { unlinkSync(file); removed.push(name); }
    } catch { /* 다음 실행에서 다시 시도한다. */ }
  }
  return removed;
}
// preview는 읽기만 한다. apply는 order-ops 공통 부모에서 트랜잭션한다.
export async function runRecipientRetention({ database, queuePath = 'order-ops/jobs', mode = 'apply', now = () => new Date(), force = false }) {
  if (mode === 'off') return { state: 'OFF' };
  const statusRef = database.ref(retentionStatusPath(queuePath));
  const started = now();
  if (!force) {
    const last = (await statusRef.get()).val();
    const lastAt = Date.parse(last?.lastRunAt ?? '');
    // 한도만큼 지웠다면 남은 대상이 있을 수 있어 다음 확인 때 이어서 한다.
    if (last?.mode === mode && !(last.purged >= RECIPIENT_RETENTION_LIMIT) && Number.isFinite(lastAt) && started.getTime() - lastAt >= 0 && started.getTime() - lastAt < RETENTION_INTERVAL_MS) return { state: 'NOT_DUE' };
  }
  const rootRef = database.ref(parentPath(queuePath));
  let purgedIds = [], summary;
  if (mode === 'preview') {
    summary = retentionSummary((await rootRef.get()).val() || {}, started.getTime());
  } else {
    const result = await rootRef.transaction(root => {
      purgedIds = [];
      if (root === null) return root;
      summary = retentionSummary(root, started.getTime());
      if (!summary.due) return; // 지울 대상이 없으면 쓰지 않는다.
      const applied = applyRecipientRetention(root, started);
      purgedIds = applied.purgedIds;
      return purgedIds.length ? applied.root : undefined;
    }, undefined, false);
    if (!result?.committed) purgedIds = [];
  }
  const value = { lastRunAt: started.toISOString(), mode, purged: purgedIds.length, due: summary?.due ?? 0,
    kept: summary?.keptTotal ?? 0, keptByReason: summary?.kept ?? {}, retentionDays: summary?.retentionDays ?? 90 };
  await statusRef.set(value);
  return { state: 'DONE', ...value, purgedIds };
}
export function startRecipientRetention({ database, queuePath, env = {}, isBusy = () => false, log = () => {}, localDir, schedule = setInterval, delay = setTimeout, now = () => new Date() }) {
  const mode = retentionMode(env);
  let running = false;
  const check = async () => {
    if (running || isBusy()) return; // 주문 처리 중에는 다음 확인으로 미룬다.
    running = true;
    try {
      if (localDir) { const removed = cleanupDaemonTempFiles(localDir, { now: now().getTime() }); if (removed.length) log('', 'DAEMON_TEMP_CLEANED', 0, { keys: removed }); }
      const result = await runRecipientRetention({ database, queuePath, mode, now });
      if (result.state === 'DONE') log('', 'RECIPIENT_RETENTION_DONE', 0, { mode, purged: result.purged, kept: result.kept, due: result.due });
    } catch {
      log('', 'RECIPIENT_RETENTION_FAILED', 0, { mode });
    } finally { running = false; }
  };
  if (mode === 'off') return { check, mode };
  const first = delay(() => { check(); }, RETENTION_FIRST_DELAY_MS);
  first?.unref?.();
  const timer = schedule(() => { check(); }, RETENTION_CHECK_MS);
  timer?.unref?.();
  return { check, mode, timer };
}

// 로그인 정지 확인 간격. 새 작업을 시작하기 직전에는 간격과 관계없이 항상 확인한다.
export const LOGIN_GUARD_RECHECK_MS = 10_000;
export function createDispatcher({ database, env, spawnWorker = spawn, journal, log, recover = recoverAttempt, loginGuard, refreshEnvironment = () => env, now = Date.now }) {
  const jobs = new Map();
  let busy = false, stopped = false, guardBlocked = false, guardCheckedAt = -Infinity;
  const waiting = () => [...jobs].some(([id, job]) => eligible(id, job, env) && journal.data.seen[id] !== generation(job));
  async function loginBlocked() {
    guardBlocked = await loginGuard.blocked();
    guardCheckedAt = now();
    return guardBlocked;
  }
  async function drain() {
    if (busy || stopped) return;
    // 할 일이 없거나 이미 멈춘 동안에는 1초마다 DB를 읽고 쓰지 않는다. 멈춤은 다시 확인할 때까지 유지된다.
    if (loginGuard && (guardBlocked || !waiting()) && now() - guardCheckedAt < LOGIN_GUARD_RECHECK_MS) return;
    busy = true;
    try {
      if (loginGuard && await loginBlocked()) return;
      for (const [id, job] of [...jobs].sort(([a], [b]) => a.localeCompare(b))) {
        if (stopped) break;
        if (!eligible(id, job, env) || journal.data.seen[id] === generation(job)) continue;
        if (loginGuard && await loginBlocked()) break;
        const workerEnv = refreshEnvironment();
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
              cwd: here, env: { ...workerEnv, ORDER_JOB_ID: id, LOCAL_DAEMON_ATTEMPT: attempt.token }, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            });
            attempt.pid = child.pid || null;
            journal.save();
          } catch { reject(new Error('워커 시작 실패')); return; }
          child.once('error', () => reject(new Error('워커 시작 실패')));
          child.on('message', message => { if (message?.type === 'LOGIN_STOP') loginGuard?.trip(message.reason); });
          child.once('close', done);
        });
        if (loginGuard) await loginBlocked();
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
  // extra에는 이유 코드와 키 이름만 넣는다. 값은 기록하지 않는다.
  const log = (id, status, durationMs, extra = {}) => appendFileSync(join(localDir, 'logs', `${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ at: new Date().toISOString(), jobId: id, status, durationMs, ...extra }) + '\n');
  const stop = status => { log('', status, 0); throw new Error(status); };
  try {
  let loaded;
  try { loaded = loadEnvironmentDetailed(process.argv[2] || defaultEnvFile); } catch (error) {
    if (!(error instanceof SecretVaultError)) throw error;
    // 보관소가 있는데 풀리지 않으면 평문으로 넘어가지 않고 이유를 남긴 뒤 멈춘다.
    log('', 'SECRET_VAULT_FAILED', 0, { reason: error.code, keys: error.keys });
    throw error;
  }
  const { env, source: secretSource, leftovers, absent, eroumMissing = [] } = loaded;
  if (leftovers.length) log('', 'PLAINTEXT_SECRETS_REMAIN', 0, { keys: leftovers });
  // 준비 전용 보관소: 제출용 값이 없으면 기존처럼 워커가 제출을 HOLD한다. 키 이름만 남긴다.
  if (absent.length) log('', 'SUBMISSION_SECRETS_ABSENT', 0, { keys: absent });
  // 이로움 준비가 켜졌는데 로그인 값이 없으면 키 이름만 남긴다. 이로움 작업은 로그인 없이 HOLD되고 보필은 그대로다.
  if (eroumMissing.length) log('', 'EROUM_LOGIN_SETTINGS_ABSENT', 0, { keys: eroumMissing });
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
  const guardFile = join(localDir, 'login-stop.json');
  const loginGuard = createLoginGuard({ database, queuePath, file: guardFile });
  const dispatcher = createDispatcher({ database, env, journal, log, loginGuard,
    refreshEnvironment: () => ({ ...loadEnvironment(process.argv[2] || defaultEnvFile), LOCAL_LOGIN_GUARD_FILE: guardFile }) });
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
  startRecipientRetention({ database, queuePath, env, isBusy: () => dispatcher.isBusy(), log, localDir });
  log('', 'DAEMON_READY', 0, { secretSource });
  } catch (error) {
    log('', 'DAEMON_START_FAILED', 0);
    const failure = new Error('감시기 시작 실패');
    if (error?.exitCode) failure.exitCode = error.exitCode; // 결정적 보관소 오류는 실행기가 재시작하지 않는다.
    throw failure;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => process.exit(error?.exitCode || 1));

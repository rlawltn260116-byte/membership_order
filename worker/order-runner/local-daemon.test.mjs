import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { eligible, createDispatcher, recoverAttempt, heartbeatPath, heartbeatValue, startHeartbeat } from './local-daemon.mjs';
const job = (patch = {}) => ({ status: 'QUEUED', sourceSystem: '보필', rows: [{ sourceSystem: '보필' }], ...patch });
test('즉시실행기의 업체·부품·예약 선별과 동일', () => {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(new URL('../../scripts/order_dispatcher.gs', import.meta.url), 'utf8'), ctx);
  for (const candidate of [job(), job({ sourceSystem: '이로움' }), job({ rows: [] }), job({ orderKind: 'UNASSIGNED_PARTS' }), job({ rows: [{ sourceSystem: '보필', orderKind: 'UNASSIGNED_PARTS' }] }), job({ rows: [{ sourceSystem: '이로움' }] }), job({ sourceSystem: '', rows: [{ sourceSystem: '보필' }] })]) {
    assert.equal(eligible('a', candidate, {}), ctx.isBofeelJob_(candidate));
  }
  assert.equal(eligible('../a', job(), {}), false);
  assert.equal(eligible('a', job({ status: 'RUNNING' }), {}), false);
  assert.equal(eligible('a', job({ status: 'SUBMIT_QUEUED' }), {}), true);
  assert.equal(eligible('a', job({ scheduledPreparation: { runAt: 'invalid' } }), {}), false);
  assert.equal(eligible('a', job({ scheduledPreparation: { runAt: 'invalid' } }), { ENABLE_ORDER_PREPARATION_SCHEDULING: 'true' }), true);
  assert.equal(eligible('a', job({ scheduledPreparation: { runAt: '2099-01-01' } }), { ENABLE_ORDER_PREPARATION_SCHEDULING: 'true' }), false);
});
test('모의 spawn: 단일 실행·중복 이벤트 억제·새 요청 허용·비밀 로그 차단', async () => {
  const children = [], logs = [];
  const journal = { data: { seen: {}, active: null }, save() {} };
  const dispatcher = createDispatcher({ env: { BOFEEL_LOGIN_PASSWORD: 'secret' }, journal, database: {}, log: (...args) => logs.push(args), recover: async () => {}, spawnWorker(command, args, options) {
    assert.equal(options.windowsHide, true); assert.deepEqual(options.stdio, ['ignore', 'ignore', 'ignore', 'ipc']);
    const child = new EventEmitter(); child.pid = 123; children.push(child); return child;
  } });
  dispatcher.update('a', job()); dispatcher.update('b', job());
  const running = dispatcher.drain(); await dispatcher.drain();
  assert.equal(children.length, 1);
  dispatcher.update('a', job()); children[0].emit('close', 1);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(children.length, 2);
  children[1].emit('close', 0); await running; await dispatcher.drain(); assert.equal(children.length, 2);
  dispatcher.update('a', job({ updatedAt: 'new' })); const next = dispatcher.drain();
  assert.equal(children.length, 3); children[2].emit('close', 0); await next;
  assert.ok(!JSON.stringify(logs).includes('secret'));
});
test('모의 Firebase: 자기 RUNNING만 HOLD, 제출 UNKNOWN·기존 잠금 보존', async () => {
  let root;
  const database = { ref: () => ({ transaction: async fn => { root = fn(root) ?? root; } }) };
  root = { jobs: { a: job({ status: 'RUNNING', localDaemonAttempt: 'other' }) } };
  await recoverAttempt(database, 'order-ops/jobs', { id: 'a', token: 'own' }); assert.equal(root.jobs.a.status, 'RUNNING');
  root.jobs.a.localDaemonAttempt = 'own';
  await recoverAttempt(database, 'order-ops/jobs', { id: 'a', token: 'own' }); assert.equal(root.jobs.a.status, 'HOLD');
  root.jobs.a = job({ status: 'RUNNING', localDaemonAttempt: 'own', executionMode: 'SUBMIT', submission: { rows: { 1: { state: 'SUBMITTING' } } } });
  await recoverAttempt(database, 'order-ops/jobs', { id: 'a', token: 'own' });
  assert.equal(root.jobs.a.submission.rows[1].state, 'SUBMITTING');
  assert.equal(root.jobs.a.submission.rows.localDaemonRecovery.state, 'UNKNOWN'); assert.equal(root.jobs.a.status, 'HOLD');
});
test('초기 null 다음 센터 불일치도 예외 없이 HOLD·보이는 사유·예약 보존', async () => {
  let root = { jobs: { a: job({ status: 'RUNNING', localDaemonAttempt: 'own', executionMode: 'SUBMIT', rows: [{ lineNo: 2, centerQueueId: 'missing' }] }) }, 'center-queue': { entries: {} } };
  const database = { ref: () => ({ transaction: async fn => {
    assert.equal(fn(null), null);
    const next = fn(root); assert.ok(next); root = next; return { committed: true };
  } }) };
  assert.equal(await recoverAttempt(database, 'order-ops/jobs', { id: 'a', token: 'own' }), true);
  assert.equal(root.jobs.a.status, 'HOLD');
  assert.equal(root.jobs.a.report.details[0].submissionState, 'UNKNOWN');
  assert.equal(root.jobs.a.localRecovery.state, 'UNKNOWN');
  assert.deepEqual(root['center-queue'].entries, {});
});
test('중지 요청은 다음 작업 접수를 막는다', async () => {
  let count = 0;
  const dispatcher = createDispatcher({ database: {}, env: {}, journal: { data: { seen: {} }, save() {} }, log() {}, spawnWorker() { count++; throw Error(); } });
  dispatcher.update('a', job()); assert.equal(dispatcher.stop(), true);
  await dispatcher.drain(); assert.equal(count, 0);
});

test('하트비트는 큐 옆 상태 경로에 시각·실행 여부만 쓰고 기록 실패는 무시한다', async () => {
  assert.equal(heartbeatPath('order-ops/jobs'), 'order-ops/worker-status/local-daemon');
  assert.throws(() => heartbeatPath('jobs'));
  const at = new Date('2026-12-22T01:00:00Z');
  assert.deepEqual(heartbeatValue({ busy: true, now: at }), { lastSeenAt: '2026-12-22T01:00:00.000Z', state: 'RUNNING' });
  const writes = []; let scheduled; let busy = false;
  const database = { ref(path) { return { set: async value => { writes.push({ path, value }); if (writes.length === 2) throw new Error('모의 쓰기 실패'); } }; } };
  const { beat } = startHeartbeat({ database, queuePath: 'order-ops/jobs', isBusy: () => busy, now: () => at,
    schedule: (fn, ms) => { scheduled = ms; return { unref() {} }; } });
  await new Promise(resolve => setImmediate(resolve));
  busy = true; await beat(); await beat();
  assert.equal(scheduled, 60_000);
  assert.deepEqual(writes.map(w => w.path), Array(3).fill('order-ops/worker-status/local-daemon'));
  assert.deepEqual(writes.map(w => w.value.state), ['IDLE', 'RUNNING', 'RUNNING']);
  // 비밀값·작업 내용·고객정보 키가 없다.
  for (const { value } of writes) assert.deepEqual(Object.keys(value).sort(), ['lastSeenAt', 'startedAt', 'state']);
});

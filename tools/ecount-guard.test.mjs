// 이카운트(명성실버케어) 작업이 제출·승인·실행 대기·옛 감시기·옛 GitHub 경로로 흘러가지 않는지 확인한다. 가짜 자료만 쓰고 외부 접근은 없다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isEcountJob, ecountSubmissionBlock, ecountTransitionProblem, ECOUNT_PENDING_NOTICE } from '../worker/order-runner/ecount-guard.mjs';
import { createJobWithCenters, updateJobWithCenters, prepareCenterEntries, uploadCenterEntries } from '../worker/order-runner/center-queue.mjs';
import { submissionProblem, runnableHttpJob } from '../worker/order-runner/b2b-orders.mjs';
import { approvalAmountProblem } from '../worker/order-runner/order-approval.mjs';
import { eligible, createDispatcher } from '../worker/order-runner/local-daemon.mjs';
import { applyRecipientRetention, retentionDecision } from '../worker/order-runner/recipient-retention.mjs';
import { dispatcherHarness } from './helpers/order-dispatcher-harness.mjs';
import { workerHarness } from './helpers/order-worker-harness.mjs';

const NOW = '2026-12-29T01:00:00.000Z';
const row = (patch = {}) => ({ lineNo: 2, sourceSystem: '명성실버케어', productName: '안전손잡이 DGP-0002', quantity: '1', status: 'READY',
  recipientName: '모의수취인A', recipientPhone: '01000000001', address: '서울시 가상구 모의로 1', memo: '모의 메모', ...patch });
const job = (patch = {}) => ({ id: 'ec1', sourceSystem: '명성실버케어', filename: '20261229_직배(명성실버케어) 모의.xlsx', status: 'READY', rows: [row()], ...patch });
const BLOCKED = ['QUEUED', 'RUNNING', 'AWAITING_REVIEW', 'REVIEWED', 'SUBMIT_QUEUED'];

test('명성 작업 판별: 작업 업체 또는 한 행이라도 이카운트 업체면 해당한다. 보필·이로움은 해당하지 않는다', () => {
  assert.equal(isEcountJob(job()), true);
  assert.equal(isEcountJob({ sourceSystem: '', rows: [row()] }), true);
  assert.equal(isEcountJob({ sourceSystem: '보필', rows: [{ sourceSystem: '보필' }, row()] }), true);
  assert.equal(isEcountJob({ sourceSystem: '보필', rows: [{ sourceSystem: '보필' }] }), false);
  assert.equal(isEcountJob({ sourceSystem: '이로움', rows: [{ sourceSystem: '이로움' }] }), false);
  assert.equal(isEcountJob(null), false);
  assert.match(ecountSubmissionBlock(job()), /준비 중/);
  assert.equal(ecountSubmissionBlock({ sourceSystem: '보필', rows: [] }), null);
});

test('저장 대기열: 명성 작업을 실행 대기·승인·제출 상태로 만들거나 바꿀 수 없다', () => {
  for (const status of BLOCKED) {
    assert.throws(() => createJobWithCenters({ jobs: {} }, 'x', job({ status }), NOW), /준비 중/, status);
    const root = { jobs: { ec1: job() } };
    assert.throws(() => updateJobWithCenters(structuredClone(root), 'ec1', { status }, NOW), /준비 중/, status);
  }
  assert.throws(() => updateJobWithCenters({ jobs: { ec1: job() } }, 'ec1', { executionMode: 'SUBMIT' }, NOW), /준비 중/);
  assert.throws(() => updateJobWithCenters({ jobs: { ec1: job() } }, 'ec1', { 'dashboardReview/finalSubmissionApproved': true }, NOW), /준비 중/);
  assert.throws(() => updateJobWithCenters({ jobs: { ec1: job() } }, 'ec1', { 'dashboardApproval/approved': true }, NOW), /준비 중/);
  // 저장(READY/HOLD)과, 사람이 포털에서 직접 주문한 뒤의 수동 완료 표시는 그대로 된다.
  assert.doesNotThrow(() => createJobWithCenters({ jobs: {} }, 'x', job({ status: 'HOLD' }), NOW));
  assert.doesNotThrow(() => createJobWithCenters({ jobs: {} }, 'y', job(), NOW));
  assert.doesNotThrow(() => updateJobWithCenters({ jobs: { ec1: job() } }, 'ec1', { status: 'COMPLETED', vendorOrderDone: { doneAt: NOW } }, NOW));
  assert.equal(ecountTransitionProblem(job({ status: 'COMPLETED' })), null);
  // 보필 작업은 그대로 실행 대기로 만들 수 있다.
  assert.doesNotThrow(() => createJobWithCenters({ jobs: {} }, 'b', { sourceSystem: '보필', status: 'QUEUED', rows: [{ sourceSystem: '보필', lineNo: 2 }] }, NOW));
});

test('제출·승인·HTTP 실행 판정은 명성 작업에서 항상 막힌다', () => {
  for (const status of [...BLOCKED, 'READY', 'HOLD']) {
    const candidate = job({ status, executionMode: 'SUBMIT', report: { canSubmit: true } });
    assert.match(submissionProblem(candidate, {}), /준비 중/);
    assert.match(approvalAmountProblem(candidate), /준비 중/);
    assert.equal(runnableHttpJob(candidate, { ENABLE_EROUM_HTTP: 'true' }), false);
  }
});

test('현재 감시기·즉시실행기·워커는 명성 작업을 집어 들지 않고 보필은 그대로다', async () => {
  const env = { ENABLE_ORDER_PREPARATION_SCHEDULING: 'true' };
  for (const status of BLOCKED) assert.equal(eligible('ec1', job({ status }), env), false, status);
  assert.equal(eligible('b1', { status: 'QUEUED', sourceSystem: '보필', rows: [{ sourceSystem: '보필' }] }, env), true);
  const jobs = { ec1: job({ status: 'QUEUED' }), ec2: job({ status: 'SUBMIT_QUEUED', executionMode: 'SUBMIT' }), b1: { id: 'b1', status: 'QUEUED', sourceSystem: '보필', rows: [{ sourceSystem: '보필', lineNo: 2 }] } };
  const dispatcher = await dispatcherHarness({ jobs: () => jobs });
  await dispatcher.tick();
  assert.deepEqual(dispatcher.dispatches.map(item => item.inputs.job_id), ['b1']);
  const claimable = { ec1: job({ status: 'QUEUED' }) };
  const worker = await workerHarness(claimable, {}, () => assert.fail('명성 작업은 외부 준비를 호출하면 안 됨'));
  await worker.run();
  assert.equal(claimable.ec1.status, 'QUEUED');
  assert.equal(claimable.ec1.report, undefined);
});

// 이미 설치된 옛 감시기(이 변경 전 커밋)가 명성 작업을 집지도, 오류로 멈추지도 않는지 옛 코드를 그대로 실행해 확인한다.
test('이미 설치된 옛 감시기는 명성 작업을 집지도 오류로 멈추지도 않는다', async t => {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), 'old-daemon-'));
    execFileSync('git', ['archive', '--format=tar', '-o', join(dir, 'old.tar'), '2f92514', 'worker/order-runner']);
    execFileSync('tar', ['-xf', 'old.tar'], { cwd: dir });
  } catch (error) { console.log('옛 코드 추출 실패:', error.message); t.skip('git·tar를 쓸 수 없어 건너뜁니다'); if (dir) rmSync(dir, { recursive: true, force: true }); return; }
  try {
    const old = await import(pathToFileURL(join(dir, 'worker/order-runner/local-daemon.mjs')).href);
    const oldB2b = await import(pathToFileURL(join(dir, 'worker/order-runner/b2b-orders.mjs')).href);
    const statuses = [...BLOCKED, 'READY', 'HOLD', 'COMPLETED', 'FAILED'];
    for (const status of statuses) {
      for (const candidate of [job({ status }), job({ status, executionMode: 'SUBMIT', scheduledPreparation: { runAt: '2000-01-01T00:00:00Z' } }), job({ status, rows: [row({ productName: '' })] })]) {
        assert.equal(old.eligible('ec1', candidate, { ENABLE_ORDER_PREPARATION_SCHEDULING: 'true', ENABLE_EROUM_HTTP: 'true' }), false, status);
        assert.equal(oldB2b.runnableHttpJob(candidate, { ENABLE_EROUM_HTTP: 'true' }), false, status);
      }
    }
    const spawned = [];
    const journal = { data: { seen: {}, active: null }, save() {} };
    const dispatcher = old.createDispatcher({ env: {}, journal, database: {}, log() {}, recover: async () => {}, spawnWorker() { spawned.push(1); return new EventEmitter(); } });
    for (const status of BLOCKED) dispatcher.update(`ec-${status}`, job({ status }));
    await dispatcher.drain();
    assert.equal(spawned.length, 0);
    // 보필 작업은 옛 감시기도 그대로 집는다(비교 기준).
    dispatcher.update('b1', { status: 'QUEUED', sourceSystem: '보필', rows: [{ sourceSystem: '보필' }] });
    const child = new EventEmitter(); child.pid = 1;
    const withBofeel = old.createDispatcher({ env: { BOFEEL_LOGIN_PASSWORD: 'x' }, journal: { data: { seen: {}, active: null }, save() {} }, database: {}, log() {}, recover: async () => {}, spawnWorker() { spawned.push(2); return child; } });
    withBofeel.update('b1', { status: 'QUEUED', sourceSystem: '보필', rows: [{ sourceSystem: '보필' }] });
    const running = withBofeel.drain(); child.emit('close', 0); await running;
    assert.deepEqual(spawned, [2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('90일 보관 삭제: 완료 표시된 명성 작업의 수취인 정보가 모두 지워지고, 완료 전 작업은 지워지지 않는다', () => {
  const secrets = ['모의수취인A', '01000000001', '서울시 가상구 모의로 1', '모의 메모', '010-0000-0001'];
  const done = job({ id: 'ec1', status: 'COMPLETED', finishedAt: '2026-09-01T00:00:00.000Z', vendorOrderDone: { doneAt: '2026-09-01T00:00:00.000Z' },
    rows: [row({ destination: '서울시 가상구 모의로 1 / 모의수취인A', recipientSource: '발주서 원문: 서울시 가상구 모의로 1 모의수취인A', sourceText: '010-0000-0001', customerName: '모의수취인A', zipcode: '12345', addressDetail: '101호' })],
    ecountPlan: { text: '모의수취인A 서울시 가상구 모의로 1' } });
  const open = job({ id: 'ec2', status: 'HOLD' });
  const root = { jobs: { ec1: done, ec2: open }, 'center-queue': { entries: {} } };
  const decision = retentionDecision('ec1', done, Date.parse('2026-12-29T00:00:00Z'), root);
  assert.equal(decision.action, 'PURGE');
  const { purgedIds } = applyRecipientRetention(root, new Date('2026-12-29T00:00:00Z'));
  assert.deepEqual(purgedIds, ['ec1']);
  const text = JSON.stringify(root.jobs.ec1);
  for (const secret of secrets) assert.ok(!text.includes(secret), secret);
  assert.ok(!text.includes('101호') && !text.includes('12345'));
  assert.ok(JSON.stringify(root.jobs.ec2).includes('모의수취인A'), '완료 전 작업은 보관');
});

test('센터 발주 자동 합치기: 꺼짐 기본값과 켠 상태의 동작 확인(명성용 합치기 규칙은 아직 정해지지 않았고 새로 만들지 않았다)', async () => {
  const filename = '20261116_가상센터.xlsx';
  const sourceWorkbook = { filename, sheets: [{ name: '발주', state: 'visible', rowCount: 2, headers: [] }] };
  const centerRow = { lineNo: 2, sourceLineNo: 2, sourceFile: filename, sourceDate: '20261116', sourceSheet: '발주', selectedSheet: '발주', sourceWorkbook, supplier: '명성실버케어',
    destination: '가상시 모의로 1 /', productName: 'DGP-0002', quantity: '1', status: 'READY', sourceSystem: '가상센터', recipientName: '모의센터수령', recipientPhone: '01000000000', address: '가상시 모의로 1' };
  const prepared = await prepareCenterEntries([centerRow], new Date(NOW));
  assert.equal(prepared[0].channel, '명성실버케어');
  const root = uploadCenterEntries({}, prepared, 'parts', NOW);
  // 기본값(꺼짐)에서는 대기 센터 행을 가져오지 않고 대기열도 바뀌지 않는다.
  const off = structuredClone(root);
  createJobWithCenters(off, 'ec0', job({ createdAt: NOW, scheduleKey: '명성실버케어|14:00' }), NOW);
  assert.equal(off.jobs.ec0.rows.filter(item => item.centerQueueId).length, 0);
  assert.deepEqual(off['center-queue'], root['center-queue']);
  // 설정을 켠 상태의 기존 동작.
  createJobWithCenters(root, 'ec1', job({ createdAt: NOW, scheduleKey: '명성실버케어|14:00' }), NOW, { autoMerge: true });
  const merged = root.jobs.ec1.rows.filter(item => item.centerQueueId);
  // 현재 동작(질문으로 보고): 같은 날 첫 명성 작업이 명성 채널의 센터 대기 행을 자동으로 가져온다.
  assert.equal(merged.length, 1);
  assert.equal(root.jobs.ec1.rows.length, 2);
});

test('안내 문구', () => { assert.match(ECOUNT_PENDING_NOTICE, /이카운트 주문 저장 기능은 준비 중/); });

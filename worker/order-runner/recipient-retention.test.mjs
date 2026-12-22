// 전부 가짜 자료·메모리 Firebase다. 네트워크나 운영 자격증명을 쓰지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, utimesSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RECIPIENT_RETENTION_DAYS, RECIPIENT_PURGED_LABEL, completionTime, retentionDecision, retentionSummary,
  applyRecipientRetention, purgeJobRecipient, recipientDisplayRows, isRecipientPurged,
} from './recipient-retention.mjs';
import { updateJobWithCenters, uploadCenterEntries, removeCenterRow, deleteJobWithCenters, createJobWithCenters } from './center-queue.mjs';
import { manualDoneUndoPatch } from './vendor-board.mjs';
import { sourceRowKey, publicLedgerRowKey, ledgerReservation } from './b2b-orders.mjs';
import { duplicateOrderFiles } from './workbook-policy.mjs';
import { jobDeleteBlock } from './job-selection.mjs';
import { eligible, runRecipientRetention, startRecipientRetention, cleanupDaemonTempFiles, retentionStatusPath, retentionMode, createDispatcher } from './local-daemon.mjs';
import { previewRecipientRetention, formatPreview } from './recipient-retention-cli.mjs';

const DAY = 86_400_000;
const FINISHED = '2026-09-01T00:00:00.000Z';
const at = days => new Date(Date.parse(FINISHED) + days * DAY);
const PII = ['가상수령인', '01099998888', '12345', '가상시 모의로 77', '101호', '문앞 가상메모', '가상고객', '가상센터수령'];
const LEDGER_SECRET = 'x'.repeat(40);

function completedJob(patch = {}) {
  const finishedAt = patch.finishedAt ?? FINISHED;
  const filename = '20260901_직배(보필)_모의.xlsx';
  return {
    id: 'job1', status: 'COMPLETED', executionMode: 'SUBMIT', sourceSystem: '보필', filename, sourceDate: '20260901', orderKind: 'STANDARD',
    createdAt: '2026-08-31T23:00:00.000Z', updatedAt: finishedAt, createdByName: '모의운영자', createdByEmail: 'operator@example.invalid',
    updatedByName: '모의운영자', updatedByEmail: 'operator@example.invalid', selectedSheet: '발주',
    sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible', rowCount: 2, headers: ['납품처'] }] },
    totalRows: 1, readyRows: 1, holdRows: 0, failedRows: 0, workerId: 'local-worker',
    rows: [{
      lineNo: 2, sourceSheet: '발주', sourceSystem: '보필', sourceFile: filename, orderId: 'ORD-1', category: '급여판매', productName: 'BFSH10', option: '',
      quantity: '1', expectedPrice: '', customerName: '가상고객', recipientName: '가상수령인', recipientPhone: '01099998888', zipcode: '12345',
      address: '가상시 모의로 77', addressDetail: '101호', memo: '문앞 가상메모', destination: '가상시 모의로 77 / 가상수령인',
      normalizationNotes: ['가상수령인 정규화'], recipientSource: '기존 수취인',
      postcodeSearchResponse: { resultData: { addressData: [{ roadAddress: '가상시 모의로 77', zoneCode: '12345' }] } },
      납품처: '가상시 모의로 77 / 가상수령인', 납품처전화번호: '01099998888', '비고(내역)': '문앞 가상메모', newRecipientField: '가상수령인',
      status: 'READY', reason: '',
    }],
    report: {
      workerId: 'local-worker', startedAt: '2026-08-31T23:55:00.000Z', finishedAt, totalRows: 1, successRows: 1, failedRows: 0, holdRows: 0,
      shippingNoticeRows: 0, submittedRows: 1, reviewState: 'COMPLETED', canSubmit: false, transport: 'HTTP',
      details: [{ lineNo: 2, status: 'READY', reason: '가상수령인 결제금액 13,000원, 배송비 3,000원', postcodeDecision: '우편번호 확정: 12345',
        shippingNotes: ['가상수령인'], reviewNotes: ['가상시 모의로 77'], orderFormUrl: 'https://example.invalid/form?name=가상수령인', addressMode: 'shippingNew',
        productId: 'P1', unitPrice: 10000, quantity: 1, settlePrice: 13000, deliveryCharge: 3000, orderNumber: 'B2B-0000001', submittedAt: finishedAt,
        vendor: 'bofeel', orderGroup: 1, submissionState: 'SUBMITTED', optionName: '기본', submissionReady: true }],
    },
    lastReport: { finishedAt: '2026-08-31T23:30:00.000Z', details: [{ lineNo: 2, status: 'READY', reason: '가상수령인 이전 결과' }] },
    dashboardReview: { state: 'COMPLETED', decision: 'ACCEPTED', required: false, finalSubmissionApproved: true, finalSubmissionApprovedAt: '2026-08-31T23:50:00.000Z',
      reviewedByName: '모의승인자', reviewedByEmail: 'approver@example.invalid', reviewedFromStatus: 'REVIEWED', submissionRequestId: 'req-1',
      approvalProof: 'a'.repeat(64), contentApprovalProof: 'b'.repeat(64), note: '가상수령인 확인', updatedAt: finishedAt },
    submission: { rows: { 2: { state: 'SUBMITTED', attemptId: 'att-1', startedAt: '2026-08-31T23:56:00.000Z', submittedAt: finishedAt, orderNumber: 'B2B-0000001' } } },
    auditLogs: { a1: { id: 'a1', jobId: 'job1', action: 'FINAL_SUBMISSION_FINISHED', actorName: '서버 자동화 워커', actorEmail: '', detail: '가상수령인 제출 완료', createdAt: finishedAt } },
    error: '가상수령인 오류 문구',
    ...patch,
  };
}
const centerEntry = (patch = {}) => ({ id: 'c1', supplier: '보필', channel: '보필', state: 'COMPLETED', jobId: 'job1', reservedAt: '2026-08-31T23:00:00.000Z',
  completedAt: FINISHED, completedVia: 'SUBMIT', uploadedAt: '2026-08-31T00:00:00.000Z', uploadedDay: '2026-08-31',
  row: { lineNo: 3, sourceLineNo: 5, sourceDate: '20260830', sourceFile: '20260830_가상센터수령.xlsx', productName: 'BFSH10', option: '', quantity: '1', status: 'READY',
    recipientName: '가상센터수령', recipientPhone: '01099998888', address: '가상시 모의로 77', destination: '가상시 모의로 77 / 가상센터수령', memo: '문앞 가상메모' }, ...patch });
const rootWith = (job = completedJob(), entries = {}) => ({
  jobs: { [job.id]: job }, 'center-queue': { entries, firstJobs: { '2026-09-01_%EB%B3%B4%ED%95%84': job.id } },
  auditLogs: {}, vendorNoOrders: {}, 'worker-status': { 'local-daemon': { lastSeenAt: FINISHED, state: 'IDLE' } },
});
const hasPii = value => PII.filter(text => JSON.stringify(value).includes(text));

test('89일·90일 경계: 완료 후 정확히 90일부터 지운다', () => {
  const job = completedJob();
  assert.equal(RECIPIENT_RETENTION_DAYS, 90);
  assert.equal(retentionDecision('job1', job, at(89).getTime()).action, 'SKIP');
  assert.equal(retentionDecision('job1', job, at(90).getTime() - 1).action, 'SKIP');
  assert.equal(retentionDecision('job1', job, at(90).getTime()).action, 'PURGE');
  const early = applyRecipientRetention(rootWith(), at(89) );
  assert.deepEqual(early.purgedIds, []);
  assert.equal(early.root.jobs.job1.rows[0].recipientName, '가상수령인');
  const due = applyRecipientRetention(rootWith(), at(90));
  assert.deepEqual(due.purgedIds, ['job1']);
});

test('완료 시각이 없거나 해석할 수 없으면 지우지 않고 사람 확인 건수에 넣는다', () => {
  for (const finishedAt of [undefined, '', 'yesterday', '2026-13-01T00:00:00Z', '2026/09/01 00:00', 1788220800000]) {
    const job = completedJob(); job.report = { ...job.report, finishedAt };
    assert.equal(completionTime(job), null, String(finishedAt));
    const decision = retentionDecision('job1', job, at(400).getTime());
    assert.deepEqual([decision.action, decision.reason], ['KEEP', 'NO_COMPLETION_TIME'], String(finishedAt));
  }
  // updatedAt만 오래된 경우도 완료 시각으로 쓰지 않는다.
  const noReport = completedJob({ report: undefined, updatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(retentionDecision('job1', noReport, at(400).getTime()).action, 'KEEP');
  // 사람이 완료 표시한 작업은 완료 표시 시각이 기준이다.
  const manual = completedJob({ executionMode: 'PREPARE', report: null, submission: undefined, vendorOrderDone: { doneAt: FINISHED, doneByName: '모의운영자', method: '메일', previousStatus: 'READY' } });
  assert.equal(retentionDecision('job1', manual, at(90).getTime()).action, 'PURGE');
  assert.equal(retentionDecision('job1', { ...manual, vendorOrderDone: { ...manual.vendorOrderDone, doneAt: 'bad' } }, at(400).getTime()).reason, 'NO_COMPLETION_TIME');
});

test('대기·실행·승인 대기·보류·결과 불명확 작업은 90일이 지나도 보존하고 건수를 센다', () => {
  const old = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  const jobs = {
    queued: completedJob({ id: 'queued', status: 'QUEUED', ...old }),
    running: completedJob({ id: 'running', status: 'RUNNING', ...old }),
    review: completedJob({ id: 'review', status: 'AWAITING_REVIEW', ...old }),
    hold: completedJob({ id: 'hold', status: 'HOLD', ...old }),
    submitting: completedJob({ id: 'submitting', submission: { rows: { 2: { state: 'SUBMITTING', attemptId: 'x' } } } }),
    unknown: completedJob({ id: 'unknown', submission: { rows: { 2: { state: 'SUBMITTED', orderNumber: 'B2B-1' }, localDaemonRecovery: { state: 'UNKNOWN' } } } }),
    detailUnknown: completedJob({ id: 'detailUnknown' }),
    holdRow: completedJob({ id: 'holdRow', executionMode: 'PREPARE', report: null, submission: undefined,
      vendorOrderDone: { doneAt: FINISHED, doneByName: '모의운영자' }, rows: [{ ...completedJob().rows[0], status: 'HOLD' }] }),
    noOrderNumber: completedJob({ id: 'noOrderNumber' }),
    recovered: completedJob({ id: 'recovered', localRecovery: { state: 'UNKNOWN', at: FINISHED } }),
    fresh: completedJob({ id: 'fresh', status: 'QUEUED', createdAt: at(80).toISOString() }),
    done: completedJob({ id: 'done' }),
  };
  jobs.detailUnknown.report = { ...jobs.detailUnknown.report, details: [{ ...jobs.detailUnknown.report.details[0], submissionState: 'UNKNOWN' }] };
  jobs.noOrderNumber.report = { ...jobs.noOrderNumber.report, details: [{ ...jobs.noOrderNumber.report.details[0], orderNumber: '' }] };
  const root = { jobs };
  const summary = retentionSummary(root, at(120).getTime());
  assert.deepEqual(summary.dueIds, ['done']);
  assert.deepEqual(summary.keptIds.IN_PROGRESS, ['hold', 'queued', 'review', 'running']);
  assert.deepEqual(summary.keptIds.UNRESOLVED, ['detailUnknown', 'holdRow', 'noOrderNumber', 'recovered', 'submitting', 'unknown']);
  assert.equal(summary.keptTotal, 10);
  const before = structuredClone(root);
  const { purgedIds } = applyRecipientRetention(root, at(120));
  assert.deepEqual(purgedIds, ['done']);
  for (const id of Object.keys(jobs).filter(id => id !== 'done')) assert.deepEqual(root.jobs[id], before.jobs[id], id);
  // 센터 예약이 완료되지 않은 완료 작업도 보존한다.
  const centerRoot = rootWith(completedJob({ rows: [{ ...completedJob().rows[0], centerQueueId: 'c1' }] }), { c1: centerEntry({ state: 'RESERVED' }) });
  assert.equal(retentionDecision('job1', centerRoot.jobs.job1, at(120).getTime(), centerRoot).reason, 'UNRESOLVED');
});

test('허용 목록: 수령인 정보·원본 행·우편번호 응답·보고서 문구·센터 사본을 지우고 주문 기록만 남긴다', () => {
  const job = completedJob({ rows: [{ ...completedJob().rows[0] }, { ...completedJob().rows[0], lineNo: 3, centerQueueId: 'c1', sourceLineNo: 5, recipientName: '가상센터수령' }] });
  job.report.details.push({ ...job.report.details[0], lineNo: 3, orderNumber: 'B2B-0000001' });
  job.totalRows = 2;
  job.report.totalRows = 2; job.report.submittedRows = 2;
  job.submission.rows[3] = { ...job.submission.rows[2] };
  const other = centerEntry({ id: 'c2', jobId: 'other', state: 'WAITING' });
  const root = rootWith(job, { c1: centerEntry(), c2: other });
  root.jobs.other = completedJob({ id: 'other', status: 'READY', createdAt: at(80).toISOString() });
  const { purgedIds } = applyRecipientRetention(root, at(91));
  assert.deepEqual(purgedIds, ['job1']);
  const purged = root.jobs.job1;
  assert.deepEqual(hasPii(purged), []);
  assert.deepEqual(hasPii(root['center-queue'].entries.c1), []);
  assert.deepEqual(hasPii(root.auditLogs), []);
  // 다른 작업과 대기 중 센터 행은 그대로다.
  assert.deepEqual(root['center-queue'].entries.c2, other);
  assert.equal(root.jobs.other.rows[0].recipientName, '가상수령인');
  // 남길 것: 작업 ID·주문번호·날짜·상태·건수·상품·수량·금액·승인자·승인 시각·삭제 시각·제출 기록
  assert.equal(purged.id, 'job1'); assert.equal(purged.status, 'COMPLETED'); assert.equal(purged.sourceDate, '20260901');
  assert.equal(purged.filename, '20260901_직배(보필)_발주서(파일명 삭제됨)'); assert.equal(purged.totalRows, 2);
  assert.deepEqual(purged.rows.map(row => [row.lineNo, row.orderId, row.productName, row.quantity, row.status]), [[2, 'ORD-1', 'BFSH10', '1', 'READY'], [3, 'ORD-1', 'BFSH10', '1', 'READY']]);
  assert.deepEqual(Object.keys(purged.rows[0]).sort(), ['category', 'expectedPrice', 'lineNo', 'option', 'orderId', 'productName', 'quantity', 'sourceSystem', 'status']);
  const detail = purged.report.details[0];
  assert.deepEqual([detail.orderNumber, detail.settlePrice, detail.deliveryCharge, detail.unitPrice, detail.submittedAt, detail.reason], ['B2B-0000001', 13000, 3000, 10000, FINISHED, '']);
  for (const key of ['postcodeDecision', 'shippingNotes', 'reviewNotes', 'orderFormUrl', 'addressMode']) assert.equal(key in detail, false, key);
  assert.equal(purged.report.canSubmit, false);
  assert.equal(purged.dashboardReview.reviewedByName, '모의승인자');
  assert.equal(purged.dashboardReview.finalSubmissionApprovedAt, '2026-08-31T23:50:00.000Z');
  for (const key of ['approvalProof', 'contentApprovalProof', 'note']) assert.equal(key in purged.dashboardReview, false, key);
  assert.deepEqual(purged.submission.rows[2], completedJob().submission.rows[2]);
  assert.deepEqual(purged.recipientPurge, { purgedAt: at(91).toISOString(), completedAt: FINISHED, retentionDays: 90, by: 'local-daemon' });
  for (const key of ['lastReport', 'sourceWorkbook', 'selectedSheet', 'error', 'workerId']) assert.equal(key in purged, false, key);
  assert.deepEqual(purged.auditLogs.a1, { id: 'a1', jobId: 'job1', action: 'FINAL_SUBMISSION_FINISHED', actorName: '서버 자동화 워커', actorEmail: '', createdAt: FINISHED });
  assert.equal(root['center-queue'].entries.c1.state, 'COMPLETED');
  assert.equal(root['center-queue'].entries.c1.row.productName, 'BFSH10');
  assert.deepEqual(root['center-queue'].firstJobs, { '2026-09-01_%EB%B3%B4%ED%95%84': 'job1' });
  // 감사 기록은 건수와 작업 ID만.
  const [audit] = Object.values(root.auditLogs);
  assert.deepEqual(Object.keys(audit).sort(), ['action', 'count', 'createdAt', 'id', 'jobIds']);
  assert.deepEqual([audit.count, audit.jobIds], [1, ['job1']]);
  // 두 번째 실행은 아무것도 바꾸지 않는다.
  const again = applyRecipientRetention(root, at(92));
  assert.deepEqual(again.purgedIds, []);
  assert.equal(Object.keys(root.auditLogs).length, 1);
});

test('동시 변경: 트랜잭션 재시도에서 상태가 바뀐 작업은 건너뛰고 상태 기록만 남긴다', async () => {
  let server = rootWith();
  const writes = [];
  const changed = structuredClone(server);
  changed.jobs.job1.submission.rows[2] = { state: 'UNKNOWN', reason: '모의 결과 불명확' };
  const database = { ref: path => ({
    get: async () => ({ val: () => (path.endsWith('recipient-retention') ? null : server) }),
    set: async value => writes.push([path, value]),
    transaction: async fn => {
      assert.equal(fn(null), null); // 첫 호출은 빈 캐시
      const stale = fn(structuredClone(server));
      assert.ok(stale.jobs.job1.recipientPurge, '처음 본 값에서는 삭제 대상');
      server = changed; // 저장 직전에 다른 쪽이 상태를 바꿈 → Firebase가 최신 값으로 다시 호출
      const retry = fn(structuredClone(server));
      if (retry === undefined) return { committed: false, snapshot: { val: () => server } };
      server = retry; return { committed: true, snapshot: { val: () => server } };
    },
  }) };
  const result = await runRecipientRetention({ database, queuePath: 'order-ops/jobs', now: () => at(100) });
  assert.equal(result.purged, 0);
  assert.equal(server.jobs.job1.rows[0].recipientName, '가상수령인');
  assert.equal(server.jobs.job1.recipientPurge, undefined);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], retentionStatusPath('order-ops/jobs'));
  assert.equal(writes[0][0], 'order-ops/worker-status/recipient-retention');
  assert.deepEqual(Object.keys(writes[0][1]).sort(), ['due', 'kept', 'keptByReason', 'lastRunAt', 'mode', 'purged', 'retentionDays']);
  assert.deepEqual(hasPii(writes), []);
});

test('실행 주기·미리보기: 하루 안 재실행은 건너뛰고 미리보기는 읽기만 한다', async () => {
  const calls = [];
  let status = null, server = rootWith();
  const database = { ref: path => ({
    get: async () => { calls.push(['get', path]); return { val: () => (path.endsWith('recipient-retention') ? status : server) }; },
    set: async value => { calls.push(['set', path]); status = value; },
    transaction: async fn => { calls.push(['transaction', path]); const next = fn(structuredClone(server)); if (next) server = next; return { committed: Boolean(next) }; },
    update: async () => calls.push(['update', path]), remove: async () => calls.push(['remove', path]),
  }) };
  const preview = await runRecipientRetention({ database, mode: 'preview', now: () => at(100) });
  assert.equal(preview.due, 1); assert.equal(preview.purged, 0);
  assert.equal(server.jobs.job1.rows[0].recipientName, '가상수령인');
  assert.ok(!calls.some(([kind]) => kind === 'transaction'));
  // 모드가 바뀌면 바로 적용, 같은 모드는 24시간 안에 다시 하지 않는다.
  const applied = await runRecipientRetention({ database, mode: 'apply', now: () => at(100) });
  assert.equal(applied.purged, 1);
  assert.ok(isRecipientPurged(server.jobs.job1));
  assert.equal((await runRecipientRetention({ database, mode: 'apply', now: () => new Date(at(100).getTime() + 23 * 3600_000) })).state, 'NOT_DUE');
  assert.equal((await runRecipientRetention({ database, mode: 'apply', now: () => new Date(at(101).getTime()) })).state, 'DONE');
  assert.equal(retentionMode({}), 'apply'); assert.equal(retentionMode({ RECIPIENT_RETENTION_MODE: 'preview' }), 'preview');
  assert.equal(retentionMode({ RECIPIENT_RETENTION_MODE: 'off' }), 'off'); assert.equal(retentionMode({ RECIPIENT_RETENTION_MODE: '이상값' }), 'apply');
  assert.equal((await runRecipientRetention({ database, mode: 'off' })).state, 'OFF');
  // 지휘자용 미리보기 CLI는 get 한 번만 부른다.
  const cliCalls = [];
  const readOnly = { ref: path => ({ get: async () => { cliCalls.push(path); return { val: () => rootWith(completedJob(), { c1: centerEntry() }) }; },
    set: () => assert.fail('쓰기 금지'), update: () => assert.fail('쓰기 금지'), remove: () => assert.fail('삭제 금지'), transaction: () => assert.fail('트랜잭션 금지') }) };
  const result = await previewRecipientRetention({ database: readOnly, now: at(100).getTime() });
  assert.deepEqual(cliCalls, ['order-ops']);
  assert.deepEqual([result.due, result.centerEntries, result.keptTotal], [1, 1, 0]);
  const text = formatPreview(result);
  assert.match(text, /실제 삭제 없음/); assert.match(text, /삭제 대상 작업: 1건/);
  assert.deepEqual(hasPii(text), []);
});

test('삭제 실패는 주문 처리를 막지 않고 주문 처리 중에는 미룬다', async () => {
  const logs = [];
  let busy = true, reads = 0;
  const failing = { ref: () => ({ get: async () => { reads++; throw new Error('모의 네트워크 오류 가상수령인'); } }) };
  const timers = [];
  const handle = startRecipientRetention({ database: failing, queuePath: 'order-ops/jobs', isBusy: () => busy, log: (...args) => logs.push(args),
    schedule: (fn, ms) => { timers.push(['interval', ms]); return { unref() {} }; }, delay: (fn, ms) => { timers.push(['delay', ms]); return { unref() {} }; } });
  assert.deepEqual(timers.map(([kind]) => kind), ['delay', 'interval']);
  await handle.check(); assert.equal(reads, 0); // 주문 처리 중
  busy = false;
  await handle.check(); // 예외를 밖으로 던지지 않는다
  assert.equal(reads, 1);
  assert.deepEqual(logs.map(args => args[1]), ['RECIPIENT_RETENTION_FAILED']);
  assert.deepEqual(hasPii(logs), []);
  assert.ok(!JSON.stringify(logs).includes('모의 네트워크 오류'));
  // 꺼짐 모드는 타이머를 만들지 않는다.
  const off = startRecipientRetention({ database: failing, env: { RECIPIENT_RETENTION_MODE: 'off' }, schedule: () => assert.fail(), delay: () => assert.fail() });
  assert.equal(off.mode, 'off');
  // 감시기의 작업 실행은 별개로 계속된다.
  const journal = { data: { seen: {}, active: null }, save() {} };
  let spawned = 0;
  const dispatcher = createDispatcher({ env: {}, journal, database: {}, log() {}, recover: async () => false, spawnWorker() {
    spawned++; const child = { pid: 1, once(event, fn) { if (event === 'close') setImmediate(fn); }, on() {} }; return child; } });
  dispatcher.update('a', { status: 'QUEUED', sourceSystem: '보필', rows: [{ sourceSystem: '보필' }] });
  await dispatcher.drain();
  assert.equal(spawned, 1);
});

test('삭제 뒤 같은 발주서를 다시 올려도 중복 주문이 막힌다', () => {
  const original = completedJob();
  const sourceKey = sourceRowKey('bofeel', original.rows[0], original);
  // 원장은 Firebase 밖(.github/order-submission-ledger.json)의 HMAC 키라 삭제와 무관하게 남는다.
  const ledger = ledgerReservation([], 'req-1', [sourceKey], LEDGER_SECRET);
  assert.ok(ledger.includes(publicLedgerRowKey(sourceKey, LEDGER_SECRET)));
  assert.deepEqual(hasPii(ledger), []);
  const root = rootWith(original, { c1: centerEntry() });
  applyRecipientRetention(root, at(90));
  assert.ok(isRecipientPurged(root.jobs.job1));
  // 같은 발주서를 다시 올린 새 작업: 같은 원본 행 키 → 원장 예약 거부(제출 안 함)
  const reupload = { ...completedJob(), id: 'job2', status: 'REVIEWED', submission: undefined };
  assert.equal(sourceRowKey('bofeel', reupload.rows[0], reupload), sourceKey);
  assert.equal(ledgerReservation(ledger, 'req-2', [sourceRowKey('bofeel', reupload.rows[0], reupload)], LEDGER_SECRET), null);
  // 같은 날짜·업체 파일 경고도 남은 파일명·날짜로 계속 뜬다.
  assert.deepEqual(duplicateOrderFiles({ filename: reupload.filename, sourceSystem: '보필' }, Object.entries(root.jobs).map(([id, job]) => ({ ...job, id }))).map(job => job.id), ['job1']);
  // 센터 행: 같은 내용 해시 키로 다시 올려도 완료 기록이 남아 대기열에 다시 들어가지 않는다.
  const before = structuredClone(root['center-queue'].entries.c1);
  uploadCenterEntries(root, [{ ...centerEntry(), state: 'WAITING', jobId: undefined, row: { ...centerEntry().row } }], 'parts', at(91).toISOString());
  assert.deepEqual(root['center-queue'].entries.c1, before);
  assert.equal(Object.values(root['center-queue'].entries).filter(entry => entry.state === 'WAITING').length, 0);
  // 제출 기록(행 잠금)도 그대로다.
  assert.equal(root.jobs.job1.submission.rows[2].state, 'SUBMITTED');
});

test('삭제된 작업은 다시 주문·승인·되돌리기·센터 변경·워커 실행을 할 수 없다', () => {
  const manual = completedJob({ executionMode: 'PREPARE', report: null, submission: undefined, scheduleKey: undefined,
    vendorOrderDone: { doneAt: FINISHED, doneByName: '모의운영자', method: '메일', previousStatus: 'READY' } });
  const root = rootWith(manual);
  applyRecipientRetention(root, at(90));
  const job = root.jobs.job1;
  assert.ok(isRecipientPurged(job));
  for (const patch of [{ status: 'QUEUED' }, { status: 'SUBMIT_QUEUED', executionMode: 'SUBMIT' }, { status: 'REVIEWED' }, manualDoneUndoPatch({ ...job, id: 'job1' }, at(91))]) {
    assert.throws(() => updateJobWithCenters(structuredClone(root), 'job1', patch, at(91).toISOString()), /수령인 정보가 삭제된/);
    assert.throws(() => updateJobWithCenters(structuredClone(root), 'job1', patch, at(91).toISOString(), true), /수령인 정보가 삭제된/);
  }
  assert.throws(() => removeCenterRow(structuredClone(root), 'job1', 'c1', at(91).toISOString()), /수령인 정보가 삭제된/);
  assert.throws(() => deleteJobWithCenters(structuredClone(root), 'job1'), /수령인 정보가 삭제된/);
  assert.ok(jobDeleteBlock(job));
  for (const status of ['QUEUED', 'SUBMIT_QUEUED']) assert.equal(eligible('job1', { ...job, status }, {}), false);
  // 새 작업 만들기는 영향받지 않는다(첫 작업 기록만 참조).
  const next = createJobWithCenters(structuredClone(root), 'job3', { ...completedJob(), id: undefined, status: 'READY', report: null, submission: undefined, createdAt: undefined }, at(91).toISOString());
  assert.equal(next.jobs.job3.status, 'READY');
});

test('화면용 사본: 삭제된 작업은 수령인 칸에 삭제 표시를 쓰고 원본은 바꾸지 않는다', () => {
  const job = purgeJobRecipient(completedJob(), at(90).toISOString(), FINISHED);
  const rows = recipientDisplayRows(job);
  assert.equal(rows[0].recipientName, RECIPIENT_PURGED_LABEL);
  assert.equal(RECIPIENT_PURGED_LABEL, '수령인 정보 삭제됨(90일 경과)');
  assert.equal(rows[0].address, ''); assert.match(rows[0].reason, /삭제됨/);
  assert.equal(job.rows[0].recipientName, undefined);
  const live = completedJob();
  assert.equal(recipientDisplayRows(live)[0].recipientName, '가상수령인');
  assert.deepEqual(recipientDisplayRows({ rows: null }), []);
});

test('감시기 임시 파일만 정리하고 사람이 둔 파일은 남긴다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retention-test-'));
  try {
    const old = new Date(Date.now() - 3600_000);
    for (const name of ['local-daemon-state.json.tmp', 'login-stop.json.tmp', 'local-daemon-state.json', 'worker.env', '메모.txt']) {
      writeFileSync(join(dir, name), '{}'); utimesSync(join(dir, name), old, old);
    }
    mkdirSync(join(dir, '.local-analysis')); writeFileSync(join(dir, '.local-analysis', '원본.tmp'), 'x'); utimesSync(join(dir, '.local-analysis', '원본.tmp'), old, old);
    assert.deepEqual(cleanupDaemonTempFiles(dir).sort(), ['local-daemon-state.json.tmp', 'login-stop.json.tmp']);
    for (const name of ['local-daemon-state.json', 'worker.env', '메모.txt', join('.local-analysis', '원본.tmp')]) assert.ok(existsSync(join(dir, name)), name);
    // 방금 쓰는 중일 수 있는 새 임시 파일은 건드리지 않는다.
    writeFileSync(join(dir, 'login-stop.json.tmp'), '{}');
    assert.deepEqual(cleanupDaemonTempFiles(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('검토 반영: 센터 경로가 없거나 읽지 못하면 센터 포함 작업을 지우지 않는다', () => {
  const job = completedJob({ executionMode: 'PREPARE', report: null, submission: undefined, vendorOrderDone: { doneAt: FINISHED, doneByName: '모의운영자' },
    rows: [{ ...completedJob().rows[0], centerQueueId: 'c1' }] });
  for (const root of [undefined, { jobs: { job1: job } }, { jobs: { job1: job }, 'center-queue': {} }, { jobs: { job1: job }, 'center-queue': { entries: { c1: centerEntry({ jobId: 'other' }) } } }]) {
    assert.deepEqual(retentionDecision('job1', job, at(120).getTime(), root), { action: 'KEEP', reason: 'UNRESOLVED' });
  }
  const noCenter = { jobs: { job1: job } };
  assert.deepEqual(applyRecipientRetention(noCenter, at(120)).purgedIds, []);
  assert.equal(noCenter.jobs.job1.rows[0].recipientName, '가상수령인');
  assert.equal(retentionDecision('job1', job, at(120).getTime(), rootWith(job, { c1: centerEntry() })).action, 'PURGE');
});

test('검토 반영: 파일명에 든 수령인·센터 이름을 남기지 않고 날짜·업체 경고는 유지한다', () => {
  const job = completedJob({ filename: '20260901_가상수령인_가상센터수령.xlsx', sourceDate: undefined });
  const root = rootWith(job);
  applyRecipientRetention(root, at(90));
  const purged = root.jobs.job1;
  assert.deepEqual(hasPii(purged), []);
  assert.equal(purged.filename, '20260901_직배(보필)_발주서(파일명 삭제됨)');
  assert.equal(purged.sourceDate, '20260901');
  const reupload = { filename: '20260901_가상수령인_가상센터수령.xlsx', sourceSystem: '보필' };
  assert.deepEqual(duplicateOrderFiles(reupload, [{ ...purged, id: 'job1' }]).map(item => item.id), ['job1']);
  // 결과 주소처럼 임의 문자열을 담을 수 있는 값은 남기지 않는다.
  const withUrl = completedJob({ submission: { rows: { 2: { ...completedJob().submission.rows[2], resultUrl: 'https://example.invalid/?name=가상수령인' } } } });
  assert.deepEqual(hasPii(purgeJobRecipient(withUrl, at(90).toISOString(), FINISHED)), []);
});

test('검토 반영: Firebase 배열 형태의 제출 기록도 원래 행 번호 키를 유지한다', () => {
  const rows = [{ ...completedJob().rows[0], lineNo: 2 }, { ...completedJob().rows[0], lineNo: 3 }];
  const job = completedJob({ rows, submission: { rows: [null, null, { state: 'SUBMITTED', orderNumber: 'FAKE-1', submittedAt: FINISHED }, { state: 'SUBMITTED', orderNumber: 'FAKE-2', submittedAt: FINISHED }] } });
  job.report = { ...job.report, totalRows: 2, submittedRows: 2, details: [{ ...job.report.details[0], lineNo: 2 }, { ...job.report.details[0], lineNo: 3 }] };
  const root = rootWith(job);
  assert.deepEqual(applyRecipientRetention(root, at(90)).purgedIds, ['job1']);
  assert.deepEqual(Object.keys(root.jobs.job1.submission.rows), ['2', '3']);
  assert.deepEqual(root.jobs.job1.submission.rows[3], { state: 'SUBMITTED', orderNumber: 'FAKE-2', submittedAt: FINISHED });
  // 작업 로그도 배열이면 키를 유지한다.
  assert.deepEqual(Object.keys(purgeJobRecipient(completedJob({ auditLogs: [null, { id: 'x', action: 'A', createdAt: FINISHED }] }), FINISHED).auditLogs), ['1']);
});

test('검토 반영: 구버전 화면이 완료 취소를 저장해도 삭제 표시가 남아 실행·승인·재삭제가 되지 않는다', () => {
  const manual = completedJob({ executionMode: 'PREPARE', report: null, submission: undefined, vendorOrderDone: { doneAt: FINISHED, doneByName: '모의운영자', method: '메일', previousStatus: 'READY' } });
  const root = rootWith(manual);
  applyRecipientRetention(root, at(90));
  // 구버전 저장 함수는 삭제 표시를 모른 채 패치만 덮어쓴다.
  const patch = manualDoneUndoPatch({ ...root.jobs.job1, id: 'job1' }, at(91));
  const old = { ...root.jobs.job1, ...Object.fromEntries(Object.entries(patch).filter(([key]) => !key.includes('/'))) };
  assert.equal(old.status, 'READY');
  assert.ok(isRecipientPurged(old));
  for (const status of ['READY', 'QUEUED', 'SUBMIT_QUEUED']) assert.equal(eligible('job1', { ...old, status }, {}), false);
  const next = structuredClone(root); next.jobs.job1 = old;
  assert.throws(() => updateJobWithCenters(next, 'job1', { status: 'QUEUED' }, at(92).toISOString()), /수령인 정보가 삭제된/);
  assert.equal(retentionDecision('job1', old, at(200).getTime(), next).reason, 'ALREADY_PURGED');
  assert.equal(recipientDisplayRows(old)[0].recipientName, RECIPIENT_PURGED_LABEL);
});

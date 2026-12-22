import test from 'node:test';
import assert from 'node:assert/strict';
import { jobDeleteBlock, selectAllState, toggleSelectAll, deletableSelection, deleteTargets } from './job-selection.mjs';
import { deleteJobsWithCenters } from './center-queue.mjs';

const at = '2026-12-22T01:00:00.000Z';
const job = (id, extra = {}) => ({ id, filename: `${id}.xlsx`, status: 'READY', rows: [], ...extra });

test('회사 PC 처리 중·완료·제출 기록이 있는 작업은 삭제 대상에서 막는다', () => {
  assert.equal(jobDeleteBlock(job('a', { status: 'QUEUED' })) !== null, true);
  assert.equal(jobDeleteBlock(job('b', { status: 'RUNNING' })) !== null, true);
  assert.equal(jobDeleteBlock(job('c', { status: 'SUBMIT_QUEUED' })) !== null, true);
  assert.equal(jobDeleteBlock(job('d', { status: 'COMPLETED' })) !== null, true);
  assert.equal(jobDeleteBlock(job('e', { submission: { rows: {} } })) !== null, true);
  assert.equal(jobDeleteBlock(job('f', { report: { submittedRows: 2, details: [] } })) !== null, true);
  assert.equal(jobDeleteBlock(job('g', { report: { details: [{ lineNo: 1, orderNumber: 'MOCK-1' }] } })) !== null, true);
  assert.equal(jobDeleteBlock(job('h', { report: { details: [{ lineNo: 1, submissionState: 'UNKNOWN' }] } })) !== null, true);
  assert.equal(jobDeleteBlock(job('i', { status: 'AWAITING_REVIEW' })), null);
  assert.equal(jobDeleteBlock(job('j', { status: 'HOLD', report: { details: [{ lineNo: 1, status: 'HOLD' }] } })), null);
});

test('전체 선택은 보이는 선택 가능한 행만 대상으로 하고 일부 선택은 indeterminate다', () => {
  const visible = [job('a'), job('b', { status: 'QUEUED' }), job('c')];
  const none = new Set();
  assert.deepEqual(selectAllState(visible, none), { selectable: 2, selected: 0, checked: false, indeterminate: false });
  const one = toggleSelectAll(visible, none);
  assert.deepEqual([...one].sort(), ['a', 'c']);
  assert.deepEqual(selectAllState(visible, new Set(['a'])), { selectable: 2, selected: 1, checked: false, indeterminate: true });
  assert.deepEqual(selectAllState(visible, one), { selectable: 2, selected: 2, checked: true, indeterminate: false });
  // 다시 누르면 보이는 행만 해제하고, 숨겨진 선택은 남긴다.
  const hidden = new Set([...one, 'z']);
  assert.deepEqual([...toggleSelectAll(visible, hidden)].sort(), ['z']);
});

test('선택 삭제 목록은 지금 삭제할 수 있는 작업만 남긴다', () => {
  const jobs = [job('a'), job('b', { status: 'RUNNING' }), job('c')];
  const picked = deletableSelection(jobs, new Set(['a', 'b']));
  assert.deepEqual(picked.map(entry => entry.id), ['a']);
});

test('삭제 대상 경로는 작업과 같은 작업을 가리키는 firstJobs 항목만 포함한다', () => {
  const root = {
    jobs: { a: { rows: [{ centerQueueId: 'c1' }] }, b: { rows: [] } },
    'center-queue': { firstJobs: { '2026-12-22_이로움': 'a', '2026-12-22_다른채널': 'x' } },
  };
  const targets = deleteTargets(root, ['a']);
  assert.deepEqual(targets.jobPaths, ['jobs/a']);
  assert.deepEqual(targets.firstJobPaths, ['center-queue/firstJobs/2026-12-22_이로움']);
  assert.deepEqual(targets.centerIds, ['c1']);
});

test('삭제는 작업·firstJobs만 지우고 센터 예약을 대기열로 돌리며 감사 한 줄을 남긴다', () => {
  const root = {
    jobs: {
      a: { id: 'a', filename: 'mock-a.xlsx', status: 'READY', rows: [{ centerQueueId: 'c1', lineNo: 1 }] },
      b: { id: 'b', filename: 'mock-b.xlsx', status: 'HOLD', rows: [] },
      keep: { id: 'keep', filename: 'mock-keep.xlsx', status: 'READY', rows: [] },
    },
    'center-queue': {
      entries: { c1: { id: 'c1', state: 'RESERVED', jobId: 'a', reservedAt: at } },
      firstJobs: { '2026-12-22_이로움': 'a', '2026-12-22_다른': 'keep' },
    },
    ledger: { mock: { keep: true } },
  };
  deleteJobsWithCenters(root, ['a', 'b'], at);
  assert.equal(root.jobs.a, undefined);
  assert.equal(root.jobs.b, undefined);
  assert.ok(root.jobs.keep);
  assert.equal(root['center-queue'].entries.c1.state, 'WAITING');
  assert.equal(root['center-queue'].entries.c1.jobId, undefined);
  assert.deepEqual(root['center-queue'].firstJobs, { '2026-12-22_다른': 'keep' });
  assert.deepEqual(root.ledger, { mock: { keep: true } });
  const logs = Object.values(root.auditLogs);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'ORDER_JOBS_DELETED');
  assert.match(logs[0].detail, /주문 작업 2개 삭제/);
});

test('제출 기록이 있는 작업이 섞이면 전체 삭제를 거부하고 아무것도 지우지 않는다', () => {
  const root = {
    jobs: {
      a: { id: 'a', filename: 'mock-a.xlsx', status: 'READY', rows: [{ centerQueueId: 'c1', lineNo: 1 }] },
      done: { id: 'done', filename: 'mock-done.xlsx', status: 'COMPLETED', rows: [] },
    },
    'center-queue': { entries: { c1: { id: 'c1', state: 'RESERVED', jobId: 'a' } }, firstJobs: { k: 'a' } },
  };
  assert.throws(() => deleteJobsWithCenters(root, ['a', 'done'], at), /주문이 완료된 작업/);
  assert.ok(root.jobs.a);
  assert.equal(root['center-queue'].entries.c1.state, 'RESERVED');
  assert.equal(root.auditLogs, undefined);
});

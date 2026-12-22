import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewGroups, reviewReason, formatWon } from './review-display.mjs';

test('떨어진 같은 묶음을 합치고 lineNo로 발주서를 연결하며 금액을 합산하지 않는다', () => {
  const reason = '검증 완료. 결제금액 1006000원, 배송비 0원.';
  const details = [{ lineNo: 3, status: 'READY', vendor: 'bofeel', orderGroup: 1, reason }, { lineNo: 4, status: 'READY', orderGroup: 2 }, { lineNo: 8, status: 'HOLD', vendor: 'bofeel', orderGroup: 1, reason }];
  const rows = [{ lineNo: 8, recipientName: '가상수취인' }, { lineNo: 3, recipientName: '가상수취인' }];
  const groups = reviewGroups(details, rows);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].entries.map(e => e.detail.lineNo), [3, 8]);
  assert.equal(groups[0].entries[0].row, rows[1]);
  assert.equal(groups[0].status, 'HOLD');
  assert.deepEqual(groups[0].amounts, { total: 1006000, fee: 0 });
  assert.equal(details[0].reason, reason);
});
test('묶음 없는 행은 개별 유지하고 업체가 다른 묶음은 분리한다', () => {
  const groups = reviewGroups([{ lineNo: 1, status: 'READY' }, { lineNo: 2, status: 'FAILED' }, { lineNo: 3, status: 'READY', orderGroup: 1, vendor: 'bofeel' }, { lineNo: 4, status: 'READY', orderGroup: 1, vendor: 'eroum' }]);
  assert.equal(groups.length, 4);
  assert.equal(groups[0].orderGroup, null);
  assert.equal(groups[1].status, 'FAILED');
  assert.equal(groups[1].entries[0].row, undefined);
  assert.equal(groups[2].amounts, null);
});
test('서로 다른 보고 금액은 선택하지 않고 불일치를 표시한다', () => {
  const groups = reviewGroups([1000, 2000].map((total, i) => ({ lineNo: i, status: 'READY', orderGroup: 1, reason: `결제금액 ${total}원, 배송비 0원.` })));
  assert.equal(groups[0].amountConflict, true);
  assert.equal(groups[0].amounts, null);
});
test('묶음 사유에서만 총액을 제거하고 나머지 경고를 보존한다', () => {
  const reason = '검증 완료. 결제금액 1006000원, 배송비 0원. 추가 확인 필요';
  assert.equal(reviewReason(reason, true), '검증 완료.  추가 확인 필요');
  assert.match(reviewReason(reason), /1,006,000원/);
  assert.equal(formatWon(0), '0원');
  assert.equal(formatWon(undefined), '미확인');
  assert.deepEqual(reviewGroups(), []);
});

test('회사 PC 마지막 응답 표시는 3분을 넘으면 응답 없음, 기록이 없거나 시각이 미래면 확인 필요로 보인다', async () => {
  const { workerHeartbeatView } = await import('./review-display.mjs');
  const now = Date.parse('2026-12-22T01:10:00Z');
  assert.equal(workerHeartbeatView(null, now).tone, 'unknown');
  assert.equal(workerHeartbeatView({ lastSeenAt: '잘못된 값' }, now).tone, 'unknown');
  assert.deepEqual(workerHeartbeatView({ lastSeenAt: '2026-12-22T01:09:30Z', state: 'IDLE' }, now), { tone: 'ok', label: '회사 PC 정상 · 방금', minutes: 0 });
  assert.match(workerHeartbeatView({ lastSeenAt: '2026-12-22T01:08:00Z', state: 'RUNNING' }, now).label, /2분 전 · 작업 실행 중/);
  assert.deepEqual(workerHeartbeatView({ lastSeenAt: '2026-12-22T01:06:00Z' }, now), { tone: 'stale', label: '회사 PC 응답 없음 · 마지막 4분 전', minutes: 4 });
  assert.match(workerHeartbeatView({ lastSeenAt: '2026-12-21T01:10:00Z' }, now).label, /1일 전/);
  assert.equal(workerHeartbeatView({ lastSeenAt: '2026-12-22T02:10:00Z' }, now).tone, 'unknown');
});

test('묶음 머리글 금액은 승인 증명에 묶이는 숫자 필드를 쓰고 문구와 다르면 충돌로 표시한다', async () => {
  const { approvalAmountProblem, APPROVED_AMOUNT_TEXT_MISMATCH } = await import('./order-approval.mjs');
  const detail = (lineNo, extra) => ({ lineNo, status: 'READY', orderGroup: 1, vendor: 'bofeel', ...extra });
  const same = [detail(1, { reason: '완료. 결제금액 53000원, 배송비 3000원.', settlePrice: 53000, deliveryCharge: 3000 })];
  assert.deepEqual(reviewGroups(same, [])[0].amounts, { total: 53000, fee: 3000 });
  assert.equal(approvalAmountProblem({ rows: [{ lineNo: 1 }], report: { details: same } }), null);
  // Codex 독립 검토 재현: 문구 1,000원·0원, 숫자 53,000원·3,000원
  const forged = [detail(1, { reason: '완료. 결제금액 1000원, 배송비 0원.', settlePrice: 53000, deliveryCharge: 3000 })];
  const group = reviewGroups(forged, [])[0];
  assert.equal(group.amountConflict, true);
  assert.equal(group.amounts, null);
  assert.equal(approvalAmountProblem({ rows: [{ lineNo: 1 }], report: { details: forged } }), APPROVED_AMOUNT_TEXT_MISMATCH);
  // 숫자만 있고 문구 금액이 없으면 숫자를 표시한다.
  assert.deepEqual(reviewGroups([detail(1, { reason: '완료.', settlePrice: 140000, deliveryCharge: 0 })], [])[0].amounts, { total: 140000, fee: 0 });
});

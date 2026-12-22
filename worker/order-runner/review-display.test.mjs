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

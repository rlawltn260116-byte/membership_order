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

test('카드 머리글은 확정 우편번호를 쓰고 같은 수취인·주소는 행에서 숨기며 다른 값은 보인다', async () => {
  const { reviewCardView, confirmedPostcode } = await import('./review-display.mjs');
  const base = { recipientName: '가상수취인', recipientPhone: '010-0000-0000', zipcode: '', address: '가상시 가상구 시험로 1', addressDetail: '101호' };
  const rows = [
    { lineNo: 1, ...base, destination: '가상시 가상구 시험로 1 101호_가상수취인님', option: '블루', quantity: '2', productName: '가상상품' },
    { lineNo: 2, ...base, destination: '가상시 가상구 시험로 1 101호/가상수취인D', option: '', quantity: '1' },
    { lineNo: 3, ...base, recipientName: '다른수취인', recipientPhone: '010-1111-1111', address: '가상시 가상구 다른로 9', destination: '가상시 가상구 다른로 9 101호_다른수취인', quantity: '1' },
    { lineNo: 4, ...base, destination: '가상시 가상구 시험로 1 101호_가상센터', quantity: '1' },
  ];
  const decision = '우편번호 확정: 54321';
  const details = rows.map(row => ({ lineNo: row.lineNo, status: 'READY', vendor: 'bofeel', orderGroup: 1, postcodeDecision: decision, quantity: Number(row.quantity) }));
  const [group] = reviewGroups(details, rows);
  const card = reviewCardView(group);
  assert.deepEqual(card.header, { name: '가상수취인', phone: '010-0000-0000', postcode: '54321', address: '가상시 가상구 시험로 1 101호' });
  assert.deepEqual(card.entries[0].differs, { name: false, phone: false, address: false });
  assert.equal(card.entries[0].showDestination, false, '님 표기만 다른 납품처는 숨긴다');
  assert.equal(card.entries[1].showDestination, false, '내부 표기 D만 다른 납품처는 숨긴다');
  assert.deepEqual(card.entries[2].differs, { name: true, phone: true, address: true }, '머리글과 다른 수취인·연락처·주소는 보인다');
  assert.equal(card.entries[2].showDestination, false);
  assert.equal(card.entries[3].showDestination, true, '수취인과 다른 이름이 적힌 납품처는 보인다');
  // 우편번호 확정 값이 다르면 주소 차이로 본다.
  const other = reviewCardView({ entries: [{ row: rows[0], detail: details[0] }, { row: rows[1], detail: { ...details[1], postcodeDecision: '우편번호 확정: 11111' } }] });
  assert.equal(other.entries[1].differs.address, true);
  assert.equal(confirmedPostcode({ postcodeDecision: '우편번호 미확정' }, { zipcode: '12345' }), '12345');
  assert.equal(confirmedPostcode(null, null), '');
});

test('납품처 주소가 행 주소와 다르면 보이고 납품처가 없으면 숨긴다', async () => {
  const { destinationRedundant } = await import('./review-display.mjs');
  const row = { recipientName: '가상수취인', address: '가상시 시험로 12', addressDetail: '' };
  assert.equal(destinationRedundant({ ...row, destination: '가상시 시험로 1_가상수취인' }), false);
  assert.equal(destinationRedundant({ ...row, destination: '가상시 시험로 12, 가상수취인' }), true);
  assert.equal(destinationRedundant({ ...row, destination: '가상시 시험로 12' }), true);
  assert.equal(destinationRedundant({ ...row, destination: '' }), true);
  assert.equal(destinationRedundant({ recipientName: '', address: '', destination: '가상시 시험로 12' }), false);
  // 독립 검토 재현: 공백을 모두 지우면 다른 번지·상세주소가 같아 보인다. 단어 경계를 지켜 다르게 본다.
  assert.equal(destinationRedundant({ recipientName: 'TEST', address: 'TEST-ROAD 1', addressDetail: '23', destination: 'TEST-ROAD 12 3_TEST' }), false);
  assert.equal(destinationRedundant({ recipientName: 'TEST', address: 'TEST-ROAD 1', addressDetail: '23', destination: 'TEST-ROAD 1 23_TEST' }), true);
  assert.equal(destinationRedundant({ recipientName: '가상수취인', address: '가상시 시험로 1', addressDetail: '', destination: '가상시 시험로 1/가상수취인 D' }), true);
  assert.equal(destinationRedundant({ recipientName: '가상수취인', address: '가상시 시험로 1', addressDetail: '', destination: '가상시 시험로 1_다른수취인' }), false);
  // 재검토 재현: 이름 표기 정리(님·D/H)는 수취인 이름 꼬리에만 적용한다. 주소 끝 H는 지우지 않는다.
  assert.equal(destinationRedundant({ recipientName: 'TEST-CENTER', address: 'TEST-ROAD 1 가상빌딩', destination: 'TEST-ROAD 1 가상빌딩 H' }), false);
  assert.equal(destinationRedundant({ recipientName: '', address: 'TEST-ROAD 1 가상빌딩', destination: 'TEST-ROAD 1 가상빌딩 H' }), false);
  assert.equal(destinationRedundant({ recipientName: 'TEST-CENTER', address: 'TEST-ROAD 1 가상빌딩 H', destination: 'TEST-ROAD 1 가상빌딩 H' }), true);
  assert.equal(destinationRedundant({ recipientName: 'TEST-CENTER', address: 'TEST-ROAD 1 가상빌딩', destination: 'TEST-ROAD 1 가상빌딩님' }), false);
  assert.equal(destinationRedundant({ recipientName: '가상수취인', address: '가상시 시험로 1', destination: '가상시 시험로 1_가상수취인님 D' }), true);
});

test('사이트 옵션은 수량 구간과 기본 옵션을 빼고 발주서와 다를 때만 보인다', async () => {
  const { siteOptionLabel, siteOptionNote } = await import('./review-display.mjs');
  assert.equal(siteOptionLabel('파스텔블루 / 1개 ~ 2개'), '파스텔블루');
  assert.equal(siteOptionLabel('레드 / 3개 이상'), '레드');
  assert.equal(siteOptionNote('블루', '파스텔블루 / 1개 ~ 2개'), '파스텔블루');
  assert.equal(siteOptionNote('블루', '블루 / 1개 ~ 2개'), '');
  assert.equal(siteOptionNote('', '기본 옵션'), '');
  assert.equal(siteOptionNote('블루', '기본 옵션'), '옵션 없음', '발주서 옵션이 사이트에 없으면 차이를 보인다');
  assert.equal(siteOptionNote('', '레드'), '레드', '발주서에 옵션이 없는데 사이트가 옵션을 고르면 보인다');
  assert.equal(siteOptionNote('블루', '옵션 미확정'), '미확정');
  assert.equal(siteOptionNote('블루', undefined), '');
});

test('수량이 발주서와 다르면 차이를 돌려주고 정상 행 안내 문구는 숨기되 다른 내용은 남긴다', async () => {
  const { quantityMismatch, readyReasonExtra, shippingFeeLabel, reviewCardView } = await import('./review-display.mjs');
  assert.equal(quantityMismatch({ quantity: '2' }, { quantity: 2 }), null);
  assert.equal(quantityMismatch({ quantity: '2개' }, { quantity: 2 }), null);
  assert.deepEqual(quantityMismatch({ quantity: '2' }, { quantity: 3 }), { sheet: '2', site: 3 });
  assert.deepEqual(quantityMismatch({ quantity: '' }, { quantity: 1 }), { sheet: '없음', site: 1 });
  assert.equal(quantityMismatch({ quantity: '2' }, {}), null);
  assert.equal(quantityMismatch(undefined, { quantity: 2 }), null);
  const ready = 'HTTP 금액·배송비·결제·동의·신규 배송지 대조 완료. 실제 제출 잠금은 별도입니다. 결제금액 53000원, 배송비 3000원.';
  assert.equal(readyReasonExtra(ready), '');
  assert.equal(readyReasonExtra('HTTP 주문 접수 번호를 확인했습니다.'), '');
  assert.equal(readyReasonExtra(`${ready} 추가 확인 필요`), '추가 확인 필요');
  assert.equal(shippingFeeLabel(0), '배송비 없음');
  assert.equal(shippingFeeLabel(3000), '배송비 3,000원');
  assert.equal(shippingFeeLabel(undefined), '배송비 미확인');
  // 보류 행은 안내 문구 정리 대상이 아니다(사유는 화면에서 그대로 보인다).
  const card = reviewCardView({ entries: [{ row: undefined, detail: { lineNo: 1, status: 'HOLD', reason: '확인된 사이트 옵션 식별자가 없습니다.' } }] });
  assert.equal(card.entries[0].readyExtra, '');
  assert.deepEqual(card.header, { name: '', phone: '', postcode: '', address: '' });
  assert.deepEqual(card.entries[0].differs, { name: false, phone: false, address: false });
});

test('발주서 수량은 문자열·숫자 모두 표시하고 비교한다', async () => {
  const { quantityText, quantityMismatch } = await import('./review-display.mjs');
  assert.equal(quantityText('2'), '2개');
  assert.equal(quantityText(3), '3개');
  assert.equal(quantityText('2세트'), '2세트');
  assert.equal(quantityText(''), '-');
  assert.equal(quantityText(undefined), '-');
  assert.equal(quantityMismatch({ quantity: 2 }, { quantity: 2 }), null);
  assert.deepEqual(quantityMismatch({ quantity: 2 }, { quantity: 4 }), { sheet: '2', site: 4 });
});

// 이로움 우편번호 자동 조회와 배송지 여러 곳 순차 제출(12-29)의 합성 시험. 실제 요청·고객정보 없음.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { planOrders, submissionProblem, eroumScopeProblem, EROUM_SCOPE_REASON, EROUM_NOT_SENT_REASON } from './b2b-orders.mjs';
import { prepareHttpJob, runQueueVendor } from './b2b-queue.mjs';
import { submissionContent, eroumDestinationProblem, approvalAmountProblem, APPROVED_AMOUNT_MISSING } from './order-approval.mjs';
import { resolveEroumPostcode, bofeelPostcodeKeyword } from './bofeel-postcode.mjs';
import { lookupBofeelPostcodes } from './b2b-postcode-lookup.mjs';

const env = { ENABLE_B2B_HTTP_CART: 'true', ENABLE_EROUM_HTTP_PREPARE: 'true', ENABLE_B2B_HTTP_SUBMIT: 'true',
  B2B_HTTP_SUBMIT_VENDORS: 'bofeel,eroum', EROUM_REFERENCE_PAYMENT_CONFIRMED: 'true',
  FINAL_SUBMISSION_APPROVAL_KEY: '모의 승인 코드 시험 전용 값', EROUM_LOGIN_ID: 'mock-id', EROUM_LOGIN_PASSWORD: 'mock-password' };
const amount = { vendor: 'eroum', settlePrice: 120, deliveryCharge: 0, installationCharge: 0, remoteAreaCharge: 0, paymentMethod: '월 마감 정산' };
const filename = '20261229_직배(이로움) 합성 발주서.xlsx';

// 합성 5행: 배송지 5곳, 배송지마다 상품 1행(SPORTY 4행, Handy 1행). 우편번호 칸은 비어 있다.
const SHEET = [
  { lineNo: 2, recipientName: '합성일', recipientPhone: '01000000001', address: '서울특별시 모의구 가상로 10 101동 1호', productName: 'SPORTY', memo: '합성 비고 일' },
  { lineNo: 3, recipientName: '합성이', recipientPhone: '01000000002', address: '광주광역시 모의구 가상로 20 (가상동) 2층', productName: 'SPORTY', memo: '' },
  { lineNo: 4, recipientName: '합성삼', recipientPhone: '01000000003', address: '경기도 모의시 가상구 모의로 30-1', productName: 'SPORTY', memo: '' },
  { lineNo: 5, recipientName: '합성사', recipientPhone: '01000000004', address: '부산광역시 모의구 가상동 44-5 3층', productName: 'SPORTY', memo: '', quantity: 2 },
  { lineNo: 6, recipientName: '합성오', recipientPhone: '01000000005', address: '전라남도 모의군 가상읍 모의길 6', productName: '성인용보행기 Handy', memo: '' },
];
// 보필몰 공개 검색 응답 형식(resultData.codeData/addressData). 광주·전남은 통합 명칭으로 돌아오는 경우를 넣는다.
const RESULTS = {
  '서울특별시 모의구 가상로 10': [['서울특별시 모의구 가상로 10 (가상동)', '서울특별시 모의구 가상동 1', '00001']],
  '광주광역시 모의구 가상로 20': [['전남광주통합특별시 모의구 가상로 20 (가상동, 합성빌딩)', '전남광주통합특별시 모의구 가상동 2', '00002']],
  '경기도 모의시 가상구 모의로 30-1': [['경기도 모의시 가상구 모의로 30-1', '경기도 모의시 가상구 모의동 3', '00003'],
    ['경기도 모의시 가상구 모의로 30-2', '경기도 모의시 가상구 모의동 4', '00009']],
  '부산광역시 모의구 가상동 44-5': [['부산광역시 모의구 다른로 45', '부산광역시 모의구 가상동 44-5', '00004']],
  '전라남도 모의군 가상읍 모의길 6': [['전남광주통합특별시 모의군 가상읍 모의길 6', '전남광주통합특별시 모의군 가상읍 모의리 6', '00005']],
};
const response = items => ({ resultData: { codeData: { code: '0' }, addressData: items.map(([roadAddress, groundAddress, zoneCode]) => ({ roadAddress, groundAddress, zoneCode })) } });
const sheetJob = (rows = SHEET, extra = {}) => ({ id: 'mock-eroum-multi', status: 'QUEUED', executionMode: 'PREPARE', sourceSystem: '이로움', filename,
  selectedSheet: '발주', sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible' }] },
  rows: rows.map(row => ({ sourceSheet: '발주', sourceSystem: '이로움', quantity: 1, zipcode: '', addressDetail: '', status: 'READY', ...row })), ...extra });

function lookup(results = RESULTS) {
  const calls = [];
  return { calls, fn: async (keywords, options) => { calls.push({ keywords: [...keywords], env: options.env }); return keywords.map(k => results[k] === null ? null : response(results[k] ?? [])); } };
}
// 합성 준비 자식: 배송지 묶음마다 금액·결제 확인 완료 결과를 돌려준다.
const readyVendor = calls => async (vendor, groups, options) => {
  calls.push({ vendor, groups, submitMode: options.submitMode });
  return { submissionReady: true, details: groups.flatMap((group, index) => group.rows.map(row => ({ lineNo: row.lineNo, status: 'READY', vendor: 'eroum',
    orderGroup: index + 1, reason: '합성 준비', ...amount }))) };
};
function sign(value) {
  const prefix = `${value.id}:${value.dashboardReview.submissionRequestId}:`, key = env.FINAL_SUBMISSION_APPROVAL_KEY;
  value.dashboardReview.approvalProof = createHash('sha256').update(prefix + key).digest('hex');
  value.dashboardReview.contentApprovalProof = createHash('sha256').update(prefix + submissionContent(value) + ':' + key).digest('hex');
  return value;
}
// 준비 결과를 사람이 검토 수락 → 주문 확정한 제출 작업(운영 화면이 만드는 형태)으로 바꾼다.
function approvedJob(prepared, rows, id = 'mock-eroum-multi') {
  return sign({ ...sheetJob([], { id }), rows, status: 'RUNNING', executionMode: 'SUBMIT', claimedFromStatus: 'SUBMIT_QUEUED',
    report: { details: prepared.details }, dashboardReview: { decision: 'ACCEPTED', reviewedFromStatus: 'REVIEWED', finalSubmissionApproved: true,
      finalSubmissionApprovedAt: new Date().toISOString(), submissionRequestId: 'mock-request-multi' } });
}
async function prepareFive() {
  const search = lookup(), calls = [];
  const result = await prepareHttpJob(sheetJob(), { env, lookupPostcodes: search.fn, runVendor: readyVendor(calls) });
  return { search, calls, result };
}
// 공유 원장·행 잠금·저장 모의. 같은 원본 행 키나 요청 번호는 한 번만 예약된다.
function ledgerStore() {
  const used = new Set(), locks = new Set(), saved = {}, events = [];
  return { used, saved, events,
    reserveLedger: async (requestId, keys) => { const list = [requestId, ...[].concat(keys)]; events.push(['예약', requestId]);
      if (list.some(key => used.has(key))) return false; list.forEach(key => used.add(key)); return true; },
    lockRow: async lineNo => { events.push(['잠금', lineNo]); if (locks.has(lineNo)) return false; locks.add(lineNo); return true; },
    record: async (lineNo, value) => { events.push(['저장', lineNo, value.state]); saved[lineNo] = value; } };
}
// 제출 자식 모의: 묶음마다 별도 호출(별도 프로세스)이며 onPrepared가 원장·잠금 뒤 전송을 한 번 부른다.
function submitVendor(calls, states, { sent = [] } = {}) {
  return async (vendor, groups, options) => {
    assert.equal(vendor, 'eroum'); assert.equal(options.submitMode, true); assert.equal(groups.length, 1); assert(groups[0].rows.length >= 1 && groups[0].rows.length <= 30);
    const index = calls.length; calls.push(groups);
    const prepared = { submissionReady: true, sourceKeys: groups[0].rows.map(r => r.sourceKey),
      details: groups[0].rows.map(r => ({ lineNo: r.lineNo, status: 'READY', vendor: 'eroum', orderGroup: 1, ...amount })) };
    const submission = await options.onPrepared(prepared, async () => { sent.push(index); return states[index]; });
    return { ...prepared, submission };
  };
}

test('이로움 우편번호 검색어는 시·도~건물번호(지번)까지만 보내고 이름·연락처·상세주소·비고는 보내지 않는다', async () => {
  const { search, calls, result } = await prepareFive();
  assert.equal(search.calls.length, 1);
  assert.deepEqual(search.calls[0].keywords, ['서울특별시 모의구 가상로 10', '광주광역시 모의구 가상로 20', '경기도 모의시 가상구 모의로 30-1',
    '부산광역시 모의구 가상동 44-5', '전라남도 모의군 가상읍 모의길 6']);
  const sent = JSON.stringify(search.calls[0].keywords);
  for (const row of SHEET) for (const value of [row.recipientName, row.recipientPhone, row.memo, '101동', '1호', '2층', '3층', '(가상동)'].filter(Boolean)) assert(!sent.includes(value), value);
  // 조회에는 로그인이 필요 없다. 조회 함수에 넘긴 env를 그대로 쓰더라도 자식에는 로그인 값을 넘기지 않는다(아래 별도 시험).
  assert.equal(calls.length, 1); assert(result.preparedRows.every(row => row.postcodeSearchResponse));
});

test('우편번호 조회 프로세스에는 로그인 정보·승인 키를 넘기지 않는다', async () => {
  let childEnv;
  const execute = (_, __, options, done) => { childEnv = options.env; const stdin = new EventEmitter(); stdin.end = () => done(null, '[]'); return { stdin }; };
  assert.deepEqual(await lookupBofeelPostcodes(['서울특별시 모의구 가상로 10'], { env: { ...env, BOFEEL_LOGIN_ID: 'x', BOFEEL_LOGIN_PASSWORD: 'y' }, execute }), []);
  assert.equal(childEnv.ENABLE_B2B_HTTP_CART, 'true');
  for (const key of Object.keys(childEnv)) assert.doesNotMatch(key, /LOGIN|PASSWORD|APPROVAL|SECRET|TOKEN|FIREBASE/);
});

test('합성 5행 준비는 한 번의 준비 프로세스(로그인 1회)에 5묶음을 보내고 이로움 주소 형식으로 채운다', async () => {
  const { calls, result } = await prepareFive();
  assert.equal(calls.length, 1); assert.equal(calls[0].submitMode, false); assert.equal(calls[0].groups.length, 5);
  assert(calls[0].groups.every(group => group.rows.length === 1 && group.addressMode === 'new'));
  const recipients = calls[0].groups.map(group => group.rows[0].recipient);
  assert.deepEqual(recipients.map(r => [r.postcode, r.address, r.detail]), [
    ['00001', '서울특별시 모의구 가상로 10 (가상동)', '101동 1호'],
    // 시·도는 발주서 원문(광주광역시) 표기를 유지하고, 주소 괄호와 같은 동 이름은 나머지 주소에서 뺀다.
    ['00002', '광주광역시 모의구 가상로 20 (가상동, 합성빌딩)', '2층'],
    ['00003', '경기도 모의시 가상구 모의로 30-1', ''],
    // 지번 원문은 검증된 도로명 주소로 바꾸며 나머지 주소는 원문 뒷부분을 그대로 둔다.
    ['00004', '부산광역시 모의구 다른로 45', '3층'],
    ['00005', '전라남도 모의군 가상읍 모의길 6', ''],
  ]);
  assert.deepEqual(recipients.map(r => r.memo), SHEET.map(r => r.memo));
  assert.equal(result.canSubmit, true);
  assert.deepEqual(result.details.map(d => d.postcodeDecision), ['00001', '00002', '00003', '00004', '00005'].map(z => `우편번호 확정: ${z}`));
  // 화면 확정 전 검사(운영 페이지)도 배송지마다 한 행이면 통과한다.
  const screenJob = { ...sheetJob(result.preparedRows), report: { details: result.details } };
  assert.equal(eroumDestinationProblem(screenJob), null); assert.equal(approvalAmountProblem(screenJob), null);
});

test('PREPARE 브리지는 배송지마다 상품 1~30행이면 여러 묶음도 확정 가능으로 받고 30행을 넘으면 받지 않는다', async () => {
  const run = async groups => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); const commands = [];
    child.stdin = new Writable({ write(chunk, _, done) { const command = JSON.parse(chunk); commands.push(command); queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ event: 'prepared', cartVerified: true, preparationReady: true, submissionReady: false,
        details: command.groups.flatMap((g, i) => g.rows.map(r => ({ lineNo: r.lineNo, status: 'READY', reason: '합성', orderGroup: i + 1, ...amount }))) }) + '\n'); }); done(); } });
    child.stdin.on('finish', () => queueMicrotask(() => child.emit('close', 0)));
    const result = await runQueueVendor('eroum', groups, { env, spawn: () => child });
    assert.equal(commands.length, 1); assert.equal(commands[0].executionMode, 'PREPARE');
    return result;
  };
  assert.equal((await run([1, 2, 3, 4, 5].map(n => ({ rows: [{ lineNo: n }] })))).submissionReady, true);
  assert.equal((await run([{ rows: [{ lineNo: 1 }, { lineNo: 2 }] }, { rows: [{ lineNo: 3 }] }])).submissionReady, true);
  assert.equal((await run([{ rows: Array.from({ length: 31 }, (_, i) => ({ lineNo: i + 1 })) }])).submissionReady, false);
  assert.equal((await run([{ rows: Array.from({ length: 20 }, (_, i) => ({ lineNo: i + 1 })) }, { rows: Array.from({ length: 11 }, (_, i) => ({ lineNo: i + 21 })) }])).submissionReady, false);
});

test('준비→승인→제출: 5묶음을 묶음마다 별도 프로세스로 원장 예약·행 잠금 뒤 한 번씩 보내 5건 모두 접수한다', async () => {
  const { result } = await prepareFive();
  const value = approvedJob(result, result.preparedRows);
  assert.equal(submissionProblem(value, env), null);
  const store = ledgerStore(), calls = [], sent = [];
  const states = [1, 2, 3, 4, 5].map(n => ({ state: 'SUBMITTED', orderNumber: `202612290000000${n}` }));
  const submitted = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => null,
    lookupPostcodes: () => assert.fail('제출 단계는 우편번호를 다시 조회하지 않는다'), runVendor: submitVendor(calls, states, { sent }) });
  assert.equal(calls.length, 5); assert.deepEqual(sent, [0, 1, 2, 3, 4]);
  // 저장된 검색 근거로 같은 주소·우편번호를 다시 계산해 보낸다.
  assert.deepEqual(calls.map(groups => groups[0].rows[0].recipient.postcode), ['00001', '00002', '00003', '00004', '00005']);
  assert.deepEqual(store.events.filter(e => e[0] === '예약').map(e => e[1]), [1, 2, 3, 4, 5].map(n => `mock-request-multi-group-${n}`));
  for (const lineNo of [2, 3, 4, 5, 6]) {
    const order = store.events.filter(e => e[1] === lineNo || e[0] === '예약').map(e => e[0]);
    assert(order.indexOf('잠금') < order.indexOf('저장'));
  }
  assert(submitted.details.every(d => d.submissionState === 'SUBMITTED' && d.status === 'READY'));
  assert.deepEqual(submitted.details.map(d => d.orderGroup), [1, 2, 3, 4, 5]);
  assert.deepEqual(Object.values(store.saved).map(v => v.orderNumber), states.map(s => s.orderNumber));
});

test('2번째 묶음이 UNKNOWN이면 3~5번째 묶음은 전송 0회이고 앞 주문 결과 확인 전이라 보내지 않음으로 표시한다', async () => {
  const { result } = await prepareFive();
  for (const second of [{ state: 'UNKNOWN' }, { state: 'HOLD' }, { state: 'SUBMITTED', orderNumber: 'bad' }, undefined]) {
    const value = approvedJob(result, result.preparedRows);
    const store = ledgerStore(), calls = [], sent = [];
    const out = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => null,
      runVendor: submitVendor(calls, [{ state: 'SUBMITTED', orderNumber: '2026122900000001' }, second], { sent }) });
    assert.equal(calls.length, 2); assert.deepEqual(sent, [0, 1]);
    assert.equal(store.events.filter(e => e[0] === '예약').length, 2);
    const byLine = Object.fromEntries(out.details.map(d => [d.lineNo, d]));
    assert.equal(byLine[2].submissionState, 'SUBMITTED');
    assert.equal(byLine[3].submissionState, 'UNKNOWN');
    for (const lineNo of [4, 5, 6]) { assert.equal(byLine[lineNo].reason, EROUM_NOT_SENT_REASON); assert.equal(byLine[lineNo].status, 'HOLD'); }
    assert.equal(out.canSubmit, false);
    // 재실행은 기존 결과를 보존하고 남은 묶음을 자동으로 보내지 않는다.
    const again = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => store.saved, runVendor: () => assert.fail('재실행 자동 전송 금지') });
    assert(again.details.filter(d => d.lineNo !== 2).every(d => d.status === 'HOLD'));
  }
});

test('묶음 준비 단계 HOLD(금액 불일치 등)도 그 뒤 묶음의 로그인·전송을 막는다', async () => {
  const { result } = await prepareFive();
  const value = approvedJob(result, result.preparedRows), calls = [], store = ledgerStore();
  const out = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => null, runVendor: async (_, groups) => {
    calls.push(groups); return { details: [{ lineNo: groups[0].rows[0].lineNo, status: 'HOLD', reason: '합성 금액 보류' }], submissionReady: false, reason: '합성 금액 보류' }; } });
  assert.equal(calls.length, 1); assert.equal(store.events.length, 0);
  assert(out.details.slice(1).every(d => d.reason === EROUM_NOT_SENT_REASON));
});

test('같은 발주서 재업로드(새 작업)는 원장에서 거부되어 전송하지 않는다', async () => {
  const { result } = await prepareFive();
  const store = ledgerStore();
  await prepareHttpJob(approvedJob(result, result.preparedRows), { env, ...store, readSubmissions: async () => null,
    runVendor: submitVendor([], [1, 2, 3, 4, 5].map(n => ({ state: 'SUBMITTED', orderNumber: `202612290000000${n}` }))) });
  const value = approvedJob(result, result.preparedRows, 'mock-eroum-reupload');
  value.dashboardReview.submissionRequestId = 'mock-request-other'; sign(value);
  const sent = [];
  const out = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => null,
    runVendor: submitVendor([], [{ state: 'SUBMITTED', orderNumber: '2026122900000009' }], { sent }) });
  assert.deepEqual(sent, []); assert(out.details.every(d => d.status === 'HOLD'));
  assert.match(out.details[0].reason, /원장/);
});

test('원본 행 키는 우편번호 자동 조회 결과와 무관하다(직접 입력 우편번호와 같은 키)', async () => {
  const { result } = await prepareFive();
  const searched = planOrders(sheetJob(result.preparedRows)).rows.map(r => r.sourceKey);
  const typed = planOrders(sheetJob(SHEET.map((row, i) => ({ ...row, zipcode: `0000${i + 1}` })))).rows.map(r => r.sourceKey);
  assert.deepEqual(searched, typed);
});

test('우편번호 결과 없음·복수·불일치·조회 실패는 그 행만 사유와 함께 HOLD하고 다른 행은 준비한다', async () => {
  const cases = {
    none: [],
    multiple: [['서울특별시 모의구 가상로 10', '서울특별시 모의구 가상동 1', '00001'], ['서울특별시 모의구 가상로 10 (가상동, 다른건물)', '서울특별시 모의구 가상동 1', '00008']],
    mismatch: [['서울특별시 모의구 가상로 11', '서울특별시 모의구 가상동 1', '00001']],
    otherRegion: [['부산광역시 모의구 가상로 10', '부산광역시 모의구 가상동 1', '00001']],
    failed: null,
  };
  for (const [label, items] of Object.entries(cases)) {
    const search = lookup({ ...RESULTS, '서울특별시 모의구 가상로 10': items }), calls = [];
    const out = await prepareHttpJob(sheetJob(), { env, lookupPostcodes: search.fn, runVendor: readyVendor(calls) });
    const first = out.details.find(d => d.lineNo === 2);
    assert.equal(first.status, 'HOLD', label); assert.match(first.reason, /우편번호 보류/, label);
    assert.match(first.postcodeDecision, /우편번호 보류/, label);
    assert.equal(calls.length, 1, label); assert.equal(calls[0].groups.length, 4, label);
    assert.equal(out.canSubmit, false, label);
    assert.equal(env.LOCAL_LOGIN_BLOCKED, undefined, label);
  }
  // 조회 프로세스 전체 실패도 로그인 정지로 번지지 않고 행 HOLD로만 남는다. 실패 근거(null)는 다음 PREPARE에서 다시 조회한다.
  const flags = { ...env }; const calls = [];
  const failed = await prepareHttpJob(sheetJob(), { env: flags, lookupPostcodes: async () => { throw new Error('합성 실패'); }, runVendor: readyVendor(calls) });
  assert(failed.details.every(d => d.status === 'HOLD')); assert.equal(calls.length, 0); assert.equal(flags.LOCAL_LOGIN_BLOCKED, undefined);
  const search = lookup();
  const retried = await prepareHttpJob(sheetJob(failed.preparedRows), { env, lookupPostcodes: search.fn, runVendor: readyVendor([]) });
  assert.equal(search.calls[0].keywords.length, 5); assert.equal(retried.canSubmit, true);
  // 실제 응답(결과 없음 포함)이 저장된 행은 다시 조회하지 않는다.
  const stored = await prepareHttpJob(sheetJob(retried.preparedRows), { env, lookupPostcodes: () => assert.fail('저장된 근거 재조회 금지'), runVendor: readyVendor([]) });
  assert.equal(stored.canSubmit, true);
});

test('입력 우편번호와 검색 결과가 다르면 HOLD, 이로움 준비 스위치가 꺼져 있으면 조회하지 않는다', async () => {
  const rows = SHEET.slice(0, 1).map(row => ({ ...row, zipcode: '99999', postcodeSearchResponse: response(RESULTS['서울특별시 모의구 가상로 10']) }));
  assert.match(planOrders(sheetJob(rows)).rows[0].reason, /입력한 우편번호와 검색 결과가 다릅니다/);
  const off = await prepareHttpJob(sheetJob(), { env: { ...env, ENABLE_EROUM_HTTP_PREPARE: 'false' }, lookupPostcodes: () => assert.fail('꺼진 준비 조회 금지'), runVendor: () => assert.fail() });
  assert(off.details.every(d => d.status === 'HOLD'));
});

test('이로움 주소 변환은 시·도 원문 표기를 유지하고 괄호 동·건물명 중복을 빼며 판정 규칙은 보필과 같다', () => {
  const data = response([['전남광주통합특별시 모의구 가상로 20 (가상동, 합성빌딩)', '', '00002']]);
  assert.deepEqual(resolveEroumPostcode('광주광역시 모의구 가상로 20(가상동, 합성빌딩) 2층', data),
    { decision: 'USE', reason: '시·도 별칭표와 주소 본번·부번이 일치하는 검색 결과 1건을 확인했습니다.', postcode: '00002',
      roadAddress: '광주광역시 모의구 가상로 20 (가상동, 합성빌딩)', detail: '2층' });
  assert.equal(resolveEroumPostcode('광주 모의구 가상로 20', data).roadAddress, '광주 모의구 가상로 20 (가상동, 합성빌딩)');
  assert.equal(resolveEroumPostcode('광주광역시 모의구 가상로 20 (다른건물) 2층', data).detail, '(다른건물) 2층');
  // 12-29 공공기관 주소 1회 실제 조회에서 본 형식: 통합 명칭, 건물번호와 괄호 사이 공백 없음, 같은 값 2건.
  const observed = response([['전남광주통합특별시 모의구 가상로 20(가상동)', '전남광주통합특별시 모의구 가상동 9 합성청사', '00002'],
    ['전남광주통합특별시 모의구 가상로 20(가상동)', '전남광주통합특별시 모의구 가상동 9', '00002']]);
  const seen = resolveEroumPostcode('광주광역시 모의구 가상로 20 (가상동) 2층', observed);
  assert.deepEqual([seen.decision, seen.postcode, seen.roadAddress, seen.detail], ['USE', '00002', '광주광역시 모의구 가상로 20(가상동)', '2층']);
  // 별칭표 밖 시·도, 다른 시·군·구, 건물번호 불일치는 보필과 같이 HOLD다.
  for (const address of ['부산광역시 모의구 가상로 20', '광주광역시 다른구 가상로 20', '광주광역시 모의구 가상로 21', '모의구 가상로 20'])
    assert.equal(resolveEroumPostcode(address, data).decision, 'HOLD', address);
  assert.equal(bofeelPostcodeKeyword('광주광역시 모의구 가상로 20(가상동) 합성인 01000000000'), '광주광역시 모의구 가상로 20');
});

test('같은 배송지 같은 상품·옵션 2행·다른 업체 혼합·설치비·도서산간비는 계속 HOLD, 다른 상품 2행과 수량 2개는 허용한다', async () => {
  // 12-31: 같은 배송지의 다른 상품 2행은 한 묶음으로 확정할 수 있다.
  const twoRows = sheetJob([SHEET[0], { ...SHEET[0], lineNo: 7, productName: '성인용보행기 Handy' }].map(r => ({ ...r, zipcode: '00001' })));
  assert.equal(eroumScopeProblem(twoRows), null);
  assert.equal(planOrders(twoRows).groups.length, 1);
  const prepared = await prepareHttpJob(twoRows, { env, runVendor: readyVendor([]) });
  assert.equal(prepared.canSubmit, true);
  assert.equal(eroumDestinationProblem({ ...twoRows, report: { details: prepared.details } }), null);
  // 같은 상품·옵션이 같은 배송지에 두 행이면 사이트 화면도 막고 상세에서 구분할 수 없어 계속 보류한다.
  const duplicate = sheetJob([SHEET[0], { ...SHEET[0], lineNo: 7, memo: '다른 비고' }].map(r => ({ ...r, zipcode: '00001' })));
  assert.equal(eroumScopeProblem(duplicate), EROUM_SCOPE_REASON);
  const held = await prepareHttpJob(duplicate, { env, runVendor: readyVendor([]) });
  assert.equal(held.canSubmit, false);
  const signed = approvedJob(held, duplicate.rows);
  assert.equal(submissionProblem(signed, env), EROUM_SCOPE_REASON);
  assert(eroumDestinationProblem({ ...duplicate, report: { details: held.details } }));
  const mixed = sheetJob([{ ...SHEET[0], zipcode: '00001' }, { ...SHEET[1], zipcode: '00002', sourceSystem: '보필', productName: 'BFSH10' }]);
  assert.equal(eroumScopeProblem(mixed), EROUM_SCOPE_REASON);
  const quantity = sheetJob([{ ...SHEET[3], zipcode: '00004' }]);
  assert.equal(eroumScopeProblem(quantity), null); assert.equal(planOrders(quantity).rows[0].quantity, 2);
  for (const key of ['installationCharge', 'remoteAreaCharge']) {
    const { result } = await prepareFive();
    result.details[2][key] = 3000;
    const value = approvedJob(result, result.preparedRows), sent = [], store = ledgerStore();
    const out = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => null,
      runVendor: submitVendor([], [1, 2, 3, 4, 5].map(n => ({ state: 'SUBMITTED', orderNumber: `202612290000000${n}` })), { sent }) });
    // 한 묶음이라도 설치비·도서산간비가 0원이 아니면 제출 전 전체 사전 검사에서 막혀 첫 묶음부터 보내지 않는다.
    assert.deepEqual(sent, [], key); assert.equal(store.events.length, 0, key);
    assert(out.details.every(d => d.status === 'HOLD' && d.reason === APPROVED_AMOUNT_MISSING), key);
  }
});

test('운영 화면 검사는 묶음 번호가 없거나 겹치거나 행 수와 다르면 막는다', () => {
  const base = sheetJob(SHEET.map(r => ({ ...r, zipcode: '00001' })));
  const details = SHEET.map((r, i) => ({ lineNo: r.lineNo, status: 'READY', orderGroup: i + 1, productId: 'PRO-' + i, optionName: '기본 옵션', ...amount }));
  assert.equal(eroumDestinationProblem({ ...base, report: { details } }), null);
  for (const broken of [details.slice(1), details.map((d, i) => i === 1 ? { ...d, orderGroup: 1 } : d),
    details.map((d, i) => i === 1 ? { ...d, orderGroup: undefined } : d), details.map((d, i) => i === 1 ? { ...d, lineNo: 2 } : d),
    details.map((d, i) => i === 4 ? { ...d, orderGroup: 7 } : d), details.map((d, i) => i === 1 ? { ...d, productId: undefined } : d)])
    assert(eroumDestinationProblem({ ...base, report: { details: broken } }));
  // 12-31 같은 배송지 여러 상품: 같은 묶음 번호는 원본 배송지 칸이 같은 행끼리만, 같은 상품·옵션은 한 행만 허용한다.
  const same = sheetJob([SHEET[0], { ...SHEET[0], lineNo: 7, productName: '성인용보행기 Handy' }, SHEET[1]].map(r => ({ ...r, zipcode: '00001' })));
  const grouped = [{ lineNo: 2, orderGroup: 1, productId: 'A', optionName: '오렌지' }, { lineNo: 7, orderGroup: 1, productId: 'B', optionName: '기본 옵션' },
    { lineNo: 3, orderGroup: 2, productId: 'A', optionName: '오렌지' }].map(d => ({ ...d, status: 'READY', ...amount }));
  assert.equal(eroumDestinationProblem({ ...same, report: { details: grouped } }), null);
  for (const broken of [grouped.map(d => d.lineNo === 7 ? { ...d, productId: 'A', optionName: '오렌지' } : d),
    grouped.map(d => d.lineNo === 3 ? { ...d, orderGroup: 1 } : d), grouped.map(d => d.lineNo === 7 ? { ...d, orderGroup: 2 } : d)])
    assert(eroumDestinationProblem({ ...same, report: { details: broken } }));
});

// 12-31 한 배송지 여러 상품: 배송지 B에 상품 3행(옵션 없는 상품·옵션 있는 상품 포함), A·C는 1행.
const MULTI = [
  { ...SHEET[0], zipcode: '00001' },
  { ...SHEET[1], zipcode: '00002', productName: 'SPORTY', memo: '문 앞' },
  { ...SHEET[1], lineNo: 7, zipcode: '00002', productName: '성인용보행기 Handy', memo: '직접 전달' },
  { ...SHEET[1], lineNo: 8, zipcode: '00002', productName: 'DA-006 / 회색', memo: '' },
  { ...SHEET[2], zipcode: '00003' },
];
function multiStore() {
  const used = new Set(), locks = new Set(), saved = {}, events = [];
  return { saved, events,
    reserveLedger: async (requestId, keys) => { const list = [requestId, ...[].concat(keys)]; events.push(['예약', requestId, [].concat(keys).length]);
      if (list.some(key => used.has(key))) return false; list.forEach(key => used.add(key)); return true; },
    lockRow: async lineNo => { events.push(['잠금', lineNo]); if (locks.has(lineNo)) return false; locks.add(lineNo); return true; },
    record: async (lineNo, value) => { events.push(['저장', lineNo, value.state]); saved[lineNo] = value; } };
}
async function prepareMulti(rows = MULTI) {
  const calls = [];
  const result = await prepareHttpJob(sheetJob(rows), { env, lookupPostcodes: () => assert.fail('우편번호 입력 행은 조회하지 않는다'), runVendor: readyVendor(calls) });
  return { calls, result: { ...result, preparedRows: sheetJob(rows).rows }, job: sheetJob(rows) };
}

test('같은 배송지 상품 3행은 한 묶음으로 준비되고 묶음 금액은 행마다 같은 한 값이다(합산하지 않음)', async () => {
  const { calls, result, job } = await prepareMulti();
  assert.equal(eroumScopeProblem(job), null);
  assert.deepEqual(calls[0].groups.map(g => g.rows.map(r => r.lineNo)), [[2], [3, 7, 8], [4]]);
  assert.deepEqual(calls[0].groups[1].rows.map(r => r.recipient.memo), ['문 앞', '직접 전달', '']);
  assert.equal(result.canSubmit, true);
  assert.deepEqual(result.details.map(d => [d.lineNo, d.orderGroup]), [[2, 1], [3, 2], [4, 3], [7, 2], [8, 2]]);
  const screen = { ...job, report: { details: result.details } };
  assert.equal(eroumDestinationProblem(screen), null); assert.equal(approvalAmountProblem(screen), null);
});

test('여러 상품 묶음은 원장에 모든 행 키를 함께 예약하고 모든 행을 잠근 뒤 한 번 보내며 결과를 모든 행에 같게 기록한다', async () => {
  const { result } = await prepareMulti();
  const value = approvedJob(result, result.preparedRows);
  assert.equal(submissionProblem(value, env), null);
  const store = multiStore(), calls = [], sent = [], approved = [];
  const states = [1, 2, 3].map(n => ({ state: 'SUBMITTED', orderNumber: `202612310000000${n}` }));
  const runVendor = async (vendor, groups, options) => { approved.push(groups[0].approvedAmount); return submitVendor(calls, states, { sent })(vendor, groups, options); };
  const out = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => null, runVendor });
  assert.deepEqual(calls.map(groups => groups[0].rows.map(r => r.lineNo)), [[2], [3, 7, 8], [4]]);
  assert.deepEqual(sent, [0, 1, 2]);
  // 승인 금액은 묶음 단위 한 값이다(행 3개라도 3배로 합산하지 않음).
  assert(approved.every(a => a.settlePrice === amount.settlePrice && a.deliveryCharge === amount.deliveryCharge));
  const reserve = store.events.filter(e => e[0] === '예약');
  assert.deepEqual(reserve.map(e => [e[1], e[2]]), [['mock-request-multi-group-1', 1], ['mock-request-multi-group-2', 3], ['mock-request-multi-group-3', 1]]);
  const second = store.events.slice(store.events.indexOf(reserve[1]), store.events.indexOf(reserve[2]));
  assert.deepEqual(second.map(e => e.slice(0, 2)), [['예약', 'mock-request-multi-group-2'], ['잠금', 3], ['잠금', 7], ['잠금', 8], ['저장', 3], ['저장', 7], ['저장', 8]]);
  assert.deepEqual([3, 7, 8].map(n => store.saved[n].orderNumber), Array(3).fill('2026123100000002'));
  assert.equal(new Set([3, 7, 8].map(n => store.saved[n].submittedAt)).size, 1);
  assert(out.details.every(d => d.submissionState === 'SUBMITTED'));
});

test('여러 상품 묶음이 UNKNOWN이면 그 묶음 모든 행이 UNKNOWN이고 다음 배송지는 보내지 않는다', async () => {
  const { result } = await prepareMulti();
  for (const second of [{ state: 'UNKNOWN', diag: 'CONFIRM_DETAIL' }, { state: 'SUBMITTED', orderNumber: 'bad' }, undefined]) {
    const value = approvedJob(result, result.preparedRows);
    const store = multiStore(), calls = [], sent = [];
    const out = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => null,
      runVendor: submitVendor(calls, [{ state: 'SUBMITTED', orderNumber: '2026123100000001' }, second], { sent }) });
    assert.equal(calls.length, 2); assert.deepEqual(sent, [0, 1]);
    for (const n of [3, 7, 8]) { assert.equal(store.saved[n].state, 'UNKNOWN'); assert.match(store.saved[n].reason, /불명확/); }
    const byLine = Object.fromEntries(out.details.map(d => [d.lineNo, d]));
    for (const n of [3, 7, 8]) assert.equal(byLine[n].submissionState, 'UNKNOWN');
    assert.equal(byLine[4].reason, EROUM_NOT_SENT_REASON); assert.equal(store.saved[4], undefined);
    assert.equal(out.canSubmit, false);
    const again = await prepareHttpJob(value, { env, ...store, readSubmissions: async () => store.saved, runVendor: () => assert.fail('재실행 자동 전송 금지') });
    assert([3, 7, 8, 4].every(n => again.details.find(d => d.lineNo === n).status === 'HOLD'));
  }
});

test('여러 상품 묶음의 한 행이라도 잠금에 실패하거나 승인 금액이 다르면 보내지 않는다', async () => {
  const { result } = await prepareMulti();
  const value = approvedJob(result, result.preparedRows);
  const store = multiStore(), sent = [];
  const lockRow = async lineNo => { store.events.push(['잠금', lineNo]); return lineNo !== 7; };
  const out = await prepareHttpJob(value, { env, ...store, lockRow, readSubmissions: async () => null,
    runVendor: submitVendor([], [{ state: 'SUBMITTED', orderNumber: '2026123100000001' }, { state: 'SUBMITTED', orderNumber: '2026123100000002' }], { sent }) });
  assert.deepEqual(sent, [0]);
  assert.equal(out.details.find(d => d.lineNo === 4).reason, EROUM_NOT_SENT_REASON);
  // 같은 묶음 행끼리 1단계 금액이 다르면 첫 묶음부터 보내지 않는다.
  const changed = structuredClone(result); changed.details.find(d => d.lineNo === 7).settlePrice = 999;
  const store2 = multiStore(), sent2 = [];
  const held = await prepareHttpJob(approvedJob(changed, changed.preparedRows), { env, ...store2, readSubmissions: async () => null,
    runVendor: submitVendor([], [], { sent: sent2 }) });
  assert.deepEqual(sent2, []); assert.equal(store2.events.length, 0);
  assert(held.details.every(d => d.reason === APPROVED_AMOUNT_MISSING));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolveBofeelPostcode, bofeelPostcodeKeyword, withoutRepeatedExtra } from './bofeel-postcode.mjs';
import { planOrders, submissionProblem } from './b2b-orders.mjs';
import { prepareHttpJob } from './b2b-queue.mjs';
import { submissionContent } from './order-approval.mjs';

const item = (roadAddress = '서울특별시 모의구 가상로 100-2', groundAddress = '서울특별시 모의구 가상동 123-4', zoneCode = '00000') => ({ roadAddress, groundAddress, zoneCode });
const response = (...items) => ({ resultData: { codeData: { code: '0' }, addressData: items } });
const filename = '20261112_직배(보필) 모의 발주서.xlsx';
const input = (address, postcodeSearchResponse) => ({ id: 'mock-job', filename, selectedSheet: '발주', sourceSystem: '보필',
  sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible' }, { name: '추가', state: 'visible' }] },
  rows: [{ lineNo: 2, sourceSheet: '발주', sourceSystem: '보필', productName: 'BFSH10', quantity: 1,
    recipientName: '모의인', recipientPhone: '01000000000', address, addressDetail: '', zipcode: '',
    memo: '모의 비고', status: 'READY', postcodeSearchResponse }] });

test('기존 5건 보류 유형을 고객정보 없이 재현하고 정확히 하나만 확정한다', () => {
  const cases = [
    ['지번 유형 1', '서울특별시 모의구 가상동 123-4 101호', response(item())],
    ['지번 유형 2', '경기도 모의시 가상읍 모의리 산 10-2 가상건물', response(item('경기 모의시 가상읍 모의로 10', '경기 모의시 가상읍 모의리 산10-2'))],
    ['복수 결과 유형 1', '서울특별시 모의구 가상로 100-2', response(item(), item('서울특별시 다른구 가상로 100-2'))],
    ['복수 결과 유형 2', '서울특별시 모의구 가상로 100-2', response(item('서울특별시 모의구 가상로 100-3'), item())],
    ['광주 명칭 유형', '광주광역시 모의구 가상로 5', response(item('광주 모의구 가상로 5', '광주 모의구 가상동 11'))],
  ];
  for (const [label, address, data] of cases) {
    const result = resolveBofeelPostcode(address, data);
    assert.equal(result.decision, 'USE', label);
    assert.equal(result.postcode, '00000', label);
    const plan = planOrders(input(address, data));
    assert.equal(plan.rows[0].status, 'READY', label);
    assert.equal(plan.rows[0].recipient.address, result.roadAddress, label);
    assert.equal(plan.rows[0].recipient.detail, result.detail || '-', label); // 보필 나머지 주소 필수(12-15)
    assert.equal(plan.rows[0].recipient.memo, '모의 비고', label);
  }
});

test('지번의 동·본번·부번·산 구분과 시군구가 하나라도 다르면 HOLD다', () => {
  const source = '서울특별시 모의구 가상동 123-4';
  for (const ground of ['서울특별시 모의구 다른동 123-4', '서울특별시 모의구 가상동 124-4',
    '서울특별시 모의구 가상동 123-5', '서울특별시 모의구 가상동 산123-4', '서울특별시 다른구 가상동 123-4']) {
    assert.equal(resolveBofeelPostcode(source, response(item(undefined, ground))).decision, 'HOLD');
  }
  assert.equal(resolveBofeelPostcode(source, response(item(), item(undefined, undefined, '11111'))).decision, 'HOLD');
  assert.equal(resolveBofeelPostcode(source, response(item('부산 모의구 가상로 100-2'))).decision, 'HOLD');
});

test('여러 결과 중 도로명·건물 본번·부번까지 일치해야 하고 우편번호가 다른 중복 결과는 HOLD다', () => {
  const source = '서울 모의구 가상로 100-2';
  for (const result of [response(item(), item(undefined, undefined, '11111')), response(item('서울 모의구 가상로 100')),
    response(item('서울 다른구 가상로 100-2')), response(item('서울 모의구 다른로 100-2')),
    response(item('서울 모의구 가상로 101-2')), response()]) {
    assert.equal(resolveBofeelPostcode(source, result).decision, 'HOLD');
  }
});

test('고정 시도 별칭만 허용하며 개편 명칭·약칭을 대조하고 임의 접두어는 거부한다', () => {
  for (const [before, after] of [['서울특별시', '서울'], ['광주광역시', '광주'],
    ['강원도', '강원특별자치도'], ['전라북도', '전북특별자치도'], ['경기도', '경기']]) {
    const result = resolveBofeelPostcode(`${before} 모의구 가상로 100-2`, response(item(`${after} 모의구 가상로 100-2`)));
    assert.equal(result.decision, 'USE');
  }
  for (const prefix of ['서', '서울시', '광주특별시', '모의특별자치도', '경상']) {
    assert.equal(resolveBofeelPostcode(`${prefix} 모의구 가상로 100-2`, response(item())).decision, 'HOLD');
  }
  assert.equal(resolveBofeelPostcode('광주광역시 모의구 가상로 100-2', response(item('경기 광주시 가상로 100-2'))).decision, 'HOLD');
});

test('주소 구조·성공 코드·검색 응답·5자리 우편번호 미확인과 이미 입력한 다른 우편번호는 HOLD다', () => {
  const address = '서울 모의구 가상로 100-2';
  for (const data of [null, {}, { resultData: { codeData: { code: '1' }, addressData: [item()] } },
    response(item(undefined, undefined, '1234')), response(item(undefined, undefined, 12345))]) {
    assert.equal(resolveBofeelPostcode(address, data).decision, 'HOLD');
  }
  for (const address of ['가상로 100-2', '서울 가상로 100-2', '서울 모의구 가상로', '서울 모의구 가상로 0', '서울 모의구 가상동 번지미상']) {
    assert.equal(resolveBofeelPostcode(address, response(item())).decision, 'HOLD');
  }
  const job = input(address, response(item())); job.rows[0].zipcode = '11111';
  assert.match(planOrders(job).rows[0].reason, /입력한 우편번호와 검색 결과가 다릅니다/);
});

test('우편번호 보류 사유는 운영 결과에 남고 같은 배송지의 다른 상품도 사이트 접근 전에 보류한다', async () => {
  const job = input('서울 모의구 가상로 100-2', response(item(), item(undefined, undefined, '11111')));
  job.rows.push({ ...job.rows[0], lineNo: 3, productName: 'BFMB5', zipcode: '00000', postcodeSearchResponse: undefined });
  const result = await prepareHttpJob(job, { runVendor: async () => assert.fail('사이트 접근 금지') });
  assert.equal(result.canSubmit, false);
  assert(result.details.every(row => row.status === 'HOLD'));
  assert.match(result.details[0].reason, /일치하는 결과가 2건 이상/);
  assert(result.details[0].reviewNotes.some(note => note.includes('우편번호 보류')));
  assert(result.details[1].reviewNotes.some(note => note.includes('우편번호 보류')));
});

test('같은 원본 배송지의 두 행이 서로 다른 우편번호로 확정되면 전체 HOLD다', () => {
  const job = input('서울 모의구 가상로 100-2', response(item()));
  job.rows.push({ ...job.rows[0], lineNo: 3, postcodeSearchResponse: response(item(undefined, undefined, '11111')) });
  const plan = planOrders(job);
  assert(plan.rows.every(row => row.status === 'HOLD'));
  assert.equal(plan.groups.length, 0);
});

test('시트 변경·검색 응답 변경은 재승인 전 원장·전송 전에 차단한다', () => {
  const job = input('서울 모의구 가상로 100-2', response(item()));
  const env = { ENABLE_B2B_HTTP_SUBMIT: 'true', B2B_HTTP_SUBMIT_VENDORS: 'bofeel', FINAL_SUBMISSION_APPROVAL_KEY: 'mock-approval-key-12345' };
  Object.assign(job, { executionMode: 'SUBMIT', claimedFromStatus: 'SUBMIT_QUEUED', dashboardReview: {
    reviewedFromStatus: 'REVIEWED', decision: 'ACCEPTED', finalSubmissionApproved: true,
    finalSubmissionApprovedAt: new Date().toISOString(), submissionRequestId: 'mock-request-1234' } });
  const prefix = `${job.id}:${job.dashboardReview.submissionRequestId}:`;
  job.dashboardReview.approvalProof = createHash('sha256').update(prefix + env.FINAL_SUBMISSION_APPROVAL_KEY).digest('hex');
  job.dashboardReview.contentApprovalProof = createHash('sha256').update(prefix + submissionContent(job) + ':' + env.FINAL_SUBMISSION_APPROVAL_KEY).digest('hex');
  assert.equal(submissionProblem(job, env), null);
  const changed = structuredClone(job);
  changed.selectedSheet = '추가'; changed.rows[0].sourceSheet = '추가';
  assert.match(submissionProblem(changed, env), /승인 내용과 다릅니다/);
  job.rows[0].postcodeSearchResponse.resultData.addressData[0].zoneCode = '11111';
  assert.match(submissionProblem(job, env), /승인 내용과 다릅니다/);
});

test('보필 우편번호 검색어는 줄인 시·도 이름 대신 정식 이름을 쓴다(전북 검색 결과 없음 대응)', () => {
  assert.equal(bofeelPostcodeKeyword('전북특별자치도 익산시 인북로 153(남중동)'), '전북특별자치도 익산시 인북로 153');
  assert.equal(bofeelPostcodeKeyword('전북 익산시 인북로 153'), '전북특별자치도 익산시 인북로 153');
  assert.equal(bofeelPostcodeKeyword('전라북도 익산시 인북로 153'), '전북특별자치도 익산시 인북로 153');
  assert.equal(bofeelPostcodeKeyword('서울 중구 세종대로 110'), '서울특별시 중구 세종대로 110');
  assert.equal(bofeelPostcodeKeyword('세종 한누리대로 2130'), '세종특별자치시 한누리대로 2130');
  assert.equal(bofeelPostcodeKeyword('강원도 춘천시 중앙로 1'), '강원특별자치도 춘천시 중앙로 1');
  const response = { resultData: { codeData: { code: '0' }, addressData: [{ zoneCode: '54594', roadAddress: '전북특별자치도 익산시 인북로 153(남중동)', groundAddress: '전북특별자치도 익산시 남중동 147-18' }] } };
  assert.equal(resolveBofeelPostcode('전북 익산시 인북로 153', response).postcode, '54594');
});

test('보필몰이 전남·광주 주소를 전남광주통합특별시로 돌려줘도 같은 지역으로 확정한다', () => {
  // 실제 보필몰 응답 모양(가상 주소 아님: 공개 도로명 주소, 개인정보 없음).
  const response = { resultData: { codeData: { code: '0' }, addressData: [
    { zoneCode: '58125', roadAddress: '전남광주통합특별시 화순군 화순읍 만연로 24', groundAddress: '전남광주통합특별시 화순군 화순읍 광덕리 303' },
    { zoneCode: '58125', roadAddress: '전남광주통합특별시 화순군 화순읍 만연로 24-1', groundAddress: '전남광주통합특별시 화순군 화순읍 광덕리 302' },
  ] } };
  const result = resolveBofeelPostcode('전라남도 화순군 화순읍 만연로 24 상호명', response);
  assert.equal(result.decision, 'USE');
  assert.equal(result.postcode, '58125');
  assert.equal(resolveBofeelPostcode('전남 화순군 화순읍 만연로 24', response).postcode, '58125');
  assert.equal(bofeelPostcodeKeyword('전라남도 화순군 화순읍 만연로 24'), '전라남도 화순군 화순읍 만연로 24');
  assert.equal(bofeelPostcodeKeyword('전남 화순군 화순읍 만연로 24'), '전라남도 화순군 화순읍 만연로 24');
  assert.equal(bofeelPostcodeKeyword('광주 서구 내방로 111'), '광주광역시 서구 내방로 111');
  const gwangju = { resultData: { codeData: { code: '0' }, addressData: [{ zoneCode: '61945', roadAddress: '전남광주통합특별시 서구 내방로 111', groundAddress: '전남광주통합특별시 서구 치평동 1200' }] } };
  assert.equal(resolveBofeelPostcode('광주광역시 서구 내방로 111', gwangju).postcode, '61945');
  // 다른 시·도는 여전히 섞지 않는다.
  assert.equal(resolveBofeelPostcode('전라북도 화순군 화순읍 만연로 24', response).decision, 'HOLD');
});

test('같은 건물이 건물명만 달리 여러 번 나오면 도로명·건물번호·우편번호가 모두 같을 때만 확정한다', () => {
  const source = '서울특별시 모의구 가상로57길 37(모의동) 모의4단지 101동1204호';
  const road = '서울특별시 모의구 가상로57길 37(모의동)', named = '서울특별시 모의구 가상로57길 37(모의동, 모의아파트)';
  const ground = '서울특별시 모의구 모의동 1478 모의아파트';
  const nearby = item('서울특별시 모의구 가상로57길 37-1(모의동)', '서울특별시 모의구 모의동 1478-1', '99999');
  for (const items of [[item(road, ground), item(named, ground), nearby], [nearby, item(named, ground), item(road, ground)]]) {
    const result = resolveBofeelPostcode(source, response(...items));
    assert.deepEqual([result.decision, result.postcode, result.roadAddress], ['USE', '00000', road]);
    assert.match(result.detail, /모의4단지 101동1204호/);
    assert.equal(planOrders(input(source, response(...items))).rows[0].status, 'READY');
  }
  for (const items of [[item(road, ground), item(named, ground, '00001')], [item(road, ground), item(named, ground, '')],
    [item(road, ground, ''), item(named, ground, '')], [item(road, ground, 0), item(named, ground, 0)]]) {
    assert.equal(resolveBofeelPostcode(source, response(...items)).decision, 'HOLD');
  }
  // 지번으로 찾았는데 도로명 주소가 갈리거나 비어 있으면 우편번호가 같아도 확정하지 않는다.
  const lot = '서울특별시 모의구 가상동 123-4';
  for (const second of ['서울특별시 모의구 가상로 100-3', '서울특별시 모의구 다른로 100-2', '']) {
    assert.match(resolveBofeelPostcode(lot, response(item(), item(second))).reason, /서로 다릅니다/);
  }
  assert.equal(resolveBofeelPostcode(lot, response(item(), item())).decision, 'USE');
  assert.doesNotMatch(resolveBofeelPostcode(lot, response(item(''))).reason, /2건 이상/);
});

test('나머지 주소 맨 앞 괄호에서 검색 주소에 이미 있는 이름만 뺀다', () => {
  const road = '서울특별시 모의구 가상로 100-2(모의동, 모의마을4단지아파트)';
  for (const [detail, expected] of [
    ['(모의동, 모의마을4단지아파트) 101동102호', '101동102호'],
    ['(모의동) 1층', '1층'], ['(모의동) , 2층', '2층'], ['(모의동)1층, 뒷편 주차장', '1층, 뒷편 주차장'],
    ['(모의동, 모의하우스) 511호', '(모의하우스) 511호'], ['( 모의동 ,모의마을4단지 아파트 ) 3층', '3층'],
    ['(모의동)', ''], ['(모의식품옆)', '(모의식품옆)'], ['(모의동 상가) 1층', '(모의동 상가) 1층'],
    ['(모의1동) 1층', '(모의1동) 1층'], ['1층 (모의동)', '1층 (모의동)'],
    ['모의빌라 401호 모의동 모의빌라 401호', '모의빌라 401호 모의동 모의빌라 401호'], ['(모의동 1층', '(모의동 1층'], ['', ''],
  ]) assert.equal(withoutRepeatedExtra(road, detail), expected, detail);
  assert.equal(withoutRepeatedExtra('서울특별시 모의구 가상로 100-2', '(모의동) 1층'), '(모의동) 1층');
});

test('중복 이름을 빼도 필수 나머지 주소와 중복 방지 키는 그대로다', () => {
  const found = response(item('서울특별시 모의구 가상로 100-2(모의동)'));
  const [row] = planOrders(input('서울특별시 모의구 가상로 100-2(모의동) 1층', found)).rows;
  assert.deepEqual([row.status, row.recipient.address, row.recipient.detail], ['READY', '서울특별시 모의구 가상로 100-2(모의동)', '1층']);
  // 규칙을 바꾸기 전 코드(8d6388b)가 만든 값. 달라지면 이미 주문한 발주서가 다시 주문될 수 있다.
  assert.equal(row.sourceKey, 'cf44806eb2b2ce48a2126f4815a3c301bc8f039d3881fdd8ad672149aefcdb23');
  const [empty] = planOrders(input('서울특별시 모의구 가상로 100-2(모의동)', found)).rows;
  assert.deepEqual([empty.status, empty.recipient.detail], ['READY', '-']);
});

test('숫자 사이 점·가운데 점 표기 차이는 같은 도로로 보고 315대로는 다른 도로로 HOLD한다 (12-31)', async () => {
  const { resolveEroumPostcode } = await import('./bofeel-postcode.mjs');
  const address = '경상남도 모의시 모의합포구 3.15대로 210';
  const official = (road) => response(item(`경상남도 모의시 모의합포구 ${road} 210(가상동)`, '경상남도 모의시 모의합포구 가상동 4-11', '00000'));
  assert.equal(bofeelPostcodeKeyword(address), '경상남도 모의시 모의합포구 3.15대로 210');
  for (const road of ['3·15대로', '3.15대로', '3\u318D15대로', '3\u202715대로', '3\u30FB15대로', '3\uFF6515대로']) {
    const result = resolveBofeelPostcode(address, official(road));
    assert.equal(result.decision, 'USE', road);
    assert.equal(result.postcode, '00000', road);
    assert.equal(resolveEroumPostcode(address, official(road)).roadAddress, `경상남도 모의시 모의합포구 ${road} 210(가상동)`, road);
  }
  assert.equal(resolveBofeelPostcode('경상남도 모의시 모의합포구 3·15대로 210', official('3.15대로')).decision, 'USE');
  assert.equal(resolveBofeelPostcode('경상남도 모의시 모의합포구 315대로 210', official('3·15대로')).decision, 'HOLD');
  assert.equal(resolveBofeelPostcode(address, official('315대로')).decision, 'HOLD');
  assert.equal(resolveBofeelPostcode('경상남도 모의시 모의합포구 3.15대로 211', official('3·15대로')).decision, 'HOLD');
  assert.equal(resolveBofeelPostcode('경상남도 모의시 모의합포구 3.15대로 210', response(
    item('경상남도 모의시 모의합포구 3·15대로 210', '', '00000'), item('경상남도 모의시 모의합포구 315대로 210', '', '00001'))).decision, 'USE');
  assert.equal(resolveBofeelPostcode(address, response(
    item('경상남도 모의시 모의합포구 3·15대로 210', '', '00000'), item('경상남도 모의시 모의합포구 3.15대로 210', '', '00001'))).decision, 'HOLD');
});

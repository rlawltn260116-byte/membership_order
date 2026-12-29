// 명성실버케어 발주서 업로드·주문서 미리보기·작업 저장·제출 차단을 실제 화면 코드로 시험한다.
// 가짜 저장소만 쓰고 이카운트·Firebase·메일 접속은 없다. 모든 이름·주소·전화는 지어낸 값이다.
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { File } from 'node:buffer';
import ExcelJS from 'exceljs';
import { screen } from './helpers/order-screen-harness.mjs';
import { buildEcountOrderView } from '../worker/order-runner/ecount-orders.mjs';
import productMap from '../worker/order-runner/data/ecount-product-map.json' with { type: 'json' };

const TARGET = { key: '명성실버케어|14:00', channel: '명성실버케어', vendor: '명성실버케어', method: 'ERP' };
const COMMON_HEADER = ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'];
const NEW_HEADER = ['No', '주문번호', '납품처', '납품처연락처', '주소', '상품명', '수량', '메모'];
const INTERNAL_WORDS = /LINKED|PLANNED|HOLD|CANDIDATE|NOT_FOUND|이카운트 형태|가~라|가~마|형태 [가나다라마]/;

async function workbook(sheets, name = '20261229_직배(명성실버케어) 발주서.xlsx') {
  const book = new ExcelJS.Workbook();
  for (const [sheetName, rows, state = 'visible'] of sheets) book.addWorksheet(sheetName, { state }).addRows(rows);
  return new File([await book.xlsx.writeBuffer()], name);
}
const common = rows => [COMMON_HEADER, ...rows];
const goodCommon = () => common([
  ['M26122900001', '서울시 가상구 모의로 1 모의의료기_모의수취인A', '010-0000-0001', '안전손잡이 DGP-0002', 3, ''],
  ['M26122900002', '부산시 가상구 모의로 2 모의의료기_모의수취인B', '010-0000-0002', '안전손잡이 DGP-0004', 1, '문 앞 배송'],
  ['M26122900003', '대구시 가상구 모의로 3 모의의료기_모의수취인C', '010-0000-0003', '안전손잡이 MSP-0002', 12, '*용차출고요청'],
]);

function text(app) { return renderToStaticMarkup(app.render()); }
async function upload(app, file, target = TARGET) {
  app.render();
  await app.context.screenActions.handleFile(file, target);
  return app.render();
}

test('공통 양식 명성실버케어 발주서를 읽어 주문서 1장으로 미리 보여 준다', async () => {
  const app = await screen();
  await upload(app, await workbook([['발주서', goodCommon()]]));
  const html = text(app);
  assert.match(html, /명성실버케어 주문서 미리보기/);
  assert.match(html, /전체 준비됨/);
  assert.match(html, /발주서 전체가 주문서 1장/);
  assert.match(html, /주문서 줄 수<\/dt><dd[^>]*>5줄/); // 수량 3→3줄, 1→1줄, 용차 12→1줄
  assert.match(html, /원본 총수량\(발주서 전체\)<\/dt><dd[^>]*>16개/);
  assert.match(html, /주문서 총수량<\/dt><dd[^>]*>16개 · 일치/);
  assert.match(html, /줄 5개 · 총수량 16개/);
  assert.match(html, /이카운트 품목코드 dgp0002/);
  assert.match(html, /발주서 원문: 서울시 가상구 모의로 1 모의의료기_모의수취인A/);
  assert.match(html, /정한 방식: 납품처 원문에서 이름 부분을 분리/);
  assert.match(html, /이카운트 주문 저장 기능은 준비 중입니다/);
  assert.match(html, /\*용차출고요청/); // 비고 원문 그대로
  assert.doesNotMatch(html, INTERNAL_WORDS);
});

test('12-29 새 양식(No/납품처/납품처연락처/주소/상품명/수량/메모)은 납품처 칸을 수취인으로 읽는다', async () => {
  const app = await screen();
  const rows = [NEW_HEADER,
    [1, 'M26122900011', '모의수취인A', '010-0000-0001', '(12345) 서울시 가상구 모의로 1 모의동 101호', '안전손잡이 DGP-0003', 2, '현관 앞'],
    [2, 'M26122900012', '모의의료기 서울센터', '010-0000-0002', '부산시 가상구 모의로 2', '안전손잡이 DGP-0004', 1, '']];
  await upload(app, await workbook([['발주서', rows]]));
  const html = text(app);
  assert.match(html, /전체 준비됨/);
  assert.match(html, /납품처 칸이 수취인\(주소는 별도 칸\)/);
  assert.match(html, /모의의료기 서울센터/); // 센터 이름이 들어 있어도 일반 수취인으로 그대로
  assert.match(html, /서울시 가상구 모의로 1 모의동 101호/);
  assert.doesNotMatch(html, /\(12345\)/); // 우편번호는 주소에서 따로 분리
  assert.match(html, /줄 3개 · 총수량 3개/);
  assert.doesNotMatch(html, INTERNAL_WORDS);
  await app.context.screenActions.saveJob();
  const [job] = app.saved;
  assert.equal(job.sourceSystem, '명성실버케어');
  assert.equal(job.rows[0].recipientName, '모의수취인A');
  assert.equal(job.rows[0].zipcode, '12345');
  assert.equal(job.rows[0].address, '서울시 가상구 모의로 1 모의동 101호');
  assert.equal(job.rows[0].sourceSystem, '명성실버케어');
});

test('저장하면 실행 대기 없이 준비 중 안내와 함께 작업으로 남고 제출 단추는 쓸 수 없다', async () => {
  const app = await screen();
  await upload(app, await workbook([['발주서', goodCommon()]]));
  await app.context.screenActions.saveJob();
  assert.equal(app.saved.length, 1);
  const [job] = app.saved;
  assert.equal(job.status, 'READY');
  assert.equal(job.scheduleKey, TARGET.key);
  assert.equal(job.rows.length, 3);
  assert.deepEqual(job.rows.map(row => row.status), ['READY', 'READY', 'READY']);
  assert.equal(app.writes.length, 0, '저장 직후 자동 금액 확인·실행 요청을 저장하면 안 됨');
  assert.equal(job.executionMode, undefined);
  const html = text(app);
  assert.match(html, /이카운트 주문 저장 기능은 준비 중입니다/);
  assert.match(html, /저장된 작업/);
  const tree = app.render();
  assert.equal(app.button(tree, '금액 확인 실행').props.disabled, true);
  assert.equal(app.button(tree, '시간표로 준비 예약').props.disabled, true);
  // 화면 함수로 직접 불러도 저장되지 않는다.
  await app.context.screenActions.queueExecution();
  await app.context.screenActions.queueExecution(true);
  await app.context.screenActions.reviewWorkerResult('ACCEPTED');
  await app.context.screenActions.queueFinalSubmission('mock-approval-code');
  assert.equal(app.writes.length, 0);
  assert.match(text(app), /이카운트 주문 저장 기능은 준비 중입니다/);
  assert.doesNotMatch(text(app), INTERNAL_WORDS);
});

test('보류 행이 하나라도 있으면 주문서 전체를 보류하고 원본 행 번호와 쉬운 사유를 보여 준다', async () => {
  const app = await screen();
  const rows = common([
    ['M1', '서울시 가상구 모의로 1 모의의료기_모의수취인A', '010-0000-0001', '안전손잡이 DGP-0002', 2, ''],
    ['M2', '서울시 가상구 모의로 2', '010-0000-0002', '안전손잡이 DGP-0004', 1, ''], // 이름 없이 주소만 있음
    ['M3', '대구시 가상구 모의로 3 모의의료기_모의수취인C', '010-0000-0003', '모의 미등록 상품 ZZZ-9', 1, ''], // 연결표에 없는 상품
    ['M4', '광주시 가상구 모의로 4 모의의료기_모의수취인D', '010-0000-0004', '안전손잡이 DGP-0002', 2, '용차 가능한지 문의'], // 용차 불분명
  ]);
  await upload(app, await workbook([['발주서', rows]]));
  const html = text(app);
  assert.match(html, /전체 보류/);
  assert.match(html, /보류된 원본 행 3개/);
  assert.match(html, /원본 4행<\/span>: [^<]*이카운트 품목과 연결하지 못함/);
  assert.match(html, /원본 3행<\/span>: [^<]*수취인 이름을 확정할 수 없음/);
  assert.match(html, /원본 5행<\/span>: [^<]*용차/);
  assert.match(html, /한 행이라도 보류면 주문서 전체가 보류/);
  assert.doesNotMatch(html, INTERNAL_WORDS);
  await app.context.screenActions.saveJob();
  const [job] = app.saved;
  assert.equal(job.status, 'HOLD');
  assert.equal(job.holdRows, job.rows.filter(row => row.status === 'HOLD').length);
  assert.ok(job.rows[1].reason.includes('수취인'));
  assert.equal(job.rows[0].status, 'READY'); // 문제 없는 행은 그대로(주문서 전체 보류는 화면과 작업 상태에 표시)
  // 연결표에 없는 상품 행은 기존 부품 주문 분리 규칙에 따라 저장 행에서 빠지지만, 화면 미리보기에는 보류로 보이고 작업 전체가 보류가 된다.
  assert.ok(job.rows.some(row => /용차/.test(row.reason || '')));
  assert.equal(app.writes.length, 0);
});

test('연결되지 않은 상품만 문제여도 저장된 작업은 보류이고, 다시 열어도 준비됨으로 보이지 않는다', async () => {
  const app = await screen();
  await upload(app, await workbook([['발주서', common([
    ['M1', '서울시 가상구 모의로 1 모의의료기_모의수취인가', '010-0000-0001', '안전손잡이 DGP-0002', 2, ''],
    ['M2', '대구시 가상구 모의로 3 모의의료기_모의수취인나', '010-0000-0003', '모의 미등록 상품 ZZZ-9', 1, ''],
  ])]]));
  await app.context.screenActions.saveJob();
  const job = app.saved.find(item => item.sourceSystem === '명성실버케어');
  assert.equal(job.status, 'HOLD');
  assert.deepEqual([...job.ecountSplitRows], [3]);
  const reopened = buildEcountOrderView('명성실버케어', job.rows, productMap, job.ecountSplitRows);
  assert.equal(reopened.status, 'HOLD');
  assert.ok(reopened.orders.every(order => order.status === 'HOLD'));
  assert.match(reopened.orderReasons.join(), /3행이 연결되지 않은 상품/);
});

test('원본 총수량과 주문서 총수량이 다르면 보류한다', async () => {
  const app = await screen();
  // 수량을 읽을 수 없는 행이 있으면 원본 총수량을 계산할 수 없어 보류한다.
  const rows = common([
    ['M1', '서울시 가상구 모의로 1 모의의료기_모의수취인A', '010-0000-0001', '안전손잡이 DGP-0002', 2, ''],
    ['M2', '부산시 가상구 모의로 2 모의의료기_모의수취인B', '010-0000-0002', '안전손잡이 DGP-0004', '두 개', ''],
  ]);
  await upload(app, await workbook([['발주서', rows]]));
  const html = text(app);
  assert.match(html, /전체 보류/);
  assert.match(html, /원본 총수량을 계산할 수 없음/);
  assert.match(html, /계산 불가/);
  assert.doesNotMatch(html, INTERNAL_WORDS);
});

test('보이는 시트가 둘이면 사람이 고르기 전까지 읽지 않고, 고르면 그 시트만 읽는다', async () => {
  const app = await screen();
  await upload(app, await workbook([['시트A', goodCommon()], ['시트B', common([['M9', '서울시 가상구 모의로 9 모의의료기_모의수취인Z', '010-0000-0009', '안전손잡이 DGP-0005', 4, '']])]]));
  assert.match(text(app), /시트가 여러 개여서 보류했습니다/);
  assert.doesNotMatch(text(app), /주문서 미리보기/);
  assert.ok(app.picker(app.render()), '시트 선택 목록이 보여야 함');
  app.picker(app.render()).props.onSelect('시트B');
  const html = text(app);
  assert.match(html, /명성실버케어 주문서 미리보기/);
  assert.match(html, /줄 4개 · 총수량 4개/);
  await app.context.screenActions.saveJob();
  assert.equal(app.saved[0].selectedSheet, '시트B');
  assert.equal(app.saved[0].rows.length, 1);
});

test('같은 날짜·같은 업체의 파일이 이미 있으면 경고하고 막지는 않는다', async () => {
  const app = await screen();
  await upload(app, await workbook([['발주서', goodCommon()]]));
  await app.context.screenActions.saveJob();
  await app.context.screenActions.loadJobs();
  await upload(app, await workbook([['발주서', goodCommon()]], '20261229_직배(명성실버케어) 발주서 (수정).xlsx'));
  assert.match(text(app), /같은 날짜·같은 업체의 발주서가 이미 1개 있습니다/);
  assert.equal(app.button(app.render(), '클라우드 저장').props.disabled, false);
});

test('업체 카드 없이 올려도 파일명에 명성실버케어가 있으면 이카운트 업체로 읽는다. 보필·이로움 파일은 그대로다', async () => {
  const app = await screen();
  await upload(app, await workbook([['발주서', goodCommon()]]), null);
  assert.match(text(app), /명성실버케어 주문서 미리보기/);
  await app.context.screenActions.saveJob();
  assert.equal(app.saved[0].sourceSystem, '명성실버케어');
  const bofeel = await screen();
  await upload(bofeel, await workbook([['발주', common([['T1', '가상시 모의로 1_모의인', '01000000000', 'BFSH10', 1, '']])]], '20261229_직배(보필) 모의.xlsx'), null);
  assert.doesNotMatch(text(bofeel), /주문서 미리보기/);
  await bofeel.context.screenActions.saveJob();
  assert.equal(bofeel.saved[0].sourceSystem, '보필');
  assert.equal(bofeel.saved[0].rows[0].sourceSystem, '보필');
});

test('저장된 명성 작업의 보고서·승인 화면은 제출·승인 단추를 열지 않는다', async () => {
  const app = await screen();
  const job = { id: 'ecount-1', sourceSystem: '명성실버케어', status: 'AWAITING_REVIEW', filename: 'x.xlsx',
    rows: [{ lineNo: 2, sourceSystem: '명성실버케어', productName: '안전손잡이 DGP-0002', quantity: '1', status: 'READY' }],
    report: { workerId: 'w', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), totalRows: 1, successRows: 1, failedRows: 0, holdRows: 0, reviewState: 'WAITING_FOR_DASHBOARD', canSubmit: true, transport: 'HTTP',
      details: [{ lineNo: 2, status: 'READY', reason: '', settlePrice: 1000, deliveryCharge: 0 }] } };
  const html = renderToStaticMarkup(React.createElement(app.context.WorkerReviewPanel, { job, loading: false, onDecision: () => {}, onFinalSubmit: () => {} }));
  assert.match(html, /이카운트 주문 저장 기능은 준비 중입니다/);
  assert.doesNotMatch(html, /주문하기|승인 코드/);
  assert.match(app.context.submissionProblem(job), /이카운트 주문 저장 기능은 준비 중/);
  assert.match(app.context.approvalAmountProblem(job), /이카운트 주문 저장 기능은 준비 중/);
});

test('명성 작업의 발주 완료 표시(사람이 포털에서 직접 주문한 뒤)는 기존대로 쓸 수 있다', async () => {
  const app = await screen();
  await upload(app, await workbook([['발주서', goodCommon()]]));
  await app.context.screenActions.saveJob();
  await app.context.screenActions.markVendorOrderDone(app.saved[0]);
  assert.equal(app.saved[0].status, 'COMPLETED');
  assert.ok(app.saved[0].vendorOrderDone.doneAt);
});

test('세비앙·에이엠이는 이번 단계에서 주문서 미리보기를 열지 않는다', async () => {
  const app = await screen();
  const rows = common([['M1', '서울시 가상구 모의로 1 모의의료기_모의수취인A', '010-0000-0001', '안전손잡이 CV-100', 1, '']]);
  await upload(app, await workbook([['발주서', rows]], '20261229_직배(세비앙) 발주서.xlsx'), { key: '세비앙|10:00', channel: '세비앙', vendor: '세비앙', method: 'ERP' });
  assert.doesNotMatch(text(app), /주문서 미리보기/);
});

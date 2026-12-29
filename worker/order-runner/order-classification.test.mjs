import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDestination, SITE_RECIPIENT_REQUIRED_REASON } from './b2b-destination.mjs';
import supplierData from "./data/supplier-map.json" with { type: "json" };
import { classifyOrderRow, partitionOrderRows, PARTS_ORDER_KIND } from './order-classification.mjs';
import { planOrders } from './b2b-orders.mjs';
import { prepareHttpJob } from './b2b-queue.mjs';

const filename = '20261116_직배(가상센터) 모의.xlsx';
const row = changes => ({ lineNo: 2, sourceSheet: '발주', sourceSystem: '보필', productName: 'BFSH10',
  quantity: 1, destination: '가상시 모의로 1 / 모의인', recipientPhone: '01000000000', zipcode: '00000', ...changes });
const job = rows => ({ filename, selectedSheet: '발주', sourceSystem: '보필',
  sourceWorkbook: { filename, sheets: [{ name: '발주', state: 'visible' }] }, rows });

test('센터·지사 판정은 파일명 또는 비고만 근거로 기록하고 일반 고객 빈 수취인은 보류한다', () => {
  for (const context of [{ filename: '제조사발주서(가상센터).xlsx' }, { filename: '직배(가상센터).xlsx' },
    { filename: '가상센터_재고보유용.xlsx' }, { filename: '제조사지사.xlsx' }, { memo: '가상지사' }]) {
    const empty = analyzeDestination('가상시 모의로 1 /', 'bofeel', context);
    assert.equal(empty.status, 'READY');
    assert.ok(empty.name);
    assert.equal(empty.address, '가상시 모의로 1');
    assert.equal(empty.centerOrderEvidence.length, 1);
    const named = analyzeDestination('가상시 모의로 1 / 가상센터', 'bofeel', context);
    assert.equal(named.status, 'READY');
    assert.equal(named.name, '가상센터');
  }
  assert.equal(analyzeDestination('가상시 모의로 1 /', 'bofeel').reason, '수취인 없음');
  assert.equal(analyzeDestination('가상시 모의로 1 /', 'bofeel', { filename: '일반.xlsx', memo: '고객 주문' }).centerOrder, false);
  assert.equal(analyzeDestination('가상시 모의로 1 / 가상센터', 'bofeel').centerOrder, false);
  assert.equal(analyzeDestination('', 'bofeel', { filename }).status, 'HOLD');
  assert.equal(analyzeDestination('가상시 모의로 1 /302호', 'bofeel', { filename }).status, 'HOLD');
  assert.equal(analyzeDestination('가상시 모의로 1 가상지사', 'bofeel', { filename }).name, '가상지사');
  assert.equal(analyzeDestination('가상시 모의로 1 모의인', 'bofeel', { filename }).name, '모의인');
});

test('센터명은 계획에 출처와 함께 보존된다', () => {
 const plan = planOrders(job([row({ destination: '가상시 모의로 1 /' })]));
 assert.equal(plan.rows[0].recipient.name, '가상센터');
 assert.equal(plan.rows[0].recipientSource, '파일명 센터명');
 assert.equal(plan.rows[0].status, 'READY');
});

test('미확인 부품·발주처는 분리하고 본체 모델·파일 업체로 발주처를 추측하지 않는다', () => {
  for (const productName of ['모의 브레이크 캡', '휠체어부품 모의 NA-1 방석 쿠션', '모의 발걸이띠', '미확인 일반 상품', 'DYJ-03 부품']) {
    const result = classifyOrderRow({ productName, sourceSystem: '보필' });
    assert.equal(result.partsOrder, true);
    assert.equal(result.status, 'HOLD');
    assert.equal(result.orderKind, PARTS_ORDER_KIND);
    assert.equal(result.supplier, '');
  }
  assert.equal(classifyOrderRow({ productName: 'BFSH10' }).partsOrder, false);
  assert.equal(classifyOrderRow({ productName: '전동침대 NY(T)-2100 3모터' }).supplier, '남양금속');
  const suppliers = { records: [{ modelKey: '모의쿠션', supplier: '모의발주처' }] };
  assert.equal(classifyOrderRow({ productName: '모의 쿠션' }, suppliers, {}).partsOrder, false);
  suppliers.records.push({ modelKey: '모의쿠션', supplier: '다른발주처' });
  assert.equal(classifyOrderRow({ productName: '모의 쿠션' }, suppliers, {}).partsOrder, true);
});

test('같은 배송지의 미정 부품은 일반 주문과 독립하며 분리한 부품만 HOLD로 보존한다', async () => {
  const input = [row(), row({ lineNo: 3, productName: '모의 부품 캡', memo: '원문 비고' })];
  const parts = partitionOrderRows(input);
  assert.equal(parts.normalRows.length, 1);
  assert.equal(parts.partsRows.length, 1);
  assert.equal(parts.partsRows[0].memo, '원문 비고');
  assert.equal(input[1].status, undefined);
  const plan = planOrders(job(input));
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].rows.length, 1);
  assert.equal(plan.partsOrders.length, 1);
  const result = await prepareHttpJob({ ...job(parts.partsRows), orderKind: PARTS_ORDER_KIND }, {
    env: { ENABLE_B2B_HTTP_CART: 'true' }, lookupPostcodes: () => assert.fail('부품 주소 조회 금지'),
    runVendor: () => assert.fail('부품 사이트 요청 금지') });
  assert.equal(result.canSubmit, false);
  assert.equal(result.details[0].status, 'HOLD');
});

test('상품마스터의 " / " 앞은 상품명, 뒤는 옵션으로 조회해 품명·옵션 행을 보필로 분류한다', () => {
  for (const option of ['와인', '베이지']) {
    const productName = option === '와인' ? '이동변기 BFMB4' : '이동변기 BFMB8';
    const result = classifyOrderRow({ productName, option, sourceSystem: '보필' });
    assert.equal(result.partsOrder, false, `${productName}/${option}`);
    assert.equal(result.supplier, '보필');
    assert.equal(result.status, undefined);
  }
  const noOption = classifyOrderRow({ productName: '이동변기 BFMB4', sourceSystem: '보필' });
  assert.equal(noOption.partsOrder, false);
  assert.equal(noOption.supplier, '보필');
  assert.equal(classifyOrderRow({ productName: '이동변기 BFMB5', sourceSystem: '보필' }).supplier, '보필');
  assert.equal(classifyOrderRow({ productName: '이동변기 BFMB4 / 와인' }).supplier, '보필');
});

test('상품마스터에 없는 옵션이거나 상품명만 부분 일치하면 발주처를 정하지 않는다', () => {
  for (const [productName, option] of [['이동변기 BFMB4', '없는색'], ['이동변기 BFMB', '와인'], ['이동변기 BFMB4 / 없는색', '']]) {
    const result = classifyOrderRow({ productName, option, sourceSystem: '보필' }, supplierData, {});
    assert.equal(result.partsOrder, true, productName + '/' + option);
    assert.equal(result.supplier, '');
  }
});

test('같은 상품명의 옵션 발주처가 갈리면 옵션 없는 행도 모호함으로 보류한다', () => {
  const suppliers = { records: [
    { model: '모의 상품 / 빨강', modelKey: '모의상품/빨강', supplier: '모의A' },
    { model: '모의 상품 / 파랑', modelKey: '모의상품/파랑', supplier: '모의A' },
    { model: '모의 상품 / 검정', modelKey: '모의상품/검정', supplier: '모의B' },
  ] };
  assert.equal(classifyOrderRow({ productName: '모의 상품', option: '빨강' }, suppliers, {}).supplier, '모의A');
  const noOption = classifyOrderRow({ productName: '모의 상품' }, suppliers, {});
  assert.equal(noOption.partsOrder, true);
  assert.equal(noOption.supplier, '');
  const unknown = classifyOrderRow({ productName: '모의 상품', option: '노랑' }, suppliers, {});
  assert.equal(unknown.partsOrder, true);
  const sameSupplier = { records: suppliers.records.map(row => ({ ...row, supplier: '모의A' })) };
  assert.equal(classifyOrderRow({ productName: '모의 상품' }, sameSupplier, {}).supplier, '모의A');
});

test('공백 없는 슬래시도 상품명과 옵션을 나누고 괄호 안 슬래시는 모델명으로 본다', async () => {
  const { splitProductModel } = await import('./supplier-lookup.mjs');
  assert.deepEqual(splitProductModel('성인용보행기 실버카단비/버건디'), { product: '성인용보행기 실버카단비', option: '버건디' });
  assert.deepEqual(splitProductModel('지팡이 Chunji /블랙'), { product: '지팡이 Chunji', option: '블랙' });
  assert.deepEqual(splitProductModel('이동변기 BFMB4 / 와인'), { product: '이동변기 BFMB4', option: '와인' });
  assert.deepEqual(splitProductModel('미끄럼방지양말 YH-201(남성/겨울용)'), { product: '미끄럼방지양말 YH-201(남성/겨울용)', option: '' });
  assert.equal(classifyOrderRow({ productName: '성인용보행기 실버카단비', option: '버건디' }).supplier, '삼주유니콘');
  assert.equal(classifyOrderRow({ productName: "성인용보행기 Let's Fly", option: '레드' }).supplier, '티에이치케이컴퍼니');
  assert.equal(classifyOrderRow({ productName: '미끄럼방지양말 YH-201(남성/겨울용)' }).supplier, '티에이치케이컴퍼니');
});

test('이로움 연결표 확장(12-28)은 다른 업체·미확인 발주처 판정을 바꾸지 않는다', () => {
  const supplier = productName => { const result = classifyOrderRow({ productName }); return result.partsOrder ? 'PARTS' : result.supplier; };
  // 새로 연결한 이로움 상품의 과거 표기는 공급가격표·회차 표와 같은 티에이치케이컴퍼니로 남는다.
  for (const name of ['미끄럼방지매트리스 SC-2500 / 초록', '지팡이 BS / 와인', '지팡이 SS / 와인', '지팡이 NS / 와인', '성인용보행기 SPORTY',
    '성인용보행기 Handy', '자세변환용구 NSBS-PC5033', '안전손잡이 URB-SG001[G]', '자세변환용구 MPG-07', '욕창예방방석 CD-07'])
    assert.equal(supplier(name), '티에이치케이컴퍼니', name);
  // 다른 업체 상품과 공급가격표에 없는 상품은 이로움 연결표 때문에 이로움으로 바뀌지 않는다.
  assert.equal(supplier('성인용보행기 E:CHA(이차) / 실버'), '올비트앤');
  assert.equal(supplier('지팡이 나래-1000 / 블랙'), '안앤락');
  assert.equal(supplier('안전손잡이 BFSH10'), '보필');
  for (const name of ['안전손잡이 URB-SG001[B]', '안전손잡이 LK-ST200', '욕창예방방석 BLESSON 7', '지팡이 BS 부품', '지팡이 SS (사발) 부품'])
    assert.equal(supplier(name), 'PARTS', name);
});

test('이로움 사용자 답변(12-29)으로 바뀌는 발주처 판정은 SL-0680 표기와 지팡이 LC 괄호 표기뿐이다', () => {
  const supplier = (productName, option = '') => { const result = classifyOrderRow({ productName, option }); return result.partsOrder ? 'PARTS' : result.supplier; };
  // SL-0680은 이로움(티에이치케이컴퍼니) 발주다. 공급가격표 전체는 고치지 않고 연결표 표기로만 판정한다.
  for (const [name, option] of [['성인용보행기 롤레이터 슬림핏(SL-0680) / 블랙'], ['성인용보행기 롤레이터 슬림핏(SL-0680)', '레드'], ['성인용보행기 롤레이터 슬림핏(SL-0680)']])
    assert.equal(supplier(name, option), '티에이치케이컴퍼니', name);
  // `SL-0680WS`로 적힌 행은 답변에서 분명하지 않아 지금 판정(공급가격표: 케어썸)을 유지한다.
  for (const option of ['블랙', '레드', '블루']) assert.equal(supplier(`성인용보행기 롤레이터 슬림핏(SL-0680WS) / ${option}`), '케어썸', option);
  // 취급 중단 3종은 판정 근거가 아니어서 지금 판정이 그대로다. 보필 발주서의 SLT-10도 같다.
  assert.equal(supplier("성인용보행기 Let's Fly", '레드'), '티에이치케이컴퍼니');
  assert.equal(supplier('성인용보행기 SLT-10 / 블랙'), '티에이치케이컴퍼니');
  // SS 회색·LC 와인·CD-07은 원래 이로움 판정이다.
  // `지팡이 LC(와인)`은 이전에 발주처 미정이었고, LC가 사용자 확인 이로움 상품이 되어 이로움으로 바뀐다(3,095개 비교의 유일한 SL-0680 밖 변화).
  assert.equal(supplier('지팡이 LC(와인)'), '티에이치케이컴퍼니');
  for (const name of ['지팡이 SS / 회색', '지팡이 LC / 와인', '욕창예방방석 CD-07 / 보장구'])
    assert.equal(supplier(name), '티에이치케이컴퍼니', name);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDestination } from './b2b-destination.mjs';
import { analyzeEcountDestination, ecountTail, ECOUNT_VENDORS, ECOUNT_HOLD_REASON } from './ecount-destination.mjs';

// 모든 값은 지어낸 주소·이름이다.
const ready = (text, vendor = '명성실버케어', context = {}) => {
  const result = analyzeEcountDestination(text, vendor, context);
  assert.equal(result.status, 'READY', text);
  return result;
};
const hold = (text, vendor = '명성실버케어', context = {}) => {
  const result = analyzeEcountDestination(text, vendor, context);
  assert.equal(result.status, 'HOLD', text);
  assert.equal(result.ecountForm, '마', text);
  return result;
};
const split = (text, address, name, form) => {
  for (const vendor of ECOUNT_VENDORS) {
    const result = ready(text, vendor);
    assert.deepEqual([result.address, result.name, result.ecountForm], [address, name, form], text);
    assert.equal(`${result.address} ${result.name}`, text.replace(/\s+/g, ' ').trim());
    assert.equal(result.originalDestination, text);
  }
};

test('기존 규칙으로 READY인 행은 결과가 그대로다', () => {
  for (const text of ['가상시 모의로 18, 501동/1306호_모의인', '가상시 모의로 1 (가상동, 가상건물)/모의인',
    '가상시 모의로 3, 101동 202호, 가상의료기 모의점', '가상시 모의로 5/광주센터(모의인)']) {
    const base = analyzeDestination(text, 'eroum');
    assert.equal(base.status, 'READY');
    for (const vendor of ECOUNT_VENDORS) {
      const result = analyzeEcountDestination(text, vendor);
      assert.deepEqual({ ...result, ecountForm: undefined, ecountRule: undefined },
        { ...base, ecountForm: undefined, ecountRule: undefined });
      assert.equal(result.ecountRule, '기존 규칙');
    }
  }
  // 비고·파일명 센터 보완도 기존 결과를 쓴다.
  const center = analyzeEcountDestination('가상시 모의로 35 가상센터', '에이엠이', { memo: '모의센터 경유' });
  assert.deepEqual([center.status, center.name, center.recipientSource, center.ecountRule], ['READY', '모의센터', '비고 센터명', '기존 규칙']);
});

test('형태 가: 주소 조각 뒤 센터·지사 이름 한 낱말', () => {
  split('가상시 모의로 390 (가상동) 가동 서울센터', '가상시 모의로 390 (가상동) 가동', '서울센터', '가');
  split('가상시 모의로 30 1층 광주센터', '가상시 모의로 30 1층', '광주센터', '가');
  split('가상시 모의로 35 부산센터', '가상시 모의로 35', '부산센터', '가');
  split('가상시 모의로 7 (모의옆) 모의지사', '가상시 모의로 7 (모의옆)', '모의지사', '가');
  // 경계: 앞이 주소 조각이 아니거나 띄어 쓴 기관 이름은 보류한다.
  hold('가상시 모의로 45길 170 모의가족 가상센터');
  hold('가상시 행복 복지센터');
  hold('가상시 모의로 5 센터');
  hold('가상시 모의로 5 부산센터 부산센터');
});

test('형태 나(사용자 확정): 센터·지사 뒤 괄호 안 사람 이름은 원문 표기대로 둘 다', () => {
  split('가상시 모의로 30 1층 광주센터(홍길동)', '가상시 모의로 30 1층', '광주센터(홍길동)', '나');
  split('가상시 모의로 390 (가상동) 가동 서울센터 (모의인)', '가상시 모의로 390 (가상동) 가동', '서울센터 (모의인)', '나');
  split('가상시 모의로 7-8 (모의옆) 대전센터(가나다라)', '가상시 모의로 7-8 (모의옆)', '대전센터(가나다라)', '나');
  // 경계: 괄호 안이 사람 이름 형태가 아니면 보류한다.
  hold('가상시 모의로 35 부산센터(모의인 010-0000-0000)');
  hold('가상시 모의로 35 부산센터(가)');
  hold('가상시 모의로 35 부산센터(가나다라마)');
  hold('가상시 모의로 35 부산센터((모의인))');
});

test('형태 다: 주소가 끝난 뒤 띄어 쓴 한글 2~4자 이름', () => {
  split('가상시 모의로 1 201호 홍길동', '가상시 모의로 1 201호', '홍길동', '다');
  split('가상시 모의로 12 (모의동, 가상아파트) 105동 505호 모의인', '가상시 모의로 12 (모의동, 가상아파트) 105동 505호', '모의인', '다');
  split('가상시 모의로 3번길 45 가나', '가상시 모의로 3번길 45', '가나', '다');
  split('가상시 모의로 3 (가상리) 가나다라', '가상시 모의로 3 (가상리)', '가나다라', '다');
  split('가상시 모의로 3 101동1102호 가나호', '가상시 모의로 3 101동1102호', '가나호', '다');
  // 경계: 이름이 주소에 붙음, 다섯 자 이상, 호칭·가림 표기, 주소 낱말, 주소 조각이 아닌 앞말은 보류한다.
  hold('가상시 모의로596-18모의빌105-1201모의인');
  hold('가상시 모의로 1 201호 가나다라마');
  hold('가상시 모의로 1 201호 모의인님');
  hold('가상시 모의로 1 201호 모*인');
  hold('가상시 모의로 1 201호 가상마을');
  hold('가상시 모의로 1 201호 경비실');
  hold('가상시 모의로 1 201호 가동');
  hold('가상시 모의로 1 (가상리)가상 모의마을 모의인');
  hold('가상시 모의로 5 중동 모의인');
  hold('가상시 모의동 모의인');
});

test('형태 라: 매장·업체 이름으로 끝나면 이름 전체', () => {
  split('가상시 모의로 8 (가상동, 모의집) 1층 가상의료기', '가상시 모의로 8 (가상동, 모의집) 1층', '가상의료기', '라');
  split('가상시 모의로 228(가상동) 1층 가상의료기 모의점', '가상시 모의로 228(가상동) 1층', '가상의료기 모의점', '라');
  split('가상시 모의로 79(가상동) 가상의료기 모의신도시점', '가상시 모의로 79(가상동)', '가상의료기 모의신도시점', '라');
  split('가상시 모의로 28 101호 가상의료기모의점', '가상시 모의로 28 101호', '가상의료기모의점', '라');
  split('가상시 모의로 20 104호 가상복지용구사업소', '가상시 모의로 20 104호', '가상복지용구사업소', '라');
  split('가상시 모의로 13, 1층 가상복지용구 모의지사', '가상시 모의로 13, 1층', '가상복지용구 모의지사', '라');
  split('가상시 모의로 53 상가동 101호 가상의료', '가상시 모의로 53 상가동 101호', '가상의료', '라');
  // 경계: 꼬리에 층·호가 섞임, 낱말 셋 이상, 업종 끝말이 없음, 괄호 안에만 상호가 있음은 보류한다.
  hold('가상시 모의로 3 206호 가상의료기 모의점2층');
  hold('가상시 모의로 3 206호 가상모의점2층');
  hold('가상시 모의로 3 1층 가상 의료기 모의점');
  hold('가상시 모의로 19 가상창고');
  hold('가상시 모의로 130-1 (가상실버케어)');
  hold('가상시 모의로 3 1층 의료기');
});

test('형태 마: 이름 없이 주소만 있으면 보류하고 사유를 남긴다', () => {
  for (const text of ['가상시 모의로 50(가상동, 가상아파트) 999동9999호', '가상시 모의로 390 (가상동)가동',
    '가상시 모의로 30 1층', '가상시 모의로 141번길 30', '가상시 모의로 3 상가 제9호동 2층 206', '', '   ']) {
    const result = hold(text);
    assert.equal(result.reason, ECOUNT_HOLD_REASON);
    assert.ok(result.baseReason);
  }
});

test('기존 규칙이 일부러 보류한 센터 후보 충돌은 꼬리 형태로 덮지 않는다', () => {
  const result = analyzeEcountDestination('가상시 모의로 35 부산센터', '세비앙', { memo: '모의센터 가상센터' });
  assert.equal(result.status, 'HOLD');
  assert.equal(result.reason, '센터명 후보가 2개 이상임');
});

test('보필·이로움은 이 해석기를 쓸 수 없고 공용 함수 결과도 바뀌지 않는다', () => {
  for (const vendor of ['bofeel', 'eroum', '보필', '이로움', 'ecount', undefined]) {
    assert.throws(() => analyzeEcountDestination('가상시 모의로 1 201호 홍길동', vendor), TypeError);
  }
  // 이카운트 형태로 풀리는 문자열도 이로움 공용 결과는 기존 그대로 HOLD다.
  for (const text of ['가상시 모의로 1 201호 홍길동', '가상시 모의로 79(가상동) 가상의료기 모의신도시점',
    '가상시 모의로 45길 170 대구센터(모의인)']) {
    assert.ok(ecountTail(text));
    assert.equal(analyzeDestination(text, 'eroum').status, 'HOLD');
  }
});

test('수취인을 떼어 낸 나머지가 주소이며 글자가 사라지지 않는다', () => {
  for (const text of ['가상시  모의로 1  201호   홍길동', '"가상시 모의로 35 부산센터(모의인)"']) {
    const result = ready(text);
    const normalized = text.replace(/"/g, '').replace(/\s+/g, ' ').trim();
    assert.equal(`${result.address} ${result.name}`, normalized);
    assert.ok(!result.address.includes(result.name));
  }
});

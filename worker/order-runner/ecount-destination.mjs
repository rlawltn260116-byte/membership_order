// 이카운트 3개 업체(세비앙·명성실버케어·에이엠이) 전용 납품처 → 수취인·주소 해석.
// 기존 공용 규칙(b2b-destination.mjs의 analyzeDestination)을 먼저 적용하고, 그것으로 확정하지 못한 행에만
// 납품처 끝 꼬리의 형태 가~라를 적용한다. 보필·이로움은 이 모듈을 쓰지 않으며 호출하면 오류다.
// 형태 나(센터·지사 뒤 괄호 안 사람 이름 → 둘 다)는 사용자 확정(2026-12-29), 가·다·라·마는 지휘자 제안 적용이다.
// 규칙 문서: docs/ecount-ordering.md "이카운트 수취인 해석".
import { analyzeDestination } from "./b2b-destination.mjs";

export const ECOUNT_VENDORS = Object.freeze(["세비앙", "명성실버케어", "에이엠이"]);
export const ECOUNT_HOLD_REASON = "납품처 끝이 이카운트 수취인 형태(가~라)에 맞지 않아 수취인을 확정할 수 없음";
export const ECOUNT_FORMS = Object.freeze({
  가: "센터·지사 이름으로 끝남",
  나: "센터·지사 뒤 괄호 안 사람 이름(사용자 확정)",
  다: "주소 뒤 띄어 쓴 한글 2~4자 이름",
  라: "매장·업체 이름으로 끝남",
});
// 후보가 서로 다른 센터를 가리키는 등 기존 규칙이 일부러 보류한 사유는 꼬리 형태로 덮지 않는다.
const KEEP_HOLD_REASONS = new Set(["센터명 후보가 2개 이상임"]);

const CENTER = "[가-힣A-Za-z]+(?:센터|지사)";
const FORM_NA = new RegExp(`^${CENTER}\\s?\\([가-힣]{2,4}\\)$`);
const FORM_GA = new RegExp(`^${CENTER}$`);
// 매장·업체 이름: 업종 끝말로 끝나는 낱말(붙은 지점 이름 허용) + 선택적 지점 낱말 한 개.
const BUSINESS = /^[가-힣A-Za-z0-9]+(?:의료기기|의료기|의료|메디칼|메디컬|복지용구|복지용품|헬스케어|케어|실버|상사|약국|사업소)(?:[가-힣]+점)?$/;
const BRANCH = /^[가-힣A-Za-z]+(?:점|지점|지사|센터)$/;
const PERSON = /^[가-힣]{2,4}$/;
// 사람 이름으로 보지 않는 꼬리 낱말. 이름에 흔한 끝 글자(동·호·구 등)는 막지 않는다(예: 홍길동).
const NOT_PERSON_END = /(?:마을|단지|아파트|빌라|빌|맨션|타운|주택|건물|상가|센터|지사|병원|의원|약국|점|읍|면|로|길|층|부근|근처|방향|쪽|님|창고|공장|사무소|사무실|상회|마트|물류|의료|케어|실버|상사|회사|기관|복지|의료기|의료기기|용구|용품|메디칼|메디컬|사업소)$/;
const NOT_PERSON_WORDS = new Set(["본관", "별관", "신관", "구관", "정문", "후문", "뒷문", "옆문", "현관", "입구", "지하", "옥상",
  "경비실", "관리실", "사무실", "관리동", "매장", "창고", "공장", "사무소", "주차장", "보호자", "수급자", "담당자", "대표",
  "고객", "본인", "자택", "서울", "부산", "대구", "인천", "광주", "대전", "울산", "세종", "경기", "강원", "충북", "충남",
  "전북", "전남", "경북", "경남", "제주"]);
// 꼬리 바로 앞이 주소 조각(건물번호·번지, 숫자+동·층·호, 닫는 괄호, 가동·A동 같은 건물 동)으로 끝나야 한다.
const BUILDING_LETTER = "[가나다라마바사아자차카타파하A-Za-z]";
const ADDRESS_END = new RegExp(`(?:\\d|\\d\\s*(?:동|층|호|번지)|\\)|(?:^|[\\s)])${BUILDING_LETTER}동)$`);

const normalizeText = (value) => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim()
  .replace(/^["\s]+|["\s]+$/g, "").trim();

function tailForm(tail) {
  if (FORM_NA.test(tail)) return "나";
  if (FORM_GA.test(tail)) return "가";
  const words = tail.split(" ");
  if (words.length === 1 && BUSINESS.test(words[0])) return "라";
  if (words.length === 2 && BUSINESS.test(words[0]) && BRANCH.test(words[1])) return "라";
  if (words.length === 1 && PERSON.test(tail) && !NOT_PERSON_END.test(tail) && !NOT_PERSON_WORDS.has(tail) &&
      !new RegExp(`^${BUILDING_LETTER}동$`).test(tail)) return "다";
  return "";
}

// 마지막 주소 조각 뒤 꼬리 전체가 가~라 중 하나일 때만 확정한다. 꼬리는 낱말 1~2개까지만 본다.
export function ecountTail(text) {
  const normalized = normalizeText(text);
  const words = normalized.split(" ");
  for (const count of [1, 2]) {
    if (words.length <= count) break;
    const address = words.slice(0, -count).join(" ");
    const name = words.slice(-count).join(" ");
    if (!/\d/.test(address) || !ADDRESS_END.test(address)) continue;
    const form = tailForm(name);
    // 주소 글자가 사라지거나 수취인이 주소에 다시 나오면 확정하지 않는다.
    if (form && `${address} ${name}` === normalized && !address.includes(name.replace(/\s?\(.*$/, ""))) {
      return { form, name, address };
    }
  }
  return null;
}

export function analyzeEcountDestination(value, vendor, context = {}) {
  if (!ECOUNT_VENDORS.includes(vendor)) throw new TypeError("이카운트 업체 전용 해석기다(보필·이로움 사용 금지)");
  const base = analyzeDestination(value, "ecount", context);
  if (base.status === "READY") return { ...base, ecountForm: "", ecountRule: "기존 규칙" };
  const tail = KEEP_HOLD_REASONS.has(base.reason) ? null : ecountTail(value);
  if (!tail) {
    return { ...base, status: "HOLD", reason: KEEP_HOLD_REASONS.has(base.reason) ? base.reason : ECOUNT_HOLD_REASON,
      baseReason: base.reason, ecountForm: "마", ecountRule: "보류" };
  }
  return { ...base, status: "READY", name: tail.name, address: tail.address, reason: "", baseReason: base.reason,
    ecountForm: tail.form, ecountRule: ECOUNT_FORMS[tail.form],
    recipientSource: `납품처 꼬리(이카운트 형태 ${tail.form})` };
}

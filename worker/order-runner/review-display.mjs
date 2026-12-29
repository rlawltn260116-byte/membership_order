// 운영 화면 전용 파생값. 저장된 보고서와 주문 판정은 변경하지 않는다.
import { approvedAmount } from './order-approval.mjs';
const amountPattern = /결제금액\s+([\d,]+)원,\s*배송비\s+([\d,]+)원\.?/g;
export function textAmounts(detail) {
  return [...(detail?.reason || '').matchAll(amountPattern)].map(match => ({ total: Number(match[1].replaceAll(',', '')), fee: Number(match[2].replaceAll(',', '')) }));
}
export function formatWon(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toLocaleString('ko-KR')}원` : '미확인';
}
export function reviewReason(reason = '', grouped = false) {
  return reason.replace(amountPattern, (text, total, fee) => grouped ? '' : `결제금액 ${formatWon(Number(total.replaceAll(',', '')))}, 배송비 ${formatWon(Number(fee.replaceAll(',', '')))}`).trim();
}
export function reviewGroups(details = [], rows = []) {
  const sourceRows = new Map(rows.map(row => [row.lineNo, row]));
  const groups = [], byKey = new Map();
  for (const detail of details) {
    const grouped = Number.isInteger(detail.orderGroup) && detail.orderGroup > 0;
    const key = grouped ? `${detail.vendor || ''}:${detail.orderGroup}` : null;
    let group = key ? byKey.get(key) : null;
    if (!group) {
      group = { key: key || `row:${groups.length}`, orderGroup: grouped ? detail.orderGroup : null, entries: [] };
      groups.push(group);
      if (key) byKey.set(key, group);
    }
    group.entries.push({ detail, row: sourceRows.get(detail.lineNo) });
  }
  return groups.map(group => {
    const statuses = group.entries.map(({ detail }) => detail.status);
    const status = statuses.includes('HOLD') ? 'HOLD' : statuses.includes('FAILED') ? 'FAILED' : statuses.every(s => s === 'READY') ? 'READY' : 'HOLD';
    // 승인 증명에 묶이는 숫자 필드(settlePrice·deliveryCharge)를 우선 표시한다. 숫자가 없는 구형 보고서만 문구 금액을 쓴다.
    // 숫자와 문구가 다르면 충돌로 표시한다(주문하기 차단은 approvalAmountProblem이 맡는다).
    const amounts = group.entries.flatMap(({ detail }) => {
      // HOLD된 설치비·도서산간비도 표시한다. 제출 허용 검사는 별도다.
      const numeric = approvedAmount({ settlePrice: detail.settlePrice, deliveryCharge: detail.deliveryCharge });
      const text = textAmounts(detail);
      if (!numeric) return text;
      const value = { total: numeric.settlePrice, fee: numeric.deliveryCharge,
        ...(Number.isSafeInteger(detail.installationCharge) && detail.installationCharge >= 0 ? { installation:detail.installationCharge } : {}),
        ...(Number.isSafeInteger(detail.remoteAreaCharge) && detail.remoteAreaCharge >= 0 ? { remoteArea:detail.remoteAreaCharge } : {}) };
      return [value, ...text];
    });
    const unique = new Map();
    for (const amount of amounts) {
      const key = `${amount.total}:${amount.fee}`;
      unique.set(key, { ...unique.get(key), ...amount });
    }
    const extras = group.entries.map(({detail}) => [detail.installationCharge,detail.remoteAreaCharge]);
    const extraConflict = extras.some(pair => pair.some((v,index) => v !== undefined &&
      (!Number.isSafeInteger(v) || v < 0 || extras.some(other => other[index] !== undefined && other[index] !== v))));
    return { ...group, status, amountConflict: unique.size > 1 || extraConflict, amounts: unique.size === 1 ? [...unique.values()][0] : null };
  });
}

// 회사 PC 감시기의 마지막 응답 표시. 감시기는 약 1분마다 기록하므로 3분 넘게 없으면 응답 없음으로 본다.
export const HEARTBEAT_STALE_MS = 3 * 60_000;
export function workerHeartbeatView(status, now = Date.now()) {
  const seen = Date.parse(status?.lastSeenAt ?? '');
  if (!Number.isFinite(seen)) return { tone: 'unknown', label: '회사 PC 응답 기록 없음', minutes: null };
  const age = now - seen;
  if (age < -HEARTBEAT_STALE_MS) return { tone: 'unknown', label: '회사 PC 응답 시각 확인 필요(시계 차이)', minutes: null };
  const minutes = Math.max(0, Math.floor(age / 60_000));
  const when = minutes < 1 ? '방금' : minutes < 60 ? `${minutes}분 전` : minutes < 1440 ? `${Math.floor(minutes / 60)}시간 전` : `${Math.floor(minutes / 1440)}일 전`;
  if (age > HEARTBEAT_STALE_MS) return { tone: 'stale', label: `회사 PC 응답 없음 · 마지막 ${when}`, minutes };
  return { tone: 'ok', label: `회사 PC 정상 · ${when}${status?.state === 'RUNNING' ? ' · 작업 실행 중' : ''}`, minutes };
}

// ── 금액 확인 상세 카드 표시 판단 ──
// 화면에 무엇을 숨기고 무엇을 보일지만 정한다. 다른 값은 숨기지 않는다는 원칙을 지킨다.
const spaced = value => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
const compact = value => String(value ?? '').normalize('NFC').replace(/[\s_/,"]+/g, '').toLowerCase();
// 납품처 비교용. 구분자는 공백으로 바꾸되 단어 경계는 지킨다("시험로 1 23"과 "시험로 12 3"은 다르다).
const words = value => String(value ?? '').normalize('NFC').replace(/[_/,"]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const stripNameMark = value => {
  let text = value;
  for (let pass = 0; pass < 3; pass++) text = text.replace(/\s*님$/, '').replace(/([가-힣])\s*[dh]$/i, '$1');
  return text;
};
const TIER_PART = /^\d+개\s*(?:[~-]\s*\d+개|이상)$/;

// 우편번호는 확정 판정 값을 우선하고, 없으면 발주서 값을 쓴다.
export function confirmedPostcode(detail, row) {
  const match = /우편번호 확정:\s*(\d{5})/.exec(detail?.postcodeDecision ?? '');
  return match ? match[1] : spaced(row?.zipcode);
}

export function recipientView(row, detail) {
  return { name: spaced(row?.recipientName), phone: spaced(row?.recipientPhone), postcode: confirmedPostcode(detail, row),
    address: spaced([row?.address, row?.addressDetail].filter(Boolean).join(' ')) };
}

// 행의 수취인·연락처·주소가 머리글과 다를 때만 true. 발주서 행이 없으면 보일 값이 없다.
export function recipientDifferences(entry, header) {
  if (!entry?.row) return { name: false, phone: false, address: false };
  const own = recipientView(entry.row, entry.detail);
  return { name: own.name !== header.name, phone: own.phone !== header.phone,
    address: own.address !== header.address || own.postcode !== header.postcode };
}

// 납품처 원문이 이미 보이는 주소(+수취인)와 같은 내용이면 true. 조금이라도 다르면 보인다.
export function destinationRedundant(row) {
  const destination = words(row?.destination);
  if (!destination) return true;
  const address = words([row?.address, row?.addressDetail].filter(Boolean).join(' '));
  if (!address) return false;
  if (destination === address) return true;
  // 주소 뒤에 붙은 꼬리만 수취인 이름으로 보고, 님·D/H 표기 정리는 그 꼬리에만 적용한다.
  const name = words(row?.recipientName);
  if (!name || !destination.startsWith(`${address} `)) return false;
  const tail = destination.slice(address.length + 1);
  return tail === name || stripNameMark(tail) === stripNameMark(name);
}

// 사이트 확정 옵션에서 수량 구간("1개 ~ 2개")과 "기본 옵션"을 뺀 사람이 읽을 옵션.
export function siteOptionLabel(optionName) {
  return spaced(optionName).split(' / ').map(part => part.trim())
    .filter(part => part && !TIER_PART.test(part) && part !== '기본 옵션').join(' / ');
}

// 사이트 옵션이 발주서 옵션과 다르게 적혀 있을 때만 표시할 값을 돌려준다.
export function siteOptionNote(sheetOption, optionName) {
  const label = siteOptionLabel(optionName);
  // 발주서에는 옵션이 있는데 사이트에는 고를 옵션이 없으면 그 차이도 보인다.
  if (!label && spaced(optionName) && spaced(sheetOption)) return '옵션 없음';
  if (!label || compact(label) === compact(sheetOption)) return '';
  return label === '옵션 미확정' ? '미확정' : label;
}

const sheetQuantity = value => {
  const match = /^\s*([\d,]+)\s*(?:개|ea)?\s*$/i.exec(String(value ?? ''));
  return match ? Number(match[1].replaceAll(',', '')) : null;
};
// 발주서 수량과 확정 수량이 다르면 { sheet, site }를 돌려준다.
export function quantityMismatch(row, detail) {
  const site = detail?.quantity;
  if (!row || typeof site !== 'number' || !Number.isFinite(site)) return null;
  const sheet = sheetQuantity(row.quantity);
  return sheet === site ? null : { sheet: spaced(row.quantity) || '없음', site };
}

// 정상 행의 정해진 안내 문구와 금액 문구를 빼고 남는 내용. 남는 내용은 화면에 보인다.
const READY_BOILERPLATE = ['HTTP 금액·배송비·결제·동의·신규 배송지 대조 완료.', '실제 제출 잠금은 별도입니다.', 'HTTP 주문 접수 번호를 확인했습니다.'];
export function readyReasonExtra(reason = '') {
  let text = reviewReason(reason, true);
  for (const phrase of READY_BOILERPLATE) text = text.replaceAll(phrase, '');
  return spaced(text);
}

export function shippingFeeLabel(fee) {
  if (fee === 0) return '배송비 없음';
  return typeof fee === 'number' && Number.isFinite(fee) ? `배송비 ${formatWon(fee)}` : '배송비 미확인';
}

// 카드 한 장의 머리글과 행별 표시 판단을 한 번에 만든다.
export function reviewCardView(group) {
  const source = group.entries.find(({ row }) => row);
  const header = source ? recipientView(source.row, source.detail) : { name: '', phone: '', postcode: '', address: '' };
  const entries = group.entries.map(entry => {
    const { row, detail } = entry;
    const differs = recipientDifferences(entry, header);
    return { ...entry, view: recipientView(row, detail), differs,
      showDestination: Boolean(row?.destination) && !destinationRedundant(row),
      siteOption: siteOptionNote(row?.option, detail.optionName),
      quantityMismatch: quantityMismatch(row, detail),
      readyExtra: detail.status === 'READY' ? readyReasonExtra(detail.reason) : '' };
  });
  return { header, entries };
}

// 발주서 수량 표시. 숫자만 있으면 "개"를 붙인다. 저장값이 숫자여도 동작한다.
export function quantityText(value) {
  const text = spaced(value);
  if (!text) return '-';
  return /^\d[\d,]*$/.test(text) ? `${text}개` : text;
}

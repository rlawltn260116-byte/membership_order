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
      const numeric = approvedAmount(detail);
      const text = textAmounts(detail);
      if (!numeric) return text;
      const value = { total: numeric.settlePrice, fee: numeric.deliveryCharge };
      return [value, ...text];
    });
    const unique = new Map(amounts.map(amount => [`${amount.total}:${amount.fee}`, amount]));
    return { ...group, status, amountConflict: unique.size > 1, amounts: unique.size === 1 ? [...unique.values()][0] : null };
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

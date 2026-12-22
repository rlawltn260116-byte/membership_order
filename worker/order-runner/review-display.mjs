// 운영 화면 전용 파생값. 저장된 보고서와 주문 판정은 변경하지 않는다.
const amountPattern = /결제금액\s+([\d,]+)원,\s*배송비\s+([\d,]+)원\.?/g;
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
    const amounts = group.entries.flatMap(({ detail }) => [...(detail.reason || '').matchAll(amountPattern)].map(match => ({ total: Number(match[1].replaceAll(',', '')), fee: Number(match[2].replaceAll(',', '')) })));
    const unique = new Map(amounts.map(amount => [`${amount.total}:${amount.fee}`, amount]));
    return { ...group, status, amountConflict: unique.size > 1, amounts: unique.size === 1 ? [...unique.values()][0] : null };
  });
}

import data from './data/direct-delivery-schedule.json' with { type: 'json' };

export const METHODS = ['B2B몰', 'ERP', '이메일', '팩스', '카톡', '카톡친구', '미정'];
export const entryId = entry => entry.id || `${entry.appChannel || entry.channel || entry.vendor}|${entry.orderDeadline || '미정'}`;
export const defaultSchedule = () => data.schedule.map(entry => ({ ...entry, appChannel: entry.appChannel || entry.vendor, id: entryId(entry) }));
export function validateEntries(entries) {
  if (!Array.isArray(entries) || entries.length > 300) throw new Error('시간표 목록 형식이 올바르지 않습니다.');
  const ids = new Set(), deadlines = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) throw new Error('회차 식별자가 없거나 중복되었습니다.');
    ids.add(entry.id);
    for (const field of ['vendor', 'displayName', 'method']) if (typeof entry[field] !== 'string' || !entry[field].trim()) throw new Error('업체명, 표시 이름, 발주 방식은 필수입니다.');
    for (const field of ['vendor', 'displayName', 'round', 'url', 'statementChannel', 'note', 'appChannel']) if (entry[field] != null && (typeof entry[field] !== 'string' || entry[field].length > 500)) throw new Error('입력값은 500자 이내의 글자로 적어 주세요.');
    if (!METHODS.includes(entry.method)) throw new Error('발주 방식을 목록에서 선택해 주세요.');
    if (entry.hidden != null && typeof entry.hidden !== 'boolean') throw new Error('숨김 상태가 올바르지 않습니다.');
    for (const field of ['orderDeadline', 'receiptDeadline']) if (entry[field] != null && entry[field] !== '' && (typeof entry[field] !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(entry[field]))) throw new Error('시각은 09:30 형태로 적어 주세요.');
    if (Boolean(entry.orderDeadline) !== Boolean(entry.receiptDeadline)) throw new Error('발주마감과 접수마감을 함께 입력하거나 모두 비워 주세요.');
    if (entry.orderDeadline && entry.receiptDeadline < entry.orderDeadline) throw new Error('접수마감은 발주마감보다 빠를 수 없습니다.');
    if (entry.url) { let url; try { url = new URL(entry.url); } catch { throw new Error('사이트 주소를 확인해 주세요.'); } if (url.protocol !== 'https:' || url.username || url.password) throw new Error('계정 정보가 없는 https 사이트 주소만 가능합니다.'); }
    const deadline = `${(entry.appChannel || entry.vendor).trim()}|${entry.orderDeadline || '미정'}`;
    if (!entry.hidden && deadlines.has(deadline)) throw new Error('같은 업체의 같은 발주마감이 중복되었습니다.');
    if (!entry.hidden) deadlines.add(deadline);
  }
  return entries;
}
export function readSchedule(value) {
  if (value == null) return { version: 0, entries: defaultSchedule(), history: [] };
  if (typeof value !== 'object' || !Number.isSafeInteger(value.version) || value.version < 1) throw new Error('저장된 시간표 버전이 올바르지 않습니다.');
  validateEntries(value.entries);
  for (const entry of value.entries) {
    const original = defaultSchedule().find(row => row.id === entry.id);
    if (original && entry.appChannel !== original.appChannel) throw new Error('기존 회차의 주문 채널은 바꿀 수 없습니다.');
  }
  if (value.history != null && !Array.isArray(value.history)) throw new Error('시간표 이력 형식이 올바르지 않습니다.');
  if ((value.history || []).some(record => !record || typeof record.at !== 'string' || typeof record.by !== 'string' || (record.byName != null && typeof record.byName !== 'string') || typeof record.summary !== 'string' || (record.changed != null && !Array.isArray(record.changed)) || (record.changed || []).some(value => typeof value !== 'string'))) throw new Error('시간표 이력 내용이 올바르지 않습니다.');
  // Firebase는 빈 배열을 저장하지 않는다. 빠진 목록은 깨진 값이 아니라 빈 목록이다.
  return { ...value, history: (value.history || []).map(record => ({ ...record, changed: record.changed || [] })) };
}
export function changeSchedule(current, expectedVersion, entries, actor, at, summary) {
  const before = readSchedule(current);
  if (before.version !== expectedVersion) throw new Error('다른 사람이 시간표를 바꿨습니다. 다시 불러온 뒤 수정해 주세요.');
  validateEntries(entries);
  for (const entry of entries) {
    const old = before.entries.find(row => row.id === entry.id);
    if (old && entry.appChannel !== old.appChannel) throw new Error('회차의 주문 채널은 유지해야 합니다.');
  }
  // 숨긴 회차도 보존한다. 이전 작업의 이름과 식별자를 잃지 않는다.
  const next = [...entries, ...before.entries.filter(old => !entries.some(entry => entry.id === old.id)).map(old => ({ ...old, hidden: true }))];
  const labels = { vendor: '업체명', displayName: '표시 이름', appChannel: '주문 채널', round: '회차', orderDeadline: '발주마감', receiptDeadline: '접수마감', method: '발주 방식', url: '사이트 주소', statementChannel: '명세서 수신 경로', note: '메모', hidden: '삭제 상태', itemRoundGroups: '품목 회차' };
  // 빈 값(null·''·없음)과 필드 순서는 저장을 거치며 달라지므로 변경으로 보지 않는다.
  const same = (left, right) => JSON.stringify(left || null) === JSON.stringify(right || null);
  const changed = next.flatMap(entry => {
    const old = before.entries.find(row => row.id === entry.id);
    if (!old) return [`${entry.displayName}: 회차 추가`];
    const fields = [...new Set([...Object.keys(old), ...Object.keys(entry)])].filter(key => !same(entry[key], old[key]));
    return fields.length ? [`${entry.displayName}: ${fields.map(key => labels[key] || '기타').join(', ')}`] : [];
  });
  // 화면에 함께 보이는 같은 마감 회차의 상대 순서만 비교한다.
  // 추가·삭제·시각 수정과 숨긴 회차의 배열 위치는 순서 변경이 아니다.
  for (const deadline of new Set(next.filter(entry => !entry.hidden).map(entry => entry.orderDeadline || ''))) {
    const peers = before.entries.filter(old => !old.hidden && (old.orderDeadline || '') === deadline && next.some(entry => entry.id === old.id && !entry.hidden && (entry.orderDeadline || '') === deadline));
    const ids = new Set(peers.map(entry => entry.id));
    const ordered = next.filter(entry => ids.has(entry.id));
    const moved = ordered.filter((entry, index) => entry.id !== peers[index].id);
    if (moved.length) changed.push(`순서 변경: ${moved.map(entry => entry.displayName).join(', ')}`);
  }
  if (!changed.length) throw new Error('바뀐 내용이 없어 저장하지 않았습니다.');
  return { version: before.version + 1, entries: next, history: [...(before.history || []), { at, by: actor, summary, changed }].slice(-50) };
}
export function mergeMenuOrder(saved, defaults) {
  return [...new Set([...(Array.isArray(saved) ? saved.filter(id => defaults.includes(id)) : []), ...defaults])];
}

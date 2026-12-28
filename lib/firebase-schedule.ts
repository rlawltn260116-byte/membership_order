import { databaseRequest, allowedOperatorId, currentActor } from './firebase-auth';
import { changeSchedule, readSchedule, type ScheduleEntry } from '../worker/order-runner/schedule-settings.mjs';

const path = 'order-ops/schedule-settings';
export async function loadScheduleSettings() {
  const response = await databaseRequest(path, { cache: 'no-store' });
  if (!response.ok) throw new Error('시간표를 불러오지 못했습니다. 예약 준비가 보류됩니다.');
  return readSchedule(await response.json());
}
export async function saveScheduleSettings(version: number, entries: ScheduleEntry[], summary: string) {
  const actor = await allowedOperatorId();
  const read = await databaseRequest(path, { cache: 'no-store', headers: { 'X-Firebase-ETag': 'true' } });
  if (!read.ok) throw new Error('시간표를 읽지 못해 저장하지 않았습니다.');
  const etag = read.headers.get('ETag');
  if (!etag) throw new Error('동시 변경 확인값이 없어 저장하지 않았습니다.');
  const next = changeSchedule(await read.json(), version, entries, actor, new Date().toISOString(), summary);
  next.history[next.history.length - 1].byName = currentActor()?.name || actor;
  const write = await databaseRequest(path, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': etag }, body: JSON.stringify(next) });
  if (write.status === 412) throw new Error('다른 사람이 시간표를 바꿨습니다. 다시 불러온 뒤 수정해 주세요.');
  if (!write.ok) throw new Error('시간표 저장에 실패했습니다.');
  return next;
}
export async function loadMenuOrder() {
  const uid = await allowedOperatorId();
  const response = await databaseRequest(`order-ops/menu-orders/${encodeURIComponent(uid)}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('메뉴 순서를 불러오지 못했습니다.');
  return await response.json() as { sections?: string[]; groups?: string[] } | null;
}
export async function saveMenuOrder(order: { sections: string[]; groups: string[] }) {
  const uid = await allowedOperatorId();
  const response = await databaseRequest(`order-ops/menu-orders/${encodeURIComponent(uid)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(order) });
  if (!response.ok) throw new Error('메뉴 순서를 저장하지 못했습니다.');
}

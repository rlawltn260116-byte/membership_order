import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultSchedule, readSchedule, validateEntries, changeSchedule, mergeMenuOrder } from './schedule-settings.mjs';
import { applySchedule, deliverySchedule, orderChannelGroups, nextPreparation, reservationProblem, setScheduleFailure } from './schedule.mjs';
import { boardEntries, entryForJob, vendorBoard, vendorAction } from './vendor-board.mjs';
import { itemRound, itemRounds } from './item-rounds.mjs';
import { centerDeadline } from './center-queue.mjs';

test('기본 36회차의 키를 보존하며 시각 변경 후 오늘 작업·발주없음·품목 연결을 유지한다', () => {
  const now = new Date('2026-12-28T00:00:00Z');
  try {
    assert.equal(deliverySchedule.length, 36);
    assert.deepEqual(boardEntries.map(entry => entry.key), defaultSchedule().map(entry => entry.id));
    const key = '이로움|10:00';
    const entries = defaultSchedule().map(entry => entry.id === key ? {...entry, orderDeadline:'10:10', receiptDeadline:'10:40', displayName:'수정 회차'} : entry);
    const saved = changeSchedule(null, 0, entries, '가상 담당자', now.toISOString(), '수정');
    applySchedule(saved);
    const job = {id:'mock', scheduleKey:key, createdAt:now.toISOString(), sourceSystem:'이로움'};
    assert.equal(entryForJob(job).key, key);
    assert.equal(entryForJob(job).orderDeadline, '10:10');
    assert.equal(vendorBoard([job],now).find(row => row.key===key).jobs.length,1);
    assert.equal(vendorBoard([],now,[{date:'2026-12-28',scheduleKey:key}]).find(row=>row.key===key).status,'NO_ORDER');
    const round = itemRounds.find(round=>round.scheduleKey===key), item = round.items.find(item=>!item.options);
    assert.equal(itemRound(round.channel,item.model).schedule.orderDeadline,'10:10');
    assert.match(centerDeadline('이로움', now, key).label, /10:40/);
    const hidden = changeSchedule(saved,1,saved.entries.map(entry=>entry.id===key?{...entry,hidden:true}:entry),'가상 담당자',now.toISOString(),'숨김');
    applySchedule(hidden);
    assert.equal(entryForJob(job).displayName,'수정 회차');
    assert.equal(boardEntries.some(entry=>entry.key===key), false);
    assert.equal(itemRound(round.channel,item.model),null);
  } finally { applySchedule(null); }
});
test('필수값·시각·중복·방식·주소 검사와 버전 충돌 및 숨김 복원을 처리한다', () => {
  const entries=defaultSchedule();
  assert.equal(readSchedule(null).version,0);
  for(const patch of [{vendor:''},{orderDeadline:'25:30'},{receiptDeadline:'09:00'},{receiptDeadline:''},{method:'새 방식'},{url:'http://example.com'},{url:'https://user:pass@example.com'}]) assert.throws(()=>validateEntries([{...entries[0],...patch}]));
  assert.throws(()=>validateEntries([entries[0],{...entries[0],id:'new'}]));
  assert.throws(()=>validateEntries([entries[0],{...entries[0],id:'new',vendor:'다른 표시 업체명'}]));
  assert.doesNotThrow(()=>validateEntries([{...entries[0],orderDeadline:null,receiptDeadline:null}]));
  assert.throws(()=>changeSchedule(null,0,entries,'가상 담당자','2026-12-28T00:00:00Z','저장'),/바뀐 내용이 없/);
  const saved=changeSchedule(null,0,entries.map((entry,index)=>index?entry:{...entry,note:'가상 메모'}),'가상 담당자','2026-12-28T00:00:00Z','저장');
  assert.throws(()=>changeSchedule(saved,0,entries,'가상 담당자','2026-12-28T00:00:00Z','저장'),/다시 불러/);
  const hidden=changeSchedule(saved,1,entries.slice(1),'가상 담당자','2026-12-28T00:00:00Z','숨김');
  assert.equal(hidden.entries.find(row=>row.id===entries[0].id).hidden,true);
  assert.equal(changeSchedule(hidden,2,entries,'가상 담당자','2026-12-28T00:00:00Z','복원').entries[0].hidden,undefined);
});
test('추가 업체·B2B 변경은 자동 주문 대상을 늘리지 않고 예약 불일치·깨진 저장값은 보류한다',()=>{
  try {
    const reservation=nextPreparation('보필',new Date('2026-12-28T00:00:00Z'));
    const entries=[...defaultSchedule(),{id:'mock-round',vendor:'가상업체',displayName:'가상업체',method:'B2B몰',orderDeadline:'10:00',receiptDeadline:'10:30'}];
    entries.find(row=>row.vendor==='세비앙').method='B2B몰';
    applySchedule(changeSchedule(null,0,entries,'가상 담당자','2026-12-28T00:00:00Z','추가'));
    assert.equal(vendorAction('가상업체').serverPrepare,false);
    assert.equal(vendorAction('세비앙').serverPrepare,false);
    entries[0].orderDeadline='09:40';
    applySchedule(changeSchedule(null,0,entries,'가상 담당자','2026-12-28T00:00:00Z','수정'));
    assert.match(reservationProblem({sourceSystem:'보필',scheduledPreparation:reservation}),/다시 예약/);
    assert.throws(()=>applySchedule({version:1,entries:'깨진 값'}));
    assert.match(reservationProblem({sourceSystem:'보필',scheduledPreparation:reservation}),/보류/);
    setScheduleFailure(); assert.throws(()=>nextPreparation('보필'),/보류/);
  } finally {applySchedule(null);}
});
test('저장한 메뉴 순서는 중복·사라진 항목을 버리고 새 메뉴를 표시한다',()=>{
  assert.deepEqual(mergeMenuOrder(['c','a','a','gone'],['a','b','c','new']),['c','a','b','new']);
  assert.deepEqual(mergeMenuOrder(null,['a','b']),['a','b']);
});

// Firebase는 null·빈 배열·빈 객체를 버리고 키를 정렬해 돌려준다.
function stored(value) {
  if (Array.isArray(value)) return value.length ? value.map(stored) : undefined;
  if (!value || typeof value !== 'object') return value ?? undefined;
  const rows = Object.keys(value).sort().map(key => [key, stored(value[key])]).filter(([, item]) => item !== undefined);
  return rows.length ? Object.fromEntries(rows) : undefined;
}
test('같은 마감과 미정 회차의 순서를 한 버전으로 저장하고 모든 표시와 Firebase 왕복에 유지한다', () => {
  const at = '2026-12-28T00:00:00Z';
  const row = (id, deadline = '10:00') => ({ id, vendor: `가상${id}`, appChannel: `가상${id}`, displayName: `가상${id}`, method: '이메일', orderDeadline: deadline, receiptDeadline: deadline });
  const initial = stored({version:1, entries:[row('a'), row('b'), row('c', '11:00'), row('d', null), row('e', null), {...row('hidden'), hidden:true}], history:[]});
  const change = (current, entries) => stored(changeSchedule(current, current.version, entries, 'mock', at, '수정'));
  const ids = entries => entries.map(entry => entry.id);
  try {
    const [a,b,c,d,e,h] = initial.entries;
    const reordered = change(initial, [b,a,c,e,d,h]);
    assert.equal(reordered.version, 2);
    assert.equal(reordered.history.length, 1);
    assert.deepEqual(reordered.history.at(-1).changed, ['순서 변경: 가상b, 가상a', '순서 변경: 가상e, 가상d']);
    applySchedule(readSchedule(reordered));
    assert.deepEqual(ids(deliverySchedule), ['b','a','c','e','d']);
    assert.deepEqual(boardEntries.map(entry => entry.key), ['b','a','c','e','d']);
    assert.deepEqual(vendorBoard([], new Date(at)).map(entry => entry.key), ['b','a','c','e','d']);
    assert.deepEqual(orderChannelGroups.find(group => group.title === '메일 주문').items, ['가상b','가상a','가상c','가상e','가상d']);
    assert.throws(() => change(reordered, reordered.entries), /바뀐 내용이 없/);
    assert.throws(() => change(reordered, [c,b,h,a,e,d]), /바뀐 내용이 없/);
    assert.throws(() => changeSchedule(reordered, 1, initial.entries, 'mock', at, '순서 변경'), /다시 불러/);
    const edited = change(reordered, reordered.entries.map(entry => entry.id === 'c' ? {...entry, orderDeadline:'10:00', receiptDeadline:'10:00'} : entry));
    assert.deepEqual(edited.history.at(-1).changed, ['가상c: 발주마감, 접수마감']);
    assert.deepEqual(ids(edited.entries), ['b','a','c','e','d','hidden']);
    const hidden = change(edited, edited.entries.map(entry => entry.id === 'b' ? {...entry, hidden:true} : entry));
    const restored = change(hidden, hidden.entries.map(entry => entry.id === 'b' ? {...entry, hidden:false} : entry));
    assert.deepEqual(ids(restored.entries), ids(edited.entries));
    assert.deepEqual(restored.history.at(-1).changed, ['가상b: 삭제 상태']);
  } finally { applySchedule(null); }
});

test('기본값 되돌리기는 기본 회차 순서도 복원하고 추가 회차는 숨김 보관한다', () => {
  const entries = defaultSchedule(), at = '2026-12-28T00:00:00Z';
  const first = entries.findIndex((row, index) => entries[index + 1]?.orderDeadline === row.orderDeadline);
  [entries[first], entries[first + 1]] = [entries[first + 1], entries[first]];
  const saved = stored(changeSchedule(null, 0, entries, 'mock', at, '순서 변경'));
  const reset = stored(changeSchedule(saved, 1, defaultSchedule(), 'mock', at, '기본 시간표로 되돌림'));
  assert.deepEqual(reset.entries.map(row => row.id), defaultSchedule().map(row => row.id));
  assert.match(reset.history.at(-1).changed.join(), /순서 변경/);
  assert.throws(() => changeSchedule(reset, 2, defaultSchedule(), 'mock', at, '기본값'), /바뀐 내용이 없/);
});
test('Firebase를 거치며 빈 값이 사라져도 시간표를 계속 읽고 고칠 수 있다',()=>{
  const at='2026-12-28T00:00:00Z', change=(current,entries,summary='수정')=>stored(changeSchedule(current,current?.version??0,entries,'mock-user',at,summary));
  // 마감 미정 추가 → 그대로 저장 거부 → 삭제 → 복원 → 기본값으로 되돌리기
  const added=change(null,[...defaultSchedule(),{id:'mock-round',vendor:'가상업체',displayName:'가상업체',appChannel:'가상업체',method:'미정',orderDeadline:null,receiptDeadline:null}]);
  assert.deepEqual(added.history[0].changed,['가상업체: 회차 추가']);
  const rows=readSchedule(added).entries;
  assert.throws(()=>change(added,rows.map(row=>({...row,orderDeadline:row.orderDeadline||null,receiptDeadline:row.receiptDeadline||null,round:row.round||''}))),/바뀐 내용이 없/);
  const hidden=change(added,rows.map(row=>row.id==='mock-round'?{...row,hidden:true}:row),'삭제');
  assert.deepEqual(hidden.history[1].changed,['가상업체: 삭제 상태']);
  const restored=change(hidden,readSchedule(hidden).entries.map(row=>({...row,hidden:false})),'복원');
  assert.deepEqual(restored.history[2].changed,['가상업체: 삭제 상태']);
  const reset=change(restored,defaultSchedule(),'기본값');
  assert.deepEqual(reset.history[3].changed,['가상업체: 삭제 상태']);
  assert.equal(readSchedule(reset).entries.filter(row=>!row.hidden).length,36);
  // 이미 빈 변경 목록이 저장돼 있어도 깨진 값으로 보지 않는다.
  const old={...reset,history:[{at,by:'mock-user',summary:'저장'}]};
  assert.deepEqual(readSchedule(old).history[0].changed,[]);
  assert.throws(()=>readSchedule({...reset,history:[{at,by:'mock-user',summary:'저장',changed:'깨진 값'}]}),/이력 내용/);
});

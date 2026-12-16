import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverySchedule, nextPreparation, reservationProblem } from './schedule.mjs';
import { vendorAction, boardEntries, entryForJob, manualDonePatch, uploadTargetProblem } from './vendor-board.mjs';
import { itemRounds } from './item-rounds.mjs';
import { supplierChannel, centerDeadline, createCenterOnlyJob, createJobWithCenters } from './center-queue.mjs';

test('최신 사용자 표 36행의 순서·표기·발주시각·마감시각을 전부 대조한다', () => {
  const names = ['보필','세비앙','선인케어','현대메딕스','THK(오전)','포에버헬스케어','나이스텍','유광정밀','엠씨텍','안앤락_오전','해올','남양금속','베스타(세원케어)','아이비','코지디자인','포웰','나눔에이치앤씨','엘에스케이화인텍스','삼주유니콘','미키코리아(대구)','THK(오후)','미키코리아메디칼(일본)','명성실버케어','안앤락_오후','그레이스케일','국제케어','진산메디칼','코리아케어서프라이, 와이씨비','대성홈테크','에이엠이','코지케어','사과나무','삼원스카이','건강홈케어','보림제작소','영화의료기'];
  const times = [[4,'09:30','10:00'],[3,'10:00','10:30'],[1,'10:30','11:00'],[4,'11:30','12:00'],[4,'13:00','13:30'],[4,'13:30','14:00'],[3,'14:00','14:30'],[9,'14:30','15:00'],[4,'15:00','15:30']].flatMap(([count, order, receipt]) => Array.from({length: count}, () => [order,receipt]));
  assert.deepEqual(boardEntries.map(e => [e.displayName,e.orderDeadline,e.receiptDeadline]), names.map((name,i) => [name,...times[i]]));
  assert.equal(boardEntries.find(e => e.displayName.includes('와이씨비')).channel, '코리아케어서프라이');
  assert.equal(uploadTargetProblem({channel:'코리아케어서프라이'},'직배(와이씨비).xlsx'), null);
  assert.match(uploadTargetProblem({channel:'보필'},'직배(와이씨비).xlsx'), /다른 업체/);
  assert.equal(boardEntries.find(e => e.displayName === '사과나무').channel, '사과나무코퍼레이션');
  assert.deepEqual(itemRounds.filter(r => r.channel === '안앤락').map(r => [r.group,r.scheduleKey]), [[3,'안앤락|11:30'],[4,'안앤락|14:30'],[5,'안앤락|14:30'],[6,'안앤락|14:30']]);
});

test('신규 방식 미정 5개 업체는 예약·센터 작업·수동 완료를 모두 차단한다', () => {
  const channels = ['해올','남양금속','코지케어','사과나무코퍼레이션','영화의료기'];
  assert.deepEqual(deliverySchedule.filter(e => e.method === '미정').map(e => e.channel), channels);
  for (const channel of channels) {
    assert.equal(vendorAction(channel), null);
    assert.equal(nextPreparation(channel), null);
    assert.equal(supplierChannel(channel), null);
    assert.equal(centerDeadline(channel).alert, false);
    assert.throws(() => createCenterOnlyJob({}, 'new', channel, '2026-12-16T00:00:00Z'), /미정/);
    assert.throws(() => manualDonePatch({ sourceSystem:channel,status:'READY' }), /완료 표시할 수 없습니다/);
    const root = {};
    createJobWithCenters(root,'new',{sourceSystem:channel,status:'READY',rows:[]},'2026-12-16T00:00:00Z');
    assert.equal(root.jobs.new.rows.length,0);
  }
});

test('보필 예약 경계를 갱신하고 이전 예약은 재예약하도록 보류한다', () => {
  assert.equal(nextPreparation('보필',new Date('2026-12-16T09:00:00+09:00')).runAt,'2026-12-16T00:30:00.000Z');
  assert.match(reservationProblem({sourceSystem:'보필',scheduledPreparation:{channel:'보필',method:'B2B몰',runAt:'2026-12-16T00:00:00.000Z',receiptDeadlineAt:'2026-12-16T00:30:00.000Z'}}), /다시 예약/);
  for (const [oldKey,newKey] of [['보필|09:00','보필|09:30'],['안앤락|13:00','안앤락|14:30'],['안앤락|13:30','안앤락|14:30']])
    assert.equal(entryForJob({scheduleKey:oldKey}).key,newKey);
});

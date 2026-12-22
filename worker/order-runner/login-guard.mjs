import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const LOGIN_REASONS = Object.freeze({
  server_rejected: '보필몰에서 로그인을 거절했습니다.',
  stop_signal: '계정 잠금·실패 횟수 안내 또는 추가 인증 요구가 감지되었습니다.',
  protocol_changed: '로그인 화면이나 응답 형식이 달라 성공을 확인할 수 없습니다.',
  verification_failed: '로그인 뒤 인증 성공을 확인할 수 없습니다.',
  uncertain: '로그인 처리 결과를 확인할 수 없어 자동 주문을 멈췄습니다.',
});
export function stopRecord(reason = 'uncertain') {
  return { id: randomUUID(), paused: true, at: new Date().toISOString(), reason: Object.hasOwn(LOGIN_REASONS, reason) ? reason : 'uncertain' };
}
export function createLoginGuard({ database, queuePath, file }) {
  const path = [...queuePath.split('/').slice(0, -1), 'login-guard'].join('/');
  let latched = null;
  const save = value => { writeFileSync(file + '.tmp', JSON.stringify(value)); renameSync(file + '.tmp', file); };
  const local = () => {
    if (latched) return latched;
    try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null; }
    catch { return latched = stopRecord(); }
  };
  return {
    trip(reason) {
      latched = stopRecord(reason);
      try { save(latched); } catch { /* 저장 실패도 이 프로세스의 정지를 해제하지 않는다. */ }
    },
    async blocked() {
      let own = local();
      if (own && (!own.id || !own.at)) own = latched = stopRecord();
      let remote;
      try { remote = (await database.ref(path).get()).val(); }
      catch { return true; } // 원격 정지를 확인할 수 없으면 로그인하지 않는다.
      const stop = own || (remote?.paused ? remote : null);
      if (!stop) return false;
      latched = stop;
      let saved = true;
      try { save(stop); } catch { saved = false; }
      try {
        const result = await database.ref(path).transaction(current => {
          // 양쪽 정지가 다르면 로컬의 미해제 정지를 알린다. 오래된 재개는 새 정지를 풀 수 없다.
          if (current?.paused && current.id !== stop.id) return { ...stop, paused: true, ...(current.history ? { history: current.history } : {}) };
          if (saved && current?.id === stop.id && current.resumeRequest?.stopId === stop.id &&
              typeof current.resumeRequest.by === 'string' && current.resumeRequest.by && current.resumeRequest.at) {
            return { ...current, paused: false, resumedAt: new Date().toISOString(),
              history: { ...(current.history || {}), [stop.id]: { ...current.resumeRequest, stopAt: stop.at, reason: stop.reason } } };
          }
          return { ...stop, paused: true, ...(current?.history ? { history: current.history } : {}) };
        }, undefined, false);
        const value = result.snapshot.val();
        if (result.committed && value?.id === stop.id && value.paused === false) {
          // 원격 저장 성공 뒤 로컬 삭제. 삭제 실패 시 재개하지 않는다.
          unlinkSync(file); latched = null; return false;
        }
      } catch { /* 메모리·디스크 정지를 유지한다. */ }
      return true;
    },
  };
}

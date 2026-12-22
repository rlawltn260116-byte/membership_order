import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createLoginGuard } from './login-guard.mjs';
import { createDispatcher, LOGIN_GUARD_RECHECK_MS } from './local-daemon.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'login-guard-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let state = null, fail = false;
  const database = { ref: () => ({ get: async () => { if (fail) throw Error(); return { val: () => state }; },
    transaction: async fn => { if (fail) throw Error(); const next = fn(state); const committed = next !== undefined; if (committed) state = next; return { committed, snapshot: { val: () => state } }; } }) };
  const file = join(dir, 'stop.json');
  const options = { database, queuePath: 'order-ops/jobs', file };
  return { options, file, state: () => state, request: id => { state.resumeRequest = { stopId: id, by: '모의운영자', at: '2026-12-22T00:00:00Z' }; }, fail: value => { fail = value; } };
}
test('모든 고정 오류 사유의 정지·PC와 Firebase 저장·재시작 유지', async t => {
  const f = fixture(t);
  for (const reason of ['server_rejected', 'stop_signal', 'protocol_changed', 'verification_failed', 'uncertain']) {
    const guard = createLoginGuard(f.options); guard.trip(reason);
    assert.equal(await guard.blocked(), true);
    assert.equal(f.state().reason, reason); assert.equal(JSON.parse(readFileSync(f.file)).id, f.state().id);
    assert.equal(await createLoginGuard(f.options).blocked(), true);
  }
});
test('재개 1회·오래된 요청 무시·감사 이력 보존·원격 정지도 PC에 복구', async t => {
  const f = fixture(t), guard = createLoginGuard(f.options);
  guard.trip('server_rejected'); await guard.blocked(); const first = f.state().id;
  f.request(first); assert.equal(await guard.blocked(), false); assert.equal(existsSync(f.file), false);
  assert.equal(await guard.blocked(), false); assert.equal(f.state().history[first].by, '모의운영자');
  guard.trip('verification_failed'); await guard.blocked(); const second = f.state().id; assert.notEqual(first, second);
  f.request(first); assert.equal(await guard.blocked(), true);
  assert.equal(f.state().paused, true); assert.equal(f.state().history[first].by, '모의운영자');
  rmSync(f.file); assert.equal(await createLoginGuard(f.options).blocked(), true); assert.equal(existsSync(f.file), true);
  f.request(second); assert.equal(await guard.blocked(), false);
});
test('Firebase 실패 뒤 로컬 정지·저장 양쪽 실패에도 프로세스 정지', async t => {
  const f = fixture(t), guard = createLoginGuard(f.options); f.fail(true);
  guard.trip('stop_signal'); assert.equal(await guard.blocked(), true);
  assert.equal(await createLoginGuard(f.options).blocked(), true);
  const memory = createLoginGuard({ ...f.options, file: join(f.file, '없는폴더', 'stop') });
  memory.trip('stop_signal'); assert.equal(await memory.blocked(), true);
  f.fail(false); assert.equal(await memory.blocked(), true); assert.equal(f.state().paused, true);
});
test('멈춘 동안 대기 작업 보존·로그인 워커 0회·새 비밀번호 작업마다 다시 읽기', async t => {
  const f = fixture(t), guard = createLoginGuard(f.options), children = [], passwords = [];
  const journal = { data: { seen: {}, active: null }, save() {} }; let password = '모의이전값', clock = 0;
  const dispatcher = createDispatcher({ database: f.options.database, env: {}, journal, log() {}, loginGuard: guard, now: () => clock,
    recover: async () => false, refreshEnvironment: () => ({ BOFEEL_LOGIN_PASSWORD: password }),
    spawnWorker(cmd, args, options) { passwords.push(options.env.BOFEEL_LOGIN_PASSWORD); const child = new EventEmitter(); children.push(child); return child; } });
  dispatcher.update('a', { status: 'SUBMIT_QUEUED', rows: [{ sourceSystem: '보필' }] });
  guard.trip('server_rejected'); await dispatcher.drain(); assert.equal(children.length, 0); assert.deepEqual(journal.data.seen, {});
  f.request(f.state().id); password = '모의새값'; clock += LOGIN_GUARD_RECHECK_MS; const run = dispatcher.drain();
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(passwords, ['모의새값']);
  children[0].emit('message', { type: 'LOGIN_STOP', reason: 'server_rejected' }); children[0].emit('close', 0); await run;
  dispatcher.update('b', { status: 'QUEUED', rows: [{ sourceSystem: '보필' }] }); await dispatcher.drain(); assert.equal(children.length, 1);
  assert.equal(journal.data.seen.b, undefined);
});
test('할 일이 없거나 멈춘 동안에는 간격을 두고 확인하고, 새 작업은 시작 직전에 항상 확인', async () => {
  let clock = 0, checks = 0, blocked = false; const children = [];
  const journal = { data: { seen: {}, active: null }, save() {} };
  const dispatcher = createDispatcher({ database: {}, env: {}, journal, log() {}, now: () => clock, recover: async () => false,
    loginGuard: { trip() {}, blocked: async () => { checks++; return blocked; } },
    spawnWorker() { const child = new EventEmitter(); children.push(child); setImmediate(() => child.emit('close', 0)); return child; } });
  for (let i = 0; i < 10; i++) { await dispatcher.drain(); clock += 1000; }
  assert.equal(checks, 1); // 시작 직후 한 번
  await dispatcher.drain(); assert.equal(checks, 2); // 10초 뒤 다시
  dispatcher.update('a', { status: 'QUEUED', rows: [{ sourceSystem: '보필' }] });
  blocked = true; await dispatcher.drain(); // 간격 안이어도 새 작업은 즉시 확인
  assert.equal(checks, 3); assert.equal(children.length, 0); assert.deepEqual(journal.data.seen, {});
  for (let i = 0; i < 9; i++) { clock += 1000; await dispatcher.drain(); }
  assert.equal(checks, 3); assert.equal(children.length, 0); // 멈춘 동안에는 재확인 전까지 계속 멈춤
  blocked = false; clock += 1000; await dispatcher.drain();
  assert.equal(children.length, 1); // 다시 켜면 다음 확인에서 대기 작업 실행
});

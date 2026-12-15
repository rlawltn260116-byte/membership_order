import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authenticatedRequest } from './firebase-rest.mjs';

const base = 'https://demo.invalid';
test('비로그인 요청은 네트워크를 호출하지 않는다', async () => {
  await assert.rejects(authenticatedRequest(base, 'order-ops/jobs', {}, () => null, () => assert.fail()), /로그인/);
});
test('조회·다중 경로 갱신·ETag 조회와 조건부 저장 모두 최신 토큰을 사용한다', async () => {
  let issued = 0;
  const user = { getIdToken: async () => `mock-${++issued}` };
  for (const init of [{}, { method: 'PATCH', body: '{}' }, { headers: { 'X-Firebase-ETag': 'true' } }, { method: 'PUT', headers: { 'If-Match': 'mock-etag' }, body: '{}' }]) {
    await authenticatedRequest(base, 'order-ops', init, () => user, async (url, options) => {
      assert.equal(new URL(url).searchParams.get('auth'), `mock-${issued}`);
      assert.equal(options.method, init.method);
      assert.deepEqual(options.headers, init.headers);
      assert.equal(options.body, init.body);
      assert.equal(options.cache, 'no-store');
      return new Response('{}');
    });
  }
  assert.equal(issued, 4);
});
test('토큰 발급 중 계정 전환은 전송을 차단한다', async () => {
  let current;
  const user = { getIdToken: async () => { current = null; return 'mock'; } };
  current = user;
  await assert.rejects(authenticatedRequest(base, 'order-ops', {}, () => current, () => assert.fail()), /계정이 변경/);
});
test('응답 전 로그아웃은 이전 계정의 데이터 전달을 차단한다', async () => {
  let current;
  current = { getIdToken: async () => 'mock' };
  await assert.rejects(authenticatedRequest(base, 'order-ops', {}, () => current, async () => { current = null; return new Response('{}'); }), /계정이 변경/);
});
test('쓰기 응답 중 계정 전환은 저장 결과 확인을 안내한다', async () => {
  let current = { getIdToken: async () => 'mock' };
  await assert.rejects(authenticatedRequest(base, 'order-ops', { method: 'PUT' }, () => current, async () => { current = null; return new Response('{}'); }), /저장됐을 수 있으므로/);
});
test('권한 거부와 네트워크 실패 메시지에 토큰 URL을 노출하지 않는다', async () => {
  const user = { getIdToken: async () => 'mock-private-token' };
  for (const status of [401, 403]) {
    await assert.rejects(authenticatedRequest(base, 'order-ops', {}, () => user, async () => new Response('{}', { status })), /접근 권한/);
  }
  await assert.rejects(authenticatedRequest(base, 'order-ops', {}, () => user, async url => { throw new Error(url); }), error => !error.message.includes('mock-private-token'));
});

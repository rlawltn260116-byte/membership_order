import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { ref, get, set, update, query, orderByChild, equalTo } from 'firebase/database';

test('실제 RTDB 규칙: 익명·미허용 차단, 허용 사용자와 서비스 계정 경로 보존', async () => {
  if (process.env.FIREBASE_DATABASE_EMULATOR_HOST !== '127.0.0.1:9000') throw new Error('로컬 에뮬레이터에서만 실행합니다.');
  const env = await initializeTestEnvironment({ projectId: 'demo-membership-lock', database: {
    host: '127.0.0.1', port: 9000, rules: readFileSync('database.rules.json', 'utf8'),
  } });
  try {
    await env.withSecurityRulesDisabled(async context => {
      await set(ref(context.database()), { 'order-ops-admins': { approved: true, disabled: false, stringValue: 'true', numericValue: 1 }, 'order-ops': { jobs: { mock: { status: 'HOLD' } } } });
    });
    const anonymous = env.unauthenticatedContext().database();
    const stranger = env.authenticatedContext('stranger').database();
    const disabled = env.authenticatedContext('disabled').database();
    const approved = env.authenticatedContext('approved').database();
    for (const db of [anonymous, stranger, disabled, env.authenticatedContext('stringValue').database(), env.authenticatedContext('numericValue').database()]) {
      await assertFails(get(ref(db, 'order-ops')));
      await assertFails(get(ref(db, 'order-ops/jobs/mock')));
      await assertFails(set(ref(db, 'order-ops/jobs/forged'), { status: 'HOLD' }));
      await assertFails(update(ref(db), { 'order-ops/jobs/forged': { status: 'HOLD' } }));
    }
    await assertSucceeds(get(ref(stranger, 'order-ops-admins/stranger')));
    await assertSucceeds(get(ref(approved, 'order-ops-admins/approved')));
    for (const db of [anonymous, stranger, approved]) {
      await assertFails(get(ref(db)));
      await assertFails(get(ref(db, 'order-ops-admins')));
      await assertFails(get(ref(db, 'order-ops-admins/someone-else')));
      await assertFails(set(ref(db, 'order-ops-admins/stranger'), true));
      await assertFails(update(ref(db), { 'order-ops-admins/stranger': true, 'order-ops/jobs/forged': {} }));
    }
    await assertSucceeds(get(ref(approved, 'order-ops')));
    await assertSucceeds(get(query(ref(approved, 'order-ops/jobs'), orderByChild('status'), equalTo('HOLD'))));
    await assertSucceeds(update(ref(approved, 'order-ops'), { 'jobs/mock/status': 'HOLD', 'center-queue/mock': { status: 'HOLD' } }));
    await assertSucceeds(set(ref(approved, 'order-ops'), { jobs: { mock: { status: 'HOLD' } } }));
    await env.withSecurityRulesDisabled(async context => {
      // Admin SDK와 같은 특권 경로는 잠금 후에도 허용 목록과 큐를 갱신할 수 있다.
      await set(ref(context.database(), 'order-ops-admins/approved'), null);
      await set(ref(context.database(), 'order-ops/jobs/worker'), { status: 'HOLD' });
    });
    await assertFails(get(ref(approved, 'order-ops')));
    await assertFails(set(ref(approved, 'order-ops/jobs/after-revoke'), {}));
  } finally { await env.cleanup(); }
});

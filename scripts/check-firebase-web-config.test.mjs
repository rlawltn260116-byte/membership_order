import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFirebaseWebConfig } from './check-firebase-web-config.mjs';

test('Firebase 설정 누락·공백·잘못된 도메인은 배포 빌드 전에 차단한다', () => {
  for (const env of [{}, { NEXT_PUBLIC_FIREBASE_API_KEY: 'mock' }, { NEXT_PUBLIC_FIREBASE_API_KEY: ' ', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'demo.invalid' }, { NEXT_PUBLIC_FIREBASE_API_KEY: 'mock', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'https://demo.invalid/path' }]) {
    assert.throws(() => checkFirebaseWebConfig(env));
  }
  assert.doesNotThrow(() => checkFirebaseWebConfig({ NEXT_PUBLIC_FIREBASE_API_KEY: 'mock', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'demo.invalid' }));
});

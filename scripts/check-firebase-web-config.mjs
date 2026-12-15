import { pathToFileURL } from 'node:url';

export function checkFirebaseWebConfig(env) {
  if (!env.NEXT_PUBLIC_FIREBASE_API_KEY?.trim() || !env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN?.trim()) {
    throw new Error('Firebase 로그인 설정 두 개가 필요합니다. 이전 배포를 유지합니다.');
  }
  if (!/^[a-z0-9.-]+$/i.test(env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN.trim())) {
    throw new Error('Firebase Auth 도메인은 프로토콜·경로 없는 호스트여야 합니다.');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkFirebaseWebConfig(process.env);
  console.log('Firebase 로그인 빌드 설정 확인 완료');
}

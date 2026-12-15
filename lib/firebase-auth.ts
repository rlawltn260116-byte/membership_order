import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged, type User } from 'firebase/auth';
import { authenticatedRequest } from './firebase-rest.mjs';

export const databaseUrl = 'https://membership-7aef2-default-rtdb.firebaseio.com';

function auth() {
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY?.trim();
  const authDomain = process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN?.trim();
  if (!apiKey || !authDomain) throw new Error('Firebase 로그인 설정이 없습니다. 관리자에게 문의해 주세요.');
  const app = getApps().length ? getApp() : initializeApp({ apiKey, authDomain, databaseURL: databaseUrl });
  return getAuth(app);
}

export function observeUser(next: (user: User | null) => void) {
  return onAuthStateChanged(auth(), next);
}
export async function login() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  await signInWithPopup(auth(), provider);
}
export async function logout() { await signOut(auth()); }

export async function databaseRequest(path: string, init?: RequestInit) {
  const instance = auth();
  return authenticatedRequest(databaseUrl, path, init, () => instance.currentUser);
}

export async function allowedUser(user: User) {
  const response = await databaseRequest(`order-ops-admins/${encodeURIComponent(user.uid)}`);
  if (!response.ok) throw new Error('허용 계정을 확인할 수 없습니다.');
  return await response.json() === true;
}

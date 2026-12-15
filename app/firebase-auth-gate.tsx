"use client";

import { useEffect, useState, type ReactNode } from 'react';
import { allowedUser, login, logout, observeUser } from '@/lib/firebase-auth';
import { Button } from '@/components/ui/button';

export default function FirebaseAuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<'loading' | 'signed-out' | 'allowed' | 'denied' | 'error'>('loading');
  const [uid, setUid] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true, generation = 0;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = observeUser(async user => {
        const current = ++generation;
        setState('loading');
        setUid(user?.uid ?? '');
        if (!user) { setState('signed-out'); return; }
        try {
          const allowed = await allowedUser(user);
          if (active && generation === current) setState(allowed ? 'allowed' : 'denied');
        } catch {
          if (active && generation === current) {
            setMessage('접근 권한을 확인할 수 없습니다. 관리자에게 확인하거나 다시 로그인해 주세요.');
            setState('error');
          }
        }
      });
    } catch (error) {
      queueMicrotask(() => {
        if (!active) return;
        setMessage(error instanceof Error ? error.message : '로그인을 시작할 수 없습니다.');
        setState('error');
      });
    }
    return () => { active = false; generation++; unsubscribe?.(); };
  }, []);
  async function act(action: () => Promise<void>) {
    setBusy(true); setMessage('');
    try { await action(); }
    catch { setMessage('로그인을 완료하지 못했습니다. 팝업 차단과 계정 설정을 확인해 주세요.'); }
    finally { setBusy(false); }
  }
  if (state === 'allowed') return <div key={uid}>
    <div className="flex justify-end gap-3 px-4 py-2 text-sm"><span>허용된 계정으로 로그인됨</span><Button size="sm" variant="outline" disabled={busy} onClick={() => void act(logout)}>로그아웃</Button></div>
    {children}
    {message && <p role="alert">{message}</p>}
  </div>;
  return <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-4 p-6">
    <h1 className="text-xl font-semibold">직배 주문 운영 로그인</h1>
    <p>{state === 'loading' ? '로그인 상태를 확인하고 있습니다.' : state === 'denied' ? '이 계정은 운영 접근이 허용되지 않았습니다. 관리자에게 권한을 요청해 주세요.' : '관리자가 허용한 Google 계정으로 로그인해 주세요.'}</p>
    {message && <p role="alert">{message}</p>}
    {state !== 'loading' && <><Button disabled={busy} onClick={() => void act(login)}>Google 로그인 · 계정 변경</Button><Button variant="outline" disabled={busy} onClick={() => void act(logout)}>로그아웃</Button></>}
  </main>;
}

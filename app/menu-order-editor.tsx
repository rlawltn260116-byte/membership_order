"use client";
import { useState } from 'react';
import { mergeMenuOrder } from '../worker/order-runner/schedule-settings.mjs';
import { saveMenuOrder } from '../lib/firebase-schedule';
import { Button } from '@/components/ui/button';
export type MenuOrder = { sections: string[]; groups: string[] };
export default function MenuOrderEditor({ sections, groups, order, onSaved }: { sections: {id: string; label: string}[]; groups: {title: string}[]; order: MenuOrder; onSaved: (order: MenuOrder) => void }) {
  const [draft, setDraft] = useState<MenuOrder | null>(null);
  const [drag, setDrag] = useState<{kind: keyof MenuOrder; id: string} | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const defaults = { sections: sections.map(row => row.id), groups: groups.map(row => row.title) };
  function move(kind: keyof MenuOrder, from: number, to: number) {
    if (!draft || to < 0 || to >= draft[kind].length) return;
    const rows = [...draft[kind]]; rows.splice(to, 0, rows.splice(from, 1)[0]); setDraft({ ...draft, [kind]: rows });
  }
  if (!draft) return <Button size="sm" variant="ghost" className="mb-1 text-xs text-slate-600" onClick={() => { setError(''); setDraft({ sections: mergeMenuOrder(order.sections, defaults.sections), groups: mergeMenuOrder(order.groups, defaults.groups) }); }}>메뉴 순서 편집</Button>;
  return <div className="rounded-lg border bg-white p-3 text-sm"><p className="font-bold">메뉴 순서 편집</p><p className="my-2 text-xs">끌어서 옮기거나 ↑↓ 버튼으로 바꾸세요. 내 계정에만 적용됩니다.</p>{(['sections', 'groups'] as const).map(kind => <div key={kind}><p className="my-2 font-bold">{kind === 'sections' ? '위쪽 메뉴' : '주문 채널 묶음'}</p>{draft[kind].map((id, index) => <div key={id} draggable onDragStart={() => setDrag({kind, id})} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); if (drag?.kind === kind) move(kind, draft[kind].indexOf(drag.id), index); setDrag(null); }} className="my-1 flex items-center gap-1 rounded border p-2"><span className="min-w-0 flex-1">{kind === 'sections' ? sections.find(row => row.id === id)?.label : id}</span><button type="button" aria-label={`${kind === 'sections' ? sections.find(row => row.id === id)?.label : id} 위로`} disabled={index === 0} onClick={() => move(kind,index,index-1)} className="rounded border px-2 py-1 disabled:opacity-30">↑</button><button type="button" aria-label={`${kind === 'sections' ? sections.find(row => row.id === id)?.label : id} 아래로`} disabled={index === draft[kind].length-1} onClick={() => move(kind,index,index+1)} className="rounded border px-2 py-1 disabled:opacity-30">↓</button></div>)}</div>)}{error && <p role="alert">{error}</p>}<div className="mt-3 flex flex-wrap gap-2"><Button disabled={busy} onClick={async () => { setBusy(true); try { await saveMenuOrder(draft); onSaved(draft); setDraft(null); } catch { setError('메뉴 순서를 저장하지 못했습니다. 다시 시도해 주세요.'); } finally { setBusy(false); } }}>저장</Button><Button disabled={busy} variant="outline" onClick={() => setDraft(null)}>취소</Button><Button disabled={busy} variant="outline" onClick={() => setDraft(defaults)}>기본 순서로</Button></div></div>;
}

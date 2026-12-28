"use client";
import { useState } from 'react';
import { METHODS, defaultSchedule, validateEntries, type ScheduleEntry, type ScheduleSettings } from '../worker/order-runner/schedule-settings.mjs';
import { itemRounds } from '../worker/order-runner/item-rounds.mjs';
import { normalizeChannelName } from '../worker/order-runner/schedule.mjs';
import { entryForJob } from '../worker/order-runner/vendor-board.mjs';
import { saveScheduleSettings } from '../lib/firebase-schedule';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const fields = [['vendor', '업체명'], ['displayName', '표시 이름'], ['round', '회차'], ['orderDeadline', '발주마감'], ['receiptDeadline', '접수마감'], ['url', '사이트 주소'], ['statementChannel', '명세서 수신 경로'], ['note', '메모']] as const;
export default function ScheduleSettingsPage({ settings, jobs, onSaved, reload, unavailable }: { settings: ScheduleSettings; jobs: {scheduleKey?: string | null; createdAt?: string}[]; onSaved: (settings: ScheduleSettings) => void; reload: () => void; unavailable: boolean }) {
  const [draft, setDraft] = useState<ScheduleEntry | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [baseVersion, setBaseVersion] = useState(settings.version);
  const [showHidden, setShowHidden] = useState(false);
  const [orderDraft, setOrderDraft] = useState<ScheduleEntry[] | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const rows = (orderDraft || settings.entries).filter(row => Boolean(row.hidden) === showHidden).slice().sort((a,b) => (a.orderDeadline || '99:99').localeCompare(b.orderDeadline || '99:99'));
  const blocked = busy || unavailable || Boolean(orderDraft);
  function move(fromId: string, toId: string) {
    if (!orderDraft || busy) return;
    const from = orderDraft.findIndex(row => row.id === fromId), to = orderDraft.findIndex(row => row.id === toId);
    if (from < 0 || to < 0 || from === to) return;
    if ((orderDraft[from].orderDeadline || '') !== (orderDraft[to].orderDeadline || '')) { setError('다른 시각으로 옮기려면 발주마감 시각을 수정해 주세요.'); return; }
    const next = [...orderDraft]; next.splice(to, 0, next.splice(from, 1)[0]); setOrderDraft(next); setError('');
  }
  async function save(entries: ScheduleEntry[], summary: string, version = settings.version) {
    setError(''); setBusy(true);
    try { validateEntries(entries); onSaved(await saveScheduleSettings(version, entries, summary)); setDraft(null); setOrderDraft(null); setDrag(null); }
    catch (error) { setError(error instanceof Error ? error.message : '저장에 실패했습니다.'); }
    finally { setBusy(false); }
  }
  function edit(entry: ScheduleEntry) { setError(''); setBaseVersion(settings.version); setDraft({ ...entry }); }
  function hide(entry: ScheduleEntry) {
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0,10);
    const attached = jobs.some(job => entryForJob(job)?.key === entry.id && job.createdAt && Number.isFinite(Date.parse(job.createdAt)) && new Date(Date.parse(job.createdAt) + 9 * 3600000).toISOString().slice(0,10) === today);
    const linked = itemRounds.some(round => round.scheduleKey === entry.id);
    if (window.confirm(`${entry.displayName} 회차를 삭제할까요?${attached ? '\n오늘 발주서가 연결되어 있습니다.' : ''}${linked ? '\n품목 회차가 연결되어 있습니다.' : ''}\n지난 작업은 그대로 남고, “삭제한 회차 보기”에서 되돌릴 수 있습니다.`)) void save(settings.entries.map(row => row.id === entry.id ? { ...row, hidden: true } : row), '회차 삭제');
  }
  return <section className="min-w-0 rounded-xl border bg-white p-4">
    <h2 className="text-xl font-bold">직배 발주 시간표</h2>
    <p className="my-3 text-sm text-slate-600">마감 미정은 두 시각을 모두 비워 두세요. 비밀번호·계정·연락처는 적지 마세요. 저장하면 모든 담당자에게 적용됩니다.</p>
    <div className="flex flex-wrap gap-2"><Button disabled={blocked || showHidden} variant="outline" onClick={() => { setError(''); setBaseVersion(settings.version); setOrderDraft(settings.entries.map(row => ({ ...row }))); }}>순서 변경</Button><Button disabled={blocked} onClick={() => edit({ id: `round-${crypto.randomUUID()}`, vendor: '', displayName: '', method: '미정' })}>회차 추가</Button><Button disabled={busy || Boolean(orderDraft)} variant="outline" onClick={reload}>다시 불러오기</Button><Button disabled={busy || Boolean(orderDraft)} variant="outline" onClick={() => setShowHidden(!showHidden)}>{showHidden ? '현재 회차 보기' : '삭제한 회차 보기'}</Button><Button disabled={blocked} variant="outline" onClick={() => { if (window.confirm('기본 시간표로 되돌릴까요? 수정한 내용은 기본값으로 바뀌고, 추가한 회차는 “삭제한 회차 보기”로 옮깁니다.')) void save(defaultSchedule(), '기본 시간표로 되돌림'); }}>기본 시간표로 되돌리기</Button></div>
    {orderDraft && <div className="sticky top-2 z-20 mt-3 rounded-lg border bg-white p-3 text-sm shadow-md"><p className="font-bold">시간표 순서 변경</p><p className="my-2 text-xs">끌어서 옮기거나 ↑↓ 버튼으로 바꾸세요. 같은 발주마감 시각 안에서만 옮길 수 있습니다. 저장하면 모든 담당자에게 적용됩니다.</p>{error && <p role="alert" className="my-2 text-red-700">{error}</p>}<div className="flex gap-2"><Button disabled={busy || unavailable} onClick={() => void save(orderDraft, '순서 변경', baseVersion)}>저장</Button><Button disabled={busy} variant="outline" onClick={() => { setOrderDraft(null); setDrag(null); setError(''); }}>취소</Button></div></div>}
    {error && !draft && !orderDraft && <p role="alert" className="my-3 text-red-700">{error}</p>}
    <Dialog open={Boolean(draft)} onOpenChange={open => { if (!open && !busy) { setDraft(null); setError(''); } }}><DialogContent className="max-h-[90vh] overflow-y-auto bg-white sm:max-w-xl"><DialogHeader><DialogTitle>{settings.entries.some(row => row.id === draft?.id) ? '회차 수정' : '회차 추가'}</DialogTitle><DialogDescription>저장하면 모든 담당자에게 적용됩니다. 비밀번호·계정·연락처는 적지 마세요.</DialogDescription></DialogHeader>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {draft && <form className="grid gap-3 sm:grid-cols-2" onSubmit={event => { event.preventDefault(); const entry = { ...draft, vendor: draft.vendor.trim(), appChannel: draft.appChannel || normalizeChannelName(draft.vendor), orderDeadline: draft.orderDeadline || null, receiptDeadline: draft.receiptDeadline || null }; void save(settings.entries.some(row => row.id === draft.id) ? settings.entries.map(row => row.id === draft.id ? entry : row) : [...settings.entries, entry], '회차 추가·수정', baseVersion); }}>
      {fields.map(([field, label]) => <label key={field} className="text-sm">{label}<input className="mt-1 block w-full rounded-lg border bg-white p-2" required={field === 'vendor' || field === 'displayName'} type={field.includes('Deadline') ? 'time' : field === 'url' ? 'url' : 'text'} maxLength={500} value={draft[field] || ''} onChange={event => setDraft({ ...draft, [field]: event.target.value })} /></label>)}
      <label className="text-sm">발주 방식<select className="mt-1 block w-full rounded-lg border bg-white p-2" value={draft.method} onChange={event => setDraft({ ...draft, method: event.target.value })}>{METHODS.map(method => <option key={method}>{method}</option>)}</select></label>
      <div className="flex items-end gap-2"><Button disabled={blocked} type="submit">저장</Button><Button type="button" variant="outline" onClick={() => { setDraft(null); setError(''); }}>취소</Button></div>
    </form>}</DialogContent></Dialog>
    <div className="mt-4 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>{['업체 / 회차', '발주마감', '접수마감', '발주 방식', '명세서 수신', '관리'].map(label => <th className="whitespace-nowrap border-b p-3" key={label}>{label}</th>)}</tr></thead><tbody>{rows.map((entry, index) => <tr key={entry.id} draggable={Boolean(orderDraft) && !busy} onDragStart={event => { setDrag(entry.id); event.dataTransfer.setData('text/plain', entry.id); event.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => setDrag(null)} onDragOver={event => { if (orderDraft && !busy) event.preventDefault(); }} onDrop={event => { event.preventDefault(); if (drag) move(drag, entry.id); setDrag(null); }} className={orderDraft ? 'cursor-move' : undefined}><td className={`border-b p-3 ${orderDraft ? 'sticky left-0 z-10 min-w-32 bg-white' : 'min-w-40'}`}>{entry.displayName}<span className="block text-xs text-slate-500">{entry.vendor} {entry.round}</span></td><td className="border-b p-3">{entry.orderDeadline || '미정'}</td><td className="border-b p-3">{entry.receiptDeadline || '미정'}</td><td className="border-b p-3">{entry.method}</td><td className="border-b p-3">{entry.statementChannel || '미정'}</td><td className="border-b p-3"><div className="flex gap-2">{orderDraft ? <>{([-1, 1] as const).map(direction => <button key={direction} type="button" aria-label={`${entry.vendor} ${entry.displayName} ${direction === -1 ? '위로' : '아래로'}`} disabled={busy || !rows[index + direction] || (rows[index + direction].orderDeadline || '') !== (entry.orderDeadline || '')} onClick={() => move(entry.id, rows[index + direction].id)} className="min-h-10 min-w-10 rounded border px-2 py-1 disabled:opacity-30">{direction === -1 ? '↑' : '↓'}</button>)}</> : entry.hidden ? <Button disabled={blocked} onClick={() => void save(settings.entries.map(row => row.id === entry.id ? { ...row, hidden: false } : row), '회차 되돌리기')}>되돌리기</Button> : <><Button disabled={blocked} variant="outline" onClick={() => edit(entry)}>수정</Button><Button disabled={blocked} variant="outline" onClick={() => hide(entry)}>삭제</Button></>}</div></td></tr>)}</tbody></table></div>
    <h3 className="mb-2 mt-5 font-bold">최근 변경 이력</h3>{!settings.history?.length && <p className="text-xs text-slate-600">아직 바꾼 내용이 없습니다. 기본 시간표를 쓰고 있습니다.</p>}{[...(settings.history || [])].reverse().map(record => <p className="break-all text-xs text-slate-600" key={record.at}>{new Date(record.at).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short' })} · {record.byName || record.by} · {record.summary} · {record.changed.join(', ').replaceAll(`${record.summary}: `, '')}</p>)}
  </section>;
}

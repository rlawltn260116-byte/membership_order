"use client";
import { deliverySchedule } from "../worker/order-runner/schedule.mjs";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";

type Draft = {
  id?: string; filename: string; vendor?: string; round?: string; date?: string;
  to?: string; testTo?: string; provider?: string; method?: string;
  subject?: string; body?: string; rowCount?: number; warning?: string; error?: string;
  needsSheet?: boolean; selectedSheet?: string; sheets?: {name: string; state: string; rows: number; headers: string[]}[];
  auto?: {status?: string; mode?: string; error?: string; skipped?: string};
};
type History = {id: string; at: string; status: string; mode: string; provider: string; trigger?: string};
const endpoint = "http://127.0.0.1:4319";
const providerLabel = (provider?: string) => provider === "outlook" ? "회사 Outlook" : provider === "gmail" ? "Gmail(외부메일)" : provider || "경로 미확인";
const modeLabel = (mode?: string) => mode === "test" ? "시험 주소 발송" : mode === "dry-run" ? "모의 발송" : mode || "";

export default function ImsMailPage() {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [reviewed, setReviewed] = useState<Record<string, boolean>>({});
  const [results, setResults] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<History[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [autoSend, setAutoSend] = useState(true);
  const originals = useRef<Map<string, File>>(new Map());

  async function request<T>(route: string, data?: unknown): Promise<T> {
    let response;
    try {response = await fetch(`${endpoint}${route}`, data === undefined ? {cache:"no-store"} : {
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data),cache:"no-store"
    });} catch {throw new Error("로컬 시험 메일 서버에 연결할 수 없습니다. 실행 상태와 브라우저의 로컬 네트워크 접근을 확인하세요.");}
    const result: unknown = await response.json();
    if(!response.ok) throw new Error(typeof result === "object" && result && "error" in result ? String(result.error) : "처리할 수 없습니다.");
    return result as T;
  }
  async function upload(files: File[], sheet?: string) {
    setBusy(true); setNotice("");
    try {
      if(!sheet) {originals.current.clear(); setReviewed({}); setResults({}); setDrafts([]);}
      const payload=[];
      for(const file of files) {
        if(file.size > 700000) throw new Error("파일은 700KB 이하여야 합니다.");
        originals.current.set(file.name,file);
        const bytes=new Uint8Array(await file.arrayBuffer());
        let binary=""; for(const byte of bytes) binary+=String.fromCharCode(byte);
        payload.push({filename:file.name,base64:btoa(binary),selectedSheet:sheet});
      }
      // 시트 재선택은 같은 묶음의 중복 경고를 다시 계산할 수 없어 자동 발송을 요청하지 않는다.
      const next = await request<Draft[]>("/drafts",{files:payload,autoSend:autoSend && !sheet});
      setDrafts(previous=>sheet ? previous.map(d=>d.filename === files[0].name ? next[0] : d) : next);
      // 자동 발송된 초안은 같은 화면에서 다시 보내지 못하게 결과를 먼저 채운다.
      const autoDone=next.filter(d=>d.id && d.auto?.status);
      setResults(p=>({...p,...Object.fromEntries(autoDone.map(d=>[d.id!,`자동 ${modeLabel(d.auto?.mode)} · ${d.auto?.status}`]))}));
      const unknown=autoDone.filter(d=>!["DRY_RUN","ACCEPTED"].includes(d.auto?.status || "")).length;
      setNotice(autoDone.length ? `자동 발송 ${autoDone.length}건을 처리했습니다(접수 ${autoDone.length-unknown}건${unknown ? ` · 결과 불명 ${unknown}건은 보낸편지함 확인 전 재발송 금지` : ""}). 나머지 초안은 사유를 확인하고 검토 후 직접 누르세요.` : "초안을 만들었습니다. 받는 사람·시트·원본 첨부를 확인한 뒤 시험 버튼을 누르세요.");
      if(autoDone.length) setHistory(await request<History[]>("/history"));
    } catch(error) {setNotice((error as Error).message);} finally {setBusy(false);}
  }
  async function send(draft: Draft, mode: string) {
    if(!draft.id) return;
    setBusy(true); setNotice("");
    // 요청 시작 뒤 응답을 잃어도 브라우저에서 재시도하지 않는다.
    setResults(p=>({...p,[draft.id!]:"결과 확인 중 · 재시도 금지"}));
    try {
      const result=await request<{status: string}>("/send",{id:draft.id,reviewed:reviewed[draft.id],mode});
      setResults(p=>({...p,[draft.id!]:result.status}));
      setHistory(await request<History[]>("/history"));
    } catch(error) {setNotice((error as Error).message);setResults(p=>({...p,[draft.id!]:"발송 기록 확인 필요 · 자동 재시도 중단"}));}
    finally {setBusy(false);}
  }
  return <section className="space-y-3 rounded-2xl border border-[#d5dae1] bg-white p-4" aria-label="IMS 업체별 메일">
    <h2 className="text-xl font-bold">IMS 업체별 메일 초안</h2>
    <p className="text-sm text-slate-600">여러 원본 발주서를 한 번에 올리세요. 업체별로 회사 Outlook 또는 Gmail(시간표의 외부메일 업체) 경로를 정합니다. 자동 발송을 켜면 경고가 없는 이메일 업체 초안을 업로드 직후 보냅니다. 실제 업체 발송은 금지되어 있어 모의 발송 또는 본인 회사 허용 주소 시험만 됩니다.</p>
    <p className="text-sm text-slate-600">기존 B2B몰·ERP·카톡 업체도 메일 초안을 미리 볼 수 있습니다. 이 화면의 시험으로 기존 발주 수단이 변경되지는 않습니다.</p>
    <label className="block text-sm"><input type="checkbox" aria-label="업로드 후 자동 발송" disabled={busy} checked={autoSend} onChange={e=>setAutoSend(e.target.checked)} /> 업로드하면 준비된 메일을 자동 발송(서버 자동 발송 설정이 켜진 경우만)</label>
    <input aria-label="IMS 발주서 여러 파일 업로드" type="file" accept=".xlsx" multiple disabled={busy} onChange={e=>{
      const files=Array.from(e.target.files || []); e.currentTarget.value="";
      if(files.length) void upload(files);
    }} />
    <Button variant="outline" disabled={busy} onClick={async()=>{try{setHistory(await request<History[]>("/history"));}catch(e){setNotice((e as Error).message);}}}>발송 기록 조회</Button>
    <p role="status" className="text-sm text-blue-800">{notice}</p>
    {drafts.map((d,index)=><article className="space-y-2 rounded-xl border p-3" key={d.id || `${d.filename}-${index}`}>
      <h3 className="break-all font-semibold">{d.filename}</h3>
      {d.error ? <p className="text-red-700">보류: {d.error}</p> : <>
        <p className="text-sm">{d.vendor} {d.round} · {d.date} · {d.rowCount ?? "미선택"}행 · {providerLabel(d.provider)} · 기존 수단: {deliverySchedule.find(entry => entry.vendor === (d.vendor === 'THKC' ? 'THK' : d.vendor) && (!d.round || entry.round === d.round))?.method || '시간표 미확인'}</p>
        <ul className="text-xs text-slate-600">{d.sheets?.map(s=><li key={s.name}>{s.name} · {s.state === "visible" ? "보임" : "숨김"} · {s.rows}행 · {s.headers.join(", ") || "별도 양식"}</li>)}</ul>
        {d.needsSheet ? <label className="block text-sm">처리 시트를 선택하세요<select aria-label={`${d.filename} 처리 시트`} className="mt-1 block rounded border px-2 py-1.5" defaultValue="" disabled={busy} onChange={e=>{
          const file=originals.current.get(d.filename); if(file && e.target.value) void upload([file],e.target.value);
        }}><option value="">선택 필요</option>{d.sheets?.filter(s=>s.state === "visible").map(s=><option key={s.name}>{s.name}</option>)}</select></label> : <>
          <p className="text-sm">업체 수신자: {d.to || "로컬 설정 필요"} · 시험 수신자: {d.testTo || "로컬 설정 필요"}</p>
          {d.warning ? <p className="text-sm text-amber-800">{d.warning}</p> : null}
          {d.auto?.skipped || d.auto?.error ? <p className="text-sm text-amber-800">자동 발송 안 함: {d.auto.skipped || d.auto.error}</p> : null}
          <p className="text-sm font-medium">{d.subject}</p><pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-sm leading-5">{d.body}</pre>
          <p className="text-xs text-slate-600">첨부: 업로드한 원본 전체(숨김 시트 포함) · 선택한 시트: {d.selectedSheet}</p>
          <label className="block text-sm"><input type="checkbox" disabled={busy || !!results[d.id!]} checked={reviewed[d.id!] || false} onChange={e=>setReviewed(p=>({...p,[d.id!]:e.target.checked}))} /> 수신자·제목·본문·전체 원본 첨부를 검토했습니다.</label>
          <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy || !reviewed[d.id!] || !!results[d.id!]} onClick={()=>void send(d,"dry-run")}>검토 후 모의 발송</Button>
            <Button disabled={busy || !reviewed[d.id!] || !!results[d.id!]} onClick={()=>void send(d,"test")}>검토 후 허용 주소로 시험 발송</Button></div>
          <p role="status" className="text-sm">{results[d.id!]}</p>
        </>}
      </>}
    </article>)}
    <div className="space-y-1 text-xs"><h3 className="font-semibold">발송 결과 기록</h3><p>ACCEPTED는 서비스 접수이며 수신 완료를 뜻하지 않습니다. UNKNOWN·IN_FLIGHT는 운영자가 보낸 편지함을 확인할 때까지 재발송하지 마세요.</p>
      {history.map(h=><p key={h.id}>{h.at} · {providerLabel(h.provider)} · {modeLabel(h.mode)}{h.trigger === "auto" ? "(자동)" : ""} · {h.status} · {h.id}</p>)}
    </div>
  </section>;
}

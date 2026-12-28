import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { changeSchedule, readSchedule, defaultSchedule } from '../worker/order-runner/schedule-settings.mjs';
import { applySchedule } from '../worker/order-runner/schedule.mjs';
import { workerHarness } from './helpers/order-worker-harness.mjs';

async function storage(responses) {
  const source = await readFile('lib/firebase-schedule.ts', 'utf8');
  const ast = ts.createSourceFile('storage.ts', source, ts.ScriptTarget.Latest, true);
  const code = ast.statements.filter(node=>!ts.isImportDeclaration(node)).map(node=>node.getText(ast).replace(/^export /,'')).join('\n');
  const calls=[];
  const context=vm.createContext({readSchedule,changeSchedule,Date,JSON,encodeURIComponent,currentActor:()=>({name:'가상 담당자'}),allowedOperatorId:async()=>'mock-user',databaseRequest:async(path,init)=>{ calls.push({path,init}); const next=responses.shift(); if(!next) throw Error('외부 요청 금지'); return next; }});
  vm.runInContext(ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,context);
  return {context,calls};
}
const edited=()=>defaultSchedule().map((entry,index)=>index?entry:{...entry,note:'가상 메모'});
const response=(value, status=200, etag='"mock-tag"')=>({ok:status===200,status,headers:{get:()=>etag},json:async()=>value});
test('공유 시간표 저장은 버전과 ETag를 검사하고 사용자 이력을 함께 기록한다',async()=>{
  const {context,calls}=await storage([response(null),response(null)]);
  const result=await context.saveScheduleSettings(0,edited(),'가상 수정');
  assert.equal(result.version,1);
  assert.equal(result.history[0].by,'mock-user');
  assert.equal(calls[0].path,'order-ops/schedule-settings');
  assert.equal(calls[1].init.headers['If-Match'],'"mock-tag"');
  assert.equal(JSON.parse(calls[1].init.body).entries.length,36);
});
test('동시 저장 412·과거 버전·ETag 누락·읽기 실패는 기본값 저장 없이 중단한다',async()=>{
  const current=changeSchedule(null,0,edited(),'가상 담당자','2026-12-28T00:00:00Z','저장');
  for(const [responses, pattern, writes] of [
    [[response(null),response(null,412)],/다시 불러/,2],
    [[response(current)],/다시 불러/,1],
    [[response(null,200,null)],/확인값/,1],
    [[response(null,403)],/읽지 못해/,1],
  ]) { const {context,calls}=await storage(responses); await assert.rejects(context.saveScheduleSettings(0,edited(),'가상 수정'),pattern); assert.equal(calls.length,writes); }
  const {context}=await storage([response({version:1,entries:'오류'})]);
  await assert.rejects(context.loadScheduleSettings(),/목록 형식/);
});
test('개인 메뉴 순서는 로그인 UID 경로에 저장한다',async()=>{
  const {context,calls}=await storage([response(null)]);
  await context.saveMenuOrder({sections:['schedule','orders'],groups:['ERP 주문']});
  assert.equal(calls[0].path,'order-ops/menu-orders/mock-user');
  assert.equal(calls[0].init.method,'PUT');
});
test('실제 워커의 작업 시작부터 깨진 저장값·조회 실패 예약을 HOLD하며 외부 준비를 호출하지 않는다',async()=>{
  const reservation={channel:'보필',method:'B2B몰',runAt:'2026-12-16T00:30:00.000Z',receiptDeadlineAt:'2026-12-16T01:00:00.000Z'};
  try {
    for(const options of [{scheduleSettings:{version:1,entries:'깨진 값'}},{scheduleReadError:true}]) {
      const job={id:'mock-schedule',sourceSystem:'보필',filename:'모의.xlsx',status:'QUEUED',scheduledPreparation:reservation,selectedSheet:'발주',sourceWorkbook:{filename:'모의.xlsx',sheets:[{name:'발주',state:'visible'}]},rows:[{lineNo:2,sourceSheet:'발주',sourceSystem:'보필',productName:'BFSH10',quantity:1,status:'READY'}]};
      const worker=await workerHarness({[job.id]:job},{ENABLE_ORDER_PREPARATION_SCHEDULING:'true'},()=>assert.fail('외부 준비 금지'),{},options);
      await worker.run();
      assert.equal(worker.jobs[job.id].status,'HOLD');
      assert.match(worker.jobs[job.id].report.details[0].reason,/시간표를 읽지 못했습니다/);
    }
  } finally {applySchedule(null);}
});

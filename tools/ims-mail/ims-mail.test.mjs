import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HEADERS, MailService, fileIdentity, inspectFile, createTransport, mailProvider } from './core.mjs';
import { createMailServer } from './server.mjs';

const filename='20261214_직배(안앤락_오전) 발주서.xlsx';
const config={vendors:{'안앤락':'vendor@example.invalid'},testRecipient:'self@example.invalid',enableTestSend:false};
async function workbook({rows=1, multiple=false, hidden=false, offset=false, changed=false}={}) {
  const book=new ExcelJS.Workbook();
  const sheet=book.addWorksheet('발주서');
  if(offset) sheet.addRow(['합성 시험']);
  sheet.addRow(HEADERS);
  for(let i=0;i<rows;i++) sheet.addRow(['', '가상기관_시험인', '01000000000', changed ? '합성 상품 B' : '합성 상품 A',2,'합성 비고']);
  if(multiple || hidden) book.addWorksheet('참고',{state:hidden ? 'hidden' : 'visible'}).addRow(['합성 참고']);
  return Buffer.from(await book.xlsx.writeBuffer()).toString('base64');
}
async function fixture(t,options={}) {
  const ledgerDir=await mkdtemp(path.join(os.tmpdir(),'ims-mail-'));
  t.after(()=>rm(ledgerDir,{recursive:true,force:true}));
  const calls=[];
  const service=new MailService({config:{...config,...options.config},ledgerDir,transport:options.transport || (async(d,mode)=>{calls.push({d,mode});return mode==='dry-run'?'DRY_RUN':'ACCEPTED';})});
  return {service,calls,ledgerDir};
}
test('괄호 안팎 오전·오후와 업체를 정확하게 읽는다',()=>{
  assert.deepEqual(fileIdentity(filename),{date:'2026-12-14',vendor:'안앤락',round:'오전'});
  assert.equal(fileIdentity('20261214_직배(THKC)_오후 발주서.xlsx').round,'오후');
  assert.equal(fileIdentity('20261214_직배(보필) 발주서.xlsx').vendor,'보필');
  assert.equal(fileIdentity('20261210_직배 (베스타) 발주서.xlsx').vendor,'베스타');
  assert.throws(()=>fileIdentity('20260230_직배(보필) 발주서.xlsx'));
  assert.throws(()=>fileIdentity('20261214_직배(보필_오전)_오후 발주서.xlsx'));
  for(const vendor of ['보필','삼주유니콘','안앤락','THKC']) assert.equal(mailProvider(vendor),'gmail');
  assert.throws(()=>mailProvider('보필',{routes:{보필:'outlook'}}));
});
test('합성 파일은 첫 행과 둘째 행 머리글, 빈 주문번호를 지원한다',async()=>{
  for(const offset of [false,true]) {
    const result=await inspectFile(filename,await workbook({offset}));
    assert.equal(result.rowCount,1);assert.equal(result.selectedSheet,'발주서');
  }
});
test('보이는 복수 시트는 선택 전 보류하고 숨김은 선택할 수 없다',async()=>{
  const data=await workbook({multiple:true});
  assert.equal((await inspectFile(filename,data)).needsSheet,true);
  assert.equal((await inspectFile(filename,data,'발주서')).rowCount,1);
  await assert.rejects(()=>inspectFile(filename,data,'참고'),/열 구성/);
  const hidden=await workbook({hidden:true});
  assert.equal((await inspectFile(filename,hidden)).selectedSheet,'발주서');
  await assert.rejects(()=>inspectFile(filename,hidden,'참고'));
});
test('미확인 열·잘못된 수량·빈 파일은 발송 초안을 만들지 않는다',async()=>{
  const book=new ExcelJS.Workbook();book.addWorksheet('발주서').addRows([['품명','수량'],['모의',1]]);
  await assert.rejects(()=>inspectFile(filename,'@@@@'));
  await assert.rejects(()=>inspectFile(filename,Buffer.alloc(700001).toString('base64')));
  const raw=Buffer.from(await book.xlsx.writeBuffer()).toString('base64');
  await assert.rejects(()=>inspectFile(filename,raw),/열 구성/);
  await assert.rejects(()=>inspectFile(filename,''));
  const invalid=new ExcelJS.Workbook();invalid.addWorksheet('발주서').addRows([HEADERS,['','모의','01000000000','합성 상품',0,'']]);
  const invalidData=Buffer.from(await invalid.xlsx.writeBuffer()).toString('base64');
  await assert.rejects(()=>inspectFile(filename,invalidData),/수량/);
});
test('여러 업체 업로드는 메일을 보내지 않고 원본 첨부·로컬 수신자 초안을 만든다',async t=>{
  const {service,calls}=await fixture(t);
  const base64=await workbook();
  const drafts=await service.upload([{filename,base64},{filename:'20261214_직배(보필) 발주서.xlsx',base64}]);
  assert.equal(drafts.length,2);assert.equal(calls.length,0);assert.equal(drafts[0].to,config.vendors['안앤락']);
  assert.equal(drafts[1].warning,'업체 수신자 미설정');
  assert.equal(drafts[0].provider,'gmail');assert.ok(!JSON.stringify(drafts).includes(base64));
  assert.equal(service.drafts.get(drafts[0].id).base64,base64);
});
test('검토·실제 발송 모드·시험 스위치 검증과 허용 주소 강제',async t=>{
  const {service,calls}=await fixture(t);
  const [draft]=await service.upload([{filename,base64:await workbook()}]);
  await assert.rejects(()=>service.send(draft.id,{mode:'test'}),/검토/);
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'live'}),/실제 업체 발송/);
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}),/스위치/);
  assert.equal(calls.length,0);
  const result=await service.send(draft.id,{reviewed:true,mode:'dry-run'});
  assert.equal(result.status,'DRY_RUN');assert.equal(calls[0].d.to,config.testRecipient);
});
test('바이트·내용 중복은 이름 변경과 서버 재시작 후에도 차단한다',async t=>{
  const {service,calls,ledgerDir}=await fixture(t,{config:{enableTestSend:true}});
  const base64=await workbook();
  const [draft]=await service.upload([{filename,base64}]);
  await service.send(draft.id,{reviewed:true,mode:'test'});
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}),/중복/);
  const restarted=new MailService({config:{...config,enableTestSend:true},ledgerDir,transport:()=>assert.fail('재발송 금지')});
  const book=new ExcelJS.Workbook();await book.xlsx.load(Buffer.from(base64,'base64'));book.creator='수정';
  const [renamed]=await restarted.upload([{filename:'20261215_직배(보필) 발주서.xlsx',base64:Buffer.from(await book.xlsx.writeBuffer()).toString('base64')}]);
  await assert.rejects(()=>restarted.send(renamed.id,{reviewed:true,mode:'test'}),/중복/);
  assert.equal(calls.length,1);
  assert.ok(!String(await readFile(path.join(ledgerDir,'ledger.json'))).includes('시험인'));
});
test('동시 발송·서비스 타임아웃·저장 실패는 자동 재시도하지 않는다',async t=>{
  let release;const wait=new Promise(r=>{release=r;});let count=0;
  const {service,ledgerDir}=await fixture(t,{config:{enableTestSend:true},transport:async()=>{count++;await wait;throw new Error('민감한 서비스 응답');}});
  const [draft]=await service.upload([{filename,base64:await workbook()}]);
  const first=service.send(draft.id,{reviewed:true,mode:'test'});
  while(!count) await new Promise(r=>setTimeout(r,5));
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}),/잠금/);
  assert.equal(JSON.parse(await readFile(path.join(ledgerDir,'ledger.json')))[0].status,'IN_FLIGHT');
  release();assert.equal((await first).status,'UNKNOWN');
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}),/중복/);
  assert.equal(count,1);
  await writeFile(path.join(ledgerDir,'ledger.json'),'깨진 기록');
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}));
  assert.equal(count,1);
});
test('Gmail 어댑터는 원본 첨부와 해시를 보내고 응답 불명은 UNKNOWN이다',async()=>{
  const conf={...config,enableTestSend:true,gmail:{url:'https://script.google.com/macros/s/test/exec',token:'x'.repeat(40)}};
  let sent;
  const draft={to:conf.testRecipient,provider:'gmail',filename,base64:await workbook(),rawHash:'a'.repeat(64),contentHash:'b'.repeat(64),subject:'제목',body:'본문'};
  const transport=createTransport(conf,async(url,options)=>{sent={url,options};return {ok:true,json:async()=>({ok:true,sent:true})};});
  assert.equal(await transport(draft,'dry-run'),'DRY_RUN');assert.equal(sent,undefined);
  assert.equal(await transport(draft,'test'),'ACCEPTED');
  const payload=JSON.parse(sent.options.body);assert.equal(payload.to,conf.testRecipient);assert.equal(payload.attachments[0].base64,draft.base64);assert.equal(payload.idempotencyKey,draft.rawHash);
  await assert.rejects(()=>transport({...draft,to:'vendor@example.invalid'},'test'));
  assert.equal(await createTransport(conf,async()=>({ok:true,json:async()=>({sent:null})}))(draft,'test'),'UNKNOWN');
});
test('Gmail 설정 누락은 발송 예약 전에 차단한다',async t=>{
  const {ledgerDir}=await fixture(t);
  const conf={...config,enableTestSend:true};
  const service=new MailService({config:conf,ledgerDir,transport:createTransport(conf,()=>assert.fail('네트워크 금지'))});
  const [draft]=await service.upload([{filename,base64:await workbook()}]);
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}),/웹앱 설정/);
  assert.deepEqual(await service.history(),[]);
});
test('Gmail 리디렉션은 Google 결과 호스트의 GET만 허용하고 토큰을 재전송하지 않는다',async()=>{
  const conf={...config,enableTestSend:true,gmail:{url:'https://script.google.com/macros/s/test/exec',token:'x'.repeat(40)}};
  const draft={provider:'gmail',to:conf.testRecipient};const calls=[];
  const transport=createTransport(conf,async(url,options)=>{
    calls.push({url,options});return calls.length === 1 ? {status:302,headers:{get:()=> 'https://script.googleusercontent.com/result'}} : {ok:true,json:async()=>({ok:true,sent:true})};
  });
  assert.equal(await transport(draft,'test'),'ACCEPTED');
  assert.equal(calls[1].options.method,'GET');assert.equal(calls[1].options.body,undefined);assert.equal(calls[1].options.redirect,'error');
  await assert.rejects(()=>createTransport(conf,async()=>({status:307}))(draft,'test'),/재전송/);
  await assert.rejects(()=>createTransport(conf,async()=>({status:302,headers:{get:()=> 'https://evil.invalid'}}))(draft,'test'),/응답 경로/);
});
test('HTTP 업로드→검토→모의 발송과 Origin·Host·비밀값 경계를 검증한다',async t=>{
  const {ledgerDir}=await fixture(t);
  const {server}=createMailServer({config:{...config,allowedOrigins:['http://localhost:3000']},ledgerDir,transport:async()=> 'DRY_RUN'});
  server.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`;
  const request=(route,data,origin='http://localhost:3000')=>fetch(base+route,{method:data?'POST':'GET',headers:{Origin:origin,'Content-Type':'application/json'},body:data ? JSON.stringify(data):undefined});
  assert.equal((await request('/history',null,'https://evil.invalid')).status,403);
  const resp=await request('/drafts',{files:[{filename,base64:await workbook()}]});assert.equal(resp.status,200);
  const [draft]=await resp.json();
  assert.equal((await request('/history')).status,200);
  const sent=await (await request('/send',{id:draft.id,reviewed:true,mode:'dry-run'})).json();assert.equal(sent.status,'DRY_RUN');
  assert.equal((await (await request('/history')).json()).length,1);
});

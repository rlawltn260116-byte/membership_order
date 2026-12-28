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
  // 시간표의 `외부메일` 표시 업체만 Gmail, 나머지는 회사 Outlook이다.
  for(const vendor of ['삼주유니콘','삼원스카이','건강홈케어']) assert.equal(mailProvider(vendor),'gmail');
  for(const vendor of ['안앤락','나이스텍','엠씨텍','진산메디칼','코리아케어서프라이','보필','THKC','시간표에없는업체']) assert.equal(mailProvider(vendor),'outlook');
  assert.equal(mailProvider('안앤락',{routes:{안앤락:'gmail'}}),'gmail');
  assert.equal(mailProvider('삼주유니콘',{routes:{삼주유니콘:'outlook'}}),'outlook');
  assert.throws(()=>mailProvider('보필',{routes:{보필:'naver'}}),/outlook 또는 gmail/);
  assert.equal(mailProvider('toString',{routes:{}}),'outlook');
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
  assert.equal(drafts[0].provider,'outlook');assert.ok(!JSON.stringify(drafts).includes(base64));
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
test('Gmail·Outlook 설정 누락은 발송 예약 전에 차단한다',async t=>{
  const {ledgerDir}=await fixture(t);
  const conf={...config,enableTestSend:true};
  const service=new MailService({config:conf,ledgerDir,transport:createTransport(conf,()=>assert.fail('네트워크 금지'))});
  const [gmail,outlook]=await service.upload([{filename:'20261214_직배(삼주유니콘) 발주서.xlsx',base64:await workbook()},{filename,base64:await workbook({changed:true})}]);
  assert.equal(gmail.provider,'gmail');assert.equal(outlook.provider,'outlook');
  await assert.rejects(()=>service.send(gmail.id,{reviewed:true,mode:'test'}),/웹앱 설정/);
  await assert.rejects(()=>service.send(outlook.id,{reviewed:true,mode:'test'}),/Outlook 연결 설정/);
  const badMailbox={...conf,outlook:{...outlookConfig,mailbox:'잘못된 주소'}};
  const strict=new MailService({config:badMailbox,ledgerDir,transport:createTransport(badMailbox,()=>assert.fail('네트워크 금지'))});
  const [again]=await strict.upload([{filename,base64:await workbook({changed:true})}]);
  await assert.rejects(()=>strict.send(again.id,{reviewed:true,mode:'test'}),/발신 사서함/);
  assert.deepEqual(await service.history(),[]);
});
const outlookConfig={tenantId:'00000000-0000-4000-8000-000000000001',clientId:'00000000-0000-4000-8000-000000000002',clientSecret:'s'.repeat(40),mailbox:'shared@example.invalid'};
function graphMock({tokenStatus=200,sendStatus=202}={}) {
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push({url:String(url),options});
    if(String(url).startsWith('https://login.microsoftonline.com/')) return {ok:tokenStatus===200,status:tokenStatus,json:async()=>tokenStatus===200?{access_token:'모의토큰',expires_in:3600}:{error:'invalid_client'}};
    return {ok:sendStatus<300,status:sendStatus,json:async()=>({})};
  };
  return {calls,fetchImpl};
}
test('Outlook 어댑터는 공용 사서함 Graph sendMail로 원본 첨부와 해시 머리글을 보내고 202만 ACCEPTED다',async()=>{
  const conf={...config,enableTestSend:true,outlook:outlookConfig};
  const {calls,fetchImpl}=graphMock();
  const transport=createTransport(conf,fetchImpl);
  const draft={to:conf.testRecipient,provider:'outlook',filename,base64:await workbook(),rawHash:'a'.repeat(64),contentHash:'b'.repeat(64),subject:'제목',body:'본문'};
  assert.equal(await transport(draft,'dry-run'),'DRY_RUN');assert.equal(calls.length,0);
  await transport.preflight(draft);
  assert.equal(await transport(draft,'test'),'ACCEPTED');
  assert.equal(calls.length,2,'토큰은 한 번만 발급해 재사용한다');
  const [token,send]=calls;
  assert.equal(token.url,`https://login.microsoftonline.com/${outlookConfig.tenantId}/oauth2/v2.0/token`);
  assert.equal(token.options.redirect,'error');assert.ok(!token.url.includes(outlookConfig.clientSecret));
  const form=new URLSearchParams(token.options.body);assert.equal(form.get('grant_type'),'client_credentials');assert.equal(form.get('scope'),'https://graph.microsoft.com/.default');
  assert.equal(send.url,'https://graph.microsoft.com/v1.0/users/shared%40example.invalid/sendMail');
  assert.equal(send.options.redirect,'error');assert.equal(send.options.headers.Authorization,'Bearer 모의토큰');
  const payload=JSON.parse(send.options.body);
  assert.equal(payload.saveToSentItems,true);
  assert.deepEqual(payload.message.toRecipients,[{emailAddress:{address:conf.testRecipient}}]);
  assert.equal(payload.message.attachments[0].contentBytes,draft.base64);assert.equal(payload.message.attachments[0].name,filename);
  assert.deepEqual(payload.message.internetMessageHeaders,[{name:'X-IMS-Idempotency-Key',value:draft.rawHash}]);
  await assert.rejects(()=>transport({...draft,to:'vendor@example.invalid'},'test'),/시험 주소/);
  assert.equal(calls.length,2);
  for(const status of [200,400,401,500]) assert.equal(await createTransport(conf,graphMock({sendStatus:status}).fetchImpl)(draft,'test'),'UNKNOWN');
});
test('Outlook 인증 실패는 원장 예약과 발송 요청 전에 멈춘다',async t=>{
  const {ledgerDir}=await fixture(t);
  const conf={...config,enableTestSend:true,outlook:outlookConfig};
  const {calls,fetchImpl}=graphMock({tokenStatus:401});
  const service=new MailService({config:conf,ledgerDir,transport:createTransport(conf,fetchImpl)});
  const [draft]=await service.upload([{filename,base64:await workbook()}]);
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}),/Outlook 인증에 실패/);
  assert.equal(calls.length,1);assert.ok(calls[0].url.startsWith('https://login.microsoftonline.com/'));
  assert.deepEqual(await service.history(),[]);
  const offline=new MailService({config:conf,ledgerDir,transport:createTransport(conf,async()=>{throw new Error('연결 끊김 shared@example.invalid');})});
  const [other]=await offline.upload([{filename,base64:await workbook({changed:true})}]);
  await assert.rejects(()=>offline.send(other.id,{reviewed:true,mode:'test'}),/연결할 수 없습니다/);
  assert.deepEqual(await service.history(),[]);
});
test('Outlook 시험 발송은 원장에 경로를 남기고 같은 내용 재발송을 막는다',async t=>{
  const {ledgerDir}=await fixture(t);
  const conf={...config,enableTestSend:true,outlook:outlookConfig};
  const {calls,fetchImpl}=graphMock();
  const service=new MailService({config:conf,ledgerDir,transport:createTransport(conf,fetchImpl)});
  const [draft]=await service.upload([{filename,base64:await workbook()}]);
  assert.equal((await service.send(draft.id,{reviewed:true,mode:'test'})).status,'ACCEPTED');
  await assert.rejects(()=>service.send(draft.id,{reviewed:true,mode:'test'}),/중복/);
  const [row]=await service.history();
  assert.equal(row.provider,'outlook');assert.equal(row.trigger,'manual');assert.equal(row.status,'ACCEPTED');
  assert.equal(calls.filter(c=>c.url.includes('/sendMail')).length,1);
  assert.equal(JSON.parse(calls[1].options.body).message.subject.startsWith('[시험] '),true);
});
test('자동 발송은 서버 설정이 켜진 경우에만 경고 없는 이메일 업체 초안을 보낸다',async t=>{
  const base=await workbook();
  {
    const {service,calls}=await fixture(t);
    const drafts=await service.upload([{filename,base64:base}],{autoSend:true});
    assert.match(drafts[0].auto.skipped,/꺼져/);assert.equal(calls.length,0);
  }
  {
    const {service,calls}=await fixture(t,{config:{autoSend:{enabled:true,mode:'live'}}});
    const drafts=await service.upload([{filename,base64:base}],{autoSend:true});
    assert.match(drafts[0].auto.skipped,/실제 업체 발송은 금지/);assert.equal(calls.length,0);
  }
  const {service,calls,ledgerDir}=await fixture(t,{config:{autoSend:{enabled:true},vendors:{안앤락:'vendor@example.invalid',삼주유니콘:'vendor2@example.invalid',보필:'vendor3@example.invalid'}}});
  const drafts=await service.upload([
    {filename,base64:base},
    {filename:'20261214_직배(삼주유니콘) 발주서.xlsx',base64:await workbook({changed:true})},
    {filename:'20261214_직배(보필) 발주서.xlsx',base64:await workbook({rows:2})},
    {filename:'20261214_직배(나이스텍) 발주서.xlsx',base64:await workbook({rows:3})},
  ],{autoSend:true});
  assert.deepEqual(drafts.map(d=>d.auto.status || ''),['DRY_RUN','DRY_RUN','','']);
  assert.deepEqual(drafts.map(d=>d.provider),['outlook','gmail','outlook','outlook']);
  assert.match(drafts[2].auto.skipped,/이메일이 아니어서/);
  assert.match(drafts[3].auto.skipped,/경고/);
  assert.equal(calls.length,2);assert.ok(calls.every(c=>c.mode==='dry-run' && c.d.to===config.testRecipient));
  const rows=JSON.parse(await readFile(path.join(ledgerDir,'ledger.json')));
  assert.deepEqual(rows.map(r=>[r.provider,r.trigger,r.mode]),[['outlook','auto','dry-run'],['gmail','auto','dry-run']]);
  await assert.rejects(()=>service.send(drafts[0].id,{reviewed:true,mode:'dry-run'}),/중복/);
  const again=await service.upload([{filename,base64:base}],{autoSend:true});
  assert.match(again[0].auto.error,/중복/);assert.equal(calls.length,2);
  const manual=await service.upload([{filename:'20261214_직배(엠씨텍) 발주서.xlsx',base64:await workbook({rows:4})}]);
  assert.equal(manual[0].auto,undefined);assert.equal(calls.length,2);
});
test('시트를 직접 고른 재업로드는 묶음 중복 경고를 복원할 수 없으므로 자동 발송하지 않는다',async t=>{
  const {service,calls}=await fixture(t,{config:{autoSend:{enabled:true}}});
  const multi=await workbook({multiple:true});
  const first=await service.upload([{filename,base64:await workbook({changed:true})},{filename:'20261214_직배(안앤락)_오전 발주서.xlsx',base64:multi}],{autoSend:true});
  assert.match(first[0].warning,/여러 개/);assert.equal(first[1].needsSheet,true);assert.equal(calls.length,0);
  const [picked]=await service.upload([{filename:'20261214_직배(안앤락)_오전 발주서.xlsx',base64:multi,selectedSheet:'발주서'}],{autoSend:true});
  assert.match(picked.auto.skipped,/시트를 직접 선택/);assert.equal(calls.length,0);
  assert.equal('selectedSheetByUser' in picked,false);
});
test('Outlook 토큰은 원장 예약 전에 확보해 발송에 재사용하고 짧은 토큰은 거부한다',async t=>{
  const conf={...config,enableTestSend:true,outlook:outlookConfig};
  const draft={to:conf.testRecipient,provider:'outlook',filename,base64:await workbook(),rawHash:'a'.repeat(64),contentHash:'b'.repeat(64),subject:'제목',body:'본문'};
  let tokenCalls=0;const sends=[];
  const transport=createTransport(conf,async(url,options)=>{
    if(String(url).includes('login.microsoftonline.com')) {tokenCalls++;return tokenCalls===1 ? {ok:true,status:200,json:async()=>({access_token:'첫토큰',expires_in:3600})} : {ok:false,status:401,json:async()=>({})};}
    sends.push(options);return {status:202};
  });
  const prepared=await transport.preflight(draft);
  assert.equal(prepared.token,'첫토큰');
  assert.equal(await transport(draft,'test',prepared),'ACCEPTED');
  assert.equal(tokenCalls,1);assert.equal(sends[0].headers.Authorization,'Bearer 첫토큰');
  const short=createTransport(conf,async url=>String(url).includes('login.microsoftonline.com') ? {ok:true,status:200,json:async()=>({access_token:'짧은토큰',expires_in:120})} : assert.fail('발송 금지'));
  await assert.rejects(()=>short.preflight(draft),/유효 시간이 너무 짧습니다/);
  const {ledgerDir}=await fixture(t);
  const service=new MailService({config:conf,ledgerDir,transport:short});
  const [d]=await service.upload([{filename,base64:await workbook()}]);
  await assert.rejects(()=>service.send(d.id,{reviewed:true,mode:'test'}),/너무 짧습니다/);
  assert.deepEqual(await service.history(),[]);
});
test('자동 시험 발송은 시험 스위치와 허용 주소를 그대로 따른다',async t=>{
  const off=await fixture(t,{config:{autoSend:{enabled:true,mode:'test'}}});
  const [blocked]=await off.service.upload([{filename,base64:await workbook()}],{autoSend:true});
  assert.match(blocked.auto.error,/스위치/);assert.equal(off.calls.length,0);
  const on=await fixture(t,{config:{autoSend:{enabled:true,mode:'test'},enableTestSend:true}});
  const [sent]=await on.service.upload([{filename,base64:await workbook()}],{autoSend:true});
  assert.equal(sent.auto.status,'ACCEPTED');assert.equal(on.calls[0].mode,'test');assert.equal(on.calls[0].d.to,config.testRecipient);
  assert.equal(on.calls[0].d.subject.startsWith('[시험] '),true);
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
  const live=await request('/send',{id:draft.id,reviewed:true,mode:'live'});
  assert.equal(live.status,400);assert.match((await live.json()).error,/실제 업체 발송은 금지/);
  const sent=await (await request('/send',{id:draft.id,reviewed:true,mode:'dry-run'})).json();assert.equal(sent.status,'DRY_RUN');
  assert.equal((await (await request('/history')).json()).length,1);
  const auto=await (await request('/drafts',{files:[{filename,base64:await workbook({changed:true})}],autoSend:true})).json();
  assert.match(auto[0].auto.skipped,/꺼져/);
});

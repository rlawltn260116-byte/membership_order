import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { autoPreparationChannels } from './auto-preparation.mjs';
import { eroumPreparationJob, runnableHttpJob, usesHttp, httpSubmitAllowed } from './b2b-orders.mjs';
import { eligible } from './local-daemon.mjs';
import { prepareHttpJob, runQueueVendor } from './b2b-queue.mjs';
import { workerHarness } from '../../tools/helpers/order-worker-harness.mjs';
import { reviewGroups } from './review-display.mjs';

const env = { ENABLE_B2B_HTTP_CART:'true', ENABLE_EROUM_HTTP_PREPARE:'true',
  EROUM_LOGIN_ID:'mock-id', EROUM_LOGIN_PASSWORD:'mock-password',
  ENABLE_B2B_HTTP_SUBMIT:'true', B2B_HTTP_SUBMIT_VENDORS:'eroum,bofeel', FINAL_SUBMISSION_APPROVAL_KEY:'출력 금지' };
const row = (lineNo=1, extra={}) => ({ lineNo, sourceSheet:'발주', sourceSystem:'이로움', productName:'DYJ-03', quantity:1,
  recipientName:'시험', recipientPhone:'01000000000', zipcode:'04524', address:'시험로 1', addressDetail:'', memo:'', status:'READY', ...extra });
const job = (extra={}) => ({ id:'mock-job', status:'QUEUED', executionMode:'PREPARE', sourceSystem:'이로움', filename:'20261228_시험.xlsx',
  selectedSheet:'발주', sourceWorkbook:{ filename:'20261228_시험.xlsx', sheets:[{name:'발주',state:'visible'}] }, rows:[row()], ...extra });

test('이로움 준비는 기본 꺼짐이며 PREPARE·같은 업체·부품 제외 조건으로만 켠다', () => {
  assert.equal(usesHttp(job(),{}),true);
  assert.deepEqual(autoPreparationChannels(),['보필']);
  assert.deepEqual(autoPreparationChannels('TRUE'),['보필']);
  assert.deepEqual(autoPreparationChannels('true'),['보필','이로움']);
  assert.equal(usesHttp(job(),env),true);
  assert.equal(runnableHttpJob(job(),env),true);
  assert.equal(eligible('mock',job(),env),true);
  for(const candidate of [job({executionMode:undefined}),
    job({rows:[row(),row(2,{sourceSystem:'보필'})]}),job({rows:[row(1,{orderKind:'UNASSIGNED_PARTS'})]}),job({rows:[]}),job({rows:[null]})]) {
    assert.equal(eroumPreparationJob(candidate,env),false);
    assert.equal(eligible('mock',candidate,env),false);
  }
  assert.equal(httpSubmitAllowed('eroum',env),true);
  assert.equal(eligible('mock',job({sourceSystem:'보필',executionMode:'SUBMIT',status:'SUBMIT_QUEUED',rows:[row(1,{sourceSystem:'보필'})]}),{}),true);
});

test('이로움 브리지는 준비만 전달하고 제출 콜백·비밀 상속을 차단한다', async () => {
  const child=new EventEmitter(); child.stdout=new PassThrough(); child.stderr=new PassThrough();
  const commands=[]; let childEnv;
  child.stdin=new Writable({ write(chunk,_,done) {
    const command=JSON.parse(chunk.toString()); commands.push(command); done();
    setImmediate(()=>{
      child.stdout.write(JSON.stringify({event:'prepared',cartVerified:true,preparationReady:true,submissionReady:true,
        details:[{lineNo:1,status:'READY',reason:'합성 대조',submissionReady:true,settlePrice:100,deliveryCharge:10,cookie:'출력 금지'}]})+'\n');
      setImmediate(()=>child.emit('close',0));
    });
  }});
  const result=await runQueueVendor('eroum',[{rows:[{lineNo:1}]}],{env,spawn:(_,__,opts)=>{childEnv=opts.env;return child;},
    onPrepared:()=>assert.fail('이로움 제출 콜백 금지')});
  assert.equal(result.preparationReady,true); assert.equal(result.submissionReady,false);
  assert.equal(result.details[0].submissionReady,true); assert.equal(result.details[0].settlePrice,100);
  assert.equal(result.details[0].cookie,undefined);
  assert.equal(commands.length,1); assert.equal(commands[0].executionMode,'PREPARE');
  assert.equal(childEnv.ENABLE_EROUM_HTTP_PREPARE,'true');
  for(const key of ['ENABLE_B2B_HTTP_SUBMIT','B2B_HTTP_SUBMIT_VENDORS','FINAL_SUBMISSION_APPROVAL_KEY','BOFEEL_LOGIN_PASSWORD']) assert.equal(childEnv[key],undefined);
  for(const options of [{env:{...env,B2B_HTTP_SUBMIT_VENDORS:'bofeel'},submitMode:true},{env:{...env,ENABLE_EROUM_HTTP_PREPARE:'false'}}]) {
    await runQueueVendor('eroum',[],{...options,spawn:()=>assert.fail('차단 뒤 프로세스 금지')});
  }
});

test('이로움 옵션·다품목·분할 배송지 계획을 HTTP 준비에 전달하고 이로움 승인 금액이 갖춰질 때만 확정 가능으로 본다', async () => {
  let called=0;
  const value=job({rows:[row(),row(2,{productName:'DA-006 / 회색'}),row(3,{address:'시험로 2'})]});
  const result=await prepareHttpJob(value,{env,runVendor:async(vendor,groups,opts)=>{
    called++; assert.equal(vendor,'eroum'); assert.equal(opts.submitMode,false); assert.equal(groups.length,2);
    assert.equal(groups[0].addressMode,'new'); assert.equal(groups[0].rows.length,2);
    assert.equal(groups[0].rows[1].mapping.optionId,'회색');
    return {submissionReady:true,details:groups.flatMap(g=>g.rows.map(r=>({lineNo:r.lineNo,status:'READY',reason:'합성 준비',settlePrice:100,deliveryCharge:10})))};
  }});
  assert.equal(called,1,JSON.stringify(result.details)); assert.equal(result.details.length,3); assert.equal(result.canSubmit,false);
  assert(result.details.every(d=>d.status==='READY'));
  // 12-31 같은 배송지 여러 상품도 확정할 수 있다. 결제방식·설치비·도서산간비까지 확인된 금액일 때만 확정 가능이다.
  const full={vendor:'eroum',settlePrice:100,deliveryCharge:10,installationCharge:0,remoteAreaCharge:0,paymentMethod:'월 마감 정산'};
  const ready=await prepareHttpJob(value,{env,runVendor:async(_,groups)=>({submissionReady:true,
    details:groups.flatMap((g,i)=>g.rows.map(r=>({lineNo:r.lineNo,status:'READY',reason:'합성 준비',orderGroup:i+1,...full})))})});
  assert.equal(ready.canSubmit,true);
  const disabled=await prepareHttpJob(value,{env:{},runVendor:()=>assert.fail('기본 꺼짐')});
  assert(disabled.details.every(d=>d.status==='HOLD'));
});

test('SPORTY 색상 보충 행은 준비 결과에도 특이사항을 남기고 같은 배송지의 다른 행 판정은 바꾸지 않는다', async () => {
  const note='SPORTY 색상 미기재: 사이트 유일 색상 오렌지 적용';
  const value=job({rows:[row(1,{productName:'성인용보행기 SPORTY'}),row(2,{productName:'DA-006 / 회색'})]});
  const result=await prepareHttpJob(value,{env,runVendor:async(vendor,groups)=>{
    assert.equal(groups[0].rows[0].mapping.optionDefaulted,true);
    assert.equal(groups[0].rows[1].mapping.optionDefaulted,undefined);
    return {submissionReady:false,details:groups.flatMap(g=>g.rows.map(r=>({lineNo:r.lineNo,status:'READY',reason:'합성 준비'})))};
  }});
  assert.deepEqual(result.details.map(d=>d.status),['READY','READY']);
  assert.deepEqual(result.details[0].reviewNotes,[note]);
  assert.equal(result.details[0].optionName,'오렌지');
  // 같은 배송지 묶음의 특이사항은 상품명을 앞에 붙여 어느 행 이야기인지 보이게 한다.
  assert.ok(result.details[1].reviewNotes.every(text=>text.startsWith('SPORTY ')));
  const held=await prepareHttpJob(job({rows:[row(1,{productName:'성인용보행기 SPORTY / 블루'})]}),{env,runVendor:()=>assert.fail('보류 행은 준비하지 않음')});
  assert.equal(held.details[0].status,'HOLD');
});

test('요청 작업 선점은 이로움 준비를 유지하고 미승인 제출 대기는 HTTP에서 보류한다', async () => {
  const jobs={ 'mock-job':job() }; let calls=0;
  const worker=await workerHarness(jobs,{...env,ORDER_JOB_ID:'mock-job'},async()=>{
    calls++;return {canSubmit:false,details:[{lineNo:1,status:'READY',reason:'합성 금액',settlePrice:100,deliveryCharge:10}]};
  });
  await worker.run();
  assert.equal(calls,1);assert.equal(jobs['mock-job'].status,'AWAITING_REVIEW');
  assert.equal(jobs['mock-job'].report.transport,'HTTP');assert.equal(jobs['mock-job'].report.canSubmit,false);
  jobs['mock-job']=job({status:'SUBMIT_QUEUED',executionMode:'SUBMIT'});
  await worker.run();assert.equal(calls,1);assert.equal(jobs['mock-job'].status,'HOLD');
});

test('추가 도서산간비 HOLD는 결제금액·배송비·설치비·도서산간비를 따로 전달하고 화면에 표시한다', async () => {
  const child=new EventEmitter(); child.stdout=new PassThrough(); child.stderr=new PassThrough();
  child.stdin=new Writable({ write(_,__,done) { done(); setImmediate(()=>{
    child.stdout.write(JSON.stringify({event:'prepared',cartVerified:true,preparationReady:false,submissionReady:false,
      details:[1,2].map(lineNo=>({lineNo,status:'HOLD',orderGroup:1,vendor:'eroum',reason:'추가 도서산간 배송비: 금액 표시 후 사람 확인 필요',
        settlePrice:116580,deliveryCharge:3000,installationCharge:0,remoteAreaCharge:3000}))})+'\n');
    setImmediate(()=>child.emit('close',0)); }); }});
  const result=await runQueueVendor('eroum',[{rows:[{lineNo:1},{lineNo:2}]}],{env,spawn:()=>child});
  assert.equal(result.preparationReady,false); assert.equal(result.submissionReady,false);
  assert.deepEqual(result.details.map(d=>[d.status,d.settlePrice,d.deliveryCharge,d.installationCharge,d.remoteAreaCharge,d.submissionReady]),
    [['HOLD',116580,3000,0,3000,false],['HOLD',116580,3000,0,3000,false]]);
  const [group]=reviewGroups(result.details.map(d=>({...d,orderGroup:1,vendor:'eroum'})),[]);
  assert.equal(group.status,'HOLD'); assert.equal(group.amountConflict,false);
  assert.deepEqual(group.amounts,{total:116580,fee:3000,installation:0,remoteArea:3000});
  const conflict=reviewGroups([{lineNo:1,status:'HOLD',orderGroup:1,settlePrice:10,deliveryCharge:0,installationCharge:0},
    {lineNo:2,status:'HOLD',orderGroup:1,settlePrice:10,deliveryCharge:0,installationCharge:5}],[]);
  assert.equal(conflict[0].amountConflict,true);
  const unsafe=await runQueueVendor('eroum',[{rows:[{lineNo:1}]}],{env,spawn:()=>{
    const c=new EventEmitter(); c.stdout=new PassThrough(); c.stderr=new PassThrough();
    c.stdin=new Writable({ write(_,__,done){ done(); setImmediate(()=>{
      c.stdout.write(JSON.stringify({event:'prepared',cartVerified:true,details:[{lineNo:1,status:'HOLD',reason:'합성',
        settlePrice:10,deliveryCharge:0,installationCharge:-1,remoteAreaCharge:'3000'}]})+'\n');
      setImmediate(()=>c.emit('close',0)); }); }});
    return c; }});
  assert.equal(unsafe.details[0].installationCharge,undefined); assert.equal(unsafe.details[0].remoteAreaCharge,undefined);
});

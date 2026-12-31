// 실제 요청 없는 승인·원장·행 잠금·브리지 및 Playwright 차단 회귀 시험.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { httpSubmitAllowed, usesHttp, planOrders, submissionProblem, submitOnePrepared, runnableHttpJob, EROUM_OPTION_UNVERIFIED_REASON } from './b2b-orders.mjs';
import { submissionContent, approvedAmount, approvalAmountProblem } from './order-approval.mjs';
import { eligible } from './local-daemon.mjs';
import { runQueueVendor, prepareHttpJob } from './b2b-queue.mjs';
import { workerHarness } from '../../tools/helpers/order-worker-harness.mjs';

const env = { ENABLE_B2B_HTTP_CART:'true', ENABLE_EROUM_HTTP_PREPARE:'true', ENABLE_B2B_HTTP_SUBMIT:'true',
  B2B_HTTP_SUBMIT_VENDORS:'bofeel,eroum', EROUM_REFERENCE_PAYMENT_CONFIRMED:'true',
  FINAL_SUBMISSION_APPROVAL_KEY:'모의 승인 코드 시험 전용 값', EROUM_LOGIN_ID:'mock', EROUM_LOGIN_PASSWORD:'mock' };
const amount = { vendor:'eroum',settlePrice:120,deliveryCharge:20,installationCharge:0,remoteAreaCharge:0,paymentMethod:'월 마감 정산' };
function job() {
  const value={ id:'mock-eroum',sourceSystem:'이로움',filename:'20261229_시험.xlsx',selectedSheet:'발주',
    sourceWorkbook:{filename:'20261229_시험.xlsx',sheets:[{name:'발주',state:'visible'}]},
    status:'RUNNING',executionMode:'SUBMIT',claimedFromStatus:'SUBMIT_QUEUED',
    rows:[{lineNo:1,sourceSheet:'발주',sourceSystem:'이로움',productName:'DYJ-03',quantity:1,
      recipientName:'시험',recipientPhone:'01000000000',zipcode:'04524',address:'시험로 1',addressDetail:'',memo:'',status:'READY'}],
    report:{details:[{lineNo:1,...amount}]},dashboardReview:{decision:'ACCEPTED',reviewedFromStatus:'REVIEWED',finalSubmissionApproved:true,
      finalSubmissionApprovedAt:new Date().toISOString(),submissionRequestId:'mock-request'} };
  return sign(value);
}
function sign(value) {
  const prefix=`${value.id}:${value.dashboardReview.submissionRequestId}:`,key=env.FINAL_SUBMISSION_APPROVAL_KEY;
  value.dashboardReview.approvalProof=createHash('sha256').update(prefix+key).digest('hex');
  value.dashboardReview.contentApprovalProof=createHash('sha256').update(prefix+submissionContent(value)+':'+key).digest('hex');
  return value;
}
const prepared=value=>({submissionReady:true,sourceKeys:planOrders(value).rows.map(r=>r.sourceKey),details:[{lineNo:1,...amount}]});

test('이로움 스위치·업체 목록·기존 결제 확인·승인 없이는 원장·전송을 호출하지 않는다',async()=>{
  assert.equal(httpSubmitAllowed('eroum',{}),false);
  for(const kind of ['switch','list','reference','approval']) {
    const value=job(),flags={...env},events=[];
    if(kind==='switch')delete flags.ENABLE_B2B_HTTP_SUBMIT;
    if(kind==='list')flags.B2B_HTTP_SUBMIT_VENDORS='bofeel';
    if(kind==='reference')delete flags.EROUM_REFERENCE_PAYMENT_CONFIRMED;
    if(kind==='approval')value.dashboardReview.finalSubmissionApproved=false;
    const result=await submitOnePrepared({job:value,prepared:prepared(value),env:flags,reserveLedger:async()=>{events.push('예약');return true;},
      lockRow:async()=>{events.push('잠금');return true;},record:async()=>{},transport:async()=>{events.push('전송');}});
    assert.equal(result.state,'HOLD');assert.deepEqual(events,[]);
  }
});

test('원장 예약·행 잠금 다음에 한 번 전송하며 재실행과 UNKNOWN은 자동 재전송하지 않는다',async()=>{
  for(const kind of ['normal','ledger','lock','unknown']) {
    const value=job(),events=[];let used=false;
    const args={job:value,prepared:prepared(value),env,
      reserveLedger:async()=>{events.push('예약');if(used||kind==='ledger')return false;used=true;return true;},
      lockRow:async()=>{events.push('잠금');return kind!=='lock';},record:async(_,v)=>events.push(v.state),
      transport:async()=>{events.push('전송');return kind==='unknown'?{state:'UNKNOWN'}:{state:'SUBMITTED',orderNumber:'2026122900000001'};}};
    const result=await submitOnePrepared(args);
    assert.equal(result.state,kind==='normal'?'SUBMITTED':kind==='unknown'?'UNKNOWN':'HOLD');
    assert.deepEqual(events,kind==='ledger'?['예약']:kind==='lock'?['예약','잠금']:['예약','잠금','전송',result.state]);
    await submitOnePrepared(args);assert.equal(events.filter(v=>v==='전송').length,kind==='normal'||kind==='unknown'?1:0);
  }
});

test('결제·설치비·도서산간비 승인 증명과 같은 배송지 같은 상품·옵션 중복 보류를 고정하고 금액·상품·주소 변경을 거부한다',async()=>{
  for(const key of ['paymentMethod','installationCharge','remoteAreaCharge']) {
    const value=job(),before=submissionContent(value);value.report.details[0][key]=key==='paymentMethod'?'카드':1;
    assert.notEqual(submissionContent(value),before);assert(approvalAmountProblem(value));assert(submissionProblem(value,env));
  }
  for(const key of ['settlePrice','deliveryCharge']) {
    const value=job(),ready=prepared(value);ready.details[0][key]++;
    const result=await submitOnePrepared({job:value,prepared:ready,env,reserveLedger:()=>assert.fail('금액 변경 후 원장 금지'),lockRow:async()=>true,record:async()=>{},transport:()=>assert.fail()});
    assert.equal(result.state,'HOLD');
  }
  for(const key of ['address','productName']){const value=job();value.rows[0][key]+='변경';assert(submissionProblem(value,env));}
  const multi=job();multi.rows.push({...multi.rows[0],lineNo:2});sign(multi);assert.match(submissionProblem(multi,env),/같은 상품·옵션이 2행 이상/);
});

test('이로움은 저장된 브라우저 세션이 있어도 HTTP만 사용하며 예전 제출 함수는 부작용 없이 차단한다',async()=>{
  for(const flags of [{},env,{...env,EROUM_STORAGE_STATE_JSON:'모의값'}])assert.equal(usesHttp(job(),flags),true);
  assert.equal(runnableHttpJob({...job(),status:'SUBMIT_QUEUED'},env),true);
  assert.equal(eligible('mock-eroum',{...job(),status:'SUBMIT_QUEUED'},env),true);
  assert.equal(eligible('mock-eroum',{...job(),status:'SUBMIT_QUEUED'},{...env,B2B_HTTP_SUBMIT_VENDORS:'bofeel'}),false);
  const source=readFileSync(new URL('./src/index.ts',import.meta.url),'utf8').replace(/\r\n/g,'\n');
  const body=source.split('async function submitEroumOrder(')[1].split('\n}\n')[0];
  assert.match(body,/영구 차단/);assert.doesNotMatch(body,/\.click\(|dialog\.accept|reserveSubmission|candidateOrderNumber/);
  const jobs={'mock-eroum':{...job(),status:'SUBMIT_QUEUED'}};let calls=0;
  const h=await workerHarness(jobs,{...env,ORDER_JOB_ID:'mock-eroum',EROUM_STORAGE_STATE_JSON:'모의값'},async()=>{calls++;return {canSubmit:false,details:[{lineNo:1,status:'HOLD',reason:'합성 중단'}]};});
  await h.run();assert.equal(calls,1);assert.equal(jobs['mock-eroum'].report.transport,'HTTP');
});

test('PREPARE는 제출 명령 없이 한 행 승인 정보를 유지하고 SUBMIT 브리지는 잠금 콜백 뒤 한 명령만 보낸다',async()=>{
  for(const submitMode of [false,true]) {
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();const commands=[];let childEnv;
    child.stdin=new Writable({write(chunk,_,done){const command=JSON.parse(chunk);commands.push(command);queueMicrotask(()=>{
      child.stdout.write(JSON.stringify(command.groups?{event:'prepared',cartVerified:true,preparationReady:true,submissionReady:true,sourceKeys:['source'],
        details:[{lineNo:1,status:'READY',reason:'결제: 월 마감 정산, 설치비 0원',...amount}]}:{event:'submitted',state:'SUBMITTED',orderNumber:'2026122900000001',optionUnverified:true})+'\n');});done();}});
    child.stdin.on('finish',()=>queueMicrotask(()=>child.emit('close',0)));
    const result=await runQueueVendor('eroum',[{rows:[{lineNo:1}]}],{env,submitMode,spawn:(_,__,opts)=>{childEnv=opts.env;return child;},
      onPrepared:async(ready,send)=>{assert(submitMode);assert(ready.submissionReady);return send();}});
    assert.equal(result.submissionReady,true);assert.equal(result.details[0].paymentMethod,'월 마감 정산');assert.equal(commands.length,submitMode?2:1);
    assert.equal(childEnv.EROUM_REFERENCE_PAYMENT_CONFIRMED,submitMode?'true':undefined);
    assert.equal(childEnv.FINAL_SUBMISSION_APPROVAL_KEY,undefined);
    if (submitMode) assert.equal(result.submission.optionUnverified,true);
  }
});

test('상세 옵션 미표시 사유는 저장·최종 보고·재실행 결과에 유지하고 uid나 원문 사유를 받지 않는다',async()=>{
  const value=job(),saved={};
  const result=await prepareHttpJob(value,{env,readSubmissions:async()=>null,reserveLedger:async()=>true,lockRow:async()=>true,
    record:async(lineNo,result)=>{saved[lineNo]=result;},
    runVendor:async(_,__,options)=>({submissionReady:true,details:prepared(value).details.map(d=>({...d,status:'READY',reason:'합성 준비'})),
      submission:await options.onPrepared(prepared(value),async()=>({state:'SUBMITTED',orderNumber:'2026122900000001',optionUnverified:true,reason:'받으면 안 되는 원문'}))})});
  assert.equal(saved[1].reason,EROUM_OPTION_UNVERIFIED_REASON);assert.equal(saved[1].optionUnverified,true);
  assert.match(result.details[0].reason,/옵션은 상세 화면에 표시되지 않아 확인하지 못함/);
  assert(!JSON.stringify(result).includes('받으면 안 되는 원문'));
  const repeated=await prepareHttpJob(value,{env,readSubmissions:async()=>saved,runVendor:()=>assert.fail('이미 접수한 주문 재전송 금지')});
  assert.match(repeated.details[0].reason,/옵션은 상세 화면에 표시되지 않아 확인하지 못함/);
});

test('이로움 한 행 준비가 운영 확정 가능 결과로 이어진다',async()=>{
  const value={...job(),executionMode:'PREPARE'};
  const result=await prepareHttpJob(value,{env,runVendor:async()=>({submissionReady:true,details:[{lineNo:1,status:'READY',reason:'합성 준비',...amount}]})});
  assert.equal(result.canSubmit,true);assert.equal(result.details[0].paymentMethod,'월 마감 정산');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import ExcelJS from 'exceljs';
import { File } from 'node:buffer';
import { HEADERS } from './core.mjs';

test('운영 화면은 다중 파일 업로드 후 검토 전 발송을 막고 명시적 클릭으로만 요청한다',async()=>{
  let cursor=0;const slots=[];const requests=[];
  const state=initial=>{const index=cursor++;if(!(index in slots)) slots[index]=initial;return [slots[index],v=>{slots[index]=typeof v === 'function'?v(slots[index]):v;}];};
  const context={React,Uint8Array,deliverySchedule:[],btoa:s=>Buffer.from(s,'binary').toString('base64'),Button:()=>null,
    useState:state,useRef:initial=>state({current:initial})[0],
    fetch:async(url,options)=>{
      const body=options?.body ? JSON.parse(options.body):null;requests.push({url,body});
      return {ok:true,json:async()=>url.endsWith('/drafts') ? [{id:'draft-1',filename:body.files[0].filename,subject:'합성 제목',body:'합성 본문',sheets:[],testTo:'self@example.invalid'}] : url.endsWith('/send') ? {status:'DRY_RUN'} : []};
    }};
  const source=(await readFile('app/ims-mail-page.tsx','utf8')).replace(/^import .*;\r?\n/gm,'').replace('export default function ImsMailPage','function ImsMailPage');
  vm.createContext(context);vm.runInContext(ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText,context);
  const render=()=>{cursor=0;return context.ImsMailPage();};
  const nodes=tree=>!tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree,...nodes(tree.props?.children)];
  let tree=render();const input=nodes(tree).find(n=>n.props?.multiple);
  assert.ok(input);assert.equal(requests.length,0);
  const book=new ExcelJS.Workbook();book.addWorksheet('발주서').addRows([HEADERS,['','모의','01000000000','합성 상품',1,'']]);
  const file=new File([await book.xlsx.writeBuffer()],'20261214_직배(보필) 발주서.xlsx');
  input.props.onChange({target:{files:[file]},currentTarget:{value:'파일'}});
  for(let i=0;i<50 && !requests.length;i++) await new Promise(r=>setTimeout(r,5));
  await new Promise(r=>setTimeout(r,5));tree=render();
  assert.equal(requests.length,1);assert.ok(requests[0].url.endsWith('/drafts'));
  const findSend=()=>nodes(tree).find(n=>n.type===context.Button && n.props.children === '검토 후 모의 발송');
  assert.equal(findSend().props.disabled,true);
  assert.equal(requests[0].body.autoSend,true);
  const check=nodes(tree).find(n=>n.type==='input' && n.props.type === 'checkbox' && n.props['aria-label'] !== '업로드 후 자동 발송');
  check.props.onChange({target:{checked:true}});tree=render();
  assert.equal(findSend().props.disabled,false);
  await findSend().props.onClick();await new Promise(r=>setTimeout(r,10));tree=render();
  assert.equal(requests[1].body.reviewed,true);assert.equal(requests[1].body.mode,'dry-run');assert.equal(requests[1].body.id,'draft-1');
  assert.equal(findSend().props.disabled,true);
});

test('자동 발송 결과는 업로드 직후 표시하고 같은 초안의 수동 발송을 막으며 끄면 요청에 담지 않는다',async()=>{
  let cursor=0;const slots=[];const requests=[];
  const state=initial=>{const index=cursor++;if(!(index in slots)) slots[index]=initial;return [slots[index],v=>{slots[index]=typeof v === 'function'?v(slots[index]):v;}];};
  const context={React,Uint8Array,deliverySchedule:[],btoa:s=>Buffer.from(s,'binary').toString('base64'),Button:()=>null,
    useState:state,useRef:initial=>state({current:initial})[0],
    fetch:async(url,options)=>{
      const body=options?.body ? JSON.parse(options.body):null;requests.push({url,body});
      return {ok:true,json:async()=>url.endsWith('/drafts') ? [
        {id:'auto-1',filename:body.files[0].filename,provider:'outlook',subject:'합성 제목',body:'합성 본문',sheets:[],auto:{status:'DRY_RUN',mode:'dry-run'}},
        {id:'skip-1',filename:'다른 파일.xlsx',provider:'gmail',subject:'합성 제목',body:'합성 본문',sheets:[],auto:{skipped:'경고가 있어 자동 발송하지 않았습니다.'}},
      ] : url.endsWith('/history') ? [{id:'h1',at:'2026-12-28T00:00:00Z',provider:'outlook',mode:'dry-run',status:'DRY_RUN',trigger:'auto'}] : []};
    }};
  const source=(await readFile('app/ims-mail-page.tsx','utf8')).replace(/^import .*;\r?\n/gm,'').replace('export default function ImsMailPage','function ImsMailPage');
  vm.createContext(context);vm.runInContext(ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText,context);
  const render=()=>{cursor=0;return context.ImsMailPage();};
  const nodes=tree=>!tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree,...nodes(tree.props?.children)];
  const text=tree=>!tree ? '' : typeof tree === 'string' || typeof tree === 'number' ? String(tree) : Array.isArray(tree) ? tree.map(text).join('') : text(tree.props?.children);
  const book=new ExcelJS.Workbook();book.addWorksheet('발주서').addRows([HEADERS,['','모의','01000000000','합성 상품',1,'']]);
  const file=new File([await book.xlsx.writeBuffer()],'20261214_직배(안앤락_오전) 발주서.xlsx');
  let tree=render();
  nodes(tree).find(n=>n.props?.multiple).props.onChange({target:{files:[file]},currentTarget:{value:'파일'}});
  for(let i=0;i<50 && requests.length<2;i++) await new Promise(r=>setTimeout(r,5));
  await new Promise(r=>setTimeout(r,5));tree=render();
  assert.equal(requests[0].body.autoSend,true);assert.ok(requests[1].url.endsWith('/history'));
  const page=text(tree);
  assert.match(page,/자동 모의 발송 · DRY_RUN/);assert.match(page,/회사 Outlook/);assert.match(page,/Gmail\(외부메일\)/);
  assert.match(page,/자동 발송 안 함: 경고가 있어/);assert.match(page,/모의 발송\(자동\)/);
  const reviews=nodes(tree).filter(n=>n.type==='input' && n.props.type === 'checkbox' && n.props['aria-label'] !== '업로드 후 자동 발송');
  assert.equal(reviews[0].props.disabled,true,'자동 발송된 초안은 다시 보낼 수 없다');
  assert.equal(reviews[1].props.disabled,false,'자동 발송하지 않은 초안은 사람이 검토할 수 있다');
  const toggle=nodes(tree).find(n=>n.props?.['aria-label'] === '업로드 후 자동 발송');
  toggle.props.onChange({target:{checked:false}});tree=render();
  nodes(tree).find(n=>n.props?.multiple).props.onChange({target:{files:[file]},currentTarget:{value:'파일'}});
  for(let i=0;i<50 && requests.length<3;i++) await new Promise(r=>setTimeout(r,5));
  assert.equal(requests[2].body.autoSend,false);
});

test('시트 선택 재업로드는 자동 발송을 요청하지 않는다',async()=>{
  let cursor=0;const slots=[];const requests=[];
  const state=initial=>{const index=cursor++;if(!(index in slots)) slots[index]=initial;return [slots[index],v=>{slots[index]=typeof v === 'function'?v(slots[index]):v;}];};
  const context={React,Uint8Array,deliverySchedule:[],btoa:s=>Buffer.from(s,'binary').toString('base64'),Button:()=>null,
    useState:state,useRef:initial=>state({current:initial})[0],
    fetch:async(url,options)=>{
      const body=options?.body ? JSON.parse(options.body):null;requests.push({url,body});
      return {ok:true,json:async()=>[{filename:body.files[0].filename,vendor:'안앤락',needsSheet:!body.files[0].selectedSheet,sheets:[{name:'발주서',state:'visible',rows:2,headers:[]},{name:'참고',state:'visible',rows:1,headers:[]}]}]};
    }};
  const source=(await readFile('app/ims-mail-page.tsx','utf8')).replace(/^import .*;\r?\n/gm,'').replace('export default function ImsMailPage','function ImsMailPage');
  vm.createContext(context);vm.runInContext(ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText,context);
  const render=()=>{cursor=0;return context.ImsMailPage();};
  const nodes=tree=>!tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree,...nodes(tree.props?.children)];
  const book=new ExcelJS.Workbook();book.addWorksheet('발주서').addRows([HEADERS,['','모의','01000000000','합성 상품',1,'']]);book.addWorksheet('참고');
  const file=new File([await book.xlsx.writeBuffer()],'20261214_직배(안앤락)_오전 발주서.xlsx');
  let tree=render();
  nodes(tree).find(n=>n.props?.multiple).props.onChange({target:{files:[file]},currentTarget:{value:'파일'}});
  for(let i=0;i<50 && !requests.length;i++) await new Promise(r=>setTimeout(r,5));
  await new Promise(r=>setTimeout(r,5));tree=render();
  assert.equal(requests[0].body.autoSend,true);
  nodes(tree).find(n=>n.type==='select').props.onChange({target:{value:'발주서'}});
  for(let i=0;i<50 && requests.length<2;i++) await new Promise(r=>setTimeout(r,5));
  assert.equal(requests[1].body.files[0].selectedSheet,'발주서');assert.equal(requests[1].body.autoSend,false);
});

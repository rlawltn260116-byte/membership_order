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
  const context={React,Uint8Array,btoa:s=>Buffer.from(s,'binary').toString('base64'),Button:()=>null,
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
  const check=nodes(tree).find(n=>n.type==='input' && n.props.type === 'checkbox');
  check.props.onChange({target:{checked:true}});tree=render();
  assert.equal(findSend().props.disabled,false);
  await findSend().props.onClick();await new Promise(r=>setTimeout(r,10));tree=render();
  assert.equal(requests[1].body.reviewed,true);assert.equal(requests[1].body.mode,'dry-run');assert.equal(requests[1].body.id,'draft-1');
  assert.equal(findSend().props.disabled,true);
});

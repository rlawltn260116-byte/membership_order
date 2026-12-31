// 확인한 업체 계산 함수만 네트워크 없는 별도 VM에서 실행한다.
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function calculationSource(source) {
  source = source.replace(/\r\n/g, '\n');
  const start = source.indexOf('function calculate_order_price()');
  const end = source.indexOf('var addr1_timer', start);
  const helper = /function is_part_ca_id\([^)]*\)\s*\{[^}]+\}/.exec(source)?.[0];
  if (start < 0 || end < start || !helper) throw Error('계산 구조 변경');
  return helper.trim() + '\n' + source.slice(start, end).trim();
}

// 12-30 새 간편 주문서에서 읽은 소스의 해시. 하나라도 바뀌면 실행하지 않고 HOLD한다(예전 화면 해시는 지웠다).
const VERIFIED_EROUM_CALCULATION = '0efc7433a940c06076a4024ac8e724c95608011fc02d98759d8e7c8cf85731f2';
const VERIFIED_EROUM_INLINE = '6b53b111b03b511f032ffb84f795c31ddf25d1490314754178fd38a331287d4d';
const VERIFIED_EROUM_HELPERS = '1b910b3a73f1f0d73d1048d8f2939aaf981aefde9bc61ed49ae5206064379260';
const VERIFIED_EROUM_SUMMARY = 'b0d3e8ab240a00895304866a4a015262efa21512531f0f2bd498a00f5958193c';
const VERIFIED_REMOTE_ASSET = '6f07243861b4acd52259adac00f3f7eee0bf2c1404d63b669f3dc46ea4a26d50';
const VERIFIED_BOFEEL = '44886b561b9f34178bc9cc96346a6d7635d61df8f7f66a789ba0a0b49fe03e63';
export class SourceChanged extends Error {}
export function remoteAreaSource(source) {
  source = source.replace(/\r\n/g, '\n');
  const start = source.indexOf('var remote_area_status');
  const end = source.indexOf('var mb_level', start);
  if (start < 0 || end < start || source.indexOf('var remote_area_status', start + 1) >= 0) throw new SourceChanged('도서산간 계산 구조 변경');
  return source.slice(start, end).trim();
}
// 'function 이름(' 줄부터 같은 들여쓰기의 닫는 중괄호 줄까지(한 줄 함수는 그 줄). Python 계약 검사와 같은 규칙.
export function functionBlock(source, name) {
  source = source.replace(/\r\n/g, '\n');
  const pattern = new RegExp('^([ \\t]*)function ' + name + '\\([^\\n]*$', 'gm');
  const starts = [...source.matchAll(pattern)];
  if (starts.length !== 1) throw new SourceChanged('계산 함수 중복·누락');
  const [line, indent] = starts[0];
  const open = (line.match(/\{/g) || []).length, close = (line.match(/\}/g) || []).length;
  if (open && open === close && line.trimEnd().endsWith('}')) return line.trim();
  if (!line.trimEnd().endsWith('{')) throw new SourceChanged('계산 함수 구조 변경');
  const rest = source.slice(starts[0].index + line.length);
  const end = new RegExp('^' + indent + '\\}\\s*$', 'm').exec(rest);
  if (!end) throw new SourceChanged('계산 함수 끝 미확인');
  return source.slice(starts[0].index, starts[0].index + line.length + end.index + end[0].length).trim();
}
export function bofeelCalculationSource(source) {
  source = source.replace(/\r\n/g, '\n');
  const start = source.indexOf('function gd_set_real_settle_price(');
  const end = source.indexOf('function gd_settlekind_toggle()', start);
  if (start < 0 || end < start) throw Error('계산 구조 변경');
  return source.slice(start, end).trim();
}
const digest = text => createHash('sha256').update(text).digest('hex');
export function renderAmount(input) {
  return input.vendor === 'bofeel' ? renderBofeel(input) : renderEroum(input);
}
// 보필은 기존 승인 소스와 같은 동작을 그대로 쓴다(12-30 이로움 변경과 무관).
function renderBofeel(input) {
  const bofeel = true, remote = false, remoteSetup = '';
  const source = bofeelCalculationSource(input.source);
  if (digest(source.replace(/\b\d+(?:\.\d+)?\b/g, '0')) !== VERIFIED_BOFEEL) throw new SourceChanged('계산 소스 변경');
  const level = '1';
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate',
  });
  // 외부 객체·함수·파일·프로세스·HTTP API를 VM에 제공하지 않는다.
  const setup = `
    const input = JSON.parse(${JSON.stringify(JSON.stringify({ fields: input.fields, obj: input.obj ?? {}, quotes: input.quotes ?? {}, level: Number(level) }))});
    const globalFields = input.fields.map(x => [...x]), display = {}, requests = [];
    const rows = [];
    for (const pair of globalFields) {
      if (pair[0] === 'it_id[]') rows.push({ row: true, fields: [] });
      if (rows.length && pair[0].endsWith('[]')) rows.at(-1).fields.push(pair);
    }
    const objects = Array.isArray(input.obj) ? input.obj : [input.obj];
    const objectFor = row => objects.find(obj => obj.it_id === row.fields.find(p => p[0] === 'it_id[]')?.[1]);
    class Query {
      constructor(kind, key, row=null) { this.kind=kind; this.key=key; this.row=row; this.length=kind==='rows'?rows.length:kind==='fieldrow'?1:0; }
      each(fn) { if(this.kind==='rows') rows.forEach((row,i)=>fn.call(row,i,row)); return this; }
      eq(index) { if(!rows[index]) throw Error('상품 행 범위 변경'); return new Query('row',undefined,rows[index]); }
      find(selector) { return query(selector, this.row); }
      val(value) {
        if(this.kind==='empty') return undefined;
        const pairs=this.kind==='fieldrow'?this.row.fields:globalFields;
        const key=this.kind==='display' && this.key?.startsWith('#')?this.key.slice(1):this.key;
        if(value===undefined) return pairs.find(x=>x[0]===key)?.[1];
        for(const pair of pairs) if(pair[0]===key) pair[1]=String(value);
        return this;
      }
      data(key) {
        if(this.kind!=='option') return undefined;
        const id=this.row.fields.find(p=>p[0]==='io_id[]')?.[1];
        const option=objectFor(this.row)?.options?.filter(o=>o.io_id===id);
        if(option?.length!==1) throw Error('선택 옵션 미확인');
        return option[0][key==='price'?'io_price':key];
      }
      text(value) { if(value===undefined) return display[this.key] ?? ''; display[this.key]=String(value); return this; }
      html(value) { return this.text(value); }
      removeClass() { return this; }
      addClass() { return this; }
      hide() { return this; }
      show() { return this; }
      click() { throw Error('쿠폰 분기 미지원'); }
      change() { throw Error('포인트 분기 미지원'); }
    }
    function query(selector, row=null) {
      if(typeof selector!=='string') return selector?.row?new Query('row',undefined,selector):selector;
      if(selector==='#so_item_list li') return new Query('rows');
      if(selector.startsWith('select')) {
        if(!row || !objectFor(row)?.options?.length) return new Query('empty');
        return selector.includes('option:selected') ? new Query('option',undefined,row) : new Query('fieldrow','io_id[]',row);
      }
      const name=/name=["']?([A-Za-z_][A-Za-z0-9_]*(?:\\[\\])?)/.exec(selector)?.[1];
      if(name) return new Query(row?'fieldrow':'field',name,row);
      return new Query('display',selector);
    }
    // 보필은 기존 Query 동작을 그대로 사용한다. 이로움의 행·옵션·ID 필드
    // 확장이 보필 승인 소스의 읽기·쓰기 의미를 바꾸지 않도록 분리한다.
    const legacyRowFields = globalFields.filter(([k]) => k.endsWith('[]'));
    const legacyRow = {row:true};
    class LegacyQuery {
      constructor(kind, key) { this.kind=kind; this.key=key; this.length=kind==='rows'?1:0; }
      each(fn) { if(this.kind==='rows') fn.call(legacyRow,0,legacyRow); return this; }
      eq() { return new LegacyQuery('row'); }
      find(selector) { return legacyQuery(selector, true); }
      val(value) {
        if(this.kind==='empty') return undefined;
        const pairs=this.kind==='fieldrow'?legacyRowFields:globalFields;
        if(value===undefined) return pairs.find(x=>x[0]===this.key)?.[1];
        for(const pair of pairs) if(pair[0]===this.key) pair[1]=String(value);
        return this;
      }
      data() { return undefined; }
      text(value) { if(value===undefined) return display[this.key] ?? ''; display[this.key]=String(value); return this; }
      html(value) { return this.text(value); }
      removeClass() { return this; }
      addClass() { return this; }
      hide() { return this; }
      show() { return this; }
      click() { throw Error('쿠폰 분기 미지원'); }
      change() { throw Error('포인트 분기 미지원'); }
    }
    function legacyQuery(selector, inRow=false) {
      if(typeof selector!=='string') return selector===legacyRow?new LegacyQuery('row'):selector;
      if(selector==='#so_item_list li') return new LegacyQuery('rows');
      if(selector.startsWith('select')) return new LegacyQuery('empty');
      const name=/name=["']?([A-Za-z_][A-Za-z0-9_]*(?:\\[\\])?)/.exec(selector)?.[1];
      if(name) return new LegacyQuery(inRow?'fieldrow':'field',name);
      return new LegacyQuery('display',selector);
    }
    const $=${bofeel ? 'legacyQuery' : 'query'};
    $.ajaxSetup=()=>{};
    $.post=(path,data,callback)=>{
      if(!['./ajax.od_send_cost.php','./ajax.installation_cost.php'].includes(path)) throw Error('계산 외 호출');
      requests.push({path,data});
      const quote=input.quotes[path] ?? 0;
      if(typeof callback==='function') callback(quote);
      return {done(fn){fn(quote);return this;},fail(){return this;}};
    };
    ${remote ? `$.ajax=options=>{
      if(options.url!=='./ajax.remote_area_quote.php' || options.type!=='POST' || options.dataType!=='json' || options.async!==true)
        throw Error('도서산간 견적 외 호출');
      requests.push({path:options.url,data:options.data});
      const quote=input.quotes[options.url] ?? {status:true,message:'',data:{remote_area_fee:0,region_type:'normal'}};
      return {done(fn){fn(quote);return this;},fail(){return this;}};
    };` : ''}
    const number_format=String, mb_level=input.level, item_sale_obj={};
    const gd_money_format=String, gd_add_money_format=String;
    const _={isUndefined:x=>x===undefined};
    const numeral=x=>({format:()=>String(x),unformat:y=>Number(String(y).replace(/,/g,''))});
    for(const obj of objects) {
      item_sale_obj[obj.it_id]={};
      for(const key of ['it_sale_cnt','it_sale_percent','it_sale_percent_great'])
        item_sale_obj[obj.it_id][key]=['','_02','_03','_04','_05'].map(s=>obj[key+s]);
    }
    const alert=()=>{throw Error('계산 경고');};
  `;
  vm.runInContext(setup + '\n' + remoteSetup + '\n' + source + (bofeel ? '\ngd_set_real_settle_price();' : '\ncalculate_order_price();'), context, { timeout: 1000 });
  return JSON.parse(vm.runInContext('JSON.stringify({fields:globalFields,display,requests})', context, { timeout: 1000 }));
}

// 12-30 새 간편 주문서. 화면의 계산 원문(calculate_order_price·도서산간 인라인·우대할인 조회)을 그대로 실행하고,
// 합계 표시(sd_render_summary)는 원문 해시를 고정한 뒤 같은 식으로 기록한다. DOM은 아래 선택자만 흉내 낸다.
export const EROUM_ROW_FIELDS = ['it_id[]','it_price[]','it_buy_min_qty[]','it_buy_max_qty[]','it_buy_inc_qty[]','it_sc_type[]',
  'it_sc_qty[]','it_sc_minimum[]','it_sc_price[]','it_even_odd[]','it_even_odd_price[]','io_type[]','io_price[]','ca_id[]',
  'ca_id2[]','ca_id3[]','ca_id_delivery[]','cp_price[]','stock_status[]','ct_price[]','io_id[]','prodMemo[]','ct_qty[]'];
const EROUM_DECLARATIONS = ['var item_sale_obj = {};', 'var sd_summary = {coupon: 0, delivery: 0, install: 0};',
  'var sd_vip_seq = 0, sd_vip_timer = null;', 'var order_total_base = 0;'];
export function eroumSources(source) {
  source = source.replace(/\r\n/g, '\n');
  for (const line of EROUM_DECLARATIONS) if (source.split(line).length !== 2) throw new SourceChanged('계산 선언 변경');
  const levels = [...source.matchAll(/var\s+mb_level\s*=\s*(\d+)\s*;/g)];
  if (levels.length !== 1) throw new SourceChanged('회원 가격 분기 변경');
  return {
    calculation: functionBlock(source, 'is_part_ca_id') + '\n' + functionBlock(source, 'calculate_order_price'),
    inline: remoteAreaSource(source),
    helpers: ['sd_number', 'sd_won', 'sd_minus', 'sd_rows', 'sd_vip_refresh'].map(name => functionBlock(source, name)).join('\n'),
    summary: functionBlock(source, 'sd_render_summary'),
    level: Number(levels[0][1]),
  };
}
export function eroumDigests(source) {
  const parts = eroumSources(source);
  return { calculation: digest(parts.calculation), inline: digest(parts.inline), helpers: digest(parts.helpers), summary: digest(parts.summary) };
}
function renderEroum(input) {
  const parts = eroumSources(input.source);
  const asset = typeof input.remoteSource === 'string' ? input.remoteSource.replace(/\r\n/g, '\n').trim() : '';
  if (digest(parts.calculation) !== VERIFIED_EROUM_CALCULATION || digest(parts.inline) !== VERIFIED_EROUM_INLINE ||
      digest(parts.helpers) !== VERIFIED_EROUM_HELPERS || digest(parts.summary) !== VERIFIED_EROUM_SUMMARY ||
      digest(asset) !== VERIFIED_REMOTE_ASSET) throw new SourceChanged('이로움 계산 소스 변경');
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate',
  });
  // 외부 객체·함수·파일·프로세스·HTTP API를 VM에 제공하지 않는다. 모르는 선택자·호출은 예외로 멈춘다.
  const setup = `
    const input = JSON.parse(${JSON.stringify(JSON.stringify({ fields: input.fields, obj: input.obj ?? [], quotes: input.quotes ?? {}, level: parts.level, rowFields: EROUM_ROW_FIELDS }))});
    const globalFields = input.fields.map(x => [...x]), display = {}, requests = [];
    const rows = [];
    for (let i = 0; i < globalFields.length; i++) {
      if (globalFields[i][0] !== 'it_id[]') { if (input.rowFields.includes(globalFields[i][0])) throw Error('상품 줄 형식 변경'); continue; }
      const fields = globalFields.slice(i, i + input.rowFields.length);
      if (fields.map(p => p[0]).join('\\n') !== input.rowFields.join('\\n')) throw Error('상품 줄 형식 변경');
      rows.push({ row: true, fields, data: {} });
      i += input.rowFields.length - 1;
    }
    const objects = Array.isArray(input.obj) ? input.obj : [input.obj];
    const objectFor = row => {
      const found = objects.filter(obj => obj.it_id === row.fields[0][1]);
      if (found.length !== 1) throw Error('상품 객체 미확인');
      return found[0];
    };
    const hasOptions = row => Array.isArray(objectFor(row).options) && objectFor(row).options.length > 0;
    const IDS = {'#ofZip':'od_b_zip','#ofAddress':'od_b_addr1','#od_delivery_type':'od_delivery_type',
                 '#od_send_cost':'od_send_cost','#od_installation_cost':'od_installation_cost','#dc_id':'dc_id'};
    class Query {
      constructor(kind, key, row=null, list=[]) { this.kind=kind; this.key=key; this.row=row; this.list=list;
        this.length=kind==='rows'?list.length:(kind==='empty'?0:1); }
      each(fn) { if(this.kind!=='rows') throw Error('목록 아닌 선택자 반복'); this.list.forEach((row,i)=>fn.call(row,i,row)); return this; }
      eq(index) { if(this.kind!=='rows' || !this.list[index]) throw Error('상품 행 범위 변경'); return new Query('row',undefined,this.list[index]); }
      find(selector) { if(this.kind!=='row') throw Error('행 밖 하위 선택자'); return rowQuery(selector, this.row); }
      hasClass(name) { if(this.kind!=='row' || name!=='is_stop') throw Error('모르는 클래스 확인'); return false; }
      data(key, value) {
        if(this.kind==='option') {
          if(value!==undefined) throw Error('옵션 데이터 쓰기');
          const id=this.row.fields[20][1];
          const option=objectFor(this.row).options.filter(o=>o.io_id===id);
          if(option.length!==1) throw Error('선택 옵션 미확인');
          const map={price:'io_price',io_send_cost_type:'io_send_cost_type',io_send_cost:'io_send_cost',io_send_cost_free:'io_send_cost_free'};
          if(!map[key]) throw Error('모르는 옵션 데이터');
          return option[0][map[key]];
        }
        if(this.kind==='empty') { if(value!==undefined) throw Error('없는 요소 쓰기'); return undefined; }
        if(this.kind!=='row' || !['sdAmount','sdBulk','sdVip','sdKey'].includes(key)) throw Error('모르는 행 데이터');
        if(value===undefined) return this.row.data[key];
        this.row.data[key]=value; return this;
      }
      val(value) {
        if(this.kind==='empty') { if(value!==undefined) throw Error('없는 요소 쓰기'); return undefined; }
        if(this.kind==='constant') { if(value!==undefined) throw Error('쿠폰 분기 미지원'); return ''; }
        if(this.kind==='sink') throw Error('표시 요소 값 읽기');
        const pairs=this.kind==='fieldrow'?this.row.fields:globalFields;
        const found=pairs.filter(x=>x[0]===this.key);
        if(found.length!==1) throw Error('필드 개수 변경');
        if(value===undefined) return found[0][1];
        found[0][1]=String(value);
        return this;
      }
      text(value) { if(this.kind!=='sink' || value===undefined) throw Error('모르는 표시 요소'); this.row.data.sale=String(value); return this; }
    }
    function rowQuery(selector, row) {
      if(selector==='.info .sale') return new Query('sink',undefined,row);
      if(selector==='select[name="io_id[]"]') return hasOptions(row) ? new Query('fieldrow','io_id[]',row) : new Query('empty');
      if(selector==='select[name="io_id[]"] option:selected') return hasOptions(row) ? new Query('option',undefined,row) : new Query('empty');
      const name=/^(?:input)?\\[name="([A-Za-z_][A-Za-z0-9_]*\\[\\])"\\]$/.exec(selector)?.[1];
      if(!name || !input.rowFields.includes(name)) throw Error('모르는 행 선택자');
      return new Query('fieldrow',name,row);
    }
    function query(selector) {
      if(selector && selector.row===true) return new Query('row',undefined,selector);
      if(selector instanceof Query) return selector;
      if(selector==='#so_item_list > li' || selector==='#so_item_list > li:not(.is_stop)') return new Query('rows',undefined,null,rows);
      if(selector==='#cp_method') return new Query('constant');
      if(IDS[selector]) return new Query('field',IDS[selector]);
      const name=/^input\\[name="([A-Za-z_][A-Za-z0-9_]*)"\\]$/.exec(selector)?.[1];
      if(name) return new Query('field',name);
      throw Error('모르는 선택자');
    }
    const $=query;
    $.ajaxSetup=options=>{ if(JSON.stringify(options)!=='{"async":false}') throw Error('모르는 ajax 설정'); };
    const settled=(ok,value)=>({done(fn){if(ok)fn(value);return this;},fail(fn){if(!ok)fn(value);return this;}});
    $.post=(path,data,callback,type)=>{
      if(!['./ajax.od_send_cost.php','./ajax.installation_cost.php'].includes(path)) throw Error('계산 외 호출');
      requests.push({path,data});
      const quote=input.quotes[path] ?? 0;
      if(typeof callback==='function') callback(quote);
      return settled(true,quote);
    };
    $.ajax=options=>{
      const keys=Object.keys(options).sort().join(',');
      if(!['./ajax.remote_area_quote.php','./ajax.sales_discount.php'].includes(options.url) || keys!=='async,data,dataType,type,url' ||
         options.type!=='POST' || options.dataType!=='json' || options.async!==true) throw Error('견적 외 호출');
      requests.push({path:options.url,data:options.data});
      if(options.url==='./ajax.remote_area_quote.php') {
        const quote=input.quotes[options.url] ?? {status:true,message:'',data:{remote_area_fee:0,region_type:'normal'}};
        return settled(true,quote);
      }
      const quote=input.quotes[options.url];
      return quote===undefined ? settled(false,{status:0,responseText:''}) : settled(true,quote);
    };
    const setTimeout=(fn,delay)=>{ if(typeof fn!=='function' || delay!==150) throw Error('모르는 지연 실행'); fn(); return 1; };
    const clearTimeout=()=>{};
    const alert=()=>{throw Error('계산 경고');};
    const cancel_coupon=()=>{throw Error('쿠폰 분기 미지원');};
    const mb_level=input.level, item_sale_obj={};
    var sd_summary = {coupon: 0, delivery: 0, install: 0};
    var sd_vip_seq = 0, sd_vip_timer = null;
    var order_total_base = 0;
    for(const obj of objects) {
      item_sale_obj[obj.it_id]={};
      for(const key of ['it_sale_cnt','it_sale_percent','it_sale_percent_great'])
        item_sale_obj[obj.it_id][key]=['','_02','_03','_04','_05'].map(s=>obj[key+s]);
    }
    // sd_render_summary(원문 해시 고정)의 금액 표시 부분과 같은 식. 버튼·배지 등 금액 외 표시는 기록하지 않는다.
    function sd_render_summary(total) {
      let sum=0, bulk=0, vip=0;
      for(const row of rows) { sum+=row.data.sdAmount||0; bulk+=row.data.sdBulk||0; vip+=row.data.sdVip||0; }
      const coupon=sd_summary.coupon;
      display['#ofSum']=sd_won(sum);
      display['#ofOff']=sd_minus(bulk+vip+coupon);
      display['#ofBulk']=sd_minus(bulk);
      display['#ofVip']=sd_minus(vip);
      display['#ofDelivery']=sd_won(sd_summary.delivery);
      display['#ofInstall']=sd_won(sd_summary.install);
      display['#ofIsland']=remote_area_status==='loading' ? '확인 중' : (remote_area_status==='error' ? '-' : sd_won(remote_area_quote.isReady() ? remote_area_quote.fee() : 0));
      display['#ofPay']=sd_won(Math.max(0,total-vip));
      display.remoteStatus=remote_area_status;
    }
  `;
  const program = [setup, asset, parts.helpers, parts.inline, parts.calculation, 'calculate_order_price();'].join('\n');
  vm.runInContext(program, context, { timeout: 1000 });
  return JSON.parse(vm.runInContext(
    'JSON.stringify({fields:globalFields,display,requests,level:mb_level,rows:rows.map(r=>({amount:r.data.sdAmount,bulk:r.data.sdBulk,vip:r.data.sdVip??0,sale:r.data.sale}))})',
    context, { timeout: 1000 }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  // 소스가 학습본과 다르면 종료 코드 2(화면 변경), 그 밖의 실패는 1. 원문·값은 출력하지 않는다.
  try { process.stdout.write(JSON.stringify(renderAmount(JSON.parse(raw)))); }
  catch (error) { process.stderr.write('금액 화면 계산 대조 실패'); process.exitCode = error instanceof SourceChanged ? 2 : 1; }
}

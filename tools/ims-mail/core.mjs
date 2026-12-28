import ExcelJS from 'exceljs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import schedule from '../../worker/order-runner/data/direct-delivery-schedule.json' with { type: 'json' };

export const HEADERS = ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'];
export const MAX_FILE_BYTES = 700_000;
const hash = value => createHash('sha256').update(value).digest('hex');
// 직접 만든 안내 문구만 safe로 표시해 서버가 서비스 응답·주소가 섞인 예외 원문을 화면에 내보내지 않게 한다.
const fail = message => { throw Object.assign(new Error(message), {safe:true}); };
export const safeMessage = (error, fallback = '처리할 수 없습니다. 서버 설정과 발송 기록을 확인하세요.') => error?.safe ? error.message : fallback;
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PROVIDERS = ['outlook', 'gmail'];
export const AUTO_MODES = ['dry-run', 'test'];
export function fileIdentity(filename) {
  const m = /^(20\d{6})_직배\s*\(([^()]+?)\)(?:_(오전|오후))? 발주서\.xlsx$/.exec(filename || '');
  if (!m) fail('IMS 파일 이름 형식을 확인하세요.');
  const inside = /^(.*)_(오전|오후)$/.exec(m[2]);
  if (inside && m[3]) fail('오전·오후 표기가 중복되었습니다.');
  const date = `${m[1].slice(0,4)}-${m[1].slice(4,6)}-${m[1].slice(6)}`;
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date) fail('파일 날짜가 올바르지 않습니다.');
  return {date, vendor: inside?.[1] || m[2], round: inside?.[2] || m[3] || ''};
}
function address(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9.!#$%&'+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) fail('로컬 수신자 설정을 확인하세요.');
  return value.toLowerCase();
}
export function vendorEntries(vendor, round = '') {
  const name = vendor === 'THKC' ? 'THK' : vendor;
  const entries = schedule.schedule.filter(s => s.vendor === name);
  const sameRound = round ? entries.filter(s => s.round === round) : [];
  return sameRound.length ? sameRound : entries;
}
export function mailProvider(vendor, config = {}) {
  // 업체별 경로의 단일 연결 지점. 사용자 지시(11-17·11-18, 12-28 재확인): 시간표에 `외부메일` 표시가 있는
  // 업체는 회사 Outlook으로 보낼 수 없어 Gmail, 나머지는 회사 Outlook이다. 로컬 routes로만 예외를 둔다.
  if(config.routes && Object.hasOwn(config.routes, vendor)) {
    const provider = config.routes[vendor];
    if(!PROVIDERS.includes(provider)) fail('메일 경로는 outlook 또는 gmail만 지원합니다.');
    return provider;
  }
  return vendorEntries(vendor).some(s => /외부메일/.test(s.note || '')) ? 'gmail' : 'outlook';
}
export async function inspectFile(filename, base64, selectedSheet) {
  const identity = fileIdentity(filename);
  if (typeof base64 !== 'string' || !base64.length || base64.length > Math.ceil(MAX_FILE_BYTES/3)*4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) fail('첨부 크기 또는 형식이 올바르지 않습니다.');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_FILE_BYTES) fail('파일은 700KB 이하여야 합니다.');
  const book = new ExcelJS.Workbook();
  try { await book.xlsx.load(bytes); } catch { fail('엑셀 파일을 읽을 수 없습니다.'); }
  if(book.worksheets.length > 20 || book.worksheets.some(s=>s.rowCount > 10000 || s.columnCount > 100)) fail('시트·행·열 한도를 초과했습니다.');
  const sheets = book.worksheets.map(s => ({name:s.name, state:s.state || 'visible', rows:s.actualRowCount,
    headers: HEADERS.filter(h => s.getRows(1, Math.min(s.rowCount, 10))?.some(r => r.values.includes(h)))}));
  const visible = book.worksheets.filter(s => s.state === 'visible');
  if (!visible.length) fail('보이는 시트가 없습니다.');
  if (!selectedSheet && visible.length > 1) return {filename, ...identity, sheets, needsSheet:true};
  const sheet = selectedSheet ? visible.find(s=>s.name === selectedSheet) : visible[0];
  if (!sheet) fail('선택한 시트가 없거나 숨김 상태입니다.');
  // 원본 전체를 첨부하므로 다른 시트도 검토자가 확인할 수 있도록 목록을 보존한다.
  let headerRow = 0;
  sheet.eachRow((row, n) => {
    const values = Array.from({length:sheet.columnCount},(_,i)=>row.getCell(i+1).text.trim());
    if (values.filter(Boolean).join('|') === HEADERS.join('|')) {
      if (headerRow) fail('머리글이 여러 개입니다. 별도 양식을 확인하세요.');
      headerRow = n;
    }
  });
  if (!headerRow) fail('확인되지 않은 열 구성입니다. 공통 IMS 6열 양식만 지원합니다.');
  const matrix = [];
  const indexes = HEADERS.map(h => {
    for(let i=1;i<=sheet.columnCount;i++) if(sheet.getRow(headerRow).getCell(i).text.trim() === h) return i;
  });
  sheet.eachRow((row,n) => {
    if(n <= headerRow) return;
    const values = indexes.map(i=>row.getCell(i).text.trim());
    if (!values.some(Boolean)) return;
    if (!values[3] || !values[4] || !Number.isFinite(Number(values[4])) || Number(values[4]) <= 0) fail(`${n}행의 품명·수량이 비어 있거나 주문 외 행이 있습니다. 원본 확인이 필요합니다.`);
    if(indexes.some(i => row.getCell(i).type === ExcelJS.ValueType.Formula)) fail('수식이 있는 주문 행은 별도 확인이 필요합니다.');
    matrix.push(values);
  });
  if (!matrix.length) fail('발주 행이 없습니다.');
  // 스타일·압축·파일명 변경으로 중복 검사를 우회하지 못하도록 전체 시트 셀 내용을 함께 해시한다.
  const content = book.worksheets.map(s => {
    const rows = []; s.eachRow(r => rows.push(Array.from({length:s.columnCount},(_,i)=>r.getCell(i+1).text.trim())));
    return rows;
  });
  return {filename, ...identity, sheets, selectedSheet:sheet.name, rowCount:matrix.length,
    rawHash:hash(bytes), contentHash:hash(JSON.stringify(content)), base64};
}

export class MailService {
  constructor({config, ledgerDir, transport}) {
    this.config = config; this.ledgerDir = ledgerDir; this.transport = transport;
    this.drafts = new Map();
  }
  async upload(files, {autoSend = false} = {}) {
    if(!Array.isArray(files) || !files.length || files.length > 20) fail('한 번에 1~20개 파일을 올리세요.');
    const results = [];
    for (const file of files) {
      try {
        const parsed = await inspectFile(file.filename, file.base64, file.selectedSheet);
        if(file.selectedSheet) parsed.selectedSheetByUser = true;
        if(parsed.needsSheet) {results.push(parsed); continue;}
        const provider = mailProvider(parsed.vendor, this.config);
        const recipient = this.config.vendors?.[parsed.vendor];
        const to = recipient ? address(recipient) : '';
        const testTo = this.config.testRecipient ? address(this.config.testRecipient) : '';
        const id = randomUUID();
        const draft = {...parsed, id, provider, to, testTo,
          subject:`[직배 발주] ${parsed.date} ${parsed.vendor}${parsed.round ? ` ${parsed.round}` : ''}`,
          body:`안녕하세요.\n\n${parsed.date} ${parsed.vendor}${parsed.round ? ` ${parsed.round}` : ''} 직배 발주서를 첨부합니다.\n첨부 원본의 주문 ${parsed.rowCount}행을 확인 부탁드립니다.\n\n감사합니다.`,
          warning: !to ? '업체 수신자 미설정' : '',
          method: vendorEntries(parsed.vendor, parsed.round)[0]?.method || '시간표 미확인',
          status:'DRAFT'};
        this.drafts.set(id,draft);
        // 오래 열린 서버에 개인정보가 무한히 누적되지 않도록 현재 초안만 제한한다.
        while(this.drafts.size > 100) this.drafts.delete(this.drafts.keys().next().value);
        results.push(this.publicDraft(draft));
      } catch(error) { results.push({filename:file.filename, error:safeMessage(error, '파일을 처리할 수 없습니다. 원본을 확인하세요.')}); }
    }
    for(const result of results) {
      if(result.id && results.filter(r=>r.date === result.date && r.vendor === result.vendor).length > 1) {
        result.warning = [result.warning, '같은 원본 날짜·업체의 파일이 여러 개입니다. 수정본·추가본 여부를 확인하세요.'].filter(Boolean).join(' · ');
      }
    }
    if(autoSend === true) await this.autoSend(results);
    return results;
  }
  // 업로드 직후 자동 발송. 사람 검토 대신 아래 조건을 모두 만족한 초안만 보내고 나머지는 사람 검토로 남긴다.
  // 실제 업체 발송 금지가 풀리기 전에는 모의 발송 또는 본인 시험 주소만 가능하다.
  async autoSend(results) {
    const settings = this.config.autoSend;
    const mode = settings?.mode ?? 'dry-run';
    for(const result of results) {
      if(!result.id) continue;
      const draft = this.drafts.get(result.id);
      let skipped = '';
      if(settings?.enabled !== true) skipped = '서버 자동 발송 설정이 꺼져 있어 초안만 만들었습니다.';
      else if(!AUTO_MODES.includes(mode)) skipped = '자동 발송은 모의 발송과 시험 주소만 허용됩니다. 실제 업체 발송은 금지되어 있습니다.';
      else if(result.warning) skipped = '경고가 있어 자동 발송하지 않았습니다. 검토 후 직접 누르세요.';
      // 시트 재선택은 파일 하나만 다시 올라와 같은 묶음의 중복 경고를 복원할 수 없으므로 사람 검토로 남긴다.
      else if(draft.selectedSheetByUser) skipped = '시트를 직접 선택한 파일은 자동 발송하지 않습니다. 검토 후 직접 누르세요.';
      else if(draft.method !== '이메일') skipped = '시간표의 기존 발주 수단이 이메일이 아니어서 자동 발송하지 않았습니다.';
      if(skipped) {result.auto = {skipped}; continue;}
      try {
        const sent = await this.dispatch(draft, mode, 'auto');
        result.auto = {status:sent.status, mode};
        result.status = sent.status;
      } catch(error) { result.auto = {error:safeMessage(error)}; }
    }
  }
  publicDraft(draft) {
    const {base64, rawHash, contentHash, selectedSheetByUser, ...safe} = draft;
    void base64; void rawHash; void contentHash; void selectedSheetByUser;
    return safe;
  }
  async history() {
    try {
      const rows = JSON.parse(await readFile(path.join(this.ledgerDir, 'ledger.json'), 'utf8'));
      if(!Array.isArray(rows)) fail('발송 기록이 손상되었습니다.');
      return rows;
    } catch(e) { if(e.code === 'ENOENT') return []; throw e; }
  }
  async saveLedger(rows) {
    const tmp = path.join(this.ledgerDir, 'ledger.tmp');
    const handle = await open(tmp,'w',0o600);
    try {await handle.writeFile(JSON.stringify(rows,null,2)); await handle.sync();} finally {await handle.close();}
    await rename(tmp,path.join(this.ledgerDir,'ledger.json'));
  }
  async send(id, {reviewed, mode} = {}) {
    const draft = this.drafts.get(id);
    if(!draft) fail('초안이 만료되었습니다. 다시 업로드하세요.');
    if(reviewed !== true || !AUTO_MODES.includes(mode)) fail('검토 확인과 시험 모드를 선택하세요. 실제 업체 발송은 금지되어 있습니다.');
    return this.dispatch(draft, mode, 'manual');
  }
  async dispatch(draft, mode, trigger) {
    if(!AUTO_MODES.includes(mode)) fail('실제 업체 발송은 금지되어 있습니다.');
    const testTo = this.config.testRecipient ? address(this.config.testRecipient) : '';
    if(!testTo) fail('본인 회사 시험 주소를 로컬 설정에 등록하세요.');
    if (mode === 'test' && this.config.enableTestSend !== true) fail('시험 발송 스위치가 꺼져 있습니다.');
    // 인증 토큰 발급 같은 사전 단계는 원장 예약 전에 끝내 발송 전 실패가 불명 기록으로 남지 않게 한다.
    const prepared = mode === 'test' ? await this.transport.preflight?.(draft) : undefined;
    await mkdir(this.ledgerDir,{recursive:true});
    let lock;
    try {lock = await open(path.join(this.ledgerDir,'send.lock'),'wx',0o600);} catch {fail('발송 잠금이 있습니다. 기록을 확인하세요. 자동 재시도하지 않습니다.');}
    try {
      const rows = await this.history();
      // 수신자·업체명·날짜가 변경되어도 같은 첨부의 재전송을 막는다. 드라이런은 실제 시험 발송을 막지 않는다.
      if(rows.some(r => (r.rawHash === draft.rawHash || r.contentHash === draft.contentHash) && r.mode === mode)) fail('같은 파일 또는 내용의 기록이 있습니다. 중복·불명 기록은 자동 재시도하지 않습니다.');
      const entry = {id:randomUUID(), rawHash:draft.rawHash, contentHash:draft.contentHash,
        mode, provider:draft.provider, trigger, status:'IN_FLIGHT', at:new Date().toISOString()};
      rows.push(entry); await this.saveLedger(rows);
      let status;
      try {
        status = await this.transport({...draft, to:testTo, subject:`[시험] ${draft.subject}`},mode,prepared);
        if(!['DRY_RUN','ACCEPTED'].includes(status)) status='UNKNOWN';
      } catch {status='UNKNOWN';}
      entry.status=status; entry.finishedAt=new Date().toISOString();
      await this.saveLedger(rows);
      draft.status=status;
      return {id:entry.id,status,mode};
    } finally {await lock.close(); await import('node:fs/promises').then(fs=>fs.unlink(path.join(this.ledgerDir,'send.lock')));}
  }
}

function gmailUrl(config) {
  let url;
  try {url=new URL(config.gmail?.url);} catch {fail('Gmail 웹앱 설정을 확인하세요.');}
  if(url.protocol !== 'https:' || url.host !== 'script.google.com' || url.username || url.password || url.search || url.hash || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url.pathname) || typeof config.gmail.token !== 'string' || config.gmail.token.length < 32) fail('Gmail 웹앱 설정을 확인하세요.');
  return url;
}
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function outlookSettings(config) {
  const o = config.outlook;
  if(!o || !GUID.test(o.tenantId || '') || !GUID.test(o.clientId || '') || typeof o.clientSecret !== 'string' || o.clientSecret.length < 16) fail('Outlook 연결 설정을 확인하세요.');
  let mailbox;
  try {mailbox = address(o.mailbox);} catch {fail('Outlook 발신 사서함 설정을 확인하세요.');}
  return {tenantId:o.tenantId.toLowerCase(), clientId:o.clientId, clientSecret:o.clientSecret, mailbox};
}
export function createTransport(config, fetchImpl = fetch) {
  const tokenCache = {token:'', expires:0};
  async function outlookToken(settings) {
    // 발송 직전 재인증으로 원장 예약 뒤 인증이 실패하지 않도록 5분 이상 남은 토큰만 쓴다.
    if(tokenCache.token && tokenCache.expires > Date.now() + 300000) return tokenCache.token;
    let response, result = {};
    try {
      // 앱 전용 인증(client credentials). 비밀값은 본문으로만 보내며 리디렉션을 따르지 않는다.
      response = await fetchImpl(`https://login.microsoftonline.com/${settings.tenantId}/oauth2/v2.0/token`, {method:'POST', redirect:'error',
        signal:AbortSignal.timeout(30000), headers:{'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({client_id:settings.clientId, client_secret:settings.clientSecret, scope:'https://graph.microsoft.com/.default', grant_type:'client_credentials'}).toString()});
      result = await response.json();
    } catch {fail('Outlook 인증 서버에 연결할 수 없습니다. 발송하지 않았습니다.');}
    if(!response.ok || typeof result.access_token !== 'string' || !result.access_token) fail('Outlook 인증에 실패했습니다. 앱 등록·관리자 동의·비밀값을 확인하세요. 발송하지 않았습니다.');
    const lifetime = Number(result.expires_in);
    if(!Number.isFinite(lifetime) || lifetime <= 300) fail('Outlook 인증 토큰의 유효 시간이 너무 짧습니다. 발송하지 않았습니다.');
    tokenCache.token = result.access_token;
    tokenCache.expires = Date.now() + lifetime * 1000;
    return tokenCache.token;
  }
  const transport = async (draft,mode,prepared) => {
    if(mode === 'dry-run') return 'DRY_RUN';
    // 이 함수에도 별도 잠금을 두어 호출자가 실수해도 업체 주소로 전송할 수 없다.
    if(config.enableTestSend !== true || address(draft.to) !== address(config.testRecipient)) fail('시험 주소만 허용됩니다.');
    if(draft.provider === 'outlook') {
      const settings = outlookSettings(config);
      // preflight에서 원장 예약 전에 받은 토큰을 그대로 쓴다. 없을 때만(직접 호출) 새로 받는다.
      const token = prepared?.token || await outlookToken(settings);
      const response = await fetchImpl(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(settings.mailbox)}/sendMail`, {method:'POST', redirect:'error',
        signal:AbortSignal.timeout(30000), headers:{Authorization:`Bearer ${token}`, 'Content-Type':'application/json'},
        body:JSON.stringify({saveToSentItems:true, message:{subject:draft.subject, body:{contentType:'Text', content:draft.body},
          toRecipients:[{emailAddress:{address:draft.to}}],
          // 불명 결과를 보낸편지함에서 대조할 수 있도록 원본 해시를 사용자 정의 머리글로 남긴다.
          internetMessageHeaders:[{name:'X-IMS-Idempotency-Key', value:draft.rawHash}],
          attachments:[{'@odata.type':'#microsoft.graph.fileAttachment', name:draft.filename, contentType:XLSX_TYPE, contentBytes:draft.base64}]}})});
      // Graph sendMail은 접수 시 202만 반환한다. 그 밖의 응답은 실제 발송 여부를 알 수 없어 UNKNOWN으로 둔다.
      return response.status === 202 ? 'ACCEPTED' : 'UNKNOWN';
    }
    if(draft.provider === 'gmail') {
      const url = gmailUrl(config);
      const signal=AbortSignal.timeout(30000);
      let response = await fetchImpl(url, {method:'POST', redirect:'manual', signal, body:JSON.stringify({
        token:config.gmail.token,to:draft.to,subject:draft.subject,body:draft.body,dryRun:false,
        idempotencyKey:draft.rawHash, contentKey:draft.contentHash,
        attachments:[{filename:draft.filename,mimeType:XLSX_TYPE,base64:draft.base64}]
      })});
      if([301,302,303].includes(response.status)) {
        const target=new URL(response.headers.get('location'),url);
        if(target.protocol !== 'https:' || target.host !== 'script.googleusercontent.com' || target.username || target.password) fail('Gmail 응답 경로를 확인하세요.');
        // 결과 조회는 GET만 허용하며 비밀 토큰이 든 본문을 다시 보내지 않는다.
        response=await fetchImpl(target,{method:'GET',redirect:'error',signal});
      } else if(response.status >= 300 && response.status < 400) fail('Gmail 요청 재전송은 금지됩니다.');
      const result = await response.json();
      return response.ok && result.ok === true && result.sent === true ? 'ACCEPTED' : 'UNKNOWN';
    }
    fail('지원하지 않는 메일 경로입니다.');
  };
  transport.preflight = async draft => {
    if(draft?.provider === 'outlook') return {token:await outlookToken(outlookSettings(config))};
    if(draft?.provider === 'gmail') {gmailUrl(config); return {};}
    fail('지원하지 않는 메일 경로입니다.');
  };
  return transport;
}

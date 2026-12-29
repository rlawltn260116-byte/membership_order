// 센터 대기열의 순수 상태 전이. 저장소 어댑터는 jobs와 center-queue의 공통 부모에서 트랜잭션한다.
import suppliers from './data/supplier-map.json' with { type: 'json' };
import { deliverySchedule, normalizeChannelName } from './schedule.mjs';
import { classifyOrderRow, PARTS_ORDER_KIND, PARTS_ORDER_LABEL } from './order-classification.mjs';
import { analyzeDestination, centerOrderContext } from './b2b-destination.mjs';
import { workbookProblem, worksheetMatrix } from './workbook-policy.mjs';
import { entryForJob, manualDonePatch, manualDoneUndoPatch, vendorAction } from './vendor-board.mjs';
import { hasItemRounds, itemRound } from './item-rounds.mjs';
import { deleteTargets, jobDeleteBlock } from './job-selection.mjs';
import { isRecipientPurged, RECIPIENT_PURGED_BLOCK } from './recipient-retention.mjs';
import { ecountTransitionProblem } from './ecount-guard.mjs';

// 센터 대기열 행을 제조사 작업에 자동으로 합치는 동작의 스위치. 기본은 꺼짐이다.
// 센터 건은 업체 발주서에 이미 합쳐져 들어오므로 자동으로 합치면 같은 상품이 두 번 주문될 수 있다.
// 다시 켜려면 enabled를 true로 바꾸고 사유·날짜를 갱신한다. 대기열 업로드와 사람이 누르는 '센터 상품만 따로 주문 만들기'는 이 값과 무관하다.
export const CENTER_AUTO_MERGE = Object.freeze({ enabled: false, reason: '센터 건은 업체 발주서에 이미 합쳐져 들어오므로 대기열 행을 자동으로 넣으면 중복 주문될 수 있다(사용자 답변).', decidedAt: '2026-12-29' });
const norm = value => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
export const koreaDay = (now = new Date()) => new Date(new Date(now).getTime() + 9 * 3600000).toISOString().slice(0, 10);
export function supplierChannel(supplier) {
  const vendors = [...new Set(suppliers.records.filter(row => row.supplier === supplier).map(row => row.scheduleVendor))];
  const vendor = vendors.length === 1 && vendors[0] !== '미정' ? vendors[0] : supplier;
  const channel = normalizeChannelName(vendor);
  return deliverySchedule.some(entry => entry.channel === channel && entry.method !== '미정') ? channel : null;
}
const channelFor = value => supplierChannel(value) || normalizeChannelName(value);
export function centerDeadline(supplier, now = new Date(), scheduleKey) {
  const channel = supplierChannel(supplier);
  if (hasItemRounds(channel) && !scheduleKey) return { channel: null, label: '회차 확인 필요(표에 없음)', alert: false };
  const entries = deliverySchedule.filter(entry => entry.channel === channel && entry.method !== '미정' && entry.receiptDeadline && (!scheduleKey || (entry.id || `${entry.channel}|${entry.orderDeadline}`) === scheduleKey)).sort((a, b) => a.receiptDeadline.localeCompare(b.receiptDeadline));
  if (!entries.length) return { channel: null, label: '발주 시각·방식 미정', alert: false };
  const first = entries[0];
  const at = new Date(`${koreaDay(now)}T${first.receiptDeadline}:00+09:00`);
  return { channel, label: entries.map(entry => `${entry.round ? entry.round + ' ' : ''}${entry.orderDeadline} 사내 주문마감 · ${entry.receiptDeadline} 접수마감(업체 발주마감)`).join(' / '),
    receiptDeadlineAt: at.toISOString(), alertAt: new Date(at.getTime() - 30 * 60000).toISOString(),
    alert: new Date(now).getTime() >= at.getTime() - 30 * 60000 && ![0, 6].includes(new Date(`${koreaDay(now)}T00:00:00Z`).getUTCDay()) };
}

// 품명 전체로 먼저 분류하며 부품의 본체 모델을 추정하지 않는다.
export function parseCenterSheet(sheet, { filename, sourceDate, sourceWorkbook }) {
  const matrix = worksheetMatrix(sheet);
  const columns = ['주문번호', '납품처', '납품처전화번호', '품명', '주문수량', '비고(내역)'];
  let mapping;
  const rows = [];
  matrix.forEach((cells, index) => {
    const headers = cells.map(value => norm(value).replace(/\s/g, ''));
    if (columns.every(name => headers.includes(name))) { mapping = Object.fromEntries(columns.map(name => [name, headers.indexOf(name)])); return; }
    if (!mapping) return;
    const value = name => String(cells[mapping[name]] ?? '');
    if (!columns.some(name => norm(value(name)))) return;
    const product = norm(value('품명'));
    let classification = classifyOrderRow({ productName: product });
    let productName = product, option = '';
    const parts = product.split(/\s+\/\s+/);
    if (classification.partsOrder && parts.length === 2 && !/부품|캡|발걸이|쿠션/.test(product)) {
      const base = classifyOrderRow({ productName: parts[0] });
      if (!base.partsOrder) { classification = base; productName = parts[0]; option = parts[1]; }
    }
    const channel = supplierChannel(classification.supplier);
    const memo = value('비고(내역)');
    const context = centerOrderContext({ filename, memo });
    const destination = value('납품처');
    const analysis = analyzeDestination(destination, channel === '보필' ? 'bofeel' : 'eroum', { filename, memo });
    const quantity = norm(value('주문수량'));
    const reasons = [classification.partsOrder ? PARTS_ORDER_LABEL : '', !context.centerOrder ? '파일명·비고에서 센터를 확인해야 합니다.' : '',
      analysis.reason, !/^[1-9]\d*$/.test(quantity) || !Number.isSafeInteger(Number(quantity)) ? '수량은 양의 정수여야 합니다.' : '',
      !/^\d{9,11}$/.test(norm(value('납품처전화번호')).replace(/[\s-]/g, '')) ? '수취인 연락처 형식 확인 필요' : ''].filter(Boolean);
    rows.push({ ...classification, ...context, centerOrder: true, sourceFile: filename, sourceDate: sourceDate.replaceAll('-', ''),
      sourceSheet: sheet.name, sourceLineNo: index + 1, lineNo: index + 1, sourceWorkbook, selectedSheet: sheet.name,
      sourceSystem: channel || classification.supplier || PARTS_ORDER_LABEL, orderId: norm(value('주문번호')), category: '급여판매',
      productName, option, quantity, expectedPrice: '', customerName: classification.supplier, destination,
      recipientName: analysis.name, recipientSource: analysis.recipientSource, normalizationNotes: analysis.normalizationNotes,
      recipientPhone: norm(value('납품처전화번호')), address: analysis.address, addressDetail: '', zipcode: '', memo,
      status: reasons.length ? 'HOLD' : 'READY', reason: reasons.join('; ') });
  });
  if (!rows.length) throw new Error('센터 공통 양식의 주문 행을 찾지 못했습니다. 필수 열 6개를 확인해 주세요.');
  if (rows.length > 5000) throw new Error('한 파일에서 처리할 수 있는 주문은 최대 5,000건입니다.');
  return rows;
}

export async function prepareCenterEntries(rows, now = new Date()) {
  return Promise.all(rows.map(async row => {
    if (workbookProblem({ filename: row.sourceFile, selectedSheet: row.selectedSheet, sourceWorkbook: row.sourceWorkbook, rows: [row] })) throw new Error('센터 원본 시트 출처를 확인해 주세요.');
    const date = String(row.sourceDate || '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!/^20\d{6}$/.test(row.sourceDate || '') || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || !Number.isSafeInteger(row.sourceLineNo) || row.sourceLineNo < 1) throw new Error('원본 날짜·행 번호를 확인해 주세요.');
    const key = JSON.stringify(['center-row-v1', norm(row.sourceFile), row.sourceDate, row.sourceSheet, row.sourceLineNo,
      norm(row.destination), norm(row.productName), norm(row.option), Number.isFinite(Number(row.quantity)) ? Number(row.quantity) : norm(row.quantity)]);
    const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    return { id: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''), supplier: row.supplier || PARTS_ORDER_LABEL,
      channel: supplierChannel(row.supplier), state: row.orderKind === PARTS_ORDER_KIND ? 'UNASSIGNED' : 'WAITING',
      row, uploadedAt: new Date(now).toISOString(), uploadedDay: koreaDay(now) };
  }));
}

const queue = root => root['center-queue'] ??= { entries: {}, firstJobs: {} };
const entries = root => queue(root).entries ??= {};
const jobs = root => root.jobs ??= {};
const firstJobs = root => queue(root).firstJobs ??= {};
const dayKey = (day, channel) => `${day}_${encodeURIComponent(channel).replaceAll('.', '%2E')}`;
const isManufacturer = job => job.orderKind !== PARTS_ORDER_KIND && job.orderOrigin !== 'CENTER_ONLY';
const rowRound = (channel, row) => itemRound(channel, row.productName, row.option)?.scheduleKey || null;
function jobRound(job, channel) {
  if (!hasItemRounds(channel)) return null;
  const keys = [...new Set((job.rows || []).filter(row => !row.centerQueueId).map(row => rowRound(channel, row)))];
  const saved = job.scheduleKey;
  if (saved) {
    const entry = entryForJob(job);
    return entry?.channel === channel ? entry.key : null;
  }
  return keys.length === 1 ? keys[0] : null;
}
const historyChannel = (channel, round) => round || channel;
function firstManufacturer(root, channel, day, round) {
  const previousRounds = round === '안앤락|14:30' ? ['안앤락|13:00', '안앤락|13:30'] : [];
  return [historyChannel(channel, round), ...previousRounds].map(key => firstJobs(root)[dayKey(day, key)]).find(Boolean) || Object.entries(jobs(root)).find(([, job]) =>
    isManufacturer(job) && job.createdAt && koreaDay(job.createdAt) === day && channelFor(job.sourceSystem) === channel &&
    (!hasItemRounds(channel) || jobRound(job, channel) === round))?.[0];
}
function summarize(job) {
  job.totalRows = job.rows.length;
  job.readyRows = job.rows.filter(row => row.status === 'READY').length;
  job.holdRows = job.rows.filter(row => row.status === 'HOLD').length;
  job.failedRows = job.rows.filter(row => row.status === 'FAILED').length;
}
function invalidate(job, now) {
  if (job.report) job.lastReport = job.report;
  job.report = null; job.submission = null; job.scheduledPreparation = null;
  job.dashboardApproval = null;
  job.dashboardReview = { state: 'QUEUED', required: true, finalSubmissionApproved: false, updatedAt: now };
  job.executionMode = 'PREPARE';
  job.status = job.rows.some(row => row.status !== 'READY') ? 'HOLD' : 'READY';
  summarize(job);
}
function reserve(root, job, channel, now, supplier, round) {
  let line = Math.max(0, ...(job.rows || []).map(row => Number(row.lineNo) || 0));
  for (const entry of Object.values(entries(root))) {
    if (entry.state !== 'WAITING' || entry.row.status !== 'READY' || entry.channel !== channel ||
        (supplier && entry.supplier !== supplier) || entry.uploadedDay > koreaDay(now) ||
        (hasItemRounds(channel) && (!round || rowRound(channel, entry.row) !== round))) continue;
    entry.state = 'RESERVED'; entry.jobId = job.id; entry.reservedAt = now;
    job.rows.push({ ...entry.row, lineNo: ++line, centerQueueId: entry.id, sourceSystem: channel });
  }
  summarize(job);
  if (job.holdRows || job.failedRows) job.status = job.failedRows ? 'FAILED' : 'HOLD';
}
export function uploadCenterEntries(root, prepared, partsJobId, now) {
  const addedParts = [];
  for (const entry of prepared) {
    const existing = entries(root)[entry.id];
    if (existing) {
      // 아직 예약하지 않은 검증 보류 행만 같은 키의 수정본으로 교체한다.
      // 예약·완료·검증 완료 행은 재업로드로 내용을 바꾸거나 재주문하지 않는다.
      if ((existing.state === 'WAITING' || (existing.state === 'EXCLUDED' && entry.row.status === 'READY')) && existing.row.status !== 'READY' && entry.state === 'WAITING')
        entries(root)[entry.id] = { ...entry, replacedAt: now };
      continue;
    }
    entries(root)[entry.id] = entry;
    if (entry.state === 'UNASSIGNED') addedParts.push(entry.row);
  }
  if (addedParts.length) {
    const row = addedParts[0];
    // 출처 검사는 각 센터 행의 파일·시트 목록으로 수행한다.
    jobs(root)[partsJobId] = { id: partsJobId, filename: row.sourceFile, selectedSheet: row.selectedSheet, sourceWorkbook: row.sourceWorkbook,
      sourceSystem: PARTS_ORDER_LABEL, orderKind: PARTS_ORDER_KIND, status: 'HOLD', rows: addedParts,
      createdAt: now, updatedAt: now, createdByName: '주문 운영자', updatedByName: '주문 운영자', createdByEmail: '', updatedByEmail: '' };
    summarize(jobs(root)[partsJobId]);
  }
  return root;
}
export function createJobWithCenters(root, id, input, now, { autoMerge = CENTER_AUTO_MERGE.enabled } = {}) {
  if (jobs(root)[id]) throw new Error('이미 저장한 작업입니다. 목록을 새로 불러오세요.');
  const job = { ...input, id, rows: [...(input.rows || [])], createdAt: now, updatedAt: now };
  // 이카운트 업체 작업은 실행 대기·승인 상태로 만들 수 없다(저장 기능 준비 중).
  const ecountBlock = ecountTransitionProblem(job);
  if (ecountBlock) throw new Error(ecountBlock);
  const channel = supplierChannel(job.sourceSystem);
  const round = jobRound(job, channel);
  if (round) job.scheduleKey = round;
  if (autoMerge && channel && isManufacturer(job) && (!hasItemRounds(channel) || round)) {
    const day = koreaDay(now);
    const first = firstManufacturer(root, channel, day, round);
    if (!first) {
      firstJobs(root)[dayKey(day, historyChannel(channel, round))] = id; reserve(root, job, channel, now, undefined, round);
      if (['HOLD', 'FAILED'].includes(job.status)) {
        release(root, job, job.rows.filter(row => row.centerQueueId).map(row => row.centerQueueId));
        job.status = job.failedRows ? 'FAILED' : job.holdRows ? 'HOLD' : 'READY';
      }
    }
  }
  jobs(root)[id] = job;
  return root;
}
export function createCenterOnlyJob(root, id, supplier, now, scheduleKey) {
  if (jobs(root)[id]) throw new Error('이미 저장한 작업입니다. 목록을 새로 불러오세요.');
  const channel = supplierChannel(supplier);
  if (!channel) throw new Error('발주 시각·방식 미정 업체입니다. 시간표를 먼저 확인해 주세요.');
  let pending = Object.values(entries(root)).filter(entry => entry.state === 'WAITING' && entry.row.status === 'READY' && entry.supplier === supplier && entry.uploadedDay <= koreaDay(now));
  if (hasItemRounds(channel)) {
    pending = pending.filter(entry => rowRound(channel, entry.row));
    const rounds = [...new Set(pending.map(entry => rowRound(channel, entry.row)))];
    if (!scheduleKey && rounds.length > 1) throw new Error('센터 상품의 회차를 선택해 주세요.');
    scheduleKey ||= rounds[0];
    pending = pending.filter(entry => rowRound(channel, entry.row) === scheduleKey);
  }
  if (!pending.length) throw new Error('검증 완료된 대기 센터 상품이 없습니다. 보류 사유를 확인해 주세요.');
  const row = pending[0].row;
  const job = { id, orderOrigin: 'CENTER_ONLY', orderKind: 'STANDARD', filename: row.sourceFile, selectedSheet: row.selectedSheet,
    sourceWorkbook: row.sourceWorkbook, sourceSystem: channel, status: 'READY', rows: [], createdAt: now, updatedAt: now,
    createdByName: '주문 운영자', updatedByName: '주문 운영자', createdByEmail: '', updatedByEmail: '' };
  if (scheduleKey) job.scheduleKey = scheduleKey;
  reserve(root, job, channel, now, supplier, scheduleKey);
  jobs(root)[id] = job;
  return root;
}
const uncertain = job => Object.values(job.submission?.rows || {}).some(row => ['SUBMITTING', 'UNKNOWN', 'SUBMITTED'].includes(row?.state)) ||
  job.report?.details?.some(row => row?.orderNumber || ['SUBMITTING', 'UNKNOWN', 'SUBMITTED'].includes(row?.submissionState));
function release(root, job, ids) {
  for (const id of ids) {
    const entry = entries(root)[id];
    if (!entry || entry.state !== 'RESERVED' || entry.jobId !== job.id) throw new Error('센터 예약이 작업과 다릅니다. 새로 불러오세요.');
    entry.state = 'WAITING'; delete entry.jobId; delete entry.reservedAt;
  }
  job.rows = job.rows.filter(row => !ids.includes(row.centerQueueId));
  summarize(job);
}
export function centerReservationProblem(root, job, expectedState = 'RESERVED') {
  const seen = new Set();
  const sourceSignature = source => JSON.stringify([source?.filename, (source?.sheets || []).map(sheet => [sheet?.name, sheet?.state])]);
  for (const row of job.rows || []) {
    if (!row.centerQueueId) continue;
    if (seen.has(row.centerQueueId)) return '같은 센터 상품이 작업에 중복되어 있습니다.';
    seen.add(row.centerQueueId);
    const entry = entries(root)[row.centerQueueId];
    if (!entry || entry.state !== expectedState || entry.jobId !== job.id || entry.channel !== channelFor(job.sourceSystem)) return '센터 상품 예약이 현재 작업과 일치하지 않습니다.';
    // 준비 중 우편번호 보완 이외에 센터 원본을 바꾸어 실행하지 않는다.
    for (const key of ['sourceFile', 'sourceDate', 'sourceSheet', 'sourceLineNo', 'selectedSheet', 'productName', 'option', 'quantity', 'destination', 'recipientName', 'recipientPhone', 'address', 'addressDetail', 'zipcode', 'memo']) {
      if (String(row[key] ?? '') !== String(entry.row[key] ?? '')) return '센터 예약 원본과 작업 행이 다릅니다.';
    }
    if (sourceSignature(row.sourceWorkbook) !== sourceSignature(entry.row.sourceWorkbook)) return '센터 예약의 시트 목록이 다릅니다.';
  }
  if (Object.values(entries(root)).some(entry => entry.state === expectedState && entry.jobId === job.id && !job.rows?.some(row => row.centerQueueId === entry.id))) return '예약된 센터 상품이 작업에서 누락되었습니다.';
  return null;
}
export function updateJobWithCenters(root, id, patch, now, worker = false) {
  const current = jobs(root)[id];
  if (!current) throw new Error('작업이 없습니다.');
  // 수령인 정보를 지운 작업은 운영 페이지·워커 모두 다시 주문·승인·되돌리기를 할 수 없다.
  if (isRecipientPurged(current)) throw new Error(RECIPIENT_PURGED_BLOCK);
  if (!worker && (current.status === 'RUNNING' || current.status === 'SUBMIT_QUEUED')) throw new Error('실행 중인 작업은 변경할 수 없습니다.');
  const job = { ...current, rows: [...(current.rows || [])] };
  for (const [path, value] of Object.entries(patch)) {
    const keys = path.split('/'); let target = job;
    for (const key of keys.slice(0, -1)) target = target[key] = { ...(target[key] || {}) };
    target[keys.at(-1)] = value;
  }
  // 이카운트 업체 작업은 실행 대기·검토·승인·제출 상태로 바꿀 수 없다. 사람이 포털에서 직접 주문한 뒤의 완료 표시는 허용한다.
  const ecountBlock = ecountTransitionProblem(job);
  if (ecountBlock) throw new Error(ecountBlock);
  const ids = (current.rows || []).filter(row => row.centerQueueId).map(row => row.centerQueueId);
  const manualDone = ids.length && job.status === 'COMPLETED' && !current.vendorOrderDone?.doneAt && patch.vendorOrderDone?.doneAt;
  const manualUndo = ids.length && current.status === 'COMPLETED' && current.vendorOrderDone?.doneAt && patch.vendorOrderDone === null;
  const manualSignature = value => JSON.stringify([Boolean(value), ...['doneAt', 'doneByName', 'method', 'scheduleKey', 'previousStatus'].map(key => value?.[key] ?? null)]);
  if (ids.length && manualSignature(current.vendorOrderDone) !== manualSignature(job.vendorOrderDone) && !manualDone && !manualUndo)
    throw new Error('센터 포함 작업의 수동 완료 기록은 완료 표시·취소와 함께 변경해야 합니다.');
  if (manualDone || manualUndo) {
    const entry = entryForJob(current);
    if (worker || !vendorAction(entry)?.manualDone || channelFor(current.sourceSystem) !== entry?.channel || uncertain(current) || uncertain(job))
      throw new Error('이 작업은 수동 완료 표시로 센터 상태를 바꿀 수 없습니다.');
    // 완료 표시와 취소는 주문 내용을 함께 변경하는 통로가 아니다.
    const sourceFields = ['filename', 'sourceSystem', 'scheduleKey', 'selectedSheet', 'sourceDate'];
    if (sourceFields.some(key => String(current[key] ?? '') !== String(job[key] ?? '')) ||
        JSON.stringify(current.rows) !== JSON.stringify(job.rows) || JSON.stringify(current.sourceWorkbook) !== JSON.stringify(job.sourceWorkbook))
      throw new Error('수동 완료 표시·취소와 주문 내용 변경은 함께 할 수 없습니다.');
    if (manualDone) {
      const at = new Date(job.vendorOrderDone.doneAt);
      if (!Number.isFinite(at.getTime()) || !norm(job.vendorOrderDone.doneByName)) throw new Error('수동 발주 완료 시각·담당자 정보가 없습니다.');
      const expected = manualDonePatch(current, at, job.vendorOrderDone.doneByName).vendorOrderDone;
      if (['doneAt', 'doneByName', 'method', 'scheduleKey', 'previousStatus'].some(key => expected[key] !== job.vendorOrderDone[key]))
        throw new Error('수동 발주 완료 정보가 업체·회차·이전 상태와 다릅니다.');
    } else {
      const expected = manualDoneUndoPatch(current, new Date(now));
      if (job.status !== expected.status || ids.some(id => entries(root)[id]?.completedVia !== 'MANUAL'))
        throw new Error('사람이 완료 표시한 센터 작업만 이전 상태로 되돌릴 수 있습니다.');
    }
  }
  const reservationProblem = centerReservationProblem(root, job, manualUndo ? 'COMPLETED' : 'RESERVED');
  if (reservationProblem) throw new Error(reservationProblem);
  if (manualUndo) {
    for (const key of ids) {
      const entry = entries(root)[key]; entry.state = 'RESERVED';
      delete entry.completedAt; delete entry.completedVia;
    }
  } else if (manualDone) {
    for (const key of ids) { entries(root)[key].state = 'COMPLETED'; entries(root)[key].completedAt = job.vendorOrderDone.doneAt; entries(root)[key].completedVia = 'MANUAL'; }
  } else if (ids.length && job.status === 'COMPLETED') {
    if (job.executionMode !== 'SUBMIT' || job.report?.submittedRows !== job.rows.length ||
        job.report?.details?.length !== job.rows.length || new Set(job.report.details.map(row => row.lineNo)).size !== job.rows.length ||
        job.report.details.some(row => !job.rows.some(source => source.lineNo === row.lineNo) || row.status !== 'READY' || !row.orderNumber || !Number.isFinite(Date.parse(row.submittedAt)))) throw new Error('센터 발주 완료의 실제 제출 결과가 없습니다.');
    for (const key of ids) { entries(root)[key].state = 'COMPLETED'; entries(root)[key].completedAt = now; entries(root)[key].completedVia = 'SUBMIT'; }
  } else if (ids.length && ['HOLD', 'FAILED'].includes(job.status) && !uncertain(job)) {
    release(root, job, ids);
    // 보류·실패의 이력은 보존하되 이전 보고와 승인을 재사용하지 않는다.
    if (job.report) job.lastReport = job.report;
    job.report = null; job.dashboardReview = { state: 'ON_HOLD', required: true, finalSubmissionApproved: false, updatedAt: now };
    job.dashboardApproval = null; job.scheduledPreparation = null; job.executionMode = 'PREPARE';
  }
  jobs(root)[id] = job;
  return root;
}
export function removeCenterRow(root, id, centerId, now) {
  const job = jobs(root)[id];
  if (isRecipientPurged(job)) throw new Error(RECIPIENT_PURGED_BLOCK);
  if (!job || !['READY', 'HOLD', 'FAILED', 'AWAITING_REVIEW', 'REVIEWED'].includes(job.status) || uncertain(job)) throw new Error('실행 중이거나 제출 이력이 있는 작업에서 센터 상품을 뺄 수 없습니다.');
  if (!(job.rows || []).some(row => row.centerQueueId === centerId)) throw new Error('해당 센터 상품이 작업에 없습니다.');
  release(root, job, [centerId]); invalidate(job, now); job.updatedAt = now;
  return root;
}
export function excludeHeldCenterEntry(root, id, now) {
  const entry = entries(root)[id];
  const roundUnknown = entry && hasItemRounds(supplierChannel(entry.supplier)) && !rowRound(supplierChannel(entry.supplier), entry.row);
  if (!entry || entry.state !== 'WAITING' || (entry.row.status === 'READY' && !roundUnknown) || entry.jobId) throw new Error('예약 전 검증 보류 또는 회차 확인 필요 센터 상품만 제외할 수 있습니다.');
  entry.state = 'EXCLUDED'; entry.excludedAt = now;
  return root;
}
export function deleteJobWithCenters(root, id) {
  const job = jobs(root)[id];
  if (!job) return root;
  if (isRecipientPurged(job)) throw new Error(RECIPIENT_PURGED_BLOCK);
  if (['RUNNING', 'SUBMIT_QUEUED', 'COMPLETED'].includes(job.status) || uncertain(job)) throw new Error('실행·완료·제출 확인이 필요한 작업은 삭제할 수 없습니다.');
  release(root, job, (job.rows || []).filter(row => row.centerQueueId).map(row => row.centerQueueId));
  // 삭제해도 그날 첫 제조사 작업 이력을 유지한다.
  const channel = supplierChannel(job.sourceSystem);
  const round = jobRound(job, channel);
  if (channel && isManufacturer(job) && (!hasItemRounds(channel) || round)) firstJobs(root)[dayKey(koreaDay(job.createdAt), historyChannel(channel, round))] ||= id;
  delete jobs(root)[id];
  return root;
}
// 여러 작업을 한 트랜잭션으로 지운다. 제출 기록이 있는 작업이 하나라도 있으면 전체를 거부한다.
// 센터 예약은 대기열로 돌리고, 같은 작업을 가리키는 firstJobs 항목은 지운다. 감사 기록은 order-ops/auditLogs에 한 줄 남긴다.
export function deleteJobsWithCenters(root, ids, now) {
  const targets = deleteTargets(root, ids);
  const found = ids.map(id => [id, jobs(root)[id]]).filter(([, job]) => job);
  // 하나라도 막히면 아무것도 바꾸지 않는다.
  for (const [id, job] of found) {
    const block = jobDeleteBlock(job);
    if (block) throw new Error(`${job.filename || id}: ${block}`);
  }
  const deleted = [];
  for (const [id, job] of found) {
    release(root, job, (job.rows || []).filter(row => row.centerQueueId).map(row => row.centerQueueId));
    delete jobs(root)[id];
    deleted.push(job.filename || id);
  }
  for (const path of targets.firstJobPaths) delete firstJobs(root)[path.slice('center-queue/firstJobs/'.length)];
  if (deleted.length) {
    const auditId = `${Date.parse(now) || Date.now()}-jobs-deleted`;
    root.auditLogs ??= {};
    root.auditLogs[auditId] = { id: auditId, jobId: '', action: 'ORDER_JOBS_DELETED', actorName: '주문 운영자', actorEmail: '', detail: `주문 작업 ${deleted.length}개 삭제 (${deleted.slice(0, 5).join(', ')}${deleted.length > 5 ? ' 외' : ''}). 제출 기록 없음`, createdAt: now };
  }
  return root;
}
export function centerQueueGroups(root, now = new Date()) {
  const groups = new Map();
  for (const entry of Object.values(root?.['center-queue']?.entries || {})) {
    const channel = supplierChannel(entry.supplier);
    const scheduleKey = rowRound(channel, entry.row);
    const groupKey = `${entry.supplier}|${scheduleKey || ''}`;
    if (!groups.has(groupKey)) {
      const deadline = centerDeadline(entry.supplier, now, scheduleKey);
      groups.set(groupKey, { key: groupKey, supplier: entry.supplier, scheduleKey, deadline, entries: [], alert: false });
    }
    groups.get(groupKey).entries.push(entry);
  }
  for (const group of groups.values()) group.alert = group.deadline.alert && group.entries.some(entry => entry.state === 'WAITING') &&
    !firstManufacturer(root, group.deadline.channel, koreaDay(now), group.scheduleKey);
  return [...groups.values()].sort((a, b) => a.supplier.localeCompare(b.supplier, 'ko'));
}

// 수령인 정보 보존 기간(사용자 결정 2026-12-22: 주문 완료 후 90일, 주문 기록은 보필몰에 남는다).
// 순수 함수만 둔다. 회사 PC 감시기는 order-ops 공통 부모 트랜잭션 안에서 applyRecipientRetention을 호출한다.
// 지울 항목을 나열하지 않고 남길 항목만 새로 구성한다(허용 목록). 목록에 없는 새 필드는 자동으로 빠진다.
// 원장(.github/order-submission-ledger.json)은 Firebase 밖의 HMAC 키라 여기서 다루지 않으며 그대로 남는다.
import { orderFileDate } from './workbook-policy.mjs';

export const RECIPIENT_RETENTION_DAYS = 90;
export const RECIPIENT_PURGED_LABEL = '수령인 정보 삭제됨(90일 경과)';
export const RECIPIENT_PURGED_BLOCK = '수령인 정보가 삭제된 작업(90일 경과)은 다시 주문하거나 승인·변경할 수 없습니다. 필요하면 발주서를 새로 올려 주세요.';
export const RECIPIENT_RETENTION_LIMIT = 200;
const DAY_MS = 86_400_000;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const UNCERTAIN_STATES = ['SUBMITTING', 'UNKNOWN'];

export const RETENTION_KEEP_LABELS = Object.freeze({
  IN_PROGRESS: '완료 전 작업(대기·실행 중·승인 대기·보류·실패)',
  UNRESOLVED: '완료 표시됐지만 보류·결과 불명확(SUBMITTING·UNKNOWN) 행이 있는 작업',
  NO_COMPLETION_TIME: '완료 시각이 없거나 해석할 수 없는 작업',
});

export function parseTime(value) {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function isRecipientPurged(job) {
  return Boolean(job && typeof job === 'object' && job.recipientPurge && job.recipientPurge.purgedAt);
}

const rowsOf = job => (Array.isArray(job?.rows) ? job.rows : Object.values(job?.rows || {})).filter(Boolean);
const detailsOf = report => (Array.isArray(report?.details) ? report.details : Object.values(report?.details || {})).filter(Boolean);
const centerEntries = root => Object.values(root?.['center-queue']?.entries || {}).filter(Boolean);

// 주문 확정 완료 시각. 자동 제출은 제출 보고서 종료 시각, 사람이 완료 표시한 작업은 완료 표시 시각이다.
// updatedAt처럼 다른 변경으로 바뀌는 값은 쓰지 않는다. 없거나 해석할 수 없으면 null(지우지 않음).
export function completionTime(job) {
  if (job?.status !== 'COMPLETED') return null;
  if (job.vendorOrderDone && typeof job.vendorOrderDone === 'object') return parseTime(job.vendorOrderDone.doneAt);
  if (job.executionMode !== 'SUBMIT') return null;
  return parseTime(job.report?.finishedAt);
}

// 완료 상태여도 결과가 확정되지 않은 흔적이 있으면 사람이 확인할 때까지 보존한다.
function unresolved(job, root) {
  const rows = rowsOf(job);
  if (rows.some(row => row.status !== 'READY')) return true;
  const details = detailsOf(job.report);
  if (details.some(detail => detail.status !== 'READY' || UNCERTAIN_STATES.includes(detail.submissionState) || detail.submissionState === 'HOLD')) return true;
  const submissions = Object.values(job.submission?.rows || {}).filter(Boolean);
  if (submissions.some(row => row.state !== 'SUBMITTED')) return true;
  if (job.localRecovery) return true;
  if (!job.vendorOrderDone) {
    // 자동 제출 완료는 모든 행에 주문번호·제출 시각이 있어야 한다.
    if (!rows.length || job.report?.submittedRows !== rows.length) return true;
    if (!rows.every((row, index) => details.some(detail => detail.lineNo === (row.lineNo ?? index + 1) && detail.orderNumber && parseTime(detail.submittedAt) !== null))) return true;
  }
  // 센터 예약은 경로가 없거나 읽지 못했어도 확인된 것으로 보지 않는다. 연결 항목이 모두 완료로 확인될 때만 지운다.
  const ids = rows.filter(row => row.centerQueueId).map(row => row.centerQueueId);
  const entries = root?.['center-queue']?.entries || {};
  if (ids.some(id => entries[id]?.state !== 'COMPLETED' || entries[id]?.jobId !== job.id)) return true;
  if (centerEntries(root).some(entry => entry.jobId === job.id && entry.state !== 'COMPLETED')) return true;
  return false;
}

function ageBase(job) {
  return parseTime(job?.createdAt) ?? parseTime(job?.updatedAt);
}
const over = (time, now) => time !== null && now - time >= RECIPIENT_RETENTION_DAYS * DAY_MS;

// action: PURGE(지움) · KEEP(90일 지났지만 사람 확인 필요, 운영 페이지에 건수 표시) · SKIP(아직 기간 전 또는 이미 삭제)
export function retentionDecision(id, job, now = Date.now(), root) {
  const at = typeof now === 'number' ? now : new Date(now).getTime();
  if (!job || typeof job !== 'object') return { action: 'SKIP', reason: 'NO_JOB' };
  if (isRecipientPurged(job)) return { action: 'SKIP', reason: 'ALREADY_PURGED' };
  if (job.status !== 'COMPLETED') {
    const base = ageBase(job);
    return base === null || over(base, at) ? { action: 'KEEP', reason: 'IN_PROGRESS' } : { action: 'SKIP', reason: 'NOT_DUE' };
  }
  const completed = completionTime(job);
  if (completed === null) {
    const base = ageBase(job);
    return base === null || over(base, at) ? { action: 'KEEP', reason: 'NO_COMPLETION_TIME' } : { action: 'SKIP', reason: 'NOT_DUE' };
  }
  if (!over(completed, at)) return { action: 'SKIP', reason: 'NOT_DUE' };
  if (unresolved({ ...job, id }, root)) return { action: 'KEEP', reason: 'UNRESOLVED' };
  return { action: 'PURGE', reason: 'DUE', completedAt: new Date(completed).toISOString() };
}

export function retentionSummary(root, now = Date.now()) {
  const summary = { retentionDays: RECIPIENT_RETENTION_DAYS, due: 0, dueIds: [], alreadyPurged: 0,
    kept: { IN_PROGRESS: 0, UNRESOLVED: 0, NO_COMPLETION_TIME: 0 }, keptIds: { IN_PROGRESS: [], UNRESOLVED: [], NO_COMPLETION_TIME: [] }, keptTotal: 0 };
  for (const [id, job] of Object.entries(root?.jobs || {}).sort(([a], [b]) => a.localeCompare(b))) {
    const decision = retentionDecision(id, job, now, root);
    if (decision.action === 'PURGE') { summary.due++; summary.dueIds.push(id); }
    else if (decision.action === 'KEEP') { summary.kept[decision.reason]++; summary.keptIds[decision.reason].push(id); summary.keptTotal++; }
    else if (decision.reason === 'ALREADY_PURGED') summary.alreadyPurged++;
  }
  return summary;
}

// ---- 허용 목록 ----
const pick = (source, keys) => {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of keys) if (source[key] !== undefined && source[key] !== null) out[key] = source[key];
  return out;
};
const JOB_KEEP = ['id', 'status', 'orderKind', 'orderOrigin', 'sourceSystem', 'scheduleKey', 'executionMode',
  'createdAt', 'updatedAt', 'createdByName', 'createdByEmail', 'updatedByName', 'updatedByEmail', 'totalRows', 'readyRows', 'holdRows', 'failedRows'];
const ROW_KEEP = ['lineNo', 'sourceLineNo', 'sourceSystem', 'orderId', 'category', 'productName', 'option', 'quantity', 'expectedPrice', 'status',
  'orderKind', 'supplier', 'centerQueueId', 'sourceDate'];
const REPORT_KEEP = ['workerId', 'startedAt', 'finishedAt', 'totalRows', 'successRows', 'failedRows', 'holdRows', 'shippingNoticeRows', 'submittedRows',
  'reviewState', 'transport'];
const DETAIL_KEEP = ['lineNo', 'status', 'productId', 'unitPrice', 'quantity', 'shippingFee', 'totalPrice', 'settlePrice', 'deliveryCharge',
  'orderNumber', 'submittedAt', 'vendor', 'orderGroup', 'submissionState', 'optionName'];
const REVIEW_KEEP = ['state', 'decision', 'required', 'finalSubmissionApproved', 'finalSubmissionApprovedAt', 'reviewedByName', 'reviewedByEmail',
  'reviewedFromStatus', 'submissionRequestId', 'updatedAt'];
const APPROVAL_KEEP = ['approved', 'approvedBy', 'approvedAt', 'scope'];
const DONE_KEEP = ['doneAt', 'doneByName', 'method', 'scheduleKey', 'previousStatus'];
const SUBMISSION_KEEP = ['state', 'attemptId', 'startedAt', 'submittedAt', 'orderNumber'];
const AUDIT_KEEP = ['id', 'jobId', 'action', 'actorName', 'actorEmail', 'createdAt'];
const CENTER_KEEP = ['id', 'supplier', 'channel', 'state', 'jobId', 'reservedAt', 'completedAt', 'completedVia', 'uploadedAt', 'uploadedDay', 'replacedAt'];
const CENTER_ROW_KEEP = ['lineNo', 'sourceLineNo', 'sourceDate', 'productName', 'option', 'quantity', 'status', 'orderKind', 'supplier', 'category'];

// Firebase는 숫자 키가 촘촘하면 배열로 돌려준다(예: 제출 기록 행 2·3 → [null, null, {...}, {...}]).
// 배열이어도 원래 키(행 번호)를 그대로 유지한 객체로 만든다.
const mapValues = (value, fn) => Object.fromEntries(Object.entries(value || {}).filter(([, item]) => item && typeof item === 'object').map(([key, item]) => [key, fn(item)]));

// 원본 파일명에는 센터·지사·수령인 이름이 들어갈 수 있다(centerOrderContext가 파일명에서 수취인을 찾는다).
// 원문 대신 날짜·업체로 표시명을 만든다. 같은 날짜·업체 파일 경고는 sourceDate·sourceSystem으로 계속 동작한다.
export function purgedFilename(job) {
  const date = orderFileDate(job || {});
  return [date, job?.sourceSystem ? `직배(${job.sourceSystem})` : '', '발주서(파일명 삭제됨)'].filter(Boolean).join('_');
}

function purgeReport(report) {
  if (!report || typeof report !== 'object') return null;
  // 보고서 문구(reason·특이사항·출고 안내·우편번호 판정)에는 수령인 정보가 섞일 수 있어 남기지 않는다.
  return { ...pick(report, REPORT_KEEP), canSubmit: false, details: detailsOf(report).map(detail => ({ ...pick(detail, DETAIL_KEEP), reason: '' })) };
}

export function purgeJobRecipient(job, purgedAt, completedAt) {
  const next = pick(job, JOB_KEEP);
  const sourceDate = orderFileDate(job || {});
  if (sourceDate) next.sourceDate = sourceDate;
  next.filename = purgedFilename(job);
  next.rows = rowsOf(job).map(row => pick(row, ROW_KEEP));
  const report = purgeReport(job.report);
  if (report) next.report = report;
  if (job.dashboardReview) next.dashboardReview = pick(job.dashboardReview, REVIEW_KEEP);
  if (job.dashboardApproval) next.dashboardApproval = pick(job.dashboardApproval, APPROVAL_KEEP);
  if (job.vendorOrderDone) next.vendorOrderDone = pick(job.vendorOrderDone, DONE_KEEP);
  if (job.submission?.rows) next.submission = { rows: mapValues(job.submission.rows, row => pick(row, SUBMISSION_KEEP)) };
  if (job.auditLogs) next.auditLogs = mapValues(job.auditLogs, log => pick(log, AUDIT_KEEP));
  next.recipientPurge = { purgedAt, completedAt, retentionDays: RECIPIENT_RETENTION_DAYS, by: 'local-daemon' };
  return next;
}

export function purgeCenterEntry(entry, purgedAt) {
  return { ...pick(entry, CENTER_KEEP), row: pick(entry?.row, CENTER_ROW_KEEP), recipientPurgedAt: purgedAt };
}

// 트랜잭션 안에서 매번 새로 판정한다. Firebase가 동시 변경으로 함수를 다시 호출하면 상태가 바뀐 작업은 건너뛴다.
export function applyRecipientRetention(root, now = new Date(), { limit = RECIPIENT_RETENTION_LIMIT } = {}) {
  const at = new Date(now);
  const purgedAt = at.toISOString();
  const purgedIds = [];
  if (!root || typeof root !== 'object' || !root.jobs) return { root, purgedIds };
  for (const [id, job] of Object.entries(root.jobs).sort(([a], [b]) => a.localeCompare(b))) {
    if (purgedIds.length >= limit) break;
    const decision = retentionDecision(id, job, at.getTime(), root);
    if (decision.action !== 'PURGE') continue;
    root.jobs[id] = purgeJobRecipient(job, purgedAt, decision.completedAt);
    const entries = root['center-queue']?.entries;
    if (entries) for (const [key, entry] of Object.entries(entries)) {
      if (entry?.jobId === id) entries[key] = purgeCenterEntry(entry, purgedAt);
    }
    purgedIds.push(id);
  }
  if (purgedIds.length) {
    const auditId = `${at.getTime()}-recipient-purge`;
    root.auditLogs ??= {};
    // 감사 기록에는 건수와 작업 ID만 남긴다.
    root.auditLogs[auditId] = { id: auditId, action: 'RECIPIENT_INFO_PURGED', count: purgedIds.length, jobIds: purgedIds, createdAt: purgedAt };
  }
  return { root, purgedIds };
}

// 운영 페이지 표시용. 저장하지 않는 화면 전용 사본이다.
export function recipientDisplayRows(job) {
  const rows = rowsOf(job);
  if (!isRecipientPurged(job)) return rows;
  return rows.map(row => ({ ...row, recipientName: RECIPIENT_PURGED_LABEL, recipientPhone: '', zipcode: '', address: '', addressDetail: '',
    memo: '', destination: '', customerName: '', centerOrder: false, centerOrderEvidence: [], reason: `${RECIPIENT_PURGED_LABEL} · 주문 기록만 보관` }));
}

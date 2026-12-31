// 브라우저와 서버가 같은 순서로 승인 대상 행을 직렬화한다. 고객정보를 저장하거나 출력하지 않는다.
import { ecountSubmissionBlock } from "./ecount-guard.mjs";

// 1단계(금액 확인) 보고서의 행별 결제금액·배송비. 사람이 본 금액을 승인 증명과 2단계 대조에 묶는다.
export function approvedAmount(detail) {
  const settlePrice = detail?.settlePrice, deliveryCharge = detail?.deliveryCharge;
  if (!(Number.isSafeInteger(settlePrice) && settlePrice >= 0 && Number.isSafeInteger(deliveryCharge) && deliveryCharge >= 0)) return null;
  if (detail?.vendor === 'eroum') {
    if (detail.paymentMethod !== '월 마감 정산' || detail.installationCharge !== 0 || detail.remoteAreaCharge !== 0) return null;
    return { settlePrice, deliveryCharge, installationCharge: 0, remoteAreaCharge: 0, paymentMethod: detail.paymentMethod };
  }
  return { settlePrice, deliveryCharge };
}

const isEroum = value => ['이로움', 'THK', 'THKC', 'eroum'].includes(String(value ?? '').trim());
function amountFor(job, lineNo) {
  const detail = detailFor(job, lineNo);
  const row = job.rows?.find((r, i) => (r.lineNo ?? i + 1) === lineNo);
  return approvedAmount(isEroum(row?.sourceSystem) || isEroum(job.sourceSystem) ? { ...detail, vendor: 'eroum' } : detail);
}

function detailFor(job, lineNo) {
  const details = Array.isArray(job?.report?.details) ? job.report.details : [];
  const matches = details.filter(detail => detail?.lineNo === lineNo);
  return matches.length === 1 ? matches[0] : null;
}

// 한 배송지 묶음의 모든 행이 같은 1단계 금액을 가져야 한다. 없거나 다르면 null(제출 보류).
export function groupApprovedAmount(job, lineNos) {
  if (!Array.isArray(lineNos) || !lineNos.length) return null;
  const amounts = lineNos.map(lineNo => amountFor(job, lineNo));
  if (amounts.some(amount => !amount)) return null;
  return amounts.every(amount => JSON.stringify(amount) === JSON.stringify(amounts[0]))
    ? amounts[0] : null;
}

export const APPROVED_AMOUNT_MISSING = "1단계 금액 확인 결과에 결제금액·배송비가 없거나 같은 배송지 안에서 다릅니다. 금액 확인을 다시 실행해 주세요.";

export const APPROVED_AMOUNT_TEXT_MISMATCH = "금액 확인 결과 문구의 결제금액·배송비가 승인 대상 금액과 다릅니다. 금액 확인을 다시 실행해 주세요.";

// 운영 페이지의 주문하기 전 검사. 워커의 묶음별 검사와 같은 규칙(행별 금액 존재, 같은 묶음은 같은 금액)이다.
export function approvalAmountProblem(job) {
  // 이카운트 업체 작업은 금액 확인·승인 대상이 아니다(저장 기능 준비 중).
  const ecountBlock = ecountSubmissionBlock(job);
  if (ecountBlock) return ecountBlock;
  const rows = Array.isArray(job?.rows) ? job.rows : [];
  if (!rows.length) return APPROVED_AMOUNT_MISSING;
  const groups = new Map();
  for (const [index, row] of rows.entries()) {
    const lineNo = row?.lineNo ?? index + 1;
    const detail = detailFor(job, lineNo);
    const amount = amountFor(job, lineNo);
    if (!amount) return APPROVED_AMOUNT_MISSING;
    // 화면 문구에 적힌 금액이 승인 대상 숫자와 다르면 사람이 본 금액과 승인 금액이 어긋난 것이라 막는다.
    for (const match of String(detail.reason ?? "").matchAll(/결제금액\s+([\d,]+)원,\s*배송비\s+([\d,]+)원/g)) {
      if (Number(match[1].replaceAll(",", "")) !== amount.settlePrice || Number(match[2].replaceAll(",", "")) !== amount.deliveryCharge) return APPROVED_AMOUNT_TEXT_MISMATCH;
    }
    const key = Number.isInteger(detail.orderGroup) ? `${detail.vendor ?? ""}:${detail.orderGroup}` : `line:${lineNo}`;
    groups.set(key, [...(groups.get(key) ?? []), lineNo]);
  }
  return [...groups.values()].every(lineNos => groupApprovedAmount(job, lineNos)) ? null : APPROVED_AMOUNT_MISSING;
}

// 운영 페이지의 이로움 주문하기 전 검사(12-29, 12-31 여러 상품). 금액 확인 결과의 배송지 묶음(orderGroup)마다 상품 1~30행,
// 작업 전체 30행 이하다. 같은 묶음의 행은 원본 배송지 칸이 같고 다른 묶음과는 달라야 하며, 같은 묶음에 같은 상품·옵션이
// 두 행이면 막는다. 워커의 eroumScopeProblem(b2b-orders.mjs)과 같은 범위이며 워커가 원본 행으로 다시 검사한다.
export const EROUM_DESTINATION_SCOPE_REASON = "이로움은 배송지마다 상품 1~30행(작업 전체 30행 이하)까지 주문할 수 있습니다. 같은 배송지에 같은 상품·옵션이 2행 이상이거나 배송지 묶음을 확인하지 못하면 보류합니다.";
const destinationText = row => JSON.stringify(["destination", "recipientName", "recipientPhone", "address", "addressDetail", "zipcode"]
  .map(key => String(row?.[key] ?? "").normalize("NFC").replace(/\s+/g, " ").trim()));
export function eroumDestinationProblem(job) {
  const rows = Array.isArray(job?.rows) ? job.rows : [];
  const details = Array.isArray(job?.report?.details) ? job.report.details : [];
  if (!rows.length || rows.length > 30 || details.length !== rows.length) return EROUM_DESTINATION_SCOPE_REASON;
  const lineNos = rows.map((row, index) => row?.lineNo ?? index + 1);
  if (new Set(lineNos).size !== lineNos.length || !lineNos.every(lineNo => details.filter(detail => detail?.lineNo === lineNo).length === 1)) return EROUM_DESTINATION_SCOPE_REASON;
  const byGroup = new Map();
  for (const [index, row] of rows.entries()) {
    const detail = details.find(item => item?.lineNo === lineNos[index]);
    const group = detail?.orderGroup;
    if (!Number.isSafeInteger(group) || group < 1 || typeof detail.productId !== "string" || !detail.productId) return EROUM_DESTINATION_SCOPE_REASON;
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push({ destination: destinationText(row), product: JSON.stringify([detail.productId, String(detail.optionName ?? "")]) });
  }
  const numbers = [...byGroup.keys()].sort((a, b) => a - b);
  if (numbers.some((group, index) => group !== index + 1)) return EROUM_DESTINATION_SCOPE_REASON;
  const destinations = [...byGroup.values()].map(members => members[0].destination);
  if (new Set(destinations).size !== destinations.length) return EROUM_DESTINATION_SCOPE_REASON;
  for (const members of byGroup.values()) {
    if (members.length > 30 || members.some(member => member.destination !== members[0].destination) ||
        new Set(members.map(member => member.product)).size !== members.length) return EROUM_DESTINATION_SCOPE_REASON;
  }
  return null;
}

export function submissionContent(job) {
  const fields = ["lineNo", "sourceSystem", "orderId", "productName", "option", "quantity", "expectedPrice",
    "recipientName", "recipientPhone", "zipcode", "address", "addressDetail", "memo", "destination",
    "주문번호", "납품처", "납품처전화번호", "품명", "주문수량", "비고(내역)"];
  const sheets = (Array.isArray(job.sourceWorkbook?.sheets) ? job.sourceWorkbook.sheets : [])
    .map(sheet => [String(sheet?.name ?? ""), String(sheet?.state ?? "")]);
  const rows = (job.rows ?? []).map((row, index) => {
    const data = row.postcodeSearchResponse?.resultData;
    const postcodeEvidence = row.postcodeSearchResponse === undefined ? null : [String(data?.codeData?.code ?? ""),
      (Array.isArray(data?.addressData) ? data.addressData : [])
        .map(item => [item?.roadAddress, item?.groundAddress, item?.zoneCode].map(value => String(value ?? "")))];
    // 1단계 결제금액·배송비를 고정 위치에 넣는다. 승인 뒤 보고서 금액이 바뀌면 증명이 맞지 않는다.
    const amount = amountFor(job, row.lineNo ?? index + 1);
    const amountEvidence = amount ? [String(amount.settlePrice), String(amount.deliveryCharge), ...(isEroum(row.sourceSystem) || isEroum(job.sourceSystem) ? [String(amount.installationCharge), String(amount.remoteAreaCharge), amount.paymentMethod] : [])] : null;
    const source = row.sourceWorkbook;
    const centerSource = row.centerQueueId ? [String(row.centerQueueId), String(row.sourceLineNo ?? ''), String(row.selectedSheet ?? ''),
      String(source?.filename ?? ''), (source?.sheets || []).map(sheet => [String(sheet?.name ?? ''), String(sheet?.state ?? '')])] : null;
    return [[...fields, "sourceFile", "sourceDate", "sourceSheet"].map(key => String(row[key] ?? "")), postcodeEvidence, amountEvidence, ...(centerSource ? [centerSource] : [])];
  });
  return JSON.stringify([String(job.sourceSystem ?? ""), String(job.filename ?? job.sourceFile ?? ""), String(job.sourceDate ?? ""),
    String(job.selectedSheet ?? ""), String(job.sourceWorkbook?.filename ?? ""), sheets, rows]);
}

// 승인 시각 검사. 승인 시각은 다른 PC 브라우저가 적으므로 이 PC 시계가 조금 느리면 미래로 보일 수 있다.
// 미래는 최대 2분까지만 시계 차이로 허용하고, 30분 상한은 그대로 둔다.
export const APPROVAL_MAX_AGE_MS = 30 * 60_000;
export const APPROVAL_MAX_CLOCK_SKEW_MS = 2 * 60_000;
export function approvalTimeStatus(approvedAtText, nowMs = Date.now()) {
  const approved = Date.parse(approvedAtText ?? "");
  if (!Number.isFinite(approved) || !Number.isFinite(nowMs)) return "invalid";
  if (approved - nowMs > APPROVAL_MAX_CLOCK_SKEW_MS) return "future";
  if (nowMs - approved > APPROVAL_MAX_AGE_MS) return "expired";
  return "ok";
}

export const APPROVAL_HOLD_REASONS = {
  proof: "입력한 승인 코드가 회사 PC에 저장된 코드와 다릅니다. 실제 주문은 실행하지 않았습니다. 금액 확인 다시 실행 후 승인 코드를 다시 넣어 주세요.",
  content: "승인한 뒤 주문 내용이나 금액이 바뀌었습니다. 실제 주문은 실행하지 않았습니다. 금액 확인을 다시 실행한 뒤 다시 승인해 주세요.",
  future: "승인 시각이 회사 PC 시계보다 2분 넘게 앞서 있어 시계 차이로 보류했습니다. 실제 주문은 실행하지 않았습니다. 두 PC의 시계를 맞춘 뒤 다시 승인해 주세요.",
  expired: "최종 주문 승인이 30분을 지나 만료되었거나 승인 시각이 올바르지 않습니다. 최신 준비 결과를 다시 확인해 주세요.",
  other: "최종 주문 승인을 확인하지 못했습니다. 금액 확인 후 다시 승인해 주세요.",
};
// 보류 원인별 문구. 증명값이나 코드는 문구에 넣지 않는다. 승인 코드 → 내용 증명 → 시각 순으로 먼저 틀린 것을 알린다.
export function approvalHoldReason({ proofValid, contentProofValid, timeStatus }) {
  if (!proofValid) return APPROVAL_HOLD_REASONS.proof;
  if (!contentProofValid) return APPROVAL_HOLD_REASONS.content;
  if (timeStatus === "future") return APPROVAL_HOLD_REASONS.future;
  if (timeStatus !== "ok") return APPROVAL_HOLD_REASONS.expired;
  return APPROVAL_HOLD_REASONS.other;
}

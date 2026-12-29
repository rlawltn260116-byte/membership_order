// 이카운트 업체(세비앙·명성실버케어·에이엠이) 작업의 운영 페이지 쪽 규칙.
//  1) 작업 판별과 "저장 기능 준비 중" 차단(화면·승인·대기열·감시기·예전 실행 경로가 같은 함수를 쓴다)
//  2) 발주서 행 → 주문서 계획 입력, 계획 → 화면용 보기 모델(쉬운 한국어, 내부 용어 없음)
// 주문서 규칙 자체는 ecount-order-plan.mjs(Python ecount_order_plan.py와 같은 규칙)에 있다.
// 이 단계는 주문서 내용 확인과 작업 저장까지이며 이카운트 접속·주문 저장·제출 경로는 없다.
import { ECOUNT_HOLD_REASON } from "./ecount-destination.mjs";
import { ECOUNT_VENDOR_NAMES, ECOUNT_PENDING_NOTICE, ECOUNT_SUBMIT_BLOCK, ecountVendorOf, isEcountJob, ecountSubmissionBlock } from "./ecount-guard.mjs";
import { planEcountOrders, resolveEcountProduct, parseQuantity, LINKED, OPEN_VENDORS, NOT_OPEN_REASON } from "./ecount-order-plan.mjs";

export { ECOUNT_VENDOR_NAMES, ECOUNT_PENDING_NOTICE, ECOUNT_SUBMIT_BLOCK, ecountVendorOf, isEcountJob, ecountSubmissionBlock };
export const ECOUNT_OPEN_VENDORS = OPEN_VENDORS;
export const ECOUNT_DESTINATION_HOLD_TEXT = "납품처 끝에서 수취인 이름을 확정할 수 없음: 이름 없이 주소만 있거나 이름이 주소에 붙어 있거나 이름 모양이 아님";
export const ECOUNT_CENTER_ROWS_REASON = "센터 발주에서 합쳐진 행이 있음: 센터 행을 이카운트 주문서에 합치는 규칙이 정해지지 않아 확인 전 보류";

const norm = (value) => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

// 화면에 열린 업체만. 파일명으로 업체를 판별한다(업체 카드로 올린 파일은 카드가 정한 업체가 우선이다).
export function ecountVendorFromFilename(filename) {
  const base = String(filename ?? "").normalize("NFKC").split(/[\\/]/).at(-1);
  return /명성\s*실버\s*케어/.test(base) ? "명성실버케어" : null;
}

export function isOpenEcountVendor(vendor) {
  return ECOUNT_OPEN_VENDORS.includes(ecountVendorOf(vendor));
}

// 납품처 해석 결과를 사람이 읽는 말로. 내부 형태 이름은 쓰지 않는다.
const FORM_TEXT = {
  가: "납품처 끝의 센터·지사 이름을 수취인으로 분리",
  나: "납품처 끝의 센터·지사 이름과 괄호 안 이름을 함께 수취인으로 분리",
  다: "납품처 끝의 사람 이름을 수취인으로 분리",
  라: "납품처 끝의 매장·업체 이름을 수취인으로 분리",
};
export function ecountRecipientSource(analysis, { structured = false } = {}) {
  if (structured) return "납품처 칸이 수취인(주소는 별도 칸)";
  if (analysis.ecountForm && FORM_TEXT[analysis.ecountForm]) return FORM_TEXT[analysis.ecountForm];
  if (analysis.recipientSource === "비고 센터명") return "비고에서 센터 이름을 확인";
  if (analysis.recipientSource === "파일명 센터명") return "파일명에서 센터 이름을 확인";
  return analysis.originalDestination && analysis.name && analysis.originalDestination !== analysis.name
    ? "납품처 원문에서 이름 부분을 분리" : "납품처 칸 그대로";
}
export const ecountDestinationReason = (analysis) => analysis.reason === ECOUNT_HOLD_REASON ? ECOUNT_DESTINATION_HOLD_TEXT : analysis.reason;

// 발주서 품목 표기에서 모델 표기를 그대로 꺼낸다(예: "안전손잡이 DGP-0002" → "DGP-0002"). 정규화하지 않는다.
// 못 꺼내면 빈 문자열이고 이 경우 연결표의 원본 품목 표기와 정확히 맞아야 연결된다.
export function ecountModelOf(productName) {
  const matches = [...norm(productName).matchAll(/[A-Za-z]{2,6}-\d{1,5}(?:-[A-Za-z0-9]{1,4})?/g)];
  return matches.length ? matches.at(-1)[0] : "";
}

// 화면 주문 행 → 주문서 계획 입력 행. 비고는 원문 그대로 둔다.
export function ecountPlanInput(rows) {
  return (rows ?? []).map((row, index) => {
    const product = norm(row.productName);
    return { row_no: row.lineNo ?? index + 1, recipient: row.recipientName ?? "", phone: row.recipientPhone ?? "",
      address: [row.address, row.addressDetail].map(norm).filter(Boolean).join(" "), model: ecountModelOf(product), product,
      quantity: row.quantity, note: row.memo ?? "" };
  });
}

const LINK_TEXT = { CANDIDATE: "후보 품목만 있어 사용자 확인 전 보류", NOT_FOUND: "이카운트에서 찾지 못한 품목", UNMAPPED: "연결표에 없는 품목",
  AMBIGUOUS: "연결표 항목이 둘 이상 맞음" };
const easy = (reason) => String(reason ?? "").replaceAll("HOLD", "보류").replace(/주문서 [^ ]+ 보류/, "주문서 전체 보류");

// 화면용 보기 모델. 상태는 READY(준비됨)·HOLD(보류) 두 가지다. 보류 사유는 쉬운 한국어로 모은다.
// splitRowNos: 발주처를 알 수 없어 부품 주문 작업으로 따로 저장된 원본 행 번호. 이 행이 빠진 주문서는 온전하지 않으므로 전체 보류다.
export function buildEcountOrderView(vendor, jobRows, productMap, splitRowNos = []) {
  const rows = Array.isArray(jobRows) ? jobRows : Object.values(jobRows ?? {});
  const view = { vendor, open: ECOUNT_OPEN_VENDORS.includes(vendor), status: "HOLD", statusLabel: "보류", orders: [], heldRows: [], orderReasons: [],
    totals: { sourceQuantity: 0, plannedQuantity: 0, sourceQuantityUnknownRows: 0, lineCount: 0 }, notices: [], centerRowCount: 0 };
  if (!view.open) { view.orderReasons.push(NOT_OPEN_REASON); return view; }
  const input = ecountPlanInput(rows);
  const plan = planEcountOrders(vendor, input);
  const reasons = new Map(); // 원본 행 번호 → 사유 목록(중복 제거)
  const addReason = (rowNo, reason) => {
    const list = reasons.get(rowNo) ?? [];
    if (reason && !list.includes(reason)) list.push(reason);
    reasons.set(rowNo, list);
  };
  rows.forEach((row, index) => {
    const rowNo = input[index].row_no;
    // 저장 전·후 모두 같은 결과가 나오도록 행에 남은 사유도 쉬운 문구로 다시 모은다(중복은 합친다).
    if (row.status && row.status !== "READY" && row.reason) for (const part of String(row.reason).split("; ")) addReason(rowNo, easy(part));
    if (row.option) addReason(rowNo, `상품 옵션(${row.option})은 이카운트 품목으로 확정할 수 없음`);
    const link = resolveEcountProduct(vendor, input[index].model, input[index].product, productMap);
    if (link.status !== LINKED) addReason(rowNo, `이카운트 품목과 연결하지 못함: ${LINK_TEXT[link.status] ?? link.reason}`);
    if (row.centerQueueId) { addReason(rowNo, ECOUNT_CENTER_ROWS_REASON); view.centerRowCount += 1; }
  });
  for (const entry of plan.row_issues) for (const reason of entry.reasons) addReason(entry.row_no, easy(reason));
  const orderReasons = [];
  const split = Object.values(splitRowNos ?? {});
  if (split.length) orderReasons.push(`발주서 ${split.join(', ')}행이 연결되지 않은 상품이라 부품 주문 작업으로 따로 저장됨: 이 주문서에 빠진 행이 있어 전체 보류`);
  for (const order of plan.orders) for (const reason of order.hold_reasons) {
    const match = /^행 (.+?): (.*)$/.exec(reason);
    if (match) addReason(isNaN(Number(match[1])) ? match[1] : Number(match[1]), easy(match[2]));
    else orderReasons.push(easy(reason));
  }
  for (const reason of plan.hold_reasons) if (!/^(행 |주문서 )/.test(reason) && !orderReasons.includes(easy(reason))) orderReasons.push(easy(reason));

  const links = new Map(rows.map((row, index) => [input[index].row_no, resolveEcountProduct(vendor, input[index].model, input[index].product, productMap)]));
  const sourceRows = new Map(rows.map((row, index) => [input[index].row_no, row]));
  view.orders = plan.orders.map((order, index) => {
    const lines = order.lines.map((line, lineIndex) => {
      const rowNo = line.source_rows[0];
      const source = sourceRows.get(rowNo);
      const link = links.get(rowNo);
      return { no: lineIndex + 1, rowNo, recipient: line.recipient, phone: line.phone, address: line.address, memo: line.memo,
        productText: line.product || line.model, itemCode: link?.status === LINKED ? link.entry.prodCd : "", itemName: link?.status === LINKED ? link.entry.prodDes : "",
        quantity: line.quantity, truckRequest: line.truck_request === true,
        destinationText: source?.destination ?? "", recipientHow: source?.recipientSource ?? "", centerRow: Boolean(source?.centerQueueId) };
    });
    return { key: order.order_key, title: `주문서 ${index + 1}`, planStatus: order.status, lines, lineCount: lines.length,
      totalQuantity: lines.reduce((sum, line) => sum + line.quantity, 0) };
  });
  // 원본 총수량: 시트의 모든 행(보류 행 포함)의 수량. 읽을 수 없는 수량은 따로 센다.
  for (const item of input) {
    const quantity = parseQuantity(item.quantity);
    if (quantity === null) view.totals.sourceQuantityUnknownRows += 1;
    else view.totals.sourceQuantity += quantity;
  }
  view.totals.plannedQuantity = view.orders.reduce((sum, order) => sum + order.totalQuantity, 0);
  view.totals.lineCount = view.orders.reduce((sum, order) => sum + order.lineCount, 0);
  if (view.totals.sourceQuantityUnknownRows || view.totals.sourceQuantity !== view.totals.plannedQuantity) {
    orderReasons.push(view.totals.sourceQuantityUnknownRows
      ? `원본 총수량을 계산할 수 없음: 수량을 읽을 수 없는 행 ${view.totals.sourceQuantityUnknownRows}개`
      : `원본 총수량(${view.totals.sourceQuantity})과 주문서 총수량(${view.totals.plannedQuantity})이 다름`);
  }
  view.heldRows = [...reasons.entries()].filter(([, list]) => list.length)
    .map(([rowNo, list]) => ({ rowNo, reasons: list })).sort((a, b) => Number(a.rowNo) - Number(b.rowNo));
  view.orderReasons = orderReasons;
  for (const order of view.orders) order.status = !view.heldRows.length && !orderReasons.length && order.planStatus === "PLANNED" ? "READY" : "HOLD";
  view.status = view.orders.length && !split.length && view.orders.every((order) => order.status === "READY") && plan.status === "PLANNED" ? "READY" : "HOLD";
  view.statusLabel = view.status === "READY" ? "준비됨" : "보류";
  view.notices.push(ECOUNT_PENDING_NOTICE);
  view.reviewFlags = plan.review_flags.map((flag) => easy(flag.message));
  return view;
}

// 보기 모델에서 보류가 확인된 행만 HOLD로 표시한 행 목록(저장용). 다른 필드는 건드리지 않는다.
export function applyEcountRowHolds(rows, view) {
  const held = new Map(view.heldRows.map((entry) => [entry.rowNo, entry.reasons]));
  return rows.map((row, index) => {
    const rowNo = row.lineNo ?? index + 1;
    const reasons = held.get(rowNo);
    if (!reasons?.length) return row;
    const own = row.reason ? String(row.reason).split("; ") : [];
    return { ...row, status: row.status === "FAILED" ? "FAILED" : "HOLD", reason: [...own, ...reasons.filter((reason) => !own.includes(reason))].join("; ") };
  });
}

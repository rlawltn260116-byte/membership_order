// 이카운트 업체 발주서 행 → 주문서 계획. 운영 페이지(브라우저)가 쓰는 JavaScript 판이다.
//
// 규칙의 원본은 ecount_order_plan.py(Python)이며 docs/ecount-ordering.md "확정 업체별 규칙"이 근거다.
// 화면은 브라우저에서 돌아야 하므로 같은 규칙을 JavaScript로 옮겼다. 두 구현이 어긋나지 않게
// ecount-order-plan.test.mjs가 같은 입력(합성 사례 전부 + 로컬 11·12월 명성 32개 파일)을 Python에도 넣어
// 결과 전체(상태·주문서·줄·사유·합계)가 같은지 대조한다. 규칙을 고치면 두 파일을 함께 고친다.
//
// 이 모듈은 명성실버케어만 연다. 세비앙·에이엠이는 규칙이 Python에만 있고 화면에는 열지 않았다
// (PLANNERS에 계획 함수를 추가하면 열린다). 네트워크·파일·환경 접근이 없는 순수 함수다.
export const MYEONGSEONG = "명성실버케어";
export const KNOWN_VENDORS = Object.freeze(["세비앙", "명성실버케어", "에이엠이"]);
export const MAX_ROW_QUANTITY = 1000; // ecount_order_plan.py MAX_ROW_QUANTITY와 같다.
export const QUANTITY_LIMIT_REASON = `수량이 상한(${MAX_ROW_QUANTITY})을 넘음: 확인 필요`;
export const UNSPECIFIED_PRODUCT_REASON = "품목 미지정: 상품이 정해지지 않아 처리 방법 확인 전 보류";
export const UNSPECIFIED_INSTALL_REASON = "비고에 설치 요청이 있음: 품목·설치 처리 방법 확인 필요";
export const NOT_OPEN_REASON = "이 업체의 주문서 규칙은 화면에 아직 열지 않음";

// Python str.split()/strip()이 공백으로 보는 글자와 같게 맞춘다(JS \s와 달리 \x1c-\x1f·\x85 포함, \ufeff 제외).
const WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const WS_RUN = new RegExp(`[${WS}]+`, "g");
const WS_EDGE = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
const TRUCK_WORD = /용차|화물/;
const TRUCK_REQUEST = new RegExp(`(용차|화물)[${WS}]*(출고|발송|배송)`);
const UNCLEAR_MARKS = ["아님", "아니", "말고", "취소", "없", "불가", "금지", "불필요", "제외", "않",
  "하지마", "마세요", "문의", "가능한지", "가능여부", "가능할", "?", "？"];
const REQUIRED = [["recipient", "수취인"], ["phone", "연락처"], ["address", "주소"]];
const QUANTITY_TEXT = /^[0-9]+(?:\.[0-9]+)?$/;

const text = (value) => (typeof value === "string" ? value.replace(WS_EDGE, "").replace(WS_RUN, " ") : "");
const pyStrip = (value) => value.replace(WS_EDGE, "");
const hasKey = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// 양의 정수만 받는다. 2, 2.0, "2"는 2. 그 밖(0·음수·소수·문자·불리언·지수 표기)은 null.
export function parseQuantity(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = pyStrip(String(value));
  if (!QUANTITY_TEXT.test(raw)) return null;
  const [whole, fraction = ""] = raw.split(".");
  if (/[^0]/.test(fraction)) return null; // 소수 부분이 0이 아니면 정수가 아니다.
  const stripped = whole.replace(/^0+(?=\d)/, "");
  if (stripped === "0") return null;
  // 상한보다 훨씬 큰 값은 자릿수만 보고 걸러 부동소수 오차를 피한다(어차피 상한 초과로 보류된다).
  return stripped.length > 15 ? Number.MAX_SAFE_INTEGER : Number(stripped);
}

export function isUnspecifiedProduct(row) {
  return ["model", "product"].some((key) => row[key].replace(WS_RUN, "").includes("품목미지정"));
}

function normalizeRows(rows) {
  const clean = [], issues = new Map(), seen = new Set(), dropped = [];
  const issue = (rowNo, reason, placed) => {
    const entry = issues.get(rowNo) ?? { row_no: rowNo, reasons: [], placed };
    entry.reasons.push(reason);
    entry.placed = entry.placed && placed;
    issues.set(rowNo, entry);
  };
  rows.forEach((rawValue, index) => {
    const raw = rawValue && typeof rawValue === "object" && !Array.isArray(rawValue) ? rawValue : {};
    const rowNo = hasKey(raw, "row_no") ? raw.row_no : `#${index + 1}`;
    if (seen.has(rowNo) || rowNo === null || rowNo === undefined || rowNo === "") {
      issue(`${rowNo === null ? "None" : rowNo}(중복·누락 #${index + 1})`, "원본 행 번호 중복 또는 없음", false); // Python의 None 표기와 같게
      dropped.push({ row_no: rowNo, ...Object.fromEntries(REQUIRED.map(([key]) => [key, text(raw[key])])) });
      return;
    }
    seen.add(rowNo);
    const row = { row_no: rowNo, recipient: text(raw.recipient), phone: text(raw.phone), address: text(raw.address),
      model: text(raw.model), product: text(raw.product),
      note: typeof raw.note === "string" ? pyStrip(raw.note) : "", quantity_raw: raw.quantity, holds: [] };
    const missing = REQUIRED.filter(([key]) => !row[key]).map(([, label]) => label);
    if (!row.model && !row.product) missing.push("품목");
    if (missing.length) issue(rowNo, `필수 값 없음: ${missing.join(", ")}`, false);
    let quantity = parseQuantity(raw.quantity);
    if (quantity === null) issue(rowNo, "수량이 양의 정수가 아님", false);
    else if (quantity > MAX_ROW_QUANTITY) { issue(rowNo, QUANTITY_LIMIT_REASON, false); quantity = null; }
    row.quantity = quantity;
    const unspecified = isUnspecifiedProduct(row);
    if (unspecified) {
      issue(rowNo, UNSPECIFIED_PRODUCT_REASON, false);
      if (row.note.includes("설치")) issue(rowNo, UNSPECIFIED_INSTALL_REASON, false);
    }
    if (missing.length || quantity === null || unspecified) dropped.push(row);
    else clean.push(row);
  });
  return { clean, issues, dropped };
}

const customerKey = (row) => [row.recipient, row.phone, row.address];

// 수취인·연락처·주소 중 일부만 같은 서로 다른 고객 쌍을 찾는다. 합치지 않고 검토 표시만 한다.
function partialMatchFlags(rows) {
  const customers = new Map(); // 키 문자열 → { key, rows }
  for (const row of rows) {
    const key = customerKey(row);
    const id = JSON.stringify(key);
    if (!customers.has(id)) customers.set(id, { key, rows: [] });
    customers.get(id).rows.push(row.row_no);
  }
  const list = [...customers.values()], flags = [];
  list.forEach((a, i) => {
    for (const b of list.slice(i + 1)) {
      if (a.key.some((value, position) => value === b.key[position])) {
        flags.push({ code: "PARTIAL_CUSTOMER_MATCH",
          message: "수취인·연락처·주소 중 일부만 같은 고객이라 합치지 않음. 같은 고객인지 확인",
          rows: [...a.rows, ...b.rows] });
      }
    }
  });
  return flags;
}

// 비고의 용차·화물 요청을 판정한다. 반환: "request" | "none" | "unclear"(사유를 holds에 더한다).
function checkTruck(row) {
  const note = row.note;
  if (!TRUCK_WORD.test(note)) return "none";
  if (UNCLEAR_MARKS.some((mark) => note.includes(mark)) || !TRUCK_REQUEST.test(note)) {
    row.holds.push("비고에 용차·화물이 있으나 발송 요청인지 불분명함");
    return "unclear";
  }
  return "request";
}

const line = (row, quantity, extra = {}) => ({ model: row.model, product: row.product, quantity, source_rows: [row.row_no], ...extra });

function finishOrder(order, rows) {
  for (const row of rows.filter((item) => item.holds.length)) {
    order.hold_reasons.push(...row.holds.map((reason) => `행 ${row.row_no}: ${reason}`));
  }
  order.status = order.hold_reasons.length ? "HOLD" : "PLANNED";
  return order;
}

// 모든 주문 건을 주문서 1장에 줄로 넣는다. 용차·화물 요청 건만 수량을 합친 줄 1개다.
function planMyeongseong(rows) {
  const lines = [];
  for (const row of rows) {
    const truck = checkTruck(row);
    const info = { recipient: row.recipient, phone: row.phone, address: row.address, memo: row.note };
    if (truck === "request") lines.push(line(row, row.quantity, { truck_request: true, ...info }));
    else for (let count = 0; count < row.quantity; count += 1) lines.push(line(row, 1, info)); // 불분명(HOLD)이어도 줄은 나눠 추적한다.
  }
  const order = { order_key: `${MYEONGSEONG}:1`, vendor: MYEONGSEONG, status: "", hold_reasons: [], review_flags: [],
    header: {}, lines, source_rows: rows.map((row) => row.row_no) };
  return rows.length ? [finishOrder(order, rows)] : [];
}

function hold(order, reason) {
  order.hold_reasons.push(reason);
  order.status = "HOLD";
}

// 빠진 행이 들어갔어야 할 주문서를 HOLD한다. 명성실버케어는 발주서 전체가 주문서 1장이라 한 행만 빠져도 HOLD다.
function holdIncompleteOrders(vendor, orders, dropped) {
  const keys = REQUIRED.map(([key]) => key);
  for (const order of orders) {
    const rows = dropped.filter((row) => vendor === MYEONGSEONG || !keys.some((key) => row[key]) ||
      keys.some((key) => row[key] && row[key] === order.header[key])).map((row) => (row.row_no === null ? "None" : row.row_no));
    if (rows.length) hold(order, `이 주문서에 들어갈 수 있는 행이 빠져 있음: ${rows.join(", ")}`);
  }
}

// 원본 행 수량과 계획 줄 수량이 행마다·합계 모두 같은지 본다. 반환: 불일치 사유 목록.
function quantityCheck(rows, orders) {
  const planned = new Map();
  for (const order of orders) for (const item of order.lines) for (const rowNo of item.source_rows) {
    planned.set(rowNo, (planned.get(rowNo) ?? 0) + item.quantity);
  }
  const problems = [];
  for (const row of rows) {
    const got = planned.get(row.row_no) ?? 0;
    if (got !== row.quantity) problems.push(`행 ${row.row_no}: 원본 수량 ${row.quantity}, 계획 수량 ${got}`);
  }
  const known = new Set(rows.map((row) => row.row_no));
  if ([...planned.keys()].some((rowNo) => !known.has(rowNo))) problems.push("원본에 없는 행이 계획에 있음");
  const plannedTotal = [...planned.values()].reduce((sum, value) => sum + value, 0);
  if (plannedTotal !== rows.reduce((sum, row) => sum + row.quantity, 0)) problems.push("합계 수량 불일치");
  return problems;
}

// 화면에 연 업체의 계획 함수. 세비앙·에이엠이를 열려면 여기에 Python과 같은 규칙의 계획 함수를 더한다.
const PLANNERS = { [MYEONGSEONG]: planMyeongseong };
export const OPEN_VENDORS = Object.freeze(Object.keys(PLANNERS));

export function planEcountOrders(vendor, rows) {
  const plan = { vendor, status: "", submission_ready: false, hold_reasons: [], review_flags: [], orders: [],
    row_issues: [], unplaced_rows: [], totals: {} };
  if (!KNOWN_VENDORS.includes(vendor)) {
    plan.hold_reasons.push("규칙이 정해지지 않은 업체"); plan.status = "HOLD"; return plan;
  }
  if (!hasKey(PLANNERS, vendor)) { plan.hold_reasons.push(NOT_OPEN_REASON); plan.status = "HOLD"; return plan; }
  if (!Array.isArray(rows) || !rows.length) { plan.hold_reasons.push("발주서 행이 없음"); plan.status = "HOLD"; return plan; }
  const { clean, issues, dropped } = normalizeRows(rows);
  const orders = PLANNERS[vendor](clean);
  holdIncompleteOrders(vendor, orders, dropped);
  const mismatches = quantityCheck(clean, orders);
  if (mismatches.length) for (const order of orders) hold(order, "원본과 계획의 수량이 다름");
  plan.orders = orders;
  plan.review_flags = partialMatchFlags(clean);
  plan.row_issues = [...issues.values()];
  plan.unplaced_rows = plan.row_issues.filter((entry) => !entry.placed).map((entry) => entry.row_no);
  for (const entry of plan.row_issues) plan.hold_reasons.push(`행 ${entry.row_no}: ${entry.reasons.join("; ")}`);
  for (const order of orders) if (order.status === "HOLD") plan.hold_reasons.push(`주문서 ${order.order_key} HOLD`);
  plan.hold_reasons.push(...mismatches);
  plan.totals = {
    source_quantity: clean.reduce((sum, row) => sum + row.quantity, 0),
    planned_quantity: orders.reduce((sum, order) => sum + order.lines.reduce((inner, item) => inner + item.quantity, 0), 0),
    planned_rows: clean.length,
    unplaced_rows: plan.unplaced_rows.length,
  };
  plan.status = plan.hold_reasons.length ? "HOLD" : "PLANNED";
  return plan;
}

// ---- 상품 연결표(data/ecount-product-map.json). ecount_product_map.py resolve_product와 같은 규칙이다. ----
export const LINKED = "LINKED";
export function resolveEcountProduct(vendor, model, product, productMap) {
  const entries = productMap?.vendors?.[vendor];
  if (!Array.isArray(entries)) return { status: "UNMAPPED", entry: null, reason: "이 업체의 상품 연결표가 없음" };
  const wantedModel = text(model), wantedProduct = text(product);
  const hits = entries.filter((entry) => (wantedModel && text(entry.model) === wantedModel) ||
    (wantedProduct && (entry.sourceProducts ?? []).map(text).includes(wantedProduct)));
  if (!hits.length) return { status: "UNMAPPED", entry: null, reason: "상품 연결표에 없는 모델" };
  if (hits.length > 1) return { status: "AMBIGUOUS", entry: null, reason: "상품 연결표 항목이 둘 이상 맞음" };
  const entry = hits[0];
  if (entry.status === LINKED && entry.prodCd) return { status: LINKED, entry, reason: "" };
  if (entry.status === "CANDIDATE") return { status: "CANDIDATE", entry, reason: "품목코드 후보만 있음: 사용자 확인 전 보류" };
  return { status: "NOT_FOUND", entry, reason: "이카운트 품목에서 찾지 못함" };
}

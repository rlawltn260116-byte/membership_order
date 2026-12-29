// 운영 페이지(JavaScript)의 이카운트 주문서 계획이 Python(ecount_order_plan.py)과 같은 결과를 내는지 대조한다.
// 합성 사례 전부와, 로컬 11·12월 명성실버케어 32개 파일(.local-analysis/direct_202611_12/records.json, Git 제외)을 둘 다에 넣는다.
// 모든 이름·주소·전화는 지어낸 값이다. 로컬 자료가 없으면 그 시험만 건너뛴다(개인정보는 출력하지 않는다).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  planEcountOrders, parseQuantity, resolveEcountProduct, MYEONGSEONG, KNOWN_VENDORS, MAX_ROW_QUANTITY, QUANTITY_LIMIT_REASON, NOT_OPEN_REASON,
} from "./ecount-order-plan.mjs";
import { analyzeEcountDestination } from "./ecount-destination.mjs";
import { ecountPlanInput } from "./ecount-orders.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const productMap = JSON.parse(readFileSync(join(here, "data", "ecount-product-map.json"), "utf8"));
const python = process.env.B2B_HTTP_PYTHON || (process.platform === "win32" ? "python" : "python3");

function pythonPlans(cases) {
  const result = spawnSync(python, ["-I", "-B", "-X", "utf8", join(here, "ecount_plan_cli.py")], {
    input: Buffer.from(JSON.stringify({ cases }), "utf8"), maxBuffer: 512 * 1024 * 1024, windowsHide: true });
  if (result.error || result.status !== 0) return null;
  return JSON.parse(result.stdout.toString("utf8"));
}
const pythonAvailable = (() => { const out = pythonPlans([{ vendor: MYEONGSEONG, rows: [] }]); return Boolean(out); })();

const row = (no, quantity = 1, extra = {}) => ({ row_no: no, recipient: "모의고객A", phone: "010-0000-0001", address: "모의시 모의로 1", model: "MODEL-1",
  product: "모의품목", quantity, note: "", ...extra });

// 두 언어가 반드시 같아야 하는 합성 사례.
const CASES = [
  ["수량 N은 수량 1짜리 줄 N개", [row(1, 3, { note: "모의요청" }), row(2, 1, { recipient: "모의고객B", phone: "B", address: "B2" }), row(3, 2, { model: "MODEL-2" })]],
  ["수량이 커도 표시가 없으면 나눈다", [row(1, 35)]],
  ["용차 표기별 수량 합친 줄", [row(1, 30, { note: "*용차출고요청" }), row(2, 12, { note: "*용차발송*" }), row(3, 9, { note: "용차발송 요청건" }), row(4, 7, { note: "화물배송 요청 (배송일자 공유요청)" })]],
  ["용차·화물이 있으나 불분명하면 HOLD", [row(1, 2, { note: "용차 가능한지 문의" }), row(2, 1, { note: "화물 아님" }), row(3, 1, { note: "용차" })]],
  ["부정·취소 표지가 있는 용차 요청", [row(1, 4, { note: "용차출고 취소" }), row(2, 4, { note: "화물발송 불가" }), row(3, 1, { note: "화물배송?" }), row(4, 1, { note: "화물배송？" })]],
  ["필수 값 누락은 주문서 전체 HOLD", [row(1, 1), row(2, 1, { recipient: "" }), row(3, 1, { phone: "  " }), row(4, 1, { address: null }), row(5, 1, { model: "", product: "" })]],
  ["수량 종류별", ["2", "2.0", " 3 ", 4, 5.0, "0", 0, -1, "-2", "1.5", 1.5, "abc", "", null, true, "1e1", "1_0", "00012", "0012.00", String(MAX_ROW_QUANTITY), String(MAX_ROW_QUANTITY + 1), "99999999999999999999", "٣"].map((quantity, index) => row(index + 1, quantity))],
  ["품목 미지정", [row(1, 1), row(2, 1, { model: "품목 미지정", product: "품목 미지정" }), row(3, 1, { model: "", product: "품목  미지정", note: "현장 설치 요청" })]],
  ["행 번호 중복·누락", [row(1), row(1), row(null), row("")]],
  ["행 번호 없음", [{ recipient: "모의고객A", phone: "01", address: "주소", model: "M", product: "P", quantity: 1 }, { ...row(2) }]],
  ["모든 행이 불완전", [row(1, 1, { recipient: "" }), row(2, "x")]],
  ["일부만 같은 고객 검토 표시", [row(1), row(2, 1, { recipient: "모의고객B" }), row(3, 1, { recipient: "C", phone: "X", address: "Y" })]],
  ["공백·줄바꿈 정리와 비고 원문 보존", [row(1, 1, { recipient: "  모의  고객 ", address: "주소\t1\u00a0호", note: "  앞뒤 공백\n둘째 줄  " })]],
  ["유니코드 공백", [row(1, 1, { recipient: "모의\u3000고객", note: "\u2003용차발송\u2003" }), row(2, 1, { product: "품목\u200a미지정" })]],
  ["행 객체가 아닌 값", [row(1), null, "문자", [], 7]],
  ["행 없음", []],
  ["행 목록이 아님", null],
  ["숫자 행 번호와 문자열 행 번호", [row(10, 1), row("A-1", 2), row("#3", 1)]],
];
const planCases = CASES.map(([name, rows]) => ({ name, vendor: MYEONGSEONG, rows }));
planCases.push({ name: "알 수 없는 업체", vendor: "모의업체", rows: [row(1)] });

test("파이썬과 같은 결과: 합성 사례 전부(명성실버케어·알 수 없는 업체)", { skip: !pythonAvailable && "파이썬을 실행할 수 없음" }, () => {
  const expected = pythonPlans(planCases.map(({ vendor, rows }) => ({ vendor, rows })));
  assert.equal(expected.length, planCases.length);
  planCases.forEach(({ name, vendor, rows }, index) => {
    assert.deepEqual(planEcountOrders(vendor, rows), expected[index], `사례 "${name}"의 결과가 파이썬과 다름`);
  });
});

test("세비앙·에이엠이는 화면에 열지 않아 보류하고 규칙을 지어내지 않는다", () => {
  for (const vendor of KNOWN_VENDORS.filter((name) => name !== MYEONGSEONG)) {
    const plan = planEcountOrders(vendor, [row(1)]);
    assert.equal(plan.status, "HOLD");
    assert.deepEqual(plan.hold_reasons, [NOT_OPEN_REASON]);
    assert.deepEqual(plan.orders, []);
    assert.equal(plan.submission_ready, false);
  }
});

test("수량 N 나누기·용차 합치기·불완전 행 전체 보류·수량 대조 규칙", () => {
  const split = planEcountOrders(MYEONGSEONG, [row(1, 3), row(2, 1, { model: "MODEL-2" })]);
  assert.equal(split.status, "PLANNED");
  assert.equal(split.orders.length, 1);
  assert.deepEqual(split.orders[0].lines.map((line) => line.quantity), [1, 1, 1, 1]);
  assert.deepEqual(split.totals, { source_quantity: 4, planned_quantity: 4, planned_rows: 2, unplaced_rows: 0 });
  const truck = planEcountOrders(MYEONGSEONG, [row(1, 30, { note: "*용차출고요청" })]);
  assert.equal(truck.orders[0].lines.length, 1);
  assert.equal(truck.orders[0].lines[0].quantity, 30);
  assert.equal(truck.orders[0].lines[0].truck_request, true);
  const incomplete = planEcountOrders(MYEONGSEONG, [row(1), row(2, 1, { phone: "" })]);
  assert.equal(incomplete.status, "HOLD");
  assert.equal(incomplete.orders[0].status, "HOLD");
  assert.deepEqual(incomplete.unplaced_rows, [2]);
  assert.match(incomplete.orders[0].hold_reasons.join(" "), /빠져 있음: 2/);
  const unclear = planEcountOrders(MYEONGSEONG, [row(1, 2, { note: "용차 가능한지 문의" })]);
  assert.equal(unclear.status, "HOLD");
  assert.equal(unclear.orders[0].lines.length, 2);
  assert.equal(planEcountOrders(MYEONGSEONG, [row(1, MAX_ROW_QUANTITY + 1)]).row_issues[0].reasons.includes(QUANTITY_LIMIT_REASON), true);
  assert.equal(planEcountOrders(MYEONGSEONG, []).status, "HOLD");
});

test("수량 해석: 양의 정수만 받고 지수·밑줄·음수·소수는 받지 않는다", () => {
  assert.deepEqual([2, 2.0, "2", " 3 ", "2.0", "00012"].map(parseQuantity), [2, 2, 2, 3, 2, 12]);
  for (const bad of [0, "0", -1, "1.5", "abc", "", null, undefined, true, false, "1e1", "1_0", NaN, Infinity, [2], {}]) assert.equal(parseQuantity(bad), null, String(bad));
});

test("상품 연결표 해석은 연결된 상품만 연결한다", () => {
  const linked = resolveEcountProduct(MYEONGSEONG, "DGP-0002", "안전손잡이 DGP-0002", productMap);
  assert.equal(linked.status, "LINKED");
  assert.equal(linked.entry.prodCd, "dgp0002");
  assert.equal(resolveEcountProduct(MYEONGSEONG, "", "안전손잡이 MSP-0002", productMap).status, "LINKED");
  assert.equal(resolveEcountProduct(MYEONGSEONG, "MSH-505", "", productMap).status, "NOT_FOUND");
  assert.equal(resolveEcountProduct(MYEONGSEONG, "XXX-1", "", productMap).status, "UNMAPPED");
  assert.equal(resolveEcountProduct("세비앙", "DGP-0002", "", productMap).status, "UNMAPPED");
  const candidate = { vendors: { 명성실버케어: [{ model: "A-1", status: "CANDIDATE", prodCd: "a1" }] } };
  assert.equal(resolveEcountProduct(MYEONGSEONG, "A-1", "", candidate).status, "CANDIDATE");
  const twice = { vendors: { 명성실버케어: [{ model: "A-1", status: "LINKED", prodCd: "a" }, { sourceProducts: ["P"], status: "LINKED", prodCd: "b" }] } };
  assert.equal(resolveEcountProduct(MYEONGSEONG, "A-1", "P", twice).status, "AMBIGUOUS");
});

test("파이썬과 같은 결과: 상품 연결표 해석(연결표 전체·사례)", { skip: !pythonAvailable && "파이썬을 실행할 수 없음" }, () => {
  const probe = [["DGP-0002", "안전손잡이 DGP-0002"], ["", "안전손잡이 MSP-0003"], ["MSH-505", ""], ["XXX-1", "없음"], ["dgp-0002", ""], [" DGP-0002 ", ""], ["", ""]];
  const script = `
import json, sys, os
sys.path.insert(0, ${JSON.stringify(here)})
import ecount_product_map as M
pm = M.load_product_map()
cases = json.loads(sys.stdin.buffer.read().decode('utf-8'))
out = []
for model, product in cases:
    r = M.resolve_product('명성실버케어', model, product, pm)
    out.append({'status': r['status'], 'reason': r['reason'], 'prodCd': (r['entry'] or {}).get('prodCd')})
sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode('utf-8'))`;
  const result = spawnSync(python, ["-I", "-B", "-X", "utf8", "-c", script], { input: Buffer.from(JSON.stringify(probe)), windowsHide: true });
  assert.equal(result.status, 0);
  const expected = JSON.parse(result.stdout.toString("utf8"));
  probe.forEach(([model, product], index) => {
    const got = resolveEcountProduct(MYEONGSEONG, model, product, productMap);
    assert.deepEqual({ status: got.status, reason: got.reason, prodCd: got.entry?.prodCd }, expected[index].prodCd === null ? { ...expected[index], prodCd: undefined } : expected[index]);
  });
});

// ---- 로컬 11·12월 명성실버케어 32개 파일 전체 대조 ----
const recordsPath = join(root, ".local-analysis", "direct_202611_12", "records.json");
test("파이썬과 같은 결과: 로컬 11·12월 명성실버케어 파일 전부(개인정보는 출력하지 않음)", { skip: !existsSync(recordsPath) && "로컬 자료(.local-analysis) 없음" || !pythonAvailable && "파이썬을 실행할 수 없음" }, () => {
  const records = JSON.parse(readFileSync(recordsPath, "utf8")).filter((record) => record.vendor === MYEONGSEONG);
  const byFile = new Map();
  for (const record of records) { if (!byFile.has(record.file)) byFile.set(record.file, []); byFile.get(record.file).push(record); }
  assert.equal(byFile.size, 32, "명성실버케어 파일 수");
  assert.equal(records.length, 178, "명성실버케어 행 수");
  const cases = [], uiRowsByCase = [];
  for (const [file, list] of byFile) {
    // 화면 행과 같은 모양을 만든다(수취인 해석은 이카운트 전용 해석을 쓴다).
    const uiRows = list.map((record) => {
      const analysis = analyzeEcountDestination(record.destination ?? "", MYEONGSEONG, { filename: file, memo: record.note ?? "" });
      const ready = analysis.status === "READY";
      return { lineNo: record.row_no, recipientName: ready ? analysis.name : "", address: ready ? analysis.address : record.address, addressDetail: "",
        recipientPhone: record.phone, productName: record.product, quantity: record.quantity, memo: record.note ?? "" };
    });
    uiRowsByCase.push(uiRows);
    cases.push({ vendor: MYEONGSEONG, rows: ecountPlanInput(uiRows) });
  }
  const expected = pythonPlans(cases);
  assert.equal(expected.length, cases.length);
  let planned = 0, held = 0;
  cases.forEach((item, index) => {
    const got = planEcountOrders(item.vendor, item.rows);
    assert.deepEqual(got, expected[index], `파일 ${index + 1}번 결과가 파이썬과 다름`);
    if (got.status === "PLANNED") planned += 1; else held += 1;
    // 불변식: 계획된 수량 합계는 원본과 같다.
    assert.equal(got.totals.planned_quantity, got.totals.source_quantity);
  });
  assert.equal(planned + held, 32);
  console.log(`# 명성실버케어 32개 파일 대조: 두 구현 결과 일치, 계획 완료 ${planned}개·보류 ${held}개`);
});

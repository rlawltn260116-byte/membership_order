import test from "node:test";
import { EventEmitter as __EE } from "node:events";
const require_events = () => ({ EventEmitter: __EE });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { catalog, planOrders, mapProduct, splitDestination, submissionProblem, submitOnePrepared, publicLedgerRowKey, ledgerReservation, usesHttp } from "./b2b-orders.mjs";
import { prepareHttpJob, runQueueVendor } from "./b2b-queue.mjs";
import { submissionContent, approvalAmountProblem, groupApprovedAmount } from "./order-approval.mjs";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";

test("모의 HTTP 다중 배송지 준비·전체 승인·순차 제출·중단·원장 재실행 차단", async () => {
  for (const failure of [null, "HOLD", "UNKNOWN"]) {
    const { value, env } = approved();
    value.rows = [1, 2, 3].map(n => row({ sourceSystem: "보필", productName: "BFSH10", lineNo: n, address: `시험로 ${n}` }));
    const sign = () => { stageOne(value); value.dashboardReview.contentApprovalProof = createHash("sha256").update(`${value.id}:${value.dashboardReview.submissionRequestId}:${submissionContent(value)}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex"); };
    sign();
    Object.assign(env, { ENABLE_B2B_HTTP_CART: "true", BOFEEL_LOGIN_ID: "mock", BOFEEL_LOGIN_PASSWORD: "mock" });
    let used = [], sends = [], starts = [], saved = [];
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      let current;
      child.stdin = new Writable({ write(chunk, _, done) {
        const cmd = JSON.parse(chunk.toString());
        queueMicrotask(() => {
          if (cmd.groups) {
            current = cmd.groups[0].rows[0].lineNo; starts.push(current);
            const rows = cmd.groups.flatMap(g => g.rows);
            const ready = !(cmd.executionMode === "SUBMIT" && failure === "HOLD" && current === 2);
            child.stdout.write(JSON.stringify({ event: "prepared", cartVerified: ready, submissionReady: ready,
              sourceKeys: rows.map(r => r.sourceKey), details: rows.map(r => ({ lineNo: r.lineNo, status: ready ? "READY" : "HOLD", reason: "모의 금액 검증", ...AMOUNT })) }) + "\n");
          } else if (cmd.submit) {
            sends.push(current);
            child.stdout.write(JSON.stringify({ event: "submitted", state: failure === "UNKNOWN" && current === 2 ? "UNKNOWN" : "SUBMITTED", orderNumber: `2026120800000${current}` }) + "\n");
          }
        }); done();
      } });
      child.stdin.on("finish", () => queueMicrotask(() => child.emit("close", 0)));
      return child;
    };
    const options = { env, runVendor: (vendor, groups, opts) => runQueueVendor(vendor, groups, { ...opts, spawn: fakeSpawn }),
      reserveLedger: async (id, keys) => {
        const next = ledgerReservation(used, id, Array.isArray(keys) ? keys : [keys], "고정모의원장키".repeat(12));
        if (!next) return false; used = next; return true;
      }, lockRow: async () => true, record: async (lineNo, result) => { saved.push({ lineNo, ...result }); } };
    const prepared = await prepareHttpJob({ ...value, executionMode: "PREPARE" }, options);
    assert(prepared.canSubmit); assert.equal(prepared.details.length, 3);
    starts = [];
    const result = await prepareHttpJob(value, options);
    assert.deepEqual(starts, failure ? [1, 2] : [1, 2, 3]);
    assert.deepEqual(sends, failure === "HOLD" ? [1] : failure ? [1, 2] : [1, 2, 3]);
    assert.equal(result.details[0].submissionState, "SUBMITTED");
    assert.equal(result.details[0].orderNumber, "20261208000001");
    if (failure) {
      assert.equal(result.details[1].submissionState, failure);
      assert.equal(result.details[2].submissionState, "HOLD");
    } else assert.deepEqual(saved.map(r => r.orderNumber), ["20261208000001", "20261208000002", "20261208000003"]);
    const sentCount = sends.length;
    await prepareHttpJob(value, options);
    assert.equal(sends.length, sentCount);
    starts = [];
    const replay = await prepareHttpJob(value, { ...options, readSubmissions: async () => Object.fromEntries(saved.map(r => [r.lineNo, r])) });
    assert.deepEqual(starts, []);
    assert.equal(replay.details[0].submissionState, "SUBMITTED");
    assert.equal(replay.details[0].orderNumber, "20261208000001");
    value.rows[2].memo = "승인 뒤 변경";
    assert.match(submissionProblem(value, env), /승인 내용/);
    sign(); value.rows[2].status = "HOLD"; sign();
    starts = [];
    await prepareHttpJob(value, options);
    assert.deepEqual(starts, []);
  }
});

const row = (changes = {}) => ({ lineNo: 1, sourceSheet: "발주", sourceSystem: "이로움", orderId: "SO1234567890", productName: "자세변환용구 DYJ-03", quantity: 1,
  recipientName: "시험", recipientPhone: "010-0000-0000", zipcode: "04524", address: "시험로 1", addressDetail: "1층", memo: "", status: "READY", ...changes });
const job = (rows = [row()]) => ({ id: "시험작업", filename: "20261006_직배 발주서.xlsx", selectedSheet: "발주",
  sourceWorkbook: { filename: "20261006_직배 발주서.xlsx", sheets: [{ name: "발주", state: "visible" }] }, sourceSystem: "이로움", executionMode: "PREPARE", rows });
// 1단계 금액 확인 보고서의 결제금액·배송비. 승인 증명과 2단계 대조에 함께 쓴다.
const AMOUNT = { settlePrice: 53000, deliveryCharge: 3000 };
const amountDetails = (value, amount = AMOUNT) => (value.rows ?? []).map((r, i) => ({ lineNo: r.lineNo ?? i + 1, status: "READY", reason: "모의 금액 확인", ...amount }));
const stageOne = (value, amount = AMOUNT) => { value.report = { details: amountDetails(value, amount) }; return value; };

test("보필 수량 구간은 같은 배송지 상품·색상 합산으로 정하고 원본 해시는 보존한다", () => {
  const walker = (lineNo, quantity, changes = {}) => row({ sourceSystem: "보필", productName: "성인용보행기 장수(sk-120)",
    option: "1개 ~ 2개", lineNo, quantity, ...changes });
  const input = [walker(1, 1), walker(2, 2), walker(3, 1, { address: "시험로 2" })];
  const individual = input.map(r => planOrders(job([r])).rows[0].sourceKey);
  const plan = planOrders(job(input));
  assert.equal(plan.groups.length, 2);
  assert.deepEqual(plan.rows.map(r => r.mapping.optionId), ["3843", "3843", "792"]);
  assert.deepEqual(plan.rows.map(r => r.sourceKey), individual);
  assert.equal(mapProduct("bofeel", walker(1, 5)).optionId, "3843");
  const colors = planOrders(job([1, 2, 3].map(lineNo => row({ sourceSystem: "보필", productName: "BOFEEL11",
    option: lineNo === 3 ? "파스텔핑크" : "파스텔블루", lineNo, quantity: 2 }))));
  assert.deepEqual(colors.rows.map(r => r.mapping.optionName), ["파스텔블루 / 3개 ~ 4개", "파스텔블루 / 3개 ~ 4개", "파스텔핑크 / 1개 ~ 2개"]);
});

test("합산 구간 연결이 없으면 해당 배송지 전체를 보류한다", () => {
  const item = catalog.bofeel.find(item => item.model === "장수(sk-120)");
  const original = item.options;
  try {
    item.options = original.filter(option => option.name === "1개 ~ 2개");
    const plan = planOrders(job([1, 2, 3].map(lineNo => row({ sourceSystem: "보필", lineNo,
      productName: lineNo === 3 ? "BFSH10" : "장수(sk-120)", quantity: 2 }))));
    assert.equal(plan.groups.length, 0);
    assert(plan.rows.every(row => row.status === "HOLD"));
    assert.match(plan.rows[0].reason, /합산 수량 4개/);
    assert.match(plan.rows[2].reason, /같은 배송지/);
  } finally { item.options = original; }
});
function approved() {
  const env = { ENABLE_B2B_HTTP_SUBMIT: "true", B2B_HTTP_SUBMIT_VENDORS: "bofeel", FINAL_SUBMISSION_APPROVAL_KEY: "모의시험승인코드12345" };
  const value = { ...job([row({ sourceSystem: "보필", productName: "BFSH10" })]), sourceSystem: "보필", executionMode: "SUBMIT", claimedFromStatus: "SUBMIT_QUEUED", dashboardReview: {
    reviewedFromStatus: "REVIEWED", decision: "ACCEPTED", finalSubmissionApproved: true,
    finalSubmissionApprovedAt: new Date().toISOString(), submissionRequestId: "mock-request-0001" } };
  stageOne(value);
  value.dashboardReview.approvalProof = createHash("sha256").update(`${value.id}:${value.dashboardReview.submissionRequestId}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex");
  value.dashboardReview.contentApprovalProof = createHash("sha256").update(`${value.id}:${value.dashboardReview.submissionRequestId}:${submissionContent(value)}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex");
  return { value, env };
}

test("확인된 기본 상품만 정확히 연결한다", () => {
  assert.equal(mapProduct("eroum", row()).productId, "PRO2022102700012");
  assert.equal(mapProduct("bofeel", row({ productName: "안전손잡이 BFSH10" })).optionId, "31");
  for (const name of ["DYJ-03 부품", "DYJ-030", "미확인 모델", "DA-006(파랑)"]) assert.equal(mapProduct("eroum", row({ productName: name })).status, "HOLD");
  assert.equal(mapProduct("eroum", row({ productName: "미끄럼방지매트리스 DA-006 / 회색" })).optionId, "회색");
  // 12-28 사이트 조회로 DA-006 초록 옵션을 연결했다.
  assert.equal(mapProduct("eroum", row({ productName: "DA-006(초록)" })).optionId, "초록");
  assert.equal(mapProduct("bofeel", row({ productName: "BFMB20 / 파스텔블루" })).optionId, "6348");
  assert.equal(planOrders(job([row({ expectedPrice: "10" })])).rows[0].expectedPrice, "10");
  assert.equal(mapProduct("bofeel", row({ productName: "이동변기 BFMB20 / 블루" })).optionId, "6348");
  assert.equal(mapProduct("eroum", row({ option: "회색" })).status, "HOLD");
});

test("이로움 과거 발주 상품은 사이트 상품명·옵션이 정확히 같은 것만 연결한다 (12-28 조회)", () => {
  for (const [productName, productId, optionId] of [
    ["미끄럼방지매트리스 DA-006 / 초록", "PRO2022042900001", "초록"],
    ["미끄럼방지매트리스 SC-2500 / 회색", "PRO2021022500513", "회색"],
    ["지팡이 BS / 브라운", "PRO2023053100015", "브라운"],
    ["지팡이 SS / 와인", "PRO2021022500268", "와인"],
    ["지팡이 NS / 회색", "PRO2023053100016", "회색"],
    ["성인용보행기 SPORTY / 오렌지", "PRO2026012900001", "오렌지"],
    ["성인용보행기 Handy", "PRO2026081900001", ""],
    ["자세변환용구 NSBS-PC5033", "PRO2021082400022", ""],
    ["안전손잡이 URB-SG001[G]", "PRO2026013000005", ""],
    ["자세변환용구 MPG-05", "PRO2021022500228", ""],
    ["자세변환용구 MPG-06", "PRO2021022500229", ""],
    ["자세변환용구 MPG-07", "PRO2021050100020", ""],
    ["욕창예방방석 CD-07", "PRO2024073000005", ""],
  ]) {
    const mapped = mapProduct("eroum", { productName, quantity: 1 });
    assert.equal(mapped.status, "READY", productName);
    assert.equal(mapped.productId, productId, productName);
    assert.equal(mapped.optionId, optionId, productName);
  }
  // 12-29 사용자 확정으로 SPORTY만 색상 미기재 시 사이트 유일 색상 오렌지를 채운다(아래 시험 참조).
  assert.equal(mapProduct("eroum", { productName: "성인용보행기 SPORTY", quantity: 1 }).optionDefaulted, true);
  // 상품명이 다르거나, 후보가 여럿이거나, 2단 옵션·부품·다른 업체 상품은 연결하지 않는다.
  // (12-29 사용자 답변으로 SS 회색, LC, SL-0680은 연결하고 Let's Fly·Let's Move·SLT-10은 취급 중단으로 보류한다. 아래 시험 참조.)
  for (const productName of ["안전손잡이 URB-SG001[B]",
    "수동휠체어 NA-101W (440/블랙)", "미끄럼방지양말 위풋 논슬립 돌돌이 양말 양면 / 네이비(S)", "미끄럼방지양말 위풋 자석 덧신 양면(검정,M)",
    "미끄럼방지양말 YH-202(여성/겨울용)", "욕창예방방석 BLESSON 7", "안전손잡이 LK-ST200", "성인용보행기 Let's Fly / 레드",
    "성인용보행기 Let's Move / 블랙", "성인용보행기 SLT-10 / 블랙", "성인용보행기 E:CHA(이차) / 실버", "지팡이 BS 부품",
    "지팡이 SS (사발) 부품", "지팡이 SS 부품", "DA-006 [초록]", "BS / 와인", "지팡이 BS / 검정"]) {
    assert.equal(mapProduct("eroum", { productName, quantity: 1 }).status, "HOLD", productName);
  }
});

test("SPORTY 색상 미기재만 연결표의 사이트 유일 색상 오렌지로 채우고 나머지는 그대로 보류한다 (12-29)", () => {
  const note = "SPORTY 색상 미기재: 사이트 유일 색상 오렌지 적용";
  for (const value of [{ productName: "성인용보행기 SPORTY" }, { productName: "SPORTY" }, { productName: "성인용보행기 SPORTY", option: "  " }]) {
    const mapped = mapProduct("eroum", { ...value, quantity: 2 });
    assert.equal(mapped.status, "READY", JSON.stringify(value));
    assert.equal(mapped.optionId, "오렌지");
    assert.equal(mapped.optionDefaulted, true);
    assert.deepEqual(mapped.reviewNotes, [note]);
  }
  // 오렌지를 적은 행은 보충 표시 없이 연결한다.
  for (const value of [{ productName: "성인용보행기 SPORTY / 오렌지" }, { productName: "성인용보행기 SPORTY", option: "오렌지" }, { productName: "성인용보행기 SPORTY(오렌지)" }]) {
    const mapped = mapProduct("eroum", { ...value, quantity: 1 });
    assert.equal(mapped.optionId, "오렌지", JSON.stringify(value));
    assert.equal(mapped.optionDefaulted, undefined);
    assert.equal(mapped.reviewNotes, undefined);
  }
  // 다른 색·읽지 못한 옵션 표기는 색상 없음으로 보지 않고 보류한다.
  for (const value of [{ productName: "성인용보행기 SPORTY / 블루" }, { productName: "성인용보행기 SPORTY", option: "블루" },
    { productName: "성인용보행기 SPORTY / 오렌지", option: "블루" }, { productName: "성인용보행기 SPORTY", option: "-" },
    { productName: "성인용보행기 SPORTY 오렌지" }, { productName: "성인용보행기 SPORTY [오렌지]" }, { productName: "성인용보행기 SPORTY /" }]) {
    const mapped = mapProduct("eroum", { ...value, quantity: 1 });
    assert.equal(mapped.status, "HOLD", JSON.stringify(value));
    assert.equal(mapped.optionDefaulted, undefined);
  }
  // 다른 이로움 상품과 보필은 기존 색상 미기재 보류를 유지한다.
  for (const [vendor, productName] of [["eroum", "미끄럼방지매트리스 DA-006"], ["eroum", "지팡이 BS"], ["eroum", "지팡이 SS"], ["bofeel", "BFMB20"]])
    assert.equal(mapProduct(vendor, { productName, quantity: 1 }).reason, "색상 미기재: 사람 검수 필요", productName);
  assert.deepEqual(catalog.eroum.filter(item => item.unspecifiedOption).map(item => item.model), ["SPORTY"]);
  assert.equal(catalog.bofeel.some(item => item.unspecifiedOption), false);
  // 연결표에 색이 둘이면(사이트 색상 추가) 보충하지 않는다.
  const item = catalog.eroum.find(entry => entry.model === "SPORTY");
  const original = item.options;
  item.options = [...original, { name: "블루", io_id: "블루" }];
  try { assert.equal(mapProduct("eroum", { productName: "성인용보행기 SPORTY", quantity: 1 }).reason, "색상 미기재: 사람 검수 필요"); }
  finally { item.options = original; }
});

test("SPORTY 색상 보충 행의 중복 방지 키는 오렌지를 적은 같은 행과 같고, 원문 품명과 승인 내용은 보존한다", () => {
  const base = { sourceSystem: "이로움", lineNo: 2, sourceSheet: "발주", quantity: 1, recipientName: "시험", recipientPhone: "01000000000",
    zipcode: "04524", address: "시험로 1", addressDetail: "", memo: "", status: "READY" };
  const value = rows => ({ id: "mock", executionMode: "PREPARE", sourceSystem: "이로움", filename: "20261229_시험.xlsx", selectedSheet: "발주",
    sourceWorkbook: { filename: "20261229_시험.xlsx", sheets: [{ name: "발주", state: "visible" }] }, rows });
  const blank = planOrders(value([{ ...base, productName: "성인용보행기 SPORTY" }])).rows[0];
  const orange = planOrders(value([{ ...base, productName: "성인용보행기 SPORTY / 오렌지" }])).rows[0];
  assert.equal(blank.status, "READY");
  assert.equal(blank.sourceKey, orange.sourceKey);
  assert.deepEqual(blank.reviewNotes, ["SPORTY 색상 미기재: 사이트 유일 색상 오렌지 적용"]);
  assert.equal(orange.reviewNotes.length, 0);
  // 승인 내용 증명은 원문 행 칸만 쓴다. 보충 결과는 원문 품명을 바꾸지 않는다.
  const job = value([{ ...base, productName: "성인용보행기 SPORTY" }]);
  assert.match(submissionContent(job), /"성인용보행기 SPORTY"/);
  assert.doesNotMatch(submissionContent(job), /오렌지/);
  // 같은 배송지에 색상 없음 행과 오렌지 행이 함께 오면 계획은 같은 묶음에 넣고, Python 준비가 중복 상품·옵션으로 보류한다.
  const both = planOrders(value([{ ...base, productName: "성인용보행기 SPORTY" }, { ...base, lineNo: 3, productName: "성인용보행기 SPORTY / 오렌지" }]));
  assert.equal(both.groups.length, 1);
  assert.deepEqual(both.groups[0].rows.map(r => [r.mapping.productId, r.mapping.optionId]), [["PRO2026012900001", "오렌지"], ["PRO2026012900001", "오렌지"]]);
});

test("이로움 사용자 답변 5건(12-29): SS 회색·LC·SL-0680 연결, 취급 중단 3종 보류, CD-07 보장구 보류", () => {
  const map = (productName, option = "") => mapProduct("eroum", { productName, option, quantity: 1 });
  // 1. 지팡이 SS: 발주서 `회색`은 사이트 `다크그레이`다. SS에만 적용한다.
  for (const [productName, option] of [["지팡이 SS / 회색"], ["지팡이 SS", "회색"], ["지팡이 SS(회색)"], ["지팡이 SS / 다크그레이"]]) {
    const mapped = map(productName, option);
    assert.equal(mapped.status, "READY", productName + option);
    assert.deepEqual([mapped.productId, mapped.optionName, mapped.optionId], ["PRO2021022500268", "다크그레이", "다크그레이"]);
  }
  assert.equal(map("지팡이 SS / 와인").optionId, "와인");
  assert.equal(map("지팡이 SS").reason, "색상 미기재: 사람 검수 필요");
  for (const productName of ["지팡이 SS / 블루", "지팡이 SS / 그레이"])
    assert.equal(map(productName).status, "HOLD", productName);
  for (const productName of ["지팡이 BS / 회색", "지팡이 NS / 다크그레이", "미끄럼방지매트리스 DA-006 / 다크그레이"])
    assert.notEqual(map(productName).optionId, "다크그레이", productName);
  assert.equal(map("지팡이 NS / 회색").optionId, "회색");
  // 2. 지팡이 LC: 사이트 `LC [와인]`(옵션 없음). 색상 없음·와인만 연결하고 다른 색과 부품은 보류한다.
  for (const [productName, option] of [["지팡이 LC"], ["지팡이 LC / 와인"], ["지팡이 LC", "와인"], ["지팡이 LC(와인)"]]) {
    const mapped = map(productName, option);
    assert.equal(mapped.status, "READY", productName + option);
    assert.deepEqual([mapped.productId, mapped.optionId, mapped.optionDefaulted], ["PRO2024101600001", "", undefined]);
  }
  for (const productName of ["지팡이 LC / 블랙", "지팡이 LC / 회색", "지팡이 LC 부품", "지팡이 LC (사발) 부품"])
    assert.equal(map(productName).status, "HOLD", productName);
  // 3. SL-0680은 사이트 SL-0680WS이며 이로움 발주다. 사이트 옵션과 같은 색만 연결하고 색상 없음은 보류한다.
  const slim = "성인용보행기 롤레이터 슬림핏(SL-0680)";
  for (const [productName, option] of [[`${slim} / 블랙`], [slim, "블랙"], [`${slim}(블랙)`]]) {
    const mapped = map(productName, option);
    assert.deepEqual([mapped.status, mapped.productId, mapped.optionId], ["READY", "PRO2025042500004", "블랙"], productName + option);
  }
  // 레드는 사이트에 있으나 품절이라 준비 단계(Python)의 품절 검사가 보류한다.
  assert.equal(map(`${slim} / 레드`).optionId, "레드");
  assert.equal(map(slim).reason, "색상 미기재: 사람 검수 필요");
  for (const productName of [`${slim} / 블루`, `${slim} / 검정`, "성인용보행기 롤레이터 슬림핏(SL-0680WS) / 블랙", "SL-0680WS / 블랙"])
    assert.equal(map(productName).status, "HOLD", productName);
  // 4. Let's Fly·Let's Move·SLT-10은 이로움 취급 중단. 대체 상품을 연결하지 않는다.
  for (const productName of ["성인용보행기 Let's Fly / 레드", "성인용보행기 Let's Fly", "성인용보행기 Let's Move / 블랙", "성인용보행기 SLT-10 / 블랙", "SLT-10"]) {
    const mapped = map(productName);
    assert.deepEqual([mapped.status, mapped.reason, mapped.productId], ["HOLD", "이로움 취급 중단 상품", undefined], productName);
  }
  assert.deepEqual(catalog.eroum.filter(item => item.discontinued).map(item => item.model), ["Let's Fly", "Let's Move", "SLT-10"]);
  // 취급 중단 항목은 발주처 판정 근거가 아니며, 부품 행은 취급 중단으로 묶지 않는다.
  assert.ok(catalog.eroum.filter(item => item.discontinued).every(item => item.supplierSignal === false && item.options.length === 0));
  assert.notEqual(map("성인용보행기 SLT-10 부품").reason, "이로움 취급 중단 상품");
  // 보필 발주서의 SLT-10은 지금처럼 보필몰로 주문한다(12-21).
  const bofeelSlt = mapProduct("bofeel", { productName: "성인용보행기 SLT-10 / 블랙", quantity: 1 });
  assert.deepEqual([bofeelSlt.status, bofeelSlt.productId], ["READY", "1000000574"]);
  // 5. CD-07은 일반 상품(사용자 확인). `보장구` 표기는 일반 상품에 연결하지 않는다.
  assert.equal(map("욕창예방방석 CD-07").productId, "PRO2024073000005");
  for (const [productName, option] of [["욕창예방방석 CD-07 / 보장구"], ["욕창예방방석 CD-07(보장구)"], ["욕창예방방석 CD-07", "보장구"], ["[보장구] CD-07"], ["욕창예방방석 CD-07 보장구"]])
    assert.equal(map(productName, option).status, "HOLD", productName + option);
});

test("이로움 연결표는 1단 옵션·고유 상품번호·겹치지 않는 별칭만 담는다", () => {
  const names = catalog.eroum.flatMap(item => item.names);
  assert.equal(new Set(names).size, names.length);
  const linked = catalog.eroum.filter(item => !item.holdReason);
  assert.equal(new Set(linked.map(item => item.it_id)).size, linked.length);
  for (const item of catalog.eroum) {
    // 사용자 확인 별칭은 연결표에 있는 사이트 옵션만 가리킨다.
    for (const target of Object.values(item.optionAliases ?? {})) assert.ok(item.options.some(option => option.name === target), item.model);
    if (item.holdReason) {
      assert.ok(!item.it_id && item.options.length === 0 && item.supplierSignal === false, item.model);
      continue;
    }
    assert.match(item.it_id, /^PRO\d{13}$/);
    assert.ok(item.siteName && item.model && item.options.length > 0, item.model);
    for (const option of item.options) {
      // 2단 옵션(구분 문자 U+001E)은 옵션 대응을 사람이 확정하기 전까지 넣지 않는다.
      assert.equal(option.io_id, option.name, item.model);
      assert.ok(!option.io_id.includes("\u001e"), item.model);
    }
    assert.ok(item.options.every(option => option.name) || item.options.length === 1, item.model);
  }
});

test("마지막 구분자 뒤 수취인 규칙을 따른다", () => {
  assert.deepEqual(splitDestination("시험_주소_수취인"), { address: "시험_주소", name: "수취인" });
  assert.deepEqual(splitDestination("시험 / 주소 / 수취인"), { address: "시험 / 주소", name: "수취인" });
  assert.deepEqual(splitDestination("주소/이름"), { address: "주소", name: "이름" });
  for (const text of ["주소만", "주소_", "_이름"]) assert.equal(splitDestination(text), null);
  assert.deepEqual(splitDestination("주소_이름/다른이름"), { address: "주소_이름", name: "다른이름" });
});

test("원본 납품처 슬래시를 계획에 연결하고 미확정 수취인 사유를 유지한다", () => {
  const source = { ...row({ sourceSystem: '보필', productName: 'BFSH10', recipientName: '', address: '',
    destination: '가상시 모의로 1 101동/102호 /모의인' }) };
  const valid = planOrders(job([source]));
  assert.equal(valid.rows[0].status, 'READY');
  assert.equal(valid.rows[0].recipient.name, '모의인');
  assert.equal(valid.rows[0].recipient.address, '가상시 모의로 1 101동/102호');
  const invalid = planOrders(job([{ ...source, destination: '가상시 모의로 1 101동/102호' }]));
  assert.equal(invalid.rows[0].status, 'HOLD');
  assert.equal(invalid.rows[0].reason, '납품처 끝이 주소 조각이라 수취인을 확정할 수 없음');
  assert.equal(invalid.groups.length, 0);
});

test('확장 수취인과 원문·정규화 기록을 계획과 준비 결과에 보존하며 보류 사유를 전달한다', async () => {
  const original = '\t"가상시 모의로 1/(주)가상센터 대표님 h"\t';
  const source = row({ sourceSystem: '보필', productName: 'BFSH10', recipientName: '', address: '', destination: original, memo: '모의 비고' });
  const plan = planOrders(job([source]));
  assert.equal(plan.rows[0].status, 'READY');
  assert.equal(plan.rows[0].recipient.name, '(주)가상센터 대표');
  assert.equal(plan.rows[0].destination, original);
  assert.equal(plan.rows[0].recipient.memo, '모의 비고');
  const result = await prepareHttpJob(job([source]), { runVendor: async () => ({ details: [{ lineNo: 1, status: 'READY', reason: '' }] }) });
  assert.deepEqual(result.details[0].normalizationNotes, plan.rows[0].normalizationNotes);
  for (const [tail, reason] of [['', '수취인 없음'], ['302호', '납품처 끝이 주소 조각이라 수취인을 확정할 수 없음'], ['가'.repeat(21), '수취인 길이가 사이트 제한 20자를 초과함']]) {
    const held = planOrders(job([{ ...source, destination: `가상시 모의로 1/${tail}` }]));
    assert.equal(held.rows[0].reason, reason);
    assert.equal(held.groups.length, 0);
  }
});

test("같은 업체·수취인·연락처·주소인 행만 묶고 다른 배송지는 분리한다", () => {
  const rows = [row(), row({ lineNo: 2, orderId: "SO1234567891", recipientPhone: "01000000000" }),
    row({ lineNo: 3, orderId: "SO1234567892", address: "다른로 2" }),
    row({ lineNo: 4, orderId: "SO1234567893", sourceSystem: "보필", productName: "BFSH10" }),
    row({ lineNo: 5, orderId: "SO1234567894", recipientName: "다른수취인" }),
    row({ lineNo: 6, orderId: "SO1234567895", recipientPhone: "010-0000-0001" })];
  const plan = planOrders(job(rows));
  assert.equal(plan.groups.length, 5);
  assert.equal(plan.groups[0].rows.length, 2);
  assert.equal(plan.groups[0].addressMode, "new");
  assert.equal(plan.groups[2].addressMode, "shippingNew");
});

test("공통 발주 양식과 비고를 변환하고 우편번호 없는 주소는 HOLD다", () => {
  const common = { sourceSheet: "발주", "주문번호": "SO1234567890", "납품처": "시험로 1_시험", "납품처전화번호": "010-0000-0000", "품명": "DYJ-03", "주문수량": "2", "비고(내역)": "문 앞", zipcode: "04524" };
  const plan = planOrders(job([common]));
  assert.equal(plan.rows[0].recipient.memo, "문 앞");
  assert.equal(plan.rows[0].quantity, 2);
  assert.equal(plan.groups.length, 1);
  assert.equal(planOrders(job([{ ...common, zipcode: "" }])).rows[0].status, "HOLD");
  assert.equal(planOrders(job([row({ memo: "" })])).rows[0].recipient.memo, "");
});

test("배송지 모호함·수량 오류·원본 중복과 운영 보류는 HOLD다", () => {
  for (const changes of [{ lineNo: "../다른행" }, { lineNo: 0 }, { destination: "구분자없음" }, { destination: "다른주소_다른이름" }, { quantity: 0 }, { quantity: 1.5 }, { quantity: "1e2" }, { recipientPhone: "알수없음" }, { status: "HOLD" }, { sourceSystem: "다른업체" }]) assert.equal(planOrders(job([row(changes)])).rows[0].status, "HOLD");
  const duplicated = planOrders(job([row(), row({ productName: "DYJ-03" })]));
  assert.equal(duplicated.groups.length, 0);
  assert(duplicated.rows.every((r) => r.status === "HOLD"));
  assert.equal(planOrders(job([row(), row({ orderId: "SO1234567891" })])).groups.length, 0);
});

test("원본 행 키는 큐 작업과 별칭이 바뀌어도 같다", () => {
  const first = planOrders(job()).rows[0].sourceKey;
  const second = planOrders({ ...job([row({ productName: "DYJ-03" })]), id: "다른작업" }).rows[0].sourceKey;
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
  const secret = "모의시험용고정원장키_실제비밀값아님_1234567890".repeat(2);
  const publicKey = publicLedgerRowKey(first, secret);
  assert.equal(publicKey, publicLedgerRowKey(second, secret));
  assert.notEqual(publicKey, `b2b-row:${first}`);
  assert.notEqual(publicKey, publicLedgerRowKey(first, secret + "변경"));
  assert.throws(() => publicLedgerRowKey(first, "짧음"));
});

test("두 업체의 명시적 구분자와 보필의 보수적인 끝 이름을 해석한다", () => {
  for (const text of ["모의로 1, 모의인", "모의로 1 (모의동, 모의건물) 101호 모의인", "모의로 1_모의인"]) {
    assert.equal(splitDestination(text, "bofeel")?.name, "모의인");
  }
  assert.deepEqual(splitDestination("모의로 1, 상세, 모의인", "bofeel"), { address: "모의로 1, 상세", name: "모의인" });
  for (const text of ["모의로 1 모의동", "모의로 1 모의건물", "모의로 1 abc", "모의로 1 101호", "모의로 1 (모의건물 모의인", "모의로 1,", "모의로 1"]) assert.equal(splitDestination(text, "bofeel"), null);
  assert.deepEqual(splitDestination("모의로 1, 모의인", "eroum"), { address: "모의로 1", name: "모의인" });
});

test("보필의 확인한 색상 별칭·수량 구간은 연결하며 미확인 색상은 HOLD다", () => {
  for (const [productName, quantity, optionId] of [["성인용보행기 동행(sk-130) / 그린체크", 1, "4699"],
    ["성인용보행기 장수(sk-120)", 6, "3843"], ["목욕의자 BOFEEL11 / 블루", 3, "4678"],
    ["목욕의자 BFSC-112", 5, "6624"], ["BFMB20 브라운", 1, "6347"], ["동행(sk-130)/체크그린", 1, "4699"]]) {
    assert.equal(mapProduct("bofeel", { productName, quantity }).optionId, optionId);
  }
  for (const productName of ["동행 SK-130", "BFMB20", "BFMB20 / 초록"]) assert.equal(mapProduct("bofeel", { productName, quantity: 1 }).status, "HOLD");
});

test("선택 옵션 미기재는 기본값 없이 사람 검수로 보류하고 수량 구간만 자동 계산한다", () => {
  for (const [vendor, productName] of [["bofeel", "BFMB20"], ["bofeel", "동행 SK-130"], ["bofeel", "BOFEEL11"], ["eroum", "DA-006"]]) {
    const mapped = mapProduct(vendor, { productName, quantity: 1 });
    assert.equal(mapped.status, "HOLD");
    assert.equal(mapped.reason, "색상 미기재: 사람 검수 필요");
    assert.equal(mapped.optionId, undefined);
    assert.deepEqual(mapped.reviewNotes, [mapped.reason]);
  }
  const item = { model: "합성상품", names: ["합성상품"], goodsNo: "mock", options: [{name: "대형", optionSno: "mock"}] };
  catalog.bofeel.push(item);
  try { assert.equal(mapProduct("bofeel", { productName: "합성상품", quantity: 1 }).reason, "옵션 미기재: 사람 검수 필요"); }
  finally { catalog.bofeel.pop(); }
  assert.equal(mapProduct("bofeel", { productName: "장수(sk-120)", quantity: 3 }).optionId, "3843");
  assert.equal(mapProduct("bofeel", { productName: "BFSC-112", quantity: 1 }).optionId, "6622");
});

test("색상 누락은 우편번호 사유와 함께 준비 결과에 남고 같은 주문 전체를 보류한다", async () => {
  const source = job([row({ sourceSystem: "보필", productName: "BFMB20", zipcode: "", memo: "문 앞" }),
    row({ sourceSystem: "보필", productName: "BFSH10", zipcode: "", lineNo: 2, memo: "문 앞" })]);
  const plan = planOrders(source);
  assert.equal(plan.groups.length, 0);
  assert.match(plan.rows[0].reason, /우편번호.*색상 미기재: 사람 검수 필요/);
  const prepared = await prepareHttpJob(source, { runVendor: async () => { throw Error("사이트 요청 금지"); } });
  assert.equal(prepared.canSubmit, false);
  assert.equal(prepared.details.length, 2);
  for (const detail of prepared.details) {
    assert.equal(detail.status, "HOLD");
    assert.match(detail.reason, /색상 미기재: 사람 검수 필요/);
    assert.deepEqual(detail.reviewNotes, ["색상 미기재: 사람 검수 필요"]);
  }
  assert(plan.rows.every(r => r.recipient.memo === "문 앞"));
  const sameOrder = planOrders({ ...source, rows: source.rows.map(r => ({...r, zipcode: "04524"})) });
  assert(sameOrder.rows.every(r => r.status === "HOLD"));
  assert.equal(sameOrder.groups.length, 0);
});

test("사용자가 확인한 SK-103 오기는 동행 SK-130의 유일한 꽃무늬 구간에만 연결한다", () => {
  for (const productName of ["SK-103 / 꽃무늬", "동행 SK-103(꽃무늬)", "성인용보행기 SK-103 / 꽃무늬"]) {
    for (const [quantity, optionId] of [[1, "4697"], [3, "4698"]]) {
      const mapped = mapProduct("bofeel", { productName, quantity });
      assert.equal(mapped.model, "동행(sk-130)");
      assert.equal(mapped.productId, "1000000605");
      assert.equal(mapped.optionId, optionId);
    }
  }
  for (const changes of [{quantity: 0}, {quantity: undefined}, {option: "블루"}])
    assert.equal(mapProduct("bofeel", { productName: "SK-103 / 꽃무늬", quantity: 1, ...changes }).status, "HOLD");
  const item = catalog.bofeel.find(i => i.model === "동행(sk-130)");
  item.options.push({name: "꽃무늬 / 1개 ~ 2개", optionSno: "모호함"});
  try { assert.equal(mapProduct("bofeel", {productName: "SK-103 / 꽃무늬", quantity: 1}).status, "HOLD"); }
  finally { item.options.pop(); }
});

test("버켓은 확인된 기본 옵션으로 READY가 되고 완제품과 다른 부품은 구분한다", async () => {
  for (const productName of ["BFMB5 변기통", "BFMB5 버켓", "BFMB5 부품 (변기통)", "이동변기부품 BFMB5 버켓", "보필 이동변기 버켓 (버켓, 손잡이, 뚜껑)"]) {
    const mapped = mapProduct("bofeel", { productName, quantity: 1 });
    assert.equal(mapped.status, "READY");
    assert.equal(mapped.productId, "1000000385");
    assert.equal(mapped.optionId, "1603");
    assert.equal(mapped.optionName, "");
  }
  assert.equal(mapProduct("bofeel", { productName: "BFMB5", quantity: 1 }).optionId, "6350");
  for (const productName of ["BFMB5 손잡이", "BFMB5 부품", "BFMB50 변기통", "다른모델 버켓"])
    assert.equal(mapProduct("bofeel", { productName, quantity: 1 }).status, "HOLD");
  const plan = planOrders(job([row({ sourceSystem: "보필", productName: "BFMB5 변기통" })]));
  assert.equal(plan.rows[0].status, "READY");
  assert.equal(plan.rows[0].mapping.productId, "1000000385");
  assert.equal(plan.rows[0].mapping.optionId, "1603");
  assert.equal(plan.groups[0].addressMode, "shippingNew");
  assert.equal(planOrders(job([row({ sourceSystem: "보필", productName: "BFMB5 변기통", zipcode: "" })])).rows[0].status, "HOLD");
  const item = catalog.bofeel.find(i => i.goodsNo === "1000000385");
  item.holdReason = "사람 검수 필요";
  try {
    assert.equal(mapProduct("bofeel", {productName: "BFMB5 변기통", quantity: 1}).status, "HOLD");
  } finally { delete item.holdReason; }
});

test("두 업체 모두 공란·THK 원주문번호를 허용하고 수정본 파일의 같은 행 키와 원장은 유지된다", async () => {
  for (const sourceSystem of ["이로움", "보필"]) {
    const productName = sourceSystem === "보필" ? "BFSH10" : "DYJ-03";
    const first = job([row({ orderId: "", sourceSystem, productName })]);
    const plan = planOrders(first);
    assert.equal(plan.rows[0].status, "READY");
    for (const filename of ["20261006_직배 발주서_수정본.xlsx", "20261006_직배 발주서_v2.xlsx", "20261006_직배 발주서 (1).xlsx"]) {
      const revised = planOrders({ ...first, id: "재업로드", filename, sourceWorkbook: { ...first.sourceWorkbook, filename }, rows: [row({ orderId: "THK", sourceSystem, productName })] });
      assert.equal(revised.rows[0].status, "READY");
      assert.equal(revised.rows[0].sourceKey, plan.rows[0].sourceKey);
    }
    for (const change of [{ lineNo: 2 }, { quantity: 2 }, { address: "모의로 2" }]) assert.notEqual(planOrders({ ...first, rows: [{ ...first.rows[0], ...change }] }).rows[0].sourceKey, plan.rows[0].sourceKey);
    assert.equal(planOrders({ ...first, filename: "날짜없음.xlsx" }).rows[0].status, "HOLD");
  }
  const { value, env } = approved();
  value.rows[0].orderId = "";
  const sign = v => { stageOne(v); v.dashboardReview.contentApprovalProof = createHash("sha256").update(`${v.id}:${v.dashboardReview.submissionRequestId}:${submissionContent(v)}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex"); };
  sign(value);
  const used = new Set(); let sends = 0;
  const callbacks = { env, reserveLedger: async (_id,key) => { if(used.has(key)) return false; used.add(key); return true; }, lockRow: async () => true, record: async () => {}, transport: async () => { sends++; return { state:"SUBMITTED",orderNumber:"20261111000001" }; } };
  assert.equal((await submitOnePrepared({ ...callbacks, job:value, prepared:{ submissionReady:true,sourceKey:planOrders(value).rows[0].sourceKey,details:amountDetails(value) } })).state,"SUBMITTED");
  const revised = { ...value, filename:"20261006_직배 발주서_수정본.xlsx", sourceWorkbook: { ...value.sourceWorkbook, filename:"20261006_직배 발주서_수정본.xlsx" } }; sign(revised);
  assert.equal((await submitOnePrepared({ ...callbacks, job:revised, prepared:{ submissionReady:true,sourceKey:planOrders(revised).rows[0].sourceKey,details:amountDetails(revised) } })).state,"HOLD");
  assert.equal(sends,1);
});

test("보필 다품목 주문은 모든 원장을 한번에 예약하고 각 행 잠금 뒤 딱 한번만 전송한다", async () => {
  const { value, env } = approved();
  value.rows=[row({ sourceSystem:"보필",productName:"BFSH10",orderId:"" }),row({ sourceSystem:"보필",productName:"BFMB20 / 블루",lineNo:2,orderId:"" })];
  stageOne(value);
  value.dashboardReview.contentApprovalProof = createHash("sha256").update(`${value.id}:${value.dashboardReview.submissionRequestId}:${submissionContent(value)}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex");
  const keys=planOrders(value).rows.map(r=>r.sourceKey), events=[];
  const args={job:value,env,prepared:{submissionReady:true,sourceKeys:keys,details:amountDetails(value)},reserveLedger:async (_id,actual)=>{assert.deepEqual(actual,keys);events.push("원장");return true;},lockRow:async n=>{events.push(`잠금${n}`);return true;},record:async n=>events.push(`기록${n}`),transport:async()=>{events.push("전송");return {state:"SUBMITTED",orderNumber:"20261111000001"};}};
  assert.equal((await submitOnePrepared(args)).state,"SUBMITTED");
  assert.deepEqual(events,["원장","잠금1","잠금2","전송","기록1","기록2"]);
  events.length=0;
  assert.equal((await submitOnePrepared({...args,lockRow:async n=>n!==2})).state,"HOLD");
  assert.deepEqual(events,["원장"]);
  events.length=0;
  assert.equal((await submitOnePrepared({...args,prepared:{submissionReady:true,sourceKeys:[keys[0]],details:amountDetails(value)}})).state,"HOLD");
  assert.deepEqual(events,[]);
});

test("발주처는 확인됐으나 사이트 미연결인 상품을 제외한 부분 주문은 만들지 않는다", () => {
  const plan=planOrders(job([row(),row({lineNo:2,productName:"전동침대 NY(T)-2100 3모터"})]));
  assert.equal(plan.groups.length,0);
  assert(plan.rows.every(r=>r.status==="HOLD"));
});

test("원장은 다품목 전체를 함께 예약하며 기존 키 이관 전·한 행 중복이면 전부 차단한다", () => {
  const secret="모의원장키".repeat(12), a="a".repeat(64), b="b".repeat(64);
  const original=["기존승인"];
  const reserved=ledgerReservation(original,"새승인",[a,b],secret);
  assert.equal(reserved.length,4);assert.deepEqual(original,["기존승인"]);
  assert.equal(ledgerReservation(reserved,"다른승인",[b],secret),null);
  assert.equal(ledgerReservation(reserved,"새승인",["c".repeat(64)],secret),null);
  assert.equal(ledgerReservation(["b2b-row:이전해시"],"새승인",[a],secret),null);
  assert.equal(ledgerReservation([],"새승인",[a,a],secret),null);
});

test("제출 잠금·검토 이력·증명·승인 시각·한 행 제한을 각각 검사한다", () => {
  const { value, env } = approved();
  assert.equal(submissionProblem(value, env), null);
  for (const flag of [undefined, "false", "TRUE", "1"]) assert(submissionProblem(value, { ...env, ENABLE_B2B_HTTP_SUBMIT: flag }));
  for (const change of [{ claimedFromStatus: "QUEUED" }, { rows: [row(), row()] }, { executionMode: "PREPARE" },
    { dashboardReview: { ...value.dashboardReview, reviewedFromStatus: "AWAITING_REVIEW" } },
    { dashboardReview: { ...value.dashboardReview, approvalProof: "잘못된증명" } },
    { dashboardReview: { ...value.dashboardReview, finalSubmissionApprovedAt: new Date(Date.now() + 3 * 60_000).toISOString() } },
    { dashboardReview: { ...value.dashboardReview, finalSubmissionApprovedAt: "잘못된 시각" } },
    { dashboardReview: { ...value.dashboardReview, finalSubmissionApprovedAt: new Date(Date.now() - 31 * 60_000).toISOString() } }]) assert(submissionProblem({ ...value, ...change }, env));
});

test("신뢰 원장→행 잠금→전송→결과 기록 순서를 지킨다", async () => {
  const { value, env } = approved(); const events = [];
  const result = await submitOnePrepared({ job: value, env, prepared: { submissionReady: true, sourceKey: planOrders(value).rows[0].sourceKey, details: amountDetails(value) },
    reserveLedger: async () => { events.push("원장"); return true; }, lockRow: async () => { events.push("잠금"); return true; },
    transport: async () => { events.push("전송"); return { state: "SUBMITTED", orderNumber: "20261111000001" }; }, record: async () => { events.push("기록"); } });
  assert.equal(result.state, "SUBMITTED"); assert.deepEqual(events, ["원장", "잠금", "전송", "기록"]);
});

test("일회성 원장과 행 잠금은 새 작업·승인으로 중복 제출하는 것을 막는다", async () => {
  const used = new Set(); let sent = 0;
  const { value, env } = approved();
  const args = { job: value, env, prepared: { submissionReady: true, sourceKey: planOrders(value).rows[0].sourceKey, details: amountDetails(value) },
    reserveLedger: async (requestId, sourceKey) => { if (used.has(sourceKey)) return false; used.add(sourceKey); return true; },
    lockRow: async () => true, transport: async () => { sent++; return { state: "SUBMITTED", orderNumber: "20261111000001" }; }, record: async () => {} };
  assert.equal((await submitOnePrepared(args)).state, "SUBMITTED");
  const newJob = structuredClone(value); newJob.id = "복제작업"; newJob.dashboardReview.submissionRequestId = "new-request-0001";
  newJob.dashboardReview.approvalProof = createHash("sha256").update(`${newJob.id}:${newJob.dashboardReview.submissionRequestId}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex");
  newJob.dashboardReview.contentApprovalProof = createHash("sha256").update(`${newJob.id}:${newJob.dashboardReview.submissionRequestId}:${submissionContent(newJob)}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex");
  assert.equal((await submitOnePrepared({ ...args, job: newJob })).state, "HOLD");
  assert.equal(sent, 1);
  assert.equal((await submitOnePrepared({ ...args, reserveLedger: async () => true, lockRow: async () => false })).state, "HOLD");
  assert.equal(sent, 1);
});

test("승인 뒤 상품·수량·배송지·메모를 바꾸면 원장 예약 전에 막는다", async () => {
  for (const changes of [{ quantity: 2 }, { address: "다른 배송지" }, { memo: "변경 메모" }, { productName: "BFMB5" }, { recipientPhone: "01000000001" }]) {
    const { value, env } = approved(); value.rows[0] = { ...value.rows[0], ...changes };
    assert(submissionProblem(value, env));
    let calls = 0;
    const result = await submitOnePrepared({ job: value, env, prepared: { submissionReady: true }, reserveLedger: async () => { calls++; return true; } });
    assert.equal(result.state, "HOLD"); assert.equal(calls, 0);
  }
});

test("응답 유실과 결과 기록 실패는 UNKNOWN이며 재전송하지 않는다", async () => {
  for (const mode of ["timeout", "ambiguous", "record-failed"]) {
    const { value, env } = approved(); let sent = 0; const states = [];
    const result = await submitOnePrepared({ job: value, env, prepared: { submissionReady: true, sourceKey: planOrders(value).rows[0].sourceKey, details: amountDetails(value) },
      reserveLedger: async () => true, lockRow: async () => true,
      transport: async () => { sent++; if (mode === "timeout") throw new Error("모의 유실"); return mode === "ambiguous" ? { state: "UNKNOWN" } : { state: "SUBMITTED", orderNumber: "20261111000001" }; },
      record: async (_, value) => { states.push(value.state); if (mode === "record-failed" && value.state === "SUBMITTED") throw new Error("기록 유실"); } });
    assert.equal(result.state, "UNKNOWN"); assert.equal(sent, 1); assert.equal(states.at(-1), "UNKNOWN");
  }
});

test("제출 잠금과 준비 미완료는 원장·전송 전 차단한다", async () => {
  const { value, env } = approved(); let called = 0;
  const callbacks = { reserveLedger: async () => { called++; return true; }, lockRow: async () => true, record: async () => {}, transport: async () => { called++; } };
  for (const [flags, prepared] of [[{}, { submissionReady: true }], [env, { submissionReady: false }], [env, { submissionReady: true, sourceKey: "다른행" }]]) {
    assert.equal((await submitOnePrepared({ job: value, env: flags, prepared, ...callbacks })).state, "HOLD");
  }
  assert.equal(called, 0);
});

test("HTTP 큐는 설정이 꺼진 이로움을 보류하고 보필을 유지하며 제출 꺼짐은 전송하지 않는다", async () => {
  const value = job([row(), row({ lineNo: 2, orderId: "SO1234567891", sourceSystem: "보필", productName: "BFSH10" })]); const vendors = [];
  const result = await prepareHttpJob(value, { env: {}, runVendor: async (vendor, groups) => { vendors.push(vendor); return { submissionReady: false, details: groups.flatMap((g) => g.rows.map((r) => ({ lineNo: r.lineNo, status: "READY", reason: "모의 준비" }))) }; } });
  assert.deepEqual(vendors, ["bofeel"]); assert.equal(result.details.length, 2); assert.equal(result.canSubmit, false);
  assert.match(result.details[0].reason, /준비 설정/);
  const disabled = await runQueueVendor("bofeel", [], { env: {}, spawn: () => assert.fail("프로세스 실행 금지") });
  assert.equal(disabled.details.length, 0);
});

test("스위치·승인·원장 중복·행 잠금·복수 주문은 각각 전송 전에 멈춘다", async () => {
  for (const mode of ["스위치", "승인", "원장", "행잠금", "복수주문"]) {
    const { value, env } = approved();
    const events = [];
    if (mode === "스위치") delete env.ENABLE_B2B_HTTP_SUBMIT;
    if (mode === "승인") value.dashboardReview.finalSubmissionApproved = false;
    if (mode === "복수주문") value.rows.push(row({ lineNo: 2, orderId: "SO1234567891" }));
    const result = await submitOnePrepared({ job: value, env,
      prepared: { submissionReady: true, sourceKey: planOrders(value).rows[0].sourceKey, details: amountDetails(value) },
      reserveLedger: async () => { events.push("원장"); return mode !== "원장"; },
      lockRow: async () => { events.push("행잠금"); return mode !== "행잠금"; },
      transport: async () => { events.push("전송"); throw Error("전송 금지"); },
      record: async () => { events.push("기록"); } });
    assert.equal(result.state, "HOLD", mode);
    assert.deepEqual(events, mode === "원장" ? ["원장"] : mode === "행잠금" ? ["원장", "행잠금"] : [], mode);
  }
});

test("허용 업체 목록은 정확히 대조하고 이로움은 기존 결제 확인 전 보류하며 HTTP만 사용한다", async () => {
  const { value, env } = approved();
  for (const vendors of [undefined, "", "eroum", "BOFEEL", "bofeel-extra"]) {
    const flags = { ...env, B2B_HTTP_SUBMIT_VENDORS: vendors };
    assert.match(submissionProblem(value, flags), /허용 업체/);
    const result = await prepareHttpJob(value, { env: flags, runVendor: () => assert.fail("업체 차단 뒤 프로세스 실행 금지") });
    assert(result.details.every(detail => detail.status === "HOLD"));
  }
  assert.equal(submissionProblem(value, { ...env, B2B_HTTP_SUBMIT_VENDORS: " other, bofeel " }), null);
  const eroum = { ...value, sourceSystem: "이로움", rows: [row()] };
  assert.match(submissionProblem(eroum, { ...env, B2B_HTTP_SUBMIT_VENDORS: "eroum,bofeel" }), /월 마감 정산/);
  const previous = process.env.B2B_ORDER_TRANSPORT;
  try {
    process.env.B2B_ORDER_TRANSPORT = "http";
    assert.equal(usesHttp(eroum), true);
    assert.equal(usesHttp(value), true);
  } finally {
    if (previous === undefined) delete process.env.B2B_ORDER_TRANSPORT;
    else process.env.B2B_ORDER_TRANSPORT = previous;
  }
});

test("우편번호 검색 실패·복수 정확 후보는 HOLD이고 제출 때 응답을 새로 채우지 않는다", async () => {
  const { value, env } = approved();
  const source = { ...value, executionMode: "PREPARE", rows: value.rows.map(row => ({ ...row, zipcode: "", address: "서울 모의구 가상로 1" })) };
  for (const response of [[], [{ resultData: { codeData: { code: "0" }, addressData: [
    { roadAddress: "서울 모의구 가상로 1", zoneCode: "00000" }, { roadAddress: "서울 모의구 가상로 1", zoneCode: "00001" }] } }]]) {
    const prepared = await prepareHttpJob(source, { env: { ...env, ENABLE_B2B_HTTP_CART: "true" }, lookupPostcodes: async () => response,
      runVendor: () => assert.fail("우편번호 보류 뒤 장바구니 요청 금지") });
    assert.equal(prepared.canSubmit, false); assert.equal(prepared.details[0].status, "HOLD");
    assert.match(prepared.details[0].reason, /우편번호/);
    assert.equal(prepared.preparedRows.length, 1);
  }
  await prepareHttpJob({ ...source, executionMode: "SUBMIT" }, { env: { ...env, ENABLE_B2B_HTTP_CART: "true" },
    lookupPostcodes: () => assert.fail("내용 승인 뒤 우편번호 자동 변경 금지"), runVendor: () => assert.fail("잘못된 승인 뒤 실행 금지") });
});

test("구매 주문발주 양식처럼 납품처가 수취인 이름뿐이면 구조화된 주소를 그대로 쓴다", () => {
  const structured = row({ sourceSystem: "보필", productName: "안전손잡이 BFSH10", destination: "가상복지센터 (담당자)", recipientName: "가상복지센터 (담당자)", address: "가상시 모의로 1", addressDetail: "", zipcode: "12345" });
  const planned = planOrders({ ...job([structured]), sourceSystem: "보필" }).rows[0];
  assert.equal(planned.status, "READY", planned.reason);
  assert.equal(planned.recipient.name, "가상복지센터 (담당자)");
  assert.equal(planned.recipient.address, "가상시 모의로 1");
  // 납품처가 이름과 다르면 기존처럼 납품처를 판정한다.
  const legacy = planOrders({ ...job([row({ sourceSystem: "보필", productName: "안전손잡이 BFSH10", destination: "가상시 모의로 1 / 다른이름", recipientName: "가상인", address: "가상시 모의로 1" })]), sourceSystem: "보필" }).rows[0];
  assert.equal(legacy.status, "HOLD");
});

test("12-08 보필 사이트 조회로 추가한 상품은 구매 주문발주 표기와 옵션 열 값을 정확한 상품·옵션 번호로 연결한다", () => {
  const cases = [
    // [품명, 옵션 열, 수량, 상품번호, 옵션번호]
    ["이동변기 BFMB8 / 브라운", "", 1, "1000000017", "5094"],
    ["이동변기 BFMB8 / 브라운", "브라운", 1, "1000000017", "5094"],
    ["이동변기 BFMB8", "브라운", 1, "1000000017", "5094"],
    ["이동변기 BFMB8 / 베이지", "", 2, "1000000017", "1847"],
    ["이동변기 BFMB4 / 브라운", "", 1, "1000000018", "4741"],
    ["이동변기 BFMB4", "브라운", 1, "1000000018", "4741"],
    ["이동변기 BFMB4 / 와인", "", 1, "1000000018", "4742"],
    ["이동변기 SAMB / 블루", "", 1, "1000000020", "298"],
    ["이동변기 SAMB / 레드", "레드", 1, "1000000020", "299"],
    ["목욕의자 BOFEEL8 / 블루", "", 1, "1000000012", "1087"],
    ["목욕의자 BOFEEL 8 / 레드", "", 3, "1000000012", "1091"],
    ["목욕의자 BOFEEL8 / 레드", "", 5, "1000000012", "1092"],
    ["목욕의자 BOFEEL9 / 블루", "", 1, "1000000014", "2704"],
    ["목욕의자 BOFEEL 9 / 핑크", "", 4, "1000000014", "4460"],
    ["목욕의자 BOFEEL9", "핑크", 6, "1000000014", "4461"],
    ["목욕의자 BOFEEL10", "", 2, "1000000013", "4455"],
    ["BOFEEL10", "", 3, "1000000013", "4456"],
    ["목욕의자 BOFEEL10", "", 5, "1000000013", "4457"],
    ["성인용보행기 BFSC-01", "", 2, "1000000658", "5344"],
    ["성인용보행기 BFSC-01", "", 3, "1000000658", "5345"],
    ["이동변기 BFMB-109", "", 1, "1000000653", "5314"],
    ["안전손잡이 BFSH-202", "", 1, "1000000735", "7470"],
    ["간이변기 BFTL4 (대변기)", "", 5, "1000000063", "3233"],
    ["간이변기 BFTL5 (남)", "", 12, "1000000064", "3376"],
    ["간이변기 BFTL6 (여)", "", 1, "1000000065", "1111"],
    ["미끄럼방지매트리스 올인원 논슬립 매트", "", 10, "1000000774", "7603"],
    ["미끄럼방지양말 KH-102 (검정, 남성용)", "", 6, "1000000142", "1033"],
    ["미끄럼방지양말 KH-110(여성용)", "", 100, "1000000425", "2398"],
    ["미끄럼방지양말 KHP-107 (회색, 남성용)", "", 100, "1000000497", "2952"],
    ["미끄럼방지양말 꿈치-1 (핑크, 여성용)", "", 99, "1000000686", "6642"],
    // 기존 연결은 그대로다.
    ["이동변기 BFMB20 / 블루", "블루", 1, "1000000674", "6348"],
    ["목욕의자 BOFEEL11 / 블루", "", 1, "1000000576", "4677"],
    ["성인용보행기 동행(sk-130) / 그린체크", "", 1, "1000000605", "4699"],
    ["성인용보행기 장수(sk-120)", "", 1, "1000000084", "792"],
    ["안전손잡이 BFSH10", "", 1, "1000000025", "31"],
    ["이동변기 BFMB5", "", 1, "1000000675", "6350"],
  ];
  for (const [productName, option, quantity, productId, optionId] of cases) {
    const mapped = mapProduct("bofeel", { productName, option, quantity });
    assert.equal(mapped.status, "READY", `${productName} ${option}`);
    assert.equal(mapped.productId, productId, productName);
    assert.equal(mapped.optionId, optionId, `${productName} ${option} ${quantity}`);
  }
});

test("12-29 KH-101은 수량 구간 → 색상 순서로 품명·옵션 열의 색상을 사이트 옵션번호에 연결한다", () => {
  const cases = [
    // [품명, 옵션 열, 수량, 옵션명, 옵션번호]
    ["미끄럼방지양말 KH-101 (핑크, 여성용)", "", 60, "1개 ~ 99개 / 분홍색", "4631"],
    ["미끄럼방지양말 KH-101 (보라, 여성용)", "", 60, "1개 ~ 99개 / 보라색", "4633"],
    ["미끄럼방지양말 KH-101 (회색, 여성용)", "", 60, "1개 ~ 99개 / 회색", "4632"],
    ["미끄럼방지양말 KH-101 (베이지, 여성용)", "", 60, "1개 ~ 99개 / 베이지색", "4630"],
    ["미끄럼방지양말 KH-101 (핑크, 여성용)", "핑크", 120, "100개 이상 / 분홍색", "4635"],
    ["미끄럼방지양말 KH-101 (보라/핑크/회색/베이지, 여성용)", "보라", 60, "1개 ~ 99개 / 보라색", "4633"],
    ["미끄럼방지양말 KH-101", "베이지색", 100, "100개 이상 / 베이지색", "4634"],
    ["KH-101 / 회색", "", 99, "1개 ~ 99개 / 회색", "4632"],
  ];
  for (const [productName, option, quantity, optionName, optionId] of cases) {
    const mapped = mapProduct("bofeel", { productName, option, quantity });
    assert.equal(mapped.status, "READY", productName + option);
    assert.deepEqual([mapped.model, mapped.productId, mapped.optionName, mapped.optionId], ["KH-101", "1000000264", optionName, optionId], productName + option);
  }
  // 색상이 없거나 사이트에 없는 색, 품명과 다른 옵션 열은 추측하지 않는다.
  assert.equal(mapProduct("bofeel", { productName: "미끄럼방지양말 KH-101 (보라/핑크/회색/베이지, 여성용)", quantity: 60 }).reason, "색상 미기재: 사람 검수 필요");
  assert.equal(mapProduct("bofeel", { productName: "미끄럼방지양말 KH-101", option: "검정", quantity: 60 }).reason, "확인된 사이트 옵션 식별자가 없습니다.");
  assert.equal(mapProduct("bofeel", { productName: "미끄럼방지양말 KH-101 (핑크, 여성용)", option: "보라", quantity: 60 }).reason, "품명의 옵션과 별도 옵션 열이 다릅니다.");
  assert.equal(mapProduct("bofeel", { productName: "미끄럼방지양말 KH-101 (핑크, 여성용)", quantity: 0 }).status, "HOLD");
  // 화면의 부산센터 4건(각 60개): 같은 배송지에서도 색상별로 다른 옵션번호로 준비 계획이 READY가 된다.
  const plan = planOrders(job(["핑크", "보라", "회색", "베이지"].map((color, index) => row({ sourceSystem: "보필", lineNo: index + 1,
    productName: `미끄럼방지양말 KH-101 (${color}, 여성용)`, quantity: 60 }))));
  assert.deepEqual(plan.rows.map(r => r.status), ["READY", "READY", "READY", "READY"]);
  assert.deepEqual(plan.rows.map(r => r.mapping.optionId), ["4631", "4633", "4632", "4630"]);
  // 같은 배송지·같은 색상이 합쳐져 100개를 넘으면 100개 이상 옵션으로 다시 고른다. 순서가 앞이어도 같다.
  const merged = planOrders(job([1, 2].map(lineNo => row({ sourceSystem: "보필", lineNo, productName: "미끄럼방지양말 KH-101 (핑크, 여성용)", quantity: 60 }))));
  assert.deepEqual(merged.rows.map(r => r.mapping.optionName), ["100개 이상 / 분홍색", "100개 이상 / 분홍색"]);
  assert.deepEqual(merged.rows.map(r => r.mapping.optionId), ["4635", "4635"]);
});

test("12-08 추가 상품의 색상 누락·불일치·부품·미확인 표기는 추측하지 않고 HOLD한다", () => {
  for (const [productName, option, reason] of [
    ["이동변기 BFMB8", "", "색상 미기재: 사람 검수 필요"],
    ["이동변기 BFMB4", "", "색상 미기재: 사람 검수 필요"],
    ["목욕의자 BOFEEL8", "", "색상 미기재: 사람 검수 필요"],
    ["이동변기 BFMB8 / 브라운", "베이지", "품명의 옵션과 별도 옵션 열이 다릅니다."],
    ["이동변기 BFMB8 / 와인", "", "확인된 사이트 옵션 식별자가 없습니다."],
    ["목욕의자 BOFEEL 8 / 핑크", "", "확인된 사이트 옵션 식별자가 없습니다."],
    ["BFMB8 부품", "", "확인된 사이트 옵션 식별자가 없습니다."],
    ["이동변기부품 BFMB8 부품", "", "상품 연결표와 정확히 일치하는 품명·모델이 없습니다."],
    ["이동변기부품 BFMB4 부품", "", "상품 연결표와 정확히 일치하는 품명·모델이 없습니다."],
    ["이동변기부품 SAMB 부품", "", "상품 연결표와 정확히 일치하는 품명·모델이 없습니다."],
    ["목욕의자 BOFEEL8 부품", "", "확인된 사이트 옵션 식별자가 없습니다."],
    ["미끄럼방지양말 NEO-1 (회색)", "", "상품 연결표와 정확히 일치하는 품명·모델이 없습니다."],
    ["요실금팬티 GHP-03 / 살구 (95)", "", "상품 연결표와 정확히 일치하는 품명·모델이 없습니다."],
    ["이동변기 BFMB80 / 브라운", "", "상품 연결표와 정확히 일치하는 품명·모델이 없습니다."],
  ]) {
    const mapped = mapProduct("bofeel", { productName, option, quantity: 1 });
    assert.equal(mapped.status, "HOLD", productName);
    assert.equal(mapped.reason, reason, productName);
    assert.equal(mapped.optionId, undefined, productName);
  }
  // 수량이 없거나 구간 밖이면 수량 구간 옵션을 고르지 않는다.
  for (const quantity of [0, undefined, 1.5]) assert.equal(mapProduct("bofeel", { productName: "목욕의자 BOFEEL10", quantity }).status, "HOLD");
});

test("보필 연결표의 별칭·모델·옵션 번호는 상품끼리 겹치지 않는다", () => {
  const aliases = catalog.bofeel.flatMap(item => item.names);
  assert.equal(new Set(aliases).size, aliases.length);
  const models = catalog.bofeel.map(item => item.model);
  assert.equal(new Set(models).size, models.length);
  const goods = catalog.bofeel.map(item => item.goodsNo);
  assert.equal(new Set(goods).size, goods.length);
  for (const item of catalog.bofeel) {
    assert.match(item.goodsNo, /^\d{10}$/);
    assert.ok(item.options.length > 0);
    for (const option of item.options) assert.match(option.optionSno, /^\d+$/);
    assert.equal(new Set(item.options.map(o => o.name)).size, item.options.length, item.model);
  }
});

test("구매 주문발주 BFMB8 행은 발주처 보필로 분류되고 준비 계획에서 READY다", () => {
  const plan = planOrders(job([row({ sourceSystem: "보필", productName: "이동변기 BFMB8", option: "브라운" }),
    row({ sourceSystem: "보필", productName: "이동변기 BFMB4 / 브라운", lineNo: 2 })]));
  assert.deepEqual(plan.rows.map(r => r.status), ["READY", "READY"]);
  assert.deepEqual(plan.rows.map(r => r.mapping.optionId), ["5094", "4741"]);
});

test("준비 실패 행 결과에는 Firebase가 거부하는 undefined 필드를 넣지 않는다", async () => {
  const { runQueueVendor } = await import("./b2b-queue.mjs");
  const groups = planOrders({ ...job([row({ sourceSystem: "보필", productName: "안전손잡이 BFSH10" })]), sourceSystem: "보필" }).groups;
  const fakeSpawn = () => {
    const { EventEmitter } = require_events();
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, write() {}, end() {} };
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit("data", JSON.stringify({ event: "prepared", details: [{ lineNo: groups[0].rows[0].lineNo, status: "HOLD", reason: "모의 실패" }], submissionReady: false }) + "\n");
      child.emit("close", 1);
    }, 5);
    return child;
  };
  const result = await runQueueVendor("bofeel", groups, { env: { ENABLE_B2B_HTTP_CART: "true", BOFEEL_LOGIN_ID: "x", BOFEEL_LOGIN_PASSWORD: "y" }, spawn: fakeSpawn, timeoutMs: 2000 });
  const hasUndefined = (value) => value === undefined || (value && typeof value === "object" && Object.values(value).some(hasUndefined));
  assert.equal(hasUndefined(result), false, JSON.stringify(result));
});

test("보필 나머지 주소가 비면 '-'로 채우고 입력값이 있으면 그대로 쓴다", () => {
  const empty = planOrders(job([row({ sourceSystem: "보필", productName: "안전손잡이 BFSH10", addressDetail: "" })])).rows[0];
  assert.equal(empty.recipient.detail, "-");
  assert.equal(empty.recipient.address, "시험로 1");
  const filled = planOrders(job([row({ sourceSystem: "보필", productName: "안전손잡이 BFSH10" })])).rows[0];
  assert.equal(filled.recipient.detail, "1층");
  const eroum = planOrders(job([row({ addressDetail: "" })])).rows[0];
  assert.equal(eroum.recipient.detail, "");
});

test("사용자가 2026-12-21 보필 발주로 정한 SLT-10은 보필몰 상품·색상 옵션에 연결한다", () => {
  assert.deepEqual(mapProduct("bofeel", { productName: "성인용보행기 SLT-10", option: "블랙", quantity: 2 }),
    { status: "READY", model: "SLT-10", productId: "1000000574", optionName: "블랙", optionId: "6980" });
  assert.equal(mapProduct("bofeel", { productName: "SLT10", option: "오렌지", quantity: 1 }).optionId, "6981");
  assert.equal(mapProduct("bofeel", { productName: "SLT-10", option: "초록", quantity: 1 }).status, "HOLD");
});

test("승인한 1단계 결제금액·배송비와 2단계 주문서 금액이 다르거나 없으면 원장·전송 전에 멈춘다", async () => {
  for (const current of [{ settlePrice: 54000, deliveryCharge: 3000 }, { settlePrice: 53000, deliveryCharge: 0 }, {}, null]) {
    const { value, env } = approved(); const events = [];
    const details = current === null ? undefined : amountDetails(value).map(detail => ({ lineNo: detail.lineNo, status: "READY", reason: "모의", ...current }));
    const result = await submitOnePrepared({ job: value, env, prepared: { submissionReady: true, sourceKey: planOrders(value).rows[0].sourceKey, details },
      reserveLedger: async () => { events.push("원장"); return true; }, lockRow: async () => { events.push("잠금"); return true; },
      transport: async () => { events.push("전송"); return { state: "SUBMITTED", orderNumber: "20261111000001" }; }, record: async () => { events.push("기록"); } });
    assert.equal(result.state, "HOLD"); assert.match(result.reason, /1단계 금액/); assert.deepEqual(events, []);
  }
  // 1단계 보고서에 금액이 없으면(이전 형식 보고서) 증명이 맞아도 제출하지 않는다.
  const { value, env } = approved();
  value.report = { details: [{ lineNo: 1, status: "READY", reason: "모의" }] };
  value.dashboardReview.contentApprovalProof = createHash("sha256").update(`${value.id}:${value.dashboardReview.submissionRequestId}:${submissionContent(value)}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex");
  let calls = 0;
  const result = await submitOnePrepared({ job: value, env, prepared: { submissionReady: true, sourceKey: planOrders(value).rows[0].sourceKey, details: amountDetails(value) },
    reserveLedger: async () => { calls++; return true; }, lockRow: async () => true, transport: async () => { calls++; }, record: async () => {} });
  assert.equal(result.state, "HOLD"); assert.equal(calls, 0);
});

test("승인 뒤 1단계 보고서의 결제금액·배송비를 바꾸면 내용 승인 증명이 맞지 않는다", () => {
  const { value, env } = approved();
  assert.equal(submissionProblem(value, env), null);
  for (const amount of [{ settlePrice: 1, deliveryCharge: 3000 }, { settlePrice: 53000, deliveryCharge: 0 }]) {
    const changed = structuredClone(value); stageOne(changed, amount);
    assert.match(submissionProblem(changed, env), /승인 내용과 다릅니다/);
  }
  const removed = structuredClone(value); removed.report = { details: [] };
  assert.match(submissionProblem(removed, env), /승인 내용과 다릅니다/);
});

test("제출 실행은 묶음별 승인 금액을 Python에 넘기고 금액이 없으면 로그인 전에 보류한다", async () => {
  const { value, env } = approved();
  Object.assign(env, { ENABLE_B2B_HTTP_CART: "true", BOFEEL_LOGIN_ID: "mock", BOFEEL_LOGIN_PASSWORD: "mock" });
  const seen = [];
  const runVendor = async (vendor, groups) => { seen.push(groups.map(group => group.approvedAmount)); return { details: [], submissionReady: false, reason: "모의 중단" }; };
  await prepareHttpJob(value, { env, runVendor, readSubmissions: async () => null });
  assert.deepEqual(seen, [[AMOUNT]]);
  const missing = structuredClone(value); missing.report = { details: [{ lineNo: 1, status: "READY", reason: "모의" }] };
  missing.dashboardReview.contentApprovalProof = createHash("sha256").update(`${missing.id}:${missing.dashboardReview.submissionRequestId}:${submissionContent(missing)}:${env.FINAL_SUBMISSION_APPROVAL_KEY}`).digest("hex");
  seen.length = 0;
  const result = await prepareHttpJob(missing, { env, runVendor, readSubmissions: async () => null });
  assert.deepEqual(seen, []); assert.equal(result.canSubmit, false);
  assert.equal(result.details[0].status, "HOLD"); assert.match(result.details[0].reason, /1단계 금액/);
});

test("운영 페이지와 워커는 같은 규칙으로 행별 승인 금액 존재와 묶음 내 일치를 확인한다", () => {
  const value = job([row({ sourceSystem: "보필", productName: "BFSH10" }), row({ sourceSystem: "보필", productName: "BFSH10", lineNo: 2, address: "시험로 2" })]);
  value.sourceSystem = '보필';
  assert.match(approvalAmountProblem(value), /1단계 금액/);
  value.report = { details: [{ lineNo: 1, orderGroup: 1, vendor: "bofeel", ...AMOUNT }, { lineNo: 2, orderGroup: 2, vendor: "bofeel", settlePrice: 30000, deliveryCharge: 0 }] };
  assert.equal(approvalAmountProblem(value), null);
  value.report.details[1].orderGroup = 1;
  assert.match(approvalAmountProblem(value), /1단계 금액/);
  assert.equal(groupApprovedAmount(value, [1, 2]), null);
  assert.deepEqual(groupApprovedAmount(value, [1]), AMOUNT);
  for (const bad of [-1, 1.5, "53000", true, null]) {
    value.report.details[0].settlePrice = bad;
    assert.equal(groupApprovedAmount(value, [1]), null);
  }
});

test("승인 시각은 시계 차이로 미래 2분까지만 허용하고 다른 증명이 틀리면 시각이 맞아도 막힌다", () => {
  const { value, env } = approved();
  const at = ms => ({ ...value, dashboardReview: { ...value.dashboardReview, finalSubmissionApprovedAt: new Date(Date.now() + ms).toISOString() } });
  assert.equal(submissionProblem(at(90_000), env), null);
  assert(submissionProblem(at(130_000), env));
  assert.equal(submissionProblem(at(-29 * 60_000), env), null);
  assert(submissionProblem(at(-31 * 60_000), env));
  const proofs = { ...value.dashboardReview };
  assert(submissionProblem({ ...at(30_000), dashboardReview: { ...at(30_000).dashboardReview, approvalProof: "a".repeat(64) } }, env));
  assert(submissionProblem({ ...at(30_000), dashboardReview: { ...at(30_000).dashboardReview, contentApprovalProof: "a".repeat(64) } }, env));
  assert.ok(proofs);
});

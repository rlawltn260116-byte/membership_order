// 12-29 연결표에 없는 보필 상품의 읽기 전용 검색 결과를 계획·저장·화면 사유에 반영하는 규칙. 사이트 요청 없음(가짜 검색기).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planOrders, mapProduct, withCatalogSearch, catalog } from "./b2b-orders.mjs";
import { prepareHttpJob } from "./b2b-queue.mjs";
import { usableEntries, loadDiscovered, saveDiscovered, applySearchResults, lookupBofeelProducts, discoveredCatalogPath } from "./b2b-catalog-search.mjs";

const entry = (changes = {}) => ({ model: "NEO-1", goodsNo: "1000009999", names: ["NEO-1", "미끄럼방지양말 NEO-1 (회색)"], optionLabel: "옵션",
  aliasOptions: { "미끄럼방지양말 NEO-1 (회색)": "회색" },
  options: [{ name: "회색 / 1개 ~ 9개", optionSno: "90001" }, { name: "회색 / 10개 이상", optionSno: "90002" }, { name: "곤색 / 1개 ~ 9개", optionSno: "90003" }, { name: "곤색 / 10개 이상", optionSno: "90004" }], ...changes });
const tempEnv = (extra = {}) => ({ B2B_DISCOVERED_CATALOG: join(mkdtempSync(join(tmpdir(), "catalog-search-")), "found.json"), ...extra });
const row = (changes = {}) => ({ lineNo: 1, sourceSheet: "발주", sourceSystem: "보필", orderId: "", productName: "미끄럼방지양말 NEO-1 (회색)", quantity: 3,
  recipientName: "시험", recipientPhone: "010-0000-0000", zipcode: "04524", address: "시험로 1", addressDetail: "1층", memo: "", status: "READY", ...changes });
const job = (rows = [row()], extra = {}) => ({ id: "시험작업", filename: "20261229_직배 발주서.xlsx", selectedSheet: "발주",
  sourceWorkbook: { filename: "20261229_직배 발주서.xlsx", sheets: [{ name: "발주", state: "visible" }] }, sourceSystem: "보필", executionMode: "PREPARE", rows, ...extra });

test("검색으로 찾은 연결표 확장은 기본 연결표와 같은 규칙으로 색상·수량 구간 옵션을 고른다", () => {
  const search = { entries: usableEntries([entry()]), notes: {} };
  assert.equal(search.entries.length, 1);
  const mapped = mapProduct("bofeel", { productName: "미끄럼방지양말 NEO-1 (회색)", quantity: 3 }, search);
  assert.deepEqual([mapped.status, mapped.productId, mapped.optionName, mapped.optionId], ["READY", "1000009999", "회색 / 1개 ~ 9개", "90001"]);
  assert.equal(mapProduct("bofeel", { productName: "미끄럼방지양말 NEO-1 (회색)", quantity: 10 }, search).optionId, "90002");
  assert.equal(mapProduct("bofeel", { productName: "NEO-1", option: "곤색", quantity: 3 }, search).optionId, "90003");
  // 색상 표기가 사이트와 다르거나 비어 있으면 추측하지 않는다.
  const noMatch = mapProduct("bofeel", { productName: "NEO-1", option: "적색", quantity: 3 }, search);
  assert.deepEqual([noMatch.status, noMatch.reason], ["HOLD", "확인된 사이트 옵션 식별자가 없습니다. 사이트 옵션: 회색, 곤색"]);
  assert.equal(mapProduct("bofeel", { productName: "NEO-1", quantity: 3 }, search).reason, "옵션 미기재 또는 품명의 색상이 사이트 옵션(회색, 곤색)과 다름: 사람 검수 필요");
  // 검색 결과가 없으면(search 인자 없음) 기존처럼 연결표 없음 HOLD다.
  assert.equal(mapProduct("bofeel", { productName: "NEO-1", option: "곤색", quantity: 3 }).reason, "상품 연결표와 정확히 일치하는 품명·모델이 없습니다.");
});

test("확장 항목은 형식이 틀리거나 기본 연결표와 겹치면 쓰지 않고 기본 연결표가 우선한다", () => {
  const bad = [entry({ goodsNo: "abc" }), entry({ names: ["KH-101"] }), entry({ goodsNo: "1000000264" }), entry({ options: [{ name: "x", optionSno: "4630" }] }),
    entry({ options: [{ name: "x", optionSno: "1" }, { name: "y", optionSno: "1" }] }), entry({ holdReason: "보류" }), entry({ aliasOptions: { "다른 이름": "회색" } }), null, "문자열"];
  assert.deepEqual(usableEntries(bad), []);
  assert.equal(usableEntries([entry(), entry()]).length, 1, "같은 항목 중복은 한 번만");
  // 기본 연결표의 상품은 확장이 있어도 그대로다.
  const search = { entries: usableEntries([entry({ names: ["NEO-2"], goodsNo: "1000009998", options: [{ name: "a", optionSno: "90010" }] })]), notes: {} };
  assert.equal(mapProduct("bofeel", { productName: "KH-101", option: "분홍색", quantity: 60 }, search).optionId, "4631");
});

test("저장 파일은 같은 상품번호를 새 결과로 바꾸고 고객정보 없이 상품 연결만 남긴다", () => {
  const env = tempEnv();
  assert.deepEqual(loadDiscovered(env), []);
  saveDiscovered([entry()], env, () => "2026-12-29T00:00:00Z");
  const again = entry({ options: [{ name: "회색", optionSno: "90001" }] });
  const saved = saveDiscovered([again], env, () => "2026-12-30T00:00:00Z");
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].options, [{ name: "회색", optionSno: "90001" }]);
  const text = readFileSync(discoveredCatalogPath(env), "utf8");
  assert.match(text, /2026-12-30/);
  assert.doesNotMatch(text, /recipient|phone|address|password|cookie/i);
  writeFileSync(discoveredCatalogPath(env), "{깨진 파일");
  assert.deepEqual(loadDiscovered(env), []);
});

test("PREPARE는 연결표에 없는 보필 품명만 검색하고 찾으면 READY 계획과 저장 파일을 만든다", async () => {
  const env = tempEnv({ ENABLE_B2B_HTTP_CART: "true", ENABLE_BOFEEL_CATALOG_SEARCH: "true", BOFEEL_LOGIN_ID: "x", BOFEEL_LOGIN_PASSWORD: "y" });
  const calls = [];
  const lookupProducts = async names => { calls.push(names); return names.map(query => ({ query, entry: entry(), candidates: ["NEO-1(1000009999)"] })); };
  let seen;
  const result = await prepareHttpJob(job([row(), row({ lineNo: 2, productName: "안전손잡이 BFSH10", quantity: 1, address: "시험로 2" })]),
    { env, lookupProducts, lookupPostcodes: async () => [], runVendor: async (vendor, groups) => { seen = groups; return { details: [], reason: "시험 중단" }; } });
  assert.deepEqual(calls, [["미끄럼방지양말 NEO-1 (회색)"]]);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].rows[0].mapping.optionId, "90001");
  assert.equal(result.canSubmit, false);
  assert.equal(JSON.parse(readFileSync(discoveredCatalogPath(env), "utf8")).bofeel[0].goodsNo, "1000009999");
  // 같은 설정의 다음 작업(예: 제출 단계)은 검색 없이 저장한 확장을 읽는다.
  let submitGroups;
  await prepareHttpJob(job([row()], { executionMode: "SUBMIT" }), { env, lookupProducts: () => assert.fail("제출 단계는 검색하지 않는다"),
    runVendor: async (vendor, groups) => { submitGroups = groups; return { details: [] }; } }).catch(() => {});
  assert.equal(submitGroups, undefined, "승인 없는 제출 요청은 실행기까지 가지 않는다");
  const plan = planOrders(withCatalogSearch(job([row()]), { entries: loadDiscovered(env), notes: {} }));
  assert.equal(plan.rows[0].status, "READY");
  assert.equal(plan.rows[0].mapping.optionId, "90001");
});

test("검색이 후보를 못 정하면 사유와 후보를 HOLD 사유에 붙이고 실행기를 부르지 않는다", async () => {
  const env = tempEnv({ ENABLE_B2B_HTTP_CART: "true", ENABLE_BOFEEL_CATALOG_SEARCH: "true", BOFEEL_LOGIN_ID: "x", BOFEEL_LOGIN_PASSWORD: "y" });
  const lookupProducts = async names => names.map(query => ({ query, hold: "보필몰에서 상세 상품명이 NEO-1와 정확히 일치하는 상품이 0개입니다. 자동 연결하지 않았습니다.", candidates: ["NEO-1 세트(1000009001)", "NEO-1 부품(1000009002)"] }));
  const result = await prepareHttpJob(job(), { env, lookupProducts, lookupPostcodes: async () => [], runVendor: () => assert.fail("보류 상품은 실행기로 보내지 않는다") });
  assert.equal(result.details[0].status, "HOLD");
  assert.match(result.details[0].reason, /상품 연결표와 정확히 일치하는 품명·모델이 없습니다\. 보필몰 검색: .*0개입니다.*찾은 후보: NEO-1 세트\(1000009001\), NEO-1 부품\(1000009002\)/);
  assert.equal(existsSync(discoveredCatalogPath(env)), false, "찾지 못했으면 파일을 만들지 않는다");
  // 검색 실패(null)도 사유를 남기고 자동 연결하지 않는다.
  const failed = await prepareHttpJob(job(), { env, lookupProducts: async () => null, lookupPostcodes: async () => [], runVendor: () => assert.fail("실패 뒤 실행 금지") });
  assert.match(failed.details[0].reason, /보필몰 검색을 하지 못했습니다/);
});

test("검색 기능이 꺼져 있거나 이미 연결된 상품이면 검색하지 않고 작업 데이터로 연결표를 넣을 수 없다", async () => {
  const lookupProducts = () => assert.fail("검색하면 안 된다");
  const base = { ENABLE_B2B_HTTP_CART: "true", BOFEEL_LOGIN_ID: "x", BOFEEL_LOGIN_PASSWORD: "y" };
  const off = await prepareHttpJob(job(), { env: tempEnv(base), lookupProducts, lookupPostcodes: async () => [], runVendor: () => assert.fail("보류 상품") });
  assert.equal(off.details[0].reason, "상품 연결표와 정확히 일치하는 품명·모델이 없습니다.");
  await prepareHttpJob(job([row({ productName: "안전손잡이 BFSH10", quantity: 1 })]), { env: tempEnv({ ...base, ENABLE_BOFEEL_CATALOG_SEARCH: "true" }),
    lookupProducts, lookupPostcodes: async () => [], runVendor: async () => ({ details: [] }) });
  // Firebase 작업 데이터에 연결표를 심어도 계획은 그것을 쓰지 않는다.
  const forged = job([row()], { catalogSearch: { entries: [entry()], notes: {} } });
  assert.equal(planOrders(forged).rows[0].status, "HOLD");
  assert.equal(await lookupBofeelProducts(["x"], { env: base, execute: () => assert.fail("꺼져 있으면 실행 금지") }), null);
  assert.equal(catalog.bofeel.some(item => item.goodsNo === "1000009999"), false, "기본 연결표는 바뀌지 않는다");
});

test("검색 프로세스는 계정을 자식 환경에만 넘기고 품명 목록만 입력으로 보낸다", async () => {
  const env = { ENABLE_B2B_HTTP_CART: "true", ENABLE_BOFEEL_CATALOG_SEARCH: "true", BOFEEL_LOGIN_ID: "id-value", BOFEEL_LOGIN_PASSWORD: "pw-value",
    FIREBASE_DATABASE_URL: "https://example.invalid", FINAL_SUBMISSION_APPROVAL_KEY: "k".repeat(20), PATH: "p" };
  let captured;
  const results = await lookupBofeelProducts(["모의 품명 NEO-1"], { env, execute: (command, args, options, callback) => {
    captured = { args, env: options.env };
    return { stdin: { on() {}, end(value) { captured.input = value; callback(null, JSON.stringify({ enabled: true, results: [{ query: "모의 품명 NEO-1", hold: "x", candidates: [] }] })); } } };
  } });
  assert.equal(results.length, 1);
  assert.equal(captured.env.BOFEEL_LOGIN_ID, "id-value");
  assert.equal(captured.env.FIREBASE_DATABASE_URL, undefined);
  assert.equal(captured.env.FINAL_SUBMISSION_APPROVAL_KEY, undefined);
  assert.deepEqual(JSON.parse(captured.input), ["모의 품명 NEO-1"]);
  assert.equal(applySearchResults(["a"], null, tempEnv()).notes.a.includes("검색을 하지 못했습니다"), true);
});

test("보필 검색은 이로움 행·SPORTY 보충·이로움 취급 중단·보필 SLT-10과 서로 섞이지 않는다 (12-29)", async () => {
  const env = tempEnv({ ENABLE_B2B_HTTP_CART: "true", ENABLE_EROUM_HTTP_PREPARE: "true", ENABLE_BOFEEL_CATALOG_SEARCH: "true", BOFEEL_LOGIN_ID: "x", BOFEEL_LOGIN_PASSWORD: "y" });
  // 이로움 작업은 연결표 없음·취급 중단 행이 있어도 보필몰 검색으로 넘기지 않는다.
  const eroumRows = [row({ sourceSystem: "이로움", productName: "성인용보행기 SPORTY", quantity: 1 }),
    row({ lineNo: 2, sourceSystem: "이로움", productName: "성인용보행기 SLT-10 / 블랙", quantity: 1, address: "시험로 2" }),
    row({ lineNo: 3, sourceSystem: "이로움", productName: "미끄럼방지양말 NEO-1 (회색)", quantity: 1, address: "시험로 3" })];
  const prepared = await prepareHttpJob(job(eroumRows, { sourceSystem: "이로움" }), { env, lookupProducts: () => assert.fail("이로움 행은 보필몰 검색 대상이 아니다"),
    lookupPostcodes: async () => [], runVendor: async () => ({ details: [], reason: "시험 중단" }) });
  assert.ok(prepared);
  // 검색 확장 항목은 허용된 칸만 남기므로 색상 보충·옵션 별칭·보류 표시를 들여올 수 없다.
  const forged = usableEntries([entry({ unspecifiedOption: { name: "회색 / 1개 ~ 9개", note: "위조" }, optionAliases: { 적색: "회색" } })]);
  assert.equal(forged.length, 1);
  assert.equal("unspecifiedOption" in forged[0] || "optionAliases" in forged[0] || "holdReason" in forged[0], false);
  const search = { entries: forged, notes: {} };
  assert.equal(mapProduct("bofeel", { productName: "NEO-1", quantity: 3 }, search).optionDefaulted, undefined);
  assert.equal(mapProduct("bofeel", { productName: "NEO-1", option: "적색", quantity: 3 }, search).status, "HOLD");
  // 보필 발주서의 SLT-10은 검색 확장이 있어도 기본 연결표로 보필몰 주문(12-21)이고, 이로움 SLT-10은 취급 중단 HOLD다.
  const slt = mapProduct("bofeel", { productName: "성인용보행기 SLT-10 / 블랙", quantity: 1 }, search);
  assert.deepEqual([slt.status, slt.productId], ["READY", "1000000574"]);
  assert.equal(usableEntries([entry({ names: ["성인용보행기 SLT-10"], goodsNo: "1000009997", options: [{ name: "블랙", optionSno: "90020" }] })]).length, 0);
  assert.equal(mapProduct("eroum", { productName: "성인용보행기 SLT-10 / 블랙", quantity: 1 }, search).reason, "이로움 취급 중단 상품");
  // SPORTY 보충은 이로움 연결표에서만 일어나고 검색 인자와 무관하다.
  assert.equal(mapProduct("eroum", { productName: "성인용보행기 SPORTY", quantity: 1 }, search).optionDefaulted, true);
  assert.equal(catalog.bofeel.some(item => item.unspecifiedOption || item.discontinued), false);
});

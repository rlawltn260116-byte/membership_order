// 12-29 연결표에 없는 이로움 상품의 읽기 전용 검색 결과를 계획·저장·화면 사유에 반영하는 규칙. 사이트 요청 없음(가짜 검색기).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planOrders, mapProduct, withCatalogSearch, withEroumCatalogSearch, catalog } from "./b2b-orders.mjs";
import { prepareHttpJob, runQueueVendor } from "./b2b-queue.mjs";
import { saveDiscovered, loadDiscovered, discoveredCatalogPath, usableEntries } from "./b2b-catalog-search.mjs";
import { modelTokens, eroumPreSearchHold, usableEroumEntries, loadEroumDiscovered, saveEroumDiscovered, applyEroumSearchResults,
  lookupEroumProducts, eroumSearchTargets, eroumSearchEnabled } from "./eroum-catalog-search.mjs";

const cases = JSON.parse(readFileSync(new URL("./test_helpers/eroum-catalog-cases.json", import.meta.url), "utf8"));
const found = (changes = {}) => ({ ...cases.entries[0].entry, ...changes });
const switches = { ENABLE_B2B_HTTP_CART: "true", ENABLE_EROUM_HTTP_PREPARE: "true", ENABLE_EROUM_CATALOG_SEARCH: "true", EROUM_LOGIN_ID: "mock-id", EROUM_LOGIN_PASSWORD: "mock-password" };
const tempEnv = (extra = {}) => ({ B2B_DISCOVERED_CATALOG: join(mkdtempSync(join(tmpdir(), "eroum-search-")), "found.json"), ...switches, ...extra });
const row = (changes = {}) => ({ lineNo: 1, sourceSheet: "발주", sourceSystem: "이로움", orderId: "", productName: "모의분류 XQ-9001 / 블루", quantity: 2,
  recipientName: "시험", recipientPhone: "010-0000-0000", zipcode: "04524", address: "시험로 1", addressDetail: "1층", memo: "", status: "READY", ...changes });
const job = (rows = [row()], extra = {}) => ({ id: "시험작업", filename: "20261229_직배 발주서.xlsx", selectedSheet: "발주",
  sourceWorkbook: { filename: "20261229_직배 발주서.xlsx", sheets: [{ name: "발주", state: "visible" }] }, sourceSystem: "이로움", executionMode: "PREPARE", rows, ...extra });
// 합성 품명은 공급가격표에 없어 발주처가 정해지지 않는다. 검색 대상(이로움 확정) 시험에는 공급가격표에서 이로움인 품명을 쓴다.
const thkName = "미끄럼방지양말 YH-202(여성/겨울용)";

test("모델 표기·검색 전 보류 규칙이 Python과 같은 사례에서 같다", () => {
  for (const item of cases.names) {
    assert.deepEqual(modelTokens(item.name), item.tokens, item.name);
    const hold = eroumPreSearchHold(item.name);
    if (item.hold === null) assert.equal(hold, null, item.name);
    else assert.ok(hold?.startsWith(item.hold), `${item.name}: ${hold}`);
  }
});

test("저장 항목 검증이 Python과 같은 사례에서 같고 상품별 보충·별칭·보류 표시를 들여오지 않는다", () => {
  const usable = usableEroumEntries(cases.entries.map(item => item.entry));
  assert.deepEqual(usable.map(entry => entry.it_id), cases.entries.filter(item => item.ok).map(item => item.entry.it_id));
  for (const item of cases.entries.filter(item => !item.ok)) assert.deepEqual(usableEroumEntries([cases.entries[0].entry, item.entry]).slice(1), [], item.why);
  for (const entry of usable) for (const key of ["unspecifiedOption", "optionAliases", "holdReason", "discontinued", "supplierSignal"]) assert.equal(key in entry, false);
});

test("검색으로 찾은 이로움 항목은 품명·옵션 열이 사이트 옵션과 글자 그대로 같을 때만 READY다", () => {
  const search = { entries: usableEroumEntries([found()]), notes: {} };
  const ready = mapProduct("eroum", { productName: "모의분류 XQ-9001 / 블루", quantity: 1 }, search);
  assert.deepEqual([ready.status, ready.productId, ready.optionId, ready.model], ["READY", "PRO2099010100001", "블루", "XQ-9001"]);
  assert.equal(mapProduct("eroum", { productName: "XQ-9001", option: "그린", quantity: 1 }, search).optionId, "그린");
  assert.equal(mapProduct("eroum", { productName: "모의분류 XQ-9001(그린)", quantity: 1 }, search).optionId, "그린");
  const other = mapProduct("eroum", { productName: "모의분류 XQ-9001 / 파랑", quantity: 1 }, search);
  assert.deepEqual([other.status, other.reason], ["HOLD", "확인된 사이트 옵션 식별자가 없습니다. 사이트 옵션: 블루, 그린"]);
  const none = mapProduct("eroum", { productName: "모의분류 XQ-9001", quantity: 1 }, search);
  assert.equal(none.reason, "색상 미기재 또는 품명의 색상이 사이트 옵션(블루, 그린)과 다름: 사람 검수 필요");
  assert.equal(none.optionDefaulted, undefined, "유일 색상 보충은 연결표의 SPORTY에만");
  // 검색 인자가 없으면 기존과 같다. 보필 검색 결과(보필 심볼)는 이로움 행에 쓰이지 않는다.
  assert.equal(mapProduct("eroum", { productName: "모의분류 XQ-9001 / 블루", quantity: 1 }).reason, "상품 연결표와 정확히 일치하는 품명·모델이 없습니다.");
  const bofeelOnly = withCatalogSearch(job(), { entries: usableEroumEntries([found()]), notes: {} });
  assert.equal(planOrders(bofeelOnly).rows[0].mapping.status, "HOLD");
  const plan = planOrders(withEroumCatalogSearch(job(), search));
  // 합성 품명은 발주처가 정해지지 않아 행은 보류지만, 상품 연결 자체는 검색 항목으로 이뤄진다.
  assert.deepEqual([plan.rows[0].mapping.status, plan.rows[0].mapping.optionId], ["READY", "블루"]);
});

test("기본 연결표가 우선한다: 취급 중단·보장구·SPORTY 보충·SS 별칭은 검색 결과로 바뀌지 않는다", () => {
  const forged = usableEroumEntries([
    found({ model: "XQ-9101", it_id: "PRO2099010101101", names: ["성인용보행기 SLT-10"], options: [{ name: "블랙", io_id: "블랙" }] }),
    found({ model: "XQ-9102", it_id: "PRO2099010101102", names: ["[보장구] CD-07"], options: [{ name: "", io_id: "" }] }),
    found({ model: "SPORTY1", it_id: "PRO2026012900001", names: ["SPORTY1"], options: [{ name: "블루", io_id: "블루" }] }),
    // 독립 검토 재현: 기본 연결표 상품의 다른 표기(DYJ03)를 품명으로 넣은 위조 항목.
    { model: "XQ-9999", it_id: "PRO2099010100999", names: ["자세변환용구 DYJ03"], options: [{ name: "", io_id: "" }] },
  ]);
  assert.equal(mapProduct("eroum", { productName: "자세변환용구 DYJ03", quantity: 1 }, { entries: forged, notes: {} }).status, "HOLD");
  assert.deepEqual(forged, []);
  const search = { entries: usableEroumEntries([found()]), notes: { "성인용보행기 SLT-10 / 블랙": "위조 사유" } };
  assert.equal(mapProduct("eroum", { productName: "성인용보행기 SLT-10 / 블랙", quantity: 1 }, search).reason, "이로움 취급 중단 상품");
  assert.equal(mapProduct("eroum", { productName: "성인용보행기 SPORTY", quantity: 1 }, search).optionDefaulted, true);
  assert.equal(mapProduct("eroum", { productName: "지팡이 SS / 회색", quantity: 1 }, search).optionId, "다크그레이");
  assert.equal(mapProduct("eroum", { productName: "욕창예방방석 CD-07 / 보장구", quantity: 1 }, search).status, "HOLD");
  assert.equal(catalog.eroum.some(item => item.it_id === "PRO2099010100001"), false, "기본 연결표는 바뀌지 않는다");
});

test("저장 파일은 업체별 키로 나뉘고 이로움·보필 저장이 서로의 항목을 지우지 않는다", () => {
  const env = tempEnv();
  const bofeelEntry = { model: "NEO-1", goodsNo: "1000009999", names: ["NEO-1", "미끄럼방지양말 NEO-1 (회색)"], optionLabel: "옵션",
    options: [{ name: "회색 / 1개 ~ 9개", optionSno: "90001" }] };
  saveDiscovered([bofeelEntry], env, () => "2026-12-29T00:00:00Z");
  saveEroumDiscovered([found()], env, () => "2026-12-29T01:00:00Z");
  let file = JSON.parse(readFileSync(discoveredCatalogPath(env), "utf8"));
  assert.deepEqual([file.bofeel.length, file.eroum.length], [1, 1]);
  assert.match(file.eroum[0].discovered.source, /이로움 읽기 전용 검색/);
  saveDiscovered([{ ...bofeelEntry, options: [{ name: "회색", optionSno: "90001" }] }], env);
  file = JSON.parse(readFileSync(discoveredCatalogPath(env), "utf8"));
  assert.equal(file.eroum[0].it_id, "PRO2099010100001", "보필 저장이 이로움 항목을 보존한다");
  // 같은 상품번호는 새 결과로 바꾼다.
  saveEroumDiscovered([found({ options: [{ name: "블루", io_id: "블루" }] })], env);
  assert.deepEqual(loadEroumDiscovered(env)[0].options, [{ name: "블루", io_id: "블루" }]);
  assert.equal(loadDiscovered(env)[0].goodsNo, "1000009999");
  const text = readFileSync(discoveredCatalogPath(env), "utf8");
  assert.doesNotMatch(text, /recipient|phone|address|password|cookie|mock-id/i);
  // 스위치를 끄면 저장된 이로움 확장도 쓰지 않는다(보필은 그대로).
  assert.deepEqual(loadEroumDiscovered({ ...env, ENABLE_EROUM_CATALOG_SEARCH: "false" }), []);
  assert.equal(loadDiscovered({ ...env, ENABLE_EROUM_CATALOG_SEARCH: "false" }).length, 1);
  writeFileSync(discoveredCatalogPath(env), "{깨진");
  assert.deepEqual(loadEroumDiscovered(env), []);
});

test("검색 대상은 발주처가 이로움으로 확정된 연결표 밖 품명뿐이고 보장구·모델 없음은 사이트에 묻지 않는다", async () => {
  const env = tempEnv();
  const rows = [row({ productName: thkName }), row({ lineNo: 2, productName: "자세변환용구 DYJ-03", address: "시험로 2" }),
    row({ lineNo: 3, productName: "미끄럼방지양말 위풋 자석 덧신 양면(검정,M)", address: "시험로 3" }),
    row({ lineNo: 4, productName: "모의분류 XQ-9001 / 블루", address: "시험로 4" }),
    row({ lineNo: 5, productName: "성인용보행기 E:CHA(이차) / 실버", address: "시험로 5" }),
    row({ lineNo: 6, productName: thkName, address: "시험로 6", status: "HOLD", reason: "화면 보류" })];
  assert.deepEqual(eroumSearchTargets(job(rows)), [thkName, "미끄럼방지양말 위풋 자석 덧신 양면(검정,M)"]);
  const calls = [];
  const lookup = async (names, options) => { calls.push({ names, env: options.env === env }); return names.map(query => ({ query, hold: "모의 보류", candidates: ["YH-202(PRO2021022500313)"] })); };
  const result = await prepareHttpJob(job(rows.slice(0, 3)), { env, lookupEroumProducts: lookup, lookupPostcodes: async () => [],
    runVendor: async () => ({ details: [], reason: "시험 중단" }) });
  assert.deepEqual(calls, [{ names: [thkName], env: true }], "모델 없는 품명은 보내지 않고 고객정보도 보내지 않는다");
  const byLine = Object.fromEntries(result.details.map(detail => [detail.lineNo, detail.reason]));
  assert.match(byLine[1], /상품 연결표와 정확히 일치하는 품명·모델이 없습니다\. 이로움 검색: 모의 보류 찾은 후보: YH-202\(PRO2021022500313\)\./);
  assert.match(byLine[3], /이로움 검색: 품명에 모델 표기가 없어 이로움 검색을 하지 않았습니다\./);
  assert.equal(existsSync(discoveredCatalogPath(env)), false, "찾지 못했으면 파일을 만들지 않는다");
  // 모두 검색 전 보류면 검색기(로그인)를 부르지 않는다.
  await prepareHttpJob(job([rows[2]]), { env, lookupEroumProducts: () => assert.fail("로그인 금지"), lookupPostcodes: async () => [], runVendor: async () => ({ details: [] }) });
});

test("검색으로 찾으면 저장하고 READY 계획을 실행기에 넘기며 Python에는 저장 파일을 알려 같은 규칙으로 다시 검증하게 한다", async () => {
  const env = tempEnv();
  const entry = found({ model: "YH-202", it_id: "PRO2099010100031", siteName: "YH-202", names: ["YH-202", "미끄럼방지양말 YH-202"], options: [{ name: "여성/겨울용", io_id: "여성/겨울용" }], optionLabel: "종류" });
  let seen;
  const result = await prepareHttpJob(job([row({ productName: thkName })]), { env, lookupPostcodes: async () => [],
    lookupEroumProducts: async names => names.map(query => ({ query, entry, candidates: ["YH-202(PRO2099010100031)"] })),
    runVendor: async (vendor, groups) => { seen = { vendor, groups }; return { details: [], reason: "시험 중단" }; } });
  assert.equal(seen.vendor, "eroum");
  assert.deepEqual([seen.groups[0].rows[0].mapping.productId, seen.groups[0].rows[0].mapping.optionId], ["PRO2099010100031", "여성/겨울용"]);
  assert.equal(result.canSubmit, false, "이로움은 준비만, 제출 잠금 유지");
  assert.equal(JSON.parse(readFileSync(discoveredCatalogPath(env), "utf8")).eroum[0].it_id, "PRO2099010100031");
  // 다음 작업은 검색 없이 저장 항목을 쓴다.
  let again;
  await prepareHttpJob(job([row({ productName: thkName })]), { env, lookupPostcodes: async () => [], lookupEroumProducts: () => assert.fail("저장 항목이 있으면 다시 찾지 않는다"),
    runVendor: async (vendor, groups) => { again = groups; return { details: [] }; } });
  assert.equal(again[0].rows[0].mapping.productId, "PRO2099010100031");
  // 실행기 자식 환경: 스위치가 켜졌을 때만 저장 파일 경로와 스위치를 넘긴다.
  const envs = [];
  const spawn = (_, __, options) => {
    envs.push(options.env);
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = new Writable({ write(chunk, _, done) { done(); setImmediate(() => { child.stdout.write(JSON.stringify({ event: "prepared", details: [], reason: "시험" }) + "\n"); child.emit("close", 0); }); } });
    return child;
  };
  await runQueueVendor("eroum", [{ rows: [{ lineNo: 1 }] }], { env, spawn });
  await runQueueVendor("eroum", [{ rows: [{ lineNo: 1 }] }], { env: { ...env, ENABLE_EROUM_CATALOG_SEARCH: "false" }, spawn });
  assert.equal(envs[0].B2B_DISCOVERED_CATALOG, env.B2B_DISCOVERED_CATALOG);
  assert.equal(envs[0].ENABLE_EROUM_CATALOG_SEARCH, "true");
  assert.equal(envs[1].B2B_DISCOVERED_CATALOG, undefined);
  assert.equal(envs[1].ENABLE_EROUM_CATALOG_SEARCH, undefined);
});

test("스위치·준비 설정·실행 단계가 맞지 않으면 검색하지 않고 작업 데이터로 연결표를 넣을 수 없다", async () => {
  const lookup = () => assert.fail("검색하면 안 된다");
  for (const env of [tempEnv({ ENABLE_EROUM_CATALOG_SEARCH: "false" }), tempEnv({ ENABLE_EROUM_CATALOG_SEARCH: "TRUE" }), tempEnv({ ENABLE_B2B_HTTP_CART: "false" })]) {
    assert.equal(eroumSearchEnabled(env), false);
    const result = await prepareHttpJob(job([row({ productName: thkName })]), { env, lookupEroumProducts: lookup, lookupPostcodes: async () => [], runVendor: async () => ({ details: [] }) });
    assert.equal(result.details[0].reason?.includes("이로움 검색"), false);
  }
  const off = await prepareHttpJob(job([row({ productName: thkName })]), { env: tempEnv({ ENABLE_EROUM_HTTP_PREPARE: "false" }), lookupEroumProducts: lookup, lookupPostcodes: async () => [], runVendor: async () => ({ details: [] }) });
  assert.match(off.details[0].reason, /^상품 연결표와 정확히 일치하는 품명·모델이 없습니다\.$/);
  await prepareHttpJob(job([row({ productName: thkName })], { executionMode: "SUBMIT" }), { env: tempEnv(), lookupEroumProducts: lookup, lookupPostcodes: async () => [], runVendor: async () => ({ details: [] }) });
  await prepareHttpJob(job([row({ productName: thkName }), row({ lineNo: 2, productName: "지팡이 BS 부품", address: "시험로 2" })]), { env: tempEnv(), lookupEroumProducts: lookup, lookupPostcodes: async () => [], runVendor: async () => ({ details: [] }) });
  // Firebase 작업 데이터(JSON)에 연결표·사유를 심어도 계획은 쓰지 않는다. 심볼로 붙인 검색 결과는 직렬화되지 않는다.
  const forged = job([row()], { eroumCatalogSearch: { entries: [found()], notes: {} }, catalogSearch: { entries: [found()] }, discovered: [found()] });
  assert.equal(planOrders(forged).rows[0].mapping.status, "HOLD");
  const attached = withEroumCatalogSearch(job(), { entries: usableEroumEntries([found()]), notes: {} });
  assert.equal(planOrders(attached).rows[0].mapping.status, "READY");
  assert.equal(planOrders(JSON.parse(JSON.stringify(attached))).rows[0].mapping.status, "HOLD");
  assert.equal(planOrders(structuredClone(attached)).rows[0].mapping.status, "HOLD");
});

test("두 검색 결과를 차례로 붙여도 서로 잃지 않는다", () => {
  const bofeelSearch = { entries: usableEntries([{ model: "NEO-1", goodsNo: "1000009999", names: ["NEO-1"], options: [{ name: "", optionSno: "90001" }] }]), notes: {} };
  const eroumSearch = { entries: usableEroumEntries([found()]), notes: {} };
  const both = withCatalogSearch(withEroumCatalogSearch(job([row(), row({ lineNo: 2, sourceSystem: "보필", productName: "NEO-1", address: "시험로 2" })], { sourceSystem: "" }), eroumSearch), bofeelSearch);
  const reversed = withEroumCatalogSearch(withCatalogSearch(both, bofeelSearch), eroumSearch);
  for (const value of [both, reversed]) {
    const rows = planOrders(value).rows;
    assert.deepEqual(rows.map(item => item.mapping.status), ["READY", "READY"]);
  }
});

test("검색 프로세스: 계정은 자식 환경에만, 품명만 입력으로, 로그인 거절이면 같은 실행의 다음 로그인을 막고 감시기에 알린다", async () => {
  const env = { ...switches, FIREBASE_DATABASE_URL: "https://example.invalid", FINAL_SUBMISSION_APPROVAL_KEY: "k".repeat(20), BOFEEL_LOGIN_PASSWORD: "bofeel-pw",
    B2B_SUBMISSION_LEDGER_KEY: "l".repeat(40), PATH: "p", LOCAL_LOGIN_GUARD_FILE: "guard.json" };
  let captured;
  const execute = output => (command, args, options, callback) => {
    captured = { args, env: options.env };
    return { stdin: { on() {}, end(value) { captured.input = value; callback(output.error ?? null, output.stdout); } } };
  };
  const results = await lookupEroumProducts(["모의분류 XQ-9001"], { env, execute: execute({ stdout: JSON.stringify({ enabled: true, results: [{ query: "모의분류 XQ-9001", hold: "x", candidates: [] }] }) }) });
  assert.equal(results.length, 1);
  assert.match(captured.args.at(-1), /eroum_catalog_search\.py$/);
  assert.equal(captured.env.EROUM_LOGIN_ID, "mock-id");
  assert.equal(captured.env.LOCAL_LOGIN_GUARD_FILE, "guard.json");
  for (const key of ["FIREBASE_DATABASE_URL", "FINAL_SUBMISSION_APPROVAL_KEY", "BOFEEL_LOGIN_PASSWORD", "B2B_SUBMISSION_LEDGER_KEY"]) assert.equal(captured.env[key], undefined, key);
  assert.deepEqual(JSON.parse(captured.input), ["모의분류 XQ-9001"]);
  // 로그인 거절: 결과 없음, 같은 실행의 준비 로그인을 막고 감시기에 정지를 알린다.
  const notices = [];
  const stopped = { ...env };
  assert.equal(await lookupEroumProducts(["모의분류 XQ-9001"], { env: stopped, notify: message => notices.push(message),
    execute: execute({ error: new Error("exit 1"), stdout: JSON.stringify({ enabled: true, results: [], loginStop: true, loginStopReason: "server_rejected" }) }) }), null);
  assert.equal(stopped.LOCAL_LOGIN_BLOCKED, "true");
  assert.deepEqual(notices, [{ type: "LOGIN_STOP", reason: "server_rejected" }]);
  const queued = await runQueueVendor("eroum", [{ rows: [{ lineNo: 1 }] }], { env: stopped, spawn: () => assert.fail("정지 뒤 준비 로그인 금지") });
  assert.match(queued.reason, /로그인 확인이 필요/);
  // 일반 실패는 정지하지 않고 결과 없음(사유: 검색을 하지 못했습니다).
  const plain = { ...env };
  assert.equal(await lookupEroumProducts(["모의분류 XQ-9001"], { env: plain, notify: () => assert.fail("정지 알림 금지"),
    execute: execute({ error: new Error("exit 1"), stdout: JSON.stringify({ enabled: true, results: [], loginStop: false }) }) }), null);
  assert.equal(plain.LOCAL_LOGIN_BLOCKED, undefined);
  // 시간 초과·강제 종료처럼 마지막 JSON 없이 끝나면 로그인 요청 뒤였는지 알 수 없어 정지(uncertain)로 본다(독립 검토 지적).
  for (const stdout of ["", "{깨진", JSON.stringify({ enabled: true })]) {
    const killed = { ...env }, seen = [];
    const timeout = Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" });
    assert.equal(await lookupEroumProducts(["모의분류 XQ-9001"], { env: killed, notify: message => seen.push(message), execute: execute({ error: timeout, stdout }) }), null);
    assert.equal(killed.LOCAL_LOGIN_BLOCKED, "true", stdout);
    assert.deepEqual(seen, [{ type: "LOGIN_STOP", reason: "uncertain" }]);
  }
  // Python을 시작하지 못한 경우(ENOENT)는 로그인 전이 확실해 정지하지 않는다.
  const missing = { ...env };
  assert.equal(await lookupEroumProducts(["모의분류 XQ-9001"], { env: missing, notify: () => assert.fail("정지 알림 금지"),
    execute: execute({ error: Object.assign(new Error("spawn"), { code: "ENOENT" }), stdout: "" }) }), null);
  assert.equal(missing.LOCAL_LOGIN_BLOCKED, undefined);
  // 꺼짐·로그인 값 없음·정지 상태면 프로세스를 만들지 않는다.
  for (const blocked of [{ ...env, ENABLE_EROUM_CATALOG_SEARCH: "false" }, { ...env, EROUM_LOGIN_PASSWORD: "" }, { ...env, LOCAL_LOGIN_BLOCKED: "true" }]) {
    assert.equal(await lookupEroumProducts(["x"], { env: blocked, execute: () => assert.fail("실행 금지") }), null);
  }
  assert.match(applyEroumSearchResults(["a"], null, tempEnv()).notes.a, /이로움 검색을 하지 못했습니다/);
});

test("검색 결과의 형식 검증 실패 항목은 연결하지 않고 사유를 남긴다", () => {
  const env = tempEnv();
  const name = "모의분류 XQ-9001 / 블루";
  const search = applyEroumSearchResults([name], [{ query: name, entry: found({ holdReason: "위조" }), candidates: ["XQ-9001(PRO2099010100001)"] }], env);
  assert.deepEqual(search.entries, []);
  assert.match(search.notes[name], /연결표 형식 검증을 통과하지 못해 연결하지 않았습니다\. 찾은 후보: XQ-9001\(PRO2099010100001\)\./);
  assert.match(mapProduct("eroum", { productName: name, quantity: 1 }, search).reason, /이로움 검색: 이로움에서 상품을 찾았으나/);
});

import { analyzeDestination, centerOrderContext, RECIPIENT_MAX_LENGTH } from "./b2b-destination.mjs";
import { classifyOrderRow, isPartsOrder, PARTS_ORDER_LABEL } from "./order-classification.mjs";
export { splitDestination } from "./b2b-destination.mjs";
// 상품 연결·배송지별 준비 계획. 외부 요청과 고객정보 저장을 하지 않는다.
import { readFileSync } from "node:fs";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { submissionContent, approvalTimeStatus, groupApprovedAmount, approvedAmount, APPROVED_AMOUNT_MISSING } from "./order-approval.mjs";
import { workbookProblem } from "./workbook-policy.mjs";
import { ecountSubmissionBlock, isEcountJob } from "./ecount-guard.mjs";
import { resolveBofeelPostcode, resolveEroumPostcode, withoutRepeatedExtra } from "./bofeel-postcode.mjs";

export const catalog = JSON.parse(readFileSync(new URL("./data/b2b-product-map.json", import.meta.url), "utf8"));
export const EROUM_OPTION_UNVERIFIED_REASON = '옵션은 상세 화면에 표시되지 않아 확인하지 못함';
const norm = (v) => String(v ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
const tierPattern = /^(\d+)개\s*(?:[~-]\s*(\d+)개|이상)$/;
// 수량 구간은 사이트 옵션 순서에 따라 맨 뒤(색상 → 수량) 또는 맨 앞(수량 → 색상, KH-101)에 온다.
const tierPart = name => {
  const parts = name.split(" / ");
  return parts.length > 1 && tierPattern.test(parts[0]) ? parts[0] : tierPattern.test(parts.at(-1)) ? parts.at(-1) : undefined;
};
const optionChoice = name => {
  const parts = name.split(" / ");
  const tier = tierPart(name);
  if (tier === undefined) return name;
  return (parts.length > 1 && parts[0] === tier ? parts.slice(1) : parts.slice(0, -1)).join(" / ");
};
function quantityOption(item, choice, quantity) {
  return item.options.filter(option => {
    const tier = tierPart(option.name)?.match(tierPattern);
    return tier && optionChoice(option.name) === choice && Number.isSafeInteger(quantity) &&
      quantity >= Number(tier[1]) && (!tier[2] || quantity <= Number(tier[2]));
  });
}
const optionAliases = { bofeel: { BFMB20: { 블루: "파스텔블루", 브라운: "파스텔브라운" }, BOFEEL11: { 블루: "파스텔블루", 핑크: "파스텔핑크" }, BOFEEL9: { 블루: "파스텔블루", 핑크: "파스텔핑크" },
  // KH-101: 사이트 색상명이 `분홍색`처럼 `색`으로 끝난다(12-29 조회). 발주서의 `핑크`·`보라` 표기를 사이트 표기로 바꾼다.
  "KH-101": { 핑크: "분홍색", 분홍: "분홍색", 보라: "보라색", 베이지: "베이지색", 회색: "회색", 회: "회색" }, "동행(sk-130)": { 그린체크: "체크그린" } } };
// 연결표에 없는 보필 상품을 보필몰에서 읽기 전용으로 찾은 결과(12-29). 기본 연결표 뒤에 덧붙여 쓰며 기본 연결표가 항상 우선한다.
// 작업 데이터(Firebase)로는 들어올 수 없도록 직렬화되지 않는 심볼 속성으로만 붙인다. 호출부(prepareHttpJob)가 검증한 값만 넣는다.
const CATALOG_SEARCH = Symbol("bofeelCatalogSearch");
// 이로움 검색 결과(12-29)도 같은 방식으로 따로 붙인다. 한쪽을 붙일 때 다른 쪽 결과를 잃지 않게 옮겨 담는다.
const EROUM_CATALOG_SEARCH = Symbol("eroumCatalogSearch");
function attachSearch(job, symbol, search) {
  const copy = { ...job };
  for (const other of [CATALOG_SEARCH, EROUM_CATALOG_SEARCH]) if (other !== symbol && job?.[other]) Object.defineProperty(copy, other, { value: job[other], enumerable: false });
  if (search && (search.entries?.length || Object.keys(search.notes ?? {}).length)) Object.defineProperty(copy, symbol, { value: search, enumerable: false });
  return copy;
}
export function withCatalogSearch(job, search) {
  return attachSearch(job, CATALOG_SEARCH, search);
}
// 이로움 확장은 eroum-catalog-search.mjs가 형식·기본 연결표 중복을 검증한 항목만 넣는다.
export function withEroumCatalogSearch(job, search) {
  return attachSearch(job, EROUM_CATALOG_SEARCH, search);
}
const bofeelItems = search => [...(catalog.bofeel ?? []), ...(search?.entries ?? [])];
const eroumItems = search => [...(catalog.eroum ?? []), ...(search?.entries ?? [])];
export function vendorFor(value) {
  return ({ 이로움: "eroum", THK: "eroum", THKC: "eroum", eroum: "eroum", 보필: "bofeel", bofeel: "bofeel" })[norm(value)] ?? null;
}

// 제출 허용은 명시적인 업체 목록으로만 연다. 스위치와 승인은 별도로 검사한다.
export function httpSubmitAllowed(vendor, env = process.env) {
  return ['bofeel', 'eroum'].includes(vendor) && String(env.B2B_HTTP_SUBMIT_VENDORS ?? "").split(",").map(value => value.trim()).includes(vendor);
}

export function eroumPreparationJob(job, env = process.env) {
  if (env.ENABLE_EROUM_HTTP_PREPARE !== 'true' || !job || job.executionMode !== 'PREPARE' ||
      job.status === 'SUBMIT_QUEUED' || !Array.isArray(job.rows) || !job.rows.length ||
      job.rows.some(row => !row || typeof row !== 'object') || isPartsOrder(job)) return false;
  const source = norm(job.sourceSystem);
  return (!source || vendorFor(source) === 'eroum') && Array.isArray(job.rows) && job.rows.length > 0 &&
    job.rows.every(row => row && row.orderKind !== 'UNASSIGNED_PARTS' && vendorFor(norm(row.sourceSystem) ? row.sourceSystem : source) === 'eroum');
}

export function eroumSubmissionJob(job, env = process.env) {
  return env.ENABLE_B2B_HTTP_SUBMIT === 'true' && httpSubmitAllowed('eroum', env) &&
    (job?.executionMode === 'SUBMIT' || job?.status === 'SUBMIT_QUEUED') &&
    eroumPreparationJob({ ...job, executionMode: 'PREPARE', status: 'QUEUED' }, env);
}

export function runnableHttpJob(job, env = process.env) {
  // 이카운트 업체 작업은 이번 단계에서 어떤 준비·제출 경로로도 실행하지 않는다(보필·이로움 판별은 그대로).
  if (isEcountJob(job)) return false;
  return bofeelOnlyJob(job) || eroumPreparationJob(job, env) || eroumSubmissionJob(job, env);
}

export function usesHttp(job, env = process.env) {
  // 이로움은 항상 HTTP로만 간다. 꺼진 설정은 HTTP 경로에서 HOLD한다.
  if (vendorFor(job.sourceSystem) === 'eroum' || job.rows?.some(row => vendorFor(row.sourceSystem) === 'eroum')) return true;
  return vendorFor(job.sourceSystem) === "bofeel" ||
    Boolean(job.rows?.length && job.rows.every(row => vendorFor(row.sourceSystem) === "bofeel")) || eroumPreparationJob(job, env);
}

// 즉시실행기 요청 작업의 실행 경계: 작업 업체(비어 있으면 행이 상속)와 모든 행의 업체가 보필이고 부품 작업이 아니어야 한다.
// usesHttp는 작업 업체만 보필이어도 true라서 혼합 행을 막지 못하므로 요청 작업 선점에는 이 검사를 쓴다.
export function bofeelOnlyJob(job) {
  if (!job || isPartsOrder(job)) return false;
  const jobVendor = norm(job.sourceSystem) ? vendorFor(job.sourceSystem) : "bofeel";
  const rows = Array.isArray(job.rows) ? job.rows : [];
  return jobVendor === "bofeel" && rows.length > 0 &&
    rows.every(row => row && vendorFor(norm(row.sourceSystem) ? row.sourceSystem : job.sourceSystem) === "bofeel");
}

export function mapProduct(vendor, row, search) {
  const name = norm(row.productName ?? row["품명"]);
  const matches = [];
  for (const item of vendor === "bofeel" ? bofeelItems(search) : vendor === "eroum" ? eroumItems(search) : catalog[vendor] ?? []) {
    for (const alias of item.names) {
      if (name === alias) matches.push({ item, suffix: "" });
      else if (name.startsWith(alias + " / ")) matches.push({ item, suffix: name.slice(alias.length + 3) });
      else if (name.startsWith(alias + "(") && name.endsWith(")")) matches.push({ item, suffix: name.slice(alias.length + 1, -1) });
      else if (vendor === "bofeel" && (name.startsWith(alias + " ") || name.startsWith(alias + "/"))) matches.push({ item, suffix: name.slice(alias.length).replace(/^\s*\/?\s*/, "") });
    }
  }
  // 정확한 별칭이 맞으면 짧은 모델 별칭의 접두 일치는 제외한다.
  if (vendor === "bofeel" && matches.some(m => !m.suffix)) matches.splice(0, matches.length, ...matches.filter(m => !m.suffix));
  if (matches.length !== 1) {
    // 보필몰 검색으로 후보를 찾았지만 자동 연결하지 못한 경우 그 사유와 후보를 함께 보여 준다.
    const note = ["bofeel", "eroum"].includes(vendor) ? search?.notes?.[name] : undefined;
    return { status: "HOLD", reason: "상품 연결표와 정확히 일치하는 품명·모델이 없습니다." + (note ? ` ${vendor === "eroum" ? "이로움 검색" : "보필몰 검색"}: ${note}` : "") };
  }
  const { item, suffix: nameSuffix } = matches[0];
  // 품명 괄호 안에 색상이 있는 상품(`KH-101 (핑크, 여성용)`)은 연결표의 aliasOptions가 색상을 정한다.
  const aliasOption = Object.entries(item.aliasOptions ?? {}).find(([alias]) => name === alias)?.[1] ?? "";
  const suffix = nameSuffix || aliasOption;
  if (item.holdReason) return { status: "HOLD", model: item.model, productId: item.it_id ?? item.goodsNo,
    reason: item.holdReason, reviewNotes: [item.holdReason] };
  const explicit = norm(row.option);
  const colorAlias = value => optionAliases[vendor]?.[item.model]?.[value] ?? value;
  if (explicit && suffix && colorAlias(explicit) !== colorAlias(suffix)) return { status: "HOLD", reason: "품명의 옵션과 별도 옵션 열이 다릅니다." };
  let wanted = explicit || suffix;
  // 연결표 항목의 optionAliases는 사용자가 확인한 발주서 표기→사이트 옵션 대응이다(12-29: SS 회색→다크그레이, LC 와인→옵션 없는 와인 상품).
  wanted = (wanted && Object.hasOwn(item.optionAliases ?? {}, wanted) ? item.optionAliases[wanted] : undefined) ?? optionAliases[vendor]?.[item.model]?.[wanted] ?? wanted;
  if (vendor === "bofeel") wanted = optionChoice(wanted);
  // 수량 구간은 수량으로 계산하지만 색상 등 사람이 고르는 옵션은 채우지 않는다.
  // 사이트 구간 표기는 `1개 ~ 2개`·`1개-2개`(BOFEEL10)·`100개이상`(공백 없음)이 섞여 있다(12-08 조회).
  const quantityTier = /^\d+개\s*(?:[~-]\s*\d+개|이상)$/;
  const needsChoice = item.options.some(option => option.name.split(" / ").some(part => part && !quantityTier.test(part)));
  // 보필몰 검색으로 찾은 항목은 사람이 바로 고를 수 있게 사이트 옵션을 사유에 보인다(12-29).
  const siteChoices = item.discovered ? [...new Set(item.options.map(option => optionChoice(option.name)).filter(Boolean))].slice(0, 8).join(", ") : "";
  // 연결표에 사이트 유일 색상을 명시한 이로움 상품만(12-29 사용자 확정: SPORTY 오렌지) 미기재 색상을 채운다.
  // 준비 단계(Python)가 사이트 옵션이 그 하나뿐인지 다시 확인하며, 아니면 HOLD한다.
  const fallback = vendor === "eroum" && !wanted && needsChoice ? item.unspecifiedOption : null;
  const defaulted = Boolean(fallback?.name && fallback.note && item.options.length === 1 && item.options[0].name === fallback.name);
  if (defaulted) wanted = fallback.name;
  if (!wanted && needsChoice) {
    const note = item.discovered ? `${item.optionLabel || "옵션"} 미기재 또는 품명의 색상이 사이트 옵션(${siteChoices})과 다름: 사람 검수 필요`
      : `${item.optionLabel || "옵션"} 미기재: 사람 검수 필요`;
    return { status: "HOLD", model: item.model, productId: item.it_id ?? item.goodsNo, optionName: "", reason: note, reviewNotes: [note] };
  }
  const quantity = Number(row.quantity ?? row["주문수량"]);
  const options = item.options.filter((option) => {
    const part = tierPart(option.name);
    if (option.name === wanted && !part) return true;
    const tier = part?.match(/^(\d+)개\s*[~-]\s*(\d+)개$/);
    const infinite = part?.match(/^(\d+)개\s*이상$/);
    return (tier || infinite) && Number.isSafeInteger(quantity) && quantity >= Number((tier || infinite)[1]) && (!tier || quantity <= Number(tier[2])) &&
      optionChoice(option.name) === wanted;
  });
  if (options.length !== 1) return { status: "HOLD", model: item.model, productId: item.it_id ?? item.goodsNo, optionName: wanted,
    reason: "확인된 사이트 옵션 식별자가 없습니다." + (item.discovered ? ` 사이트 옵션: ${siteChoices}` : "") };
  return { status: "READY", model: item.model, productId: item.it_id ?? item.goodsNo,
    optionName: options[0].name, optionId: options[0].io_id ?? options[0].optionSno,
    ...(defaulted ? { optionDefaulted: true, reviewNotes: [fallback.note] } : {}) };
}


export function normalizeRow(row, job, index) {
  const classification = classifyOrderRow({ ...row, orderKind: job.orderKind ?? row.orderKind });
  const context = { filename: row.sourceFile ?? job.filename ?? job.sourceFile, memo: row.memo ?? row["비고(내역)"] };
  const center = centerOrderContext(context);
  const vendor = vendorFor(row.sourceSystem || job.sourceSystem);
  // 구매 주문발주 양식은 납품처 칸이 수취인 이름뿐이고 주소·우편번호가 따로 저장된다(12-08).
  // 이때 납품처를 "주소 / 이름"으로 다시 나누지 않고 구조화된 값을 그대로 쓴다.
  const structuredDestination = row.destination !== undefined && norm(row.recipientName) && norm(row.address) &&
    norm(row.destination) === norm(row.recipientName);
  const destination = structuredDestination ? undefined : (row.destination ?? row["납품처"]);
  const analysis = destination !== undefined ? analyzeDestination(destination, vendor, context) : null;
  const parsed = analysis?.status === "READY" ? analysis : null;
  const name = norm(row.recipientName || parsed?.name || (!destination && center.centerName));
  const originalAddress = norm(row.address || parsed?.address);
  let address = originalAddress;
  const phone = norm(row.recipientPhone ?? row["납품처전화번호"]).replace(/[\s-]/g, "");
  let detail = norm(row.addressDetail), postcode = norm(row.zipcode);
  let postcodeReason = "", searchedAddress = false, postcodeDecision = /^\d{5}$/.test(postcode) ? "입력 우편번호 형식 확인" : "우편번호 미확정";
  // 이로움도 PREPARE에서 저장한 보필몰 우편번호 검색 근거로 같은 엄격 규칙을 적용한다(12-29). 제출 단계는 다시 조회하지 않는다.
  if ((vendor === "bofeel" || vendor === "eroum") && row.postcodeSearchResponse !== undefined) {
    const resolved = (vendor === "eroum" ? resolveEroumPostcode : resolveBofeelPostcode)(originalAddress, row.postcodeSearchResponse);
    postcodeDecision = resolved.decision === "USE" ? `우편번호 확정: ${resolved.postcode}` : resolved.reason;
    if (resolved.decision === "HOLD") postcodeReason = resolved.reason;
    else if (postcode && postcode !== resolved.postcode) postcodeDecision = postcodeReason = "우편번호 보류: 입력한 우편번호와 검색 결과가 다릅니다.";
    else {
      address = resolved.roadAddress;
      detail = [resolved.detail, detail].filter(Boolean).join(" ");
      postcode = resolved.postcode;
      searchedAddress = true;
    }
  }
  // 보필 주문서는 나머지 주소가 필수다(12-15 사이트 거절 "필수항목: 나머지 주소"). 전체 주소는 그대로 두고 빈 칸만 "-"로 채운다.
  // 중복 방지 키는 줄이기 전 값으로 만들어 이미 주문한 발주서를 다시 올려도 같은 행으로 알아본다.
  // 이로움 키는 검색 결과와 무관한 발주서 원문 주소·상세주소로 만든다. 우편번호 자동 조회 전(직접 입력 우편번호) 키와 같다.
  const keyDetail = vendor === "bofeel" && !detail ? "-" : vendor === "eroum" ? norm(row.addressDetail) : detail;
  const keyAddress = vendor === "eroum" ? originalAddress : address;
  if (vendor === "bofeel") detail = withoutRepeatedExtra(address, detail) || "-";
  // 이로움 나머지 주소(od_b_addr2)는 필수가 아니므로 비어 있으면 그대로 둔다. 주소 괄호와 같은 동·건물명만 뺀다.
  if (vendor === "eroum" && searchedAddress) detail = withoutRepeatedExtra(address, detail);
  const lineNo = row.lineNo ?? index + 1;
  const sourceLineNo = row.centerQueueId ? row.sourceLineNo : lineNo;
  const quantity = String(row.quantity ?? row["주문수량"] ?? "").trim();
  const orderId = norm(row.orderId ?? row["주문번호"]);
  let reason = "";
  if (!Number.isSafeInteger(lineNo) || lineNo < 1) reason = "원본 행 번호가 올바른 양의 정수가 아닙니다.";
  else if (!vendor) reason = "지원하지 않는 업체입니다.";
  else if (row.status && row.status !== "READY") reason = row.reason || "운영 페이지 검증에서 보류된 행입니다.";
  else if (analysis && !parsed) reason = analysis.reason;
  else if (destination && ((row.recipientName && parsed.name !== name) || (row.address && parsed.address !== originalAddress))) reason = "납품처와 구조화된 배송지가 모호하거나 서로 다릅니다.";
  else if ((!name && !center.centerOrder) || !address || !/^\d{9,11}$/.test(phone)) reason = "수취인·주소·연락처가 불명확합니다.";
  else if (!/^\d{5}$/.test(postcode)) reason = "검증된 우편번호를 입력해야 합니다. 원본 주소에서 추측하지 않습니다.";
  else if (!/^[1-9]\d*$/.test(quantity) || !Number.isSafeInteger(Number(quantity))) reason = "수량은 양의 정수여야 합니다.";
  const mapped = mapProduct(vendor, row, job[vendor === "eroum" ? EROUM_CATALOG_SEARCH : CATALOG_SEARCH]);
  if (mapped.status === "HOLD") reason = [reason, mapped.reason].filter(Boolean).join("; ");
  if (postcodeReason) reason = [reason, postcodeReason].filter(Boolean).join("; ");
  if (!name) reason = [center.centerOrder ? center.centerNameReason : "수취인 없음", reason].filter(Boolean).join("; ");
  if (RECIPIENT_MAX_LENGTH[vendor] && name.length > RECIPIENT_MAX_LENGTH[vendor]) reason = `수취인 길이가 사이트 제한 ${RECIPIENT_MAX_LENGTH[vendor]}자를 초과함`;
  if (classification.partsOrder) reason = PARTS_ORDER_LABEL;
  const recipient = { name, address, detail, phone, postcode, memo: String(row.memo ?? row["비고(내역)"] ?? "") };
  const originalFile = norm(row.sourceFile ?? job.filename ?? job.sourceFile);
  const file = originalFile.split(/[\\/]/).at(-1).replace(/\.[^.]+$/, "")
    .replace(/(?:[ _-]*(?:수정본?|최종본?|재업로드|복사본|수정|v\d+)(?:[ _-]*\d+)?|\s*\(\d+\))+(?=$)/gi, "").trim();
  const date = norm(row.sourceDate ?? job.sourceDate) || /(?:^|\D)(20\d{6})(?:\D|$)/.exec(file)?.[1] || "";
  if (!file || !/^20\d{6}$/.test(date)) reason ||= "중복 방지에 필요한 원본 파일명·날짜가 없습니다.";
  // 주문번호는 참고값이다. 수정본 접미어를 제거한 파일 계열과 원본 행 내용을 메모리에서 해시한다.
  const sourceKey = createHash("sha256").update(JSON.stringify(["source-row-v2", vendor, file, date, sourceLineNo,
    name, keyAddress, keyDetail, phone, mapped.model ?? norm(row.productName ?? row["품명"]), mapped.optionId ?? norm(row.option), Number(quantity)])).digest("hex");
  const destinationSourceKey = createHash("sha256").update(JSON.stringify([vendor, name, originalAddress, norm(row.addressDetail), phone])).digest("hex");
  return { lineNo, sourceSheet: row.sourceSheet, ...(row.centerQueueId ? { centerQueueId: row.centerQueueId, sourceLineNo, sourceFile: row.sourceFile, sourceDate: row.sourceDate, selectedSheet: row.selectedSheet, sourceWorkbook: row.sourceWorkbook } : {}), vendor, orderId, quantity: Number(quantity), expectedPrice: row.expectedPrice ?? "", recipient, sourceKey, destinationSourceKey, mapping: mapped, postcodeDecision,
    ...classification, ...center, recipientSource: row.recipientSource || analysis?.recipientSource || (row.recipientName ? "기존 수취인" : center.recipientSource),
    ...(analysis ? { destination: analysis.originalDestination, normalizationNotes: analysis.normalizationNotes } : {}),
    status: reason ? "HOLD" : "READY", reason, reviewNotes: [...(mapped.reviewNotes ?? []), ...(postcodeReason ? [postcodeReason] : [])] };
}

export function planOrders(job) {
  const rows = (job.rows ?? []).map((row, index) => normalizeRow(row, job, index));
  const problem = workbookProblem(job);
  if (problem) {
    for (const row of rows) { row.status = "HOLD"; row.reason = [problem, row.reason].filter(Boolean).join("; "); }
    return { rows, groups: [], partsOrders: rows.filter(row => row.partsOrder) };
  }
  const counts = new Map();
  const lines = new Map();
  for (const row of rows) counts.set(row.sourceKey, (counts.get(row.sourceKey) ?? 0) + 1);
  for (const row of rows.filter(row => !row.partsOrder)) lines.set(row.lineNo, (lines.get(row.lineNo) ?? 0) + 1);
  const groups = new Map();
  const destinationKey = row => JSON.stringify([row.vendor, row.recipient.name, row.recipient.address, row.recipient.detail, row.recipient.phone, row.recipient.postcode]);
  for (const row of rows) {
    if (row.partsOrder) continue;
    if (counts.get(row.sourceKey) > 1) { row.status = "HOLD"; row.reason = "같은 원본 주문·상품 행이 중복되어 있습니다."; }
    if (lines.get(row.lineNo) > 1) { row.status = "HOLD"; row.reason = "같은 원본 행 번호가 중복되어 있습니다."; }
  }
  const resolvedBySource = new Map();
  for (const row of rows.filter(row => row.status === "READY")) {
    if (!resolvedBySource.has(row.destinationSourceKey)) resolvedBySource.set(row.destinationSourceKey, new Set());
    resolvedBySource.get(row.destinationSourceKey).add(destinationKey(row));
  }
  for (const row of rows) {
    if (row.partsOrder) continue;
    if (resolvedBySource.get(row.destinationSourceKey)?.size > 1) {
      row.status = "HOLD"; row.reason = "같은 원본 배송지의 우편번호·주소 확정 결과가 서로 다릅니다.";
    }
  }
  // 같은 배송지·상품·색상은 하나의 장바구니 행이다. 행별 구간 대신 합산 수량으로 다시 선택한다.
  // 원본 행 식별 해시는 유지하여 중복 방지 원장과의 연결을 바꾸지 않는다.
  const tierGroups = new Map();
  for (const row of rows.filter(row => row.vendor === "bofeel" && row.status === "READY")) {
    if (tierPart(row.mapping.optionName) === undefined) continue;
    const key = JSON.stringify([destinationKey(row), row.mapping.productId, optionChoice(row.mapping.optionName)]);
    if (!tierGroups.has(key)) tierGroups.set(key, []);
    tierGroups.get(key).push(row);
  }
  for (const members of tierGroups.values()) {
    const first = members[0].mapping;
    const item = bofeelItems(job[CATALOG_SEARCH]).find(item => item.goodsNo === first.productId && item.model === first.model);
    const quantity = members.reduce((total, row) => total + row.quantity, 0);
    const options = quantityOption(item, optionChoice(first.optionName), quantity);
    for (const row of members) {
      if (options.length !== 1) {
        row.status = "HOLD";
        row.reason = `배송지 묶음 합산 수량 ${quantity}개에 맞는 수량 구간 옵션이 연결표에 없거나 모호합니다.`;
      } else row.mapping = { ...row.mapping, optionName: options[0].name, optionId: options[0].optionSno };
    }
  }
  const heldSources = new Set(rows.filter(row => !row.partsOrder && row.status !== "READY").map(row => row.destinationSourceKey));
  const heldDestinations = new Set(rows.filter(row => !row.partsOrder && row.status !== "READY").map(destinationKey));
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (row.status === "READY" && (heldSources.has(row.destinationSourceKey) || heldDestinations.has(destinationKey(row)))) {
        row.status = "HOLD"; row.reason = "같은 배송지 주문에 보류된 상품 행이 있어 전체 주문을 보류합니다.";
        heldSources.add(row.destinationSourceKey); heldDestinations.add(destinationKey(row)); changed = true;
      }
    }
  }
  const destinationNotes = row => [...new Set(rows.filter(other => !other.partsOrder && (other.destinationSourceKey === row.destinationSourceKey || destinationKey(other) === destinationKey(row))).flatMap(other => other.reviewNotes))];
  for (const row of rows) {
    if (row.partsOrder) continue;
    const notes = destinationNotes(row);
    row.reviewNotes = notes;
    if (row.status === "HOLD") row.reason = [row.reason, ...notes.filter(note => !row.reason.includes(note))].filter(Boolean).join("; ");
    if (row.status !== "READY") continue;
    const key = destinationKey(row);
    if (!groups.has(key)) groups.set(key, { vendor: row.vendor, addressMode: row.vendor === "eroum" ? "new" : "shippingNew",
      filename: job.filename, selectedSheet: job.selectedSheet, sourceWorkbook: job.sourceWorkbook, rows: [] });
    groups.get(key).rows.push(row);
  }
  return { rows, groups: [...groups.values()], partsOrders: rows.filter(row => row.partsOrder) };
}

// 이로움 제출 범위(사용자 지시 12-29, 12-31 여러 상품 승인): 배송지마다 상품 1~30행(작업 전체 30행 이하), 배송지는 여러 곳 가능.
// 같은 배송지에 같은 상품·옵션이 2행 이상이거나(사이트 화면도 막고 주문 상세에서 구분할 수 없음) 다른 업체·보류 행이 섞인
// 작업은 보류한다. 설치비·도서산간비 0원과 월 마감 정산은 묶음별 승인 금액(approvedAmount)에서 따로 검사한다.
export const EROUM_SCOPE_REASON = "이로움은 배송지마다 상품 1~30행(작업 전체 30행 이하)까지 주문할 수 있습니다. 같은 배송지에 같은 상품·옵션이 2행 이상이거나 다른 업체·보류 행이 섞이면 보류합니다.";
export const EROUM_NOT_SENT_REASON = "앞 주문 결과 확인 전이라 보내지 않음";
export function eroumScopeProblem(job, plan = planOrders(job)) {
  if (!plan.groups.some(group => group.vendor === "eroum")) return null;
  const rows = Array.isArray(job?.rows) ? job.rows.length : 0;
  const grouped = plan.groups.reduce((total, group) => total + group.rows.length, 0);
  const distinct = group => new Set(group.rows.map(row => JSON.stringify([row.mapping.productId, row.mapping.optionId]))).size === group.rows.length;
  return plan.groups.every(group => group.vendor === "eroum" && group.rows.length >= 1 && group.rows.length <= 30 && distinct(group)) &&
    grouped === rows && rows > 0 && rows <= 30 ? null : EROUM_SCOPE_REASON;
}

export function submissionProblem(job, env = process.env, time = Date.now()) {
  const ecountBlock = ecountSubmissionBlock(job);
  if (ecountBlock) return ecountBlock;
  if (env.ENABLE_B2B_HTTP_SUBMIT !== "true") return "HTTP 주문 제출 잠금이 켜져 있습니다.";
  const review = job.dashboardReview ?? {};
  if (job.executionMode !== "SUBMIT" || job.claimedFromStatus !== "SUBMIT_QUEUED" || review.reviewedFromStatus !== "REVIEWED" || review.decision !== "ACCEPTED" || review.finalSubmissionApproved !== true) return "검토 완료와 운영 페이지 주문 확정 이력이 필요합니다.";
  const plan = planOrders(job);
  if (!plan.groups.length || plan.groups.some(group => !httpSubmitAllowed(group.vendor, env))) return "HTTP 제출 허용 업체 목록에 없는 업체입니다.";
  if (plan.groups.some(group => group.vendor === 'eroum') &&
      (env.ENABLE_EROUM_HTTP_PREPARE !== 'true' || env.EROUM_REFERENCE_PAYMENT_CONFIRMED !== 'true')) return '이로움 준비 설정과 기존 성공 주문의 월 마감 정산 확인이 필요합니다.';
  if (!job.rows?.length || plan.rows.some(row => row.status !== "READY")) return "보류된 행이 있어 주문할 수 없습니다. 행별 사유를 확인해 주세요.";
  const eroumProblem = eroumScopeProblem(job, plan);
  if (eroumProblem) return eroumProblem;
  const key = env.FINAL_SUBMISSION_APPROVAL_KEY ?? "";
  const request = review.submissionRequestId ?? "";
  if (approvalTimeStatus(review.finalSubmissionApprovedAt, time) !== "ok") return "최종 승인이 만료되었거나 시각이 잘못되었습니다.";
  if (key.length < 12 || !/^[A-Za-z0-9-]{8,100}$/.test(request)) return "최종 승인 설정이 불완전합니다.";
  const expected = createHash("sha256").update(`${job.id}:${request}:${key}`).digest("hex");
  const proof = review.approvalProof ?? "";
  if (!/^[a-f0-9]{64}$/.test(proof) || !timingSafeEqual(Buffer.from(expected), Buffer.from(proof))) return "최종 승인 증명값이 올바르지 않습니다.";
  const contentExpected = createHash("sha256").update(`${job.id}:${request}:${submissionContent(job)}:${key}`).digest("hex");
  const contentProof = review.contentApprovalProof ?? "";
  if (!/^[a-f0-9]{64}$/.test(contentProof) || !timingSafeEqual(Buffer.from(contentExpected), Buffer.from(contentProof))) return "주문 행의 상품·수량·배송지·메모가 승인 내용과 다릅니다.";
  return null;
}

export function sourceRowKey(vendor, row, job = {}) {
  return normalizeRow(row, withCatalogSearch({ ...job, sourceSystem: vendor }, job[CATALOG_SEARCH]), 0).sourceKey;
}

export function publicLedgerRowKey(sourceKey, secret) {
  if (typeof secret !== "string" || secret.length < 32 || !/^[a-f0-9]{64}$/.test(sourceKey)) throw new Error("고정 원장 비밀 키 또는 행 식별자가 없습니다.");
  return `b2b-row-v2:${createHmac("sha256", secret).update(sourceKey).digest("hex")}`;
}

export function ledgerReservation(used, requestId, sourceKeys, secret) {
  // 예전 주문번호 기반 키만으로는 공란인 재업로드 행을 대조할 수 없다. 이전 기록을 지우지 않고 이관 전 차단한다.
  if (!Array.isArray(used) || !used.every(key => typeof key === "string") || used.some(key => key.startsWith("b2b-row:"))) return null;
  const keys = sourceKeys.map(key => publicLedgerRowKey(key, secret));
  if (!keys.length || new Set(keys).size !== keys.length || used.includes(requestId) || keys.some(key => used.includes(key))) return null;
  return [...used, requestId, ...keys];
}

// 콜백은 기존 신뢰 원장과 Firebase 행 잠금에 연결된다. 전송은 잠금 저장 뒤 딱 한 번만 호출한다.
export async function submitOnePrepared({ job, prepared, groupIndex = 0, env = process.env, reserveLedger, lockRow, record, transport }) {
  const problem = submissionProblem(job, env);
  if (problem) return { state: "HOLD", reason: problem };
  const plan = planOrders(job);
  if (!Number.isInteger(groupIndex) || !plan.groups[groupIndex] || plan.rows.some(row => row.status !== "READY") || !prepared.submissionReady) return { state: "HOLD", reason: "상품·배송지·제출 필드 대조가 끝나지 않았습니다." };
  const rows = plan.groups[groupIndex].rows, keys = rows.map(row => row.sourceKey);
  if (![reserveLedger, lockRow, record, transport].every((callback) => typeof callback === "function")) return { state: "HOLD", reason: "원장·잠금·결과 저장·전송 연결이 필요합니다." };
  const preparedKeys = prepared.sourceKeys ?? [prepared.sourceKey];
  if (JSON.stringify(preparedKeys) !== JSON.stringify(keys)) return { state: "HOLD", reason: "준비한 원본 행이 다릅니다." };
  // 사람이 승인한 1단계 결제금액·배송비와 방금 다시 계산한 2단계 주문서 금액이 같아야 원장·잠금으로 넘어간다.
  const approvedTotal = groupApprovedAmount(job, rows.map(row => row.lineNo));
  if (!approvedTotal) return { state: "HOLD", reason: APPROVED_AMOUNT_MISSING };
  const preparedDetails = Array.isArray(prepared.details) ? prepared.details : [];
  if (!rows.every(row => {
    const matches = preparedDetails.filter(detail => detail?.lineNo === row.lineNo);
    const current = matches.length === 1 ? approvedAmount(matches[0]) : null;
    return current && JSON.stringify(current) === JSON.stringify(approvedTotal);
  })) return { state: "HOLD", reason: "주문서 결제금액·배송비가 승인한 1단계 금액과 다르거나 확인되지 않아 제출하지 않았습니다. 금액 확인을 다시 실행해 주세요." };
  const requestId = job.dashboardReview.submissionRequestId + (plan.groups.length > 1 ? `-group-${groupIndex + 1}` : "");
  if (!await reserveLedger(requestId, keys.length === 1 ? keys[0] : keys)) return { state: "HOLD", reason: "일회성 원장을 예약하지 못했거나 이미 사용한 행입니다." };
  for (const row of rows) if (!await lockRow(row.lineNo)) return { state: "HOLD", reason: "행 제출 잠금이 있거나 결과 확인이 필요합니다." };
  let diag = "";
  try {
    const result = await transport();
    if (typeof result?.diag === "string" && /^[^\d@]{1,80}$/.test(result.diag)) diag = result.diag;
    if (result?.state !== "SUBMITTED" || !/^[A-Za-z0-9-]{8,40}$/.test(result.orderNumber ?? "")) throw new Error("UNKNOWN");
    const value = { state: "SUBMITTED", orderNumber: result.orderNumber, submittedAt: new Date().toISOString() };
    if (plan.groups[groupIndex].vendor === 'eroum' && result.optionUnverified === true) {
      Object.assign(value, { optionUnverified: true, reason: EROUM_OPTION_UNVERIFIED_REASON });
    }
    for (const row of rows) await record(row.lineNo, value);
    return value;
  } catch {
    const value = { state: "UNKNOWN", reason: "제출 결과가 불명확합니다. 주문내역을 확인하기 전에는 재시도하지 마세요." + (diag ? ` [${diag}]` : "") };
    for (const row of rows) await record(row.lineNo, value).catch(() => undefined);
    return value;
  }
}

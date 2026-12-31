// 큐의 실제 행을 표준 입출력으로 전달한다. 폼·쿠키·고객정보는 로그/파일로 내보내지 않는다.
import { spawn as nodeSpawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnvironment, CREDENTIAL_SECRETS } from "./b2b-http-cart.mjs";
import { planOrders, submitOnePrepared, submissionProblem, httpSubmitAllowed, vendorFor, splitDestination, mapProduct, withCatalogSearch, eroumScopeProblem, EROUM_OPTION_UNVERIFIED_REASON, EROUM_NOT_SENT_REASON } from "./b2b-orders.mjs";
import { loadDiscovered, discoveredCatalogPath, searchEnabled, lookupBofeelProducts, applySearchResults } from "./b2b-catalog-search.mjs";
import { eroumSearchEnabled, lookupEroumProducts, withEroumDiscoveredCatalog } from "./eroum-catalog-search.mjs";
import { bofeelPostcodeKeyword } from "./bofeel-postcode.mjs";
import { workbookProblem } from "./workbook-policy.mjs";
import { lookupBofeelPostcodes } from "./b2b-postcode-lookup.mjs";
import { classifyOrderRow, isPartsOrder } from "./order-classification.mjs";
import { analyzeDestination, centerOrderContext } from "./b2b-destination.mjs";
import { approvedAmount, groupApprovedAmount, APPROVED_AMOUNT_MISSING } from "./order-approval.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const safeDetail = (value) => ({ lineNo: value.lineNo, status: value.status, reason: value.reason,
  ...(value.productId ? { productId: value.productId } : {}),
  ...(value.quantity ? { quantity: value.quantity } : {}),
  // Firebase는 undefined 값을 거부하므로 값이 있는 필드만 남긴다(준비 실패 행에는 묶음·주소 방식이 없다).
  ...(value.vendor !== undefined ? { vendor: value.vendor } : {}),
  ...(value.orderGroup !== undefined ? { orderGroup: value.orderGroup } : {}),
  ...(value.addressMode !== undefined ? { addressMode: value.addressMode } : {}),
  // 결제금액·배송비는 숫자만 남긴다. 1단계 값은 승인 증명에, 2단계 값은 승인 금액 대조에 쓴다.
  ...Object.fromEntries(['settlePrice','deliveryCharge'].filter(k => Number.isSafeInteger(value[k]) && value[k] >= 0).map(k => [k,value[k]])),
  ...Object.fromEntries(['installationCharge','remoteAreaCharge'].filter(k => Number.isSafeInteger(value[k]) && value[k] >= 0).map(k => [k,value[k]])),
  ...(value.paymentMethod === '월 마감 정산' ? { paymentMethod: value.paymentMethod } : {}),
  submissionReady: value.submissionReady === true });

export async function runQueueVendor(vendor, groups, { env = process.env, spawn = nodeSpawn, onPrepared, submitMode = false, timeoutMs = 180_000 } = {}) {
  if (env.LOCAL_LOGIN_BLOCKED === 'true') return { details: [], reason: '로그인 확인이 필요하여 자동 주문을 멈췄습니다.' };
  if ((!['bofeel', 'eroum'].includes(vendor)) ||
      (vendor === 'eroum' && env.ENABLE_EROUM_HTTP_PREPARE !== 'true') ||
      (submitMode && (env.ENABLE_B2B_HTTP_SUBMIT !== 'true' || !httpSubmitAllowed(vendor, env)))) return { details: [], reason: "HTTP 제출 허용 업체 목록에 없는 업체이거나 준비·제출 기능이 꺼져 있습니다." };
  if (env.ENABLE_B2B_HTTP_CART !== "true") return { details: [], reason: "HTTP 준비 기능이 꺼져 있습니다." };
  // 없는 키 이름만 알린다(값은 담지 않는다).
  const missingLogin = (CREDENTIAL_SECRETS[vendor] ?? []).filter((key) => !env[key]);
  if (missingLogin.length) return { details: [], reason: `업체 로그인 설정이 없습니다: ${missingLogin.join(", ")}` };
  return await new Promise((resolve) => {
    let child, timer, closed = false, buffer = "", prepared = null, submitted = null, commandSent = false, handling = Promise.resolve();
    const interruptedResult = reason => ({ details: [], submissionReady: false, reason,
      // 행 저장 콜백이 끝난 뒤 확인된 최종 결과를 최종 보고까지 보존한다.
      ...(prepared?.submission ? { submission: prepared.submission } : commandSent ? { submission: {
        state: "UNKNOWN", reason: "제출 결과가 불명확합니다. 주문내역을 확인하기 전에는 재시도하지 마세요." } } : {}) });
    const finish = (result) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      child?.stdin?.end();
      resolve(result);
    };
    const fail = () => {
      submitted?.({ state: "UNKNOWN" }); submitted = null;
      // 제출 결과 UNKNOWN 저장이 끝난 뒤 큐 보고를 마친다.
      handling.finally(() => finish(interruptedResult("HTTP 준비 통신 결과가 불명확합니다. 자동 재시도하지 말고 장바구니를 확인하세요.")));
    };
    try {
      const childEnv = childEnvironment(vendor, env);
      if (vendor === 'eroum') childEnv.ENABLE_EROUM_HTTP_PREPARE = env.ENABLE_EROUM_HTTP_PREPARE;
      if (vendor === 'eroum' && submitMode) childEnv.EROUM_REFERENCE_PAYMENT_CONFIRMED = env.EROUM_REFERENCE_PAYMENT_CONFIRMED;
      // 보필몰 검색으로 찾은 연결표 확장 파일. 상품 연결 정보만 있고 파이썬이 같은 규칙으로 다시 검증한다.
      if (vendor === 'bofeel') childEnv.B2B_DISCOVERED_CATALOG = discoveredCatalogPath(env);
      // 이로움 검색 확장은 검색 스위치가 켜져 있을 때만 넘기고 Python도 스위치를 다시 확인한다(12-29).
      if (vendor === 'eroum' && eroumSearchEnabled(env)) Object.assign(childEnv, { B2B_DISCOVERED_CATALOG: discoveredCatalogPath(env),
        ENABLE_EROUM_CATALOG_SEARCH: env.ENABLE_EROUM_CATALOG_SEARCH });
      // 제출 모드에서만 부모의 정확한 설정을 전달하며 Python도 업체를 다시 검사한다.
      if (submitMode && env.ENABLE_B2B_HTTP_SUBMIT === "true") {
        childEnv.ENABLE_B2B_HTTP_SUBMIT = env.ENABLE_B2B_HTTP_SUBMIT;
        childEnv.B2B_HTTP_SUBMIT_VENDORS = env.B2B_HTTP_SUBMIT_VENDORS;
      }
      const python = env.B2B_HTTP_PYTHON || (env.pythonLocation ? join(env.pythonLocation, process.platform === "win32" ? "python.exe" : "bin/python") : process.platform === "win32" ? "python" : "python3");
      child = spawn(python, ["-B", "-X", "utf8", join(here, "http_queue.py"), "--vendor", vendor],
        { cwd: here, env: childEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch { fail(); return; }
    timer = setTimeout(() => { child.kill?.("SIGKILL"); fail(); }, timeoutMs);
    child.stdin.on("error", fail);
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", () => {});
    child.on("error", fail);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 1_000_000) { child.kill?.("SIGKILL"); fail(); return; }
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let event;
        try { event = JSON.parse(line); } catch { fail(); return; }
        if (event.loginStop === true) {
          env.LOCAL_LOGIN_BLOCKED = 'true';
          process.send?.({ type: 'LOGIN_STOP', reason: ['server_rejected', 'stop_signal', 'protocol_changed', 'verification_failed'].includes(event.loginStopReason) ? event.loginStopReason : 'uncertain' });
        }
        if (event.event === "submitted") {
          submitted?.({ state: event.state, orderNumber: event.orderNumber,
            ...(vendor === 'eroum' && event.optionUnverified === true ? { optionUnverified: true } : {}),
            ...(typeof event.diag === "string" && /^[^\d@]{1,80}$/.test(event.diag) ? { diag: event.diag } : {}) });
          submitted = null;
        } else if (event.event === "prepared" && !prepared) {
          const expected = groups.flatMap((g) => g.rows).map((r) => r.lineNo);
          const details = Array.isArray(event.details) ? event.details : [];
          const valid = details.length === expected.length && details.every((d) => expected.includes(d.lineNo) && ["READY", "HOLD", "FAILED"].includes(d.status) && typeof d.reason === "string") && new Set(details.map((d) => d.lineNo)).size === details.length;
          prepared = { details: valid ? details.map(d => safeDetail(d)) : [],
            preparationReady: valid && details.every(d => d.status === 'READY') && event.cartVerified === true && event.preparationReady === true,
            submissionReady: valid && details.every((d) => d.status === "READY") && event.cartVerified === true &&
              // 이로움: 준비는 여러 배송지를 한 프로세스에서, 제출은 배송지 하나씩 별도 프로세스로 한다. 배송지마다 상품 1~30행(12-31).
              (vendor === 'eroum' ? (submitMode ? event.submissionReady === true && groups.length === 1 : event.preparationReady === true) &&
                groups.length >= 1 && groups.every(g => g.rows.length >= 1 && g.rows.length <= 30) && expected.length <= 30 &&
                details.every(d => approvedAmount({ ...d, vendor: 'eroum' })) : event.submissionReady === true),
            sourceKey: typeof event.sourceKey === "string" ? event.sourceKey : "", reason: typeof event.reason === "string" ? event.reason : "HTTP 준비를 완료하지 못했습니다." };
          if (Array.isArray(event.sourceKeys)) prepared.sourceKeys = event.sourceKeys;
          handling = (async () => {
            if (onPrepared && submitMode) {
              prepared.submission = await onPrepared(prepared, async () => await new Promise((done) => {
                submitted = done;
                commandSent = true;
                child.stdin.write(JSON.stringify({ submit: true, sourceKey: prepared.sourceKey,
                  ...(prepared.sourceKeys ? { sourceKeys: prepared.sourceKeys } : {}) }) + "\n");
              }));
            }
            child.stdin.end();
          })().catch(fail);
        } else { fail(); return; }
      }
    });
    child.on("close", (code) => {
      submitted?.({ state: "UNKNOWN" }); submitted = null;
      handling.finally(() => finish(prepared && !commandSent ? prepared : code === 0 && prepared ? prepared : interruptedResult(prepared?.reason || "HTTP 준비가 중단되었습니다. 장바구니 확인이 필요합니다.")));
    });
    child.stdin.write(JSON.stringify({ groups, executionMode: submitMode ? "SUBMIT" : "PREPARE" }) + "\n");
  });
}

// 연결표에 없는 보필 품명은 PREPARE에서만 보필몰을 읽기 전용으로 검색해 연결표를 확장한다(12-29).
// 제출 단계는 검색하지 않고 PREPARE에서 저장한 확장만 읽는다. 후보가 없거나 모호하면 사유와 후보를 HOLD 사유에 붙인다.
async function withDiscoveredCatalog(job, env, lookupProducts) {
  if (isPartsOrder(job) || !Array.isArray(job.rows)) return job;
  let search = { entries: loadDiscovered(env), notes: {} };
  if (job.executionMode !== "SUBMIT" && searchEnabled(env) && job.rows.length <= 30 && !workbookProblem(job)) {
    const unmatched = new Set();
    for (const row of job.rows) {
      if (!row || typeof row !== "object" || vendorFor(row.sourceSystem || job.sourceSystem) !== "bofeel" || classifyOrderRow(row).partsOrder ||
          (row.status && row.status !== "READY")) continue;
      const mapped = mapProduct("bofeel", row, search);
      if (mapped.status === "HOLD" && mapped.reason.startsWith("상품 연결표와 정확히 일치")) unmatched.add(String(row.productName ?? row["품명"] ?? "").normalize("NFC").replace(/\s+/g, " ").trim());
    }
    unmatched.delete("");
    if (unmatched.size) {
      const names = [...unmatched].slice(0, 30);
      search = applySearchResults(names, await lookupProducts(names, { env }), env);
    }
  }
  return withCatalogSearch(job, search);
}

export async function prepareHttpJob(job, { env = process.env, runVendor = runQueueVendor, lookupPostcodes = lookupBofeelPostcodes, lookupProducts = lookupBofeelProducts, lookupEroumProducts: lookupEroum = lookupEroumProducts, reserveLedger, lockRow, record, readSubmissions } = {}) {
  let preparedRows;
  // 우편번호 보완은 PREPARE에서만 한다. 결과는 작업 행에 저장되어 내용 승인에 묶인다.
  if (!isPartsOrder(job) && job.executionMode !== "SUBMIT" && env.ENABLE_B2B_HTTP_CART === "true" && !workbookProblem(job) && job.rows?.length <= 30) {
    // 이로움 행도 같은 보필몰 공개 검색(로그인 없음)을 쓴다(12-29). 이로움 준비 스위치가 꺼져 있으면 조회하지 않는다.
    // 검색어는 시·도~건물번호(또는 지번)까지만이다. 이름·연락처·상세주소·비고는 보내지 않는다.
    // 이전 조회가 실패해 근거가 null로 저장된 행은 PREPARE에서 다시 조회한다. 실제 응답이 저장된 행은 다시 조회하지 않는다.
    const keywordFor = row => {
      const vendor = vendorFor(row.sourceSystem || job.sourceSystem);
      if (!(vendor === "bofeel" || (vendor === "eroum" && env.ENABLE_EROUM_HTTP_PREPARE === "true"))) return null;
      return !classifyOrderRow(row).partsOrder &&
        !(centerOrderContext({ filename: row.sourceFile ?? job.filename, memo: row.memo }).centerOrder &&
          !String(row.recipientName || analyzeDestination(row.destination, vendor, { filename: row.sourceFile ?? job.filename, memo: row.memo }).name)) &&
        (!row.status || row.status === "READY") && !row.zipcode && (row.postcodeSearchResponse === undefined || row.postcodeSearchResponse === null)
        ? bofeelPostcodeKeyword(row.address || splitDestination(row.destination, vendor)?.address || "") : null;
    };
    const keywords = [...new Set(job.rows.map(keywordFor).filter(Boolean))];
    if (keywords.length) {
      let responses = [];
      try { responses = await lookupPostcodes(keywords, { env }); } catch { /* 미확인 응답은 HOLD */ }
      preparedRows = job.rows.map(row => {
        const keyword = keywordFor(row);
        return keyword ? { ...row, postcodeSearchResponse: responses[keywords.indexOf(keyword)] ?? null } : row;
      });
      job = { ...job, rows: preparedRows };
    }
  }
  job = await withDiscoveredCatalog(job, env, lookupProducts);
  // 연결표에 없는 이로움 품명은 별도 스위치(ENABLE_EROUM_CATALOG_SEARCH, 기본 꺼짐)가 켜진 PREPARE에서만 이로움 사이트를 읽기 전용으로 검색한다(12-29).
  job = await withEroumDiscoveredCatalog(job, env, lookupEroum);
  const plan = planOrders(job);
  if (job.executionMode === "SUBMIT") {
    // 재실행 시 기존 결과부터 보존한다. 결과가 하나라도 있으면 자동 이어 제출하지 않는다.
    if (readSubmissions) {
      let previous;
      try { previous = await readSubmissions(); } catch { previous = { unreadable: true }; }
      if (previous && Object.keys(previous).length) return { canSubmit: false, details: plan.rows.map(row => {
        const saved = previous[row.lineNo];
        const submitted = saved?.state === "SUBMITTED" && /^[A-Za-z0-9-]{8,40}$/.test(saved.orderNumber ?? "") && saved.submittedAt;
        return { lineNo: row.lineNo, status: submitted ? "READY" : "HOLD",
          submissionState: submitted ? "SUBMITTED" : saved?.state === "UNKNOWN" || saved?.state === "SUBMITTING" ? "UNKNOWN" : "HOLD",
          ...(submitted ? { orderNumber: saved.orderNumber, submittedAt: saved.submittedAt } : {}),
          reason: submitted ? "기존 HTTP 주문 접수 결과를 보존했습니다." +
            (row.vendor === 'eroum' && saved.optionUnverified === true ? ' ' + EROUM_OPTION_UNVERIFIED_REASON : '') : "기존 제출 이력·잠금 또는 조회 실패로 중단했습니다. 사람이 결과를 확인해야 합니다." };
      }) };
    }
    const problem = submissionProblem(job, env);
    if (problem) return { canSubmit: false, details: plan.rows.map((r) => ({ lineNo: r.lineNo, status: "HOLD",
      reason: [problem, r.reason].filter(Boolean).join("; "), reviewNotes: r.reviewNotes, normalizationNotes: r.normalizationNotes ?? [] })) };
  }
  const details = plan.rows.filter((r) => r.status === "HOLD").map((r) => ({ lineNo: r.lineNo, status: "HOLD", reason: r.reason, reviewNotes: r.reviewNotes }));
  let canSubmit = plan.groups.length > 0 && plan.rows.every(row => row.status === "READY");
  for (const vendor of ["eroum", "bofeel"]) {
    const groups = plan.groups.filter((g) => g.vendor === vendor);
    if (!groups.length) continue;
    if (vendor === 'eroum' && eroumScopeProblem(job, plan)) canSubmit = false;
    if (vendor !== "bofeel" && env.ENABLE_EROUM_HTTP_PREPARE !== 'true') {
      canSubmit = false;
      details.push(...groups.flatMap(group => group.rows.map(row => ({ lineNo: row.lineNo, status: "HOLD", reason: "이로움 HTTP 준비 기능이 꺼져 있습니다. 준비 설정을 확인하세요." }))));
      continue;
    }
    // 전체 작업 승인은 유지하고, 제출 프로세스는 배송지마다 순서대로 끝낸다.
    const batches = job.executionMode === "SUBMIT" ? groups.map(group => [group]) : [groups];
    let stopped = false;
    // 제출 전에 모든 묶음의 1단계 승인 금액(이로움은 월 마감 정산·설치비·도서산간비 0원 포함)을 먼저 확인한다.
    // 하나라도 없으면 첫 묶음부터 로그인·전송하지 않는다(독립 검토 권고 12-29, 화면 approvalAmountProblem과 같은 순서).
    if (job.executionMode === "SUBMIT" && groups.some(group => !groupApprovedAmount(job, group.rows.map(row => row.lineNo)))) {
      details.push(...groups.flatMap(group => group.rows.map(row => ({ lineNo: row.lineNo, status: "HOLD", submissionState: "HOLD",
        orderGroup: plan.groups.indexOf(group) + 1, reason: APPROVED_AMOUNT_MISSING }))));
      canSubmit = false;
      continue;
    }
    for (const batch of batches) {
    if (stopped) {
      // 이로움은 첫 실제 응답 형식이 미확인이므로 앞 묶음이 SUBMITTED가 아니면 나머지 묶음을 보내지 않는다.
      details.push(...batch.flatMap(group => group.rows.map(row => ({ lineNo: row.lineNo, status: "HOLD", submissionState: "HOLD",
        orderGroup: plan.groups.indexOf(group) + 1, reason: vendor === 'eroum' ? EROUM_NOT_SENT_REASON : "앞 배송지 처리 중단으로 요청하지 않았습니다." }))));
      continue;
    }
    const groupIndex = plan.groups.indexOf(batch[0]);
    let runBatch = batch;
    if (job.executionMode === "SUBMIT") {
      // 사람이 본 1단계 금액이 없으면 로그인·장바구니 요청 전에 멈춘다. 있으면 Python이 주문서 금액과 다시 대조한다.
      const approvedTotal = groupApprovedAmount(job, batch[0].rows.map(row => row.lineNo));
      if (!approvedTotal) {
        details.push(...batch[0].rows.map(row => ({ lineNo: row.lineNo, status: "HOLD", submissionState: "HOLD", orderGroup: groupIndex + 1, reason: APPROVED_AMOUNT_MISSING })));
        stopped = true; canSubmit = false;
        continue;
      }
      runBatch = [{ ...batch[0], approvedAmount: approvedTotal }];
    }
    let result;
    try {
      result = await runVendor(vendor, runBatch, { env, submitMode: job.executionMode === "SUBMIT",
        onPrepared: job.executionMode === "SUBMIT" ? async (prepared, transport) => await submitOnePrepared({ job, prepared, groupIndex, env, reserveLedger, lockRow, record, transport }) : undefined });
    } catch {
      result = { details: [], submissionReady: false, reason: "HTTP 처리 연결 실패로 중단했습니다." };
    }
    for (const row of batch.flatMap((g) => g.rows)) {
      const detail = result.details.find((d) => d.lineNo === row.lineNo) ?? { lineNo: row.lineNo, status: "HOLD", reason: result.reason };
      if (job.executionMode === "SUBMIT") {
        detail.orderGroup = groupIndex + 1;
        const submission = result.submission;
        if (submission?.state === "SUBMITTED") Object.assign(detail, { status: "READY", submissionState: "SUBMITTED", orderNumber: submission.orderNumber, submittedAt: submission.submittedAt,
          reason: "HTTP 주문 접수 번호를 확인했습니다." + (vendor === 'eroum' && submission.optionUnverified === true ? ' ' + EROUM_OPTION_UNVERIFIED_REASON : '') });
        else Object.assign(detail, { status: "HOLD", submissionState: submission?.state || "HOLD", reason: submission?.reason || result.reason || "제출 필드 검증 미완료로 HTTP 제출을 잠갔습니다." });
      }
      details.push(detail);
      // 이로움은 월 마감 정산·설치비·도서산간비 0원까지 갖춘 승인 금액이어야 확정 가능으로 본다(보고에 업체 표시가 없어도 같은 규칙).
      if (vendor === 'eroum' && !approvedAmount({ ...detail, vendor: 'eroum' })) canSubmit = false;
    }
    stopped = job.executionMode === "SUBMIT" && result.submission?.state !== "SUBMITTED";
    if (stopped) canSubmit = false;
    canSubmit = canSubmit && result.submissionReady === true && env.ENABLE_B2B_HTTP_SUBMIT === "true" && httpSubmitAllowed(vendor, env);
    }
  }
  for (const detail of details) {
    const row = plan.rows.find(row => row.lineNo === detail.lineNo);
    if (row) Object.assign(detail, { productId: row.mapping.productId || "", optionName: row.mapping.optionName || (row.mapping.status === "READY" ? "기본 옵션" : "옵션 미확정"),
      quantity: row.quantity, postcodeDecision: row.postcodeDecision, normalizationNotes: row.normalizationNotes ?? [],
      recipientSource: row.recipientSource, centerOrder: row.centerOrder, centerOrderEvidence: row.centerOrderEvidence, orderKind: row.orderKind,
      supplier: row.supplier, supplierEvidence: row.supplierEvidence,
      // 준비 완료 행에도 사이트 유일 색상 적용 같은 특이사항을 남긴다.
      ...(row.reviewNotes?.length ? { reviewNotes: [...new Set([...(detail.reviewNotes ?? []), ...row.reviewNotes])] } : {}) });
  }
  return { details: details.sort((a, b) => a.lineNo - b.lineNo), canSubmit, ...(preparedRows ? { preparedRows } : {}) };
}

// 연결표에 없는 이로움 상품의 읽기 전용 검색(12-29). 보필 검색(b2b-catalog-search.mjs)과 같은 저장 파일·원칙을 쓴다.
// 저장 파일에는 상품 연결 정보(품명·상품번호·옵션)만 있고 고객정보·계정·쿠키는 없다. 저장소 밖(회사 PC 로컬)에만 둔다.
// 기본 연결표가 항상 우선하며, 취급 중단·보장구 등 기존 이로움 HOLD 규칙과 상품별 보충 규칙(SPORTY 유일 색상)을 들여오지 않는다.
import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { catalog, mapProduct, vendorFor, withEroumCatalogSearch } from "./b2b-orders.mjs";
import { discoveredCatalogPath, readDiscoveredFile, writeDiscoveredVendor } from "./b2b-catalog-search.mjs";
import { classifyOrderRow, isPartsOrder } from "./order-classification.mjs";
import { workbookProblem } from "./workbook-policy.mjs";

export const EROUM_SUPPLIER = "티에이치케이컴퍼니";
const SOURCE = "이로움 읽기 전용 검색(상품명 모델 정확 일치 1건·옵션 형식 확인)";
const norm = value => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
const squash = value => norm(value).replace(/[\s\-[\]]+/g, "").toUpperCase();
const alnum = value => norm(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
// eroum_catalog_search.py와 같은 식이다(시험 test_helpers/eroum-catalog-cases.json으로 양쪽 결과를 맞춘다).
const MODEL_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]{1,10}(?:-[A-Za-z]{1,6})?-?\d{1,5}[A-Za-z]{0,4}(?:-[A-Za-z0-9]{1,6})?(?:\[[A-Za-z0-9]{1,4}\])?(?![A-Za-z0-9[])/g;
const BLOCKED_NAME = /세트|SET|부품|부속|호환|보장구|설치|추가\s*옵션|대여|렌탈/i;
const ITEM_ID = /^[A-Z]{3}\d{10,16}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const PREFIX = /^(?:[가-힣]+(?: [가-힣]+)* )?$/;
const FORBIDDEN_KEYS = ["holdReason", "discontinued", "unspecifiedOption", "optionAliases", "aliasOptions", "supplierSignal"];

export function eroumSearchEnabled(env = process.env) {
  return env.ENABLE_B2B_HTTP_CART === "true" && env.ENABLE_EROUM_HTTP_PREPARE === "true" && env.ENABLE_EROUM_CATALOG_SEARCH === "true";
}

export function modelTokens(name) {
  const found = new Map();
  for (const match of norm(name).matchAll(MODEL_PATTERN)) if (!found.has(squash(match[0]))) found.set(squash(match[0]), match[0]);
  return [...found.values()];
}

function baseKeys(base) {
  const models = new Set(), discontinued = new Map();
  for (const item of base) {
    if (item.holdReason) {
      const key = alnum(item.model);
      if (key.length >= 4) discontinued.set(key, item.holdReason);
      continue;
    }
    for (const text of [item.model, item.siteName, ...(item.names ?? [])].filter(Boolean)) {
      models.add(squash(text));
      for (const token of modelTokens(text)) models.add(squash(token));
    }
  }
  return { models, discontinued };
}

// 사이트에 묻기 전에 정하는 보류 사유(없으면 null). eroum_catalog_search.pre_search_hold와 같은 규칙이다.
export function eroumPreSearchHold(productName, base = catalog.eroum) {
  const name = norm(productName);
  const { models, discontinued } = baseKeys(base);
  const key = alnum(name);
  for (const [stop, reason] of discontinued) if (key.includes(stop)) return `${reason}입니다. 이로움 검색으로 대체 상품을 연결하지 않습니다.`;
  if (BLOCKED_NAME.test(name)) return "세트·부품·보장구·설치·대여 표기가 있어 이로움 검색으로 연결하지 않습니다.";
  const tokens = modelTokens(name);
  if (tokens.length !== 1) return tokens.length ? "품명에서 모델 표기를 하나로 정하지 못해 이로움 검색을 하지 않았습니다." : "품명에 모델 표기가 없어 이로움 검색을 하지 않았습니다.";
  if (models.has(squash(tokens[0]))) return "기본 연결표 상품의 다른 표기라 이로움 검색으로 연결하지 않습니다. 연결표 별칭을 사람이 확인해야 합니다.";
  return null;
}

// 저장 항목의 품명은 검색이 만드는 모양(`<모델>` 또는 `<한글 분류> <모델>`)이어야 하고, 그 모델이 항목 모델과 같으며,
// 검색 전 보류 규칙(취급 중단·세트/보장구·기본 연결표 상품의 다른 표기)에 걸리지 않아야 한다. eroum_catalog_search.name_fits와 같다.
function nameFits(name, model, base) {
  const tokens = modelTokens(name);
  if (tokens.length !== 1 || tokens[0].toUpperCase() !== norm(model).toUpperCase() || !name.endsWith(tokens[0])) return false;
  return PREFIX.test(name.slice(0, -tokens[0].length)) && eroumPreSearchHold(name, base) === null;
}

// 파일 값을 그대로 믿지 않는다. 형식이 맞고 기본 연결표와 겹치지 않는 항목만 쓴다(eroum_catalog_search.usable_entries와 같은 규칙).
export function usableEroumEntries(entries, base = catalog.eroum) {
  const taken = new Set(base.flatMap(item => (item.names ?? []).map(norm)));
  const ids = new Set(base.map(item => item.it_id).filter(Boolean));
  const { models, discontinued } = baseKeys(base);
  const usable = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const names = entry?.names, options = entry?.options, label = entry?.optionLabel;
    const basic = Array.isArray(options) && options.length === 1 && options[0]?.name === "" && options[0]?.io_id === "";
    const ok = entry && typeof entry === "object" && !FORBIDDEN_KEYS.some(key => Object.hasOwn(entry, key)) &&
      typeof entry.model === "string" && norm(entry.model) && entry.model.length <= 80 && modelTokens(entry.model).length === 1 && !models.has(squash(entry.model)) &&
      (entry.siteName === undefined || entry.siteName === entry.model) &&
      typeof entry.it_id === "string" && ITEM_ID.test(entry.it_id) && !ids.has(entry.it_id) &&
      Array.isArray(names) && names.length >= 1 && names.length <= 20 && new Set(names).size === names.length &&
      names.every(name => typeof name === "string" && name && norm(name) === name && name.length <= 200 && !taken.has(name) && !BLOCKED_NAME.test(name) &&
        ![...discontinued.keys()].some(stop => alnum(name).includes(stop)) && nameFits(name, entry.model, base)) &&
      Array.isArray(options) && options.length >= 1 && options.length <= 60 &&
      options.every(option => option && typeof option === "object" && Object.keys(option).sort().join() === "io_id,name" && typeof option.name === "string" &&
        option.name === option.io_id && option.name.length <= 100 && !CONTROL.test(option.name)) &&
      (basic || options.every(option => option.name)) && new Set(options.map(option => option.io_id)).size === options.length &&
      (label === undefined || (typeof label === "string" && label.length > 0 && label.length <= 20 && !label.includes(",")));
    if (!ok) continue;
    names.forEach(name => taken.add(name));
    ids.add(entry.it_id);
    usable.push({ model: norm(entry.model), it_id: entry.it_id, siteName: norm(entry.model), names: [...names],
      ...(label ? { optionLabel: label } : {}),
      options: options.map(option => ({ name: option.name, io_id: option.io_id })),
      discovered: { at: String(entry.discovered?.at ?? "").slice(0, 40), source: String(entry.discovered?.source ?? "").slice(0, 120) } });
  }
  return usable;
}

// 스위치가 꺼져 있으면 저장된 확장도 쓰지 않는다(되돌리기 = 스위치 끄기).
export function loadEroumDiscovered(env = process.env, base = catalog.eroum) {
  if (!eroumSearchEnabled(env)) return [];
  return usableEroumEntries(readDiscoveredFile(env).eroum, base);
}

// 같은 상품번호는 새 조회 결과로 바꾸고 나머지와 보필 항목은 보존한다.
export function saveEroumDiscovered(entries, env = process.env, now = () => new Date().toISOString()) {
  const saved = usableEroumEntries(readDiscoveredFile(env).eroum);
  const stamped = entries.map(entry => ({ ...entry, discovered: { at: now(), source: SOURCE } }));
  const replaced = new Set(stamped.map(entry => entry.it_id));
  const merged = usableEroumEntries([...saved.filter(entry => !replaced.has(entry.it_id)), ...stamped]);
  writeDiscoveredVendor("eroum", merged, env);
  return merged;
}

const LOGIN_STOP_REASONS = ["server_rejected", "stop_signal", "protocol_changed", "verification_failed"];
// 로그인이 필요한 읽기 전용 검색은 이 프로세스(회사 PC)에서만 한다. 계정은 자식 프로세스 환경으로만 넘기고 출력에 쓰지 않는다.
// 로그인 거절·정지 신호면 같은 실행의 다음 로그인(준비)을 막고 감시기에 정지를 알린다. 재시도하지 않는다.
export async function lookupEroumProducts(names, { env = process.env, execute = execFile, notify = message => process.send?.(message) } = {}) {
  if (!eroumSearchEnabled(env) || !names.length || names.length > 30 || env.LOCAL_LOGIN_BLOCKED === "true" ||
      !env.EROUM_LOGIN_ID || !env.EROUM_LOGIN_PASSWORD) return null;
  const childEnv = { ENABLE_B2B_HTTP_CART: env.ENABLE_B2B_HTTP_CART, ENABLE_EROUM_HTTP_PREPARE: env.ENABLE_EROUM_HTTP_PREPARE,
    ENABLE_EROUM_CATALOG_SEARCH: env.ENABLE_EROUM_CATALOG_SEARCH, EROUM_LOGIN_ID: env.EROUM_LOGIN_ID, EROUM_LOGIN_PASSWORD: env.EROUM_LOGIN_PASSWORD,
    PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" };
  for (const key of ["PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "LANG", "LOCAL_LOGIN_GUARD_FILE"]) if (env[key] !== undefined) childEnv[key] = env[key];
  return await new Promise(resolve => {
    try {
      const child = execute(env.B2B_HTTP_PYTHON || (process.platform === "win32" ? "python" : "python3"),
        ["-B", "-X", "utf8", fileURLToPath(new URL("./eroum_catalog_search.py", import.meta.url))],
        { env: childEnv, timeout: 120_000, maxBuffer: 2_000_000, windowsHide: true, cwd: dirname(fileURLToPath(import.meta.url)) }, (error, stdout) => {
          let data = null;
          try { data = JSON.parse(String(stdout ?? "").trim().split(/\r?\n/).pop() || "null"); } catch { data = null; }
          // 시간 초과·강제 종료·비정상 종료로 마지막 JSON이 없으면 로그인 요청 뒤였는지 알 수 없으므로 정지(uncertain)로 본다.
          // Python을 시작하지 못한 경우(ENOENT)만 로그인 전이 확실해 정지하지 않는다. 재시도하지 않는다.
          const unclear = error && (!data || typeof data !== "object" || typeof data.loginStop !== "boolean") && error.code !== "ENOENT";
          if (data?.loginStop === true || unclear) {
            env.LOCAL_LOGIN_BLOCKED = "true";
            try { notify({ type: "LOGIN_STOP", reason: !unclear && LOGIN_STOP_REASONS.includes(data.loginStopReason) ? data.loginStopReason : "uncertain" }); } catch { /* 정지는 env로 유지 */ }
          }
          if (error) return resolve(null);
          resolve(data?.enabled && Array.isArray(data.results) ? data.results : null);
        });
      child.stdin.on("error", () => resolve(null));
      child.stdin.end(JSON.stringify(names) + "\n");
    } catch { resolve(null); }
  });
}

// 검색 결과 → 계획에 쓸 연결표 확장과 화면에 보일 사유. 자동 연결은 검증을 통과한 항목에만 한다.
export function applyEroumSearchResults(names, results, env = process.env, held = {}) {
  const notes = { ...held };
  if (!results) {
    for (const name of names) notes[name] = "이로움 검색을 하지 못했습니다(꺼짐·로그인 보류·통신 실패). 사람이 확인해 주세요.";
    return { entries: loadEroumDiscovered(env), notes };
  }
  const found = results.map(result => result?.entry).filter(Boolean);
  const entries = found.length ? saveEroumDiscovered(found, env) : loadEroumDiscovered(env);
  for (const result of results) {
    const name = norm(result?.query);
    if (!name || !names.includes(name)) continue;
    const candidates = Array.isArray(result.candidates) && result.candidates.length ? ` 찾은 후보: ${result.candidates.slice(0, 6).map(value => String(value).slice(0, 80)).join(", ")}.` : "";
    if (result.entry && mapProduct("eroum", { productName: name, quantity: 1 }, { entries }).reason?.includes("연결표와 정확히 일치")) {
      notes[name] = `이로움에서 상품을 찾았으나 연결표 형식 검증을 통과하지 못해 연결하지 않았습니다.${candidates}`;
    } else if (!result.entry) {
      notes[name] = `${String(result.hold ?? "자동 연결 조건을 만족하지 못했습니다.").slice(0, 200)}${candidates}`;
    }
  }
  return { entries, notes };
}

// 검색 대상: 발주처가 이로움(티에이치케이컴퍼니)으로 확정됐지만 연결표에 품명이 없는 PREPARE 행의 품명. 고객정보는 쓰지 않는다.
export function eroumSearchTargets(job, search = { entries: [] }) {
  const names = new Set();
  for (const row of Array.isArray(job?.rows) ? job.rows : []) {
    if (!row || typeof row !== "object" || vendorFor(row.sourceSystem || job.sourceSystem) !== "eroum" || (row.status && row.status !== "READY")) continue;
    const classification = classifyOrderRow(row);
    if (classification.partsOrder || classification.supplier !== EROUM_SUPPLIER) continue;
    const mapped = mapProduct("eroum", row, search);
    if (mapped.status === "HOLD" && mapped.reason.startsWith("상품 연결표와 정확히 일치")) names.add(norm(row.productName ?? row["품명"]));
  }
  names.delete("");
  return [...names];
}

// PREPARE에서만 검색한다. 저장된 확장은 스위치가 켜져 있을 때만 쓰며, 후보가 없거나 모호하면 사유와 후보를 HOLD 사유에 붙인다.
export async function withEroumDiscoveredCatalog(job, env = process.env, lookupProducts = lookupEroumProducts) {
  if (!eroumSearchEnabled(env) || isPartsOrder(job) || !Array.isArray(job?.rows) || job.executionMode !== "PREPARE") return job;
  let search = { entries: loadEroumDiscovered(env), notes: {} };
  if (job.rows.length <= 30 && !workbookProblem(job)) {
    const targets = eroumSearchTargets(job, search).slice(0, 30);
    const held = {}, names = [];
    for (const name of targets) {
      const hold = eroumPreSearchHold(name);
      if (hold) held[name] = hold; else names.push(name);
    }
    if (names.length) search = applyEroumSearchResults(names, await lookupProducts(names, { env }), env, held);
    else if (targets.length) search = { ...search, notes: held };
  }
  return withEroumCatalogSearch(job, search);
}

export { discoveredCatalogPath };

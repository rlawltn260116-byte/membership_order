// 연결표에 없는 보필 상품의 읽기 전용 검색 결과를 로컬 PC 파일에 저장·읽고, 검색 프로세스를 호출한다(12-29).
// 저장 파일에는 상품 연결 정보(품명·상품번호·옵션번호)만 있고 고객정보·계정·쿠키는 없다. 저장소 밖(로컬)에만 둔다.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { catalog, mapProduct } from "./b2b-orders.mjs";

const norm = value => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

export function discoveredCatalogPath(env = process.env) {
  return env.B2B_DISCOVERED_CATALOG || join(env.USERPROFILE || homedir(), ".membership-order", "b2b-discovered-catalog.json");
}

export function searchEnabled(env = process.env) {
  return env.ENABLE_B2B_HTTP_CART === "true" && env.ENABLE_BOFEEL_CATALOG_SEARCH === "true";
}

// 파일 값을 그대로 믿지 않는다. 형식이 맞고 기본 연결표와 겹치지 않는 항목만 쓴다(겹치면 기본 연결표가 우선).
export function usableEntries(entries, base = catalog.bofeel) {
  const taken = new Set(base.flatMap(item => item.names.map(norm)));
  const goods = new Set(base.map(item => item.goodsNo ?? item.it_id));
  const optionNumbers = new Set(base.flatMap(item => item.options.map(option => option.optionSno ?? option.io_id)));
  const usable = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== "object" || typeof entry.model !== "string" || !norm(entry.model) || entry.model.length > 80 ||
        !/^\d{6,20}$/.test(entry.goodsNo ?? "") || entry.holdReason || goods.has(entry.goodsNo) ||
        !Array.isArray(entry.names) || !entry.names.length || entry.names.length > 20 ||
        entry.names.some(name => typeof name !== "string" || !norm(name) || name.length > 200 || taken.has(norm(name))) ||
        !Array.isArray(entry.options) || !entry.options.length || entry.options.length > 60 ||
        entry.options.some(option => !option || typeof option.name !== "string" || option.name.length > 100 || !/^\d{1,12}$/.test(option.optionSno ?? "") || optionNumbers.has(option.optionSno)) ||
        new Set(entry.options.map(option => option.optionSno)).size !== entry.options.length ||
        new Set(entry.options.map(option => option.name)).size !== entry.options.length ||
        (entry.aliasOptions !== undefined && (typeof entry.aliasOptions !== "object" || entry.aliasOptions === null ||
          Object.entries(entry.aliasOptions).some(([alias, value]) => !entry.names.includes(alias) || typeof value !== "string")))) continue;
    entry.names.forEach(name => taken.add(norm(name)));
    entry.options.forEach(option => optionNumbers.add(option.optionSno));
    goods.add(entry.goodsNo);
    usable.push({ model: norm(entry.model), goodsNo: entry.goodsNo, names: [...new Set(entry.names.map(norm))],
      ...(entry.optionLabel ? { optionLabel: String(entry.optionLabel) } : {}),
      ...(entry.aliasOptions ? { aliasOptions: { ...entry.aliasOptions } } : {}),
      options: entry.options.map(option => ({ name: option.name, optionSno: option.optionSno })),
      discovered: { at: String(entry.discovered?.at ?? ""), source: String(entry.discovered?.source ?? "") } });
  }
  return usable;
}

// 저장 파일 전체(업체별 키). 없거나 깨졌으면 빈 객체다. 각 업체 값은 읽는 쪽이 다시 검증한다.
export function readDiscoveredFile(env = process.env) {
  const file = discoveredCatalogPath(env);
  if (!existsSync(file)) return {};
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

// 한 업체 항목만 바꾸고 다른 업체 항목(이로움·보필)은 그대로 둔다. 임시 파일에 쓴 뒤 바꿔 넣는다.
export function writeDiscoveredVendor(vendor, entries, env = process.env) {
  const file = discoveredCatalogPath(env);
  const data = { ...readDiscoveredFile(env), [vendor]: entries };
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "w" });
  renameSync(temp, file);
}

export function loadDiscovered(env = process.env, base = catalog.bofeel) {
  const file = discoveredCatalogPath(env);
  if (!existsSync(file)) return [];
  try { return usableEntries(JSON.parse(readFileSync(file, "utf8")).bofeel, base); } catch { return []; }
}

// 같은 상품번호는 새 조회 결과로 바꾸고 나머지는 보존한다. 임시 파일에 쓴 뒤 바꿔 넣는다.
export function saveDiscovered(entries, env = process.env, now = () => new Date().toISOString()) {
  const saved = loadDiscovered(env);
  const stamped = entries.map(entry => ({ ...entry, discovered: { at: now(), source: "보필몰 읽기 전용 검색(상세 상품명 정확 일치 1건·옵션 식별자 확인)" } }));
  const replaced = new Set(stamped.map(entry => entry.goodsNo));
  const merged = usableEntries([...saved.filter(entry => !replaced.has(entry.goodsNo)), ...stamped]);
  // 이로움 검색 항목(12-29)이 같은 파일에 있으면 보존한다.
  writeDiscoveredVendor("bofeel", merged, env);
  return merged;
}

// 로그인이 필요한 읽기 전용 검색은 이 프로세스(로컬 PC)에서만 한다. 계정은 자식 프로세스 환경으로만 넘기고 출력에 쓰지 않는다.
export async function lookupBofeelProducts(names, { env = process.env, execute = execFile } = {}) {
  if (!searchEnabled(env) || !names.length || names.length > 30 || env.LOCAL_LOGIN_BLOCKED === "true" ||
      !env.BOFEEL_LOGIN_ID || !env.BOFEEL_LOGIN_PASSWORD) return null;
  const childEnv = { ENABLE_B2B_HTTP_CART: env.ENABLE_B2B_HTTP_CART, ENABLE_BOFEEL_CATALOG_SEARCH: env.ENABLE_BOFEEL_CATALOG_SEARCH,
    BOFEEL_LOGIN_ID: env.BOFEEL_LOGIN_ID, BOFEEL_LOGIN_PASSWORD: env.BOFEEL_LOGIN_PASSWORD,
    PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" };
  for (const key of ["PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "LANG", "LOCAL_LOGIN_GUARD_FILE"]) if (env[key] !== undefined) childEnv[key] = env[key];
  return await new Promise(resolve => {
    try {
      const child = execute(env.B2B_HTTP_PYTHON || (process.platform === "win32" ? "python" : "python3"),
        ["-B", "-X", "utf8", fileURLToPath(new URL("./bofeel_catalog_search.py", import.meta.url))],
        { env: childEnv, timeout: 240_000, maxBuffer: 2_000_000, windowsHide: true, cwd: dirname(fileURLToPath(import.meta.url)) }, (error, stdout) => {
          if (error) return resolve(null);
          try { const data = JSON.parse(stdout); resolve(data?.enabled && Array.isArray(data.results) ? data.results : null); } catch { resolve(null); }
        });
      child.stdin.on("error", () => resolve(null));
      child.stdin.end(JSON.stringify(names) + "\n");
    } catch { resolve(null); }
  });
}

// 검색 결과 → 계획에 쓸 연결표 확장과 화면에 보일 사유. 자동 연결은 검증을 통과한 항목에만 한다.
export function applySearchResults(names, results, env = process.env) {
  const notes = {};
  if (!results) {
    for (const name of names) notes[name] = "보필몰 검색을 하지 못했습니다(꺼짐·로그인 보류·통신 실패). 사람이 확인해 주세요.";
    return { entries: [], notes };
  }
  const found = results.map(result => result?.entry).filter(Boolean);
  const stored = found.length ? saveDiscovered(found, env) : loadDiscovered(env);
  const entries = stored;
  for (const result of results) {
    const name = norm(result?.query);
    if (!name) continue;
    if (result.entry && mapProduct("bofeel", { productName: name, quantity: 1 }, { entries }).reason?.includes("연결표와 정확히 일치")) {
      notes[name] = "보필몰에서 상품을 찾았으나 연결표 형식 검증을 통과하지 못해 연결하지 않았습니다.";
    } else if (!result.entry) {
      const candidates = Array.isArray(result.candidates) && result.candidates.length ? ` 찾은 후보: ${result.candidates.slice(0, 6).join(", ")}.` : "";
      notes[name] = `${String(result.hold ?? "자동 연결 조건을 만족하지 못했습니다.").slice(0, 200)}${candidates}`;
    }
  }
  return { entries, notes };
}

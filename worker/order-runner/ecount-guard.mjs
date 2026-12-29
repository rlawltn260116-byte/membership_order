// 이카운트 업체(세비앙·명성실버케어·에이엠이) 작업은 이번 단계에서 주문서 내용 확인용으로만 저장한다.
// 화면 단추·승인 함수·대기열·회사 PC 감시기·예전 GitHub Actions 실행 경로가 모두 이 한 곳의 판별을 쓴다.
// 다른 모듈을 가져오지 않는 순수 함수라 브라우저·감시기·워커 어디서나 가져올 수 있다.
export const ECOUNT_VENDOR_NAMES = Object.freeze(["세비앙", "명성실버케어", "에이엠이"]);
export const ECOUNT_PENDING_NOTICE = "이카운트 주문 저장 기능은 준비 중입니다. 이 작업은 주문서 내용 확인용으로만 저장되며 금액 확인·승인·주문 확정을 할 수 없습니다.";
export const ECOUNT_SUBMIT_BLOCK = `${ECOUNT_PENDING_NOTICE} 이카운트 업체 작업은 자동 준비·제출 대상이 아닙니다.`;

const norm = (value) => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

// 이카운트 업체 이름이면 그 이름, 아니면 null.
export function ecountVendorOf(value) {
  const name = norm(value);
  return ECOUNT_VENDOR_NAMES.includes(name) ? name : null;
}

// 작업 업체나 행 업체 중 하나라도 이카운트 업체이면 이카운트 작업이다(다른 업체 행이 섞여도 막는 쪽으로 본다).
export function isEcountJob(job) {
  if (!job || typeof job !== "object") return false;
  if (ecountVendorOf(job.sourceSystem)) return true;
  const rows = Array.isArray(job.rows) ? job.rows : Object.values(job.rows ?? {});
  return rows.some((row) => row && ecountVendorOf(row.sourceSystem));
}

// 이카운트 작업이면 제출·승인·금액 확인을 막는 문구, 아니면 null.
export function ecountSubmissionBlock(job) {
  return isEcountJob(job) ? ECOUNT_SUBMIT_BLOCK : null;
}

// 이카운트 작업이 제출·승인·실행 대기 상태로 바뀌려는 저장(트랜잭션)을 막는 판별. 완료 표시(사람이 포털에서 직접 주문한 뒤)는 막지 않는다.
export const ECOUNT_BLOCKED_STATUSES = Object.freeze(["QUEUED", "RUNNING", "AWAITING_REVIEW", "REVIEWED", "SUBMIT_QUEUED"]);
export function ecountTransitionProblem(job) {
  if (!isEcountJob(job)) return null;
  const blocked = ECOUNT_BLOCKED_STATUSES.includes(job.status) || job.executionMode === "SUBMIT" ||
    job.dashboardReview?.finalSubmissionApproved === true || job.dashboardApproval?.approved === true;
  return blocked ? ECOUNT_SUBMIT_BLOCK : null;
}

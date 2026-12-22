// 주문 작업 목록의 체크박스 선택과 삭제 안전 판정. 화면과 저장 로직이 같은 규칙을 쓴다.
const WORKER_BUSY_STATUSES = ['QUEUED', 'RUNNING', 'SUBMIT_QUEUED'];

// 실제 주문 제출 기록이 있는지 본다. submission 객체가 있거나 보고에 주문 번호·제출 시각·제출 상태가 있으면 기록으로 본다.
export function hasSubmissionRecord(job) {
  if (!job) return false;
  if (job.submission) return true;
  const report = job.report ?? {};
  const details = Array.isArray(report.details) ? report.details : Object.values(report.details ?? {});
  return Number(report.submittedRows) > 0 ||
    details.some(row => row && (row.orderNumber || row.submittedAt || ['SUBMITTING', 'UNKNOWN', 'SUBMITTED'].includes(row.submissionState)));
}

// 삭제할 수 없으면 이유 문구를, 삭제할 수 있으면 null을 돌려준다.
export function jobDeleteBlock(job) {
  if (!job) return '작업을 찾을 수 없습니다.';
  if (WORKER_BUSY_STATUSES.includes(job.status)) return '회사 PC가 처리 중인 작업이라 삭제할 수 없습니다.';
  if (job.status === 'COMPLETED') return '주문이 완료된 작업이라 삭제할 수 없습니다.';
  if (hasSubmissionRecord(job)) return '실제 주문 제출 기록이 있어 삭제할 수 없습니다.';
  return null;
}

export function selectableJobIds(jobs) {
  return jobs.filter(job => !jobDeleteBlock(job)).map(job => job.id);
}

// 머리글 전체 선택 체크박스의 상태. 보이는 행 중 선택 가능한 행만 센다.
export function selectAllState(visibleJobs, selectedIds) {
  const selectable = selectableJobIds(visibleJobs);
  const selected = selectable.filter(id => selectedIds.has(id)).length;
  return {
    selectable: selectable.length,
    selected,
    checked: selectable.length > 0 && selected === selectable.length,
    indeterminate: selected > 0 && selected < selectable.length,
  };
}

// 전체 선택이면 보이는 선택 가능한 행을 모두 해제하고, 아니면 모두 선택한다. 보이지 않는 선택은 그대로 둔다.
export function toggleSelectAll(visibleJobs, selectedIds) {
  const next = new Set(selectedIds);
  const selectable = selectableJobIds(visibleJobs);
  const allSelected = selectable.length > 0 && selectable.every(id => next.has(id));
  for (const id of selectable) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

// 선택 집합에서 지금 삭제할 수 있는 작업만 남긴다.
export function deletableSelection(jobs, selectedIds) {
  return jobs.filter(job => selectedIds.has(job.id) && !jobDeleteBlock(job));
}

// 삭제가 건드릴 경로를 계산한다. 감사 기록과 주문 원장은 포함하지 않는다.
export function deleteTargets(root, ids) {
  const wanted = new Set(ids);
  const firstJobs = root?.['center-queue']?.firstJobs ?? {};
  const firstJobKeys = Object.entries(firstJobs).filter(([, jobId]) => wanted.has(jobId)).map(([key]) => key);
  const centerIds = ids.flatMap(id => (root?.jobs?.[id]?.rows ?? []).filter(row => row?.centerQueueId).map(row => row.centerQueueId));
  return {
    jobPaths: ids.map(id => `jobs/${id}`),
    firstJobPaths: firstJobKeys.map(key => `center-queue/firstJobs/${key}`),
    centerIds,
  };
}

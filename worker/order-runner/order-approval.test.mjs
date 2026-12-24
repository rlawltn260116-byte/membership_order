import test from "node:test";
import assert from "node:assert/strict";
import { approvalTimeStatus, approvalHoldReason, APPROVAL_HOLD_REASONS } from "./order-approval.mjs";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const at = ms => new Date(NOW + ms).toISOString();

test("승인 시각 경계: 미래 2분 이내·30분 이내만 통과한다", () => {
  assert.equal(approvalTimeStatus(at(0), NOW), "ok");
  assert.equal(approvalTimeStatus(at(1_400), NOW), "ok");
  assert.equal(approvalTimeStatus(at(120_000), NOW), "ok");
  assert.equal(approvalTimeStatus(at(120_001), NOW), "future");
  assert.equal(approvalTimeStatus(at(-30 * 60_000), NOW), "ok");
  assert.equal(approvalTimeStatus(at(-30 * 60_000 - 1), NOW), "expired");
});

test("잘못된 승인 시각은 보류한다", () => {
  for (const value of [undefined, null, "", "시각아님", {}, NaN]) assert.equal(approvalTimeStatus(value, NOW), "invalid");
  assert.equal(approvalTimeStatus(at(0), NaN), "invalid");
});

test("보류 문구는 원인별로 나뉘고 다른 증명이 틀리면 시각이 맞아도 증명 문구가 우선한다", () => {
  const ok = { proofValid: true, contentProofValid: true, timeStatus: "ok" };
  assert.equal(approvalHoldReason({ ...ok, proofValid: false }), APPROVAL_HOLD_REASONS.proof);
  assert.equal(approvalHoldReason({ ...ok, proofValid: false, contentProofValid: false, timeStatus: "future" }), APPROVAL_HOLD_REASONS.proof);
  assert.equal(approvalHoldReason({ ...ok, contentProofValid: false }), APPROVAL_HOLD_REASONS.content);
  assert.equal(approvalHoldReason({ ...ok, timeStatus: "future" }), APPROVAL_HOLD_REASONS.future);
  assert.equal(approvalHoldReason({ ...ok, timeStatus: "expired" }), APPROVAL_HOLD_REASONS.expired);
  assert.equal(approvalHoldReason({ ...ok, timeStatus: "invalid" }), APPROVAL_HOLD_REASONS.expired);
  assert.match(APPROVAL_HOLD_REASONS.proof, /승인 코드가 회사 PC에 저장된 코드와 다릅니다/);
  assert.match(APPROVAL_HOLD_REASONS.content, /주문 내용이나 금액이 바뀌었습니다/);
  assert.match(APPROVAL_HOLD_REASONS.future, /시계/);
  for (const text of Object.values(APPROVAL_HOLD_REASONS)) assert.doesNotMatch(text, /검토 수락/);
});

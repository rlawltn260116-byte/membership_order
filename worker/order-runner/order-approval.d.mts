export type ApprovedAmount = { settlePrice: number; deliveryCharge: number };
export function approvedAmount(detail: unknown): ApprovedAmount | null;
export function groupApprovedAmount(job: unknown, lineNos: number[]): ApprovedAmount | null;
export const APPROVED_AMOUNT_MISSING: string;
export const APPROVED_AMOUNT_TEXT_MISMATCH: string;
export function approvalAmountProblem(job: unknown): string | null;
export function submissionContent(job: unknown): string;

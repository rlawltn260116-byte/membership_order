export const ECOUNT_VENDOR_NAMES: readonly string[];
export const ECOUNT_PENDING_NOTICE: string;
export const ECOUNT_SUBMIT_BLOCK: string;
export function ecountVendorOf(value: unknown): string | null;
export function isEcountJob(job: unknown): boolean;
export function ecountSubmissionBlock(job: unknown): string | null;
export const ECOUNT_BLOCKED_STATUSES: readonly string[];
export function ecountTransitionProblem(job: unknown): string | null;

export const RECIPIENT_RETENTION_DAYS: number;
export const RECIPIENT_PURGED_LABEL: string;
export const RECIPIENT_PURGED_BLOCK: string;
export const RECIPIENT_RETENTION_LIMIT: number;
export type RetentionKeepReason = 'IN_PROGRESS' | 'UNRESOLVED' | 'NO_COMPLETION_TIME';
export const RETENTION_KEEP_LABELS: Readonly<Record<RetentionKeepReason, string>>;
export type RecipientPurge = { purgedAt: string; completedAt?: string; retentionDays: number; by?: string };
export function parseTime(value: unknown): number | null;
export function isRecipientPurged(job: unknown): boolean;
export function completionTime(job: unknown): number | null;
export function retentionDecision(id: string, job: unknown, now?: number | Date, root?: unknown): {
  action: 'PURGE' | 'KEEP' | 'SKIP'; reason: string; completedAt?: string;
};
export type RetentionSummary = {
  retentionDays: number; due: number; dueIds: string[]; alreadyPurged: number; keptTotal: number;
  kept: Record<RetentionKeepReason, number>; keptIds: Record<RetentionKeepReason, string[]>;
};
export function retentionSummary(root: unknown, now?: number | Date): RetentionSummary;
export function purgeJobRecipient<T>(job: T, purgedAt: string, completedAt?: string): Record<string, unknown>;
export function purgeCenterEntry<T>(entry: T, purgedAt: string): Record<string, unknown>;
export function applyRecipientRetention<T>(root: T, now?: Date | string | number, options?: { limit?: number }): { root: T; purgedIds: string[] };
export function recipientDisplayRows<R>(job: { rows?: R[] | Record<string, R> | null; recipientPurge?: unknown } | null | undefined): R[];
export function purgedFilename(job: unknown): string;

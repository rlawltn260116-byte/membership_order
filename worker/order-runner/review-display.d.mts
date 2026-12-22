export type ReviewDetail = { lineNo: number; status: string; orderGroup?: number; vendor?: string; reason?: string };
export function formatWon(value?: number): string;
export function reviewReason(reason?: string, grouped?: boolean): string;
export function reviewGroups<D extends ReviewDetail, R extends { lineNo: number }>(details?: D[], rows?: R[]): Array<{
  key: string; orderGroup: number | null; status: string; amountConflict: boolean;
  amounts: { total: number; fee: number } | null;
  entries: Array<{ detail: D; row: R | undefined }>;
}>;

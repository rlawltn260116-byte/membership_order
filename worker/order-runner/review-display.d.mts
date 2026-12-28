export type ReviewDetail = { lineNo: number; status: string; orderGroup?: number; vendor?: string; reason?: string };
export function textAmounts(detail: { reason?: string } | null | undefined): Array<{ total: number; fee: number }>;
export function formatWon(value?: number): string;
export function reviewReason(reason?: string, grouped?: boolean): string;
export function reviewGroups<D extends ReviewDetail, R extends { lineNo: number }>(details?: D[], rows?: R[]): Array<{
  key: string; orderGroup: number | null; status: string; amountConflict: boolean;
  amounts: { total: number; fee: number; installation?: number; remoteArea?: number } | null;
  entries: Array<{ detail: D; row: R | undefined }>;
}>;
export const HEARTBEAT_STALE_MS: number;
export function workerHeartbeatView(status: { lastSeenAt?: string; state?: string } | null | undefined, now?: number): {
  tone: 'ok' | 'stale' | 'unknown'; label: string; minutes: number | null;
};
export type ReviewRowLike = { lineNo: number; recipientName?: string; recipientPhone?: string; zipcode?: string; address?: string; addressDetail?: string; destination?: string; option?: string; quantity?: string };
export type ReviewDetailLike = ReviewDetail & { postcodeDecision?: string; optionName?: string; quantity?: number };
export type RecipientView = { name: string; phone: string; postcode: string; address: string };
export function confirmedPostcode(detail?: { postcodeDecision?: string } | null, row?: { zipcode?: string } | null): string;
export function recipientView(row?: ReviewRowLike | null, detail?: ReviewDetailLike | null): RecipientView;
export function recipientDifferences(entry: { row?: ReviewRowLike; detail: ReviewDetailLike }, header: RecipientView): { name: boolean; phone: boolean; address: boolean };
export function destinationRedundant(row?: ReviewRowLike | null): boolean;
export function siteOptionLabel(optionName?: string): string;
export function siteOptionNote(sheetOption?: string, optionName?: string): string;
export function quantityMismatch(row?: ReviewRowLike | null, detail?: ReviewDetailLike | null): { sheet: string; site: number } | null;
export function readyReasonExtra(reason?: string): string;
export function shippingFeeLabel(fee?: number): string;
export function reviewCardView<D extends ReviewDetailLike, R extends ReviewRowLike>(group: { entries: Array<{ detail: D; row: R | undefined }> }): {
  header: RecipientView;
  entries: Array<{ detail: D; row: R | undefined; view: RecipientView; differs: { name: boolean; phone: boolean; address: boolean };
    showDestination: boolean; siteOption: string; quantityMismatch: { sheet: string; site: number } | null; readyExtra: string }>;
};
export function quantityText(value?: string | number | null): string;

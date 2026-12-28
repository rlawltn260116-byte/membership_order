export function sourceRowKey(vendor: string, row: unknown, job?: unknown): string;
export function bofeelOnlyJob(job: { sourceSystem?: string; orderKind?: string; rows?: { sourceSystem?: string; orderKind?: string }[] } | null | undefined): boolean;
export function eroumPreparationJob(job: unknown, env?: NodeJS.ProcessEnv): boolean;
export function runnableHttpJob(job: unknown, env?: NodeJS.ProcessEnv): boolean;
export function usesHttp(job: { sourceSystem?: string; rows?: { sourceSystem?: string }[] }, env?: NodeJS.ProcessEnv): boolean;
export function httpSubmitAllowed(vendor: string, env?: NodeJS.ProcessEnv): boolean;
export function splitDestination(value: string, vendor?: string): { name: string; address: string } | null;
export function publicLedgerRowKey(sourceKey: string, secret: string): string;
export function ledgerReservation(used: string[], requestId: string, sourceKeys: string[], secret: string): string[] | null;

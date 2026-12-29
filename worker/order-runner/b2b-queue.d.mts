export function prepareHttpJob(job: unknown, options?: {
  env?: NodeJS.ProcessEnv;
  lookupProducts?: (names: string[], options?: { env?: NodeJS.ProcessEnv }) => Promise<unknown[] | null>;
  lookupEroumProducts?: (names: string[], options?: { env?: NodeJS.ProcessEnv }) => Promise<unknown[] | null>;
  readSubmissions?: () => Promise<Record<string, { state?: string; orderNumber?: string; submittedAt?: string }> | null>;
  reserveLedger?: (requestId: string, sourceKey: string | string[]) => Promise<boolean>;
  lockRow?: (lineNo: number) => Promise<boolean>;
  record?: (lineNo: number, value: { state: "SUBMITTED" | "UNKNOWN"; orderNumber?: string; submittedAt?: string; reason?: string }) => Promise<void>;
}): Promise<{ canSubmit: boolean; preparedRows?: unknown[]; details: Array<{
  lineNo: number; status: "READY" | "HOLD" | "FAILED"; reason: string; reviewNotes?: string[]; vendor?: string;
  productId?: string; quantity?: number; orderGroup?: number; addressMode?: string;
  submissionReady?: boolean; orderNumber?: string; submittedAt?: string;
  submissionState?: string; optionName?: string; postcodeDecision?: string;
}> }>;

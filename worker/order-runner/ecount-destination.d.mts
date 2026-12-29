import type { CenterContext } from "./b2b-destination.mjs";
export const ECOUNT_VENDORS: readonly string[];
export const ECOUNT_HOLD_REASON: string;
export const ECOUNT_FORMS: Readonly<Record<string, string>>;
export function ecountTail(text: string): { form: string; name: string; address: string } | null;
export function analyzeEcountDestination(value: string, vendor: string, context?: CenterContext): {
  status: "READY" | "HOLD"; name: string; address: string; reason: string;
  originalDestination: string; normalizationNotes: string[];
  centerName: string; centerNameReason: string; recipientSource: string; centerOrder: boolean; centerOrderEvidence: string[];
  baseReason?: string; ecountForm: string; ecountRule: string;
};

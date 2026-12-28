export type ScheduleEntry = { id: string; vendor: string; displayName: string; appChannel?: string; round?: string; method: string; orderDeadline?: string | null; receiptDeadline?: string | null; url?: string; statementChannel?: string; note?: string; hidden?: boolean };
export type ScheduleSettings = {version: number; entries: ScheduleEntry[]; history: {at: string; by: string; byName?: string; summary: string; changed: string[]}[]};
export const METHODS: string[];
export function entryId(entry: Partial<ScheduleEntry>): string;
export function defaultSchedule(): ScheduleEntry[];
export function validateEntries(entries: unknown): ScheduleEntry[];
export function readSchedule(value: unknown): ScheduleSettings;
export function changeSchedule(current: unknown, expectedVersion: number, entries: ScheduleEntry[], actor: string, at: string, summary: string): ScheduleSettings;
export function mergeMenuOrder(saved: unknown, defaults: string[]): string[];

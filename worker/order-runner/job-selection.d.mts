export type SelectableJob = { id: string; status?: string; submission?: unknown; report?: unknown; rows?: unknown[]; filename?: string };
export function hasSubmissionRecord(job: SelectableJob | null | undefined): boolean;
export function jobDeleteBlock(job: SelectableJob | null | undefined): string | null;
export function selectableJobIds(jobs: SelectableJob[]): string[];
export function selectAllState(visibleJobs: SelectableJob[], selectedIds: Set<string>): { selectable: number; selected: number; checked: boolean; indeterminate: boolean };
export function toggleSelectAll(visibleJobs: SelectableJob[], selectedIds: Set<string>): Set<string>;
export function deletableSelection<T extends SelectableJob>(jobs: T[], selectedIds: Set<string>): T[];
export function deleteTargets(root: Record<string, unknown>, ids: string[]): { jobPaths: string[]; firstJobPaths: string[]; centerIds: string[] };

/** The fields of `gh pr list --json` that the precheck reads. */
export interface DependabotPr {
  number: number;
  title: string;
  url: string;
  author?: { login?: string } | null;
  headRefName?: string;
  createdAt?: string;
  updatedAt?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  autoMergeRequest?: object | null;
  statusCheckRollup?: Array<{
    name?: string;
    context?: string;
    status?: string;
    conclusion?: string;
    state?: string;
  }> | null;
  labels?: Array<{ name: string }> | null;
}

export type TriageReason =
  | "major_bump"
  | "ci_failed"
  | "merge_conflict"
  | "stale_without_automerge"
  | "stale_with_pending_ci";

export interface TriageResult {
  number: number;
  title: string;
  url: string;
  needsTriage: boolean;
  reasons: TriageReason[];
  failingChecks: string[];
}

export function classifyDependabotPr(
  pr: DependabotPr,
  nowMs: number,
  options?: { staleHours?: number },
): TriageResult;

export function evaluateDependabotPrs(
  prs: DependabotPr[],
  nowMs: number,
  options?: { staleHours?: number },
): TriageResult[];

export function main(
  argv?: string[],
  env?: Record<string, string | undefined>,
  deps?: {
    gh?: (args: string[]) => string;
    sleep?: (ms: number) => Promise<unknown>;
    now?: () => number;
  },
): Promise<0 | 1 | 2>;

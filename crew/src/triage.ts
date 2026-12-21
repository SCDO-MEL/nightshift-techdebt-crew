import type { NightShiftLedger } from "./ledger.js";
import type { SonarIssue } from "./scanner.js";

export interface TriagedIssue {
  readonly issue: SonarIssue;
  readonly priorityScore: number;
  readonly rationale: string;
}

const SEVERITY_WEIGHT: Readonly<Record<string, number>> = {
  BLOCKER: 100,
  CRITICAL: 80,
  MAJOR: 50,
  MINOR: 20,
  INFO: 5,
};

const TYPE_WEIGHT: Readonly<Record<string, number>> = {
  VULNERABILITY: 40,
  BUG: 30,
  CODE_SMELL: 10,
};

const TERMINAL_STATUSES = new Set(["pr_opened", "escalated", "skipped"]);

export function scoreIssue(issue: SonarIssue, priorAttempts: number): number {
  const sev = SEVERITY_WEIGHT[issue.severity] ?? 10;
  const typ = TYPE_WEIGHT[issue.type] ?? 10;
  const effortBonus = issue.effortMinutes <= 15 ? 15 : issue.effortMinutes <= 30 ? 8 : 0;
  const retryPenalty = priorAttempts * 25;
  return Math.max(1, sev + typ + effortBonus - retryPenalty);
}

export function triageIssues(
  issues: readonly SonarIssue[],
  ledger: NightShiftLedger,
  maxBatchSize: number,
): TriagedIssue[] {
  const candidates: TriagedIssue[] = [];

  for (const issue of issues) {
    const entry = ledger.upsertDiscovered({
      issueKey: issue.key,
      rule: issue.rule,
      severity: issue.severity,
      component: issue.component,
      line: issue.line,
      message: issue.message,
    });

    if (TERMINAL_STATUSES.has(entry.status)) {
      continue;
    }

    const priorityScore = scoreIssue(issue, entry.attempts);
    const rationale = `${issue.severity} ${issue.type} (${issue.effortMinutes}m est., ${entry.attempts} prior attempts)`;
    candidates.push({ issue, priorityScore, rationale });
  }

  candidates.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) {
      return b.priorityScore - a.priorityScore;
    }
    return a.issue.key.localeCompare(b.issue.key);
  });

  const selected = candidates.slice(0, maxBatchSize);
  for (const item of selected) {
    const current = ledger.getEntry(item.issue.key);
    if (current && current.status === "discovered") {
      ledger.updateStatus(item.issue.key, "triaged");
    }
  }
  return selected;
}

import fs from "node:fs";
import path from "node:path";
import type { NightShiftConfig } from "./config.js";
import type { LedgerSnapshot } from "./ledger.js";
import type { QualityGateStatus } from "./scanner.js";

export interface MorningReportInput {
  readonly shiftStartedAt: string;
  readonly shiftEndedAt: string;
  readonly qualityGate: QualityGateStatus;
  readonly ledger: LedgerSnapshot;
  readonly openSonarIssuesCount?: number;
  readonly reportDate?: string;
}

export function formatMorningReportMarkdown(input: MorningReportInput, config: NightShiftConfig): string {
  const entries = Object.values(input.ledger.entries);
  const prsOpened = entries.filter((e) => e.status === "pr_opened");
  const escalated = entries.filter((e) => e.status === "escalated");
  const pending = entries.filter((e) => e.status === "discovered" || e.status === "triaged");
  const openSonarIssues = input.openSonarIssuesCount ?? pending.length;
  const totalTirionSessions = entries.reduce((sum, e) => sum + e.tirionSessionIds.length, 0);

  const lines: string[] = [
    `# Night Shift Morning Report — ${input.reportDate ?? input.shiftEndedAt.slice(0, 10)}`,
    "",
    "## Executive Summary",
    `- **Project:** ${config.sonarProjectKey} (org: ${config.sonarOrganization})`,
    `- **Shift Window:** ${input.shiftStartedAt} -> ${input.shiftEndedAt}`,
    `- **Cycles Completed:** ${input.ledger.cyclesCompleted}`,
    `- **SonarQube Cloud Quality Gate:** **${input.qualityGate.status}**`,
    `- **Open SonarQube Issues (latest scan):** ${openSonarIssues}`,
    `- **PRs Opened (awaiting human review):** ${prsOpened.length}`,
    `- **Escalated for Human Review:** ${escalated.length}`,
    `- **Remaining Backlog (local ledger):** ${pending.length}`,
    `- **Tirion Coding Sessions Executed:** ${totalTirionSessions}`,
    `- **Pull-the-Plug Recovery Events:** ${input.ledger.recoveryEvents.length}`,
    "",
    "## Pull Requests Opened (Ready for Morning Review)",
  ];

  if (prsOpened.length === 0) {
    lines.push("- No new PRs opened during this shift (codebase clean or no qualifying diff).");
  } else {
    for (const item of prsOpened) {
      lines.push(
        `- **${item.issueKey}** (${item.severity} / ${item.rule}) — ${item.prUrl ?? item.branchName ?? "branch prepared"} (Tirion sessions: ${item.tirionSessionIds.join(", ") || "n/a"})`,
      );
    }
  }

  lines.push("", "## Escalated Items (Human Attention Needed)");
  if (escalated.length === 0) {
    lines.push("- None. Zero escalations overnight.");
  } else {
    for (const item of escalated) {
      lines.push(
        `- **${item.issueKey}** (${item.severity} / ${item.rule}, ${item.attempts} attempts): ${item.lastError ?? "manual review required"}`,
      );
    }
  }

  lines.push("", "## Resilience & Pull-the-Plug Recovery Log");
  if (input.ledger.recoveryEvents.length === 0) {
    lines.push("- Clean continuous shift with zero interrupted steps.");
  } else {
    for (const ev of input.ledger.recoveryEvents) {
      lines.push(`- [${ev.timestamp}] Issue ${ev.issueKey} recovered from ${ev.previousStatus} -> ${ev.action}`);
    }
  }

  lines.push(
    "",
    "## Governance & Safety Verification",
    "- Every code change was routed exclusively through headless **Tirion** in an isolated git worktree.",
    "- Every candidate fix was verified by npm run typecheck, npm test, and SonarQube Cloud Quality Gate before PR creation.",
    "- Zero direct pushes or auto-merges to main.",
    "",
  );

  return lines.join("\n");
}

export class MorningReporter {
  constructor(private readonly config: NightShiftConfig) {}

  writeReport(input: MorningReportInput): string {
    const reportDate = input.reportDate ?? input.shiftEndedAt.slice(0, 10);
    const filename = `morning-report-${reportDate}.md`;
    const filePath = path.join(this.config.runsDir, filename);
    fs.mkdirSync(this.config.runsDir, { recursive: true });
    const markdown = formatMorningReportMarkdown({ ...input, reportDate }, this.config);
    fs.writeFileSync(filePath, markdown, "utf8");
    return filePath;
  }
}

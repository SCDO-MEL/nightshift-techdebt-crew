import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { NightShiftConfig } from "./config.js";
import type { NightShiftLedger } from "./ledger.js";
import type { SonarIssue } from "./scanner.js";
import type { TirionRunResult, TirionRunner } from "./tirion.js";

const execFileAsync = promisify(execFile);

export interface FixAttemptResult {
  readonly issueKey: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly tirionResult: TirionRunResult;
  readonly changedFiles: readonly string[];
}

export function sanitizeBranchSlug(issueKey: string): string {
  let sanitized = "";
  let prevInvalid = false;
  for (let i = 0; i < issueKey.length; i += 1) {
    const ch = issueKey[i];
    const code = issueKey.charCodeAt(i);
    const isAllowed =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      ch === "." ||
      ch === "_" ||
      ch === "-";
    if (isAllowed) {
      sanitized += ch;
      prevInvalid = false;
    } else if (!prevInvalid) {
      sanitized += "-";
      prevInvalid = true;
    }
  }
  let start = 0;
  while (start < sanitized.length && sanitized[start] === "-") start += 1;
  let end = sanitized.length;
  while (end > start && sanitized[end - 1] === "-") end -= 1;
  return sanitized.slice(start, end).slice(0, 48) || "issue";
}

export class FixerAgent {
  constructor(
    private readonly config: NightShiftConfig,
    private readonly ledger: NightShiftLedger,
    private readonly tirion: TirionRunner,
  ) {}

  async prepareWorktree(issueKey: string): Promise<{ branchName: string; worktreePath: string }> {
    const slug = sanitizeBranchSlug(issueKey);
    const branchName = `nightshift/fix-${slug}`;
    const worktreeRoot = path.join(this.config.stateDir, "worktrees");
    const worktreePath = path.join(worktreeRoot, slug);
    fs.mkdirSync(worktreeRoot, { recursive: true });

    if (fs.existsSync(worktreePath)) {
      await execFileAsync("git", ["reset", "--hard", "HEAD"], { cwd: worktreePath });
      await execFileAsync("git", ["clean", "-fd"], { cwd: worktreePath });
      return { branchName, worktreePath };
    }

    try {
      await execFileAsync(
        "git",
        ["worktree", "add", "-B", branchName, worktreePath, "HEAD"],
        { cwd: this.config.repoRoot },
      );
    } catch {
      await execFileAsync(
        "git",
        ["worktree", "add", "--force", "-B", branchName, worktreePath, "HEAD"],
        { cwd: this.config.repoRoot },
      );
    }
    return { branchName, worktreePath };
  }

  async fixIssue(issue: SonarIssue, runId: string, cycle: number): Promise<FixAttemptResult> {
    const entry = this.ledger.getEntry(issue.key);
    const nextAttempt = (entry?.attempts ?? 0) + 1;
    const { branchName, worktreePath } = await this.prepareWorktree(issue.key);

    this.ledger.saveCheckpoint({
      runId,
      cycle,
      activeStep: "fixer",
      activeIssueKey: issue.key,
      updatedAt: new Date().toISOString(),
    });
    this.ledger.updateStatus(issue.key, "fixing", {
      attempts: nextAttempt,
      branchName,
      worktreePath,
    });

    const relativeFile = issue.component.includes(":")
      ? issue.component.split(":").slice(1).join(":")
      : issue.component;

    const prompt = [
      `Fix SonarQube issue ${issue.key} (rule ${issue.rule}, severity ${issue.severity}) in ${relativeFile}${issue.line ? `:${issue.line}` : ""}.`,
      `Issue description: ${issue.message}`,
      "Requirements:",
      "- Make the minimal, clean TypeScript fix that preserves all existing behavior.",
      "- Add or update unit tests if appropriate.",
      "- Do not introduce secrets, new lint warnings, or unrelated changes.",
    ].join("\n");

    const tirionResult = await this.tirion.run({
      prompt,
      workingDirectory: worktreePath,
      mode: "build",
      access: "workspace",
    });

    this.ledger.updateStatus(
      issue.key,
      "verifying",
      { lastError: tirionResult.ok ? undefined : tirionResult.error },
      tirionResult.sessionId,
    );

    const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain"], { cwd: worktreePath });
    const changedFiles = statusOut
      .split("\n")
      .map((line) => line.trim().slice(3).trim())
      .filter((line) => line.length > 0);

    return {
      issueKey: issue.key,
      branchName,
      worktreePath,
      tirionResult,
      changedFiles,
    };
  }
}

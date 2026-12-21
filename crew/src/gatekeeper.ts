import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LocalSandbox } from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.js";
import type { FixAttemptResult } from "./fixer.js";
import type { NightShiftLedger } from "./ledger.js";
import type { QualityGateStatus, SonarIssue, SonarScanner } from "./scanner.js";

const execFileAsync = promisify(execFile);

export interface VerificationOutcome {
  readonly passed: boolean;
  readonly typecheckPassed: boolean;
  readonly testsPassed: boolean;
  readonly qualityGateStatus: string;
  readonly prUrl?: string;
  readonly escalated: boolean;
  readonly reason: string;
}

export interface CommandExecutor {
  run(command: string, args: readonly string[], cwd: string): Promise<{ ok: boolean; output: string }>;
}

export class DefaultCommandExecutor implements CommandExecutor {
  async run(command: string, args: readonly string[], cwd: string): Promise<{ ok: boolean; output: string }> {
    try {
      const { stdout, stderr } = await execFileAsync(command, [...args], {
        cwd,
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { ok: true, output: `${stdout}${stderr}`.trim() };
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        output: `${execErr.stdout ?? ""}${execErr.stderr ?? ""}${execErr.message ?? ""}`.trim(),
      };
    }
  }
}

export class GatekeeperAgent {
  private readonly sandbox: LocalSandbox;

  constructor(
    private readonly config: NightShiftConfig,
    private readonly ledger: NightShiftLedger,
    private readonly scanner: SonarScanner,
    private readonly executor: CommandExecutor = new DefaultCommandExecutor(),
  ) {
    this.sandbox = new LocalSandbox(config.repoRoot);
  }

  describeSandboxMode(): string {
    return this.sandbox.mode;
  }

  async runBaselineHealthCheck(
    runId: string,
    cycle: number,
  ): Promise<{ passed: boolean; typecheckPassed: boolean; testsPassed: boolean; sandboxMode: string }> {
    this.ledger.saveCheckpoint({
      runId,
      cycle,
      activeStep: "gatekeeper",
      updatedAt: new Date().toISOString(),
    });
    const typecheck = await this.executor.run("npm", ["run", "typecheck"], this.config.repoRoot);
    const tests = typecheck.ok
      ? await this.executor.run("npm", ["test"], this.config.repoRoot)
      : { ok: false, output: "Skipped tests because typecheck failed" };
    return {
      passed: typecheck.ok && tests.ok,
      typecheckPassed: typecheck.ok,
      testsPassed: tests.ok,
      sandboxMode: this.sandbox.mode,
    };
  }

  private isQualityGatePassing(gate: QualityGateStatus): boolean {
    if (gate.status === "OK") return true;
    if (gate.status === "NONE" && this.config.allowNoneQualityGate) return true;
    return false;
  }

  async verifyAndOpenPr(
    issue: SonarIssue,
    attempt: FixAttemptResult,
    runId: string,
    cycle: number,
  ): Promise<VerificationOutcome> {
    this.ledger.saveCheckpoint({
      runId,
      cycle,
      activeStep: "gatekeeper",
      activeIssueKey: issue.key,
      updatedAt: new Date().toISOString(),
    });

    const typecheck = await this.executor.run("npm", ["run", "typecheck"], attempt.worktreePath);
    const tests = typecheck.ok
      ? await this.executor.run("npm", ["test"], attempt.worktreePath)
      : { ok: false, output: "Skipped tests because typecheck failed" };
    const gate = await this.scanner.fetchQualityGate();
    const gateOk = this.isQualityGatePassing(gate);

    const entry = this.ledger.getEntry(issue.key);
    const attempts = entry?.attempts ?? 1;

    if (!typecheck.ok || !tests.ok || !gateOk) {
      const failures: string[] = [];
      if (!typecheck.ok) failures.push("typecheck failed");
      if (!tests.ok) failures.push("tests failed");
      if (!gateOk) failures.push(`SonarQube Quality Gate status=${gate.status}`);
      const reason = failures.join("; ");

      const shouldEscalate = attempts > this.config.maxRetries;
      this.ledger.updateStatus(issue.key, shouldEscalate ? "escalated" : "triaged", {
        lastError: reason,
      });

      return {
        passed: false,
        typecheckPassed: typecheck.ok,
        testsPassed: tests.ok,
        qualityGateStatus: gate.status,
        escalated: shouldEscalate,
        reason,
      };
    }

    if (this.config.dryRun || attempt.changedFiles.length === 0) {
      const reason = attempt.changedFiles.length === 0
        ? "All gates green; no diff to open PR"
        : "Dry-run mode: all gates green, PR creation skipped";
      this.ledger.updateStatus(issue.key, "skipped", { lastError: reason });
      return {
        passed: true,
        typecheckPassed: true,
        testsPassed: true,
        qualityGateStatus: gate.status,
        escalated: false,
        reason,
      };
    }

    await this.executor.run("git", ["add", "-A"], attempt.worktreePath);
    const commitRes = await this.executor.run(
      "git",
      ["commit", "-m", `fix(nightshift): resolve SonarQube ${issue.rule} (${issue.key})`],
      attempt.worktreePath,
    );
    if (!commitRes.ok) {
      this.ledger.updateStatus(issue.key, "escalated", { lastError: `Commit failed: ${commitRes.output}` });
      return {
        passed: false,
        typecheckPassed: true,
        testsPassed: true,
        qualityGateStatus: gate.status,
        escalated: true,
        reason: "git commit failed",
      };
    }

    const pushRes = await this.executor.run(
      "git",
      ["push", "-u", "origin", attempt.branchName],
      attempt.worktreePath,
    );
    if (!pushRes.ok) {
      this.ledger.updateStatus(issue.key, "escalated", { lastError: `Push failed: ${pushRes.output}` });
      return {
        passed: false,
        typecheckPassed: true,
        testsPassed: true,
        qualityGateStatus: gate.status,
        escalated: true,
        reason: "git push failed",
      };
    }

    const prBody = [
      "## Automated Night Shift Tech-Debt Fix",
      `- **SonarQube Issue:** ${issue.key} (${issue.rule}, ${issue.severity})`,
      `- **Tirion Session:** ${attempt.tirionResult.sessionId ?? "n/a"}`,
      `- **Verification:** npm run typecheck passed, npm test passed, SonarQube Quality Gate: **${gate.status}**`,
      "- **Policy:** Opened for human review only (never auto-merged to main).",
    ].join("\n");

    const prRes = await this.executor.run(
      "gh",
      [
        "pr",
        "create",
        "--base",
        "main",
        "--head",
        attempt.branchName,
        "--title",
        `fix(nightshift): ${issue.rule} (${issue.key})`,
        "--body",
        prBody,
      ],
      attempt.worktreePath,
    );

    if (!prRes.ok) {
      this.ledger.updateStatus(issue.key, "escalated", { lastError: `gh pr create failed: ${prRes.output}` });
      return {
        passed: false,
        typecheckPassed: true,
        testsPassed: true,
        qualityGateStatus: gate.status,
        escalated: true,
        reason: "gh pr create failed",
      };
    }

    const prUrl = prRes.output.split("\n").find((line) => line.startsWith("https://")) ?? prRes.output;
    this.ledger.updateStatus(issue.key, "pr_opened", { prUrl, lastError: undefined });
    return {
      passed: true,
      typecheckPassed: true,
      testsPassed: true,
      qualityGateStatus: gate.status,
      prUrl,
      escalated: false,
      reason: "PR opened after passing all quality gates",
    };
  }
}

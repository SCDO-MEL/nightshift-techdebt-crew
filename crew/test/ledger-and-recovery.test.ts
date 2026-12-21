import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { NightShiftLedger, triageIssues, type SonarIssue } from "../src/index.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-ledger-test-"));
}

describe("NightShiftLedger & Pull-the-Plug Recovery", () => {
  it("recovers interrupted fixing/verifying issues without duplicating already-opened PRs", () => {
    const tmpDir = makeTempDir();
    try {
      const ledgerBeforeCrash = new NightShiftLedger(tmpDir);

      ledgerBeforeCrash.upsertDiscovered({
        issueKey: "ISSUE-DONE-1",
        rule: "typescript:S1481",
        severity: "MAJOR",
        component: "SCDO-MEL_nightshift-techdebt-crew:target/src/orders.ts",
        line: 12,
        message: "Remove unused variable",
      });
      ledgerBeforeCrash.updateStatus("ISSUE-DONE-1", "pr_opened", {
        attempts: 1,
        prUrl: "https://github.com/SCDO-MEL/nightshift-techdebt-crew/pull/1",
      }, "sess_done_1");

      ledgerBeforeCrash.upsertDiscovered({
        issueKey: "ISSUE-CRASH-2",
        rule: "typescript:S3776",
        severity: "CRITICAL",
        component: "SCDO-MEL_nightshift-techdebt-crew:target/src/pricing.ts",
        line: 44,
        message: "Reduce cognitive complexity",
      });
      ledgerBeforeCrash.updateStatus("ISSUE-CRASH-2", "fixing", {
        attempts: 1,
        branchName: "nightshift/fix-ISSUE-CRASH-2",
      });
      ledgerBeforeCrash.saveCheckpoint({
        runId: "ns-before-crash",
        cycle: 3,
        activeStep: "fixer",
        activeIssueKey: "ISSUE-CRASH-2",
        updatedAt: new Date().toISOString(),
      });

      const ledgerAfterRestart = new NightShiftLedger(tmpDir);
      assert.equal(ledgerAfterRestart.getCheckpoint()?.activeStep, "fixer");
      assert.equal(ledgerAfterRestart.getCheckpoint()?.activeIssueKey, "ISSUE-CRASH-2");

      const recovered = ledgerAfterRestart.recoverInterrupted(2);
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].issueKey, "ISSUE-CRASH-2");
      assert.equal(recovered[0].previousStatus, "fixing");
      assert.equal(recovered[0].action, "reset_to_triaged");

      const scanIssues: SonarIssue[] = [
        {
          key: "ISSUE-DONE-1",
          rule: "typescript:S1481",
          severity: "MAJOR",
          type: "CODE_SMELL",
          component: "SCDO-MEL_nightshift-techdebt-crew:target/src/orders.ts",
          line: 12,
          message: "Remove unused variable",
          effortMinutes: 5,
        },
        {
          key: "ISSUE-CRASH-2",
          rule: "typescript:S3776",
          severity: "CRITICAL",
          type: "CODE_SMELL",
          component: "SCDO-MEL_nightshift-techdebt-crew:target/src/pricing.ts",
          line: 44,
          message: "Reduce cognitive complexity",
          effortMinutes: 15,
        },
      ];

      const batch = triageIssues(scanIssues, ledgerAfterRestart, 5);
      assert.equal(batch.length, 1);
      assert.equal(batch[0].issue.key, "ISSUE-CRASH-2");
      assert.equal(ledgerAfterRestart.getEntry("ISSUE-DONE-1")?.status, "pr_opened");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("escalates an interrupted issue if it already exceeded maxRetries", () => {
    const tmpDir = makeTempDir();
    try {
      const ledger = new NightShiftLedger(tmpDir);
      ledger.upsertDiscovered({
        issueKey: "ISSUE-RETRY-EXHAUSTED",
        rule: "typescript:S1234",
        severity: "MAJOR",
        component: "SCDO-MEL_nightshift-techdebt-crew:target/src/audit.ts",
        message: "Repeatedly failing issue",
      });
      ledger.updateStatus("ISSUE-RETRY-EXHAUSTED", "verifying", { attempts: 3 });

      const recovered = ledger.recoverInterrupted(2);
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].action, "escalated");
      assert.equal(ledger.getEntry("ISSUE-RETRY-EXHAUSTED")?.status, "escalated");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reconciles stale discovered/triaged entries when SonarQube Cloud resolves them upstream", () => {
    const tmpDir = makeTempDir();
    try {
      const ledger = new NightShiftLedger(tmpDir);
      ledger.upsertDiscovered({
        issueKey: "ISSUE-STALE-1",
        rule: "typescript:S8786",
        severity: "MAJOR",
        component: "SCDO-MEL_nightshift-techdebt-crew:crew/src/scanner.ts",
        line: 38,
        message: "Simplify regular expression",
      });
      ledger.upsertDiscovered({
        issueKey: "ISSUE-OPEN-2",
        rule: "typescript:S8786",
        severity: "MAJOR",
        component: "SCDO-MEL_nightshift-techdebt-crew:crew/src/config.ts",
        line: 55,
        message: "Still open issue",
      });

      const resolved = ledger.reconcileOpenIssues(new Set(["ISSUE-OPEN-2"]));
      assert.deepEqual(resolved, ["ISSUE-STALE-1"]);
      assert.equal(ledger.getEntry("ISSUE-STALE-1")?.status, "resolved");
      assert.equal(ledger.getEntry("ISSUE-OPEN-2")?.status, "discovered");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

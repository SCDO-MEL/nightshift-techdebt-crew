import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { FileTraceSink } from "@future-agi/omega-core";
import {
  GatekeeperAgent,
  MorningReporter,
  NightShiftLedger,
  SonarScanner,
  loadConfig,
  parseTirionResultJson,
  triageIssues,
  type CommandExecutor,
  type FetchLike,
  type FixAttemptResult,
  type SonarIssue,
} from "../src/index.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-crew-test-"));
}

describe("Night Shift 5-Agent Crew Pipeline", () => {
  it("scans SonarQube API, records Omega FileTraceSink events, and ranks triage priority", async () => {
    const tmpDir = makeTempDir();
    try {
      const config = loadConfig({
        REPO_ROOT: tmpDir,
        SONAR_TOKEN: "dummy-test-token",
        OMEGA_TRACE_FILE: path.join(tmpDir, "runs", "trace.json"),
      });

      const mockFetch: FetchLike = async (url) => {
        if (url.includes("qualitygates/project_status")) {
          return new Response(JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            issues: [
              {
                key: "ISS-LOW",
                rule: "typescript:S100",
                severity: "MINOR",
                type: "CODE_SMELL",
                component: "proj:target/src/a.ts",
                message: "Minor smell",
                effort: "30min",
              },
              {
                key: "ISS-HIGH",
                rule: "typescript:S999",
                severity: "CRITICAL",
                type: "BUG",
                component: "proj:target/src/b.ts",
                line: 20,
                message: "Null dereference",
                effort: "10min",
              },
            ],
          }),
          { status: 200 },
        );
      };

      const traceSink = new FileTraceSink(config.traceFile);
      const scanner = new SonarScanner(config, mockFetch, traceSink);
      const scan = await scanner.scan("trace-test-1");

      assert.equal(scan.qualityGate.status, "OK");
      assert.equal(scan.issues.length, 2);

      const events = await traceSink.list("trace-test-1");
      assert.equal(events.length, 1);

      const ledger = new NightShiftLedger(config.stateDir);
      const triaged = triageIssues(scan.issues, ledger, 2);
      assert.equal(triaged[0].issue.key, "ISS-HIGH");
      assert.equal(triaged[1].issue.key, "ISS-LOW");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces Gatekeeper retry-then-escalate policy and never opens PR on failing tests", async () => {
    const tmpDir = makeTempDir();
    try {
      const config = loadConfig({ REPO_ROOT: tmpDir, NIGHTSHIFT_MAX_RETRIES: "1" });
      const ledger = new NightShiftLedger(config.stateDir);
      const mockFetch: FetchLike = async () =>
        new Response(JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }), { status: 200 });
      const scanner = new SonarScanner(config, mockFetch);

      const failingExecutor: CommandExecutor = {
        async run(command, args) {
          if (command === "npm" && args[1] === "typecheck") {
            return { ok: true, output: "ok" };
          }
          return { ok: false, output: "1 test failed" };
        },
      };

      const gatekeeper = new GatekeeperAgent(config, ledger, scanner, failingExecutor);
      assert.equal(gatekeeper.describeSandboxMode(), "local");

      const issue: SonarIssue = {
        key: "ISS-GATE-1",
        rule: "typescript:S101",
        severity: "MAJOR",
        type: "BUG",
        component: "proj:target/src/orders.ts",
        message: "Test gate failure",
        effortMinutes: 10,
      };
      ledger.upsertDiscovered({
        issueKey: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        component: issue.component,
        message: issue.message,
      });

      const attempt: FixAttemptResult = {
        issueKey: issue.key,
        branchName: "nightshift/fix-ISS-GATE-1",
        worktreePath: tmpDir,
        tirionResult: { ok: true, sessionId: "sess_1", exitCode: 0, finalText: "done", toolCalls: 1 },
        changedFiles: ["target/src/orders.ts"],
      };

      ledger.updateStatus(issue.key, "verifying", { attempts: 1 });
      const first = await gatekeeper.verifyAndOpenPr(issue, attempt, "run-1", 1);
      assert.equal(first.passed, false);
      assert.equal(first.escalated, false);
      assert.equal(ledger.getEntry(issue.key)?.status, "triaged");

      ledger.updateStatus(issue.key, "verifying", { attempts: 2 });
      const second = await gatekeeper.verifyAndOpenPr(issue, attempt, "run-1", 2);
      assert.equal(second.passed, false);
      assert.equal(second.escalated, true);
      assert.equal(ledger.getEntry(issue.key)?.status, "escalated");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses Tirion result-json output and generates an executive Morning Report", () => {
    const tmpDir = makeTempDir();
    try {
      const parsed = parseTirionResultJson(
        JSON.stringify({
          session_id: "sess_abc123",
          outcome: { status: "completed" },
          exit_code: 0,
          final_text: "Fixed issue",
          effective_model: "qwen2.5-coder:1.5b",
          tools: { calls: 2 },
        }),
        0,
      );
      assert.equal(parsed.ok, true);
      assert.equal(parsed.sessionId, "sess_abc123");
      assert.equal(parsed.toolCalls, 2);

      const config = loadConfig({ REPO_ROOT: tmpDir });
      const ledger = new NightShiftLedger(config.stateDir);
      ledger.incrementCyclesCompleted();
      const reporter = new MorningReporter(config);
      const reportPath = reporter.writeReport({
        shiftStartedAt: "2026-12-21T00:00:00.000Z",
        shiftEndedAt: "2026-12-21T06:30:00.000Z",
        qualityGate: { status: "OK", conditions: [] },
        ledger: ledger.getSnapshot(),
        reportDate: "2026-12-21",
      });

      assert.equal(fs.existsSync(reportPath), true);
      const content = fs.readFileSync(reportPath, "utf8");
      assert.match(content, /Night Shift Morning Report/);
      assert.match(content, /SonarQube Cloud Quality Gate:.*OK/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FileTraceSink } from "@future-agi/omega-core";
import { loadConfig, toSafeSummary, type NightShiftConfig } from "./config.js";
import { FixerAgent } from "./fixer.js";
import { GatekeeperAgent } from "./gatekeeper.js";
import { NightShiftLedger } from "./ledger.js";
import { MorningReporter } from "./reporter.js";
import { SonarScanner } from "./scanner.js";
import { TirionRunner } from "./tirion.js";
import { triageIssues } from "./triage.js";

export interface CliOptions {
  readonly once: boolean;
  readonly hours: number;
  readonly intervalSec: number;
  readonly dryRun: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let once = false;
  let hours = 6.5;
  let intervalSec = 600;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--once") {
      once = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--hours" && argv[i + 1]) {
      const parsed = Number.parseFloat(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) hours = parsed;
      i += 1;
    } else if (arg === "--interval-sec" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isFinite(parsed) && parsed > 0) intervalSec = parsed;
      i += 1;
    }
  }

  return { once, hours, intervalSec, dryRun };
}

function appendLog(logFile: string, message: string): void {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const line = `[${new Date().toISOString()}] ${message}\n`;
  fs.appendFileSync(logFile, line, "utf8");
  process.stdout.write(line);
}

async function recordTrace(
  traceSink: FileTraceSink,
  traceId: string,
  agent: string,
  data: Record<string, unknown>,
): Promise<void> {
  await traceSink.record({
    traceId,
    type: "agent.step",
    timestamp: new Date().toISOString(),
    data: { agent, ...data },
  } as never);
}

export async function runNightShift(options: CliOptions, baseConfig: NightShiftConfig = loadConfig()): Promise<string> {
  const config: NightShiftConfig = options.dryRun ? { ...baseConfig, dryRun: true } : baseConfig;
  const runId = `ns-${crypto.randomUUID().slice(0, 8)}`;
  const shiftStartedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.hours * 3_600_000;

  const traceSink = new FileTraceSink(config.traceFile);
  const ledger = new NightShiftLedger(config.stateDir);
  const scanner = new SonarScanner(config, fetch, traceSink);
  const tirion = new TirionRunner(config);
  const fixer = new FixerAgent(config, ledger, tirion);
  const gatekeeper = new GatekeeperAgent(config, ledger, scanner);
  const reporter = new MorningReporter(config);

  appendLog(config.logFile, `Starting Night Shift Crew runId=${runId} config=${JSON.stringify(toSafeSummary(config))}`);
  appendLog(config.logFile, `Omega LocalSandbox mode=${gatekeeper.describeSandboxMode()} traceFile=${config.traceFile}`);

  const previousCheckpoint = ledger.getCheckpoint();
  const wasInterrupted = Boolean(previousCheckpoint && previousCheckpoint.activeStep !== "idle");
  if (wasInterrupted && previousCheckpoint) {
    appendLog(
      config.logFile,
      `Pull-the-plug checkpoint detected: previousRunId=${previousCheckpoint.runId} cycle=${previousCheckpoint.cycle} activeStep=${previousCheckpoint.activeStep} activeIssue=${previousCheckpoint.activeIssueKey ?? "none"}`,
    );
  }

  const sweptSessions = await tirion.sweepStaleSessions();
  const recoveredIssues = ledger.recoverInterrupted(config.maxRetries);
  if (wasInterrupted || sweptSessions > 0 || recoveredIssues.length > 0) {
    appendLog(
      config.logFile,
      `Pull-the-plug recovery: sweptSessions=${sweptSessions} recoveredIssues=${recoveredIssues.map((r) => r.issueKey).join(",") || "none"}`,
    );
    await recordTrace(traceSink, runId, "recovery", {
      hadCheckpoint: wasInterrupted,
      previousRunId: previousCheckpoint?.runId ?? null,
      previousCycle: previousCheckpoint?.cycle ?? null,
      sweptSessions,
      recoveredIssues: recoveredIssues.map((r) => r.issueKey),
    });
  }

  let cycle = ledger.getSnapshot().cyclesCompleted;
  let lastQualityGate = { status: "NONE", conditions: [] as readonly { status: string; metricKey: string }[] };
  let lastOpenIssuesCount = 0;
  let lastReportPath = path.join(config.runsDir, `morning-report-${shiftStartedAt.slice(0, 10)}.md`);

  try {
    do {
      cycle += 1;
      try {
        ledger.saveCheckpoint({
          runId,
          cycle,
          activeStep: "scanner",
          updatedAt: new Date().toISOString(),
        });
        appendLog(config.logFile, `Cycle ${cycle}: [Scanner] querying SonarQube Cloud (${config.sonarProjectKey})`);
        const scanResult = await scanner.scan(runId);
        lastQualityGate = scanResult.qualityGate;
        lastOpenIssuesCount = scanResult.issues.length;
        appendLog(
          config.logFile,
          `Cycle ${cycle}: [Scanner] qualityGate=${scanResult.qualityGate.status} openIssues=${scanResult.issues.length}`,
        );

        const reconciled = ledger.reconcileOpenIssues(new Set(scanResult.issues.map((i) => i.key)));
        if (reconciled.length > 0) {
          appendLog(config.logFile, `Cycle ${cycle}: [Ledger] reconciled ${reconciled.length} upstream-resolved issue(s)`);
        }

        ledger.saveCheckpoint({
          runId,
          cycle,
          activeStep: "triage",
          updatedAt: new Date().toISOString(),
        });
        const batch = triageIssues(scanResult.issues, ledger, config.maxIssuesPerCycle);
        appendLog(config.logFile, `Cycle ${cycle}: [Triage] selected=${batch.length} issues`);
        await recordTrace(traceSink, runId, "triage", {
          cycle,
          openIssues: scanResult.issues.length,
          selectedIssues: batch.length,
        });

        if (batch.length > 0) {
          for (const item of batch) {
            appendLog(
              config.logFile,
              `Cycle ${cycle}: [Fixer] tackling ${item.issue.key} (${item.rationale}) via Tirion`,
            );
            const fixAttempt = await fixer.fixIssue(item.issue, runId, cycle);
            appendLog(
              config.logFile,
              `Cycle ${cycle}: [Fixer] Tirion ok=${fixAttempt.tirionResult.ok} session=${fixAttempt.tirionResult.sessionId ?? "n/a"} changedFiles=${fixAttempt.changedFiles.length}`,
            );
            await recordTrace(traceSink, runId, "fixer", {
              cycle,
              issueKey: item.issue.key,
              ok: fixAttempt.tirionResult.ok,
              sessionId: fixAttempt.tirionResult.sessionId ?? null,
              changedFiles: fixAttempt.changedFiles.length,
            });

            const verification = await gatekeeper.verifyAndOpenPr(item.issue, fixAttempt, runId, cycle);
            appendLog(
              config.logFile,
              `Cycle ${cycle}: [Gatekeeper] passed=${verification.passed} qg=${verification.qualityGateStatus} pr=${verification.prUrl ?? "none"} reason=${verification.reason}`,
            );
            await recordTrace(traceSink, runId, "gatekeeper", {
              cycle,
              issueKey: item.issue.key,
              passed: verification.passed,
              qualityGateStatus: verification.qualityGateStatus,
              prUrl: verification.prUrl ?? null,
            });
          }
        } else {
          const health = await gatekeeper.runBaselineHealthCheck(runId, cycle);
          appendLog(
            config.logFile,
            `Cycle ${cycle}: [Gatekeeper] baseline health passed=${health.passed} typecheck=${health.typecheckPassed} tests=${health.testsPassed} sandbox=${health.sandboxMode}`,
          );
          await recordTrace(traceSink, runId, "gatekeeper", {
            cycle,
            mode: "baseline_health",
            passed: health.passed,
            typecheckPassed: health.typecheckPassed,
            testsPassed: health.testsPassed,
            sandboxMode: health.sandboxMode,
          });

          if (!options.dryRun && (cycle === 1 || cycle % 3 === 0)) {
            ledger.saveCheckpoint({
              runId,
              cycle,
              activeStep: "fixer",
              updatedAt: new Date().toISOString(),
            });
            appendLog(config.logFile, `Cycle ${cycle}: [Fixer/Tirion] running periodic read-only tech-debt audit`);
            const audit = await tirion.run({
              prompt:
                "Perform a brief read-only code health check on target/src/ledger.ts and report in 2 concise sentences whether any invariants or edge cases need attention.",
              workingDirectory: config.repoRoot,
              mode: "ask",
              access: "workspace",
              timeoutMs: 120_000,
            });
            const summary = audit.finalText.replace(/\s+/g, " ").slice(0, 180);
            appendLog(
              config.logFile,
              `Cycle ${cycle}: [Fixer/Tirion] audit ok=${audit.ok} session=${audit.sessionId ?? "n/a"} model=${audit.model ?? "local"} summary="${summary}"`,
            );
            await recordTrace(traceSink, runId, "tirion-audit", {
              cycle,
              ok: audit.ok,
              sessionId: audit.sessionId ?? null,
              model: audit.model ?? null,
              toolCalls: audit.toolCalls,
            });
          }
        }

        ledger.incrementCyclesCompleted();
        ledger.saveCheckpoint({
          runId,
          cycle,
          activeStep: "reporter",
          updatedAt: new Date().toISOString(),
        });
        lastReportPath = reporter.writeReport({
          shiftStartedAt,
          shiftEndedAt: new Date().toISOString(),
          qualityGate: lastQualityGate,
          ledger: ledger.getSnapshot(),
          openSonarIssuesCount: lastOpenIssuesCount,
        });
        await recordTrace(traceSink, runId, "reporter", {
          cycle,
          reportPath: lastReportPath,
        });
        ledger.clearCheckpoint(runId, cycle);
        appendLog(config.logFile, `Cycle ${cycle}: [Reporter] updated ${lastReportPath}`);
      } catch (cycleErr) {
        const msg = cycleErr instanceof Error ? cycleErr.message : String(cycleErr);
        appendLog(config.logFile, `Cycle ${cycle}: ERROR ${msg} (continuing shift)`);
        await recordTrace(traceSink, runId, "error", { cycle, message: msg });
      }

      if (options.once || Date.now() >= deadlineMs) {
        break;
      }

      const sleepMs = Math.min(options.intervalSec * 1000, Math.max(0, deadlineMs - Date.now()));
      appendLog(config.logFile, `Cycle ${cycle} complete. Sleeping ${Math.round(sleepMs / 1000)}s until next shift cycle.`);
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    } while (Date.now() < deadlineMs);

    appendLog(config.logFile, `[Reporter] Shift finished; final report at ${lastReportPath}`);
    return lastReportPath;
  } finally {
    tirion.dispose();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  runNightShift(opts).catch((err) => {
    process.stderr.write(`Night Shift fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}

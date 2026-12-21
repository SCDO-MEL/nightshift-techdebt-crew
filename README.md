# Night Shift Tech-Debt Crew

Autonomous overnight technical-debt remediation crew built for the **WeMakeDevs Night Shift Hackathon** using **Tirion**, **Omega 1.8.3** (`@future-agi/omega-core`), and **SonarQube Cloud** quality gating.

While engineers sleep, the 5-agent Omega crew continuously polls SonarQube Cloud, prioritizes open technical debt, isolates each issue inside a dedicated `git worktree`, invokes headless **Tirion** (backed by local Ollama `qwen2.5-coder:1.5b`), verifies candidate fixes inside Omega `LocalSandbox` (`typecheck` + unit tests + SonarQube Cloud Quality Gate), and opens a human-review PR only when all gates pass and the worktree contains a diff. The morning briefing is written after every cycle.

## Verified Hackathon Run Summary

- **6.5-Hour Unattended Night Shift:** `2026-12-21 11:29:04 AEDT` -> `17:59:31 AEDT` (**6.51 hours**, **33 completed cycles**, zero crashes)
- **SonarQube Cloud Default Quality Gate:** **OK** ([SCDO-MEL_nightshift-techdebt-crew](https://sonarcloud.io/project/overview?id=SCDO-MEL_nightshift-techdebt-crew)) — **0 open issues** (0 bugs, 0 vulnerabilities, 0 code smells, 0 security hotspots), Reliability **A**, Security **A**, Maintainability **A**, Duplicated Lines **0.0%**
- **Pull-the-Plug Resilience (`SIGKILL` Proof):** Process killed with `kill -9` mid-Cycle 2 (`gatekeeper`); atomic `.omega/checkpoint.json` and `.omega/ledger.json` survived intact; restart detected the interrupted checkpoint, skipped already-completed Cycle 1, and finished Cycle 2 cleanly (`runs/pull-the-plug-test.log`)
- **Tirion + Local Ollama Execution:** 3 Phase-1 build/audit sessions (`runs/tirion-build-log.md`), 3 Cycle-3 worktree sessions, and 11 periodic read-only health audits across Cycles 1–33 (10 `ok=true`, 1 `ok=false` on Cycle 15). All ran headless on local Ollama `qwen2.5-coder:1.5b`.
- **Observed Cycle-3 outcome:** the 3 Cycle-3 Tirion sessions each logged `changedFiles=0` and Gatekeeper opened **0 PRs** (`reason=All gates green; no diff to open PR`). The 6 SonarQube issues were resolved by commit `cee22e8` (2026-12-21 11:53:08 AEDT). Cycle 4 onward reported `qualityGate=OK openIssues=0`.

## Architecture

```text
                    +-----------------------------------+
                    |         SonarQube Cloud           |
                    |  /api/issues/search               |
                    |  /api/qualitygates/project_status |
                    +-----------------+-----------------+
                                      |
                                      v
+-----------------------------------------------------------------------------+
|                     Omega 1.8.3 Night Shift Crew (crew/)                    |
|                                                                             |
|  1. Scanner (scanner.ts)      --> Polls SonarQube API, emits FileTraceSink  |
|  2. Triage  (triage.ts)       --> Reconciles & deduplicates via ledger.json |
|  3. Fixer   (fixer.ts)        --> Creates isolated git worktree per issue,  |
|                                   runs headless Tirion via                  |
|                                   SubagentSupervisor + SessionStore         |
|  4. Gatekeeper (gatekeeper.ts)--> Runs typecheck + tests in LocalSandbox    |
|                                   + SonarQube QG; opens PR via gh (no merge)|
|  5. Reporter (reporter.ts)    --> Writes runs/morning-report-YYYY-MM-DD.md  |
+-------------------------------------+---------------------------------------+
                                      |
                                      v
+-----------------------------------------------------------------------------+
|        Target Service (target/ — @nightshift/target-ledger)                 |
|  Order & Inventory Ledger: validators.ts, inventory.ts, pricing.ts,         |
|  audit.ts (SHA-256 hash chain), orders.ts + node:test unit suite            |
+-----------------------------------------------------------------------------+
```

### The 5-Role Omega 1.8.3 Crew (`crew/src/`)

| Role | Module | Responsibility |
| --- | --- | --- |
| **1. Scanner** | `scanner.ts` | Queries SonarQube Cloud Web API for open issues and project Quality Gate status; records structured trace events via Omega `FileTraceSink`. |
| **2. Triage** | `triage.ts`, `ledger.ts` | Reconciles upstream-resolved issues in `.omega/ledger.json`, skips already-PR'd or exhausted issues, and ranks candidates by severity, type, effort, and retry count. |
| **3. Fixer** | `fixer.ts`, `tirion.ts` | Creates an isolated `git worktree` (`nightshift/fix-<issueKey>`) per issue and invokes headless **Tirion** supervised by Omega `SubagentSupervisor` + `FileSubagentSessionStore`. |
| **4. Gatekeeper** | `gatekeeper.ts` | Runs `npm run typecheck`, `npm test`, and SonarQube Cloud Quality Gate verification inside Omega `LocalSandbox`. Opens a PR via `gh pr create` **only** when all gates pass (never pushes or auto-merges to `main`). Retries up to `maxRetries` (default 2) before escalating. |
| **5. Reporter** | `reporter.ts` | Writes and updates the executive morning briefing at `runs/morning-report-YYYY-MM-DD.md` after every cycle. |

## Tirion Integration

- **Headless Invocation (`crew/src/tirion.ts`):** The Fixer invokes `tirion --prompt ... --mode build --access workspace --format result-json` inside a per-issue `git worktree`. Periodic read-only health audits use `--mode ask`.
- **Observed result:** In the recorded 6.5-hour shift, the 3 Cycle-3 Tirion remediation sessions returned `changedFiles=0`, so no Tirion-authored diff was committed and no PR was opened. Do not read those sessions as the source of commit `cee22e8`.
- **Session Supervision:** Each Tirion subprocess is tracked with Omega `SubagentSupervisor` and `FileSubagentSessionStore`, so orphaned sessions after a crash are swept automatically on restart.
- **Local Model:** Configured for local Ollama (`qwen2.5-coder:1.5b` at `http://127.0.0.1:11434`), enabling continuous 6.5+ hour autonomous operation with zero external API cost and zero secret leakage.

## SonarQube Cloud Quality Gate

- **Project:** [`SCDO-MEL_nightshift-techdebt-crew`](https://sonarcloud.io/project/overview?id=SCDO-MEL_nightshift-techdebt-crew) (org `scdo-mel`), configured in `sonar-project.properties`.
- **Strict Default Gate:** The default SonarQube Cloud Quality Gate is never weakened or bypassed. When initial analysis surfaced 6 issues (`typescript:S2871` + 5x `typescript:S8786`), all 6 were fixed in commit `cee22e8` and re-verified to **OK** (0 open issues, A/A/A ratings, 0.0% duplication).
- **Human-in-the-Loop Governance:** Gatekeeper never auto-merges to `main`; passing fixes are opened as draft/review PRs for morning human sign-off.

## Pull-the-Plug Resilience

- Every ledger mutation (`.omega/ledger.json`) and active pipeline step (`.omega/checkpoint.json`) is written atomically via temp-file + `fs.renameSync`.
- On restart after an abrupt crash or `SIGKILL`:
  1. `NightShiftLedger` detects any non-`idle` checkpoint.
  2. `TirionRunner.sweepStaleSessions()` cleans up orphaned Tirion subagent sessions.
  3. `NightShiftLedger.recoverInterrupted()` resets interrupted `fixing`/`verifying` items to `triaged` (or `escalated` if `attempts > maxRetries`), while preserving `pr_opened` entries and `cyclesCompleted` so zero duplicate work occurs.

## Judge Quickstart

### Prerequisites
- Node.js 22+ and npm
- Git and GitHub CLI (`gh`, authenticated if opening live PRs)
- `tirion` CLI + local Ollama with `qwen2.5-coder:1.5b` (for live Tirion cycles)

### 1. Install, Typecheck, and Run Tests
```bash
npm install
npm run typecheck
npm test
```
Expected result: `0` TypeScript errors across `target/` and `crew/`, and all unit tests passing (including ledger recovery, upstream reconciliation, and end-to-end mocked crew pipeline tests).

### 2. Run a Single Cycle (Safe Dry-Run)
```bash
npx tsx crew/src/nightshift.ts --once --dry-run
```
Queries SonarQube Cloud, runs baseline Gatekeeper verification inside Omega `LocalSandbox`, appends to `runs/night-shift.log` and `runs/omega-trace.json`, and writes `runs/morning-report-YYYY-MM-DD.md`.

**Evidence note:** `--dry-run` disables code changes and PR creation, but it still writes `.omega/` state and the files under `runs/`. To avoid overwriting the committed 6.5-hour evidence, run demos in a disposable copy of the repository.

### 3. Run the Full 6.5-Hour Unattended Night Shift
```bash
# Optional environment overrides (defaults shown):
export SONAR_BASE_URL="https://sonarcloud.io"
export SONAR_ORGANIZATION="scdo-mel"
export SONAR_PROJECT_KEY="SCDO-MEL_nightshift-techdebt-crew"
export OLLAMA_HOST="http://127.0.0.1:11434"
export NIGHTSHIFT_MODEL="qwen2.5-coder:1.5b"
export NIGHTSHIFT_MAX_RETRIES="2"
export NIGHTSHIFT_MAX_ISSUES_PER_CYCLE="3"

npm run nightshift:run
# Equivalent to: tsx crew/src/nightshift.ts --hours 6.5
```

### 4. Pull-the-Plug (`SIGKILL`) Recovery
The authoritative recorded proof is `runs/pull-the-plug-test.log`: on 2026-12-21 at 11:25:52 AEDT, PID 769 was sent `kill -9` while Cycle 2 checkpoint `activeStep` was `gatekeeper`. The process exited 137. Restart logged `Pull-the-plug checkpoint detected: previousRunId=ns-8b84a434 cycle=2 activeStep=gatekeeper` and resumed at Cycle 2. `.omega/ledger.json` `cyclesCompleted` went from 1 to 2. Result: **PASS**.

Automated unit coverage is in `npm test` (`crew/test/ledger-and-recovery.test.ts`).

Do **not** repeat the live kill inside this checkout if you want to preserve the committed logs: the current `.omega/ledger.json` already has `cyclesCompleted: 33`, and a new run continues from that count rather than from Cycle 1. Use a disposable copy and start from a clean state directory:

```bash
# From the repository root, copy to a disposable directory
rm -rf /tmp/nightshift-ptp && mkdir -p /tmp/nightshift-ptp
git archive HEAD | tar -x -C /tmp/nightshift-ptp
cp -a node_modules /tmp/nightshift-ptp/node_modules
cd /tmp/nightshift-ptp

# Complete Cycle 1, then start Cycle 2 and kill the node process once the checkpoint is mid-cycle
npx tsx crew/src/nightshift.ts --once --dry-run
npx tsx crew/src/nightshift.ts --once --dry-run &
for i in $(seq 1 80); do
  if grep -q '"activeStep": "gatekeeper"' .omega/checkpoint.json 2>/dev/null; then
    break
  fi
  sleep 0.25
done
# Kill the node process that owns the checkpoint, not only the shell job
pkill -9 -f "crew/src/nightshift.ts --once --dry-run" || true
cat .omega/checkpoint.json

# Restart: expect "Pull-the-plug checkpoint detected" and continuation of the interrupted cycle
npx tsx crew/src/nightshift.ts --once --dry-run
```

Timing depends on SonarQube Cloud and local test duration, so poll the checkpoint instead of relying on a fixed sleep. If the checkpoint is already `idle`, the cycle finished before the kill and the run was not interrupted.

## Evidence & Verification Logs

All real execution artifacts from the hackathon build and 6.5-hour shift are committed in `runs/`:

| Artifact | Description |
| --- | --- |
| `runs/tirion-build-log.md` | Headless Tirion + Ollama build and architecture audit session IDs and gate outputs. |
| `runs/pull-the-plug-test.log` | Timestamped process-level `SIGKILL` (`kill -9`) crash & recovery proof showing Cycle 2 resume without redoing Cycle 1. |
| `runs/night-shift.log` | Complete 33-cycle log from the 6.5-hour unattended run (`2026-12-21 11:29:04 -> 17:59:31 AEDT`). |
| `runs/omega-trace.json` | Structured Omega `FileTraceSink` JSON trace of Scanner, Triage, Fixer/Tirion, Gatekeeper, and Reporter steps. |
| `runs/morning-report-2026-12-21.md` | Executive morning briefing generated for the completed 6.5-hour shift (including Cycle 3 backlog reconciliation note). |

## License

Apache-2.0

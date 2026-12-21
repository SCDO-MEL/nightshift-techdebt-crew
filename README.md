# Night Shift Tech-Debt Crew

Autonomous overnight technical-debt remediation crew built for the **WeMakeDevs Night Shift Hackathon** using **Tirion** and **Omega 1.8.3** with **SonarQube Cloud** quality gating.

## Architecture

- **`target/` (`@nightshift/target-ledger`)**: Multi-module TypeScript Order & Inventory Ledger service (`validators.ts`, `inventory.ts`, `pricing.ts`, `audit.ts` with SHA-256 hash chain, `orders.ts`) plus `node:test` unit tests.
- **`crew/` (`@nightshift/crew`)**: 5-agent Omega 1.8.3 Night Shift Crew:
  1. **Scanner (`scanner.ts`)**: Polls SonarQube Cloud Web API (`/api/issues/search`, `/api/qualitygates/project_status`) and logs trace events via Omega `FileTraceSink`.
  2. **Triage (`triage.ts`)**: Prioritizes issues by severity, type, effort, and retry count, deduplicating against `.omega/ledger.json`.
  3. **Fixer (`fixer.ts` + `tirion.ts`)**: Isolates each issue in a dedicated `git worktree` (`nightshift/fix-<issueKey>`) and invokes headless **Tirion** (`tirion --prompt ... --mode build --access workspace --format result-json`) supervised by Omega `SubagentSupervisor` + `FileSubagentSessionStore`.
  4. **Gatekeeper (`gatekeeper.ts`)**: Runs `npm run typecheck`, `npm test`, and SonarQube Cloud Quality Gate checks inside Omega `LocalSandbox`. Opens a PR via `gh pr create` **only** when all gates pass (never auto-merges to `main`); retries up to 2x before escalating.
  5. **Reporter (`reporter.ts`)**: Generates an executive morning briefing in `runs/morning-report-YYYY-MM-DD.md`.

## Pull-the-Plug Resilience

- Every issue state transition and active step checkpoint is persisted atomically via temp-file + `rename` (`.omega/ledger.json` and `.omega/checkpoint.json`).
- On startup after an abrupt power cut, `NightShiftLedger.recoverInterrupted()` and Omega `SubagentSupervisor.sweepStaleSessions()` reset any interrupted `fixing`/`verifying` worktree cleanly while skipping already-opened PRs (zero duplicate work).

## Quickstart

```bash
npm install
npm run typecheck
npm test
npm run nightshift:once   # single cycle
npm run nightshift:run    # 6.5-hour unattended night shift
```

## License

Apache-2.0

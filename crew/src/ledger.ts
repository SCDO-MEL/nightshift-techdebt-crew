import fs from "node:fs";
import path from "node:path";

export type IssueLedgerStatus =
  | "discovered"
  | "triaged"
  | "fixing"
  | "verifying"
  | "pr_opened"
  | "escalated"
  | "skipped"
  | "resolved";

export interface IssueLedgerEntry {
  readonly issueKey: string;
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  status: IssueLedgerStatus;
  attempts: number;
  branchName?: string;
  worktreePath?: string;
  prUrl?: string;
  tirionSessionIds: string[];
  lastError?: string;
  readonly discoveredAt: string;
  updatedAt: string;
}

export interface CheckpointState {
  readonly runId: string;
  readonly cycle: number;
  readonly activeStep: "idle" | "scanner" | "triage" | "fixer" | "gatekeeper" | "reporter";
  readonly activeIssueKey?: string;
  readonly updatedAt: string;
}

export interface RecoveryEvent {
  readonly timestamp: string;
  readonly issueKey: string;
  readonly previousStatus: IssueLedgerStatus;
  readonly action: string;
}

export interface LedgerSnapshot {
  readonly schemaVersion: 1;
  readonly createdAt: string;
  updatedAt: string;
  cyclesCompleted: number;
  recoveryEvents: RecoveryEvent[];
  entries: Record<string, IssueLedgerEntry>;
}

export function atomicWriteJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const data = JSON.stringify(payload, null, 2) + "\n";
  fs.writeFileSync(tmpPath, data, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export class NightShiftLedger {
  readonly ledgerPath: string;
  readonly checkpointPath: string;
  private snapshot: LedgerSnapshot;
  private checkpoint: CheckpointState | undefined;

  constructor(stateDir: string) {
    this.ledgerPath = path.join(stateDir, "ledger.json");
    this.checkpointPath = path.join(stateDir, "checkpoint.json");
    this.snapshot = this.loadOrInitLedger();
    this.checkpoint = this.loadCheckpoint();
  }

  private loadOrInitLedger(): LedgerSnapshot {
    if (fs.existsSync(this.ledgerPath)) {
      const raw = fs.readFileSync(this.ledgerPath, "utf8");
      const parsed = JSON.parse(raw) as LedgerSnapshot;
      if (parsed.schemaVersion === 1 && parsed.entries) {
        return parsed;
      }
    }
    const now = new Date().toISOString();
    return {
      schemaVersion: 1,
      createdAt: now,
      updatedAt: now,
      cyclesCompleted: 0,
      recoveryEvents: [],
      entries: {},
    };
  }

  private loadCheckpoint(): CheckpointState | undefined {
    if (!fs.existsSync(this.checkpointPath)) {
      return undefined;
    }
    try {
      const raw = fs.readFileSync(this.checkpointPath, "utf8");
      return JSON.parse(raw) as CheckpointState;
    } catch {
      return undefined;
    }
  }

  getSnapshot(): LedgerSnapshot {
    return structuredClone(this.snapshot);
  }

  getCheckpoint(): CheckpointState | undefined {
    return this.checkpoint ? { ...this.checkpoint } : undefined;
  }

  saveCheckpoint(state: CheckpointState): void {
    this.checkpoint = { ...state };
    atomicWriteJson(this.checkpointPath, this.checkpoint);
  }

  clearCheckpoint(runId: string, cycle: number): void {
    this.saveCheckpoint({
      runId,
      cycle,
      activeStep: "idle",
      updatedAt: new Date().toISOString(),
    });
  }

  upsertDiscovered(input: {
    readonly issueKey: string;
    readonly rule: string;
    readonly severity: string;
    readonly component: string;
    readonly line?: number;
    readonly message: string;
  }): IssueLedgerEntry {
    const existing = this.snapshot.entries[input.issueKey];
    const now = new Date().toISOString();
    if (existing) {
      return existing;
    }
    const created: IssueLedgerEntry = {
      issueKey: input.issueKey,
      rule: input.rule,
      severity: input.severity,
      component: input.component,
      line: input.line,
      message: input.message,
      status: "discovered",
      attempts: 0,
      tirionSessionIds: [],
      discoveredAt: now,
      updatedAt: now,
    };
    this.snapshot.entries[input.issueKey] = created;
    this.persist();
    return created;
  }

  getEntry(issueKey: string): IssueLedgerEntry | undefined {
    return this.snapshot.entries[issueKey];
  }

  listEntries(): IssueLedgerEntry[] {
    return Object.values(this.snapshot.entries);
  }

  updateStatus(
    issueKey: string,
    status: IssueLedgerStatus,
    patch: Partial<Pick<IssueLedgerEntry, "attempts" | "branchName" | "worktreePath" | "prUrl" | "lastError">> = {},
    tirionSessionId?: string,
  ): IssueLedgerEntry {
    const entry = this.snapshot.entries[issueKey];
    if (!entry) {
      throw new Error(`Issue ${issueKey} not found in ledger`);
    }
    entry.status = status;
    if (patch.attempts !== undefined) entry.attempts = patch.attempts;
    if (patch.branchName !== undefined) entry.branchName = patch.branchName;
    if (patch.worktreePath !== undefined) entry.worktreePath = patch.worktreePath;
    if (patch.prUrl !== undefined) entry.prUrl = patch.prUrl;
    if (patch.lastError !== undefined) entry.lastError = patch.lastError;
    if (tirionSessionId && !entry.tirionSessionIds.includes(tirionSessionId)) {
      entry.tirionSessionIds.push(tirionSessionId);
    }
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return entry;
  }

  reconcileOpenIssues(openIssueKeys: ReadonlySet<string>): string[] {
    const resolvedKeys: string[] = [];
    const now = new Date().toISOString();
    for (const entry of Object.values(this.snapshot.entries)) {
      if ((entry.status === "discovered" || entry.status === "triaged") && !openIssueKeys.has(entry.issueKey)) {
        entry.status = "resolved";
        entry.lastError = "Resolved upstream in SonarQube Cloud";
        entry.updatedAt = now;
        resolvedKeys.push(entry.issueKey);
      }
    }
    if (resolvedKeys.length > 0) {
      this.persist();
    }
    return resolvedKeys;
  }

  incrementCyclesCompleted(): number {
    this.snapshot.cyclesCompleted += 1;
    this.persist();
    return this.snapshot.cyclesCompleted;
  }

  recoverInterrupted(maxRetries: number): RecoveryEvent[] {
    const recovered: RecoveryEvent[] = [];
    const now = new Date().toISOString();

    for (const entry of Object.values(this.snapshot.entries)) {
      if (entry.status === "fixing" || entry.status === "verifying") {
        const previousStatus = entry.status;
        if (entry.attempts > maxRetries) {
          entry.status = "escalated";
          entry.lastError = `Escalated after interrupted ${previousStatus} exceeded max retries (${maxRetries})`;
        } else {
          entry.status = "triaged";
          entry.lastError = `Recovered from interrupted ${previousStatus} state after unexpected shutdown`;
        }
        entry.updatedAt = now;
        const event: RecoveryEvent = {
          timestamp: now,
          issueKey: entry.issueKey,
          previousStatus,
          action: entry.status === "escalated" ? "escalated" : "reset_to_triaged",
        };
        this.snapshot.recoveryEvents.push(event);
        recovered.push(event);
      }
    }

    if (recovered.length > 0) {
      this.persist();
    }
    return recovered;
  }

  private persist(): void {
    this.snapshot.updatedAt = new Date().toISOString();
    atomicWriteJson(this.ledgerPath, this.snapshot);
  }
}

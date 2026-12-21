import { createHash } from "node:crypto";

export interface AuditEntry {
  readonly sequence: number;
  readonly timestamp: string;
  readonly action: string;
  readonly entityId: string;
  readonly details: Readonly<Record<string, string | number | boolean>>;
  readonly previousHash: string;
  readonly hash: string;
}

const GENESIS_HASH = "0".repeat(64);

function computeEntryHash(payload: Omit<AuditEntry, "hash">): string {
  const canonical = JSON.stringify({
    sequence: payload.sequence,
    timestamp: payload.timestamp,
    action: payload.action,
    entityId: payload.entityId,
    details: Object.keys(payload.details)
      .sort((a, b) => a.localeCompare(b))
      .reduce<Record<string, string | number | boolean>>((acc, key) => {
        acc[key] = payload.details[key];
        return acc;
      }, {}),
    previousHash: payload.previousHash,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export class AuditLog {
  private readonly entries: AuditEntry[] = [];

  append(
    action: string,
    entityId: string,
    details: Readonly<Record<string, string | number | boolean>> = {},
    timestamp = new Date().toISOString(),
  ): AuditEntry {
    const previousHash = this.entries.length > 0
      ? this.entries[this.entries.length - 1].hash
      : GENESIS_HASH;
    const sequence = this.entries.length + 1;
    const base: Omit<AuditEntry, "hash"> = {
      sequence,
      timestamp,
      action,
      entityId,
      details: { ...details },
      previousHash,
    };
    const entry: AuditEntry = {
      ...base,
      hash: computeEntryHash(base),
    };
    this.entries.push(entry);
    return entry;
  }

  list(actionFilter?: string): readonly AuditEntry[] {
    if (!actionFilter) {
      return [...this.entries];
    }
    return this.entries.filter((entry) => entry.action === actionFilter);
  }

  verifyChain(entries: readonly AuditEntry[] = this.entries): boolean {
    let expectedPrev = GENESIS_HASH;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.sequence !== index + 1 || entry.previousHash !== expectedPrev) {
        return false;
      }
      const { hash, ...rest } = entry;
      if (computeEntryHash(rest) !== hash) {
        return false;
      }
      expectedPrev = hash;
    }
    return true;
  }
}

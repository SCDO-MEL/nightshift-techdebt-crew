import type { FileTraceSink } from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.js";

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO" | string;
  readonly type: "BUG" | "VULNERABILITY" | "CODE_SMELL" | string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly effortMinutes: number;
}

export interface QualityGateCondition {
  readonly status: string;
  readonly metricKey: string;
  readonly actualValue?: string;
  readonly errorThreshold?: string;
}

export interface QualityGateStatus {
  readonly status: "OK" | "WARN" | "ERROR" | "NONE" | string;
  readonly conditions: readonly QualityGateCondition[];
}

export interface ScanResult {
  readonly scannedAt: string;
  readonly qualityGate: QualityGateStatus;
  readonly issues: readonly SonarIssue[];
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function parseEffortMinutes(effort?: string): number {
  if (!effort) return 15;
  let total = 0;
  let numStart = -1;
  for (let i = 0; i < effort.length; i += 1) {
    const code = effort.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    if (isDigit) {
      if (numStart === -1) numStart = i;
    } else if (numStart !== -1) {
      const value = Number.parseInt(effort.slice(numStart, i), 10);
      if (effort.startsWith("min", i)) {
        total += value;
      } else if (effort[i] === "h") {
        total += value * 60;
      }
      numStart = -1;
    }
  }
  return total > 0 ? total : 15;
}

export class SonarScanner {
  constructor(
    private readonly config: NightShiftConfig,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly traceSink?: FileTraceSink,
  ) {}

  private buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.config.sonarToken) {
      const encoded = Buffer.from(`${this.config.sonarToken}:`, "utf8").toString("base64");
      headers.Authorization = `Basic ${encoded}`;
    }
    return headers;
  }

  async fetchQualityGate(branch?: string): Promise<QualityGateStatus> {
    const params = new URLSearchParams({ projectKey: this.config.sonarProjectKey });
    if (branch) params.set("branch", branch);
    const url = `${this.config.sonarBaseUrl}/api/qualitygates/project_status?${params.toString()}`;
    const response = await this.fetchImpl(url, { headers: this.buildAuthHeaders() });
    if (!response.ok) {
      throw new Error(`SonarQube Quality Gate API error: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      projectStatus?: { status?: string; conditions?: QualityGateCondition[] };
    };
    return {
      status: payload.projectStatus?.status ?? "NONE",
      conditions: payload.projectStatus?.conditions ?? [],
    };
  }

  async fetchOpenIssues(pageSize = 50): Promise<SonarIssue[]> {
    const params = new URLSearchParams({
      componentKeys: this.config.sonarProjectKey,
      resolved: "false",
      ps: String(pageSize),
    });
    const url = `${this.config.sonarBaseUrl}/api/issues/search?${params.toString()}`;
    const response = await this.fetchImpl(url, { headers: this.buildAuthHeaders() });
    if (!response.ok) {
      throw new Error(`SonarQube Issues API error: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      issues?: Array<{
        key: string;
        rule: string;
        severity: string;
        type: string;
        component: string;
        line?: number;
        message: string;
        effort?: string;
      }>;
    };
    return (payload.issues ?? []).map((raw) => ({
      key: raw.key,
      rule: raw.rule,
      severity: raw.severity,
      type: raw.type,
      component: raw.component,
      line: raw.line,
      message: raw.message,
      effortMinutes: parseEffortMinutes(raw.effort),
    }));
  }

  async scan(traceId: string): Promise<ScanResult> {
    const scannedAt = new Date().toISOString();
    const [qualityGate, issues] = await Promise.all([
      this.fetchQualityGate(),
      this.fetchOpenIssues(),
    ]);

    if (this.traceSink) {
      await this.traceSink.record({
        traceId,
        type: "agent.step",
        timestamp: scannedAt,
        data: {
          agent: "scanner",
          qualityGateStatus: qualityGate.status,
          openIssuesCount: issues.length,
        },
      } as never);
    }

    return { scannedAt, qualityGate, issues };
  }
}

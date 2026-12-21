import path from "node:path";

export interface NightShiftConfig {
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly runsDir: string;
  readonly traceFile: string;
  readonly logFile: string;
  readonly sonarBaseUrl: string;
  readonly sonarOrganization: string;
  readonly sonarProjectKey: string;
  readonly sonarToken: string | undefined;
  readonly ollamaHost: string;
  readonly modelName: string;
  readonly tirionBin: string;
  readonly maxRetries: number;
  readonly maxIssuesPerCycle: number;
  readonly dryRun: boolean;
  readonly allowNoneQualityGate: boolean;
}

export interface SafeConfigSummary {
  readonly repoRoot: string;
  readonly sonarBaseUrl: string;
  readonly sonarOrganization: string;
  readonly sonarProjectKey: string;
  readonly hasSonarToken: boolean;
  readonly ollamaHost: string;
  readonly modelName: string;
  readonly maxRetries: number;
  readonly maxIssuesPerCycle: number;
  readonly dryRun: boolean;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): NightShiftConfig {
  const repoRoot = path.resolve(env.REPO_ROOT ?? process.cwd());
  const stateDir = path.join(repoRoot, ".omega");
  const runsDir = path.join(repoRoot, "runs");
  const traceFile = env.OMEGA_TRACE_FILE
    ? path.resolve(env.OMEGA_TRACE_FILE)
    : path.join(runsDir, "omega-trace.json");
  const logFile = path.join(runsDir, "night-shift.log");

  const parsedRetries = Number.parseInt(env.NIGHTSHIFT_MAX_RETRIES ?? "2", 10);
  const maxRetries = Number.isFinite(parsedRetries) && parsedRetries >= 0 ? parsedRetries : 2;
  const parsedBatch = Number.parseInt(env.NIGHTSHIFT_MAX_ISSUES_PER_CYCLE ?? "3", 10);
  const maxIssuesPerCycle = Number.isFinite(parsedBatch) && parsedBatch > 0 ? parsedBatch : 3;

  return {
    repoRoot,
    stateDir,
    runsDir,
    traceFile,
    logFile,
    sonarBaseUrl: stripTrailingSlashes(env.SONAR_BASE_URL ?? "https://sonarcloud.io"),
    sonarOrganization: env.SONAR_ORGANIZATION ?? env.TIRION_VORTEX_ORGANIZATION ?? "scdo-mel",
    sonarProjectKey: env.SONAR_PROJECT_KEY ?? env.TIRION_VORTEX_PROJECT ?? "SCDO-MEL_nightshift-techdebt-crew",
    sonarToken: env.SONAR_TOKEN,
    ollamaHost: stripTrailingSlashes(env.OLLAMA_HOST ?? "http://127.0.0.1:11434"),
    modelName: env.NIGHTSHIFT_MODEL ?? "qwen2.5-coder:1.5b",
    tirionBin: env.TIRION_BIN ?? "tirion",
    maxRetries,
    maxIssuesPerCycle,
    dryRun: env.NIGHTSHIFT_DRY_RUN === "1" || env.NIGHTSHIFT_DRY_RUN === "true",
    allowNoneQualityGate: env.NIGHTSHIFT_ALLOW_NONE_QG !== "false",
  };
}

export function toSafeSummary(config: NightShiftConfig): SafeConfigSummary {
  return {
    repoRoot: config.repoRoot,
    sonarBaseUrl: config.sonarBaseUrl,
    sonarOrganization: config.sonarOrganization,
    sonarProjectKey: config.sonarProjectKey,
    hasSonarToken: Boolean(config.sonarToken && config.sonarToken.length > 0),
    ollamaHost: config.ollamaHost,
    modelName: config.modelName,
    maxRetries: config.maxRetries,
    maxIssuesPerCycle: config.maxIssuesPerCycle,
    dryRun: config.dryRun,
  };
}

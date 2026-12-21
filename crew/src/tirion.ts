import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  SubagentSupervisor,
} from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.js";

const execFileAsync = promisify(execFile);

export interface TirionRunRequest {
  readonly prompt: string;
  readonly workingDirectory: string;
  readonly mode?: "build" | "ask" | "plan";
  readonly access?: "workspace" | "auto" | "full";
  readonly timeoutMs?: number;
}

export interface TirionRunResult {
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly exitCode: number;
  readonly finalText: string;
  readonly model?: string;
  readonly toolCalls: number;
  readonly error?: string;
}

export function parseTirionResultJson(stdout: string, exitCode: number): TirionRunResult {
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf("{");
  const jsonEnd = trimmed.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as {
        session_id?: string;
        outcome?: { status?: string };
        exit_code?: number;
        final_text?: string;
        effective_model?: string;
        configured_model?: string;
        tools?: { calls?: number };
        error?: string;
      };
      const completed = parsed.outcome?.status === "completed" && (parsed.exit_code ?? exitCode) === 0;
      return {
        ok: completed,
        sessionId: parsed.session_id,
        exitCode: parsed.exit_code ?? exitCode,
        finalText: parsed.final_text ?? "",
        model: parsed.effective_model ?? parsed.configured_model,
        toolCalls: parsed.tools?.calls ?? 0,
        error: parsed.error,
      };
    } catch {
      // Fall through to plain-text error below.
    }
  }
  return {
    ok: exitCode === 0,
    exitCode,
    finalText: trimmed,
    toolCalls: 0,
    error: exitCode === 0 ? undefined : `Tirion exited with code ${exitCode}`,
  };
}

export class TirionRunner {
  private readonly supervisor: SubagentSupervisor;

  constructor(private readonly config: NightShiftConfig) {
    const storePath = path.join(config.stateDir, "subagent-sessions.json");
    const store = new FileSubagentSessionStore(storePath);
    const runner = new CommandSubagentRunner({ defaultTimeoutMs: 300_000 });
    this.supervisor = new SubagentSupervisor({
      runner,
      store,
      supervisorId: "nightshift-tirion-supervisor",
      maxConcurrent: 2,
      maxDepth: 2,
    });
  }

  async sweepStaleSessions(): Promise<number> {
    const swept = await this.supervisor.sweepStaleSessions("Recovered stale Tirion session on Night Shift startup");
    return swept.length;
  }

  dispose(): void {
    this.supervisor.dispose();
  }

  async run(request: TirionRunRequest): Promise<TirionRunResult> {
    const args = [
      "--prompt",
      request.prompt,
      "--cd",
      request.workingDirectory,
      "--mode",
      request.mode ?? "build",
      "--access",
      request.access ?? "workspace",
      "--format",
      "result-json",
    ];

    try {
      const { stdout } = await execFileAsync(this.config.tirionBin, args, {
        cwd: request.workingDirectory,
        timeout: request.timeoutMs ?? 240_000,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          OLLAMA_HOST: this.config.ollamaHost,
        },
      });
      return parseTirionResultJson(stdout, 0);
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; code?: number; message?: string };
      if (execErr.stdout) {
        const parsed = parseTirionResultJson(execErr.stdout, typeof execErr.code === "number" ? execErr.code : 1);
        if (parsed.sessionId) {
          return parsed;
        }
      }
      return {
        ok: false,
        exitCode: typeof execErr.code === "number" ? execErr.code : 1,
        finalText: execErr.stdout ?? "",
        toolCalls: 0,
        error: execErr.message ?? "Tirion invocation failed",
      };
    }
  }
}

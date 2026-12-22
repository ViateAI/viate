import { spawn } from "node:child_process";
import { redactInstallerOutput } from "./source.js";

export type SpawnResult = {
  status: number;
  stdout: string;
  stderr: string;
};

export type RunCommandOptions = {
  timeoutMs?: number;
  extraEnv?: NodeJS.ProcessEnv;
};

export type RunToolOptions = RunCommandOptions & {
  extraSecrets?: readonly string[];
  label?: string;
};

const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60_000;
const GIT_SAFE_CONFIG_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "credential.helper=",
] as const;

const KEEP_VIATE: Record<string, true> = {
  VIATE_DATA_DIR: true,
  VIATE_PNPM: true,
  VIATE_GIT: true,
};

const DROP_ENV: Record<string, true> = {
  NPM_TOKEN: true,
  NODE_AUTH_TOKEN: true,
  GIT_ASKPASS: true,
  GH_TOKEN: true,
  GITHUB_TOKEN: true,
  GIT_TOKEN: true,
  PNPM_TOKEN: true,
};

export function pluginSubprocessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {
    npm_config_ignore_scripts: "true",
    pnpm_config_ignoreScripts: "true",
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || DROP_ENV[key]) {
      continue;
    }
    if (key.startsWith("VIATE_") && !KEEP_VIATE[key] && /PASSWORD|SECRET|TOKEN|KEY|AUTH|CREDENTIAL/i.test(key)) {
      continue;
    }
    next[key] = value;
  }
  next.npm_config_ignore_scripts = "true";
  next.pnpm_config_ignoreScripts = "true";
  return next;
}

export function runCommand(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  options: RunCommandOptions = {},
): Promise<SpawnResult> {
  const { promise, resolve, reject } = Promise.withResolvers<SpawnResult>();
  const childEnv = options.extraEnv
    ? { ...pluginSubprocessEnv(env), ...options.extraEnv }
    : pluginSubprocessEnv(env);
  const child = spawn(command, args, {
    cwd,
    env: childEnv,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let settled = false;
  let timedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          killTimer = setTimeout(() => {
            child.kill("SIGKILL");
          }, 2_000);
          killTimer.unref();
        }, timeoutMs)
      : undefined;
  timer?.unref();

  const clearTimers = () => {
    if (timer) clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", (error) => {
    if (settled) return;
    settled = true;
    clearTimers();
    reject(error);
  });
  child.on("close", (status) => {
    if (settled) return;
    settled = true;
    clearTimers();
    if (timedOut) {
      reject(new Error(`command timed out after ${timeoutMs}ms`));
      return;
    }
    resolve({ status: status ?? 1, stdout, stderr });
  });
  return promise;
}

export async function runPnpm(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  options: RunToolOptions = {},
): Promise<SpawnResult> {
  const command = env.VIATE_PNPM?.trim() || "pnpm";
  const result = await runCommand(command, args, cwd, env, options);
  if (result.status !== 0) {
    const label = options.label ?? "plugin command";
    const detail = redactInstallerOutput(
      (result.stderr || result.stdout || "").replace(/\s+/g, " ").trim(),
      options.extraSecrets,
    ).slice(0, 300);
    throw new Error(
      detail ? `${label} failed (${result.status}): ${detail}` : `${label} failed (${result.status})`,
    );
  }
  return result;
}

export async function runGit(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  options: RunToolOptions = {},
): Promise<SpawnResult> {
  const command = env.VIATE_GIT?.trim() || "git";
  const gitEnv: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    ...options.extraEnv,
  };
  let result: SpawnResult;
  try {
    result = await runCommand(command, [...GIT_SAFE_CONFIG_ARGS, ...args], cwd, env, {
      ...options,
      extraEnv: gitEnv,
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new Error(`git command failed: ${redactInstallerOutput(raw, options.extraSecrets)}`);
  }
  if (result.status !== 0) {
    const label = options.label ?? "git command";
    const detail = redactInstallerOutput(
      (result.stderr || result.stdout || "").replace(/\s+/g, " ").trim(),
      options.extraSecrets,
    ).slice(0, 300);
    throw new Error(
      detail ? `${label} failed (${result.status}): ${detail}` : `${label} failed (${result.status})`,
    );
  }
  return result;
}

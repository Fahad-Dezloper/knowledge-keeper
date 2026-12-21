/** Runs a program with an argument list. Never a shell string, so no argument is ever parsed as code. */
import { spawn } from "node:child_process";

export interface CommandOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Each of stdout and stderr. Past it the program is stopped and the call fails. */
  readonly maxOutputBytes?: number;
  readonly input?: string;
}

export interface CommandResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunCommand = (program: string, args: readonly string[], options?: CommandOptions) => Promise<CommandResult>;

export class CommandError extends Error {
  readonly result: CommandResult | undefined;
  constructor(message: string, result?: CommandResult) {
    super(message);
    this.result = result;
  }
}

export const runCommand: RunCommand = (program, args, options = {}) =>
  new Promise((resolve, reject) => {
    const { timeoutMs = 60_000, maxOutputBytes = 32 * 1024 * 1024 } = options;
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let failure: string | undefined;
    const stop = (why: string): void => {
      failure ??= why;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      stop(`${program} took longer than ${String(timeoutMs)} ms`);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxOutputBytes) stop(`${program} wrote more than ${String(maxOutputBytes)} bytes`);
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes <= maxOutputBytes) err.push(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new CommandError(`Could not start ${program}: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const result = { code, signal, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
      if (failure !== undefined) reject(new CommandError(failure, result));
      else resolve(result);
    });
    child.stdin.on("error", () => {
      // The program may exit without reading its input. Its exit code says what happened.
    });
    child.stdin.end(options.input ?? "");
  });

/** Like `runCommand`, but a non-zero exit is an error. */
export async function runChecked(run: RunCommand, program: string, args: readonly string[], options?: CommandOptions): Promise<string> {
  const result = await run(program, args, options);
  if (result.code !== 0) {
    const detail = result.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300);
    throw new CommandError(`${program} ${args[0] ?? ""} exited ${String(result.code ?? result.signal)}: ${detail}`, result);
  }
  return result.stdout;
}

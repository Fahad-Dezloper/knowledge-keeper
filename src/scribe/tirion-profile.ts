/**
 * How the crew starts headless Tirion under Omega. The paths and variables are the smallest set spike 1
 * found for Tirion 0.5 signed in through Claude Code; spike 7 chose the shell sandbox and network
 * settings. See docs/FINDINGS.md.
 */
import { homedir } from "node:os";

export const TIRION = `${homedir()}/.local/bin/tirion`;
export const RESULT_FILE = "tirion-result.json";

export const TIRION_NEEDS = {
  env: ["HOME", "USER"],
  writable: [
    "~/.tirion/workspaces",
    "~/.tirion/cache/global/claude-code",
    "~/Library/Application Support/Tirion/runtime/file-mutation-leases-v1",
  ],
  readable: ["~/Library/Keychains"],
} as const;

export const expandHome = (path: string): string => path.replace(/^~(?=\/|$)/, homedir());

export interface TirionArgsOptions {
  readonly resultFile?: string;
  readonly maxModelRequests?: number;
  readonly timeoutSeconds?: number;
  readonly extra?: readonly string[];
}

export const tirionArgs = ({ resultFile = RESULT_FILE, maxModelRequests = 12, timeoutSeconds = 240, extra = [] }: TirionArgsOptions = {}): string[] => [
  // `--prompt -` reads the task from stdin, which is where Omega writes it. One channel, sent once.
  ...["--prompt", "-", "--format", "result-json", "--result-file", resultFile],
  ...["--max-model-requests", String(maxModelRequests), "--timeout", String(timeoutSeconds), "--no-subagents"],
  ...extra,
];

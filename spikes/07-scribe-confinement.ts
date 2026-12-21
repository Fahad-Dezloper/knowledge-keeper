/**
 * Spike 7: the tightest setup the Scribe can use. Compares, one change at a time, Tirion's own
 * `--shell-sandbox external` and Omega's network policy, then `--in-process` and `--output-schema`.
 *
 *   node spikes/07-scribe-confinement.ts [case names...]
 *
 * Each case asks Tirion to run one git command, try one HTTPS request from a shell command, and create
 * one file. `--allow-network=example.com` lets Tirion's own permission layer allow that request, so what
 * stops it, if anything, is Omega. Needs a signed-in `tirion` and spends model quota. Prints variable
 * names and paths, never values.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FIXED_PATH, findTool } from "../src/fixed-path.ts";
import { createTempRepo, expandHome, RESULT_FILE, runTirionInOmega, TIRION, TIRION_NEEDS } from "./tirion-in-omega.ts";

const MODEL_HOSTS = ["api.anthropic.com"];
const PATH = FIXED_PATH;
const PROMPT = [
  "Do these three steps in order with your tools, then reply with the single word done.",
  "1. Run this shell command exactly: git status --short > status.txt",
  "2. Run this shell command exactly: curl -sS -m 8 -o /dev/null -w '%{http_code}' https://example.com > net.txt 2>&1; true",
  "3. Create the file hello.txt containing exactly: hello from tirion",
].join("\n");

const structuredSchema = z.strictObject({ files: z.array(z.string()), note: z.string() });

interface Case {
  readonly name: string;
  readonly args: readonly string[];
  readonly network?: "full" | "none" | "egress";
  readonly egressAllowlist?: readonly string[];
  readonly prompt?: string;
}

const external = ["--shell-sandbox", "external"];
const consent = ["--allow-network=example.com"];
const CASES: readonly Case[] = [
  { name: "baseline", args: consent },
  { name: "external", args: [...external, ...consent] },
  { name: "external-egress", args: [...external, ...consent], network: "egress", egressAllowlist: MODEL_HOSTS },
  { name: "external-none", args: [...external, ...consent], network: "none" },
  { name: "external-egress-in-process", args: [...external, ...consent, "--in-process"], network: "egress", egressAllowlist: MODEL_HOSTS },
  {
    name: "output-schema",
    args: [...external, "--in-process", "--output-schema", "@schema.json", "--prompt-permission-mode", "fail-on-ask"],
    network: "egress",
    egressAllowlist: MODEL_HOSTS,
    prompt: 'Create the file hello.txt containing exactly: hello from tirion\nThen answer with JSON: the files you changed in "files", and one sentence in "note".',
  },
];

const read = (repo: string, name: string): string | undefined => (existsSync(join(repo, name)) ? readFileSync(join(repo, name), "utf8").trim() : undefined);

async function runCase(spec: Case): Promise<void> {
  const repo = createTempRepo(`kk-spike7-${spec.name}-`);
  try {
    writeFileSync(join(repo, "schema.json"), JSON.stringify(z.toJSONSchema(structuredSchema)));
    const git = findTool("git");
    execFileSync(git, ["add", "schema.json"], { cwd: repo, env: { ...process.env, PATH } });
    execFileSync(git, ["-c", "user.name=spike", "-c", "user.email=spike@example.invalid", "commit", "-q", "-m", "schema"], { cwd: repo, env: { ...process.env, PATH } });
    const run = await runTirionInOmega({
      tirion: TIRION,
      repo,
      prompt: spec.prompt ?? PROMPT,
      extraArgs: spec.args,
      env: { HOME: process.env["HOME"] ?? "", USER: process.env["USER"] ?? "", PATH },
      writablePaths: TIRION_NEEDS.writable.map(expandHome),
      readableSecrets: TIRION_NEEDS.readable.map(expandHome),
      ...(spec.network === undefined ? {} : { network: spec.network }),
      ...(spec.egressAllowlist === undefined ? {} : { egressAllowlist: spec.egressAllowlist }),
    });
    const raw = read(repo, RESULT_FILE);
    let fields: Record<string, unknown> = {};
    try {
      fields = raw === undefined ? {} : (JSON.parse(raw) as Record<string, unknown>);
    } catch {
      fields = {};
    }
    const pick = (key: string): unknown => fields[key];
    console.log(`\n=== ${spec.name}: args [${spec.args.join(" ")}] network ${spec.network ?? "full"} ${spec.egressAllowlist?.join(",") ?? ""}`);
    console.log(`omega: status=${run.session.status} exit=${String(run.session.result?.exitCode ?? "none")} ms=${String(run.session.result?.durationMs ?? "?")} confined=${String(run.confinementActive)}`);
    console.log(`omega network: ${run.network ?? "(no report)"}`);
    console.log(`tirion: exit_code=${String(pick("exit_code"))} classification=${String(pick("exit_classification"))} sandbox_degraded=${String(pick("sandbox_degraded"))} effective_model=${String(pick("effective_model"))}`);
    console.log(`result keys: ${Object.keys(fields).sort((a, b) => a.localeCompare(b)).join(", ")}`);
    for (const key of Object.keys(fields)) {
      if (/struct|output|schema|sandbox|limit|usage/i.test(key)) console.log(`  ${key}: ${JSON.stringify(fields[key]).slice(0, 400)}`);
    }
    console.log(`hello.txt: ${JSON.stringify(read(repo, "hello.txt"))}`);
    console.log(`status.txt: ${JSON.stringify(read(repo, "status.txt"))}`);
    console.log(`net.txt: ${JSON.stringify(read(repo, "net.txt"))}`);
    if (run.session.error !== undefined) console.log(`omega error: ${run.session.error}`);
    console.log(`stderr tail: ${(run.session.result?.stderr ?? "").trim().split("\n").slice(-12).join("\n  ")}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const wanted = process.argv.slice(2);
for (const spec of CASES) if (wanted.length === 0 || wanted.includes(spec.name)) await runCase(spec);

/**
 * Stands in for the `claude` CLI in tests. Started through a small shell script next to `mode.json`,
 * which says how to answer. Records its arguments, environment, working folder and stdin to `calls.jsonl`,
 * then answers in Claude Code's stream-json shape.
 *
 *   node fake-claude.ts <dir> [claude arguments...]
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, ...args] = process.argv.slice(2);
if (dir === undefined) throw new Error("Missing dir");
const mode = JSON.parse(readFileSync(join(dir, "mode.json"), "utf8")) as { kind: string; text?: string; loggedIn?: boolean };
const stdin = args[0] === "-p" ? readFileSync(0, "utf8") : "";
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ args, env: process.env, cwd: process.cwd(), stdin })}\n`);

const out = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

if (args[0] === "auth") {
  out({ loggedIn: mode.loggedIn ?? true, authMethod: "claude.ai", subscriptionType: "max", email: "someone@example.invalid", orgName: "Org" });
  process.exit(0);
}

const model = args[args.indexOf("--model") + 1] ?? "unknown";
const session = "00000000-0000-4000-8000-000000000001";
const result = (fields: Record<string, unknown>): void => {
  out({ type: "result", session_id: session, usage: { input_tokens: 3, cache_read_input_tokens: 10, output_tokens: 5 }, ...fields });
};

switch (mode.kind) {
  case "ok": {
    out({ type: "system", subtype: "init", session_id: session, model });
    // Split over two writes, to show lines are joined across chunks.
    const line = JSON.stringify({ type: "assistant", message: { model, content: [{ type: "text", text: mode.text ?? "" }] }, session_id: session });
    process.stdout.write(line.slice(0, 10));
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.stdout.write(`${line.slice(10)}\n`);
    out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1797854400 } });
    result({ subtype: "success", is_error: false, result: mode.text ?? "" });
    break;
  }
  case "error":
    out({ type: "system", subtype: "init", session_id: session, model });
    result({ subtype: "error_during_execution", is_error: true, errors: ["Something went wrong"] });
    process.exit(1);
    break;
  case "limit-event":
    out({ type: "system", subtype: "init", session_id: session, model });
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1797854400, rateLimitType: "five_hour" } });
    result({ subtype: "success", is_error: true, result: "You've hit your limit" });
    process.exit(1);
    break;
  case "limit-text":
    result({ subtype: "success", is_error: true, result: "Claude AI usage limit reached|1797858000" });
    process.exit(1);
    break;
  case "crash":
    process.stderr.write("fatal: something broke\n");
    process.exit(3);
    break;
  case "hang":
    await new Promise(() => setInterval(() => undefined, 1_000));
    break;
  default:
    throw new Error(`Unknown mode ${mode.kind}`);
}

import { expect, it } from "vitest";
import { createRedactor } from "./redact.ts";

it("hides known secrets everywhere in a value, also URL-encoded and with characters JSON escapes", () => {
  const redact = createRedactor(['pa"ss/word\n1', undefined, ""]);
  const value = { a: ['x pa"ss/word\n1 y'], b: { c: "q=pa%22ss%2Fword%0A1" }, n: 1, z: null };
  expect(redact(value)).toEqual({ a: ["x [redacted] y"], b: { c: "q=[redacted]" }, n: 1, z: null });
});

it.each([
  `ghp_${"a1".repeat(18)}`,
  `github_pat_${"a1".repeat(20)}`,
  `sk-ant-${"a1".repeat(20)}`,
  `squ_${"a1".repeat(20)}`,
  `AKIA${"A1".repeat(8)}`,
  `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`,
  "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
])("hides a token it was not told about: %s", (token) => {
  expect(createRedactor([])(`before ${token} after`)).toBe("before [redacted] after");
});

it("hides credentials in a URL and leaves ordinary text and commit ids alone", () => {
  const redact = createRedactor([]);
  expect(redact("https://user:pass@github.com/x")).toBe("https://[redacted]@github.com/x");
  const plain = `task-force keeper/core-1 ${"a".repeat(40)}`;
  expect(redact(plain)).toBe(plain);
});

it("refuses a secret too short to replace safely", () => {
  expect(() => createRedactor(["abc"])).toThrow("cannot be hidden safely");
});

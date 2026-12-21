import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { commitSchema } from "../schemas.ts";
import { sha } from "./fakes.ts";

it("makes fake commit ids from SHA-256, shaped like real ones", () => {
  const id = sha("fake-base");
  expect(commitSchema.parse(id)).toBe(id);
  expect(id).toBe(createHash("sha256").update("fake-base").digest("hex").slice(0, 40));
  expect(sha("fake-base")).toBe(id);
  expect(sha("other")).not.toBe(id);
});

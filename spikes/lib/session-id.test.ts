import { describe, expect, it } from "vitest";
import { isAllowedSessionId, keeperSessionId } from "./session-id.ts";

describe("isAllowedSessionId", () => {
  it.each(["keeper-item.1_a", "0f8fad5b-d9cb-469f-a165-70867728950e", "a".repeat(128)])("allows %s", (id) => {
    expect(isAllowedSessionId(id)).toBe(true);
  });
  it.each(["", "-a", ".a", "a b", "a/b", "\u00e9a", "sess_1234", "SESS_1234", "a".repeat(129)])("refuses %j", (id) => {
    expect(isAllowedSessionId(id)).toBe(false);
  });
});

describe("keeperSessionId", () => {
  it("builds a lower-case id", () => {
    expect(keeperSessionId("Core-12", "ABC")).toBe("keeper-core-12-abc");
  });
  it("refuses an item id that cannot be part of one", () => {
    expect(() => keeperSessionId("lib/core.js", "abc")).toThrow("Not a session id");
  });
});

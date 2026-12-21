import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sourceSchema, type Source } from "../evidence/sources.ts";
import { checkQuotes } from "../quote-check.ts";
import { verifiedDossierSchema } from "../schemas.ts";

const root = join(import.meta.dirname, "..", "..");
const fixture = verifiedDossierSchema.parse(JSON.parse(readFileSync(join(root, "fixtures", "verified", "core-finalize.json"), "utf8")));
const cache = join(root, ".work", "cache");
const files = [join(cache, "commits", "4e1c6144dd95d5caa675f0690eb99314d39e32c1.json"), join(cache, "prs", "256.json")];

describe("the hand-written VerifiedDossier for core-finalize", () => {
  it("is a valid VerifiedDossier that names no one", () => {
    expect(fixture.itemId).toBe("core-finalize");
    expect(JSON.stringify(fixture)).not.toMatch(/@\w/);
  });

  // The evidence cache lives in .work/, which git ignores, so this runs only where it was collected.
  it.skipIf(!files.every((file) => existsSync(file)))("quotes only words that are in the cached sources", () => {
    const sources: Source[] = files.map((file) => sourceSchema.parse(JSON.parse(readFileSync(file, "utf8"))));
    const checked = checkQuotes({ itemId: fixture.itemId, behaviours: fixture.behaviours, questions: fixture.questions }, sources);
    expect(checked.rejected).toEqual([]);
  });
});

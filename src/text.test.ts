import { describe, expect, it } from "vitest";
import { headingOf, listItemOf, markdownToHtml } from "./letter/render.ts";
import { beforeChar, firstFencedBlock, isSpace, replaceBlocks, trimChar, trimEndChar, wholeFenceBody, wholeFencedLines, words } from "./text.ts";

/** Long hostile input: the shapes that made the old expressions backtrack. */
const HOSTILE = 100_000;
const fast = (work: () => unknown): void => {
  const start = performance.now();
  work();
  expect(performance.now() - start).toBeLessThan(1_000);
};

describe("small helpers", () => {
  it("knows whitespace like \\s does, one character at a time", () => {
    for (const char of [" ", "\t", "\n", "\r", "\u00a0", "\u2028", "\ufeff"]) expect(isSpace(char)).toBe(true);
    for (const char of ["a", "-", "", undefined]) expect(isSpace(char)).toBe(false);
  });

  it("trims a repeated character from the ends only", () => {
    expect(trimEndChar("https://x.example///", "/")).toBe("https://x.example");
    expect(trimEndChar("///", "/")).toBe("");
    expect(trimEndChar("a/b", "/")).toBe("a/b");
    expect(trimChar("--a-b--", "-")).toBe("a-b");
    expect(trimChar("----", "-")).toBe("");
    fast(() => trimEndChar(`${"/".repeat(HOSTILE)}x`, "/"));
  });

  it("cuts at the first occurrence of a character", () => {
    expect(beforeChar("repos/a/pulls?state=all&x=?", "?")).toBe("repos/a/pulls");
    expect(beforeChar("repos/a/pulls", "?")).toBe("repos/a/pulls");
  });

  it("splits words and says where each one starts", () => {
    expect(words("  12  ab\tc d", 3)).toEqual([
      { text: "12", start: 2, end: 4 },
      { text: "ab", start: 6, end: 8 },
      { text: "c", start: 9, end: 10 },
    ]);
    expect(words("   ", 2)).toEqual([]);
    fast(() => words(" ".repeat(HOSTILE), 10));
  });
});

describe("replaceBlocks", () => {
  const upper = (_whole: string, body: string): string => `[${body.toUpperCase()}]`;
  it("replaces each block up to its first closing tag, with the body trimmed", () => {
    expect(replaceBlocks("a <t> x </t> b <t>y</t>", "<t>", "</t>", upper)).toBe("a [X] b [Y]");
    expect(replaceBlocks("<t><t>in</t>out</t>", "<t>", "</t>", upper)).toBe("[<T>IN]out</t>");
  });

  it("leaves an unclosed block and the text around it alone, and can keep a block whole", () => {
    expect(replaceBlocks("a <t> never closed", "<t>", "</t>", upper)).toBe("a <t> never closed");
    expect(replaceBlocks("x<t>keep</t>y", "<t>", "</t>", (whole) => whole)).toBe("x<t>keep</t>y");
    fast(() => replaceBlocks("<t>".repeat(HOSTILE), "<t>", "</t>", upper));
  });
});

describe("fences", () => {
  it("finds the first fenced block anywhere, with or without a language", () => {
    expect(firstFencedBlock('Done.\n```json\n{"a":1}\n```\nmore ```x```', ["json"])).toBe('{"a":1}');
    expect(firstFencedBlock("``` {} ```", ["json"])).toBe("{}");
    expect(firstFencedBlock("```json```", ["json"])).toBe("");
    expect(firstFencedBlock("no fence", ["json"])).toBeUndefined();
    expect(firstFencedBlock("```json\n{} never closed", ["json"])).toBeUndefined();
    fast(() => firstFencedBlock(`\`\`\`${" ".repeat(HOSTILE)}`, ["json"]));
  });

  it("reads a reply that is one fence as a whole, and nothing else", () => {
    expect(wholeFenceBody('  ```json\n{"b":2}\n```  ', ["json"])).toBe('{"b":2}');
    expect(wholeFenceBody("```{}```", ["json"])).toBe("{}");
    expect(wholeFenceBody('text ```json {"b":2}```', ["json"])).toBeUndefined();
    expect(wholeFenceBody("`````", ["json"])).toBeUndefined();
    fast(() => wholeFenceBody(`\`\`\`${" \n".repeat(HOSTILE)}x`, ["json"]));
  });

  it("unwraps a letter fenced on its own lines, keeping the inside as written", () => {
    expect(wholeFencedLines("```markdown\n# Letter\n\n- a\n```", ["markdown", "md"])).toBe("# Letter\n\n- a");
    expect(wholeFencedLines("```\nplain\n```\n", ["markdown", "md"])).toBe("plain");
    expect(wholeFencedLines("```md  \nx\n```", ["markdown", "md"])).toBe("x");
    expect(wholeFencedLines("```\n\n```", ["markdown", "md"])).toBe("");
    expect(wholeFencedLines("```js\nx\n```", ["markdown", "md"])).toBeUndefined();
    expect(wholeFencedLines("```\nx```", ["markdown", "md"])).toBeUndefined();
    expect(wholeFencedLines("```\n```", ["markdown", "md"])).toBeUndefined();
    expect(wholeFencedLines("# no fence", ["markdown", "md"])).toBeUndefined();
    fast(() => wholeFencedLines(`\`\`\`\n${"\n".repeat(HOSTILE)}`, ["md"]));
  });
});

describe("the letter's Markdown lines", () => {
  it("reads headings of level 1 to 3 only, with a space after the marks", () => {
    expect(headingOf("## Safe now")).toEqual({ level: 2, text: "Safe now" });
    expect(headingOf("#\tTabbed")).toEqual({ level: 1, text: "Tabbed" });
    expect(headingOf("#### too deep")).toBeUndefined();
    expect(headingOf("#tag")).toBeUndefined();
    expect(headingOf("plain")).toBeUndefined();
  });

  it("reads list items marked with - or *, but not bold text", () => {
    expect(listItemOf("- one")).toBe("one");
    expect(listItemOf("   *  two")).toBe("two");
    expect(listItemOf("**bold** line")).toBeUndefined();
    expect(listItemOf("-nospace")).toBeUndefined();
  });

  it("renders links, code and bold as before, and leaves broken forms as text", () => {
    expect(markdownToHtml("see [PR 3](https://github.com/x/y/pull/3) and `a<b` **now**")).toBe(
      '<p>see <a href="https://github.com/x/y/pull/3">PR 3</a> and <code>a&lt;b</code> <strong>now</strong></p>',
    );
    expect(markdownToHtml("[a](b c) [](x) `` **x*y** [x] (y)")).toBe("<p>[a](b c) [](x) `` **x*y** [x] (y)</p>");
    expect(markdownToHtml("[**bold link**](letter.md)")).toBe('<p><a href="letter.md"><strong>bold link</strong></a></p>');
    expect(markdownToHtml("[bad](javascript:alert(1))")).toBe("<p>bad)</p>");
  });

  it("stays fast on long lines of unclosed marks", () => {
    for (const mark of ["[", "`", "**", "[x](", "- ", "#"]) fast(() => markdownToHtml(mark.repeat(HOSTILE / mark.length)));
  });
});

import { describe, expect, it } from "vitest";
import { listFunctions } from "./functions.ts";

const SOURCE = `/**
 * A class.
 */
export default class Box extends Base {
  constructor(options) {
    super();
    this.options = options || {};
  }

  /**
   * Adds a thing.
   * @param {string} thing
   */
  add(thing) {
    if (!thing) {
      return this;
    }
    for (const part of thing) {
      this.parts.push(part ?? "");
    }
    items.forEach(function (item) {
      if (item.ok && item.ready) count++;
    });
    return thing.length > 1 ? this : null;
  }

  get size() {
    return this.parts.length;
  }
}

function helper(value) {
  switch (value) {
    case 1:
      return "one";
    case 2:
      return "two";
    default:
      try {
        return String(value);
      } catch (error) {
        return "";
      }
  }
}

const arrow = (a) => a.b || a.c;
Box.prototype.legacy = function () {
  const inner = function named() {
    while (x) x--;
  };
  return inner;
};
`;

describe("listFunctions", () => {
  const spans = listFunctions(SOURCE, "box.js");
  const byName = new Map(spans.map((span) => [span.name, span]));

  it("finds methods, functions, arrows, prototype assignments and named expressions, in order", () => {
    expect(spans.map(({ name }) => name)).toEqual(["Box.constructor", "Box.add", "Box.size", "helper", "arrow", "Box.legacy", "inner"]);
  });

  it("gives the lines of each function, without its JSDoc", () => {
    expect(byName.get("Box.add")).toMatchObject({ startLine: 14, endLine: 25 });
    expect(byName.get("helper")).toMatchObject({ startLine: 32, endLine: 45 });
  });

  it("counts one plus each if, loop, case, catch, &&, ||, ?? and ?:", () => {
    expect(byName.get("Box.constructor")?.complexity).toBe(2); // ||
    // if, for, ??, ?:, plus the anonymous callback's if and &&, which belong to add.
    expect(byName.get("Box.add")?.complexity).toBe(7);
    expect(byName.get("Box.size")?.complexity).toBe(1);
    expect(byName.get("helper")?.complexity).toBe(4); // two cases and a catch; default is not a decision
    expect(byName.get("arrow")?.complexity).toBe(2);
  });

  it("measures a nested named function on its own", () => {
    expect(byName.get("Box.legacy")?.complexity).toBe(1);
    expect(byName.get("inner")?.complexity).toBe(2);
  });

  it("lists one start offset per code line, never a comment line", () => {
    const add = byName.get("Box.add");
    const lines = (add?.codeLineStarts ?? []).map((offset) => SOURCE.slice(0, offset).split("\n").length);
    expect(lines).toEqual([14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
  });
});

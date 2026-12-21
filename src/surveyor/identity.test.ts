import { expect, it } from "vitest";
import { isBot, mergeIdentities, noreplyLogin } from "./identity.ts";

it("joins one person's names and addresses, and keeps other people apart", () => {
  const people = mergeIdentities([
    { name: "Ada Lovelace", email: "ada@work.example" },
    { name: "ada lovelace", email: "ada@home.example" }, // same name, other case
    { name: "A. Lovelace", email: "ada@home.example" }, // same address, other name
    { name: "Ada L", email: "12345+adal@users.noreply.github.com" },
    { name: "adal", email: "adal@laptop.example" }, // name equals the noreply login
    { name: "Grace Hopper", email: "grace@example.invalid" },
  ]);
  const ada = people.get("Ada Lovelace <ada@work.example>");
  expect(people.get("ada lovelace <ada@home.example>")).toBe(ada);
  expect(people.get("A. Lovelace <ada@home.example>")).toBe(ada);
  expect(people.get("adal <adal@laptop.example>")).toBe(people.get("Ada L <12345+adal@users.noreply.github.com>"));
  expect(people.get("Grace Hopper <grace@example.invalid>")).not.toBe(ada);
  expect(new Set(people.values()).size).toBe(3);
  // The ids name no one.
  for (const id of people.values()) expect(id).toMatch(/^person-\d+$/);
});

it("reads GitHub noreply addresses with and without the number", () => {
  expect(noreplyLogin("29139614+Renovate-Bot@users.noreply.github.com")).toBe("renovate-bot");
  expect(noreplyLogin("quillfeather@users.noreply.github.com")).toBe("quillfeather");
  expect(noreplyLogin("quillfeather@example.com")).toBeUndefined();
});

it("recognises bots", () => {
  expect(isBot({ name: "renovate[bot]", email: "29139614+renovate[bot]@users.noreply.github.com" })).toBe(true);
  expect(isBot({ name: "dependabot", email: "x@example.com" })).toBe(true);
  expect(isBot({ name: "Robot Person", email: "robot@example.com" })).toBe(false);
});

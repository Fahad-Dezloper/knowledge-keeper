/**
 * Small text helpers that run in linear time. They replace regular expressions whose backtracking
 * could take super-linear time on long input (model replies, letters, `ps` output, `.env` files).
 */

/** Whitespace as `\s` means it, for one character. */
export const isSpace = (char: string | undefined): boolean => char !== undefined && char.trim() === "" && char !== "";

/** `text` without any run of `char` at its end. */
export function trimEndChar(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end--;
  return text.slice(0, end);
}

/** `text` without any run of `char` at either end. */
export function trimChar(text: string, char: string): string {
  let start = 0;
  while (start < text.length && text[start] === char) start++;
  return trimEndChar(text.slice(start), char);
}

/** `text` up to its first `char`, or all of it. */
export function beforeChar(text: string, char: string): string {
  const at = text.indexOf(char);
  return at === -1 ? text : text.slice(0, at);
}

export interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/** The first `count` whitespace-separated words of `line`, with where each starts and ends. */
export function words(line: string, count: number): Token[] {
  const out: Token[] = [];
  let at = 0;
  while (out.length < count) {
    while (at < line.length && isSpace(line[at])) at++;
    if (at >= line.length) break;
    const start = at;
    while (at < line.length && !isSpace(line[at])) at++;
    out.push({ text: line.slice(start, at), start, end: at });
  }
  return out;
}

/**
 * Replaces every `<open>body<close>` block, left to right, each block ending at the first `close`
 * after its `open`. `replace` gets the whole block and the body with its outer whitespace trimmed.
 */
export function replaceBlocks(text: string, open: string, close: string, replace: (whole: string, body: string) => string): string {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(open, from);
    if (start === -1) break;
    const end = text.indexOf(close, start + open.length);
    if (end === -1) break;
    parts.push(text.slice(from, start), replace(text.slice(start, end + close.length), text.slice(start + open.length, end).trim()));
    from = end + close.length;
  }
  parts.push(text.slice(from));
  return parts.join("");
}

const FENCE = "```";

/** Drops one of `languages` from the start of `text`, longest first, if it is there. */
function dropLanguage(text: string, languages: readonly string[]): string {
  const found = [...languages].sort((a, b) => b.length - a.length).find((language) => text.startsWith(language));
  return found === undefined ? text : text.slice(found.length);
}

/**
 * The body of the first fenced block anywhere in `text`, trimmed: from the first ```, past an optional
 * language, up to the next ```. Undefined when there is no closing fence.
 */
export function firstFencedBlock(text: string, languages: readonly string[]): string | undefined {
  const open = text.indexOf(FENCE);
  if (open === -1) return undefined;
  const afterOpen = text.slice(open + FENCE.length);
  const rest = dropLanguage(afterOpen, languages);
  const close = rest.indexOf(FENCE);
  return close === -1 ? undefined : rest.slice(0, close).trim();
}

/**
 * When the whole of `text` (outer whitespace aside) is one fence, ```lang ... ```, its body trimmed.
 * Otherwise undefined.
 */
export function wholeFenceBody(text: string, languages: readonly string[]): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 2 * FENCE.length || !trimmed.startsWith(FENCE) || !trimmed.endsWith(FENCE)) return undefined;
  return dropLanguage(trimmed.slice(FENCE.length, -FENCE.length), languages).trim();
}

/**
 * When the whole of `text` is one fence with the fences on their own lines, ```lang\n...\n```, the
 * lines between them as written. The opening line may name one of `languages`. Otherwise undefined.
 */
export function wholeFencedLines(text: string, languages: readonly string[]): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(FENCE) || !trimmed.endsWith(FENCE)) return undefined;
  const firstBreak = trimmed.indexOf("\n");
  const lastBreak = trimmed.lastIndexOf("\n");
  if (firstBreak === -1 || lastBreak <= firstBreak) return undefined;
  if (trimmed.slice(lastBreak + 1) !== FENCE) return undefined;
  const info = trimmed.slice(FENCE.length, firstBreak).trim();
  if (info !== "" && !languages.includes(info)) return undefined;
  return trimmed.slice(firstBreak + 1, lastBreak);
}

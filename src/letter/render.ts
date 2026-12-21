/**
 * letter.md as written, and letter.html: one self-contained page from a small Markdown converter, with inline
 * CSS and the details folded in `<details>`. No script, stylesheet link, image or anything else it would load.
 */
import { join } from "node:path";
import { replaceFile } from "../files.ts";
import type { Redact } from "../redact.ts";
import { words } from "../text.ts";
import { SECTIONS } from "./verify.ts";

/** Writes letter.md and letter.html into the night's folder, both through the redactor as final strings. */
export function writeLetterFiles(dir: string, markdown: string, title: string, redact: Redact): { readonly md: string; readonly html: string } {
  const md = redact(markdown);
  const html = redact(renderHtml(md, title));
  const paths = { md: join(dir, "letter.md"), html: join(dir, "letter.html") };
  replaceFile(paths.md, md);
  replaceFile(paths.html, html);
  return paths;
}

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Only web links and plain relative links to the night's own files. */
const safeHref = (href: string): string | undefined => {
  if (/^https:\/\/[^\s"'<>]+$/.test(href)) return href;
  if (/^[\w./-]+(#[\w-]+)?$/.test(href) && !href.includes("..") && !href.startsWith("/")) return href;
  return undefined;
};

type InlineToken =
  | { readonly kind: "link"; readonly end: number; readonly label: string; readonly href: string }
  | { readonly kind: "code" | "bold"; readonly end: number; readonly text: string };

/**
 * `indexOf` that remembers its last answer for each character, so a scan over a whole line looks at
 * each character a bounded number of times instead of once per starting point.
 */
function cachedIndexOf(text: string): (char: string, from: number) => number {
  const cache = new Map<string, { readonly from: number; readonly at: number }>();
  return (char, from) => {
    const hit = cache.get(char);
    if (hit !== undefined && from >= hit.from && (hit.at === -1 || hit.at >= from)) return hit.at;
    const at = text.indexOf(char, from);
    cache.set(char, { from, at });
    return at;
  };
}

/** A `[label](href)`, a `` `code` `` or a `**bold**` starting exactly at `start`, the same forms as before. */
function tokenAt(text: string, start: number, find: (char: string, from: number) => number): InlineToken | undefined {
  const char = text[start];
  if (char === "[") {
    const close = find("]", start + 1);
    if (close <= start + 1 || text[close + 1] !== "(") return undefined;
    const end = find(")", close + 2);
    if (end <= close + 2) return undefined;
    const href = text.slice(close + 2, end);
    if (href.trim() !== href || words(href, 2).length !== 1) return undefined;
    return { kind: "link", end: end + 1, label: text.slice(start + 1, close), href };
  }
  if (char === "`") {
    const end = find("`", start + 1);
    return end <= start + 1 ? undefined : { kind: "code", end: end + 1, text: text.slice(start + 1, end) };
  }
  if (char === "*" && text[start + 1] === "*") {
    const end = find("*", start + 2);
    if (end <= start + 2 || text[end + 1] !== "*") return undefined;
    return { kind: "bold", end: end + 2, text: text.slice(start + 2, end) };
  }
  return undefined;
}

function inline(text: string): string {
  const parts: string[] = [];
  const find = cachedIndexOf(text);
  let plainFrom = 0;
  let at = 0;
  while (at < text.length) {
    const token = tokenAt(text, at, find);
    if (token === undefined) {
      at++;
      continue;
    }
    parts.push(escapeHtml(text.slice(plainFrom, at)));
    if (token.kind === "link") {
      const safe = safeHref(token.href);
      parts.push(safe === undefined ? escapeHtml(token.label) : `<a href="${escapeHtml(safe)}">${inline(token.label)}</a>`);
    } else if (token.kind === "code") {
      parts.push(`<code>${escapeHtml(token.text)}</code>`);
    } else {
      parts.push(`<strong>${inline(token.text)}</strong>`);
    }
    at = token.end;
    plainFrom = at;
  }
  parts.push(escapeHtml(text.slice(plainFrom)));
  return parts.join("");
}

/** `# title` to `### title`: the level and the text, or undefined. */
export function headingOf(line: string): { readonly level: number; readonly text: string } | undefined {
  let level = 0;
  while (level < line.length && line[level] === "#") level++;
  if (level < 1 || level > 3) return undefined;
  const rest = line.slice(level);
  const text = rest.trimStart();
  return text.length === rest.length ? undefined : { level, text };
}

/** The text of a `- item` or `* item` line, or undefined. */
export function listItemOf(line: string): string | undefined {
  const start = line.trimStart();
  if (start[0] !== "-" && start[0] !== "*") return undefined;
  const rest = start.slice(1);
  const text = rest.trimStart();
  return text.length === rest.length ? undefined : text;
}

export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  let list = false;
  let folded = false;
  const closeList = (): void => {
    if (list) out.push("</ul>");
    list = false;
  };
  for (const raw of markdown.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === SECTIONS.details) {
      closeList();
      out.push("<details>", "<summary>Details</summary>");
      folded = true;
      continue;
    }
    if (/^<\/?(details|summary)>/.test(line.trim())) continue;
    const heading = headingOf(line);
    if (heading !== undefined) {
      closeList();
      out.push(`<h${String(heading.level)}>${inline(heading.text)}</h${String(heading.level)}>`);
      continue;
    }
    const item = listItemOf(line);
    if (item !== undefined) {
      if (!list) out.push("<ul>");
      list = true;
      out.push(`<li>${inline(item)}</li>`);
      continue;
    }
    closeList();
    if (line.trim() !== "") out.push(`<p>${inline(line.trim())}</p>`);
  }
  closeList();
  if (folded) out.push("</details>");
  return out.join("\n");
}

const STYLE = [
  "body{font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f}",
  "h1{font-size:1.4rem;margin:0 0 .5rem}h2{font-size:1.05rem;margin:1.2rem 0 .3rem;border-bottom:1px solid #ddd}",
  "ul{margin:.2rem 0;padding-left:1.2rem}li{margin:.15rem 0}code{background:#f2f2f2;padding:0 .2rem;border-radius:3px}",
  "a{color:#0b57d0}details{margin-top:1.2rem}summary{cursor:pointer;font-weight:600}",
].join("");

export function renderHtml(markdown: string, title: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    markdownToHtml(markdown),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

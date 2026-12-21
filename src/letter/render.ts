/**
 * letter.md as written, and letter.html: one self-contained page from a small Markdown converter, with inline
 * CSS and the details folded in `<details>`. No script, stylesheet link, image or anything else it would load.
 */
import { join } from "node:path";
import { replaceFile } from "../files.ts";
import type { Redact } from "../redact.ts";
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

function inline(text: string): string {
  const parts: string[] = [];
  let rest = text;
  const pattern = /\[([^\]]+)\]\(([^)\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*/;
  for (;;) {
    const match = pattern.exec(rest);
    if (match === null) break;
    parts.push(escapeHtml(rest.slice(0, match.index)));
    const [whole, label, href, code, bold] = match;
    if (label !== undefined && href !== undefined) {
      const safe = safeHref(href);
      parts.push(safe === undefined ? escapeHtml(label) : `<a href="${escapeHtml(safe)}">${inline(label)}</a>`);
    } else if (code !== undefined) {
      parts.push(`<code>${escapeHtml(code)}</code>`);
    } else if (bold !== undefined) {
      parts.push(`<strong>${inline(bold)}</strong>`);
    }
    rest = rest.slice(match.index + whole.length);
  }
  parts.push(escapeHtml(rest));
  return parts.join("");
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
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading !== null) {
      closeList();
      const level = (heading[1] ?? "#").length;
      out.push(`<h${String(level)}>${inline(heading[2] ?? "")}</h${String(level)}>`);
      continue;
    }
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item !== null) {
      if (!list) out.push("<ul>");
      list = true;
      out.push(`<li>${inline(item[1] ?? "")}</li>`);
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

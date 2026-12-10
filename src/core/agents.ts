// What agents get besides the HTML: each page's markdown twin (`index.html.md` beside its `index.html`), how a request
// asks for it, and the headers that point to it. Pure: no request, no file, no site-specific address (those live in
// src/core/product-agents.ts). Adapted from providers.dev/site/src/core/agents.ts.

/** The owner's content signals, the same in robots.txt and in a response's `Content-Signal` header. */
export const CONTENT_SIGNAL = "search=yes, ai-input=yes, ai-train=yes";
/** The type a markdown twin is served with. */
export const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
/** The name of a page's markdown twin, beside its `index.html`: `/compare/` has `/compare/index.html.md`. */
export const TWIN_FILE = "index.html.md";

/**
 * Whether a request's Accept header asks for markdown rather than HTML (RFC 9110, 12.5.1): `text/markdown` named
 * outright, with a quality above 0 and at least that of `text/html` (equal quality picks markdown). The quality of each
 * type is that of the most specific range that matches it (`text/html` before `text/*` before `*\/*`). A wildcard alone
 * never selects markdown, and no header means HTML: a browser never names `text/markdown`.
 *
 * HTML: missing, a browser's `text/html,…`, `*\/*`, `text/markdown;q=0`, `text/html, text/markdown;q=0.5`.
 * Markdown: `text/markdown`, `text/markdown, text/html;q=0.9`, `text/markdown, text/html`, `text/html, text/markdown`.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  if (!accept) return false;
  const best = { markdown: { q: 0, specificity: -1 }, html: { q: 0, specificity: -1 } };
  for (const part of accept.split(",")) {
    const [range = "", ...params] = part.split(";").map((item) => item.trim().toLowerCase());
    const [type, subtype] = range.split("/");
    if (!type || !subtype) continue;
    let q = 1;
    for (const param of params) {
      const match = /^q\s*=\s*([0-9.]+)$/.exec(param);
      if (match) q = Math.min(1, Math.max(0, Number(match[1]) || 0));
    }
    for (const [key, sub] of [["markdown", "markdown"], ["html", "html"]] as const) {
      const specificity = type === "*" && subtype === "*" ? 0 : type === "text" && subtype === "*" ? 1 : type === "text" && subtype === sub ? 2 : -1;
      if (specificity < 0) continue;
      const current = best[key];
      if (specificity > current.specificity) best[key] = { q, specificity };
      else if (specificity === current.specificity) current.q = Math.max(current.q, q);
    }
  }
  return best.markdown.specificity === 2 && best.markdown.q > 0 && best.markdown.q >= best.html.q;
}

/** The markdown twin of a page's path (which ends in `/`): `/` → `/index.html.md`, `/compare/` → `/compare/index.html.md`. */
export function markdownHref(pagePath: string): string {
  const path = pagePath.endsWith("/") ? pagePath : `${pagePath}/`;
  return `${path}${TWIN_FILE}`;
}

/** The page path a twin path stands for, or null: `/compare/index.html.md` → `/compare/`. Never decoded. */
export function markdownBase(pathname: string): string | null {
  if (!pathname.endsWith(`/${TWIN_FILE}`)) return null;
  return pathname.slice(0, -TWIN_FILE.length);
}

/** One relation of a `Link` header (RFC 8288). */
export interface LinkRelation {
  href: string;
  rel: string;
  type?: string;
}

/** A `Link` header's value of some relations, each target made absolute against `site`. */
export function linkHeader(site: string, links: readonly LinkRelation[]): string {
  return links.map(({ href, rel, type }) => `<${new URL(href, site).toString()}>; rel="${rel}"${type ? `; type="${type}"` : ""}`).join(", ");
}

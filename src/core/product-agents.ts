// ConsensFlow 4's site for agents: its canonical origin and pages, the `Link` headers that point from a page to its
// markdown twin and to /llms.txt, the twin written from the page as built (its <main> and its footer), and llms.txt
// made of the pages' own titles and descriptions. Pure: scripts/finalize-site.ts (WEB-09) and worker/index.ts (WEB-04)
// call it; nothing here reads a file or a request. Adapted from providers.dev/site/src/core/product-agents.ts.
import { CONTENT_SIGNAL, linkHeader, markdownBase, markdownHref, MARKDOWN_TYPE, type LinkRelation } from "./agents.ts";
import { decodeEntities, elementHtml, htmlToMarkdown, parseHtml } from "./markdown.ts";

export { CONTENT_SIGNAL };

/** The site's canonical origin (no trailing slash). */
export const SITE_ORIGIN = "https://consensflow.ngvoicu.dev";
/** The product's name, as every page and the JSON-LD write it. */
export const PRODUCT_NAME = "ConsensFlow 4";
/** The product's source repository and its releases. */
export const REPOSITORY_URL = "https://github.com/ngvoicu/consensflow-4";
export const RELEASES_URL = `${REPOSITORY_URL}/releases`;
/** The file that describes the site for agents. */
export const LLMS_PATH = "/llms.txt";

/** The site's indexable pages, in the order the sitemap and llms.txt list them. Every path ends in `/`. */
export const PAGE_PATHS = ["/", "/privacy/", "/code-signing/", "/compare/"] as const;
export type PagePath = (typeof PAGE_PATHS)[number];

/** Whether a path is one of the site's indexable pages, exactly as canonical (`/compare/`, not `/compare`). */
export function isPagePath(path: string): path is PagePath {
  return (PAGE_PATHS as readonly string[]).includes(path);
}

/** A page's canonical, absolute URL: `/compare/` → `https://consensflow.ngvoicu.dev/compare/`. */
export function canonicalUrl(path: PagePath, origin: string = SITE_ORIGIN): string {
  return new URL(path, origin).toString();
}

/** A page's markdown twin path: `/compare/` → `/compare/index.html.md`. */
export function twinPath(path: PagePath): string {
  return markdownHref(path);
}

/** The page a twin path stands for, or null when it is no page's twin: `/compare/index.html.md` → `/compare/`. */
export function pageOfTwin(pathname: string): PagePath | null {
  const base = markdownBase(pathname);
  return base !== null && isPagePath(base) ? base : null;
}

/** The relations a page's HTML links to: its markdown twin (`rel="alternate"`) and the site's llms.txt (`rel="describedby"`). */
export function pageLinks(path: PagePath): LinkRelation[] {
  return [
    { href: twinPath(path), rel: "alternate", type: "text/markdown" },
    { href: LLMS_PATH, rel: "describedby", type: "text/plain" },
  ];
}
/** The `Link` header of a page's HTML ({@link pageLinks}), each target absolute against `origin` (staging passes its own). */
export function pageLinkHeader(path: PagePath, origin: string = SITE_ORIGIN): string {
  return linkHeader(origin, pageLinks(path));
}

/** The `Link` header of a page's markdown twin: the page's canonical URL (always the production origin). */
export function twinLinkHeader(path: PagePath): string {
  return linkHeader(SITE_ORIGIN, [{ href: path, rel: "canonical" }]);
}

/** The headers every page and twin response shares: content signals, and the twin's type when it is the twin. */
export function agentHeaders(markdown: boolean): Record<string, string> {
  return { "Content-Signal": CONTENT_SIGNAL, ...(markdown ? { "Content-Type": MARKDOWN_TYPE } : {}) };
}

type HtmlElement = ReturnType<typeof parseHtml>;

/** The first element of a tree, in document order, that `test` accepts. */
function firstElement(root: HtmlElement, test: (element: HtmlElement) => boolean): HtmlElement | undefined {
  for (const child of root.children) {
    if (typeof child === "string") continue;
    if (test(child)) return child;
    const found = firstElement(child, test);
    if (found) return found;
  }
  return undefined;
}

/**
 * What a built page's head says: its <title> and the `content` of its `<meta name="description">`, read from the
 * parsed elements, so the attributes' order does not matter. The parser decodes attribute values but keeps <title>'s
 * raw text, so only the title is decoded here.
 */
export function pageHead(html: string): { title: string; description: string } {
  const tree = parseHtml(html);
  const head = firstElement(tree, (element) => element.tag === "head") ?? tree;
  const title = firstElement(head, (element) => element.tag === "title");
  const meta = firstElement(head, (element) => element.tag === "meta" && element.attrs.name?.toLowerCase() === "description");
  return {
    title: decodeEntities(title?.children.filter((child) => typeof child === "string").join("") ?? "").trim(),
    description: (meta?.attrs.content ?? "").trim(),
  };
}

/** The markdown twin of a built page: front matter (title, description, canonical), its <main>, then its footer. */
export function pageMarkdown(path: PagePath, html: string): string {
  const head = pageHead(html);
  const base = canonicalUrl(path);
  const main = elementHtml(html, "main");
  if (main === null) throw new Error(`${base}: the built page has no <main>`);
  const footer = elementHtml(html, "footer");
  const front = ["---", `title: ${JSON.stringify(head.title)}`, `description: ${JSON.stringify(head.description)}`, `canonical: ${base}`, "---"].join("\n");
  return `${front}\n\n${htmlToMarkdown(main, { base })}\n${footer ? `\n---\n\n${htmlToMarkdown(footer, { base })}\n` : ""}`;
}

/** One line of llms.txt's optional section: a related site, by name, address and what it is. */
export interface LlmsLink {
  name: string;
  url: string;
  what: string;
}

/**
 * The site's /llms.txt: the home page's description, every page's twin with its own title and description, the source
 * code and releases, and an optional list of related links the caller supplies (empty by default).
 */
export function llmsTxt(pages: readonly { path: PagePath; html: string }[], optional: readonly LlmsLink[] = []): string {
  const heads = pages.map(({ path, html }) => ({ path, ...pageHead(html) }));
  const home = heads.find((page) => page.path === "/") ?? heads[0];
  if (!home) throw new Error("llms.txt needs at least one page");
  const lines = [
    `# ${PRODUCT_NAME}`,
    "",
    `> ${home.description}`,
    "",
    "Each page has a markdown version with the same content: add `index.html.md` to its address, or ask for the page with `Accept: text/markdown`.",
    "",
    "## Pages",
    "",
    ...heads.map((page) => `- [${page.title}](${new URL(twinPath(page.path), SITE_ORIGIN).toString()}): ${page.description}`),
    "",
    "## Source code",
    "",
    `- [${REPOSITORY_URL.replace(/^https:\/\//, "")}](${REPOSITORY_URL})`,
    `- [Releases](${RELEASES_URL})`,
    "",
    ...(optional.length ? ["## Optional", "", ...optional.map((link) => `- [${link.name}](${link.url}): ${link.what}`), ""] : []),
  ];
  return lines.join("\n");
}

/**
 * Whether a path belongs to the retired ConsensFlow 3 site and answers `410 Gone`: `/status`, `/status/*`, `/tools/*`,
 * `/models/*` (the same paths `run_worker_first` lists in wrangler.jsonc).
 */
export function isRetiredPath(pathname: string): boolean {
  return pathname === "/status" || pathname.startsWith("/status/") || pathname.startsWith("/tools/") || pathname.startsWith("/models/");
}

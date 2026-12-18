// WEB-09: finish a built site for agents and crawlers, right after `astro build`.
//
//   node scripts/finalize-site.ts [--dir <distDir>]     (default: dist/ beside this script's repository)
//
// Written into the build (Astro has already copied public/ there), every time, from the pages as built, so nothing
// here can fall out of step with them:
//   - `<page>index.html.md` for each canonical page (src/core/product-agents.ts `pageMarkdown`: front matter, the
//     page's <main> and footer, `data-md-skip` left out, drawings as their `data-md-ascii` mirrors, absolute links);
//   - `llms.txt` (`llmsTxt`: the pages' own titles and descriptions) plus the two install scripts;
//   - `sitemap.xml` (the canonical URLs, stable per-page dates, so a rebuild is byte-identical);
//   - `robots.txt` (everything allowed, the owner's content signals, the sitemap);
//   - `release.json` (src/data/release.json, validated by `parseRelease`: never an `.msix`).
// Any page without <main>, an empty twin, a relative link left in a twin, or an invalid release fails the build.
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lastChecked, parseCompare, type Compare } from "../src/core/compare-schema.ts";
import {
  canonicalUrl,
  CONTENT_SIGNAL,
  llmsTxt,
  GUIDE_DATES,
  PAGE_PATHS,
  pageHead,
  pageMarkdown,
  SITE_ORIGIN,
  twinPath,
  type LlmsLink,
  type PagePath,
} from "../src/core/product-agents.ts";
import { mentionsMsix, parseRelease, type Release } from "../src/core/release-schema.ts";

/** The repository this script belongs to (not the working directory). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The install scripts llms.txt names, with the words the home page uses for them. */
export const INSTALL_SCRIPTS = [
  { path: "/install.sh", what: "installs the desktop app on macOS 11.0+ or the headless remote host on Linux (`curl -fsSL https://consensflow.ngvoicu.dev/install.sh | sh`)" },
  { path: "/install.ps1", what: "per-user installer for Windows 10 (build 19041+) and Windows 11, x64 (`irm https://consensflow.ngvoicu.dev/install.ps1 | iex`)" },
] as const;

export const INSTALL_LINKS: readonly LlmsLink[] = [
  ...INSTALL_SCRIPTS.map(({ path, what }) => ({ name: path.slice(1), url: new URL(path, SITE_ORIGIN).toString(), what })),
  {
    name: "release.json",
    url: new URL("/release.json", SITE_ORIGIN).toString(),
    what: "Latest pinned release metadata and direct download checksums/URLs",
  },
];

export const OPTIONAL_COMPANIONS: readonly LlmsLink[] = [
  {
    name: "pi-cache-keeper",
    url: "https://pi-cache-keeper.providers.dev",
    what: "Optional MIT standalone Pi extension (by the same author) for prompt-cache warming and compaction",
  },
  {
    name: "Provimux",
    url: "https://provimux.providers.dev",
    what: "Optional MIT self-hosted AI gateway built on CLIProxyAPI (pairs with pi-provimux)",
  },
  {
    name: "pi-provimux",
    url: "https://github.com/ngvoicu/pi-provimux",
    what: "Optional MIT Pi extension pairing with Provimux",
  },
  {
    name: "providers.dev",
    url: "https://providers.dev",
    what: "Open catalog and read-only JSON API (/api/v2/*) of model context windows, prices, and prompt-cache lifetimes",
  },
];

export class FinalizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FinalizeError";
  }
}

/** The file of a page in a build: `/compare/` → `<dist>/compare/index.html`. */
export function pageFile(dist: string, path: PagePath): string {
  return join(dist, path, "index.html");
}

/** Markdown without its fenced blocks and code spans: what is left is prose, links and markup. */
export function proseOf(markdown: string): string {
  return markdown.replace(/^(\s*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[^\n]*$/gm, "").replace(/(`+)[^`]*?\1/g, "");
}

/**
 * A page's markdown twin, checked: a title and a description in the page's head (they become the twin's front matter
 * and its llms.txt line), front matter, a body, no relative link (`pageMarkdown` writes every link and picture against
 * the page's canonical URL, in `](<…>)` when it holds spaces or parentheses; a `](/` left over would point nowhere for
 * an agent reading the file), and no raw tag outside code (prose writes `<` as `\<`).
 */
export function twinOf(path: PagePath, html: string): string {
  const head = pageHead(html);
  if (head.title === "") throw new FinalizeError(`${twinPath(path)}: the page has no <title>`);
  if (head.description === "") throw new FinalizeError(`${twinPath(path)}: the page has no <meta name="description">`);
  const markdown = pageMarkdown(path, html);
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  if (!markdown.startsWith("---\n") || body === "") throw new FinalizeError(`${twinPath(path)}: the twin is empty`);
  const prose = proseOf(markdown);
  const relativeLink = /\]\((?!<?(?:https?:\/\/|mailto:))[^)]*\)/.exec(prose);
  if (relativeLink) throw new FinalizeError(`${twinPath(path)}: relative link left in the twin: ${relativeLink[0]}`);
  const rawTag = /(?<!\\)<(script|svg|style)\b/i.exec(prose);
  if (rawTag) throw new FinalizeError(`${twinPath(path)}: raw <${rawTag[1]}> in the twin`);
  return markdown;
}

/** llms.txt: primary pages (home, comparison and guides), `## Install` (scripts + release.json), source, and `## Optional`. */
export function siteLlmsTxt(pages: readonly { path: PagePath; html: string }[]): string {
  return llmsTxt(pages, {
    sections: [{ title: "Install", links: INSTALL_LINKS }],
    optional: OPTIONAL_COMPANIONS,
  });
}

/** Per-page `<lastmod>` dates (`YYYY-MM-DD`): `/compare/` from compare.json, policies from release.json, `/` max of both, guides from GUIDE_DATES. */
export function sitemapDates(release: Release, compare: Compare): Record<PagePath, string> {
  const releaseDate = release.pubDate.slice(0, 10);
  const compareDate = lastChecked(compare);
  const homeDate = releaseDate > compareDate ? releaseDate : compareDate;
  return {
    "/": homeDate,
    "/compare/": compareDate,
    ...GUIDE_DATES,
    "/privacy/": releaseDate,
    "/code-signing/": releaseDate,
  };
}

/** sitemap.xml: the canonical URLs, each with its `<lastmod>` date (`YYYY-MM-DD`). */
export function sitemapXml(lastmod: string | Readonly<Record<PagePath, string>>): string {
  const dateFor = (path: PagePath): string => {
    const date = typeof lastmod === "string" ? lastmod : lastmod[path];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new FinalizeError(`sitemap lastmod must be YYYY-MM-DD, got ${JSON.stringify(date)}`);
    return date;
  };
  const urls = PAGE_PATHS.map((path) => `  <url>\n    <loc>${canonicalUrl(path)}</loc>\n    <lastmod>${dateFor(path)}</lastmod>\n  </url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

/** robots.txt: every crawler welcome (the content signals of src/core/agents.ts), and where the sitemap is. */
export function robotsTxt(): string {
  return `User-agent: *\nContent-Signal: ${CONTENT_SIGNAL}\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`;
}

/** src/data/release.json, validated (`parseRelease` refuses any `.msix`; checked again here, outright). */
export function readRelease(file: string): Release {
  const release = parseRelease(JSON.parse(readFileSync(file, "utf8")));
  if (mentionsMsix(release)) throw new FinalizeError(`${file}: mentions .msix`);
  return release;
}

/** src/data/compare.json, validated (`parseCompare`). */
export function readCompare(file: string): Compare {
  return parseCompare(JSON.parse(readFileSync(file, "utf8")));
}

export interface Written {
  file: string;
  bytes: number;
}

/** Writes every finalized file into `dist`, and returns them in the order written. */
export function finalizeSite(
  dist: string,
  releaseFile = join(ROOT, "src", "data", "release.json"),
  compareFile = join(ROOT, "src", "data", "compare.json"),
): Written[] {
  const written: Written[] = [];
  const write = (path: string, text: string): void => {
    const file = join(dist, path);
    writeFileSync(file, text);
    written.push({ file, bytes: Buffer.byteLength(text) });
  };
  const pages = PAGE_PATHS.map((path) => {
    let html: string;
    try {
      html = readFileSync(pageFile(dist, path), "utf8");
    } catch {
      throw new FinalizeError(`${pageFile(dist, path)}: missing (run \`astro build\` first)`);
    }
    write(twinPath(path), twinOf(path, html));
    return { path, html };
  });
  const release = readRelease(releaseFile);
  const compare = readCompare(compareFile);
  write("llms.txt", siteLlmsTxt(pages));
  write("sitemap.xml", sitemapXml(sitemapDates(release, compare)));
  write("robots.txt", robotsTxt());
  write("release.json", `${JSON.stringify(release, null, 2)}\n`);
  return written;
}

const USAGE = "usage: node scripts/finalize-site.ts [--dir <distDir>]";

/** `--dir <distDir>` (resolved against the working directory), else the repository's dist/. */
export function parseArgs(args: readonly string[]): { dist: string; help: boolean } {
  let dist = join(ROOT, "dist");
  let help = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--dir" && args[at + 1] !== undefined) dist = resolve(args[++at]!);
    else if (arg?.startsWith("--dir=")) dist = resolve(arg.slice("--dir=".length));
    else throw new FinalizeError(`unknown or incomplete argument ${JSON.stringify(arg)}\n${USAGE}`);
  }
  return { dist, help };
}

function main(): number {
  try {
    const { dist, help } = parseArgs(process.argv.slice(2));
    if (help) {
      console.log(USAGE);
      return 0;
    }
    if (!statSync(dist, { throwIfNoEntry: false })?.isDirectory()) throw new FinalizeError(`${dist}: no such build directory`);
    const written = finalizeSite(dist);
    console.log(`finalize-site: ${written.length} files in ${dist}`);
    for (const { file, bytes } of written) console.log(`  ${relative(dist, file).padEnd(28)} ${String(bytes).padStart(7)} B`);
    return 0;
  } catch (error) {
    console.error(`finalize-site: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isMain()) process.exitCode = main();

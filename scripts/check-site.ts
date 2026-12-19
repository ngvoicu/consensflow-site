// WEB-10: the quality gate of a finalized build (`astro build && node scripts/finalize-site.ts`).
//
//   node scripts/check-site.ts [--dir <distDir>]     (default: dist/ beside this script's repository)
//
// Exit 0 only when every rule holds. There is no flag, list or comment that silences a rule: a failure is fixed in
// the page, the data or the copy. Every failure prints its rule, its file and an excerpt.
//
// Rules (SPEC §2, §3, §5.3, §6.1 and WEB-10; T-232 Part E):
//   artifacts     pages + twins + 404 + llms.txt + sitemap.xml (exactly the canonical URLs) + robots.txt +
//                 release.json + og/{default,compare}.png (1200×630) + install.{sh,ps1} byte-equal to public/
//   html          per HTML page: one <h1>, a <title> of 1–60 characters, a description of 70–160, no <style>, no
//                 style="", no inline <script> but JSON-LD, no data: URI in an attribute (nor in _astro/*.css)
//   json-ld       #website, #app (SoftwareApplication, no softwareVersion), #source, author = ngvoicu.dev/#person,
//                 no forbidden key (src/core/structured-data.ts); 404 is noindex
//   js-budget     every _astro/*.js, gzip -9, < 3,072 B in all
//   altitude      the §2 denylist on the authored pages (all except the pinned policies), their twins and llms.txt
//   versions      no 4.x.y / v4.x.y / v4.x.y-alpha.n there either (download URLs and release.json carry versions: D-11)
//   install-copy  no Ed25519 / Authenticode in /'s hero and #install section (D-11)
//   unshipped     no claim of what ConsensFlow 4 does not ship; /compare/ shows "No" where it must
//   site-wide     no .msix downloads, 1Code or Vibe Kanban. Only the signing policy can name the extension in inline code.
//   companions    /'s companion strip: verbatim sentence, framing, order, pi-cache-keeper's 4 benefits in order
//   pi-case       "Pi" capitalized in /'s prose
//   footer        "Gabriel Voicu" → https://ngvoicu.dev/ in every page's footer
//   analytics     the Cloudflare Web Analytics sentence on / and /privacy/
//   twin-parity   every <h1>/<h2> of a page is a heading of its twin; front matter whose title and description are
//                 the page's; llms.txt's lines are the pages' titles and descriptions; no raw tag; no relative link
//   links         every internal (same-origin, `//` included) href/src/srcset and #fragment of the 5 HTML pages
//                 resolves inside the build
//   pii           PII_DENY_PATTERNS (runtime only, never committed) over every text file of the build
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { CF4_NO_ROW_IDS, EXCLUDED_TOOLS, ROW_ALLOWED_TERMS } from "../src/core/compare-schema.ts";
import { decodeEntities, parseHtml } from "../src/core/markdown.ts";
import { canonicalUrl, LLMS_SUMMARY, PAGE_PATHS, RELEASES_URL, SITE_ORIGIN, twinPath, type PagePath } from "../src/core/product-agents.ts";
import { mentionsMsix, parseRelease } from "../src/core/release-schema.ts";
import { APP_ID, forbiddenKeys, PERSON_ID, SOURCE_ID, WEBSITE_ID } from "../src/core/structured-data.ts";

/** The repository this script belongs to (public/ and src/data/ are read from here, whatever `--dir` says). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type HtmlElement = ReturnType<typeof parseHtml>;
type HtmlNode = HtmlElement["children"][number];

export interface Failure {
  rule: string;
  file: string;
  excerpt: string;
}

export interface CheckResult {
  failures: Failure[];
  js: { files: number; raw: number; gzip: number };
}

// ---------------------------------------------------------------------------------------------------------------
// The rules' words
// ---------------------------------------------------------------------------------------------------------------

/** SPEC §2's denylist, case-insensitive, on the authored pages, their twins and llms.txt. */
export const ALTITUDE_DENIED: readonly RegExp[] = [
  /\bCHISEL_[A-Z0-9_]*/i,
  /\bCF4_SESSION_FROM\b/i,
  /\bCF4_[A-Z0-9_]+/i,
  /session\.jsonl/i,
  /devin-wire\.jsonl/i,
  /\.jsonl\b/i,
  /OSC\s?7501/i,
  /\bMANUAL_COOLDOWN\b/i,
  /\bcooldown\b/i,
  /nearest[_-]first/i,
  /\buse-backup\b/i,
  /fallback order/i,
  /rest timer/i,
  /Codex[- ]only/i,
  /\b(?:no|without|zero)\s+ACP\b/i,
  /\bchangelog\b/i,
  /what['’]s new/i,
  /\bNew in\s+/i,
  /release notes/i,
  /Pre-release alpha/i,
  /\bConsulting\b/i,
  /\bpartner(?:ship)?s?\b/i,
  /~\/\.consensflow(?!4)/i,
  /\bmigrate\b/i,
  /import from ConsensFlow 3/i,
];

/** Versions live in download URLs, release.json and the pinned policy pages only (D-11): `4.2.1`, `v4.2.1`, `v4.0.0-alpha.26`. */
export const VERSION_DENIED: readonly RegExp[] = [/\bv?4\.\d+\.\d+(?:-[0-9a-z.-]+)?\b/i];

/** Release-signing jargon kept off /'s hero and install section (D-11): the details live on /code-signing/. */
export const INSTALL_DENIED: readonly RegExp[] = [/Ed25519/i, /Authenticode/i];

/** Claims of what ConsensFlow 4 does not ship (SPEC §2), with no exception. */
export const UNSHIPPED_DENIED: readonly RegExp[] = [
  /\bLinux\s+(?:desktop|GUI|app)s?\b/i,
  /\bmobile apps?\b/i,
  /\biOS\b/i,
  /\bAndroid\b/i,
  /\bdiff viewer\b/i,
  /\bpull[- ]request UI\b/i,
];

/**
 * Claims of what ConsensFlow 4 does not ship (SPEC §2) that a sentence may still make when it credits them to the
 * harness: ConsensFlow 4 runs each harness CLI unmodified, so whatever browser or computer use that harness has stays
 * available (D-11, Band 3 of /, and /compare/'s `unmodified-cli-setup` row).
 */
export const UNSHIPPED_UNLESS_HARNESS: readonly RegExp[] = [/\bembedded browser\b/i, /\bcomputer[- ]use\b/i];

/**
 * What credits a capability to the harness, read within one sentence (or one table cell or list item): "each
 * harness’s own …", "… you have enabled on a harness", "that harness natively provides", "every harness’s …".
 */
export const HARNESS_ATTRIBUTION: readonly RegExp[] = [
  /\bharness(?:['’]s|es['’])\s+own\b/i,
  /\b(?:enabled|configured|available)\s+(?:on|in)\s+(?:a|your|that|each|every|its|the)\s+harness\b/i,
  /\b(?:that|each|every|the)\s+harness\s+(?:natively\s+)?(?:provides|ships|offers|supports)\b/i,
  /\b(?:each|every)\s+harness['’]s\b/i,
];

/** On / only: ConsensFlow 4 itself ships no browser, whoever the sentence credits. */
export const HOME_UNSHIPPED_DENIED: readonly RegExp[] = [/\bbuilt-in browser\b/i, /\bships?\b[^.;\n]{0,80}\bbrowser\b/i];

export const COMPANION_SENTENCE =
  "None of these are required — every harness works directly with its own login or API key, and ConsensFlow 4 never proxies model traffic.";
export const COMPANION_FRAMING = "optional MIT companion tools by the same author";
/** The companion strip's headings, in order (SPEC §6.1-8). */
export const COMPANION_ORDER = ["pi-cache-keeper", "Provimux", "providers.dev"] as const;
/** pi-cache-keeper's four benefits, in its README's order. */
export const PI_CACHE_KEEPER_BENEFITS: readonly RegExp[] = [
  /\bcache warming\b[\s\S]{0,60}?\bproviders\.dev\b/i,
  /\bcompact(?:s|ing)?\b[\s\S]{0,40}?\bwarm cache\b[\s\S]{0,30}?\bbefore (?:it )?expir/i,
  /\bcompact(?:s|ing)?\b[\s\S]{0,30}?\bcontext threshold\b/i,
  /\bguarded\b[\s\S]{0,60}?\bkeeper-pinning\b[\s\S]{0,80}?\bProvimux\b[\s\S]{0,40}?\bpi-provimux\b/i,
];
export const ANALYTICS_SENTENCE = "This website uses Cloudflare Web Analytics (cookie-free, aggregate).";
export const AUTHOR_URL = "https://ngvoicu.dev/";
export const JS_BUDGET_GZIP = 3072;

/** The text files of a build the site-wide and PII rules read. */
const TEXT_EXTENSIONS = new Set([".html", ".md", ".txt", ".xml", ".json", ".css", ".js", ".mjs", ".sh", ".ps1", ".svg", ".webmanifest"]);
/** The files SPEC §2 means by "anywhere": pages, twins, llms.txt, sitemap.xml, release.json. */
const SITE_WIDE_EXTENSIONS = new Set([".html", ".md", ".txt", ".xml", ".json"]);

// ---------------------------------------------------------------------------------------------------------------
// Reading HTML and markdown
// ---------------------------------------------------------------------------------------------------------------

const NOT_TEXT = new Set(["script", "style", "template"]);
const BLOCK = new Set([
  "address", "article", "aside", "blockquote", "br", "caption", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table",
  "tbody", "td", "tfoot", "th", "thead", "title", "tr", "ul", "text",
]);
/** The attributes whose values a person or a crawler reads. */
const READ_ATTRIBUTES = ["alt", "title", "aria-label", "aria-description", "placeholder", "label", "content"];

const isElement = (node: HtmlNode): node is HtmlElement => typeof node !== "string";
const elements = (node: HtmlElement): HtmlElement[] => node.children.filter(isElement);

/** Every element of a tree, in document order, with what `skip` leaves out left out (and all below it). */
function allElements(root: HtmlElement, skip: (element: HtmlElement) => boolean = () => false): HtmlElement[] {
  const out: HtmlElement[] = [];
  const visit = (element: HtmlElement): void => {
    for (const child of elements(element)) {
      if (skip(child)) continue;
      out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

/** The text of a node as a reader meets it: blocks on lines of their own, raw <title> text decoded. */
function textOf(node: HtmlNode, skip: (element: HtmlElement) => boolean = () => false): string {
  if (typeof node === "string") return node;
  if (NOT_TEXT.has(node.tag) || skip(node)) return "";
  if (node.tag === "br") return "\n";
  const inner = node.children
    .map((child) => (typeof child === "string" ? (node.tag === "title" || node.tag === "textarea" ? decodeEntities(child) : child) : textOf(child, skip)))
    .join("");
  return BLOCK.has(node.tag) ? `\n${inner}\n` : inner;
}

/** One line of text: typographic spaces as spaces, runs of white space as one. */
export function normalize(text: string): string {
  return text.replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, " ").replace(/\s+/g, " ").trim();
}

/** Text without any white space, for comparing a heading with its twin's (they set spaces between inline tags apart). */
const squeeze = (text: string): string => normalize(text).replace(/\s+/g, "");

/** Whether the twin leaves an element out (src/core/markdown.ts `skipped`, as far as headings go). */
const leftOutOfTwin = (element: HtmlElement): boolean =>
  "data-md-skip" in element.attrs || "hidden" in element.attrs || element.attrs["aria-hidden"] === "true";

/**
 * A page's title and meta description as the checker reads them (its own reading, not the finalizer's): the first
 * <title>, and the `content` of the <meta> whose `name` is `description`, whatever the attributes' order.
 */
function headOf(tree: HtmlElement): { title: string; description: string } {
  const all = allElements(tree);
  const title = all.find((element) => element.tag === "title");
  const meta = all.find((element) => element.tag === "meta" && element.attrs.name?.toLowerCase() === "description");
  return { title: title ? normalize(textOf(title)) : "", description: normalize(meta?.attrs.content ?? "") };
}

/** A version carries a link of a release asset or tag: those URLs are where versions belong (D-11). */
const isReleaseUrl = (url: string): boolean => url.startsWith(`${RELEASES_URL}/`);

/**
 * What a reader of a page meets: its text, then every attribute a person or a crawler reads (one per line), and the
 * links and sources it points to, except release URLs. JSON-LD is left out (the json-ld rule reads it).
 */
function readableHtml(tree: HtmlElement): string {
  const lines = [textOf(tree)];
  for (const element of allElements(tree, (element) => NOT_TEXT.has(element.tag))) {
    for (const name of READ_ATTRIBUTES) {
      const value = element.attrs[name];
      if (value) lines.push(value);
    }
    for (const name of ["href", "src", "srcset"]) {
      const value = element.attrs[name];
      if (value && !isReleaseUrl(value)) lines.push(value);
    }
  }
  return lines.join("\n");
}

/** A markdown link's destination: `](…)` or `](<…>)`. */
const LINK_DESTINATION = /\]\((<[^>]*>|[^)\s]*)\)/g;

/** A twin or llms.txt as a reader meets it, without the release URLs of its links (D-11). */
function readableMarkdown(markdown: string): string {
  return markdown.replace(LINK_DESTINATION, (whole, target: string) => (isReleaseUrl(target.replace(/^<|>$/g, "")) ? "]()" : whole));
}

/** Markdown inline syntax taken out of a line: links to their text, `*`, backticks and escapes. */
function markdownText(line: string): string {
  return line
    .replace(LINK_DESTINATION, "]")
    .replace(/(?<!\\)[[\]*`]/g, "")
    .replace(/\\(.)/g, "$1");
}

/** A markdown table row's cells (escaped `\|` stays inside its cell). */
function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/** Lines of markdown outside fenced code blocks. */
function outsideFences(markdown: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (fence === null || marker.startsWith(fence))) {
      fence = fence === null ? marker : null;
      continue;
    }
    if (fence === null) out.push(line);
  }
  return out;
}

function excerpt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 60);
  const end = Math.min(text.length, index + length + 60);
  return `${start > 0 ? "…" : ""}${normalize(text.slice(start, end))}${end < text.length ? "…" : ""}`;
}

/** The pinned signing policy explains the Store format. Only an isolated extension in inline code is prose. */
export function hasForbiddenMsix(text: string, resource?: string): boolean {
  if (resource === "/code-signing/index.html") text = text.replaceAll("<code>.msix</code>", "");
  if (resource === twinPath("/code-signing/")) text = text.replaceAll("`.msix`", "");
  return /(?:\.|%2e)msix/i.test(decodeEntities(text));
}

/** Every match of every pattern in a text, once per pattern and matched text. */
function matches(text: string, patterns: readonly RegExp[]): { pattern: RegExp; index: number; match: string }[] {
  const out: { pattern: RegExp; index: number; match: string }[] = [];
  const seen = new Set<string>();
  for (const pattern of patterns) {
    const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    for (const found of text.matchAll(global)) {
      const key = `${pattern}\u0000${found[0].toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ pattern, index: found.index, match: found[0] });
    }
  }
  return out;
}

/** Sentences of prose: split after `.`, `!`, `?` or `;`, and at every line break. */
const sentences = (text: string): string[] => text.split(/(?<=[.!?;])\s+|\n+/).map(normalize).filter(Boolean);

// ---------------------------------------------------------------------------------------------------------------
// /compare/'s data, for its row ids
// ---------------------------------------------------------------------------------------------------------------

interface CompareRow {
  id: string;
  label: string;
  cf4: string;
}

function compareRows(file: string): CompareRow[] {
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  const rows = (data as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) throw new Error(`${file}: no rows`);
  return rows.map((row: { id?: unknown; label?: unknown; cells?: { cf4?: { value?: unknown } } }) => ({
    id: String(row.id),
    label: String(row.label),
    cf4: String(row.cells?.cf4?.value),
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// Units of text for the unshipped rule: a sentence of prose, or a table cell with its row
// ---------------------------------------------------------------------------------------------------------------

interface Unit {
  text: string;
  /** A table's column header or row label: names a row ("Embedded browser"), claims nothing. */
  header: boolean;
  /** The compare.json row a table cell belongs to, found by its row label. */
  rowId?: string;
}

function htmlUnits(tree: HtmlElement, rowIds: ReadonlyMap<string, string>): Unit[] {
  const units: Unit[] = [];
  const isTable = (element: HtmlElement): boolean => element.tag === "table";
  for (const table of allElements(tree, (element) => NOT_TEXT.has(element.tag)).filter(isTable)) {
    const visit = (node: HtmlElement, inHead: boolean): void => {
      for (const child of elements(node)) {
        if (child.tag === "tr") {
          const cells = elements(child).filter((cell) => cell.tag === "td" || cell.tag === "th");
          const label = normalize(textOf(cells[0] ?? child));
          cells.forEach((cell, column) =>
            units.push({ text: normalize(textOf(cell)), header: inHead || (column === 0 && cell.tag === "th"), rowId: rowIds.get(label) }),
          );
        } else if (child.tag === "caption") units.push({ text: normalize(textOf(child)), header: false });
        else visit(child, inHead || child.tag === "thead");
      }
    };
    visit(table, false);
  }
  for (const sentence of sentences(textOf(tree, isTable))) units.push({ text: sentence, header: false });
  for (const element of allElements(tree, (element) => NOT_TEXT.has(element.tag) || isTable(element))) {
    for (const name of READ_ATTRIBUTES) {
      const value = element.attrs[name];
      if (value) units.push(...sentences(value).map((text) => ({ text, header: false })));
    }
  }
  return units;
}

function markdownUnits(markdown: string, rowIds: ReadonlyMap<string, string>): Unit[] {
  const units: Unit[] = [];
  let inTable = false;
  // Link destinations are the cited sources and the site's own addresses, not claims.
  for (const line of markdown.replace(LINK_DESTINATION, "]()").split("\n")) {
    if (!line.trimStart().startsWith("|")) {
      inTable = false;
      units.push(...sentences(line).map((text) => ({ text, header: false })));
      continue;
    }
    const cells = tableCells(line);
    if (!inTable) {
      inTable = true;
      units.push(...cells.map((text) => ({ text, header: true })));
      continue;
    }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    const rowId = rowIds.get(normalize(markdownText(cells[0] ?? "")));
    cells.forEach((text, column) => units.push({ text, header: column === 0, rowId }));
  }
  return units;
}

// ---------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

/** A PNG's size, from its IHDR chunk. */
function pngSize(bytes: Buffer): { width: number; height: number } | null {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature) || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * `PII_DENY_PATTERNS` (runtime only, never committed), shared with scripts/smoke-live.ts: one regular expression per
 * non-empty line, case-insensitive and not global (so `.test()` keeps no state); a line is one pattern whole, so `a|b`
 * and `(foo|bar)` alternate. A pattern that does not compile, or that matches the empty string (`a|b|`: a stray pipe
 * would match at every offset of every file), fails by its 1-based number only: neither the pattern nor the regex
 * engine's message (which quotes it) is ever printed, since CI logs are public.
 */
export function parsePiiPatterns(raw: string | undefined): RegExp[] {
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((source, index) => {
    let pattern: RegExp;
    try {
      pattern = new RegExp(source, "i");
    } catch {
      throw new Error(`PII_DENY_PATTERNS entry #${index + 1} is invalid (does not compile)`);
    }
    if (pattern.test("")) throw new Error(`PII_DENY_PATTERNS entry #${index + 1} is invalid (matches the empty string)`);
    return pattern;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------------------------

interface Page {
  /** `/`, `/compare/`, … or `404`. */
  name: string;
  path: PagePath | null;
  rel: string;
  html: string;
  tree: HtmlElement;
  authored: boolean;
}

export interface CheckOptions {
  /** The repository whose public/ and src/data/ the build must match. */
  root?: string;
  /** `PII_DENY_PATTERNS`. */
  pii?: string;
}

export function checkSite(dist: string, options: CheckOptions = {}): CheckResult {
  const root = options.root ?? ROOT;
  const failures: Failure[] = [];
  const fail = (rule: string, file: string, text: string): void => {
    failures.push({ rule, file, excerpt: text });
  };
  const rel = (file: string): string => relative(dist, file).split(sep).join("/");
  const read = (path: string): string | null => {
    const file = join(dist, path);
    return existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : null;
  };

  // artifacts ---------------------------------------------------------------------------------------------------
  const required = [
    ...PAGE_PATHS.map((path) => `${path}index.html`),
    ...PAGE_PATHS.map(twinPath),
    "/404.html",
    "/llms.txt",
    "/sitemap.xml",
    "/robots.txt",
    "/release.json",
    "/og/default.png",
    "/og/compare.png",
    "/install.sh",
    "/install.ps1",
  ];
  for (const path of required) {
    const file = join(dist, path);
    if (!existsSync(file)) fail("artifacts", path.slice(1), "missing");
    else if (statSync(file).size === 0) fail("artifacts", path.slice(1), "empty");
  }
  for (const name of ["install.sh", "install.ps1"]) {
    const built = join(dist, name);
    const source = join(root, "public", name);
    if (existsSync(built) && existsSync(source) && !readFileSync(built).equals(readFileSync(source))) {
      fail("artifacts", name, `differs from public/${name} (the served installer must be byte-equal)`);
    }
  }
  for (const name of ["og/default.png", "og/compare.png"]) {
    const file = join(dist, name);
    if (!existsSync(file)) continue;
    const size = pngSize(readFileSync(file));
    if (!size || size.width !== 1200 || size.height !== 630) fail("artifacts", name, `must be a 1200×630 PNG, is ${size ? `${size.width}×${size.height}` : "not a PNG"}`);
  }
  const sitemap = read("/sitemap.xml");
  if (sitemap !== null) {
    const locs = [...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map((found) => found[1] ?? "");
    const canonical = PAGE_PATHS.map((path) => canonicalUrl(path));
    if (!sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>') || !sitemap.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">') || !sitemap.trimEnd().endsWith("</urlset>")) {
      fail("artifacts", "sitemap.xml", "not an XML <urlset> of the sitemaps.org schema");
    }
    if (locs.join("\n") !== canonical.join("\n")) fail("artifacts", "sitemap.xml", `URLs must be exactly ${canonical.join(", ")}; found ${locs.join(", ") || "none"}`);
    const lastmods = [...sitemap.matchAll(/<lastmod>([^<]*)<\/lastmod>/g)].map((found) => found[1] ?? "");
    if (lastmods.length !== canonical.length || lastmods.some((date) => !/^\d{4}-\d{2}-\d{2}$/.test(date))) fail("artifacts", "sitemap.xml", "every URL needs a <lastmod> of YYYY-MM-DD");
  }
  const robots = read("/robots.txt");
  if (robots !== null) {
    const lines = robots.split(/\r?\n/).map((line) => line.trim());
    if (!lines.includes("User-agent: *") || !lines.includes("Allow: /")) fail("artifacts", "robots.txt", "must allow every crawler (User-agent: * / Allow: /)");
    if (lines.some((line) => /^Disallow:\s*\/\s*$/i.test(line))) fail("artifacts", "robots.txt", "disallows the whole site");
    if (!lines.includes(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`)) fail("artifacts", "robots.txt", `must name Sitemap: ${SITE_ORIGIN}/sitemap.xml`);
  }
  const releaseText = read("/release.json");
  if (releaseText !== null) {
    try {
      const release = parseRelease(JSON.parse(releaseText));
      const pinned = parseRelease(JSON.parse(readFileSync(join(root, "src", "data", "release.json"), "utf8")));
      if (JSON.stringify(release) !== JSON.stringify(pinned)) fail("artifacts", "release.json", "differs from src/data/release.json");
      if (mentionsMsix(release)) fail("artifacts", "release.json", "mentions .msix");
    } catch (error) {
      fail("artifacts", "release.json", `invalid: ${error instanceof Error ? normalize(error.message).slice(0, 300) : String(error)}`);
    }
  }
  const llms = read("/llms.txt");
  if (llms !== null) {
    for (const url of [...PAGE_PATHS.map((path) => new URL(twinPath(path), SITE_ORIGIN).toString()), `${SITE_ORIGIN}/install.sh`, `${SITE_ORIGIN}/install.ps1`]) {
      if (!llms.includes(`(${url})`)) fail("artifacts", "llms.txt", `does not link ${url}`);
    }
  }

  // The 5 HTML pages ------------------------------------------------------------------------------------------------
  const pages: Page[] = [];
  for (const path of PAGE_PATHS) {
    const html = read(`${path}index.html`);
    if (html !== null) pages.push({ name: path, path, rel: `${path.slice(1)}index.html`, html, tree: parseHtml(html), authored: path !== "/privacy/" && path !== "/code-signing/" });
  }
  const notFound = read("/404.html");
  if (notFound !== null) pages.push({ name: "404", path: null, rel: "404.html", html: notFound, tree: parseHtml(notFound), authored: true });
  const home = pages.find((page) => page.path === "/");
  const comparePage = pages.find((page) => page.path === "/compare/");

  // html --------------------------------------------------------------------------------------------------------------
  for (const page of pages) {
    const all = allElements(page.tree);
    const h1 = all.filter((element) => element.tag === "h1").length;
    if (h1 !== 1) fail("html", page.rel, `${h1} <h1> elements (exactly 1)`);
    const { title, description } = headOf(page.tree);
    if (title === "" || [...title].length > 60) fail("html", page.rel, `<title> must be 1–60 characters, is ${[...title].length}: "${title}"`);
    const length = [...description].length;
    if (length < 70 || length > 160) fail("html", page.rel, `meta description must be 70–160 characters, is ${length}: "${description}"`);
    for (const element of all) {
      if (element.tag === "style") fail("html", page.rel, `inline <style>: ${excerpt(String(element.children[0] ?? ""), 0, 0)}`);
      if ("style" in element.attrs) fail("html", page.rel, `style="" on <${element.tag}>: style="${element.attrs.style}"`);
      if (element.tag === "script" && !("src" in element.attrs) && element.attrs.type !== "application/ld+json") {
        fail("html", page.rel, `inline <script${element.attrs.type ? ` type="${element.attrs.type}"` : ""}>: ${excerpt(String(element.children[0] ?? ""), 0, 0)}`);
      }
      for (const [name, value] of Object.entries(element.attrs)) {
        if (/^\s*data:/i.test(value) || ((name === "srcset" || name === "style") && /(^|[\s,(])data:/i.test(value))) {
          fail("html", page.rel, `data: URI in <${element.tag} ${name}>: ${value.slice(0, 80)}`);
        }
      }
    }
  }
  for (const file of filesUnder(join(dist, "_astro")).filter((file) => extname(file) === ".css")) {
    const css = readFileSync(file, "utf8");
    for (const found of css.matchAll(/url\(\s*["']?\s*data:/gi)) fail("html", rel(file), `data: URI: ${excerpt(css, found.index, 40)}`);
  }

  // json-ld -------------------------------------------------------------------------------------------------------
  for (const page of pages) {
    const scripts = allElements(page.tree).filter((element) => element.tag === "script" && element.attrs.type === "application/ld+json");
    if (page.path !== null && scripts.length !== 1) fail("json-ld", page.rel, `${scripts.length} JSON-LD scripts (exactly 1)`);
    for (const script of scripts) {
      let doc: unknown;
      try {
        doc = JSON.parse(String(script.children[0] ?? ""));
      } catch (error) {
        fail("json-ld", page.rel, `invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      for (const key of forbiddenKeys(doc)) fail("json-ld", page.rel, `forbidden key ${key}`);
      if (JSON.stringify(doc).includes('"softwareVersion"')) fail("json-ld", page.rel, "softwareVersion (versions live in release.json only)");
      if (page.path === null) continue;
      const graph = (doc as { "@graph"?: unknown })["@graph"];
      const nodes = (Array.isArray(graph) ? graph : [doc]) as Record<string, unknown>[];
      const node = (id: string): Record<string, unknown> | undefined => nodes.find((item) => item["@id"] === id);
      const authorOf = (item: Record<string, unknown> | undefined): unknown => (item?.author as { "@id"?: unknown } | undefined)?.["@id"];
      if (node(WEBSITE_ID)?.["@type"] !== "WebSite") fail("json-ld", page.rel, `no WebSite ${WEBSITE_ID}`);
      if (node(APP_ID)?.["@type"] !== "SoftwareApplication") fail("json-ld", page.rel, `no SoftwareApplication ${APP_ID}`);
      if (node(SOURCE_ID) === undefined) fail("json-ld", page.rel, `no ${SOURCE_ID}`);
      if (authorOf(node(APP_ID)) !== PERSON_ID || authorOf(node(SOURCE_ID)) !== PERSON_ID) fail("json-ld", page.rel, `#app and #source must name ${PERSON_ID} as author`);
    }
  }
  if (notFound !== null) {
    const robotsMeta = allElements(pages.find((page) => page.name === "404")!.tree).find((element) => element.tag === "meta" && element.attrs.name === "robots");
    if (!/\bnoindex\b/i.test(robotsMeta?.attrs.content ?? "")) fail("json-ld", "404.html", '404 must carry <meta name="robots" content="noindex">');
  }

  // js-budget -----------------------------------------------------------------------------------------------------
  const scripts = filesUnder(join(dist, "_astro")).filter((file) => /\.m?js$/.test(file));
  const js = { files: scripts.length, raw: 0, gzip: 0 };
  for (const file of scripts) {
    const bytes = readFileSync(file);
    js.raw += bytes.length;
    js.gzip += gzipSync(bytes, { level: 9 }).length;
  }
  if (js.gzip >= JS_BUDGET_GZIP) fail("js-budget", "_astro/*.js", `${js.gzip} B gzip -9 over ${js.files} files (budget < ${JS_BUDGET_GZIP} B)`);

  // altitude, versions: the authored pages, their twins, llms.txt ---------------------------------------------------
  const twins = PAGE_PATHS.flatMap((path) => {
    const text = read(twinPath(path));
    return text === null ? [] : [{ path, rel: twinPath(path).slice(1), text, authored: path !== "/privacy/" && path !== "/code-signing/" }];
  });
  const authoredTexts = [
    ...pages.filter((page) => page.authored).map((page) => ({ rel: page.rel, text: readableHtml(page.tree) })),
    ...twins.filter((twin) => twin.authored).map((twin) => ({ rel: twin.rel, text: readableMarkdown(twin.text) })),
    ...(llms === null ? [] : [{ rel: "llms.txt", text: readableMarkdown(llms) }]),
  ];
  for (const { rel: file, text } of authoredTexts) {
    for (const hit of matches(text, ALTITUDE_DENIED)) fail("altitude", file, `${hit.pattern}: ${excerpt(text, hit.index, hit.match.length)}`);
    for (const hit of matches(text, VERSION_DENIED)) fail("versions", file, `${hit.pattern}: ${excerpt(text, hit.index, hit.match.length)}`);
  }

  // install-copy: /'s hero band (the first <section> of <main>) and #install -------------------------------------------
  if (home) {
    const homeElements = allElements(home.tree);
    const install = homeElements.find((element) => element.attrs.id === "install");
    const main = homeElements.find((element) => element.tag === "main");
    const hero = main ? allElements(main).find((element) => element.tag === "section") : undefined;
    if (!install) fail("install-copy", home.rel, 'no id="install" section');
    for (const [where, element] of [["hero", hero], ["#install", install]] as const) {
      if (!element) continue;
      const text = readableHtml(element);
      for (const hit of matches(text, INSTALL_DENIED)) fail("install-copy", home.rel, `${where}: ${hit.pattern}: ${excerpt(text, hit.index, hit.match.length)}`);
    }
  }

  // unshipped ---------------------------------------------------------------------------------------------------------
  let rows: CompareRow[] = [];
  try {
    rows = compareRows(join(root, "src", "data", "compare.json"));
  } catch (error) {
    fail("unshipped", "src/data/compare.json", `unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const rowIds = new Map(rows.map((row) => [normalize(row.label), row.id]));
  const unitSources = [
    ...pages.filter((page) => page.authored).map((page) => ({ rel: page.rel, home: page.path === "/", units: htmlUnits(page.tree, rowIds) })),
    ...twins.filter((twin) => twin.authored).map((twin) => ({ rel: twin.rel, home: twin.path === "/", units: markdownUnits(twin.text, rowIds) })),
    ...(llms === null ? [] : [{ rel: "llms.txt", home: false, units: markdownUnits(llms, rowIds) }]),
  ];
  for (const { rel: file, home: isHome, units } of unitSources) {
    for (const unit of units) {
      if (unit.header) continue; // a column header or row label names the capability the row answers
      const allowed = (unit.rowId && ROW_ALLOWED_TERMS[unit.rowId]) || [];
      for (const hit of matches(unit.text, UNSHIPPED_DENIED)) fail("unshipped", file, `${hit.pattern}: ${excerpt(unit.text, hit.index, hit.match.length)}`);
      for (const hit of matches(unit.text, UNSHIPPED_UNLESS_HARNESS)) {
        const credited = HARNESS_ATTRIBUTION.some((pattern) => pattern.test(unit.text));
        const rowAllows = allowed.some((pattern) => pattern.test(hit.match));
        if (!credited && !rowAllows) fail("unshipped", file, `${hit.pattern} (not credited to the harness): ${excerpt(unit.text, hit.index, hit.match.length)}`);
      }
      if (isHome) for (const hit of matches(unit.text, HOME_UNSHIPPED_DENIED)) fail("unshipped", file, `${hit.pattern}: ${excerpt(unit.text, hit.index, hit.match.length)}`);
    }
  }
  for (const id of CF4_NO_ROW_IDS) {
    const row = rows.find((item) => item.id === id);
    if (!row) fail("unshipped", "src/data/compare.json", `no "${id}" row (its ConsensFlow 4 cell must read "No")`);
    else if (row.cf4 !== "No") fail("unshipped", "src/data/compare.json", `"${row.label}": ConsensFlow 4 must read "No", reads "${row.cf4}"`);
  }
  if (comparePage) {
    const table = allElements(comparePage.tree).find((element) => element.tag === "table");
    const trs = table ? allElements(table).filter((element) => element.tag === "tr") : [];
    const headCells = trs[0] ? elements(trs[0]).filter((cell) => cell.tag === "th" || cell.tag === "td") : [];
    const cf4Column = headCells.findIndex((cell) => normalize(textOf(cell)) === "ConsensFlow 4");
    if (cf4Column < 0) fail("unshipped", comparePage.rel, "no ConsensFlow 4 column in the comparison table");
    for (const id of CF4_NO_ROW_IDS) {
      const label = rows.find((row) => row.id === id)?.label;
      if (!label || cf4Column < 0) continue;
      const tr = trs.find((item) => normalize(textOf(elements(item)[0] ?? item)) === normalize(label));
      const cell = tr ? elements(tr).filter((item) => item.tag === "th" || item.tag === "td")[cf4Column] : undefined;
      const value = cell ? normalize(textOf(cell).replace(/\[source\]/g, "")) : null;
      if (value !== "No") fail("unshipped", comparePage.rel, `"${label}": the ConsensFlow 4 cell must read "No", reads ${value === null ? "nothing (no such row)" : `"${value}"`}`);
    }
  }

  // site-wide -------------------------------------------------------------------------------------------------------
  const textFiles = filesUnder(dist).filter((file) => TEXT_EXTENSIONS.has(extname(file)) || file.endsWith(`${sep}_headers`));
  for (const file of textFiles.filter((item) => SITE_WIDE_EXTENSIONS.has(extname(item)))) {
    const text = readFileSync(file, "utf8");
    if (hasForbiddenMsix(text, `/${rel(file)}`)) fail("site-wide", rel(file), "forbidden .msix reference");
    for (const hit of matches(text, [EXCLUDED_TOOLS])) fail("site-wide", rel(file), `${hit.pattern}: ${excerpt(text, hit.index, hit.match.length)}`);
  }
  // What a browser requests, not what the file spells: an href or src as the parser decodes it (`installer&#46;msix`),
  // and then percent-decoded (`installer%2Emsix`), in every HTML file of the build.
  for (const file of textFiles.filter((item) => extname(item) === ".html")) {
    const tree = pages.find((page) => join(dist, page.rel) === file)?.tree ?? parseHtml(readFileSync(file, "utf8"));
    for (const element of allElements(tree)) {
      for (const name of ["href", "src", "srcset"]) {
        const value = element.attrs[name];
        if (value === undefined) continue;
        let decoded = value;
        try {
          decoded = decodeURIComponent(value);
        } catch {
          // not percent-encoded text: the parsed value is what is requested
        }
        if (/\.msix\b/i.test(value) || /\.msix\b/i.test(decoded)) fail("site-wide", rel(file), `<${element.tag} ${name}> names an .msix: ${decoded.slice(0, 120)}`);
      }
    }
  }

  // companions, pi-case, footer, analytics ------------------------------------------------------------------------
  const homeTwin = twins.find((twin) => twin.path === "/");
  const homeReads = [
    ...(home ? [{ rel: home.rel, text: normalize(textOf(home.tree)), headings: allElements(home.tree).filter((element) => /^h[1-6]$/.test(element.tag)).map((element) => normalize(textOf(element))) }] : []),
    ...(homeTwin
      ? [{
          rel: homeTwin.rel,
          text: normalize(markdownText(homeTwin.text)),
          headings: outsideFences(homeTwin.text).flatMap((line) => {
            const heading = /^(?:\s*(?:[-*+]|\d+\.)\s+)?#{1,6}\s+(.+)$/.exec(line)?.[1];
            return heading === undefined ? [] : [normalize(markdownText(heading))];
          }),
        }]
      : []),
  ];
  for (const { rel: file, text, headings } of homeReads) {
    if (!text.includes(COMPANION_SENTENCE)) fail("companions", file, `missing, verbatim: "${COMPANION_SENTENCE}"`);
    const framing = text.indexOf(COMPANION_FRAMING);
    if (framing < 0) fail("companions", file, `missing: "${COMPANION_FRAMING}"`);
    const order = COMPANION_ORDER.map((name) => headings.findIndex((heading) => heading.startsWith(name)));
    if (order.some((at) => at < 0) || order.some((at, index) => index > 0 && at <= order[index - 1]!)) {
      fail("companions", file, `headings must run ${COMPANION_ORDER.join(" → ")}; found ${headings.filter((heading) => COMPANION_ORDER.some((name) => heading.startsWith(name))).join(" → ") || "none"}`);
    }
    let from = Math.max(0, framing);
    PI_CACHE_KEEPER_BENEFITS.forEach((pattern, index) => {
      const found = new RegExp(pattern.source, pattern.flags).exec(text.slice(from));
      if (!found) fail("companions", file, `pi-cache-keeper benefit ${index + 1} of 4 missing or out of README order: ${pattern}`);
      else from += found.index + found[0].length;
    });
  }
  const lowercasePi = /(?<![\w.@/-])(?<!\$ )pi(?![\w-])/g;
  if (home) {
    const prose = textOf(home.tree, (element) => ["svg", "pre", "code", "kbd", "samp", "head"].includes(element.tag)).replace(/https?:\/\/\S+/g, " ");
    for (const found of prose.matchAll(lowercasePi)) fail("pi-case", home.rel, `write "Pi": ${excerpt(prose, found.index, 2)}`);
  }
  if (homeTwin) {
    const prose = outsideFences(homeTwin.text).join("\n").replace(LINK_DESTINATION, "]").replace(/`+[^`\n]*`+/g, " ").replace(/https?:\/\/\S+/g, " ");
    for (const found of prose.matchAll(lowercasePi)) fail("pi-case", homeTwin.rel, `write "Pi": ${excerpt(prose, found.index, 2)}`);
  }
  for (const page of pages) {
    const footer = allElements(page.tree).find((element) => element.tag === "footer");
    const credit = footer ? allElements(footer).find((element) => element.tag === "a" && element.attrs.href === AUTHOR_URL && normalize(textOf(element)) === "Gabriel Voicu") : undefined;
    if (!credit) fail("footer", page.rel, `no footer link "Gabriel Voicu" → ${AUTHOR_URL}`);
  }
  if (homeTwin && !homeTwin.text.includes(`[Gabriel Voicu](${AUTHOR_URL})`)) fail("footer", homeTwin.rel, `no "[Gabriel Voicu](${AUTHOR_URL})"`);
  for (const path of ["/", "/privacy/"] as const) {
    const page = pages.find((item) => item.path === path);
    if (page && !normalize(textOf(page.tree)).includes(ANALYTICS_SENTENCE)) fail("analytics", page.rel, `missing, verbatim: "${ANALYTICS_SENTENCE}"`);
    const twin = twins.find((item) => item.path === path);
    if (twin && !normalize(markdownText(twin.text)).includes(ANALYTICS_SENTENCE)) fail("analytics", twin.rel, `missing, verbatim: "${ANALYTICS_SENTENCE}"`);
  }

  // twin-parity -------------------------------------------------------------------------------------------------------
  for (const twin of twins) {
    const page = pages.find((item) => item.path === twin.path);
    const front = /^---\ntitle: (".*")\ndescription: (".*")\ncanonical: (\S+)\n---\n/.exec(twin.text);
    if (!front) fail("twin-parity", twin.rel, "no YAML front matter (title, description, canonical)");
    else {
      if (front[3] !== canonicalUrl(twin.path)) fail("twin-parity", twin.rel, `canonical: ${front[3]} (must be ${canonicalUrl(twin.path)})`);
      const head = page ? headOf(page.tree) : null;
      for (const [key, quoted] of [["title", front[1]!], ["description", front[2]!]] as const) {
        let value: unknown;
        try {
          value = JSON.parse(quoted);
        } catch {
          value = null;
        }
        if (typeof value !== "string" || normalize(value) === "") fail("twin-parity", twin.rel, `front matter ${key} is empty or not a string: ${quoted.slice(0, 80)}`);
        else if (head && normalize(value) !== head[key]) fail("twin-parity", twin.rel, `front matter ${key} "${normalize(value)}" differs from the page's "${head[key]}"`);
      }
    }
    const lines = outsideFences(twin.text);
    // Prose writes `<` as `\<`, and code may name a tag (`<script>`): only a bare tag outside code is raw HTML.
    const prose = lines.join("\n").replace(/(`+)[^`]*?\1/g, (span) => " ".repeat(span.length));
    for (const found of prose.matchAll(/(?<!\\)<(script|svg|style)\b/gi)) fail("twin-parity", twin.rel, `raw <${found[1]}> tag: ${excerpt(prose, found.index, 8)}`);
    for (const found of prose.matchAll(/\]\((?!<?(?:https?:|mailto:))[^)]*\)/g)) fail("twin-parity", twin.rel, `relative link: ${excerpt(prose, found.index, found[0].length)}`);
    if (!page) continue;
    const twinHeadings = new Set(
      lines.flatMap((line) => {
        const found = /^(?:\s*(?:[-*+]|\d+\.)\s+)?(#{1,6})\s+(.+?)\s*$/.exec(line);
        return found ? [`${found[1]!.length} ${squeeze(markdownText(found[2]!))}`] : [];
      }),
    );
    for (const heading of allElements(page.tree, leftOutOfTwin).filter((element) => element.tag === "h1" || element.tag === "h2")) {
      const text = normalize(textOf(heading));
      if (text && !twinHeadings.has(`${heading.tag[1]} ${squeeze(text)}`)) fail("twin-parity", twin.rel, `<${heading.tag}> "${text}" is not a heading of the twin`);
    }
  }

  if (llms !== null) {
    const lines = llms.split("\n");
    const intro = lines.find((line) => line.startsWith("> "));
    if (!intro || normalize(intro.slice(2)) === "") fail("twin-parity", "llms.txt", `no introduction (> ${LLMS_SUMMARY})`);
    else if (normalize(intro.slice(2)) !== LLMS_SUMMARY) fail("twin-parity", "llms.txt", `introduction "${normalize(intro.slice(2))}" differs from expected summary`);
    for (const page of pages) {
      if (page.path === null) continue;
      const url = new URL(twinPath(page.path), SITE_ORIGIN).toString();
      const line = lines.find((item) => item.startsWith("- [") && item.includes(`](${url}): `));
      if (!line) continue; // the artifacts rule reports a missing link
      const head = headOf(page.tree);
      const [title, description] = [line.slice(3, line.indexOf(`](${url}): `)), line.slice(line.indexOf(`](${url}): `) + url.length + 4)];
      if (normalize(title) !== head.title || normalize(description) !== head.description || head.description === "") {
        fail("twin-parity", "llms.txt", `${url}: "${normalize(title)}: ${normalize(description)}" must be the page's title and description`);
      }
    }
  }

  // links ---------------------------------------------------------------------------------------------------------------
  const idsOf = new Map<string, Set<string>>();
  const ids = (file: string): Set<string> => {
    let found = idsOf.get(file);
    if (!found) {
      const page = pages.find((item) => join(dist, item.rel) === file);
      const tree = page?.tree ?? parseHtml(readFileSync(file, "utf8"));
      found = new Set(allElements(tree).flatMap((element) => [element.attrs.id, element.tag === "a" ? element.attrs.name : undefined]).filter((id): id is string => Boolean(id)));
      idsOf.set(file, found);
    }
    return found;
  };
  for (const page of pages) {
    const pageFile = join(dist, page.rel);
    for (const element of allElements(page.tree)) {
      const targets: string[] = [];
      if (element.attrs.href !== undefined && ["a", "link", "area"].includes(element.tag)) targets.push(element.attrs.href);
      if (element.attrs.src !== undefined) targets.push(element.attrs.src);
      if (element.attrs.srcset !== undefined) targets.push(...element.attrs.srcset.split(",").map((candidate) => candidate.trim().split(/\s+/)[0] ?? "").filter(Boolean));
      const property = element.attrs.property ?? element.attrs.name ?? "";
      if (element.tag === "meta" && /^(og:image|og:url|twitter:image)$/.test(property) && element.attrs.content) targets.push(element.attrs.content);
      for (const target of targets) {
        const where = `<${element.tag}> ${target}`;
        if (target === "" || target === "#") {
          fail("links", page.rel, `empty link: ${where}`);
          continue;
        }
        let url: URL;
        try {
          url = new URL(target, page.path ? canonicalUrl(page.path) : `${SITE_ORIGIN}/404.html`);
        } catch {
          fail("links", page.rel, `not a URL: ${where}`);
          continue;
        }
        if (url.origin !== SITE_ORIGIN) continue; // external (a scheme-relative `//` link to this site is internal)
        let pathname: string;
        try {
          pathname = decodeURIComponent(url.pathname);
        } catch {
          fail("links", page.rel, `undecodable path: ${where}`);
          continue;
        }
        const file = join(dist, pathname.endsWith("/") ? `${pathname}index.html` : pathname);
        const resolved = existsSync(file) && statSync(file).isFile() ? file : existsSync(join(file, "index.html")) ? join(file, "index.html") : null;
        if (!resolved || !resolve(resolved).startsWith(resolve(dist) + sep)) {
          fail("links", page.rel, `does not resolve in the build: ${where}`);
          continue;
        }
        const fragment = url.hash.slice(1);
        if (fragment && !(resolved === pageFile ? ids(pageFile) : extname(resolved) === ".html" ? ids(resolved) : new Set<string>()).has(decodeURIComponent(fragment))) {
          fail("links", page.rel, `#${fragment} is no id of ${rel(resolved)}: ${where}`);
        }
      }
    }
  }

  // pii -----------------------------------------------------------------------------------------------------------------
  let patterns: RegExp[] = [];
  try {
    patterns = parsePiiPatterns(options.pii).map((pattern) => new RegExp(pattern.source, "gi"));
  } catch (error) {
    // parsePiiPatterns' message names the entry's number only, never the pattern.
    fail("pii", "PII_DENY_PATTERNS", error instanceof Error ? error.message : "invalid");
  }
  if (patterns.length > 0) {
    for (const file of textFiles) {
      const text = readFileSync(file, "utf8");
      patterns.forEach((pattern, index) => {
        for (const found of text.matchAll(pattern)) {
          if (found[0] === "") continue;
          const before = text.slice(0, found.index);
          const line = before.split("\n").length;
          const column = found.index - before.lastIndexOf("\n");
          // Neither the private string nor its surroundings are printed (CI logs are public): only where it is.
          fail("pii", rel(file), `PII_DENY_PATTERNS #${index + 1} matches at line ${line}, column ${column}`);
        }
      });
    }
  }

  return { failures, js };
}

// ---------------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------------

const USAGE = "usage: node scripts/check-site.ts [--dir <distDir>]   (PII_DENY_PATTERNS: runtime private-string regexes)";

export function parseArgs(args: readonly string[]): { dist: string; help: boolean } {
  let dist = join(ROOT, "dist");
  let help = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--dir" && args[at + 1] !== undefined) dist = resolve(args[++at]!);
    else if (arg?.startsWith("--dir=")) dist = resolve(arg.slice("--dir=".length));
    else throw new Error(`unknown or incomplete argument ${JSON.stringify(arg)}\n${USAGE}`);
  }
  return { dist, help };
}

function main(): number {
  let dist: string;
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(USAGE);
      return 0;
    }
    dist = parsed.dist;
  } catch (error) {
    console.error(`check-site: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (!statSync(dist, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`check-site: ${dist}: no such build directory (run \`npm run build\` first)`);
    return 2;
  }
  const { failures, js } = checkSite(dist, { pii: process.env.PII_DENY_PATTERNS });
  console.log(`check-site: ${dist}`);
  console.log(`  client JS: ${js.files} files, ${js.raw} B raw, ${js.gzip} B gzip -9 (budget < ${JS_BUDGET_GZIP} B)`);
  for (const failure of failures) console.log(`✗ ${failure.rule.padEnd(12)} ${failure.file}: ${failure.excerpt}`);
  const rules = new Set(failures.map((failure) => failure.rule));
  console.log(failures.length === 0 ? "check-site: 0 failures" : `check-site: ${failures.length} failure${failures.length === 1 ? "" : "s"} in ${rules.size} rule${rules.size === 1 ? "" : "s"} (${[...rules].join(", ")})`);
  return failures.length === 0 ? 0 : 1;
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

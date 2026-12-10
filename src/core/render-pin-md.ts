// The HTML of a pinned policy document (`src/data/privacy.pin.md`, `src/data/code-signing.pin.md`), for the /privacy/
// and /code-signing/ pages. `scripts/pin-release.ts` writes those files from the ConsensFlow 4 repository at the pinned
// tag; this module turns their GitHub-Flavored Markdown into HTML at build time. Pure and dependency-free: no I/O.
//
// What it reads: ATX headings (`#`–`######`, each with a GitHub-style slug `id` so `#anchor` links work), paragraphs,
// bullet and ordered lists (nested by indentation), pipe tables, fenced code blocks, blockquotes, thematic breaks, and
// inline code, `**strong**`, `*emphasis*`, `~~strike~~`, `[text](href)`, `<autolinks>` and backslash escapes.
//
// What it guarantees: every text and attribute is HTML-escaped, so no raw HTML from the document reaches the page; link
// destinations are limited to `https:`, `http:`, `mailto:`, site paths (`/…`) and `#fragments` (anything else is
// rendered as plain text); no `style` attribute is ever written; an `.msix` link destination throws; and the result has
// exactly one `<h1>` (the same invariant `pin-release.ts` checks on the pinned Markdown).

/** The pin metadata comment `pin-release.ts` writes at the top of a pinned file, and the blank lines after it. */
export const PIN_COMMENT = /^<!--[\s\S]*?-->\n+/;

/** Characters the inline renderer reserves for its placeholders; they never survive into the output. */
const MARK_OPEN = "\uE000";
const MARK_CLOSE = "\uE001";

const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

/** Escapes text for an HTML text node or a double-quoted attribute value. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Escapes text but keeps well-formed character references (`&amp;`, `&#8212;`, `&#x2014;`) as they are. */
function escapeText(text: string): string {
  return text
    .replace(/&(?!(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * A GitHub-style heading slug: lower case, punctuation removed (letters, digits, `_` and `-` stay), spaces to `-`.
 * `Retention, Access, Correction, and Deletion` → `retention-access-correction-and-deletion`.
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** Whether text holds a control character (C0, DEL, C1) or an ASCII space. */
function hasControlOrSpace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Whether a link destination may be written as an `href` (`https:`, `http:`, `mailto:`, `/path`, `#fragment`). */
export function isAllowedHref(href: string): boolean {
  // Control characters and whitespace inside a destination are never legitimate here (`java\tscript:` and friends).
  if (href === "" || hasControlOrSpace(href)) return false;
  if (href.startsWith("#")) return true;
  // A site path, but not a protocol-relative URL (`//host`) or a backslash trick (`/\host`).
  if (href.startsWith("/")) return !href.startsWith("//") && !href.startsWith("/\\");
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href)?.[1]?.toLowerCase();
  if (scheme !== "https" && scheme !== "http" && scheme !== "mailto") return false;
  try {
    new URL(href);
    return true;
  } catch {
    return false;
  }
}

/** Throws when a link destination names an `.msix` (SPEC §2: never link an `.msix`). */
function assertNotMsix(href: string): void {
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // Keep the raw destination when it is not valid percent-encoding.
  }
  if (/\.msix/i.test(href) || /\.msix/i.test(decoded)) {
    throw new Error(`a pinned policy document links an .msix (${href}); the site never links .msix packages`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Inline content
// ---------------------------------------------------------------------------------------------------------------

/** Holds rendered HTML fragments behind placeholders while the rest of a line is escaped and emphasized. */
class Stash {
  private readonly items: string[] = [];

  put(html: string): string {
    this.items.push(html);
    return `${MARK_OPEN}${this.items.length - 1}${MARK_CLOSE}`;
  }

  restore(text: string): string {
    const pattern = new RegExp(`${MARK_OPEN}(\\d+)${MARK_CLOSE}`, "g");
    // Restore repeatedly: a stashed fragment can itself contain placeholders of this stash (none today; kept safe).
    let out = text;
    for (let pass = 0; pass < 8 && out.includes(MARK_OPEN); pass += 1) {
      out = out.replace(pattern, (_match, index: string) => this.items[Number(index)] ?? "");
    }
    return out;
  }
}

/** The index of the `]` that closes the `[` at `open`, honoring nesting, escapes and code spans; -1 when none. */
function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (char === "\\") {
      i += 1;
    } else if (char === "`") {
      const run = backtickRun(text, i);
      const close = findClosingBackticks(text, i + run, run);
      if (close !== -1) i = close + run - 1;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function backtickRun(text: string, at: number): number {
  let end = at;
  while (text[end] === "`") end += 1;
  return end - at;
}

/** The start of the next backtick run of exactly `length` at or after `from`; -1 when there is none. */
function findClosingBackticks(text: string, from: number, length: number): number {
  let i = from;
  while (i < text.length) {
    const next = text.indexOf("`", i);
    if (next === -1) return -1;
    const run = backtickRun(text, next);
    if (run === length) return next;
    i = next + run;
  }
  return -1;
}

/**
 * Reads an inline link destination (and optional title) starting just after `](`. Returns the destination and the
 * index after the closing `)`, or null when the text there is not a link destination.
 */
function linkDestination(text: string, start: number): { href: string; end: number } | null {
  let i = start;
  while (text[i] === " ") i += 1;
  let href: string;
  if (text[i] === "<") {
    const close = text.indexOf(">", i + 1);
    if (close === -1 || text.slice(i + 1, close).includes("\n")) return null;
    href = text.slice(i + 1, close);
    i = close + 1;
  } else {
    let depth = 0;
    const begin = i;
    while (i < text.length) {
      const char = text[i];
      if (char === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (char === " " || char === "\n") break;
      if (char === "(") depth += 1;
      if (char === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
      i += 1;
    }
    href = text.slice(begin, i).replace(/\\([!-/:-@[-`{-~])/g, "$1");
  }
  while (text[i] === " ") i += 1;
  // An optional title in quotes or parentheses: read and dropped (titles add nothing the link text does not say).
  const quote = text[i];
  if (quote === '"' || quote === "'" || quote === "(") {
    const closer = quote === "(" ? ")" : quote;
    const close = text.indexOf(closer, i + 1);
    if (close === -1) return null;
    i = close + 1;
    while (text[i] === " ") i += 1;
  }
  if (text[i] !== ")") return null;
  return { href, end: i + 1 };
}

/** An `<a>` for an allowed destination, or the bare text when the destination is not allowed. */
function anchor(href: string, innerHtml: string): string {
  assertNotMsix(href);
  if (!isAllowedHref(href)) return innerHtml;
  return `<a href="${escapeHtml(href)}">${innerHtml}</a>`;
}

/** Renders one block's inline Markdown (already joined into one string) to HTML. */
export function renderInline(source: string): string {
  const text = source.replace(/[\uE000\uE001]/g, "\uFFFD");
  const stash = new Stash();
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    // Backslash escapes of ASCII punctuation; a backslash before a newline is a hard line break.
    if (char === "\\" && i + 1 < text.length) {
      const next = text[i + 1] as string;
      if (ESCAPABLE.test(next)) {
        out += stash.put(escapeHtml(next));
        i += 2;
        continue;
      }
      if (next === "\n") {
        out += stash.put("<br>\n");
        i += 2;
        continue;
      }
    }
    // Code spans: a backtick run closed by a run of the same length; contents are literal.
    if (char === "`") {
      const run = backtickRun(text, i);
      const close = findClosingBackticks(text, i + run, run);
      if (close === -1) {
        out += text.slice(i, i + run);
        i += run;
        continue;
      }
      let code = text.slice(i + run, close).replace(/\n/g, " ");
      if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
      out += stash.put(`<code>${escapeHtml(code)}</code>`);
      i = close + run;
      continue;
    }
    // Autolinks: <https://…>, <mailto:…>, <name@host>.
    if (char === "<") {
      const close = text.indexOf(">", i + 1);
      const inner = close === -1 ? "" : text.slice(i + 1, close);
      if (/^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/.test(inner)) {
        out += stash.put(anchor(inner, escapeHtml(inner)));
        i = close + 1;
        continue;
      }
      if (/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(inner)) {
        out += stash.put(anchor(`mailto:${inner}`, escapeHtml(inner)));
        i = close + 1;
        continue;
      }
    }
    // Links and images: [text](destination "title"), ![alt](src). Images become links (the CSP allows only own images).
    if (char === "[" || (char === "!" && text[i + 1] === "[")) {
      const open = char === "!" ? i + 1 : i;
      const close = closingBracket(text, open);
      if (close !== -1 && text[close + 1] === "(") {
        const destination = linkDestination(text, close + 2);
        if (destination !== null) {
          const label = renderInline(text.slice(open + 1, close));
          out += stash.put(anchor(destination.href, label === "" ? escapeHtml(destination.href) : label));
          i = destination.end;
          continue;
        }
      }
    }
    out += char;
    i += 1;
  }
  let html = escapeText(out);
  html = html
    .replace(/(^|[^\\*])\*\*(?=\S)([\s\S]*?\S)\*\*(?!\*)/g, "$1<strong>$2</strong>")
    .replace(/(^|[^\p{L}\p{N}_\\])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/gu, "$1<strong>$2</strong>")
    .replace(/(^|[^\\*])\*(?=[^\s*])([^*]*?[^\s*\\])\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\p{L}\p{N}_\\])_(?=[^\s_])([^_]*?[^\s_\\])_(?![\p{L}\p{N}_])/gu, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  return stash.restore(html);
}

// ---------------------------------------------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE = /^ {0,3}> ?(.*)$/;
const LIST_ITEM = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

interface Context {
  /** Slugs already used on the page, so repeated headings get `-1`, `-2` suffixes (as GitHub does). */
  slugs: Map<string, number>;
}

function isBlank(line: string): boolean {
  return /^[ \t]*$/.test(line);
}

/** Expands tabs to the next multiple of four columns, the way Markdown measures indentation. */
function expandTabs(line: string): string {
  if (!line.includes("\t")) return line;
  let out = "";
  for (const char of line) {
    if (char === "\t") out += " ".repeat(4 - (out.length % 4));
    else out += char;
  }
  return out;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isTableStart(lines: readonly string[], at: number): boolean {
  const header = lines[at];
  const delimiter = lines[at + 1];
  if (header === undefined || delimiter === undefined) return false;
  if (!header.includes("|") || !TABLE_DELIMITER.test(delimiter)) return false;
  return splitRow(header).length === splitRow(delimiter).length;
}

/** Whether a line opens a block that ends a running paragraph. */
function interruptsParagraph(lines: readonly string[], at: number): boolean {
  const line = lines[at] ?? "";
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    THEMATIC_BREAK.test(line) ||
    BLOCKQUOTE.test(line) ||
    (LIST_ITEM.exec(line)?.[4] ?? "").trim() !== "" ||
    isTableStart(lines, at)
  );
}

/** The cells of one table row: split on unescaped `|` outside code spans, with the outer pipes removed. */
function splitRow(row: string): string[] {
  let text = row.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (char === "\\" && text[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (char === "`") {
      const run = backtickRun(text, i);
      const close = findClosingBackticks(text, i + run, run);
      const end = close === -1 ? i + run : close + run;
      cell += text.slice(i, end);
      i = end - 1;
    } else if (char === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  return cells.map((value) => value.trim());
}

function renderTable(rows: readonly string[]): string {
  const [header = "", , ...body] = rows;
  const head = splitRow(header);
  const width = head.length;
  const cellsOf = (row: string): string[] => {
    const cells = splitRow(row).slice(0, width);
    while (cells.length < width) cells.push("");
    return cells;
  };
  const thead = `<thead>\n<tr>${head.map((cell) => `<th scope="col">${renderInline(cell)}</th>`).join("")}</tr>\n</thead>`;
  const tbody = body.length
    ? `\n<tbody>\n${body.map((row) => `<tr>${cellsOf(row).map((cell) => `<td>${renderInline(cell)}</td>`).join("")}</tr>`).join("\n")}\n</tbody>`
    : "";
  return `<div class="table-wrap"><table class="data-table">\n${thead}${tbody}\n</table></div>`;
}

interface ListItem {
  lines: string[];
}

interface ListBlock {
  ordered: boolean;
  start: number;
  items: ListItem[];
  loose: boolean;
  end: number;
}

/** Reads the list that starts at `at` (a list item line) and returns its items and the line after it. */
function readList(lines: readonly string[], at: number): ListBlock {
  const first = LIST_ITEM.exec(lines[at] ?? "");
  if (!first) throw new Error("readList called on a line that is not a list item");
  const marker = first[2] ?? "-";
  const ordered = /\d/.test(marker);
  const delimiter = marker.at(-1) ?? "-";
  const sameKind = (candidate: string): boolean => (ordered ? /\d/.test(candidate) && candidate.at(-1) === delimiter : candidate === marker);
  const items: ListItem[] = [];
  let loose = false;
  let i = at;
  let current: ListItem | null = null;
  let contentOffset = 0;
  let pendingBlank = false;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const item = LIST_ITEM.exec(line);
    if (item && sameKind(item[2] ?? "") && indentOf(line) < (current ? contentOffset : 4)) {
      if (current && pendingBlank) loose = true;
      const indent = (item[1] ?? "").length;
      const spacing = (item[3] ?? " ").length;
      const width = (item[2] ?? "").length;
      contentOffset = indent + width + (spacing > 4 || (item[4] ?? "") === "" ? 1 : spacing);
      current = { lines: [item[4] ?? ""] };
      items.push(current);
      pendingBlank = false;
      i += 1;
      continue;
    }
    if (!current) break;
    if (isBlank(line)) {
      pendingBlank = true;
      current.lines.push("");
      i += 1;
      continue;
    }
    if (indentOf(line) >= contentOffset) {
      if (pendingBlank && current.lines.some((value) => !isBlank(value))) {
        // A blank line between two blocks of one item makes the list loose, unless what follows is a nested list.
        if (!LIST_ITEM.test(line.slice(contentOffset))) loose = true;
      }
      current.lines.push(line.slice(contentOffset));
      pendingBlank = false;
      i += 1;
      continue;
    }
    // A lazy continuation line of the item's paragraph.
    if (!pendingBlank && !interruptsParagraph(lines, i) && !LIST_ITEM.test(line)) {
      current.lines.push(line.trimStart());
      i += 1;
      continue;
    }
    break;
  }
  // Trailing blank lines belong after the list, not inside its last item.
  for (const entry of items) {
    while (entry.lines.length > 1 && isBlank(entry.lines.at(-1) ?? "")) entry.lines.pop();
  }
  let end = i;
  while (end > at && isBlank(lines[end - 1] ?? "")) end -= 1;
  return { ordered, start: ordered ? Number.parseInt(marker, 10) : 1, items, loose, end: Math.max(end, at + 1) };
}

function renderList(list: ListBlock, ctx: Context): string {
  const tag = list.ordered ? "ol" : "ul";
  const start = list.ordered && list.start !== 1 ? ` start="${list.start}"` : "";
  const items = list.items.map((item) => `<li>${renderBlocks(item.lines, ctx, !list.loose).trim()}</li>`);
  return `<${tag}${start}>\n${items.join("\n")}\n</${tag}>`;
}

function renderHeading(level: number, raw: string, ctx: Context): string {
  const inner = renderInline(raw.trim());
  const plain = inner.replace(/<[^>]*>/g, "").replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (entity: string, name: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
    return named[name.toLowerCase()] ?? entity;
  });
  const base = slugify(plain) || "section";
  const seen = ctx.slugs.get(base) ?? 0;
  ctx.slugs.set(base, seen + 1);
  const id = seen === 0 ? base : `${base}-${seen}`;
  return `<h${level} id="${escapeHtml(id)}">${inner}</h${level}>`;
}

/** Renders a sequence of Markdown lines as blocks. `tight` renders paragraphs without `<p>` (tight list items). */
function renderBlocks(input: readonly string[], ctx: Context, tight = false): string {
  const lines = input.map(expandTabs);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence && !(fence[1]?.startsWith("`") && (fence[2] ?? "").includes("`"))) {
      const marker = fence[1] ?? "```";
      const indent = indentOf(line);
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i] ?? "";
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(candidate);
        if (closing && closing[1]?.[0] === marker[0] && (closing[1]?.length ?? 0) >= marker.length) {
          i += 1;
          break;
        }
        body.push(candidate.slice(Math.min(indent, indentOf(candidate))));
        i += 1;
      }
      const code = body.length ? `${body.join("\n")}\n` : "";
      out.push(`<pre><code>${escapeHtml(code)}</code></pre>`);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push(renderHeading((heading[1] ?? "#").length, heading[2] ?? "", ctx));
      i += 1;
      continue;
    }
    if (THEMATIC_BREAK.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }
    if (BLOCKQUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length) {
        const candidate = lines[i] ?? "";
        const match = BLOCKQUOTE.exec(candidate);
        if (match) quoted.push(match[1] ?? "");
        else if (!isBlank(candidate) && quoted.length && !isBlank(quoted.at(-1) ?? "") && !interruptsParagraph(lines, i)) quoted.push(candidate);
        else break;
        i += 1;
      }
      out.push(`<blockquote>\n${renderBlocks(quoted, ctx)}\n</blockquote>`);
      continue;
    }
    if (isTableStart(lines, i)) {
      const rows: string[] = [];
      while (i < lines.length && !isBlank(lines[i] ?? "") && (lines[i] ?? "").includes("|")) {
        rows.push(lines[i] ?? "");
        i += 1;
      }
      out.push(renderTable(rows));
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const list = readList(lines, i);
      out.push(renderList(list, ctx));
      i = list.end;
      continue;
    }
    // A paragraph: up to a blank line or the start of another block.
    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && !isBlank(lines[i] ?? "") && !interruptsParagraph(lines, i)) {
      paragraph.push((lines[i] ?? "").trim());
      i += 1;
    }
    // Two trailing spaces were trimmed above; a hard break is written with a trailing backslash instead.
    const inline = renderInline(paragraph.join("\n"));
    out.push(tight ? inline : `<p>${inline}</p>`);
  }
  return out.join("\n");
}

/** Counts the `<h1>` elements in an HTML string. */
export function countH1(html: string): number {
  return (html.match(/<h1[\s>]/gi) ?? []).length;
}

/**
 * Renders a pinned policy document to HTML: strips the leading pin comment, converts the Markdown, and checks the
 * result (exactly one `<h1>`, no `<script>`, no `style` attribute, no `.msix` link). Throws when a check fails.
 */
export function renderPinnedMarkdown(markdown: string): string {
  const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(PIN_COMMENT, "");
  const html = renderBlocks(source.split("\n"), { slugs: new Map() });
  const h1 = countH1(html);
  if (h1 !== 1) throw new Error(`a pinned policy document must render exactly one <h1>, found ${h1}`);
  // Every `<` of the document's own text is escaped, so a `<` here starts a tag this module wrote.
  if (/<script[\s>]/i.test(html)) throw new Error("a pinned policy document rendered a <script> element");
  if (/<[a-z][^>]*\sstyle\s*=/i.test(html)) throw new Error("a pinned policy document rendered a style attribute");
  for (const match of html.matchAll(/\shref="([^"]*)"/g)) assertNotMsix(match[1] ?? "");
  return html;
}

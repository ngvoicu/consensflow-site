// Live smoke verification for consensflow.ngvoicu.dev and consensflow-next.ngvoicu.dev (SPEC §5.2–5.3, WEB-11).
//
//   node scripts/smoke-live.ts <origin> [--staging] [--allow-http] [--public-dir <dir>] [--release-file <file>] [--retries <n>]
//
// Checks all 4 canonical pages (HTML + Accept: text/markdown twins, with their exact Link targets), redirects, 405
// method guard, 404, retired 410 paths, byte-exact /install.sh and /install.ps1, /llms.txt, /release.json (a valid
// release, the one pinned in src/data/release.json), /robots.txt, zero .msix leaks, §5.3 security headers, HSTS
// without includeSubDomains on HTTPS (absent on HTTP), and on staging an unscoped noindex everywhere plus a robots.txt
// whose `User-agent: *` group disallows everything. Every body is read inside the retry, so a connection dropped
// mid-body is retried like any other transient failure; a 4xx is an answer and is never retried.
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { canonicalUrl, PAGE_PATHS, SITE_ORIGIN, twinPath, type PagePath } from "../src/core/product-agents.ts";
import { parseRelease, type Release } from "../src/core/release-schema.ts";
import { parsePiiPatterns } from "./check-site.ts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SmokeOptions {
  origin: string;
  staging?: boolean;
  allowHttp?: boolean;
  publicDir?: string;
  /** The release this deploy must serve at /release.json (default: src/data/release.json of this repository). */
  releaseFile?: string;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  piiDenyPatterns?: string;
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
}

export interface SmokeCheckRecord {
  label: string;
  method: string;
  url: string;
  status: number;
}

export interface SmokeReport {
  origin: string;
  staging: boolean;
  checks: SmokeCheckRecord[];
}

export interface CliOptions {
  origin: string;
  staging: boolean;
  allowHttp: boolean;
  publicDir?: string;
  releaseFile?: string;
  retries: number;
  help: boolean;
}

export class SmokeError extends Error {
  readonly exitCode: number;
  readonly failures: readonly string[];

  constructor(failures: readonly string[] | string, exitCode = 1) {
    const list = typeof failures === "string" ? [failures] : [...failures];
    super(
      list.length === 1
        ? (list[0] ?? "smoke check failed")
        : `${list.length} smoke checks failed:\n- ${list.join("\n- ")}`,
    );
    this.name = "SmokeError";
    this.exitCode = exitCode;
    this.failures = list;
  }
}

export const DEFAULT_PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
export const DEFAULT_RELEASE_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "data", "release.json");
/** The fields of the live /release.json that must equal the pinned release's. */
export const RELEASE_IDENTITY = ["version", "tag", "channel", "pubDate"] as const;
export const REDIRECT_SAMPLES: readonly { from: string; to: PagePath }[] = [
  { from: "/privacy", to: "/privacy/" },
  { from: "/index.html", to: "/" },
];
export const RETIRED_SAMPLE_PATHS = ["/status", "/status/", "/tools/downloads.mjs", "/models/foo"] as const;
export const MISSING_SAMPLE_PATH = "/definitely-missing-page-cf4-smoke/";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const EXPECTED_CSP_DIRECTIVES: Readonly<Record<string, readonly string[]>> = {
  "default-src": ["'self'"],
  "script-src": ["'self'", "https://static.cloudflareinsights.com"],
  "connect-src": ["'self'", "https://cloudflareinsights.com"],
  "img-src": ["'self'"],
  "style-src": ["'self'"],
  "font-src": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'none'"],
  "form-action": ["'none'"],
  "frame-ancestors": ["'none'"],
};

const EXPECTED_REFERRER_POLICY = "strict-origin-when-cross-origin";
const EXPECTED_COOP = "same-origin";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Validates and normalizes the target origin, refusing non-loopback `http://` unless `allowHttp` is true. */
export function normalizeOrigin(rawOrigin: string, allowHttp: boolean): { origin: string; isHttps: boolean } {
  let url: URL;
  try {
    url = new URL(rawOrigin);
  } catch {
    throw new SmokeError(`invalid origin URL: ${JSON.stringify(rawOrigin)}`, 2);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new SmokeError(`origin must use https: or http: (got ${JSON.stringify(url.protocol)})`, 2);
  }
  if (url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new SmokeError(`origin must be a bare scheme://host[:port] URL without path, query, or credentials (got ${JSON.stringify(rawOrigin)})`, 2);
  }
  const isHttps = url.protocol === "https:";
  if (!isHttps && !allowHttp && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new SmokeError(`refusing plain HTTP origin ${url.origin}; pass --allow-http for non-loopback HTTP`, 2);
  }
  return { origin: url.origin, isHttps };
}

function headerTokens(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

/** X-Robots-Tag rules whose own name is followed by `:` and a value (so `name:` there is no crawler's name). */
const ROBOTS_VALUE_RULES = new Set(["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"]);

/**
 * The rules of an `X-Robots-Tag` value, each with the crawler it is scoped to (`null`: every crawler). A `name:` prefix
 * scopes its rule and every rule after it (`otherbot: noindex, nofollow`); `all:` scopes back to every crawler. As
 * `Headers.get` joins several header lines with `, `, a rule after a scoped one is read as scoped: that fails closed.
 */
export function robotsTagRules(value: string | null): { agent: string | null; rule: string }[] {
  const rules: { agent: string | null; rule: string }[] = [];
  let agent: string | null = null;
  for (const part of (value ?? "").split(",")) {
    const token = part.trim().toLowerCase();
    if (token === "") continue;
    const scoped = /^([^\s:]+)\s*:\s*(.*)$/.exec(token);
    if (scoped && !ROBOTS_VALUE_RULES.has(scoped[1]!)) {
      agent = scoped[1] === "all" ? null : scoped[1]!;
      if (scoped[2]) rules.push({ agent, rule: scoped[2].trim() });
    } else {
      rules.push({ agent, rule: token });
    }
  }
  return rules;
}

const isNoindexRule = (rule: string): boolean => rule === "noindex" || rule === "none";

/** Whether `X-Robots-Tag` keeps every crawler from indexing: a plain `noindex` (or `none`, or `all: noindex`). */
export function noindexForAll(value: string | null): boolean {
  return robotsTagRules(value).some((item) => item.agent === null && isNoindexRule(item.rule));
}

/** Whether `X-Robots-Tag` keeps any crawler at all from indexing (production must say this for none). */
export function noindexForAny(value: string | null): boolean {
  return robotsTagRules(value).some((item) => isNoindexRule(item.rule));
}

/** One group of a robots.txt (RFC 9309): its user agents (lowercase) and its Allow / Disallow rules. */
export interface RobotsGroup {
  agents: string[];
  rules: { allow: boolean; path: string }[];
}

/** robots.txt as RFC 9309 groups: consecutive `User-agent` lines open a group; its rules follow until the next one. */
export function robotsGroups(body: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let readingAgents = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (current === null || !readingAgents) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      readingAgents = true;
    } else if (key === "allow" || key === "disallow") {
      readingAgents = false;
      current?.rules.push({ allow: key === "allow", path: value });
    }
    // Other records (Sitemap, Content-Signal, Crawl-delay) neither open nor close a group.
  }
  return groups;
}

export interface ParsedLink {
  href: string;
  rels: string[];
  type: string | null;
}

/**
 * A `Link` header's entries (RFC 8288): `<target>` then `; name=value` parameters, values as tokens or quoted
 * strings (where `,` and `;` are text and `\` escapes). The first `rel` and `type` of an entry count.
 */
export function parseLinkHeader(header: string | null): ParsedLink[] {
  const entries: ParsedLink[] = [];
  if (!header) return entries;
  const end = header.length;
  let at = 0;
  const skipSpace = (): void => {
    while (at < end && /\s/.test(header.charAt(at))) at += 1;
  };
  while (at < end) {
    skipSpace();
    if (header.charAt(at) === ",") {
      at += 1;
      continue;
    }
    if (header.charAt(at) !== "<") {
      const next = header.indexOf(",", at);
      if (next < 0) break;
      at = next + 1;
      continue;
    }
    const close = header.indexOf(">", at);
    if (close < 0) break;
    const href = header.slice(at + 1, close).trim();
    at = close + 1;
    const params = new Map<string, string>();
    for (;;) {
      skipSpace();
      if (header.charAt(at) !== ";") break;
      at += 1;
      skipSpace();
      const name = /^[^=;,\s]*/.exec(header.slice(at))?.[0] ?? "";
      at += name.length;
      skipSpace();
      let value = "";
      if (header.charAt(at) === "=") {
        at += 1;
        skipSpace();
        if (header.charAt(at) === '"') {
          at += 1;
          while (at < end && header.charAt(at) !== '"') {
            if (header.charAt(at) === "\\" && at + 1 < end) at += 1;
            value += header.charAt(at);
            at += 1;
          }
          at += 1;
        } else {
          const token = /^[^;,\s]*/.exec(header.slice(at))?.[0] ?? "";
          value = token;
          at += token.length;
        }
      }
      const key = name.toLowerCase();
      if (key !== "" && !params.has(key)) params.set(key, value);
    }
    skipSpace();
    if (at < end && header.charAt(at) !== ",") {
      const next = header.indexOf(",", at);
      at = next < 0 ? end : next;
    }
    entries.push({
      href,
      rels: (params.get("rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean),
      type: params.has("type") ? params.get("type")!.toLowerCase() : null,
    });
  }
  return entries;
}

/** A Link target resolved against the URL of the response that carries it (RFC 8288 §3.1), or null. */
function resolveLink(href: string, base: string): string | null {
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

function checkHtmlCsp(csp: string | null, isHttps: boolean, label: string, fail: (msg: string) => void): void {
  if (!csp) {
    fail(`${label}: missing Content-Security-Policy header`);
    return;
  }
  const directives = new Map<string, string[]>();
  for (const rawDirective of csp.split(";")) {
    const trimmed = rawDirective.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const name = parts[0]?.toLowerCase();
    if (!name) continue;
    if (directives.has(name)) {
      fail(`${label}: duplicate CSP directive ${name}`);
      continue;
    }
    directives.set(name, parts.slice(1));
  }

  for (const [name, expectedTokens] of Object.entries(EXPECTED_CSP_DIRECTIVES)) {
    const actualTokens = directives.get(name);
    if (!actualTokens) {
      fail(`${label}: Content-Security-Policy missing directive ${name}`);
      continue;
    }
    const sortedActual = [...new Set(actualTokens)].sort();
    const sortedExpected = [...new Set(expectedTokens)].sort();
    if (
      actualTokens.length !== expectedTokens.length ||
      sortedActual.length !== sortedExpected.length ||
      sortedActual.some((token, index) => token !== sortedExpected[index])
    ) {
      fail(
        `${label}: Content-Security-Policy ${name} is ${JSON.stringify(actualTokens.join(" "))}, expected ${JSON.stringify(expectedTokens.join(" "))}`,
      );
    }
  }

  const hasUpgrade = directives.has("upgrade-insecure-requests");
  if (isHttps && !hasUpgrade) {
    fail(`${label}: HTTPS Content-Security-Policy must include upgrade-insecure-requests`);
  }
  if (!isHttps && hasUpgrade) {
    fail(`${label}: HTTP Content-Security-Policy must not include upgrade-insecure-requests`);
  }
}

function checkHsts(hsts: string | null, isHttps: boolean, label: string, fail: (msg: string) => void): void {
  if (isHttps) {
    if (!hsts) {
      fail(`${label}: missing Strict-Transport-Security on HTTPS`);
      return;
    }
    const tokens = hsts
      .split(";")
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.some((token) => token === "includesubdomains") || hsts.toLowerCase().includes("includesubdomains")) {
      fail(`${label}: Strict-Transport-Security must not include includeSubDomains (got ${JSON.stringify(hsts)})`);
    }
    if (!tokens.includes("max-age=31536000")) {
      fail(`${label}: Strict-Transport-Security must specify max-age=31536000 (got ${JSON.stringify(hsts)})`);
    }
    return;
  }
  if (hsts !== null) {
    fail(`${label}: unexpected Strict-Transport-Security on HTTP (got ${JSON.stringify(hsts)})`);
  }
}

function checkCommonSecurityHeaders(headers: Headers, isHttps: boolean, label: string, fail: (msg: string) => void): void {
  const nosniff = headers.get("X-Content-Type-Options");
  if ((nosniff ?? "").toLowerCase() !== "nosniff") {
    fail(`${label}: X-Content-Type-Options is ${JSON.stringify(nosniff)}, expected "nosniff"`);
  }
  const referrer = headers.get("Referrer-Policy");
  if ((referrer ?? "").toLowerCase() !== EXPECTED_REFERRER_POLICY) {
    fail(`${label}: Referrer-Policy is ${JSON.stringify(referrer)}, expected ${JSON.stringify(EXPECTED_REFERRER_POLICY)}`);
  }
  const coop = headers.get("Cross-Origin-Opener-Policy");
  if ((coop ?? "").toLowerCase() !== EXPECTED_COOP) {
    fail(`${label}: Cross-Origin-Opener-Policy is ${JSON.stringify(coop)}, expected ${JSON.stringify(EXPECTED_COOP)}`);
  }
  const permissions = headers.get("Permissions-Policy");
  if (!permissions || permissions.trim() === "") {
    fail(`${label}: missing Permissions-Policy header`);
  }
  checkHtmlCsp(headers.get("Content-Security-Policy"), isHttps, label, fail);
  checkHsts(headers.get("Strict-Transport-Security"), isHttps, label, fail);
}

/** `PII_DENY_PATTERNS`, read as scripts/check-site.ts reads it; an invalid entry is named by its number only. */
function compilePiiPatterns(raw: string | undefined): RegExp[] {
  try {
    return parsePiiPatterns(raw);
  } catch (error) {
    // parsePiiPatterns' message carries the entry's number only, never the pattern or the regex engine's words.
    throw new SmokeError(error instanceof Error ? error.message : "PII_DENY_PATTERNS is invalid", 2);
  }
}

function checkBodySafety(
  body: string,
  label: string,
  piiPatterns: readonly RegExp[],
  fail: (msg: string) => void,
): void {
  if (body.toLowerCase().includes(".msix")) {
    fail(`${label}: response body contains forbidden ".msix" reference`);
  }
  for (const [index, pattern] of piiPatterns.entries()) {
    if (body.search(pattern) >= 0) {
      fail(`${label}: response body matched PII_DENY_PATTERNS rule #${index + 1}`);
    }
  }
}

/** Where a served release fails the schema: each issue's path and code (our own refinements by message), never a value. */
function releaseProblems(error: unknown): string {
  const issues = (error as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues)) return "unreadable";
  return issues
    .slice(0, 5)
    .map((issue: { path?: unknown; code?: unknown; message?: unknown }) => {
      const path = Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.code === "custom" ? String(issue.message) : String(issue.code)}`;
    })
    .join("; ");
}

function firstDiffOffset(a: Buffer, b: Buffer): number {
  const min = Math.min(a.length, b.length);
  for (let i = 0; i < min; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return min;
}

/** A response with its whole body, read inside the retry. */
interface Fetched {
  response: Response;
  body: Buffer;
}

async function fetchWithRetry(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  retries: number,
  retryDelayMs: number,
  timeoutMs: number,
): Promise<Fetched> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0 && retryDelayMs > 0) await delay(retryDelayMs);
    try {
      const response = await fetchImpl(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 500 && response.status < 600 && attempt < retries) {
        await response.body?.cancel();
        lastError = new Error(`HTTP ${response.status}`);
        continue;
      }
      // Read here, under the same timeout: a body that breaks off mid-stream is retried like a failed request. Any
      // status other than 5xx (a 4xx included) is the answer, returned with its body and never retried.
      const body = Buffer.from(await response.arrayBuffer());
      return { response, body };
    } catch (error) {
      lastError = error;
      if (attempt >= retries) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function assertStatus(response: Response, expected: number, label: string, fail: (msg: string) => void): boolean {
  if (response.status === expected) return true;
  const location = response.headers.get("Location");
  const detail = location ? ` (Location: ${location})` : "";
  fail(`${label}: expected HTTP ${expected}, got ${response.status}${detail}`);
  return false;
}

/** Runs all live smoke checks against `options.origin`, rejecting with `SmokeError` if any check fails. */
export async function runSmoke(options: SmokeOptions): Promise<SmokeReport> {
  const { origin, isHttps } = normalizeOrigin(options.origin, options.allowHttp ?? false);
  const staging = options.staging ?? false;
  const retries = options.retries ?? 0;
  if (!Number.isInteger(retries) || retries < 0) {
    throw new SmokeError(`retries must be a non-negative integer (got ${JSON.stringify(options.retries)})`, 2);
  }
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const publicDir = options.publicDir ?? DEFAULT_PUBLIC_DIR;
  const releaseFile = options.releaseFile ?? DEFAULT_RELEASE_FILE;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const log = options.log ?? (() => {});
  const piiPatterns = compilePiiPatterns(options.piiDenyPatterns);

  let expectedInstallSh: Buffer;
  let expectedInstallPs1: Buffer;
  try {
    expectedInstallSh = await readFile(join(publicDir, "install.sh"));
    expectedInstallPs1 = await readFile(join(publicDir, "install.ps1"));
  } catch (error) {
    throw new SmokeError(`cannot read local installers from ${publicDir}: ${messageOf(error)}`, 2);
  }
  let pinned: Release;
  try {
    pinned = parseRelease(JSON.parse(await readFile(releaseFile, "utf8")));
  } catch (error) {
    throw new SmokeError(`cannot read the pinned release ${releaseFile}: ${messageOf(error).replace(/\s+/g, " ").slice(0, 300)}`, 2);
  }
  /** Where a page's markdown alternate points: the Worker names staging's own twin, production's everywhere else. */
  const alternateOrigin = staging ? origin : SITE_ORIGIN;

  const failures: string[] = [];
  const checks: SmokeCheckRecord[] = [];
  const fail = (message: string) => {
    failures.push(message);
  };

  const decoder = new TextDecoder();

  /** One request, retried on network errors and 5xx, with its body read whole; null (and a failure) if it never came. */
  async function send(
    label: string,
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<{ response: Response; url: string; bytes: Buffer; text: string } | null> {
    const url = new URL(path, origin).toString();
    let fetched: Fetched;
    try {
      fetched = await fetchWithRetry(fetchImpl, url, { method, headers }, retries, retryDelayMs, timeoutMs);
    } catch (error) {
      fail(`${label}: request failed (${messageOf(error)})`);
      return null;
    }
    const { response, body } = fetched;
    checks.push({ label, method, url, status: response.status });
    if (staging && !noindexForAll(response.headers.get("X-Robots-Tag"))) {
      fail(
        `${label}: staging response must carry X-Robots-Tag with a "noindex" for every crawler, not one named crawler (got ${JSON.stringify(response.headers.get("X-Robots-Tag"))})`,
      );
    }
    return { response, url, bytes: body, text: decoder.decode(body) };
  }

  // 1. Canonical HTML pages.
  for (const path of PAGE_PATHS) {
    const label = `GET ${path} (HTML)`;
    const sent = await send(label, "GET", path);
    if (!sent) continue;
    const { response, text: body } = sent;
    if (!assertStatus(response, 200, label, fail)) continue;

    const contentType = response.headers.get("Content-Type") ?? "";
    if (!contentType.toLowerCase().startsWith("text/html")) {
      fail(`${label}: Content-Type is ${JSON.stringify(contentType)}, expected text/html`);
    }
    if (!headerTokens(response.headers.get("Vary")).includes("accept")) {
      fail(`${label}: Vary header must include Accept (got ${JSON.stringify(response.headers.get("Vary"))})`);
    }
    const expectedTwin = new URL(twinPath(path), alternateOrigin).href;
    const alternates = parseLinkHeader(response.headers.get("Link")).filter((entry) => entry.rels.includes("alternate") && entry.type === "text/markdown");
    if (alternates.length === 0 || alternates.some((entry) => resolveLink(entry.href, sent.url) !== expectedTwin)) {
      fail(`${label}: Link header must contain rel="alternate" type="text/markdown" for exactly ${expectedTwin} (got ${JSON.stringify(response.headers.get("Link"))})`);
    }
    checkCommonSecurityHeaders(response.headers, isHttps, label, fail);
    if (!staging && noindexForAny(response.headers.get("X-Robots-Tag"))) {
      fail(`${label}: production page must not carry noindex (${JSON.stringify(response.headers.get("X-Robots-Tag"))})`);
    }
    if (body.trim() === "") {
      fail(`${label}: HTML body is empty`);
    }
    checkBodySafety(body, label, piiPatterns, fail);
    log(`ok ${label}`);
  }

  // 2. Canonical Markdown twins via Accept: text/markdown.
  for (const path of PAGE_PATHS) {
    const label = `GET ${path} (Accept: text/markdown)`;
    const sent = await send(label, "GET", path, { Accept: "text/markdown" });
    if (!sent) continue;
    const { response, text: body } = sent;
    if (!assertStatus(response, 200, label, fail)) continue;

    const contentType = (response.headers.get("Content-Type") ?? "").trim();
    if (!/^text\/markdown\s*;\s*charset=utf-8$/i.test(contentType)) {
      fail(`${label}: Content-Type is ${JSON.stringify(contentType)}, expected "text/markdown; charset=utf-8"`);
    }
    if (!headerTokens(response.headers.get("Vary")).includes("accept")) {
      fail(`${label}: Vary header must include Accept (got ${JSON.stringify(response.headers.get("Vary"))})`);
    }
    // A twin's canonical is always the production page, whichever origin served it.
    const expectedCanonical = canonicalUrl(path);
    const canonicals = parseLinkHeader(response.headers.get("Link")).filter((entry) => entry.rels.includes("canonical"));
    if (canonicals.length === 0 || canonicals.some((entry) => resolveLink(entry.href, sent.url) !== expectedCanonical)) {
      fail(`${label}: Link header must contain rel="canonical" for exactly ${expectedCanonical} (got ${JSON.stringify(response.headers.get("Link"))})`);
    }
    if ((response.headers.get("X-Content-Type-Options") ?? "").toLowerCase() !== "nosniff") {
      fail(`${label}: X-Content-Type-Options must be nosniff`);
    }
    if (!staging && noindexForAny(response.headers.get("X-Robots-Tag"))) {
      fail(`${label}: production markdown twin must not carry noindex`);
    }
    if (body.trim() === "") {
      fail(`${label}: markdown twin body is empty`);
    }
    checkBodySafety(body, label, piiPatterns, fail);
    log(`ok ${label}`);
  }

  // 3. Non-canonical redirects.
  for (const sample of REDIRECT_SAMPLES) {
    const label = `GET ${sample.from} (redirect)`;
    const sent = await send(label, "GET", sample.from);
    if (!sent) continue;
    const { response } = sent;
    if (!assertStatus(response, 301, label, fail)) continue;

    const location = response.headers.get("Location");
    if (!location) {
      fail(`${label}: missing Location header`);
      continue;
    }
    let resolved: URL | null = null;
    try {
      resolved = new URL(location, origin);
    } catch {
      fail(`${label}: invalid Location header ${JSON.stringify(location)}`);
    }
    if (resolved) {
      if (resolved.origin !== origin) {
        fail(`${label}: Location ${JSON.stringify(location)} points off-origin (${resolved.origin} !== ${origin})`);
      }
      if (resolved.pathname !== sample.to || !location.endsWith(sample.to)) {
        fail(`${label}: Location ${JSON.stringify(location)} does not end with ${JSON.stringify(sample.to)}`);
      }
    }
    log(`ok ${label}`);
  }

  // 4. Method guard (POST / -> 405).
  {
    const label = "POST / (method guard)";
    const response = (await send(label, "POST", "/"))?.response;
    if (response) {
      if (assertStatus(response, 405, label, fail)) {
        const allow = (response.headers.get("Allow") ?? "")
          .split(",")
          .map((token) => token.trim().toUpperCase())
          .filter(Boolean);
        if (!allow.includes("GET") || !allow.includes("HEAD")) {
          fail(`${label}: Allow header must contain GET and HEAD (got ${JSON.stringify(response.headers.get("Allow"))})`);
        } else {
          log(`ok ${label}`);
        }
      }
    }
  }

  // 5. Missing page (404).
  {
    const label = `GET ${MISSING_SAMPLE_PATH} (404)`;
    const sent = await send(label, "GET", MISSING_SAMPLE_PATH);
    if (sent) {
      const { response, text: body } = sent;
      if (assertStatus(response, 404, label, fail)) {
        checkBodySafety(body, label, piiPatterns, fail);
        log(`ok ${label}`);
      }
    }
  }

  // 6. Retired CF3 paths (410 + noindex).
  for (const path of RETIRED_SAMPLE_PATHS) {
    const label = `GET ${path} (retired 410)`;
    const response = (await send(label, "GET", path))?.response;
    if (!response) continue;
    if (!assertStatus(response, 410, label, fail)) continue;
    if (!noindexForAll(response.headers.get("X-Robots-Tag"))) {
      fail(`${label}: 410 response must carry X-Robots-Tag containing "noindex" (got ${JSON.stringify(response.headers.get("X-Robots-Tag"))})`);
    }
    log(`ok ${label}`);
  }

  // 7. Install scripts (/install.sh and /install.ps1) byte-equal to public/.
  const installers: readonly { path: string; expected: Buffer }[] = [
    { path: "/install.sh", expected: expectedInstallSh },
    { path: "/install.ps1", expected: expectedInstallPs1 },
  ];
  for (const item of installers) {
    const label = `GET ${item.path}`;
    const sent = await send(label, "GET", item.path);
    if (!sent) continue;
    const { response, bytes: actual } = sent;
    if (!assertStatus(response, 200, label, fail)) continue;

    const contentType = response.headers.get("Content-Type") ?? "";
    if (!/^text\/plain\b/i.test(contentType) || !/\bcharset=utf-8\b/i.test(contentType)) {
      fail(`${label}: Content-Type is ${JSON.stringify(contentType)}, expected text/plain with charset=utf-8`);
    }
    if ((response.headers.get("X-Content-Type-Options") ?? "").toLowerCase() !== "nosniff") {
      fail(`${label}: X-Content-Type-Options must be nosniff (got ${JSON.stringify(response.headers.get("X-Content-Type-Options"))})`);
    }
    if (!staging && noindexForAny(response.headers.get("X-Robots-Tag"))) {
      fail(`${label}: production installer must not carry noindex`);
    }
    if (Buffer.compare(actual, item.expected) !== 0) {
      const diffAt = firstDiffOffset(actual, item.expected);
      fail(
        `${label}: body is not byte-equal to ${join(publicDir, item.path.slice(1))} (actual ${actual.length} bytes, expected ${item.expected.length} bytes, first diff at byte ${diffAt})`,
      );
    }
    log(`ok ${label}`);
  }

  // 8a. /llms.txt.
  {
    const label = "GET /llms.txt";
    const sent = await send(label, "GET", "/llms.txt");
    if (sent) {
      const { response, text: body } = sent;
      if (assertStatus(response, 200, label, fail)) {
        const contentType = response.headers.get("Content-Type") ?? "";
        if (!contentType.toLowerCase().startsWith("text/plain")) {
          fail(`${label}: Content-Type is ${JSON.stringify(contentType)}, expected text/plain`);
        }
        if ((response.headers.get("X-Content-Type-Options") ?? "").toLowerCase() !== "nosniff") {
          fail(`${label}: X-Content-Type-Options must be nosniff`);
        }
        if (!staging && noindexForAny(response.headers.get("X-Robots-Tag"))) {
          fail(`${label}: production /llms.txt must not carry noindex`);
        }
        if (body.trim() === "") {
          fail(`${label}: body is empty`);
        }
        checkBodySafety(body, label, piiPatterns, fail);
        log(`ok ${label}`);
      }
    }
  }

  // 8b. /release.json.
  {
    const label = "GET /release.json";
    const sent = await send(label, "GET", "/release.json");
    if (sent) {
      const { response, text: body } = sent;
      if (assertStatus(response, 200, label, fail)) {
        const contentType = response.headers.get("Content-Type") ?? "";
        if (!contentType.toLowerCase().startsWith("application/json")) {
          fail(`${label}: Content-Type is ${JSON.stringify(contentType)}, expected application/json`);
        }
        if ((response.headers.get("X-Content-Type-Options") ?? "").toLowerCase() !== "nosniff") {
          fail(`${label}: X-Content-Type-Options must be nosniff`);
        }
        if (!staging && noindexForAny(response.headers.get("X-Robots-Tag"))) {
          fail(`${label}: production /release.json must not carry noindex`);
        }
        let parsed: unknown;
        let json = true;
        try {
          parsed = JSON.parse(body);
        } catch {
          // Not the parser's message: it quotes the body, and smoke output never echoes a served body.
          fail(`${label}: invalid JSON (${body.length} characters)`);
          json = false;
        }
        if (json) {
          // A valid release (parseRelease refuses null, a wrong shape and any .msix), and the one this deploy pinned.
          let live: Release | null = null;
          try {
            live = parseRelease(parsed);
          } catch (error) {
            fail(`${label}: not a valid release (${releaseProblems(error)})`);
          }
          if (live) {
            for (const key of RELEASE_IDENTITY) {
              if (live[key] !== pinned[key]) {
                fail(`${label}: ${key} is ${JSON.stringify(live[key])}, expected ${JSON.stringify(pinned[key])} (the pinned ${releaseFile})`);
              }
            }
          }
        }
        checkBodySafety(body, label, piiPatterns, fail);
        log(`ok ${label}`);
      }
    }
  }

  // 10. /robots.txt (staging vs production).
  {
    const label = "GET /robots.txt";
    const sent = await send(label, "GET", "/robots.txt");
    if (sent) {
      const { response, text: body } = sent;
      if (assertStatus(response, 200, label, fail)) {
        const disallowsAll = /^\s*Disallow:\s*\/\s*(?:#.*)?$/im.test(body);
        if (staging) {
          // What every crawler reads: the rules of the `User-agent: *` group(s) (RFC 9309 merges them).
          const everyone = robotsGroups(body).filter((group) => group.agents.includes("*")).flatMap((group) => group.rules);
          if (!everyone.some((rule) => !rule.allow && (rule.path === "/" || rule.path === "/*"))) {
            fail(`${label}: staging /robots.txt must contain "Disallow: /" in its "User-agent: *" group`);
          }
          // Under longest match, any Allow there opens that path again.
          for (const rule of everyone.filter((item) => item.allow && item.path !== "")) {
            fail(`${label}: staging /robots.txt must not Allow anything for "User-agent: *" (found "Allow: ${rule.path}")`);
          }
        } else {
          if (!/^\s*Sitemap:\s*\S+/im.test(body)) {
            fail(`${label}: production /robots.txt must contain "Sitemap:"`);
          }
          if (disallowsAll) {
            fail(`${label}: production /robots.txt must not contain "Disallow: /"`);
          }
          if (noindexForAny(response.headers.get("X-Robots-Tag"))) {
            fail(`${label}: production /robots.txt must not carry noindex`);
          }
        }
        checkBodySafety(body, label, piiPatterns, fail);
        log(`ok ${label}`);
      }
    }
  }

  if (failures.length > 0) {
    throw new SmokeError(failures);
  }
  return { origin, staging, checks };
}

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------

const USAGE = `usage: node scripts/smoke-live.ts <origin> [--staging] [--allow-http] [--public-dir <dir>] [--release-file <file>] [--retries <n>]

  <origin>              Target origin (https://..., or http:// on loopback / with --allow-http)
  --staging             Assert an unscoped X-Robots-Tag: noindex on every response and Disallow: / for User-agent: *
  --allow-http          Allow non-loopback http:// origins
  --public-dir <dir>    Directory holding reference install.sh and install.ps1 (default: public/)
  --release-file <file> The release /release.json must serve (default: src/data/release.json)
  --retries <n>         Retries on transient network/5xx errors and broken bodies (default: 3)`;

export function parseArgs(args: readonly string[]): CliOptions {
  let origin: string | undefined;
  let staging = false;
  let allowHttp = false;
  let publicDir: string | undefined;
  let releaseFile: string | undefined;
  let retries = 3;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--staging") {
      staging = true;
    } else if (arg === "--allow-http") {
      allowHttp = true;
    } else if (arg === "--public-dir") {
      const next = args[++i];
      if (next === undefined) throw new SmokeError(`--public-dir requires a value\n${USAGE}`, 2);
      publicDir = next;
    } else if (arg === "--release-file") {
      const next = args[++i];
      if (next === undefined) throw new SmokeError(`--release-file requires a value\n${USAGE}`, 2);
      releaseFile = next;
    } else if (arg === "--retries") {
      const next = args[++i];
      if (next === undefined || !/^\d+$/.test(next)) {
        throw new SmokeError(`--retries requires a non-negative integer (got ${JSON.stringify(next ?? null)})\n${USAGE}`, 2);
      }
      retries = Number(next);
    } else if (arg.startsWith("-")) {
      throw new SmokeError(`unknown option ${JSON.stringify(arg)}\n${USAGE}`, 2);
    } else if (origin === undefined) {
      origin = arg;
    } else {
      throw new SmokeError(`unexpected argument ${JSON.stringify(arg)}\n${USAGE}`, 2);
    }
  }

  const files = { ...(publicDir === undefined ? {} : { publicDir }), ...(releaseFile === undefined ? {} : { releaseFile }) };
  if (help) {
    return { origin: origin ?? "", staging, allowHttp, ...files, retries, help: true };
  }
  if (origin === undefined) {
    throw new SmokeError(`missing <origin>\n${USAGE}`, 2);
  }
  normalizeOrigin(origin, allowHttp);
  return { origin, staging, allowHttp, ...files, retries, help: false };
}

async function main(): Promise<number> {
  try {
    const cli = parseArgs(process.argv.slice(2));
    if (cli.help) {
      console.log(USAGE);
      return 0;
    }
    const report = await runSmoke({
      origin: cli.origin,
      staging: cli.staging,
      allowHttp: cli.allowHttp,
      ...(cli.publicDir === undefined ? {} : { publicDir: cli.publicDir }),
      ...(cli.releaseFile === undefined ? {} : { releaseFile: cli.releaseFile }),
      retries: cli.retries,
      ...(process.env.PII_DENY_PATTERNS === undefined ? {} : { piiDenyPatterns: process.env.PII_DENY_PATTERNS }),
      log: (message) => console.log(message),
    });
    console.log(`smoke-live: passed ${report.checks.length} checks on ${report.origin}${report.staging ? " (staging)" : ""}`);
    return 0;
  } catch (error) {
    if (error instanceof SmokeError) {
      console.error(`smoke-live: ${error.message}`);
      return error.exitCode;
    }
    console.error(`smoke-live: unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  if (self === entry) return true;
  try {
    return realpathSync(self) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = await main();
}

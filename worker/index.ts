// The site's Worker (SPEC §5.2–5.3): a pure lookup in the built files (env.ASSETS), with no network call of its own and
// no HTML written here. Production runs it only for the page paths and the retired ConsensFlow 3 paths
// (wrangler.jsonc `run_worker_first`); every other file is served by Cloudflare directly with the headers of
// public/_headers. Staging runs it first for everything, so it can mark every response `noindex`.
//
// Order: non-GET/HEAD → 405; retired CF3 path → 410; staging robots.txt → `Disallow: /`; `/privacy` and `*/index.html`
// → 301 to the canonical page; `*/index.html.md` → the markdown twin; a page → its HTML or (Accept) its twin, with
// `Vary: Accept`; anything else → the file, or the 404 page with status 404.
import type { ExportedHandler, Fetcher, Request as WorkerRequest, Response as WorkerResponse } from "@cloudflare/workers-types";
import { CONTENT_SIGNAL, MARKDOWN_TYPE, prefersMarkdown } from "../src/core/agents.ts";
import { PAGE_CACHE, RETIRED_CACHE, TWIN_CACHE } from "../src/core/cache-control.ts";
import { isPagePath, isRetiredPath, PAGE_PATHS, pageLinkHeader, pageOfTwin, SITE_ORIGIN, twinLinkHeader, twinPath, type PagePath } from "../src/core/product-agents.ts";

export interface Env {
  ASSETS: Fetcher;
  SITE_ENV?: string;
}

// Only functions are exported from this module: workerd takes every named export of a Worker's main module for an
// entrypoint and refuses to start on a string ("Incorrect type for map entry").

/** §5.3, verbatim; `upgrade-insecure-requests` is added only over https. */
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src 'self'; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** §5.3: a year, on https only, and never `includeSubDomains` (other ngvoicu.dev hosts are not ours to pin). */
const STRICT_TRANSPORT_SECURITY = "max-age=31536000";
const REFERRER_POLICY = "strict-origin-when-cross-origin";
const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), browsing-topics=()";
const NOINDEX = "noindex, nofollow";
const TEXT_TYPE = "text/plain; charset=utf-8";
/** What staging answers at /robots.txt: nothing may be crawled. */
const STAGING_ROBOTS = "User-agent: *\nDisallow: /\n";

/**
 * The non-canonical addresses of the pages and where each goes (301): `/privacy` → `/privacy/`, `/index.html` → `/`,
 * `/compare/index.html` → `/compare/`. Only these exact paths redirect, so a path such as `//evil.com/index.html` never
 * becomes an off-site Location.
 */
const REDIRECTS: ReadonlyMap<string, PagePath> = new Map(
  PAGE_PATHS.flatMap((page): [string, PagePath][] => [[`${page}index.html`, page], ...(page === "/" ? [] : [[page.slice(0, -1), page] as [string, PagePath]])]),
);

/**
 * The file layer. @cloudflare/workers-types and the TypeScript/Node libs declare the same runtime Request and Response
 * twice, with declarations that do not match; this file and its tests use the global ones, and this is where they meet.
 */
function fromAssets(env: Env, request: Request): Promise<Response> {
  return env.ASSETS.fetch(request as unknown as WorkerRequest) as unknown as Promise<Response>;
}

/** The statuses whose response may carry no body. */
const NULL_BODY = new Set([101, 204, 205, 304]);

interface Context {
  url: URL;
  head: boolean;
  isHttps: boolean;
  isStaging: boolean;
}

/** Every response's own headers: `nosniff`, the content signals, and on staging `noindex`. Other headers stay as they are. */
export function applyBaseHeaders(headers: Headers, isStaging = false): Headers {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Signal", CONTENT_SIGNAL);
  if (isStaging) headers.set("X-Robots-Tag", NOINDEX);
  return headers;
}

/** An HTML response's security headers (SPEC §5.3): HSTS and `upgrade-insecure-requests` only over https. */
export function applyHtmlSecurityHeaders(headers: Headers, isHttps: boolean): Headers {
  if (isHttps) headers.set("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY);
  else headers.delete("Strict-Transport-Security");
  headers.set("Content-Security-Policy", isHttps ? `${CONTENT_SECURITY_POLICY}; upgrade-insecure-requests` : CONTENT_SECURITY_POLICY);
  headers.set("Referrer-Policy", REFERRER_POLICY);
  headers.set("Permissions-Policy", PERMISSIONS_POLICY);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  return headers;
}

/** Adds a token to `Vary` unless it is already there (any case), keeping what the file layer put in it. */
function addVary(headers: Headers, token: string): void {
  const current = (headers.get("Vary") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (current.some((item) => item === "*" || item.toLowerCase() === token.toLowerCase())) return;
  headers.set("Vary", [...current, token].join(", "));
}

function isHtml(headers: Headers): boolean {
  return (headers.get("Content-Type") ?? "").toLowerCase().startsWith("text/html");
}

/** A response the Worker writes itself (405, 410, 301, staging robots.txt): no body to a HEAD request. */
function synthetic(ctx: Context, status: number, body: string | null, extra: Record<string, string>): Response {
  const headers = applyBaseHeaders(new Headers(extra), ctx.isStaging);
  if (body !== null && !headers.has("Content-Type")) headers.set("Content-Type", TEXT_TYPE);
  return new Response(ctx.head ? null : body, { status, headers });
}

/** A file's response passed on with new headers: its headers copied (the file layer's are immutable), its status kept. */
function passOn(ctx: Context, file: Response, headers: Headers): Response {
  const body = ctx.head || NULL_BODY.has(file.status) ? null : file.body;
  return new Response(body, { status: file.status, statusText: file.statusText, headers });
}

/**
 * A built file by its own path, with the request's method and headers (so `If-None-Match` still gets a 304) but not
 * its address or query. env.ASSETS reads the file layer directly: the Worker is never asked again.
 */
function asset(env: Env, ctx: Context, request: Request, path: string): Promise<Response> {
  return fromAssets(env, new Request(new URL(path, ctx.url.origin), { method: ctx.head ? "HEAD" : "GET", headers: request.headers }));
}

/** Whether the file layer has the file (a 304 means the client already has it). */
function found(file: Response): boolean {
  return file.status === 200 || file.status === 304;
}

/** A markdown twin's response: its type, the page it mirrors as `rel="canonical"`, and the page's lifetime. */
function twinResponse(ctx: Context, file: Response, page: PagePath, negotiated: boolean): Response {
  const headers = applyBaseHeaders(new Headers(file.headers), ctx.isStaging);
  headers.set("Content-Type", MARKDOWN_TYPE);
  headers.set("Link", twinLinkHeader(page));
  headers.set("Cache-Control", TWIN_CACHE);
  if (negotiated) addVary(headers, "Accept");
  return passOn(ctx, file, headers);
}

/** A page's HTML: `Link` to its twin and llms.txt, the page's lifetime, and every §5.3 header. */
function pageResponse(ctx: Context, file: Response, page: PagePath): Response {
  const headers = applyHtmlSecurityHeaders(applyBaseHeaders(new Headers(file.headers), ctx.isStaging), ctx.isHttps);
  // Staging names its own twin (product-agents.ts `pageLinkHeader`); a twin's canonical is always production's.
  headers.set("Link", pageLinkHeader(page, ctx.isStaging ? ctx.url.origin : SITE_ORIGIN));
  headers.set("Cache-Control", PAGE_CACHE);
  addVary(headers, "Accept");
  return passOn(ctx, file, headers);
}

/** Any other file, the 404 page included (status kept): base headers, and §5.3 when it is HTML. */
function fileResponse(ctx: Context, file: Response, negotiated = false): Response {
  const headers = applyBaseHeaders(new Headers(file.headers), ctx.isStaging);
  if (isHtml(headers)) applyHtmlSecurityHeaders(headers, ctx.isHttps);
  if (negotiated) addVary(headers, "Accept");
  return passOn(ctx, file, headers);
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const ctx: Context = { url, head: request.method === "HEAD", isHttps: url.protocol === "https:", isStaging: env.SITE_ENV === "staging" };
  const path = url.pathname;

  // 1. Only reading is allowed, at every address.
  if (request.method !== "GET" && request.method !== "HEAD") {
    return synthetic(ctx, 405, "Method Not Allowed.\n", { Allow: "GET, HEAD", "Cache-Control": "no-store" });
  }

  // 2. The retired ConsensFlow 3 site: gone, not missing.
  if (isRetiredPath(path)) {
    return synthetic(ctx, 410, "Gone.\n", { "Content-Type": TEXT_TYPE, "Cache-Control": RETIRED_CACHE, "X-Robots-Tag": NOINDEX });
  }

  // 3. Staging is never crawled.
  if (ctx.isStaging && path === "/robots.txt") {
    return synthetic(ctx, 200, STAGING_ROBOTS, { "Content-Type": TEXT_TYPE, "Cache-Control": "no-store" });
  }

  // 4. One address per page, query kept; the Location is always this origin.
  const target = REDIRECTS.get(path);
  if (target !== undefined) {
    const location = new URL(target, url.origin);
    location.search = url.search;
    return synthetic(ctx, 301, null, { Location: location.toString() });
  }

  // 5. A page's markdown twin by its own address. A missing twin is the file layer's own answer (the 404 page), passed
  // on as it is: asking again would fetch the same 404 a second time and leave this one's body unread.
  const twinOf = pageOfTwin(path);
  if (twinOf !== null) {
    const file = await asset(env, ctx, request, twinPath(twinOf));
    return found(file) ? twinResponse(ctx, file, twinOf, false) : fileResponse(ctx, file);
  }

  // 6. A page: its twin when Accept prefers markdown (the HTML if the twin is missing), else its HTML.
  if (isPagePath(path)) {
    if (prefersMarkdown(request.headers.get("Accept"))) {
      const twin = await asset(env, ctx, request, twinPath(path));
      if (found(twin)) return twinResponse(ctx, twin, path, true);
      // The twin's 404 is not passed on: release its body before asking for the HTML.
      await twin.body?.cancel();
    }
    const file = await asset(env, ctx, request, path);
    if (found(file)) return pageResponse(ctx, file, path);
    return fileResponse(ctx, file, true);
  }

  // 7. Any other file, or the 404 page with status 404 (`not_found_handling: "404-page"`).
  return fileResponse(ctx, await fromAssets(env, request));
}

// handleRequest over the Workers runtime's own Request and Response declarations (the same objects; see fromAssets).
export default {
  fetch: (request, env) => handleRequest(request as unknown as Request, env) as unknown as Promise<WorkerResponse>,
} satisfies ExportedHandler<Env>;

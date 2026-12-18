// worker/index.ts (SPEC §5.2–5.3) over a fake file layer, plus the edge configuration it relies on: wrangler.jsonc
// (which paths reach the Worker in production) and public/_headers (what the other files are served with).
import { readFileSync } from "node:fs";
import type { Fetcher } from "@cloudflare/workers-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTENT_SIGNAL, MARKDOWN_TYPE } from "../src/core/agents.ts";
import { IMMUTABLE_CACHE, INSTALL_SCRIPT_CACHE, PAGE_CACHE, RETIRED_CACHE, TWIN_CACHE } from "../src/core/cache-control.ts";
import { GUIDE_PATHS, isRetiredPath, PAGE_PATHS, SITE_ORIGIN } from "../src/core/product-agents.ts";
import * as workerModule from "../worker/index.ts";
import worker, { handleRequest, type Env } from "../worker/index.ts";

const PROD = SITE_ORIGIN;
const LOCAL = "http://localhost:8791";
/** Production Workers Assets returns bare `text/html`; the Worker adds `charset=utf-8`. */
const ASSET_HTML_TYPE = "text/html";
const HTML_TYPE = "text/html; charset=utf-8";
const NOT_FOUND_BODY = "<!doctype html><title>Not found</title>";
/** SPEC §5.3, verbatim. */
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src 'self'; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CSP_HTTPS = `${CONTENT_SECURITY_POLICY}; upgrade-insecure-requests`;

interface FakeFile {
  body: string;
  type: string;
}

const page = (name: string): FakeFile => ({ body: `<!doctype html><title>${name}</title><main>${name}</main>`, type: ASSET_HTML_TYPE });
const twin = (name: string): FakeFile => ({ body: `---\ntitle: ${name}\n---\n\n# ${name}\n`, type: "text/markdown" });

/** The built site as the file layer sees it, by the path env.ASSETS is asked for. */
const SITE: Record<string, FakeFile> = {
  ...Object.fromEntries(GUIDE_PATHS.flatMap((path) => [[path, page(path)], [`${path}index.html.md`, twin(path)]])),
  "/": page("home"),
  "/privacy/": page("privacy"),
  "/code-signing/": page("code-signing"),
  "/compare/": page("compare"),
  "/index.html.md": twin("home"),
  "/privacy/index.html.md": twin("privacy"),
  "/code-signing/index.html.md": twin("code-signing"),
  "/compare/index.html.md": twin("compare"),
  "/robots.txt": { body: "User-agent: *\nAllow: /\n", type: "text/plain" },
  "/llms.txt": { body: "# ConsensFlow 4\n", type: "text/plain" },
  "/_astro/site.css": { body: "body{}", type: "text/css" },
  "/install.sh": { body: "#!/bin/sh\n", type: "application/x-sh" },
};

/** Headers that throw on any change, as the file layer's are: the Worker must copy them. */
class ImmutableHeaders extends Headers {
  override set(): never {
    throw new TypeError("immutable headers");
  }
  override append(): never {
    throw new TypeError("immutable headers");
  }
  override delete(): never {
    throw new TypeError("immutable headers");
  }
}

function frozen(body: BodyInit | null, status: number, headers: Record<string, string>): Response {
  const response = new Response(body, { status });
  Object.defineProperty(response, "headers", { value: new ImmutableHeaders(headers) });
  return response;
}

/**
 * A fake env.ASSETS: a file by its path (ETag, `Vary: Accept-Encoding`, 304 on a matching If-None-Match), else the 404
 * page with status 404 (`not_found_handling: "404-page"`). It records every request it is asked.
 */
function fakeEnv(files: Record<string, FakeFile> = SITE) {
  const asked: Request[] = [];
  const fetcher = {
    async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
      const request = new Request(input, init);
      asked.push(request);
      const head = request.method === "HEAD";
      const path = new URL(request.url).pathname;
      const file = files[path];
      if (!file) return frozen(head ? null : NOT_FOUND_BODY, 404, { "Content-Type": ASSET_HTML_TYPE });
      const etag = `"${path}"`;
      const headers = { "Content-Type": file.type, ETag: etag, Vary: "Accept-Encoding" };
      if (request.headers.get("If-None-Match") === etag) return frozen(null, 304, headers);
      return frozen(head ? null : file.body, 200, headers);
    },
  };
  const env: Env = { ASSETS: fetcher as unknown as Fetcher };
  return { env, asked };
}

async function call(url: string, init: RequestInit = {}, files?: Record<string, FakeFile>) {
  const { env, asked } = fakeEnv(files);
  const response = await handleRequest(new Request(url, init), env);
  return { response, asked, body: await response.text() };
}

const accept = (value: string): RequestInit => ({ headers: { Accept: value } });

function expectHtmlSecurity(headers: Headers, https: boolean): void {
  expect(headers.get("Content-Security-Policy")).toBe(https ? CSP_HTTPS : CONTENT_SECURITY_POLICY);
  expect(headers.get("Strict-Transport-Security")).toBe(https ? "max-age=31536000" : null);
  expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  expect(headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=(), browsing-topics=()");
  expect(headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
}

function expectBase(headers: Headers): void {
  expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(headers.get("Content-Signal")).toBe(CONTENT_SIGNAL);
}

// The Worker is a pure lookup: it never reaches the network itself.
let networkFetch: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  networkFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("the Worker must not fetch"));
});
afterEach(() => {
  expect(networkFetch).not.toHaveBeenCalled();
  networkFetch.mockRestore();
});

describe("content negotiation on a page (prefersMarkdown through handleRequest)", () => {
  it.each([
    ["missing", undefined],
    ["a browser's", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"],
    ["*/*", "*/*"],
    ["text/markdown;q=0", "text/markdown;q=0"],
    ["text/html, text/markdown;q=0.5", "text/html, text/markdown;q=0.5"],
  ])("Accept %s → HTML", async (_name, value) => {
    const { response, body } = await call(`${PROD}/`, value === undefined ? {} : accept(value));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(HTML_TYPE);
    expect(body).toContain("<main>home</main>");
    expect(response.headers.get("Vary")).toContain("Accept");
    expect(response.headers.get("Link")).toContain('rel="alternate"');
  });

  it.each([
    ["text/markdown"],
    ["text/markdown, text/html;q=0.9"],
    ["text/markdown, text/html"],
    ["text/html, text/markdown"],
  ])("Accept %s → markdown", async (value) => {
    const { response, body, asked } = await call(`${PROD}/compare/`, accept(value));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(MARKDOWN_TYPE);
    expect(body).toBe(SITE["/compare/index.html.md"]?.body);
    expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
    expect(response.headers.get("Link")).toBe(`<${PROD}/compare/>; rel="canonical"`);
    expect(response.headers.get("Cache-Control")).toBe(TWIN_CACHE);
    expect(response.headers.get("Content-Security-Policy")).toBeNull();
    expectBase(response.headers);
    expect(asked.map((request) => new URL(request.url).pathname)).toEqual(["/compare/index.html.md"]);
  });

  it("serves the HTML, still varying on Accept, when the page's twin is missing", async () => {
    const files = { ...SITE };
    delete files["/privacy/index.html.md"];
    const { response, body } = await call(`${PROD}/privacy/`, accept("text/markdown"), files);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(HTML_TYPE);
    expect(body).toContain("<main>privacy</main>");
    expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
    expectHtmlSecurity(response.headers, true);
  });
});

describe("routing order", () => {
  it.each([
    ["POST", "/"],
    ["PUT", "/privacy/"],
    ["DELETE", "/compare/"],
    ["POST", "/status"],
    ["PUT", "/tools/foo"],
    ["DELETE", "/index.html"],
    ["POST", "/index.html.md"],
    ["PATCH", "/install.sh"],
    ["OPTIONS", "/missing"],
  ])("%s %s → 405 before anything else", async (method, path) => {
    const { response, body, asked } = await call(`${PROD}${path}`, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
    expectBase(response.headers);
    expect(body).toBe("Method Not Allowed.\n");
    expect(asked).toEqual([]);
  });

  it.each(["/status", "/status/", "/status/foo", "/status/foo/bar.html", "/tools/", "/tools/foo", "/models/bar", "/models/x/y"])("GET %s → 410 Gone", async (path) => {
    const { response, body, asked } = await call(`${PROD}${path}`);
    expect(response.status).toBe(410);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(response.headers.get("Cache-Control")).toBe(RETIRED_CACHE);
    expect(RETIRED_CACHE).toBe("public, max-age=86400");
    expectBase(response.headers);
    expect(body).toBe("Gone.\n");
    expect(asked).toEqual([]);
  });

  it.each(["/statuses", "/status.html", "/toolsets/x", "/modelsx/y", "//status/x", "/Status/x"])("GET %s is not retired (the file layer's 404)", async (path) => {
    const { response } = await call(`${PROD}${path}`);
    expect(response.status).toBe(404);
  });

  it.each([
    ["/privacy", "/privacy/"],
    ["/code-signing", "/code-signing/"],
    ["/compare", "/compare/"],
    ["/index.html", "/"],
    ["/privacy/index.html", "/privacy/"],
    ["/code-signing/index.html", "/code-signing/"],
    ["/compare/index.html", "/compare/"],
    ["/compare/index.html?x=1", "/compare/?x=1"],
    ["/privacy?utm_source=a&b=c", "/privacy/?utm_source=a&b=c"],
    ["/index.html?q=%2F%2Fevil.com", "/?q=%2F%2Fevil.com"],
  ])("GET %s → 301 %s (same origin, query kept)", async (from, to) => {
    const { response, body, asked } = await call(`${PROD}${from}`);
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`${PROD}${to}`);
    expect(new URL(response.headers.get("Location") ?? "").origin).toBe(PROD);
    expectBase(response.headers);
    expect(body).toBe("");
    expect(asked).toEqual([]);
  });

  it("redirects on the request's own origin (local preview over http)", async () => {
    const { response } = await call(`${LOCAL}/privacy/index.html?a=1`);
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`${LOCAL}/privacy/?a=1`);
  });

  it.each(["//evil.com/index.html", "//evil.com/privacy", "/%2F%2Fevil.com/index.html", "/x/index.html", "/privacy/index.htm", "//evil.com/index.md", "/unknown.md", "/privacy.md/"])("GET %s never redirects", async (path) => {
    const { response } = await call(`${PROD}${path}`);
    expect(response.status).toBe(404);
    expect(response.headers.get("Location")).toBeNull();
  });

  it.each([
    ["/index.md", "/index.html.md"],
    ["/privacy.md", "/privacy/index.html.md"],
    ["/privacy/index.md", "/privacy/index.html.md"],
    ["/code-signing.md", "/code-signing/index.html.md"],
    ["/code-signing/index.md", "/code-signing/index.html.md"],
    ["/compare.md", "/compare/index.html.md"],
    ["/compare/index.md", "/compare/index.html.md"],
    ["/compare.md?x=1", "/compare/index.html.md?x=1"],
  ])("GET %s → 301 %s (always canonical production origin)", async (from, to) => {
    for (const origin of [PROD, LOCAL]) {
      const { response, body, asked } = await call(`${origin}${from}`);
      expect(response.status).toBe(301);
      expect(response.headers.get("Location")).toBe(`${PROD}${to}`);
      expect(response.headers.get("X-Robots-Tag")).toBeNull();
      expectBase(response.headers);
      expect(body).toBe("");
      expect(asked).toEqual([]);
    }
  });

  it.each(PAGE_PATHS.map((path) => [`${path}index.html.md`, path] as const))("GET %s → its twin with rel=canonical", async (twinUrl, pagePath) => {
    // A browser's Accept does not matter on the twin's own address.
    const { response, body, asked } = await call(`${PROD}${twinUrl}`, accept("text/html,*/*;q=0.8"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("Link")).toBe(`<${PROD}${pagePath}>; rel="canonical"`);
    expect(response.headers.get("Cache-Control")).toBe(TWIN_CACHE);
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
    expectBase(response.headers);
    expect(body).toBe(SITE[twinUrl]?.body);
    expect(asked.map((request) => [request.method, new URL(request.url).pathname])).toEqual([["GET", twinUrl]]);
  });

  it("answers a missing twin with the 404 page", async () => {
    const files = { ...SITE };
    delete files["/code-signing/index.html.md"];
    const { response, body } = await call(`${PROD}/code-signing/index.html.md`, {}, files);
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe(HTML_TYPE);
    expect(body).toBe(NOT_FOUND_BODY);
    expectHtmlSecurity(response.headers, true);
    expectBase(response.headers);
  });

  it("answers a twin of no page with the 404 page", async () => {
    const { response } = await call(`${PROD}/nope/index.html.md`);
    expect(response.status).toBe(404);
    expect(response.headers.get("Link")).toBeNull();
  });

  it.each(PAGE_PATHS)("GET %s → HTML with Vary, Link and every §5.3 header", async (path) => {
    const { response, body, asked } = await call(`${PROD}${path}`, accept("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(HTML_TYPE);
    expect(body).toBe(SITE[path]?.body);
    expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
    const link = response.headers.get("Link") ?? "";
    expect(link).toContain(`<${PROD}${path}index.html.md>; rel="alternate"; type="text/markdown"`);
    expect(link).toContain(`<${PROD}/llms.txt>; rel="describedby"`);
    expect(response.headers.get("Cache-Control")).toBe(PAGE_CACHE);
    expect(response.headers.get("ETag")).toBe(`"${path}"`);
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
    expectBase(response.headers);
    expectHtmlSecurity(response.headers, true);
    expect(asked.map((request) => [request.method, new URL(request.url).pathname, new URL(request.url).search])).toEqual([["GET", path, ""]]);
  });

  it("asks the file layer for the page without the request's query", async () => {
    const { response, asked } = await call(`${PROD}/?utm_source=x`);
    expect(response.status).toBe(200);
    expect(asked.map((request) => request.url)).toEqual([`${PROD}/`]);
  });

  it("passes a 304 on with the page's headers and no body", async () => {
    const { response, body } = await call(`${PROD}/privacy/`, { headers: { "If-None-Match": '"/privacy/"' } });
    expect(response.status).toBe(304);
    expect(body).toBe("");
    expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
    expect(response.headers.get("Cache-Control")).toBe(PAGE_CACHE);
  });

  it("answers an unknown address with the HTML 404 page and §5.3 headers", async () => {
    const { response, body } = await call(`${PROD}/no/such/page/`);
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe(HTML_TYPE);
    expect(body).toBe(NOT_FOUND_BODY);
    expectBase(response.headers);
    expectHtmlSecurity(response.headers, true);
    expect(response.headers.get("Vary")).toBeNull();
  });

  it("passes a static file on with nosniff and content signals but no HTML policy", async () => {
    const { response, body, asked } = await call(`${PROD}/_astro/site.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/css");
    expect(body).toBe("body{}");
    expectBase(response.headers);
    expect(response.headers.get("Content-Security-Policy")).toBeNull();
    expect(response.headers.get("Strict-Transport-Security")).toBeNull();
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it("passes production's robots.txt through from the build", async () => {
    const { response, body } = await call(`${PROD}/robots.txt`);
    expect(response.status).toBe(200);
    expect(body).toBe(SITE["/robots.txt"]?.body);
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
  });
});

/**
 * A file layer that logs every lookup and every cancelled body, in order: a file by its path, else the 404 page with
 * status 404 as a stream that records `cancel()` (nothing is read from it until it is pulled).
 */
function trackingEnv(files: Record<string, FakeFile>) {
  const events: string[] = [];
  const fetcher = {
    async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
      const path = new URL(new Request(input, init).url).pathname;
      events.push(`fetch ${path}`);
      const file = files[path];
      if (file) return frozen(file.body, 200, { "Content-Type": file.type, ETag: `"${path}"`, Vary: "Accept-Encoding" });
      const notFound = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(NOT_FOUND_BODY));
            controller.close();
          },
          cancel() {
            events.push(`cancel ${path}`);
          },
        },
        { highWaterMark: 0 },
      );
      return frozen(notFound, 404, { "Content-Type": ASSET_HTML_TYPE });
    },
  };
  const env: Env = { ASSETS: fetcher as unknown as Fetcher };
  return { env, events };
}

describe("a missing twin: one lookup per file, and an unused 404 released", () => {
  it("a missing twin by its own address asks the file layer once and passes its 404 page on with §5.3 headers", async () => {
    const files = { ...SITE };
    delete files["/code-signing/index.html.md"];
    const { env, events } = trackingEnv(files);
    const response = await handleRequest(new Request(`${PROD}/code-signing/index.html.md`), env);
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe(HTML_TYPE);
    expect(response.headers.get("Link")).toBeNull();
    expect(response.headers.get("Vary")).toBeNull();
    expectBase(response.headers);
    expectHtmlSecurity(response.headers, true);
    expect(await response.text()).toBe(NOT_FOUND_BODY);
    expect(events).toEqual(["fetch /code-signing/index.html.md"]);
  });

  it("a page asking for its missing twin cancels the twin's 404 body before serving the HTML, varying on Accept", async () => {
    const files = { ...SITE };
    delete files["/privacy/index.html.md"];
    const { env, events } = trackingEnv(files);
    const response = await handleRequest(new Request(`${PROD}/privacy/`, accept("text/markdown")), env);
    expect(events).toEqual(["fetch /privacy/index.html.md", "cancel /privacy/index.html.md", "fetch /privacy/"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(HTML_TYPE);
    expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
    expect(response.headers.get("Cache-Control")).toBe(PAGE_CACHE);
    expectHtmlSecurity(response.headers, true);
    expect(await response.text()).toBe(SITE["/privacy/"]?.body);
  });
});

describe("HEAD", () => {
  it.each(["/", "/privacy/", "/compare/index.html.md", "/compare.md", "/status/x", "/privacy", "/missing/", "/_astro/site.css"])("HEAD %s has GET's status and headers, no body", async (path) => {
    const get = await call(`${PROD}${path}`);
    const head = await call(`${PROD}${path}`, { method: "HEAD" });
    expect(head.response.status).toBe(get.response.status);
    expect([...head.response.headers]).toEqual([...get.response.headers]);
    expect(head.response.body).toBeNull();
    expect(head.body).toBe("");
    expect(head.asked.every((request) => request.method === "HEAD")).toBe(true);
  });

  it("HEAD of a page asking for markdown → the twin's headers, no body", async () => {
    const { response, body } = await call(`${PROD}/`, { method: "HEAD", headers: { Accept: "text/markdown" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(MARKDOWN_TYPE);
    expect(body).toBe("");
  });
});

describe("HSTS and upgrade-insecure-requests only over https", () => {
  it("https: HSTS for a year without includeSubDomains, CSP with upgrade-insecure-requests", async () => {
    const { response } = await call(`${PROD}/`);
    const hsts = response.headers.get("Strict-Transport-Security");
    expect(hsts).toBe("max-age=31536000");
    expect(hsts?.toLowerCase()).not.toContain("includesubdomains");
    expect(hsts?.toLowerCase()).not.toContain("preload");
    expect(response.headers.get("Content-Security-Policy")).toBe(CSP_HTTPS);
  });

  it("http (local preview on :8791): neither", async () => {
    const { response } = await call(`${LOCAL}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Strict-Transport-Security")).toBeNull();
    expect(response.headers.get("Content-Security-Policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(response.headers.get("Content-Security-Policy")).not.toContain("upgrade-insecure-requests");
    expectHtmlSecurity(response.headers, false);
  });

  it("http 404 page: neither", async () => {
    const { response } = await call(`${LOCAL}/missing`);
    expect(response.status).toBe(404);
    expectHtmlSecurity(response.headers, false);
  });

});

describe("no noindex outside the retired paths", () => {
  it.each([
    ["a page", "GET", "/", {}, 200],
    ["a page as markdown", "GET", "/privacy/", { Accept: "text/markdown" }, 200],
    ["a twin", "GET", "/compare/index.html.md", {}, 200],
    ["a redirect", "GET", "/privacy", {}, 301],
    ["a write", "POST", "/", {}, 405],
    ["a static file", "GET", "/_astro/site.css", {}, 200],
    ["robots.txt", "GET", "/robots.txt", {}, 200],
    ["the 404 page", "GET", "/missing/", {}, 404],
    ["a HEAD", "HEAD", "/code-signing/", {}, 200],
  ] as const)("%s (%s %s) carries no X-Robots-Tag", async (_name, method, path, headers, status) => {
    const { response } = await call(`${PROD}${path}`, { method, headers });
    expect(response.status).toBe(status);
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
  });

  it("a page on any origin (the local preview too) names production's twin", async () => {
    const { response } = await call(`${LOCAL}/compare/`);
    expect(response.headers.get("Link")).toContain(`<${PROD}/compare/index.html.md>; rel="alternate"`);
  });
});

describe("the module", () => {
  it("exports only functions and the default handler (workerd takes every export for an entrypoint)", () => {
    for (const [name, value] of Object.entries(workerModule)) {
      if (name === "default") expect(typeof (value as { fetch?: unknown }).fetch, name).toBe("function");
      else expect(typeof value, name).toBe("function");
    }
  });

  it("is handleRequest as a module Worker's fetch", async () => {
    const { env } = fakeEnv();
    const fetchHandler = worker.fetch as unknown as (request: Request, env: Env) => Promise<Response>;
    const response = await fetchHandler(new Request(`${PROD}/status`), env);
    expect(response.status).toBe(410);
  });
});

/** wrangler.jsonc without its `//` comments (string-aware), as JSON. */
function readJsonc(path: string): Record<string, unknown> {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === "\\") out += text[++i] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += char;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

interface AssetsConfig {
  directory: string;
  binding: string;
  html_handling: string;
  not_found_handling: string;
  run_worker_first: string[];
}
interface WorkerConfig {
  name: string;
  main?: string;
  workers_dev: boolean;
  preview_urls: boolean;
  routes: Record<string, unknown>[];
  vars?: Record<string, string>;
  assets: AssetsConfig;
  dev?: { port: number };
  env?: Record<string, unknown>;
}

/** Whether a `run_worker_first` pattern matches a path: `/a/*` matches `/a/` and below, anything else exactly. */
function workerFirst(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => (pattern.endsWith("/*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern));
}

describe("wrangler.jsonc", () => {
  const config = readJsonc("../wrangler.jsonc") as unknown as WorkerConfig;
  const production = config.assets.run_worker_first;

  it("production: the Worker, its route, no workers.dev and no preview URLs", () => {
    expect(config.name).toBe("consensflow-site");
    expect(config.main).toBe("worker/index.ts");
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.routes).toEqual([{ pattern: "consensflow.ngvoicu.dev/*", zone_name: "ngvoicu.dev" }]);
    expect(config.vars).toBeUndefined();
    expect(config.env).toBeUndefined();
    expect(config.dev?.port).toBe(8791);
    expect(config.assets).toMatchObject({ directory: "./dist", binding: "ASSETS", html_handling: "auto-trailing-slash", not_found_handling: "404-page" });
  });

  it("production: the Worker runs first only for the pages, short .md aliases, and the retired paths", () => {
    expect(production).toEqual([
      "/", "/index.html", "/index.md",
      "/privacy", "/privacy/", "/privacy/index.html", "/privacy.md", "/privacy/index.md",
      "/code-signing", "/code-signing/", "/code-signing/index.html", "/code-signing.md", "/code-signing/index.md",
      "/compare", "/compare/", "/compare/index.html", "/compare.md", "/compare/index.md",
      ...GUIDE_PATHS.flatMap((p) => [p.slice(0, -1), p, `${p}index.html`, `${p.slice(0, -1)}.md`, `${p}index.md`]),
      "/status", "/status/*", "/tools/*", "/models/*",
    ]);
    for (const path of [
      ...PAGE_PATHS.map((page) => `${page}index.html.md`),
      "/_astro/site.css", "/screens/hero.avif", "/og/default.png", "/install.sh", "/install.ps1",
      "/release.json", "/llms.txt", "/robots.txt", "/sitemap.xml", "/favicon.ico", "/favicon.png",
      "/favicon.svg", "/apple-touch-icon.png", "/harness-icons/pi.svg",
    ]) {
      expect(workerFirst(production, path), path).toBe(false);
    }
    for (const pattern of production) expect(pattern).not.toMatch(/^\/(_astro|screens|og|install|release|llms|robots|sitemap|favicon)/);
  });

  it("production: every page, redirect, short .md alias and retired path reaches the Worker", () => {
    const paths = [
      ...PAGE_PATHS,
      ...PAGE_PATHS.map((path) => `${path}index.html`),
      "/privacy", "/code-signing", "/compare",
      "/index.md", "/privacy.md", "/privacy/index.md", "/code-signing.md", "/code-signing/index.md", "/compare.md", "/compare/index.md",
    ];
    for (const path of paths) expect(workerFirst(production, path), path).toBe(true);
    for (const path of ["/status", "/status/", "/status/x", "/tools/x", "/models/x"]) {
      expect(isRetiredPath(path), path).toBe(true);
      expect(workerFirst(production, path), path).toBe(true);
    }
  });

  it("holds no account ID, token or forbidden port", () => {
    const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    expect(text).not.toMatch(/account_id|api_token|CLOUDFLARE_|secret/i);
    expect(JSON.stringify(config)).not.toMatch(/\b(8317|8787)\b/);
  });
});

describe("public/_headers", () => {
  /** Each rule's path and its headers, as Cloudflare reads the file. */
  const rules = new Map<string, Record<string, string>>();
  let current: Record<string, string> | null = null;
  for (const line of readFileSync(new URL("../public/_headers", import.meta.url), "utf8").split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) rules.set(line.trim(), (current = {}));
    else if (current) {
      const at = line.indexOf(":");
      current[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
  }

  it("sets SPEC §5.2's headers, twin asset headers, and icon/OG cache headers without duplicating /* headers", () => {
    const text = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": INSTALL_SCRIPT_CACHE };
    const unhashedAsset = { "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800" };
    const twinHeaders = (canonical: string) => ({
      "Content-Type": MARKDOWN_TYPE,
      "Cache-Control": TWIN_CACHE,
      Link: `<${PROD}${canonical}>; rel="canonical"`,
    });
    expect(Object.fromEntries(rules)).toEqual({
      "/*": { "X-Content-Type-Options": "nosniff", "Content-Signal": CONTENT_SIGNAL },
      "/install.sh": text,
      "/install.ps1": text,
      "/release.json": { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": INSTALL_SCRIPT_CACHE },
      "/llms.txt": text,
      ...Object.fromEntries(GUIDE_PATHS.map((path) => [`${path}index.html.md`, twinHeaders(path)])),
      "/index.html.md": twinHeaders("/"),
      "/compare/index.html.md": twinHeaders("/compare/"),
      "/privacy/index.html.md": twinHeaders("/privacy/"),
      "/code-signing/index.html.md": twinHeaders("/code-signing/"),
      "/favicon.ico": unhashedAsset,
      "/favicon.png": unhashedAsset,
      "/favicon.svg": unhashedAsset,
      "/apple-touch-icon.png": unhashedAsset,
      "/harness-icons/*": unhashedAsset,
      "/og/*": unhashedAsset,
      "/_astro/*": { "Cache-Control": IMMUTABLE_CACHE },
      "/screens/*": { "Cache-Control": IMMUTABLE_CACHE },
    });
    for (const [pattern, ruleHeaders] of rules) {
      if (pattern === "/*") continue;
      expect(ruleHeaders["X-Content-Type-Options"], pattern).toBeUndefined();
      expect(ruleHeaders["Content-Signal"], pattern).toBeUndefined();
      if (/^\/(favicon|apple-touch-icon|harness-icons|og)/.test(pattern)) {
        expect(ruleHeaders["Cache-Control"], pattern).not.toContain("immutable");
      }
    }
  });
});

// Tests for scripts/smoke-live.ts (WEB-11): production https://, loopback http://, staging, Worker integration,
// and every refusal mode (byte mismatch, Vary: Accept, HSTS includeSubDomains, .msix leak, 410, staging noindex).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Fetcher } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { parsePiiPatterns } from "../scripts/check-site.ts";
import {
  noindexForAll,
  noindexForAny,
  parseArgs,
  parseLinkHeader,
  robotsGroups,
  runSmoke,
  SmokeError,
  type FetchLike,
} from "../scripts/smoke-live.ts";
import { CONTENT_SIGNAL, MARKDOWN_TYPE } from "../src/core/agents.ts";
import { PAGE_PATHS, SITE_ORIGIN, twinPath } from "../src/core/product-agents.ts";
import { handleRequest, type Env } from "../worker/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = join(ROOT, "public");
const INSTALL_SH = readFileSync(join(PUBLIC_DIR, "install.sh"));
const INSTALL_PS1 = readFileSync(join(PUBLIC_DIR, "install.ps1"));
const REAL_RELEASE_JSON = readFileSync(join(ROOT, "src", "data", "release.json"), "utf8");

const CSP_BASE =
  "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src 'self'; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

interface MockConfig {
  origin: string;
  staging?: boolean;
  mutate?: (ctx: {
    method: string;
    path: string;
    accept: string;
    response: Response;
  }) => Response | Promise<Response>;
}

function buildMockFetch(config: MockConfig): { fetchImpl: FetchLike; seenInits: RequestInit[] } {
  const isHttps = config.origin.startsWith("https://");
  const staging = config.staging ?? false;
  const seenInits: RequestInit[] = [];

  const fetchImpl: FetchLike = async (rawUrl, init = {}) => {
    seenInits.push(init);
    const url = new URL(rawUrl);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const accept = (headers.get("Accept") ?? "").toLowerCase();
    const path = url.pathname;

    const baseHeaders = (): Headers => {
      const h = new Headers({
        "X-Content-Type-Options": "nosniff",
        "Content-Signal": CONTENT_SIGNAL,
      });
      if (staging) h.set("X-Robots-Tag", "noindex, nofollow");
      return h;
    };

    const htmlHeaders = (): Headers => {
      const h = baseHeaders();
      h.set("Content-Type", "text/html; charset=utf-8");
      h.set("Referrer-Policy", "strict-origin-when-cross-origin");
      h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), browsing-topics=()");
      h.set("Cross-Origin-Opener-Policy", "same-origin");
      h.set("Content-Security-Policy", isHttps ? `${CSP_BASE}; upgrade-insecure-requests` : CSP_BASE);
      if (isHttps) h.set("Strict-Transport-Security", "max-age=31536000");
      return h;
    };

    let response: Response;

    if (method !== "GET" && method !== "HEAD") {
      const h = baseHeaders();
      h.set("Allow", "GET, HEAD");
      h.set("Content-Type", "text/plain; charset=utf-8");
      response = new Response("Method Not Allowed.\n", { status: 405, headers: h });
    } else if (path === "/status" || path.startsWith("/status/") || path.startsWith("/tools/") || path.startsWith("/models/")) {
      const h = baseHeaders();
      h.set("Content-Type", "text/plain; charset=utf-8");
      h.set("X-Robots-Tag", "noindex, nofollow");
      response = new Response("Gone.\n", { status: 410, headers: h });
    } else if (path === "/privacy" || path.endsWith("/index.html")) {
      const target = path === "/privacy" ? "/privacy/" : path.slice(0, -"/index.html".length) || "/";
      const h = baseHeaders();
      h.set("Location", new URL(target, config.origin).toString());
      response = new Response(null, { status: 301, headers: h });
    } else if ((PAGE_PATHS as readonly string[]).includes(path)) {
      if (accept.includes("text/markdown")) {
        const h = baseHeaders();
        h.set("Content-Type", MARKDOWN_TYPE);
        h.set("Vary", "Accept-Encoding, Accept");
        h.set("Link", `<${SITE_ORIGIN}${path}>; rel="canonical"`);
        response = new Response(`# Page ${path}\n\nEvergreen docs.\n`, { status: 200, headers: h });
      } else {
        const h = htmlHeaders();
        h.set("Vary", "Accept-Encoding, Accept");
        const twinHref = new URL(twinPath(path as (typeof PAGE_PATHS)[number]), staging ? config.origin : SITE_ORIGIN).toString();
        h.set("Link", `<${twinHref}>; rel="alternate"; type="text/markdown", <${SITE_ORIGIN}/llms.txt>; rel="describedby"; type="text/plain"`);
        response = new Response(`<!doctype html><html><title>${path}</title><main><h1>${path}</h1></main></html>`, { status: 200, headers: h });
      }
    } else if (path === "/install.sh") {
      const h = baseHeaders();
      h.set("Content-Type", "text/plain; charset=utf-8");
      response = new Response(INSTALL_SH, { status: 200, headers: h });
    } else if (path === "/install.ps1") {
      const h = baseHeaders();
      h.set("Content-Type", "text/plain; charset=utf-8");
      response = new Response(INSTALL_PS1, { status: 200, headers: h });
    } else if (path === "/llms.txt") {
      const h = baseHeaders();
      h.set("Content-Type", "text/plain; charset=utf-8");
      response = new Response("# ConsensFlow 4\n\n> Evergreen site.\n", { status: 200, headers: h });
    } else if (path === "/release.json") {
      const h = baseHeaders();
      h.set("Content-Type", "application/json; charset=utf-8");
      response = new Response(REAL_RELEASE_JSON, { status: 200, headers: h });
    } else if (path === "/robots.txt") {
      const h = baseHeaders();
      h.set("Content-Type", "text/plain; charset=utf-8");
      const body = staging ? "User-agent: *\nDisallow: /\n" : `User-agent: *\nAllow: /\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`;
      response = new Response(body, { status: 200, headers: h });
    } else {
      response = new Response("<!doctype html><h1>404</h1>", { status: 404, headers: htmlHeaders() });
    }

    if (config.mutate) {
      response = await config.mutate({ method, path, accept, response });
    }
    return response;
  };

  return { fetchImpl, seenInits };
}

/** Wraps real worker/index.ts handleRequest over a static asset map mimicking built dist/ + public/_headers. */
function buildWorkerFetch(siteEnv: "production" | "staging"): FetchLike {
  const staticAssets = new Map<string, { body: string | Buffer; headers: Record<string, string> }>([
    ["/install.sh", { body: INSTALL_SH, headers: { "Content-Type": "text/plain; charset=utf-8" } }],
    ["/install.ps1", { body: INSTALL_PS1, headers: { "Content-Type": "text/plain; charset=utf-8" } }],
    ["/llms.txt", { body: "# ConsensFlow 4\n", headers: { "Content-Type": "text/plain; charset=utf-8" } }],
    ["/release.json", { body: REAL_RELEASE_JSON, headers: { "Content-Type": "application/json; charset=utf-8" } }],
    ["/robots.txt", { body: `User-agent: *\nAllow: /\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`, headers: { "Content-Type": "text/plain; charset=utf-8" } }],
  ]);
  for (const page of PAGE_PATHS) {
    staticAssets.set(page, { body: `<!doctype html><title>${page}</title><main>${page}</main>`, headers: { "Content-Type": "text/html; charset=utf-8" } });
    staticAssets.set(twinPath(page), { body: `---\ntitle: ${page}\n---\n\n# ${page}\n`, headers: { "Content-Type": "text/markdown" } });
  }

  const fetcher = {
    async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      const entry = staticAssets.get(path);
      if (!entry) {
        return new Response("<!doctype html><title>404</title>", {
          status: 404,
          headers: { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff" },
        });
      }
      const body = req.method === "HEAD" ? null : typeof entry.body === "string" ? entry.body : Uint8Array.from(entry.body);
      return new Response(body, {
        status: 200,
        headers: { "X-Content-Type-Options": "nosniff", "Content-Signal": CONTENT_SIGNAL, ...entry.headers },
      });
    },
  };
  const env: Env = { ASSETS: fetcher as unknown as Fetcher, SITE_ENV: siteEnv };
  return (url, init) => handleRequest(new Request(url, init), env);
}

async function expectSmokeFailure(run: () => Promise<unknown>, pattern: RegExp): Promise<SmokeError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(SmokeError);
    const smokeError = error as SmokeError;
    expect(smokeError.message).toMatch(pattern);
    return smokeError;
  }
  throw new Error(`expected SmokeError matching ${pattern}, but runSmoke succeeded`);
}

describe("smoke-live passing targets", () => {
  it("passes production https:// and sets redirect: manual on every request", async () => {
    const { fetchImpl, seenInits } = buildMockFetch({ origin: "https://consensflow.ngvoicu.dev" });
    const report = await runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl });
    expect(report.staging).toBe(false);
    expect(report.checks.length).toBeGreaterThanOrEqual(19);
    expect(seenInits.every((init) => init.redirect === "manual")).toBe(true);
  });

  it("passes loopback http://127.0.0.1:8791 and http://localhost:8791 without --allow-http", async () => {
    for (const origin of ["http://127.0.0.1:8791", "http://localhost:8791"]) {
      const { fetchImpl } = buildMockFetch({ origin });
      const report = await runSmoke({ origin, fetchImpl });
      expect(report.origin).toBe(origin);
    }
  });

  it("passes staging with X-Robots-Tag: noindex on every response and Disallow: / robots.txt", async () => {
    const origin = "https://consensflow-next.ngvoicu.dev";
    const { fetchImpl } = buildMockFetch({ origin, staging: true });
    const report = await runSmoke({ origin, staging: true, fetchImpl });
    expect(report.staging).toBe(true);
    expect(report.checks.length).toBeGreaterThanOrEqual(19);
  });

  it("passes directly against worker/index.ts handleRequest (production, local http, and staging)", async () => {
    await runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: buildWorkerFetch("production") });
    await runSmoke({ origin: "http://127.0.0.1:8791", fetchImpl: buildWorkerFetch("production") });
    await runSmoke({ origin: "https://consensflow-next.ngvoicu.dev", staging: true, fetchImpl: buildWorkerFetch("staging") });
  });
});

describe("smoke-live origin guard and CLI options", () => {
  it("refuses plain http:// non-loopback origins unless allowHttp is true", async () => {
    await expectSmokeFailure(
      () => runSmoke({ origin: "http://consensflow.ngvoicu.dev", fetchImpl: buildMockFetch({ origin: "http://consensflow.ngvoicu.dev" }).fetchImpl }),
      /refusing plain HTTP/i,
    );
    const { fetchImpl } = buildMockFetch({ origin: "http://example.test" });
    await expect(runSmoke({ origin: "http://example.test", allowHttp: true, fetchImpl })).resolves.toMatchObject({
      origin: "http://example.test",
    });
  });

  it("parses CLI options and rejects invalid usage", () => {
    expect(parseArgs(["https://consensflow.ngvoicu.dev", "--staging", "--retries", "5"])).toEqual({
      origin: "https://consensflow.ngvoicu.dev",
      staging: true,
      allowHttp: false,
      retries: 5,
      help: false,
    });
    expect(parseArgs(["http://127.0.0.1:8791/", "--public-dir", "./public"])).toEqual({
      origin: "http://127.0.0.1:8791/",
      staging: false,
      allowHttp: false,
      publicDir: "./public",
      retries: 3,
      help: false,
    });
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(() => parseArgs([])).toThrow(SmokeError);
    expect(() => parseArgs(["https://consensflow.ngvoicu.dev", "--bogus"])).toThrow(SmokeError);
    expect(() => parseArgs(["https://consensflow.ngvoicu.dev", "--retries", "-1"])).toThrow(SmokeError);
    expect(() => parseArgs(["http://consensflow.ngvoicu.dev"])).toThrow(/refusing plain HTTP/i);
    expect(() => parseArgs(["https://consensflow.ngvoicu.dev/subpath"])).toThrow(SmokeError);
  });
});

describe("smoke-live failure detections", () => {
  it("fails on byte mismatch for install.sh and install.ps1", async () => {
    for (const target of ["/install.sh", "/install.ps1"] as const) {
      const { fetchImpl } = buildMockFetch({
        origin: "https://consensflow.ngvoicu.dev",
        mutate: ({ path, response }) => {
          if (path !== target) return response;
          const altered = Buffer.from(target === "/install.sh" ? INSTALL_SH : INSTALL_PS1);
          altered[10] = (altered[10] ?? 65) ^ 0x01;
          return new Response(altered, { status: 200, headers: response.headers });
        },
      });
      await expectSmokeFailure(() => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl }), /not byte-equal/i);
    }
  });

  it("fails when Vary: Accept is missing on HTML or Markdown twins", async () => {
    for (const dropOnMarkdown of [false, true]) {
      const { fetchImpl } = buildMockFetch({
        origin: "https://consensflow.ngvoicu.dev",
        mutate: ({ path, accept, response }) => {
          if (path !== "/compare/" || accept.includes("text/markdown") !== dropOnMarkdown) return response;
          const h = new Headers(response.headers);
          h.set("Vary", "Accept-Encoding");
          return new Response(response.body, { status: response.status, headers: h });
        },
      });
      await expectSmokeFailure(() => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl }), /Vary header must include Accept/i);
    }
  });

  it("fails on forbidden HSTS includeSubDomains, missing HTTPS HSTS, and unexpected HTTP HSTS", async () => {
    const withIncludeSubDomains = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, accept, response }) => {
        if (path !== "/" || accept.includes("text/markdown")) return response;
        const h = new Headers(response.headers);
        h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
        return new Response(response.body, { status: response.status, headers: h });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: withIncludeSubDomains.fetchImpl }),
      /must not include includeSubDomains/i,
    );

    const missingHttpsHsts = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, accept, response }) => {
        if (path !== "/privacy/" || accept.includes("text/markdown")) return response;
        const h = new Headers(response.headers);
        h.delete("Strict-Transport-Security");
        return new Response(response.body, { status: response.status, headers: h });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: missingHttpsHsts.fetchImpl }),
      /missing Strict-Transport-Security on HTTPS/i,
    );

    const unexpectedHttpHsts = buildMockFetch({
      origin: "http://127.0.0.1:8791",
      mutate: ({ path, accept, response }) => {
        if (path !== "/" || accept.includes("text/markdown")) return response;
        const h = new Headers(response.headers);
        h.set("Strict-Transport-Security", "max-age=31536000");
        return new Response(response.body, { status: response.status, headers: h });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "http://127.0.0.1:8791", fetchImpl: unexpectedHttpHsts.fetchImpl }),
      /unexpected Strict-Transport-Security on HTTP/i,
    );
  });

  it("fails on any .msix leak across HTML, Markdown twins, /llms.txt, and /release.json", async () => {
    const cases: { path: string; accept: string; body: string }[] = [
      { path: "/", accept: "", body: '<!doctype html><a href="ConsensFlow4-x64.msix">dl</a>' },
      { path: "/compare/", accept: "text/markdown", body: "# Compare\n\nDownload `.MSIX`.\n" },
      { path: "/llms.txt", accept: "", body: "# ConsensFlow 4\n- ConsensFlow4.msix\n" },
      { path: "/release.json", accept: "", body: JSON.stringify({ version: "4.0.0", extra: "app.msix" }) },
    ];
    for (const c of cases) {
      const { fetchImpl } = buildMockFetch({
        origin: "https://consensflow.ngvoicu.dev",
        mutate: ({ path, accept, response }) => {
          if (path !== c.path || (c.accept !== "" && !accept.includes(c.accept))) return response;
          return new Response(c.body, { status: response.status, headers: response.headers });
        },
      });
      await expectSmokeFailure(() => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl }), /forbidden "\.msix"/i);
    }
  });

  it("fails when a retired CF3 path does not return 410 or lacks X-Robots-Tag: noindex", async () => {
    const wrongStatus = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, response }) => {
        if (path !== "/tools/downloads.mjs") return response;
        return new Response("Not Found", { status: 404, headers: response.headers });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: wrongStatus.fetchImpl }),
      /GET \/tools\/downloads\.mjs.*expected HTTP 410, got 404/i,
    );

    const missingNoindex = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, response }) => {
        if (path !== "/models/foo") return response;
        const h = new Headers(response.headers);
        h.delete("X-Robots-Tag");
        return new Response("Gone.\n", { status: 410, headers: h });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: missingNoindex.fetchImpl }),
      /410 response must carry X-Robots-Tag containing "noindex"/i,
    );
  });

  it("fails when staging omits X-Robots-Tag: noindex on any response or Disallow: / on robots.txt", async () => {
    const origin = "https://consensflow-next.ngvoicu.dev";
    for (const target of ["/", "/install.sh", "/privacy", "/robots.txt"] as const) {
      const { fetchImpl } = buildMockFetch({
        origin,
        staging: true,
        mutate: ({ path, accept, response }) => {
          if (path !== target || accept.includes("text/markdown")) return response;
          const h = new Headers(response.headers);
          h.delete("X-Robots-Tag");
          return new Response(response.body, { status: response.status, headers: h });
        },
      });
      await expectSmokeFailure(() => runSmoke({ origin, staging: true, fetchImpl }), /staging response must carry X-Robots-Tag/i);
    }

    const badRobots = buildMockFetch({
      origin,
      staging: true,
      mutate: ({ path, response }) => {
        if (path !== "/robots.txt") return response;
        return new Response("User-agent: *\nAllow: /\n", { status: 200, headers: response.headers });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin, staging: true, fetchImpl: badRobots.fetchImpl }),
      /staging \/robots\.txt must contain "Disallow: \/"/i,
    );
  });

  it("fails on production robots.txt with Disallow: / or missing Sitemap:", async () => {
    const disallowAll = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, response }) => (path === "/robots.txt" ? new Response("User-agent: *\nDisallow: /\n", { status: 200, headers: response.headers }) : response),
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: disallowAll.fetchImpl }),
      /must contain "Sitemap:"/i,
    );
  });

  it("fails loudly on unexpected redirects, bad CSP, wrong method guard, missing 404, and invalid release.json", async () => {
    const unexpectedRedirect = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, accept, response }) => {
        if (path !== "/" || accept.includes("text/markdown")) return response;
        const h = new Headers(response.headers);
        h.set("Location", "https://consensflow.ngvoicu.dev/moved/");
        return new Response(null, { status: 302, headers: h });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: unexpectedRedirect.fetchImpl }),
      /expected HTTP 200, got 302 \(Location:/i,
    );

    const badCsp = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, accept, response }) => {
        if (path !== "/code-signing/" || accept.includes("text/markdown")) return response;
        const h = new Headers(response.headers);
        h.set("Content-Security-Policy", `${CSP_BASE}; script-src 'unsafe-inline'`);
        return new Response(response.body, { status: response.status, headers: h });
      },
    });
    await expectSmokeFailure(() => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: badCsp.fetchImpl }), /duplicate CSP directive|upgrade-insecure-requests/i);

    const badMethod = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ method, response }) => {
        if (method !== "POST") return response;
        const h = new Headers(response.headers);
        h.set("Allow", "GET");
        return new Response("Method Not Allowed", { status: 405, headers: h });
      },
    });
    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: badMethod.fetchImpl }),
      /Allow header must contain GET and HEAD/i,
    );

    const badJson = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, response }) => (path === "/release.json" ? new Response("{not json", { status: 200, headers: response.headers }) : response),
    });
    await expectSmokeFailure(() => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: badJson.fetchImpl }), /invalid JSON/i);
  });

  it("retries transient 5xx and network errors up to retries and enforces PII_DENY_PATTERNS", async () => {
    const { fetchImpl } = buildMockFetch({ origin: "https://consensflow.ngvoicu.dev" });
    let attempts = 0;
    const flakyFetch: FetchLike = async (url, init) => {
      if (new URL(url).pathname === "/llms.txt" && attempts < 2) {
        attempts += 1;
        if (attempts === 1) throw new Error("EAI_AGAIN temporary DNS");
        return new Response("Bad Gateway", { status: 502 });
      }
      return fetchImpl(url, init);
    };

    await expectSmokeFailure(
      () => runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: flakyFetch, retries: 0, retryDelayMs: 0 }),
      /EAI_AGAIN/,
    );

    attempts = 0;
    await expect(
      runSmoke({ origin: "https://consensflow.ngvoicu.dev", fetchImpl: flakyFetch, retries: 2, retryDelayMs: 0 }),
    ).resolves.toMatchObject({ staging: false });

    const pii = buildMockFetch({
      origin: "https://consensflow.ngvoicu.dev",
      mutate: ({ path, response }) => (path === "/llms.txt" ? new Response("# ConsensFlow\nsecret-token-value\n", { status: 200, headers: response.headers }) : response),
    });
    const err = await expectSmokeFailure(
      () =>
        runSmoke({
          origin: "https://consensflow.ngvoicu.dev",
          fetchImpl: pii.fetchImpl,
          piiDenyPatterns: "secret-token-value|other-secret",
        }),
      /matched PII_DENY_PATTERNS rule #1/,
    );
    expect(err.message).not.toContain("secret-token-value");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T-254 regressions (r1 findings #3, #7, #8, #9, #10)
// ---------------------------------------------------------------------------------------------------------------

const PROD = "https://consensflow.ngvoicu.dev";
const STAGING = "https://consensflow-next.ngvoicu.dev";
const PINNED_VERSION = (JSON.parse(REAL_RELEASE_JSON) as { version: string }).version;
const STALE_VERSION = PINNED_VERSION === "4.0.0-alpha.1" ? "4.0.0-alpha.2" : "4.0.0-alpha.1";

/** The request count per path of a fetch. */
function counting(fetchImpl: FetchLike): { fetchImpl: FetchLike; count: (path: string) => number } {
  const counts = new Map<string, number>();
  return {
    fetchImpl: (url, init) => {
      const path = new URL(url).pathname;
      counts.set(path, (counts.get(path) ?? 0) + 1);
      return fetchImpl(url, init);
    },
    count: (path) => counts.get(path) ?? 0,
  };
}

/** A copy of a response with one header set (or removed when `value` is null). */
function withHeader(response: Response, name: string, value: string | null): Response {
  const h = new Headers(response.headers);
  if (value === null) h.delete(name);
  else h.set(name, value);
  return new Response(response.body, { status: response.status, headers: h });
}

describe("#3 PII_DENY_PATTERNS: one shared parser, nothing private printed", () => {
  it("reads one pattern per non-empty line, a line whole (grouped alternation stays one pattern)", () => {
    expect(parsePiiPatterns(undefined)).toEqual([]);
    expect(parsePiiPatterns("  \n\n")).toEqual([]);
    const grouped = parsePiiPatterns("(foo|bar)-x");
    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.test("BAR-x")).toBe(true);
    expect(parsePiiPatterns("a|b")).toHaveLength(1);
    expect(parsePiiPatterns("one\r\n\n  two  \n")).toHaveLength(2);
    expect(parsePiiPatterns("x").every((pattern) => !pattern.global)).toBe(true);
  });

  it("names an invalid or match-everything entry by its number only", () => {
    for (const [raw, entry] of [["(secret-abc", 1], ["fine\nsecret-abc|", 2], ["fine\n(?:secret-abc)?", 2]] as const) {
      let message = "";
      try {
        parsePiiPatterns(raw);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(new RegExp(`^PII_DENY_PATTERNS entry #${entry} is invalid`));
      expect(message).not.toContain("secret-abc");
      expect(message).not.toMatch(/Invalid regular expression|Unterminated/i);
    }
  });

  it("smoke accepts a grouped alternation, refuses an invalid one with exit 2, and never prints either", async () => {
    const pii = buildMockFetch({
      origin: PROD,
      mutate: ({ path, response }) => (path === "/llms.txt" ? new Response("# ConsensFlow\nsecret-token-value\n", { status: 200, headers: response.headers }) : response),
    });
    const err = await expectSmokeFailure(
      () => runSmoke({ origin: PROD, fetchImpl: pii.fetchImpl, piiDenyPatterns: "(other-secret|secret-token-value)" }),
      /GET \/llms\.txt: response body matched PII_DENY_PATTERNS rule #1/,
    );
    expect(err.exitCode).toBe(1);
    expect(err.message).not.toContain("secret-token-value");

    const invalid = await expectSmokeFailure(
      () => runSmoke({ origin: PROD, fetchImpl: buildMockFetch({ origin: PROD }).fetchImpl, piiDenyPatterns: "(secret-abc" }),
      /^PII_DENY_PATTERNS entry #1 is invalid/,
    );
    expect(invalid.exitCode).toBe(2);
    expect(invalid.message).not.toContain("secret-abc");
  });

  it("matches in every body, not only the first (no global lastIndex carried between bodies)", async () => {
    const err = await expectSmokeFailure(
      () => runSmoke({ origin: PROD, fetchImpl: buildMockFetch({ origin: PROD }).fetchImpl, piiDenyPatterns: "evergreen" }),
      /PII_DENY_PATTERNS rule #1/,
    );
    // 4 markdown twins ("Evergreen docs.") and /llms.txt ("Evergreen site.").
    expect(err.failures.filter((failure) => failure.includes("PII_DENY_PATTERNS rule #1"))).toHaveLength(5);
  });
});

describe("#7 /release.json is a valid release and the pinned one", () => {
  it("fails on a stale but valid release, on JSON null, and on a non-release object", async () => {
    const stale = REAL_RELEASE_JSON.replaceAll(PINNED_VERSION, STALE_VERSION);
    for (const [body, pattern] of [
      [stale, new RegExp(`version is "${STALE_VERSION.replaceAll(".", "\\.")}", expected "${PINNED_VERSION.replaceAll(".", "\\.")}"`)],
      ["null", /GET \/release\.json: not a valid release/],
      [JSON.stringify({ schema: 1 }), /GET \/release\.json: not a valid release/],
    ] as const) {
      const { fetchImpl } = buildMockFetch({
        origin: PROD,
        mutate: ({ path, response }) => (path === "/release.json" ? new Response(body, { status: 200, headers: response.headers }) : response),
      });
      await expectSmokeFailure(() => runSmoke({ origin: PROD, fetchImpl }), pattern);
    }
  });

  it("compares against --release-file / releaseFile, and refuses an unreadable one with exit 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-release-"));
    try {
      const file = join(dir, "release.json");
      writeFileSync(file, REAL_RELEASE_JSON.replaceAll(PINNED_VERSION, STALE_VERSION));
      const { fetchImpl } = buildMockFetch({ origin: PROD });
      await expectSmokeFailure(() => runSmoke({ origin: PROD, fetchImpl, releaseFile: file }), /version is .* expected .*the pinned/);
      writeFileSync(file, REAL_RELEASE_JSON);
      await expect(runSmoke({ origin: PROD, fetchImpl, releaseFile: file })).resolves.toMatchObject({ origin: PROD });
      const missing = await expectSmokeFailure(() => runSmoke({ origin: PROD, fetchImpl, releaseFile: join(dir, "none.json") }), /cannot read the pinned release/);
      expect(missing.exitCode).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(parseArgs([PROD, "--release-file", "./r.json"]).releaseFile).toBe("./r.json");
    expect(() => parseArgs([PROD, "--release-file"])).toThrow(SmokeError);
  });
});

describe("#8 bodies are read inside the retry", () => {
  const brokenOnce = (target: string): FetchLike => {
    const { fetchImpl } = buildMockFetch({ origin: PROD });
    let broken = false;
    return async (url, init) => {
      const response = await fetchImpl(url, init);
      if (new URL(url).pathname !== target || broken) return response;
      broken = true;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("ECONNRESET mid-body"));
        },
      });
      return new Response(stream, { status: 200, headers: response.headers });
    };
  };

  it("retries a 200 whose body breaks off mid-stream", async () => {
    const retried = counting(brokenOnce("/install.sh"));
    await expect(runSmoke({ origin: PROD, fetchImpl: retried.fetchImpl, retries: 2, retryDelayMs: 0 })).resolves.toMatchObject({ origin: PROD });
    expect(retried.count("/install.sh")).toBe(2);

    const once = counting(brokenOnce("/install.sh"));
    await expectSmokeFailure(() => runSmoke({ origin: PROD, fetchImpl: once.fetchImpl, retries: 0, retryDelayMs: 0 }), /GET \/install\.sh: request failed \(ECONNRESET mid-body\)/);
    expect(once.count("/install.sh")).toBe(1);
  });

  it("never retries an unexpected 4xx", async () => {
    const notFound = counting(
      buildMockFetch({
        origin: PROD,
        mutate: ({ path, response }) => (path === "/install.sh" ? new Response("Not Found", { status: 404, headers: response.headers }) : response),
      }).fetchImpl,
    );
    await expectSmokeFailure(() => runSmoke({ origin: PROD, fetchImpl: notFound.fetchImpl, retries: 2, retryDelayMs: 0 }), /GET \/install\.sh: expected HTTP 200, got 404/);
    expect(notFound.count("/install.sh")).toBe(1);
  });
});

describe("#9 staging noindex for every crawler, robots.txt by User-agent group", () => {
  it("reads X-Robots-Tag scopes", () => {
    expect(noindexForAll("noindex, nofollow")).toBe(true);
    expect(noindexForAll("none")).toBe(true);
    expect(noindexForAll("all: noindex")).toBe(true);
    expect(noindexForAll("googlebot: noindex")).toBe(false);
    expect(noindexForAll("googlebot: nofollow, noindex")).toBe(false); // joined header lines fail closed
    expect(noindexForAll("max-snippet: 20, noindex")).toBe(true);
    expect(noindexForAll(null)).toBe(false);
    expect(noindexForAny("googlebot: noindex")).toBe(true);
    expect(noindexForAny("nofollow")).toBe(false);
  });

  it("fails staging when noindex is scoped to one crawler, and passes all: noindex", async () => {
    for (const [value, passes] of [["googlebot: noindex", false], ["googlebot: nofollow, noindex", false], ["all: noindex", true]] as const) {
      const { fetchImpl } = buildMockFetch({ origin: STAGING, staging: true, mutate: ({ response }) => withHeader(response, "X-Robots-Tag", value) });
      if (passes) await expect(runSmoke({ origin: STAGING, staging: true, fetchImpl })).resolves.toMatchObject({ staging: true });
      else await expectSmokeFailure(() => runSmoke({ origin: STAGING, staging: true, fetchImpl }), /staging response must carry X-Robots-Tag/);
    }
  });

  it("fails production when any crawler is told noindex", async () => {
    const { fetchImpl } = buildMockFetch({
      origin: PROD,
      mutate: ({ path, accept, response }) => (path === "/" && !accept.includes("text/markdown") ? withHeader(response, "X-Robots-Tag", "googlebot: noindex") : response),
    });
    await expectSmokeFailure(() => runSmoke({ origin: PROD, fetchImpl }), /production page must not carry noindex/);
  });

  it("groups robots.txt and requires Disallow: / with no Allow for User-agent: *", async () => {
    expect(robotsGroups("User-agent: a\nUser-agent: *\nDisallow: /\n\nUser-agent: b # c\nAllow: /x\n")).toEqual([
      { agents: ["a", "*"], rules: [{ allow: false, path: "/" }] },
      { agents: ["b"], rules: [{ allow: true, path: "/x" }] },
    ]);
    for (const [body, pattern] of [
      ["User-agent: badbot\nDisallow: /\n\nUser-agent: *\nAllow: /\n", /staging \/robots\.txt must contain "Disallow: \/"/],
      ["User-agent: *\nDisallow: /\nAllow: /\n", /must not Allow anything for "User-agent: \*" \(found "Allow: \/"\)/],
      ["User-agent: *\nDisallow: /\n\nUser-agent: *\nAllow: /docs/\n", /must not Allow anything/],
      ["User-agent: badbot\nUser-agent: *\nDisallow: /\n", null],
    ] as const) {
      const { fetchImpl } = buildMockFetch({
        origin: STAGING,
        staging: true,
        mutate: ({ path, response }) => (path === "/robots.txt" ? new Response(body, { status: 200, headers: response.headers }) : response),
      });
      if (pattern === null) await expect(runSmoke({ origin: STAGING, staging: true, fetchImpl })).resolves.toMatchObject({ staging: true });
      else await expectSmokeFailure(() => runSmoke({ origin: STAGING, staging: true, fetchImpl }), pattern);
    }
  });
});

describe("#10 Link targets are compared as whole resolved URLs", () => {
  it("parses entries with quoted commas and semicolons", () => {
    expect(parseLinkHeader('<https://a.test/x>; rel="alternate"; title="a, b; c"; type="text/markdown", </y>; rel=canonical')).toEqual([
      { href: "https://a.test/x", rels: ["alternate"], type: "text/markdown" },
      { href: "/y", rels: ["canonical"], type: null },
    ]);
  });

  it("fails when the alternate or the canonical points at another host, or at the wrong origin", async () => {
    const cases: { origin: string; staging: boolean; markdown: boolean; link: (path: string) => string; pattern: RegExp }[] = [
      { origin: PROD, staging: false, markdown: false, link: (path) => `<https://evil.test${path}index.html.md>; rel="alternate"; type="text/markdown"`, pattern: /rel="alternate" type="text\/markdown" for exactly/ },
      { origin: PROD, staging: false, markdown: true, link: (path) => `<https://evil.test${path}>; rel="canonical"`, pattern: /rel="canonical" for exactly https:\/\/consensflow\.ngvoicu\.dev\// },
      // Staging names its own twin: production's twin there is wrong.
      { origin: STAGING, staging: true, markdown: false, link: (path) => `<${SITE_ORIGIN}${path}index.html.md>; rel="alternate"; type="text/markdown"`, pattern: /for exactly https:\/\/consensflow-next\.ngvoicu\.dev\// },
      // A relative canonical on staging resolves to staging, not to the production page.
      { origin: STAGING, staging: true, markdown: true, link: (path) => `<${path}>; rel="canonical"`, pattern: /rel="canonical" for exactly https:\/\/consensflow\.ngvoicu\.dev\// },
    ];
    for (const c of cases) {
      const { fetchImpl } = buildMockFetch({
        origin: c.origin,
        staging: c.staging,
        mutate: ({ path, accept, response }) =>
          (PAGE_PATHS as readonly string[]).includes(path) && accept.includes("text/markdown") === c.markdown ? withHeader(response, "Link", c.link(path)) : response,
      });
      await expectSmokeFailure(() => runSmoke({ origin: c.origin, staging: c.staging, fetchImpl }), c.pattern);
    }
  });

  it("resolves a relative production alternate against the page it came with", async () => {
    const { fetchImpl } = buildMockFetch({
      origin: PROD,
      mutate: ({ path, accept, response }) =>
        (PAGE_PATHS as readonly string[]).includes(path) && !accept.includes("text/markdown")
          ? withHeader(response, "Link", `<index.html.md>; rel="alternate"; type="text/markdown"`)
          : response,
    });
    await expect(runSmoke({ origin: PROD, fetchImpl })).resolves.toMatchObject({ origin: PROD });
  });
});

// The pure modules of src/core/: content negotiation, twins, Link headers, JSON-LD and cache lifetimes.
import { describe, expect, it } from "vitest";
import { siteLlmsTxt, sitemapDates, sitemapXml } from "../scripts/finalize-site.ts";
import { linkHeader, markdownBase, markdownHref, prefersMarkdown } from "../src/core/agents.ts";
import { IMMUTABLE_CACHE, INSTALL_SCRIPT_CACHE, PAGE_CACHE, RETIRED_CACHE, TWIN_CACHE } from "../src/core/cache-control.ts";
import { parseCompare } from "../src/core/compare-schema.ts";
import { htmlToMarkdown } from "../src/core/markdown.ts";
import { isRetiredPath, LLMS_SUMMARY, llmsTxt, PAGE_PATHS, pageLinkHeader, pageMarkdown, pageOfTwin, RELEASES_URL, SITE_ORIGIN, twinLinkHeader, twinPath } from "../src/core/product-agents.ts";
import { parseRelease } from "../src/core/release-schema.ts";
import { APP_ID, breadcrumbId, forbiddenKeys, HERO_SCREENSHOT_URL, jsonLdScript, pageGraph, PERSON_ID, siteGraph, SOURCE_ID, WEBSITE_ID } from "../src/core/structured-data.ts";
import compareJson from "../src/data/compare.json" with { type: "json" };
import releaseJson from "../src/data/release.json" with { type: "json" };
import screensJson from "../src/data/screens.json" with { type: "json" };

describe("prefersMarkdown (RFC 9110)", () => {
  it.each([
    [null, false],
    ["", false],
    ["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", false],
    ["*/*", false],
    ["text/*", false],
    ["text/markdown;q=0", false],
    ["text/markdown;q=0, */*;q=1", false],
    ["text/html, text/markdown;q=0.5", false],
    ["text/markdown;q=0.5, text/*;q=0.9", false],
    ["text/markdown", true],
    ["text/markdown, text/html;q=0.9", true],
    ["text/markdown, text/html", true],
    ["text/html, text/markdown", true],
    ["text/markdown;q=0.9, text/*;q=0.5", true],
    ["text/markdown; charset=utf-8; q=0.8, text/html; q=0.8", true],
  ] as const)("%j → markdown %s", (accept, markdown) => {
    expect(prefersMarkdown(accept)).toBe(markdown);
  });
});

describe("twins and links", () => {
  it("maps every page to its twin and back", () => {
    for (const path of PAGE_PATHS) {
      expect(twinPath(path)).toBe(`${path}index.html.md`);
      expect(pageOfTwin(twinPath(path))).toBe(path);
    }
    expect(markdownHref("/compare")).toBe("/compare/index.html.md");
    expect(markdownBase("/compare/index.html")).toBeNull();
    expect(pageOfTwin("/nope/index.html.md")).toBeNull();
  });

  it("builds absolute Link headers", () => {
    expect(pageLinkHeader("/compare/")).toBe('<https://consensflow.ngvoicu.dev/compare/index.html.md>; rel="alternate"; type="text/markdown", <https://consensflow.ngvoicu.dev/llms.txt>; rel="describedby"; type="text/plain"');
    expect(twinLinkHeader("/privacy/")).toBe('<https://consensflow.ngvoicu.dev/privacy/>; rel="canonical"');
    expect(linkHeader("https://example.test", [{ href: "/a", rel: "x" }])).toBe('<https://example.test/a>; rel="x"');
  });

  it("knows the retired ConsensFlow 3 paths", () => {
    for (const path of ["/status", "/status/", "/status/x", "/tools/a.mjs", "/models/x"]) expect(isRetiredPath(path)).toBe(true);
    for (const path of ["/", "/statusx", "/tools", "/compare/", "/install.sh"]) expect(isRetiredPath(path)).toBe(false);
  });
});

describe("markdown twins", () => {
  const html = `<!doctype html><html><head><title>ConsensFlow 4</title><meta name="description" content="A &amp; B."></head><body>
<a data-md-skip href="#main">Skip to content</a><main><h1>Title</h1><p>Read <a href="/privacy/">privacy</a>.</p>
<svg role="img"><title>Drawing</title></svg><pre hidden data-md-ascii>[ Chief ] -> [ Board ]</pre><ul><li>One</li><li>Two</li></ul>
<script>bad()</script></main><footer><p>Footer</p></footer></body></html>`;

  it("writes front matter, main and footer, without skipped parts", () => {
    const md = pageMarkdown("/", html);
    expect(md).toContain('title: "ConsensFlow 4"\ndescription: "A & B."\ncanonical: https://consensflow.ngvoicu.dev/');
    expect(md).toContain("# Title");
    expect(md).toContain("[privacy](https://consensflow.ngvoicu.dev/privacy/)");
    expect(md).toContain("```text\n[ Chief ] -> [ Board ]\n```");
    expect(md).toContain("- One\n- Two");
    expect(md).toContain("---\n\nFooter");
    expect(md).not.toMatch(/Skip to content|bad\(\)|Drawing/);
  });

  it("drops data-md-skip anywhere", () => {
    expect(htmlToMarkdown('<p>Keep</p><p data-md-skip>Drop</p>', { base: "https://consensflow.ngvoicu.dev/" })).toBe("Keep");
  });

  it("sets a term's list under the term, and keeps a plain detail on the term's line", () => {
    const dl = `<dl><div><dt>macOS <span>signed</span></dt><dd><ul><li><a href="/a.dmg">Apple Silicon</a> <span>19.7 MB</span></li>
<li><a href="/b.dmg">Intel</a></li></ul></dd></div><div><dt>Chief</dt><dd>Always 1</dd></div></dl>`;
    expect(htmlToMarkdown(dl, { base: "https://consensflow.ngvoicu.dev/" })).toBe(
      "- macOS signed:\n  - [Apple Silicon](https://consensflow.ngvoicu.dev/a.dmg) 19.7 MB\n  - [Intel](https://consensflow.ngvoicu.dev/b.dmg)\n- Chief: Always 1",
    );
  });

  it("keeps balanced brackets unescaped inside link labels while escaping unbalanced ones and prose brackets", () => {
    expect(htmlToMarkdown('<p>MIT <a href="https://example.com/LICENSE">[source]</a></p>', { base: "https://consensflow.ngvoicu.dev/" })).toBe(
      "MIT [[source]](https://example.com/LICENSE)",
    );
    expect(htmlToMarkdown('<p><a href="/a">foo [1] [2]</a> and <a href="/b">a [ b</a></p>', { base: "https://consensflow.ngvoicu.dev/" })).toBe(
      "[foo [1] [2]](https://consensflow.ngvoicu.dev/a) and [a \\[ b](https://consensflow.ngvoicu.dev/b)",
    );
    expect(htmlToMarkdown('<p>[outside](not-a-link)</p>', { base: "https://consensflow.ngvoicu.dev/" })).toBe("\\[outside\\](not-a-link)");
  });

  it("writes llms.txt from the pages", () => {
    const text = llmsTxt([{ path: "/", html }]);
    expect(text).toMatch(new RegExp(`^# ConsensFlow 4\\n\\n> ${LLMS_SUMMARY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
    expect(text).toContain("- [ConsensFlow 4](https://consensflow.ngvoicu.dev/index.html.md): A & B.");
    expect(text).toContain("https://github.com/ngvoicu/consensflow-4/releases");
    expect(text).not.toContain("## Optional");
  });

  it("writes site llms.txt with Compare after Home, release.json in Install, and policies + companions in Optional", () => {
    const pageHtml = (title: string, description: string) =>
      `<!doctype html><html><head><title>${title}</title><meta name="description" content="${description}"></head><body><main><h1>${title}</h1></main></body></html>`;
    const text = siteLlmsTxt([
      { path: "/", html: pageHtml("ConsensFlow 4 — Coding agent teams in real terminals", "Home desc.") },
      { path: "/compare/", html: pageHtml("Compare — ConsensFlow 4", "Compare desc.") },
      { path: "/privacy/", html: pageHtml("Privacy — ConsensFlow 4", "Privacy desc.") },
      { path: "/code-signing/", html: pageHtml("Code signing — ConsensFlow 4", "Signing desc.") },
    ]);
    const pagesSection = text.slice(text.indexOf("## Pages"), text.indexOf("## Install"));
    expect(pagesSection).toContain("/index.html.md");
    expect(pagesSection).toContain("/compare/index.html.md");
    expect(pagesSection.indexOf("/index.html.md")).toBeLessThan(pagesSection.indexOf("/compare/index.html.md"));
    expect(pagesSection).not.toContain("/privacy/");
    expect(pagesSection).not.toContain("/code-signing/");
    const installSection = text.slice(text.indexOf("## Install"), text.indexOf("## Source code"));
    expect(installSection).toContain(`[release.json](${SITE_ORIGIN}/release.json): Latest pinned release metadata and direct download checksums/URLs`);
    const optionalSection = text.slice(text.indexOf("## Optional"));
    expect(optionalSection).toContain("/privacy/index.html.md");
    expect(optionalSection).toContain("/code-signing/index.html.md");
    expect(optionalSection.indexOf("- [pi-cache-keeper]")).toBeLessThan(optionalSection.indexOf("- [Provimux]"));
    expect(optionalSection.indexOf("- [Provimux]")).toBeLessThan(optionalSection.indexOf("- [pi-provimux]"));
    expect(optionalSection.indexOf("- [pi-provimux]")).toBeLessThan(optionalSection.indexOf("- [providers.dev]"));
  });

  it("computes per-page sitemap.xml lastmod dates from release.json and compare.json", () => {
    // A fixed release date, not the committed one: Pin Release rewrites src/data/release.json and then runs this suite
    // before it commits, so the expected dates must not depend on which release is pinned.
    const release = { ...parseRelease(releaseJson), pubDate: "2026-12-10T14:51:33Z" };
    const compare = parseCompare(compareJson);
    expect(sitemapDates({ ...release, pubDate: "2026-12-22T09:00:00Z" }, compare)).toEqual({
      "/": "2026-12-22",
      "/compare/": "2026-12-21",
      "/ai-coding-agents/": "2026-12-21",
      "/claude-code-codex/": "2026-12-21",
      "/ai-code-review/": "2026-12-21",
      "/benchmarks/": "2026-12-21",
      "/compare/orca/": "2026-12-21",
      "/compare/t3-code/": "2026-12-21",
      "/privacy/": "2026-12-22",
      "/code-signing/": "2026-12-22",
    });
    const dates = sitemapDates(release, compare);
    expect(dates).toEqual({
      "/": "2026-12-21",
      "/compare/": "2026-12-21",
      "/ai-coding-agents/": "2026-12-21",
      "/claude-code-codex/": "2026-12-21",
      "/ai-code-review/": "2026-12-21",
      "/benchmarks/": "2026-12-21",
      "/compare/orca/": "2026-12-21",
      "/compare/t3-code/": "2026-12-21",
      "/privacy/": "2026-12-10",
      "/code-signing/": "2026-12-10",
    });
    const xml = sitemapXml(dates);
    expect(xml).toContain("<loc>https://consensflow.ngvoicu.dev/</loc>\n    <lastmod>2026-12-21</lastmod>");
    expect(xml).toContain("<loc>https://consensflow.ngvoicu.dev/compare/</loc>\n    <lastmod>2026-12-21</lastmod>");
    expect(xml).toContain("<loc>https://consensflow.ngvoicu.dev/privacy/</loc>\n    <lastmod>2026-12-10</lastmod>");
    expect(xml).toContain("<loc>https://consensflow.ngvoicu.dev/code-signing/</loc>\n    <lastmod>2026-12-10</lastmod>");
  });
});

describe("structured data", () => {
  const graph = pageGraph({ path: "/compare/", title: "Compare — ConsensFlow 4", description: "How it compares." });
  const homeGraph = pageGraph({ path: "/", title: "ConsensFlow 4", description: "Home description." });

  it("has the §5.3 nodes, rich metadata, and no forbidden key", () => {
    expect(siteGraph().map((node) => node["@id"])).toEqual([WEBSITE_ID, APP_ID, SOURCE_ID, PERSON_ID]);
    const app = graph.find((node) => node["@id"] === APP_ID)!;
    const expectedScreenshot = new URL(screensJson.screens["hero-team"].webpSrc, SITE_ORIGIN).toString();
    expect(HERO_SCREENSHOT_URL).toBe(expectedScreenshot);
    expect(app).toMatchObject({
      "@type": "SoftwareApplication",
      name: "ConsensFlow 4",
      description: expect.stringContaining("shared task board"),
      image: `${SITE_ORIGIN}/mark.png`,
      screenshot: expectedScreenshot,
      downloadUrl: RELEASES_URL,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "macOS 11.0 or later; Windows 10 build 19041 or later",
      license: "https://github.com/ngvoicu/consensflow-4/blob/main/LICENSE",
      isAccessibleForFree: true,
      sameAs: ["https://github.com/ngvoicu/consensflow-4"],
      author: { "@id": PERSON_ID },
    });
    expect(app).not.toHaveProperty("softwareVersion");
    const person = graph.find((node) => node["@id"] === PERSON_ID)!;
    expect(person).toMatchObject({ sameAs: ["https://github.com/ngvoicu"] });

    expect(graph.at(-1)).toMatchObject({
      "@type": "WebPage",
      "@id": "https://consensflow.ngvoicu.dev/compare/",
      isPartOf: { "@id": WEBSITE_ID },
      breadcrumb: { "@id": breadcrumbId("/compare/") },
      primaryImageOfPage: { "@type": "ImageObject", url: `${SITE_ORIGIN}/og/compare.png`, width: 1200, height: 630 },
    });
    expect(graph.at(-1)).not.toHaveProperty("mainEntity");
    expect(graph.find((node) => node["@type"] === "BreadcrumbList")).toEqual({
      "@type": "BreadcrumbList",
      "@id": "https://consensflow.ngvoicu.dev/compare/#breadcrumb",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: `${SITE_ORIGIN}/` },
        { "@type": "ListItem", position: 2, name: "Compare", item: `${SITE_ORIGIN}/compare/` },
      ],
    });

    expect(homeGraph.at(-1)).toMatchObject({
      "@type": "WebPage",
      "@id": `${SITE_ORIGIN}/`,
      mainEntity: { "@id": APP_ID },
      primaryImageOfPage: { "@type": "ImageObject", url: `${SITE_ORIGIN}/og/default.png`, width: 1200, height: 630 },
    });
    expect(homeGraph.find((node) => node["@type"] === "BreadcrumbList")).toBeUndefined();

    const orcaGraph = pageGraph({ path: "/compare/orca/", title: "ConsensFlow 4 vs Orca | ConsensFlow 4", description: "Compare." });
    expect(orcaGraph.find((node) => node["@type"] === "BreadcrumbList")).toEqual({
      "@type": "BreadcrumbList",
      "@id": "https://consensflow.ngvoicu.dev/compare/orca/#breadcrumb",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: `${SITE_ORIGIN}/` },
        { "@type": "ListItem", position: 2, name: "Compare", item: `${SITE_ORIGIN}/compare/` },
        { "@type": "ListItem", position: 3, name: "ConsensFlow 4 vs Orca", item: `${SITE_ORIGIN}/compare/orca/` },
      ],
    });
    expect(orcaGraph.at(-1)).toMatchObject({ dateModified: "2026-12-21" });

    for (const path of PAGE_PATHS) {
      const g = pageGraph({ path, title: `Title ${path} — ConsensFlow 4`, description: "Desc." });
      expect(forbiddenKeys(g)).toEqual([]);
      expect(JSON.stringify(g)).not.toContain('"softwareVersion"');
      expect(JSON.stringify(g)).not.toMatch(/consulting/i);
    }
    expect(forbiddenKeys({ a: [{ offers: 1 }] })).toEqual(["$.a[0].offers"]);
  });

  it("escapes the script body", () => {
    const script = jsonLdScript([{ name: "</script><b>&" }]);
    expect(script).not.toContain("</script><b>");
    expect(JSON.parse(script.replace(/^<script[^>]*>|<\/script>$/g, ""))["@graph"][0].name).toBe("</script><b>&");
  });
});

describe("cache lifetimes", () => {
  it("matches SPEC §5.2", () => {
    expect(RETIRED_CACHE).toBe("public, max-age=86400");
    expect(INSTALL_SCRIPT_CACHE).toBe("public, max-age=300");
    expect(IMMUTABLE_CACHE).toBe("public, max-age=31536000, immutable");
    expect(TWIN_CACHE).toBe(PAGE_CACHE);
  });
});

// The pure modules of src/core/: content negotiation, twins, Link headers, JSON-LD and cache lifetimes.
import { describe, expect, it } from "vitest";
import { linkHeader, markdownBase, markdownHref, prefersMarkdown } from "../src/core/agents.ts";
import { IMMUTABLE_CACHE, INSTALL_SCRIPT_CACHE, PAGE_CACHE, RETIRED_CACHE, TWIN_CACHE } from "../src/core/cache-control.ts";
import { htmlToMarkdown } from "../src/core/markdown.ts";
import { isRetiredPath, llmsTxt, PAGE_PATHS, pageLinkHeader, pageMarkdown, pageOfTwin, twinLinkHeader, twinPath } from "../src/core/product-agents.ts";
import { APP_ID, forbiddenKeys, jsonLdScript, pageGraph, PERSON_ID, siteGraph, SOURCE_ID, WEBSITE_ID } from "../src/core/structured-data.ts";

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
    expect(pageLinkHeader("/", "https://consensflow-next.ngvoicu.dev")).toContain("<https://consensflow-next.ngvoicu.dev/index.html.md>");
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

  it("writes llms.txt from the pages", () => {
    const text = llmsTxt([{ path: "/", html }]);
    expect(text).toMatch(/^# ConsensFlow 4\n\n> A & B\.\n/);
    expect(text).toContain("- [ConsensFlow 4](https://consensflow.ngvoicu.dev/index.html.md): A & B.");
    expect(text).toContain("https://github.com/ngvoicu/consensflow-4/releases");
    expect(text).not.toContain("## Optional");
  });
});

describe("structured data", () => {
  const graph = pageGraph({ path: "/compare/", title: "Compare", description: "How it compares." });

  it("has the §5.3 nodes and no forbidden key", () => {
    expect(siteGraph().map((node) => node["@id"])).toEqual([WEBSITE_ID, APP_ID, SOURCE_ID, PERSON_ID]);
    const app = graph.find((node) => node["@id"] === APP_ID)!;
    expect(app).toMatchObject({
      "@type": "SoftwareApplication",
      name: "ConsensFlow 4",
      applicationCategory: "DeveloperApplication",
      operatingSystem: "macOS 11.0 or later; Windows 10 build 19041 or later",
      license: "https://github.com/ngvoicu/consensflow-4/blob/main/LICENSE",
      isAccessibleForFree: true,
      sameAs: ["https://github.com/ngvoicu/consensflow-4"],
      author: { "@id": PERSON_ID },
    });
    expect(app).not.toHaveProperty("softwareVersion");
    expect(graph.at(-1)).toMatchObject({ "@type": "WebPage", "@id": "https://consensflow.ngvoicu.dev/compare/", isPartOf: { "@id": WEBSITE_ID } });
    expect(forbiddenKeys(graph)).toEqual([]);
    expect(JSON.stringify(graph)).not.toMatch(/consulting/i);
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

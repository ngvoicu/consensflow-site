// WEB-07: the /compare/ dataset (src/data/compare.json through parseCompare) and the pinned policy renderer
// (renderPinnedMarkdown) behind /privacy/ and /code-signing/.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CF4_NO_ROW_IDS,
  COMPARE_TOOL_KEYS,
  deniedTermsIn,
  deniedTermsInCell,
  lastChecked,
  parseCompare,
  type Compare,
} from "../src/core/compare-schema.ts";
import { countH1, isAllowedHref, renderInline, renderPinnedMarkdown, slugify } from "../src/core/render-pin-md.ts";

const root = new URL("../", import.meta.url);
const readText = (path: string): string => readFileSync(new URL(path, root), "utf8");
const compareJson: unknown = JSON.parse(readText("src/data/compare.json"));
const comparePage = readText("src/pages/compare/index.astro");
const EXCLUDED = /\b1code\b|vibe\s*kanban/i;

/** A deep copy of the real dataset to tamper with. */
function dataset(): Compare {
  return structuredClone(parseCompare(compareJson));
}

function row(data: Compare, id: string): Compare["rows"][number] {
  const found = data.rows.find((entry) => entry.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
}

describe("compare.json", () => {
  const compare = parseCompare(compareJson);

  it("validates with parseCompare", () => {
    expect(compare.schema).toBe(1);
    expect(compare.rows.length).toBeGreaterThanOrEqual(10);
  });

  it("compares exactly ConsensFlow 4, Orca, T3 Code, bb and cmux", () => {
    expect(Object.keys(compare.tools)).toEqual(["cf4", "orca", "t3code", "bb", "cmux"]);
    expect([...COMPARE_TOOL_KEYS]).toEqual(["cf4", "orca", "t3code", "bb", "cmux"]);
    for (const entry of compare.rows) expect(Object.keys(entry.cells).sort()).toEqual([...COMPARE_TOOL_KEYS].sort());
    expect(compare.tools.orca).toMatchObject({ homepage: "https://orca.dev", repository: "https://github.com/stablyai/orca" });
    expect(compare.tools.t3code).toMatchObject({ homepage: "https://t3.codes", repository: "https://github.com/pingdotgg/t3code" });
    expect(compare.tools.bb).toMatchObject({ homepage: "https://getbb.app", repository: "https://github.com/get-bb/bb" });
    expect(compare.tools.cmux).toMatchObject({ homepage: "https://cmux.com", repository: "https://github.com/manaflow-ai/cmux" });
  });

  it("never mentions 1Code or Vibe Kanban, in the data or on the page", () => {
    expect(readText("src/data/compare.json")).not.toMatch(EXCLUDED);
    expect(comparePage).not.toMatch(EXCLUDED);
  });

  it("describes the shipped team, with no retired role wording, in the data and on the page", () => {
    const retired = /own hands|\b(?:7|seven|8|eight) task roles\b|\b5 tiered\b|\bfive tiered\b|\blead[s]?\b|\bresearcher|\bintegrator|\barchitect, advisor\b|\bfrontend,/i;
    expect(readText("src/data/compare.json")).not.toMatch(retired);
    expect(comparePage).not.toMatch(retired);
    expect(row(compare, "primary-model").cells.cf4.value).toBe(
      "Start with one Chief or scale to a coordinated team of coding agents on a shared task board",
    );
    const taskBoard = row(compare, "task-board").cells.cf4;
    expect(taskBoard.value).toBe(
      "Yes — a Chief, up to 3 optional private Counsels, and 6 tiered task roles (Worker, Frontend Designer, Architect / Advisor, Reviewer, Tester, Image Designer) share one board with built-in Specs and Project Memory",
    );
    expect(taskBoard.checked).toBe("2026-12-20");
    expect(comparePage).toMatch(
      /up to 3 optional private Counsels and 6 tiered task roles \(Worker, Frontend Designer, Architect \/\s+Advisor, Reviewer, Tester, and Image Designer\) sharing one task board with built-in Specs and Project Memory/,
    );
    expect(lastChecked(compare)).toBe("2026-12-20");
  });

  it("gives every cell a non-empty value, an https:// source and a YYYY-MM-DD checked date", () => {
    for (const entry of compare.rows) {
      for (const key of COMPARE_TOOL_KEYS) {
        const cell = entry.cells[key];
        expect(cell.value.trim(), `${entry.id}.${key}`).not.toBe("");
        expect(cell.source, `${entry.id}.${key}`).toMatch(/^https:\/\/[^\s]+$/);
        expect(cell.checked, `${entry.id}.${key}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
    expect(lastChecked(compare)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("states the verified licenses", () => {
    const license = row(compare, "license").cells;
    expect([license.cf4.value, license.orca.value, license.t3code.value, license.bb.value]).toEqual(["MIT", "MIT", "MIT", "MIT"]);
    expect(license.cmux.value).toContain("GPL-3.0-or-later");
    expect(license.cmux.value).toContain("BUSL-1.1");
  });

  it('reads exactly "No" for ConsensFlow 4 on the embedded browser, built-in diff review and phone rows', () => {
    expect(row(compare, "embedded-browser").cells.cf4.value).toBe("No");
    expect(row(compare, "diff-review").cells.cf4.value).toBe("No");
    for (const id of CF4_NO_ROW_IDS) expect(row(compare, id).cells.cf4.value).toBe("No");
  });

  it("claims no Linux desktop app for ConsensFlow 4 and states existing SSH access with no extra ports", () => {
    expect(row(compare, "desktop-os").cells.cf4.value).toBe("macOS, Windows (Linux headless host)");
    const remote = row(compare, "remote-machines").cells.cf4;
    expect(remote.value).toBe(
      "Yes — macOS, Linux, or Windows hosts over existing SSH access, with no extra ports opened for ConsensFlow",
    );
    expect(remote.checked).toBe("2026-12-17");
  });

  it("states the shared project folder without Git, independent projects in it, worktrees left to the agents", () => {
    const cell = row(compare, "worktrees").cells.cf4;
    expect(cell.value).toMatch(
      /^One shared project folder that works even without Git and can hold several independent projects, each with its own team, board, tasks, and history; /,
    );
    expect(cell.value).toContain("runs no git commands and never forces worktrees");
    expect(cell.value).toContain("task dependencies");
    expect(cell.value).toContain("lets agents decide when to branch or use a worktree");
    expect(cell.source).toBe("https://github.com/ngvoicu/consensflow-4/blob/main/README.md#key-characteristics");
    expect(cell.checked).toBe("2026-12-16");
  });

  describe("the unmodified CLI & native harness setup row", () => {
    const setup = row(compare, "unmodified-cli-setup");

    it("sits right after the terminal row, checked 2026-12-11 against each project's own docs", () => {
      expect(setup.label).toBe("Unmodified CLI & native harness setup");
      const ids = compare.rows.map((entry) => entry.id);
      expect(ids.indexOf("unmodified-cli-setup")).toBe(ids.indexOf("real-terminals") + 1);
      expect(Object.fromEntries(COMPARE_TOOL_KEYS.map((key) => [key, setup.cells[key].source]))).toEqual({
        cf4: "https://github.com/ngvoicu/consensflow-4/blob/main/README.md#key-characteristics",
        orca: "https://github.com/stablyai/orca/blob/main/README.md",
        t3code: "https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md",
        bb: "https://github.com/get-bb/bb/blob/main/packages/bb-app/README.md#provider-credentials",
        cmux: "https://github.com/manaflow-ai/cmux/blob/main/README.md",
      });
      for (const key of COMPARE_TOOL_KEYS) expect(setup.cells[key].checked, key).toBe("2026-12-11");
    });

    it("credits browser and computer use to each harness, not to ConsensFlow 4", () => {
      const cf4 = setup.cells.cf4.value;
      expect(cf4).toMatch(/^Yes — unmodified CLIs, zero writes to your harness configs; /);
      for (const kept of ["connectors", "MCP servers", "plugins", "extensions", "skills", "hooks", "slash commands"]) {
        expect(cf4).toContain(kept);
      }
      expect(cf4).toContain("each harness's own browser and computer use work in every role");
      // The row's exemption covers only that attribution: the term appears once, credited to the harness, and in no
      // other tool's cell.
      expect(cf4.match(/computer use/gi)).toEqual(["computer use"]);
      expect(cf4.replace("each harness's own browser and computer use", "")).not.toMatch(/computer use/i);
      for (const key of COMPARE_TOOL_KEYS.filter((tool) => tool !== "cf4")) expect(setup.cells[key].value, key).not.toMatch(/computer use/i);
    });

    it("keeps Orca and cmux as CLI terminals and T3 Code and bb as thread UIs that also run ACP agents", () => {
      const { orca, t3code, bb, cmux } = setup.cells;
      expect(orca.value).toContain("raw CLI");
      expect(cmux.value).toContain("libghostty terminal panes");
      for (const cell of [orca, cmux]) expect(cell.value).not.toMatch(/\bthread\b|\bACP\b/i);
      expect(t3code.value).toContain("ACP agents (ACP v2 preview, v1 fallback) in T3 Code's thread UI");
      expect(bb.value).toContain("ACP agents in bb's thread UI");
    });
  });

  it("states no ACP absolutes anywhere", () => {
    expect(readText("src/data/compare.json")).not.toMatch(/\b(?:no|without|zero) ACP\b/i);
    expect(comparePage).not.toMatch(/\b(?:no|without|zero) ACP\b/i);
  });

  it("keeps every cell value and the page's prose free of SPEC §2 denied terms", () => {
    for (const entry of compare.rows) {
      for (const key of COMPARE_TOOL_KEYS) expect(deniedTermsInCell(entry.id, entry.cells[key].value), `${entry.id}.${key}`).toEqual([]);
    }
    // The page's own words (the alternatives and notes), without its frontmatter imports or markup attributes. The
    // correction link's "pull request" wording is the one sanctioned exception (SPEC §6.2 PR-correction link).
    const prose = comparePage
      .replace(/^---[\s\S]*?\n---\n/, (front) => front.replace(/import[^\n]*\n/g, ""))
      .replace(/Open a pull request to update/g, "");
    expect(deniedTermsIn(prose)).toEqual([]);
    expect(comparePage).not.toMatch(/style=/);
  });

  describe("parseCompare rejects", () => {
    it("a non-HTTPS source", () => {
      const data = dataset();
      row(data, "license").cells.orca.source = "http://github.com/stablyai/orca/blob/main/LICENSE";
      expect(() => parseCompare(data)).toThrow(/https/);
    });

    it("a source that is not a URL", () => {
      const data = dataset();
      row(data, "license").cells.orca.source = "stablyai/orca";
      expect(() => parseCompare(data)).toThrow();
    });

    it.each(["2026/12/10", "10-12-2026", "2026-12-1", "2026-13-01", "2026-02-30", ""])("an invalid checked date %j", (checked) => {
      const data = dataset();
      row(data, "license").cells.bb.checked = checked;
      expect(() => parseCompare(data)).toThrow(/checked/);
    });

    it("a missing competitor cell", () => {
      const data = dataset() as unknown as { rows: { cells: Record<string, unknown> }[] };
      delete data.rows[0]?.cells.cmux;
      expect(() => parseCompare(data)).toThrow();
    });

    it("an extra tool column", () => {
      const data = dataset() as unknown as { rows: { cells: Record<string, unknown> }[] };
      const first = data.rows[0];
      if (first) first.cells.zed = { value: "MIT", source: "https://example.com/", checked: "2026-12-10" };
      expect(() => parseCompare(data)).toThrow();
    });

    it("an empty value", () => {
      const data = dataset();
      row(data, "license").cells.t3code.value = "";
      expect(() => parseCompare(data)).toThrow();
    });

    it.each(["Unlike 1Code, it ships", "Vibe Kanban does this", "vibekanban", "1code"])("an injected excluded tool %j", (text) => {
      const data = dataset();
      row(data, "primary-model").cells.orca.value = text;
      expect(() => parseCompare(data)).toThrow(/1Code or Vibe Kanban/);
    });

    it("an excluded tool injected as a row label", () => {
      const data = dataset();
      row(data, "price").label = "Price (vs Vibe Kanban)";
      expect(() => parseCompare(data)).toThrow(/1Code or Vibe Kanban/);
    });

    it.each(CF4_NO_ROW_IDS)('a ConsensFlow 4 cell other than "No" on %s', (id) => {
      const data = dataset();
      row(data, id).cells.cf4.value = "Yes";
      expect(() => parseCompare(data)).toThrow(new RegExp(`must read .{0,4}No.{0,4} on ${id}`));
    });

    it("a dataset without the embedded browser row", () => {
      const data = dataset();
      data.rows = data.rows.filter((entry) => entry.id !== "embedded-browser");
      expect(() => parseCompare(data)).toThrow(/embedded-browser/);
    });

    it("a SPEC §2 denied term in a cell value", () => {
      const data = dataset();
      row(data, "phone-control").cells.orca.value = "Yes — iOS and Android apps";
      expect(() => parseCompare(data)).toThrow(/denied term/);
    });

    it("an .msix in a cell value", () => {
      const data = dataset();
      row(data, "signed-releases").cells.cf4.value = "Signed .msix";
      expect(() => parseCompare(data)).toThrow(/denied term/);
    });

    it.each(["primary-model", "embedded-browser", "real-terminals"])("computer use outside the native-setup row (%s)", (id) => {
      const data = dataset();
      row(data, id).cells.orca.value = "Yes — built-in computer use";
      expect(() => parseCompare(data)).toThrow(/denied term/);
    });

    it("any other denied term in the native-setup row", () => {
      for (const value of ["Yes — no ACP", "Yes — an embedded browser", "Yes — iOS app"]) {
        const data = dataset();
        row(data, "unmodified-cli-setup").cells.cf4.value = value;
        expect(() => parseCompare(data), value).toThrow(/denied term/);
      }
    });

    it("an ACP absolute in any cell", () => {
      const data = dataset();
      row(data, "unmodified-cli-setup").cells.t3code.value = "Thread UI, without ACP";
      expect(() => parseCompare(data)).toThrow(/denied term/);
    });
  });
});

describe("renderPinnedMarkdown", () => {
  const docs = [
    { name: "privacy.pin.md", h1: "Privacy Policy", id: "privacy-policy" },
    { name: "code-signing.pin.md", h1: "Code Signing Policy", id: "code-signing-policy" },
  ] as const;

  describe.each(docs)("src/data/$name", ({ name, h1, id }) => {
    const markdown = readText(`src/data/${name}`);
    const html = renderPinnedMarkdown(markdown);

    it("renders exactly one <h1>, the document's own", () => {
      expect(countH1(html)).toBe(1);
      expect(html).toContain(`<h1 id="${id}">${h1}</h1>`);
    });

    it("strips the leading pin comment", () => {
      expect(markdown.startsWith("<!-- Pinned from")).toBe(true);
      expect(html).not.toContain("<!--");
      expect(html).not.toContain("Pinned from");
      expect(html).not.toContain("&lt;!--");
      expect(html.startsWith("<h1")).toBe(true);
    });

    it("emits no <script>, no style attribute and no .msix link", () => {
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/style=/i);
      const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1] ?? "");
      expect(hrefs.length).toBeGreaterThan(0);
      for (const href of hrefs) {
        expect(href).not.toMatch(/\.msix/i);
        expect(href).toMatch(/^(?:https:\/\/|http:\/\/|mailto:|\/(?!\/)|#)/);
      }
    });

    it("leaves no Markdown syntax behind", () => {
      const text = html.replace(/<pre>[\s\S]*?<\/pre>/g, "").replace(/<code>[\s\S]*?<\/code>/g, "");
      expect(text).not.toMatch(/\*\*|\]\(|^#{1,6} |^\s*[-*] |^\|/m);
      expect(text).not.toContain("`");
    });

    it("gives every heading a slug id and renders tables as .table-wrap > .data-table", () => {
      const headings = [...html.matchAll(/<h([1-6]) id="([^"]+)">/g)];
      expect(headings.length).toBe((html.match(/<h[1-6][\s>]/g) ?? []).length);
      expect(new Set(headings.map((match) => match[2])).size).toBe(headings.length);
      const tables = (html.match(/<table/g) ?? []).length;
      expect(tables).toBeGreaterThan(0);
      expect((html.match(/<div class="table-wrap"><table class="data-table">/g) ?? []).length).toBe(tables);
    });
  });

  it("renders the policy constructs: lists, tables, code blocks, links and inline marks", () => {
    const privacy = renderPinnedMarkdown(readText("src/data/privacy.pin.md"));
    expect(privacy).toContain('<h2 id="retention-access-correction-and-deletion">Retention, Access, Correction, and Deletion</h2>');
    expect(privacy).toContain("<li><strong>Product:</strong> ConsensFlow 4</li>");
    expect(privacy).toContain('<th scope="col">Network peer</th>');
    expect(privacy).toContain("<code>%USERPROFILE%\\.consensflow4\\</code>");
    const signing = renderPinnedMarkdown(readText("src/data/code-signing.pin.md"));
    expect(signing).toMatch(/<ol>\n<li>The source tree must be a tagged commit/);
    expect(signing).toContain("<pre><code>signtool verify /pa /v .\\ConsensFlow4-&lt;version&gt;-x64-setup.exe\n</code></pre>");
    expect(signing).toContain('<p><a href="https://github.com/ngvoicu/consensflow-4">https://github.com/ngvoicu/consensflow-4</a></p>');
    expect(signing).toContain('<a href="/privacy/">docs/PRIVACY.md</a>');
  });

  it("neutralizes javascript: and other unsafe link destinations", () => {
    const html = renderPinnedMarkdown(
      [
        "# Title",
        "",
        "[click](javascript:alert(1)) [mixed](JaVaScRiPt:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=)",
        "[tab](java\tscript:alert(1)) [vb](vbscript:msgbox) [rel](docs/x.md) [proto](//evil.example/)",
        "<javascript:alert(1)> [ok](https://example.com/a?b=1&c=2) [mail](mailto:a@example.com) [site](/privacy/) [hash](#title)",
      ].join("\n"),
    );
    expect(html).not.toMatch(/href="(?:javascript|vbscript|data|\/\/|docs)/i);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs).toEqual(["https://example.com/a?b=1&amp;c=2", "mailto:a@example.com", "/privacy/", "#title"]);
    // The text of a neutralized link stays readable.
    expect(html).toContain("click");
    expect(html).toContain("vb");
  });

  it("escapes raw HTML instead of emitting it", () => {
    const html = renderPinnedMarkdown('# Title\n\n<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<b style="color:red">x</b>');
    expect(html).not.toMatch(/<script|<img|<b[\s>]/i);
    expect(html).not.toMatch(/<[a-z][^>]*\sstyle=/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;b style=&quot;color:red&quot;&gt;x&lt;/b&gt;");
  });

  it("throws on an .msix link destination", () => {
    expect(() => renderPinnedMarkdown("# Title\n\n[Store](https://example.com/ConsensFlow4-x64.msix)")).toThrow(/\.msix/);
    expect(() => renderPinnedMarkdown("# Title\n\n<https://example.com/app.MSIX>")).toThrow(/\.msix/);
  });

  it("requires exactly one <h1>", () => {
    expect(() => renderPinnedMarkdown("## Only a subheading")).toThrow(/exactly one <h1>/);
    expect(() => renderPinnedMarkdown("# One\n\n# Two")).toThrow(/exactly one <h1>/);
    expect(() => renderPinnedMarkdown("# One\n\n```md\n# not a heading\n```")).not.toThrow();
  });

  it("renders nested lists, blockquotes, rules and emphasis", () => {
    const html = renderPinnedMarkdown(
      ["# T", "", "- a *em* and _em_", "  - nested `code`", "- b ~~gone~~", "", "> quoted **bold**", "", "---", "", "3. three", "4. four"].join("\n"),
    );
    expect(html).toContain("<ul>\n<li>a <em>em</em> and <em>em</em>\n<ul>\n<li>nested <code>code</code></li>\n</ul></li>\n<li>b <del>gone</del></li>\n</ul>");
    expect(html).toContain("<blockquote>\n<p>quoted <strong>bold</strong></p>\n</blockquote>");
    expect(html).toContain("<hr>");
    expect(html).toContain('<ol start="3">\n<li>three</li>\n<li>four</li>\n</ol>');
  });

  it("slugs headings like GitHub and de-duplicates them", () => {
    expect(slugify("Workspace & Team Model")).toBe("workspace--team-model");
    expect(slugify("Retention, Access, Correction, and Deletion")).toBe("retention-access-correction-and-deletion");
    const html = renderPinnedMarkdown("# T\n\n## Notes\n\n## Notes");
    expect(html).toContain('<h2 id="notes">Notes</h2>');
    expect(html).toContain('<h2 id="notes-1">Notes</h2>');
  });

  it("allows only https, http, mailto, site-path and fragment hrefs", () => {
    for (const href of ["https://a.example/", "http://a.example/", "mailto:x@a.example", "/compare/", "#x"]) expect(isAllowedHref(href)).toBe(true);
    for (const href of ["javascript:alert(1)", "data:text/html,x", "//a.example", "/\\a.example", "ftp://a.example", "docs/x.md", "", "java\nscript:x"]) {
      expect(isAllowedHref(href)).toBe(false);
    }
    expect(renderInline("a \\*literal\\* star")).toBe("a *literal* star");
  });
});

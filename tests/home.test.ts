// The home page's two zero-JS demos (src/core/workspace-demos.ts) and the styles that drive them: who is on a project
// stays apart from which panes show, both folded rails peek, and one folder's several projects lead their own band.
// Every imported capture has a place on the page, and the team is the one the pinned release ships.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LAYOUT_CONTROLS, TEAM_GOAL, TEAM_SETUPS, TEAM_SWITCHES } from "../src/core/workspace-demos.ts";
import screensJson from "../src/data/screens.json" with { type: "json" };

const root = new URL("../", import.meta.url);
const readText = (path: string): string => readFileSync(new URL(path, root), "utf8");
const homePage = readText("src/pages/index.astro");
const homeCss = readText("src/styles/home.css");
const teamDemo = readText("src/components/WorkspaceToggle.astro");
const layoutDemo = readText("src/components/PaneVisibilityShowcase.astro");
const boardDemo = readText("src/components/BoardShowcase.astro");
const remoteDiagram = readText("src/components/schematics/RemoteSeparation.astro");
const specsMemoryDiagram = readText("src/components/schematics/SpecsAndMemory.astro");
const teamDiagram = readText("src/components/schematics/WhoTalksToWhom.astro");

/** The slots a source names in its own markup (`slot="…"`). */
const slotsIn = (source: string): string[] => [...source.matchAll(/\bslot="([a-z0-9-]+)"/g)].map((match) => match[1] ?? "");

/** Every distinct match of a pattern's first group in the home styles. */
function inCss(pattern: RegExp): string[] {
  return [...new Set([...homeCss.matchAll(pattern)].map((match) => match[1] ?? ""))].sort();
}

describe("homepage discovery", () => {
  it("links directly to installation and the task walkthrough before the team options", () => {
    const hero = homePage.split('class="hero-screen"')[0]!;
    for (const id of ["install", "how-it-works"]) {
      expect(hero).toContain(`href="#${id}"`);
      expect(homePage).toContain(`id="${id}"`);
    }
    expect(homePage).toMatch(/<Relay \/>[\s\S]*<WorkspaceToggle \/>/);
  });

  it("uses the release channel for the alpha notice and explains permissions before downloads", () => {
    const intro = homePage.slice(homePage.indexOf('id="install"'), homePage.indexOf("<InstallBlock "));
    expect(intro).toMatch(/release\.channel === "alpha" && <strong>Alpha release/);
    expect(intro).toContain("full permissions");
    expect(intro).toContain('href="#before-you-start"');
  });
});

describe("team demo", () => {
  // The demo's own words. What its captures show (`setup.screen`) is apart: a capture is described pane by pane.
  const teamWords = [
    TEAM_GOAL,
    ...TEAM_SWITCHES.flatMap((item) => [item.label, item.hint]),
    ...TEAM_SETUPS.flatMap((setup) => [setup.name, setup.works.who, setup.works.how, setup.reviews.who, setup.reviews.how]),
  ];

  it("has one setup for each position of the two switches", () => {
    expect(TEAM_SWITCHES.map((item) => item.key)).toEqual(["counsel", "team"]);
    expect(TEAM_SETUPS.map((setup) => [setup.key, setup.counsel, setup.team])).toEqual([
      ["chief", false, false],
      ["counsel", true, false],
      ["team", false, true],
      ["full", true, true],
    ]);
    expect(TEAM_SETUPS.map((setup) => setup.name)).toEqual([
      "Chief only",
      "Chief + Private Counsel",
      "Chief + Team",
      "Chief + Private Counsel + Team",
    ]);
  });

  it("says who works on the project and who reviews it, in every setup", () => {
    for (const setup of TEAM_SETUPS) {
      for (const duty of [setup.works, setup.reviews]) {
        expect(duty.who.trim(), setup.key).not.toBe("");
        expect(duty.how, setup.key).toMatch(/[.!]$/);
      }
      // Counsel is read-only: it reviews, and never does the work. A Team does the work once there is one.
      expect(setup.works.who, setup.key).toBe(setup.team ? "The Team" : "The Chief");
      expect(setup.works.who + setup.works.how, setup.key).not.toMatch(/counsel/i);
      expect(/counsel/i.test(setup.reviews.who), setup.key).toBe(setup.counsel);
    }
  });

  it("names no pane: a project has its Board at every team size", () => {
    for (const words of teamWords) expect(words).not.toMatch(/\b(?:board|terminals|projects|pane|rail)s?\b/i);
    expect(teamDemo).not.toMatch(/\b(?:Board|Terminals)\b/);
    expect(homeCss).not.toMatch(/\.ws-(?:col|stage)\b/);
  });

  it("works on the goal its captures were taken on", () => {
    expect(TEAM_GOAL).toBe("Show which pantry items expire soon");
    expect(TEAM_SETUPS[0].screen.alt).toContain(`“${TEAM_GOAL}”`);
    expect(teamDemo.match(/\{TEAM_GOAL\}/g)).toHaveLength(1);
  });

  it("counts 1–3 independent Counsels, whose separate drafts wait for approval, and counts nothing else", () => {
    expect(TEAM_SWITCHES[0]).toMatchObject({ key: "counsel", hint: "1–3 independent read-only advisors" });
    for (const setup of TEAM_SETUPS) {
      expect(/\b(?:1–3 independent|up to 3) Counsels\b/.test(setup.reviews.how), setup.key).toBe(setup.counsel);
    }
    expect(TEAM_SETUPS[1].reviews.how).toMatch(/Each drafts separately for the Chief, and every draft waits for your approval\.$/);
    for (const words of teamWords) {
      expect(words).not.toMatch(/\b[4-9]\b|\b(?:several|multiple|many) counsels?\b/i);
      if (!/counsel|advisor/i.test(words)) expect(words).not.toMatch(/\d/);
    }
    // Leads are retired: never mention Lead or Leads in the team demo copy.
    for (const words of teamWords) expect(words).not.toMatch(/\bleads?\b/i);
  });

  it("shows each setup's own capture, with the Counsels and the roles that capture has", () => {
    expect(TEAM_SETUPS.map((setup) => setup.screen.slot)).toEqual([
      "config-01-chief-only",
      "config-02-chief-counsel",
      "config-03-chief-team",
      "config-04-full-team",
    ]);
    for (const setup of TEAM_SETUPS) {
      const { alt, summary } = setup.screen;
      expect(alt, setup.key).toMatch(/\bChief of Staff\b[\s\S]*\bBoard\b/);
      expect(/\bthree private Counsels?\b/.test(alt), setup.key).toBe(setup.counsel);
      expect(/\ba Worker, a Frontend Designer, and an Architect \/ Advisor\b/.test(alt), setup.key).toBe(setup.team);
      expect(/Projects[\s\S]*Board[\s\S]*folded to side rails/i.test(alt), setup.key).toBe(!setup.team);
      expect(/Projects and Board folded to side rails/i.test(summary), setup.key).toBe(!setup.team);
      expect(summary.startsWith(`${setup.name}: `), setup.key).toBe(true);
    }
    // One frame for all four, without captions: nothing under a capture can wrap to a different height.
    expect(teamDemo).toContain('<div class="ws-screens shot-stack">');
    expect(teamDemo).toMatch(/<Screen\s+class=\{`ws-screen-\$\{setup\.key\}`\}\s+slot=\{setup\.screen\.slot\}\s+ratio="16\/10"\s+wide\s/);
    expect(teamDemo).not.toMatch(/\bcaption=/);
    // Outside the live region, which announces the setup's words only.
    expect(teamDemo.indexOf('class="ws-screens')).toBeGreaterThan(teamDemo.indexOf('role="status"'));
    expect(teamDemo.slice(teamDemo.indexOf('role="status"'), teamDemo.indexOf('class="ws-screens'))).toMatch(/<\/ul>\s*<\/div>\s*<\/div>/);
  });

  it("styles exactly the setups, captures and switches it has", () => {
    const keys = TEAM_SETUPS.map((setup) => setup.key).sort();
    expect(inCss(/\.ws-setup-(?!name\b)([a-z-]+)/g)).toEqual(keys);
    expect(inCss(/\.ws-screen-([a-z-]+)/g)).toEqual(keys);
    expect(inCss(/#ws-([a-z-]+)/g)).toEqual(TEAM_SWITCHES.map((item) => item.key).sort());
  });
});

describe("layout demo", () => {
  const control = (key: string): (typeof LAYOUT_CONTROLS)[number] => {
    const found = LAYOUT_CONTROLS.find((entry) => entry.key === key);
    if (!found) throw new Error(`no control ${key}`);
    return found;
  };

  it("offers six controls, with a peek for each folded rail", () => {
    expect(LAYOUT_CONTROLS.map((entry) => entry.key)).toEqual(["rails", "peek-projects", "peek-board", "board", "counsel", "terminals"]);
    expect(control("rails").text).toMatch(/Projects and Board/);
  });

  it.each([
    ["peek-projects", "Projects"],
    ["peek-board", "Board"],
  ] as const)("%s: hovering the folded %s rail floats it over terminals that never shift", (key, pane) => {
    const { label, title, text } = control(key);
    expect(label).toBe(`${pane} peek`);
    expect(title).toContain(pane);
    expect(text).toContain(`Hover the folded ${pane} rail`);
    expect(text).toContain("floats over the workspace, so your terminals never shift or reflow");
  });

  it("shows each control's own capture in one frame", () => {
    expect(Object.fromEntries(LAYOUT_CONTROLS.map((entry) => [entry.key, entry.screen.slot]))).toEqual({
      rails: "pane-folded-rails",
      "peek-projects": "pane-peek-projects",
      "peek-board": "pane-peek-board",
      board: "pane-multi-project-sidebar",
      counsel: "pane-counsel-collapse",
      terminals: "pane-terminals-column",
    });
    expect(layoutDemo).toContain('<div class="pv-stage shot-stack">');
    expect(layoutDemo).toMatch(/<Screen\s+class=\{`pv-shot pv-shot-\$\{control\.key\}`\}\s+slot=\{control\.screen\.slot\}\s+ratio="16\/10"\s+wide\s/);
    expect(layoutDemo).not.toMatch(/\bcaption=/);
  });

  it("describes the Board stop as its capture is: open Projects, a folded Counsel rail, the expanded Board", () => {
    const { title, text, screen } = control("board");
    expect(title).toBe("Open Projects, expanded Board");
    expect(text).toMatch(/Projects sidebar[\s\S]*fold Counsel to a rail[\s\S]*compact list[\s\S]*six-column board/);
    expect(screen.alt).toMatch(/Projects sidebar open[\s\S]*Counsel folded to a rail[\s\S]*Chief of Staff[\s\S]*Board expanded to six columns/);
    // The capture holds the expanded Board only: the compact one is the other size, never a second Board in it.
    expect(screen.alt + screen.summary).not.toMatch(/compact/i);
  });

  it("styles exactly the controls and captures it has", () => {
    const keys = LAYOUT_CONTROLS.map((entry) => entry.key).sort();
    expect(inCss(/#pv-([a-z-]+)/g)).toEqual(keys);
    expect(inCss(/\.pv-note-([a-z-]+)/g)).toEqual(keys);
    expect(inCss(/\.pv-shot-([a-z-]+)/g)).toEqual(keys);
  });

  it("peeks under a hovering pointer from the folded-rails capture only, with zones the twin and a screen reader skip", () => {
    expect(layoutDemo.match(/<span class="pv-hover pv-hover-(?:projects|board)" aria-hidden="true" data-md-skip><\/span>/g)).toHaveLength(2);
    expect(inCss(/\.pv-hover-(projects|board)\b/g)).toEqual(["board", "projects"]);
    expect(homeCss).toContain(".pv:has(#pv-rails:checked) .pv-hover {\n        display: block;");
    expect(homeCss).toContain(".pv:has(#pv-rails:checked):has(.pv-hover-projects:hover) .pv-shot-peek-projects,");
    expect(homeCss).toContain(".pv:has(#pv-rails:checked):has(.pv-hover-board:hover) .pv-shot-peek-board {\n        opacity: 1;\n      }");
    expect(homeCss).toContain(".pv:has(#pv-rails:checked):has(.pv-hover-projects:hover) .pv-shot-peek-projects img,");
    expect(homeCss).toContain(".pv:has(#pv-rails:checked):has(.pv-hover-board:hover) .pv-shot-peek-board img {\n        visibility: visible;\n      }");
    // Hovering a rail must never make the preview <figure> (and its <a class="screen-link">) visibility: visible.
    expect(homeCss).not.toMatch(/\.pv-shot-peek-(?:projects|board)\s*\{[^}]*visibility:\s*visible/);
    // The zones are laid over the frame: hovering one sizes nothing but itself.
    expect(homeCss).toMatch(/\.pv-hover \{\s+display: none;\s+position: absolute;/);
    const hoverBlock = homeCss.slice(homeCss.indexOf("@media (hover: hover)"), homeCss.indexOf("/* Under a pointer a peek waits"));
    expect(hoverBlock).not.toMatch(/\b(?:height|block-size|margin|padding|grid|flex|aspect-ratio)\b/);
  });

  it("leaves no rule of the drawn workspace behind", () => {
    expect(homeCss).not.toMatch(/\.pv-(?:frame|bar|panes?|projects|chief|board|terminals|counsel|label|rail-label|body|stack|project|term|dot|lines|cursor|compact|lanes?|group|card|is-[a-z]+|peek|pointer)\b/);
    expect(layoutDemo).not.toMatch(/\bpv-(?:frame|pane|peek|pointer)\b/);
  });
});

describe("Board demo", () => {
  it("shows the Board compact and expanded, on captures the page holds", () => {
    expect(slotsIn(boardDemo)).toEqual(["counsel-workspace", "pane-multi-project-sidebar"]);
    expect(boardDemo).toContain('<div class="shot-stack">');
    expect(boardDemo).not.toMatch(/board-dependencies/);
  });
});

describe("home page", () => {
  it("leads the capabilities band with one folder's several projects", () => {
    expect(homePage).toContain('<h2 class="section-title" id="capabilities-heading">One folder. Multiple independent projects.</h2>');
    expect(homePage).toMatch(/<section class="band band-ruled" id="capabilities" aria-labelledby="capabilities-heading">/);
    expect(homePage.match(/One folder\. Multiple independent projects\./g)).toHaveLength(1);
    expect(homePage).not.toMatch(/Built for direct|everyday engineering work/i);
  });

  it("gives every capability its own second-level heading", () => {
    for (const id of ["switch-heading", "team-setup-heading"]) {
      expect(homePage).toContain(`aria-labelledby="${id}"`);
      expect(homePage).toContain(`<h2 class="capability-title" id="${id}">`);
    }
    // Remote Machines lives in its own dedicated band immediately after #workspace (one explanation on the page).
    expect(homePage.match(/id="remote-heading"/g)).toHaveLength(1);
    expect(homePage).not.toMatch(/history-heading|specs-history/);
    expect(homePage).toMatch(/Built-in\s+Specs, Project Memory, and cross-harness History stay a click away\./);
  });

  it("explains built-in Specs and Project Memory early on the page with an accessible schematic and aligned ASCII mirror", () => {
    const relayAt = homePage.indexOf('id="how-it-works"');
    const smAt = homePage.indexOf('id="specs-memory"');
    const counselAt = homePage.indexOf('id="counsel"');
    const controlsAt = homePage.indexOf('id="verification-quotas"');
    const standardsAt = homePage.indexOf('id="engineering-standards"');
    const workspaceAt = homePage.indexOf('id="workspace"');
    expect(relayAt).toBeGreaterThan(-1);
    expect(smAt).toBeGreaterThan(relayAt);
    expect(counselAt).toBeGreaterThan(smAt);
    expect(controlsAt).toBeGreaterThan(counselAt);
    expect(standardsAt).toBeGreaterThan(controlsAt);
    expect(workspaceAt).toBeGreaterThan(standardsAt);

    const smBand = homePage.slice(smAt, counselAt);
    expect(smBand).toContain('aria-labelledby="specs-memory-heading"');
    expect(smBand).toContain("Built-in Specs and Project Memory");
    expect(smBand).toContain("Native Specs");
    expect(smBand).toContain("Project Memory");
    expect(smBand).toContain("Auto-attached, blind-safe");
    expect(smBand).toContain("clean harness session");
    expect(smBand).toContain("isolated per project");
    expect(smBand).toContain("<SpecsAndMemory");

    const counselBand = homePage.slice(counselAt, controlsAt);
    expect(counselBand).toContain('class="fact-list counsel-list"');
    expect(counselBand).toContain("counselExamples.map");
    expect(homePage).toContain('icon: "/harness-icons/codex.png"');
    expect(homePage).toContain('icon: "/harness-icons/claude-code.svg"');
    expect(homePage).toContain('icon: "/harness-icons/pi.svg"');
    expect(counselBand).toContain('<span class="counsel-harness-eg"><span class="sr-only">(</span>e.g.</span>');
    expect(counselBand).toContain('alt=""');

    const controlsBand = homePage.slice(controlsAt, standardsAt);
    expect(controlsBand).toContain('aria-labelledby="controls-heading"');
    expect(controlsBand).toContain("Browser Use &amp; Computer Use: Native or ConsensFlow");
    expect(controlsBand).toContain('slot="host-capabilities"');
    expect(controlsBand).toContain("Quota visibility &amp; automatic recovery");
    expect(controlsBand).toContain('slot="quota-management"');

    const standardsBand = homePage.slice(standardsAt, workspaceAt);
    expect(standardsBand).toContain('aria-labelledby="standards-heading"');
    expect(standardsBand).toContain("Engineering standards and transparent role prompts");
    expect(standardsBand).toContain("Software Engineering Best Practices &amp; custom rules per role");
    expect(standardsBand).toContain('slot="global-rules-standards"');
    expect(standardsBand).toContain("Inspect every built-in role prompt, with zero black box");
    expect(standardsBand).toContain('slot="global-rules-builtin"');

    expect(specsMemoryDiagram).toContain('role="img"');
    expect(specsMemoryDiagram).toContain("aria-labelledby={`${titleId} ${descId}`}");
    expect(specsMemoryDiagram).toContain(">Native Specs</text>");
    expect(specsMemoryDiagram).toContain(">Project Memory</text>");
    expect(specsMemoryDiagram).toContain(">Regular task runs</text>");
    expect(specsMemoryDiagram).toContain(">Blind review tasks</text>");
    expect(specsMemoryDiagram).toContain(">withheld</text>");
    expect(specsMemoryDiagram).toContain("data-md-ascii");
    expect(specsMemoryDiagram).not.toMatch(/\bstyle=/i);

    const ascii = specsMemoryDiagram.slice(
      specsMemoryDiagram.indexOf("const ascii = `") + "const ascii = `".length,
      specsMemoryDiagram.indexOf("`;\n---"),
    );
    const lines = ascii.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(16);
    expect(new Set(lines.slice(0, 7).map((line) => line.length)).size).toBe(1);
    expect(new Set(lines.slice(9, 17).map((line) => line.length)).size).toBe(1);
    expect(new Set(lines.slice(18, 21).map((line) => line.length)).size).toBe(1);
  });

  it("places the single Remote Machines spotlight immediately after #workspace with accurate SSH/ports and optional-local copy", () => {
    const workspaceAt = homePage.indexOf('id="workspace"');
    const remoteAt = homePage.indexOf('id="remote-machines"');
    const terminalsAt = homePage.indexOf('id="real-terminals"');
    expect(workspaceAt).toBeGreaterThan(-1);
    expect(remoteAt).toBeGreaterThan(workspaceAt);
    expect(terminalsAt).toBeGreaterThan(remoteAt);

    const remoteBand = homePage.slice(remoteAt, terminalsAt);
    expect(remoteBand).toContain('aria-labelledby="remote-heading"');
    expect(remoteBand).toContain("Your agents run on one machine. You work from another.");
    expect(remoteBand).toMatch(
      /Keep your projects, files, board, and history on a workstation or server\. Install and sign in to your coding\s+tools there\. Connect from the ConsensFlow desktop app over SSH\. Close your laptop and your agents keep running\s+on the host\. Reconnect later to see their progress\./,
    );
    expect(remoteBand).toMatch(/running everything locally on one computer is fully supported/i);
    expect(remoteBand).toMatch(/existing SSH access, with no extra ports opened for ConsensFlow/i);
    expect(remoteBand).toContain("<RemoteSeparation");
    expect(remoteBand).toContain('slot="remote-machines"');
    expect(remoteBand).toMatch(
      /<strong>Working entirely remotely\?<\/strong> All you need on your laptop is the desktop app and SSH access\.\s+Choose &lsquo;\+ Add machine&hellip;&rsquo;, enter your SSH host, then select &lsquo;Install &amp;\s+connect&rsquo; to install the ConsensFlow host\. Your coding tools run on the remote machine\./,
    );

    // No vague "no open ports" / "no inbound ports" phrasing and no duplicate Remote Machines row later on the page.
    expect(homePage).not.toMatch(/no open ports|no inbound ports/i);
    const afterTerminals = homePage.slice(terminalsAt);
    expect(afterTerminals).not.toMatch(/id="remote-heading"|slot="remote-machines"/);
  });

  it("draws the two-machine SSH separation diagram cleanly with accessible semantics and aligned ASCII mirror", () => {
    expect(remoteDiagram).toContain('role="group"');
    expect(remoteDiagram).toContain("aria-labelledby={titleId}");
    expect(remoteDiagram).toContain("aria-describedby={descId}");
    expect(remoteDiagram).toContain("Your laptop or desktop");
    expect(remoteDiagram).toContain("macOS · Windows");
    expect(remoteDiagram).toContain("ConsensFlow desktop app");
    expect(remoteDiagram).toContain("Existing SSH");
    expect(remoteDiagram).toContain("No extra ConsensFlow ports");
    expect(remoteDiagram).toContain("Remote host");
    expect(remoteDiagram).toContain("macOS · Windows · headless Linux");
    expect(remoteDiagram).toContain("data-md-ascii");
    expect(remoteDiagram).not.toMatch(/\bstyle=/i);

    const ascii = remoteDiagram.slice(
      remoteDiagram.indexOf("const ascii = `") + "const ascii = `".length,
      remoteDiagram.indexOf("`;\n---"),
    );
    const lines = ascii.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(10);
    expect(new Set(lines.map((line) => line.length)).size).toBe(1);
  });

  it("wires every imported capture, and no other", () => {
    const wired = [
      ...slotsIn(homePage),
      ...slotsIn(boardDemo),
      ...TEAM_SETUPS.map((setup) => setup.screen.slot),
      ...LAYOUT_CONTROLS.map((entry) => entry.screen.slot),
    ];
    const imported = Object.keys(screensJson.screens).sort();
    expect(imported).toHaveLength(19);
    expect([...new Set(wired)].sort()).toEqual(imported);
    expect(slotsIn(homePage)).toEqual([
      "hero-team",
      "counsel-workspace",
      "host-capabilities",
      "quota-management",
      "global-rules-standards",
      "global-rules-builtin",
      "remote-machines",
      "switch-harness",
      "team-setup",
    ]);
    expect(homePage).toMatch(/slot="hero-team"\s+ratio="9\/5"\s+priority=\{true\}/);
  });

  it("shows the machine menu as captured: open on this computer, never switched to a remote machine", () => {
    const remote = homePage.slice(homePage.indexOf('slot="remote-machines"'), homePage.indexOf('id="real-terminals"'));
    expect(remote).toContain('alt="The machine menu open in the top bar while the app is connected to Local, this macOS computer.');
    expect(remote).toContain("Build box (Linux), GPU runner (Linux), and Windows studio (Windows), then Add machine, Machine settings, and Check for updates.");
    expect(remote).toContain('caption="The machine menu, open while connected to this computer (Local): three SSH machines are configured and one click away."');
    expect(remote).not.toMatch(/SSH-connected|connected (?:to|over) (?:a |an )?(?:remote|SSH|Build box|GPU runner|Windows studio)|switched to/i);
  });

  it("clarifies in Before you start which machine needs coding harnesses without duplicating the SSH install steps", () => {
    const before = homePage.slice(homePage.indexOf('id="before-you-start"'), homePage.indexOf("<CompanionStrip"));
    expect(before).toMatch(
      /Install and sign in to at least one supported harness CLI on the machine\s+where your agents run — locally, or only on the remote host if you work exclusively over SSH\./,
    );
    expect(before).toMatch(/Linux is supported\s+as a headless remote host only\./);
    expect(before).not.toMatch(/Add machine|Install &amp; connect/i);
  });

  it("lists the team the pinned release ships: a Chief, 0–3 Counsels, and 6 tiered task roles", () => {
    const roles = homePage.slice(homePage.indexOf('id="roles"'), homePage.indexOf('id="before-you-start"'));
    expect(roles).toContain(
      "One Chief, up to 3 optional Counsels, and 6 tiered task roles across four tiers (Light, Standard, Complex,",
    );
    const rows = [...roles.matchAll(/<dt class="role-name">([^<]+)<\/dt>\s*<dd class="role-count[^"]*">([^<]+)<\/dd>/g)].map((match) => [match[1], match[2]]);
    expect(rows).toEqual([
      ["Chief", "Always 1"],
      ["Counsel", "0–3"],
      ["6 tiered roles", "1×–5× per tier"],
    ]);
    expect(roles).toMatch(
      /Worker, Frontend Designer, Architect \/ Advisor, Reviewer, Tester, and Image Designer/,
    );
    expect(roles).toMatch(
      /up to 3 independent, private, read-only advisors\. Counsels stay isolated from each other, and\s+each one&rsquo;s drafts for the Chief wait for your approval\./,
    );
    expect(roles).toContain("up to 5 members per tier, per role");
    expect(roles).toMatch(/different LLM inside a\s+different real native harness/);
    expect(roles).toMatch(/same role and tier can each run a different LLM in a different native harness/);
    expect(homePage).toContain("preserving each harness&rsquo;s own strengths and capabilities");
    expect(homePage).toMatch(/Every single seat &mdash; the Chief, each\s+Counsel, and each individual team member &mdash; can run a\s+different LLM in a different native harness/);
  });

  it("draws that team: three isolated Counsels, one Chief, and 6 tiered task roles with no Leads", () => {
    expect(teamDiagram).toContain('text-anchor="middle">0–3 optional</text>');
    expect(teamDiagram).toContain("const counselSlots = [46, 144, 242] as const;");
    expect(teamDiagram).toContain("{`Counsel ${index + 1}`}");
    expect(teamDiagram).toContain("│ [1] x [2] x [3]      │");
    expect(teamDiagram).toContain("│ Counsel (0–3)        │");
    expect(teamDiagram).toContain('text-anchor="middle">6 tiered · 1×–5×</text>');
    expect(teamDiagram).toContain("Worker · Frontend · Architect · Reviewer · Tester · Image Designer");
    expect(teamDiagram).toContain("│ Team roles — 6 tiered (1x–5x per tier)   │");
    expect(teamDiagram).not.toMatch(/\bleads?\b/i);
    // The ASCII mirror stays a drawing: every row of a tier of boxes is as wide as the tier's top edge.
    const ascii = teamDiagram.slice(teamDiagram.indexOf("const ascii = `") + "const ascii = `".length, teamDiagram.indexOf("`;\n---"));
    const lines = ascii.split("\n");
    expect(new Set(lines.slice(6, 11).map((line) => line.length)).size).toBe(1);
    expect(new Set(lines.slice(14, 20).map((line) => line.length)).size).toBe(1);
  });

  it("keeps every retired role and count off the page, its demos and its diagrams", () => {
    const retired = /own hands|\bresearcher|\bintegrator|\b(?:7|seven|8|eight) (?:task )?roles\b|\b5 tiered\b|\bfive tiered\b|\barchitect, advisor\b|\bfrontend, architect\b|\blead[s0-9]?\b|@lead/i;
    for (const source of [
      homePage.replace(/kept-lead/g, ""),
      teamDemo,
      layoutDemo,
      boardDemo,
      remoteDiagram,
      specsMemoryDiagram,
      teamDiagram,
      readText("src/core/workspace-demos.ts"),
      readText("src/components/Relay.astro"),
    ]) {
      expect(source).not.toMatch(retired);
    }
  });
});

describe("delegated stock review", () => {
  it("takes the reader from the task to private review before team sizing", () => {
    expect(homePage).toMatch(/<Relay \/>[\s\S]*href="\/ai-code-review\/#example"[\s\S]*id="counsel"[\s\S]*<WorkspaceToggle \/>/);
    expect(readText("src/pages/ai-code-review/index.astro")).toContain('id="example"');
  });
});

// The home page's two zero-JS demos (src/core/workspace-demos.ts) and the styles that drive them: who is on a project
// stays apart from which panes show, both folded rails peek, and one folder's several projects lead their own band.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LAYOUT_CONTROLS, TEAM_GOAL, TEAM_SETUPS, TEAM_SWITCHES } from "../src/core/workspace-demos.ts";

const root = new URL("../", import.meta.url);
const readText = (path: string): string => readFileSync(new URL(path, root), "utf8");
const homePage = readText("src/pages/index.astro");
const homeCss = readText("src/styles/home.css");
const teamDemo = readText("src/components/WorkspaceToggle.astro");

/** Every distinct match of a pattern's first group in the home styles. */
function inCss(pattern: RegExp): string[] {
  return [...new Set([...homeCss.matchAll(pattern)].map((match) => match[1] ?? ""))].sort();
}

describe("team demo", () => {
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
      expect(setup.works.who, setup.key).toBe(setup.team ? "Leads and task roles" : "The Chief");
      expect(setup.works.who + setup.works.how, setup.key).not.toMatch(/counsel/i);
      expect(/counsel/i.test(setup.reviews.who), setup.key).toBe(setup.counsel);
    }
  });

  it("names no pane: a project has its Board at every team size", () => {
    for (const words of teamWords) expect(words).not.toMatch(/\b(?:board|terminals|projects|pane|rail)s?\b/i);
    expect(teamDemo).not.toMatch(/\b(?:Board|Terminals)\b/);
    expect(homeCss).not.toMatch(/\.ws-(?:col|stage)\b/);
  });

  it("gives Counsel no count", () => {
    for (const words of teamWords) {
      expect(words).not.toMatch(/\d|counsels/i);
      if (/counsel/i.test(words)) expect(words).not.toMatch(/\b(?:one|two|three|several|multiple|up to)\b/i);
    }
  });

  it("styles exactly the setups and switches it has", () => {
    expect(inCss(/\.ws-setup-(?!name\b)([a-z-]+)/g)).toEqual(TEAM_SETUPS.map((setup) => setup.key).sort());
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

  it("styles exactly the controls it has", () => {
    const keys = LAYOUT_CONTROLS.map((entry) => entry.key).sort();
    expect(inCss(/#pv-([a-z-]+)/g)).toEqual(keys);
    expect(inCss(/\.pv-note-([a-z-]+)/g)).toEqual(keys);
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
    for (const id of ["remote-heading", "switch-heading", "history-heading"]) {
      expect(homePage).toContain(`aria-labelledby="${id}"`);
      expect(homePage).toContain(`<h2 class="capability-title" id="${id}">`);
    }
  });
});

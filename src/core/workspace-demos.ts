// The words of the home page's two zero-JS demos, and the real capture each of their states shows. The two are kept
// apart, as they are in the app: the team demo (`WorkspaceToggle`) says who is on a project, the layout demo
// (`PaneVisibilityShowcase`) says which panes show. A project has its Board at every team size, so a team setup's
// own words name no pane: only the description of its capture does.

/** A real capture of the app: its slot in `src/data/screens.json`, and what it shows. */
export interface DemoScreen {
  slot: string;
  alt: string;
  summary: string;
}

/** One side of a setup: who does it, and how. */
export interface Duty {
  who: string;
  how: string;
}

/** One way to staff a project: the Chief, with or without private Counsel and a Team. */
export interface TeamSetup {
  key: string;
  counsel: boolean;
  team: boolean;
  name: string;
  works: Duty;
  reviews: Duty;
  screen: DemoScreen;
}

/** The goal all four setups are shown working on: the one their captures were taken on. */
export const TEAM_GOAL = "Show which pantry items expire soon";

/** What a project adds to its Chief: each a switch, with its position at rest. */
export const TEAM_SWITCHES = [
  { key: "counsel", label: "Private Counsel", hint: "1–3 independent read-only advisors", on: false },
  { key: "team", label: "Team", hint: "Task roles that build, review, and test", on: true },
] as const;

const CHIEF_WORKS = { who: "The Chief", how: "Directly in its own terminal, start to finish." } as const;
const TEAM_WORKS = {
  who: "The Team",
  how: "Worker, Frontend Designer, Architect / Advisor, Reviewer, Tester, and Image Designer roles, each in its own terminal, on tasks the Chief delegates.",
} as const;

export const TEAM_SETUPS = [
  {
    key: "chief",
    counsel: false,
    team: false,
    name: "Chief only",
    works: CHIEF_WORKS,
    reviews: { who: "You", how: "The Chief reports straight back to you. No team overhead when one agent is enough." },
    screen: {
      slot: "config-01-chief-only",
      alt: "ConsensFlow 4 running a project with a Chief only: the Chief of Staff pane, on Claude Code, fills the full width to summarize its plan for “Show which pantry items expire soon” with no team, while Projects on the left and the Board on the right are both folded to side rails.",
      summary: "Chief only: the Chief of Staff takes the full width to plan the goal directly, with Projects and Board folded to side rails.",
    },
  },
  {
    key: "counsel",
    counsel: true,
    team: false,
    name: "Chief + Private Counsel",
    works: CHIEF_WORKS,
    reviews: {
      who: "You, with private Counsel",
      how: "Plan features or review changes with 1–3 independent Counsels. Each drafts separately for the Chief, and every draft waits for your approval.",
    },
    screen: {
      slot: "config-02-chief-counsel",
      alt: "The same project with three private Counsels and no team: @counsel on Codex, @counsel2 on Claude Code, and @counsel3 on Codex are stacked on the left giving read-only second opinions beside the Chief of Staff on the right, while Projects on the left and the Board on the right are both folded to side rails.",
      summary: "Chief + Private Counsel: three read-only Counsel panes on the left and the Chief of Staff on the right, with Projects and Board folded to side rails.",
    },
  },
  {
    key: "team",
    counsel: false,
    team: true,
    name: "Chief + Team",
    works: TEAM_WORKS,
    reviews: {
      who: "Reviewer, Tester, and the Chief",
      how: "Reviewer and Tester roles check delegated work; the Chief reviews each result.",
    },
    screen: {
      slot: "config-03-chief-team",
      alt: "The same project with a Team and no Counsel: the Chief of Staff reports both delegated phases built and checked, beside a six-column Board with rows for a Worker, a Frontend Designer, and an Architect / Advisor, their task cards in Finished.",
      summary: "Chief + Team: the Chief of Staff beside a six-column Board with rows for a Worker, a Frontend Designer, and an Architect / Advisor.",
    },
  },
  {
    key: "full",
    counsel: true,
    team: true,
    name: "Chief + Private Counsel + Team",
    works: TEAM_WORKS,
    reviews: {
      who: "The Team, then you with Counsel",
      how: "The Team checks its work. Plan ahead or get a second opinion from up to 3 Counsels.",
    },
    screen: {
      slot: "config-04-full-team",
      alt: "The same project with three private Counsel panes, the Chief of Staff, and a compact Board that groups the Team by role: a Worker, a Frontend Designer, and an Architect / Advisor, with task cards queued, working, and done.",
      summary: "Chief + Private Counsel + Team: three Counsel panes, the Chief of Staff, and a compact Board that groups the Team by role.",
    },
  },
] as const satisfies readonly TeamSetup[];

/** The layout controls, in the picker's order. Projects and Board each fold to a rail, and each rail peeks. */
export const LAYOUT_CONTROLS = [
  {
    key: "rails",
    label: "Folded rails",
    title: "Folded rails",
    text: "Fold Projects and Board into thin vertical rails so the terminals you are working in get the full width.",
    screen: {
      slot: "pane-folded-rails",
      alt: "Workspace with Projects and Board folded to thin rails at its left and right edges, leaving the full width to three Counsel panes and the Chief of Staff.",
      summary: "Projects and Board folded to rails; three Counsel panes and the Chief of Staff share the full width.",
    },
  },
  {
    key: "peek-projects",
    label: "Projects peek",
    title: "Hover to peek at Projects",
    text: "Hover the folded Projects rail to peek at your project list. It floats over the workspace, so your terminals never shift or reflow.",
    screen: {
      slot: "pane-peek-projects",
      alt: "The project list floating out of the folded Projects rail, over the Counsel panes: two active projects, a closed one, and an archived one, while the Chief of Staff pane keeps its place.",
      summary: "The project list floating out of the folded Projects rail, over the Counsel panes.",
    },
  },
  {
    key: "peek-board",
    label: "Board peek",
    title: "Hover to peek at the Board",
    text: "Hover the folded Board rail to peek at task progress. Like Projects, the Board floats over the workspace, so your terminals never shift or reflow.",
    screen: {
      slot: "pane-peek-board",
      alt: "The six-column Board floating out of its folded rail, over the Chief and part of the Counsel panes, with rows for Workers, Frontend Designers, and Architects / Advisors; the panes under it keep their place.",
      summary: "The six-column Board floating out of its folded rail, over the Chief and part of the Counsel panes.",
    },
  },
  {
    key: "board",
    label: "Expanded Board",
    title: "Open Projects, expanded Board",
    text: "Open the Projects sidebar to move between the projects that share a folder, and fold Counsel to a rail: the Board then has room to grow from its compact list, grouped by role, into the full six-column board.",
    screen: {
      slot: "pane-multi-project-sidebar",
      alt: "Workspace with the Projects sidebar open on four projects that share one folder, Counsel folded to a rail, the Chief of Staff, and the Board expanded to six columns with a row for each team member.",
      summary: "Projects sidebar open on four projects, Counsel folded to a rail, the Chief of Staff, and the six-column Board.",
    },
  },
  {
    key: "counsel",
    label: "Counsel collapse",
    title: "Individual Counsel collapse",
    text: "Collapse any single Counsel pane down to its header while its session stays live; the Counsels beside it take the room.",
    screen: {
      slot: "pane-counsel-collapse",
      alt: "Three Counsel panes with the middle one, @counsel2, collapsed to its header line, while @counsel and @counsel3 stay open beside the Chief of Staff and the compact Board.",
      summary: "One of three Counsel panes collapsed to its header line; the other two stay open beside the Chief of Staff.",
    },
  },
  {
    key: "terminals",
    label: "Terminals",
    title: "On-demand Terminals",
    text: "Open the Terminals column beside the Board to inspect or steer active roles, then tuck it back when done.",
    screen: {
      slot: "pane-terminals-column",
      alt: "The Terminals column open to the right of the compact Board, showing live member terminals, with Projects and Counsel folded to rails and the Chief of Staff on the left.",
      summary: "The Terminals column open beside the compact Board, with live member terminals.",
    },
  },
] as const satisfies readonly { key: string; label: string; title: string; text: string; screen: DemoScreen }[];

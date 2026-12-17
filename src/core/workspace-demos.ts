// The words of the home page's two zero-JS demos. They are kept apart, as they are in the app: the team demo
// (`WorkspaceToggle`) says who is on a project, the layout demo (`PaneVisibilityShowcase`) says which panes show.
// A project has its Board at every team size, so no team setup names a pane.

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
}

/** The goal all four setups are shown working on. */
export const TEAM_GOAL = "Add CSV export to reports";

/** What a project adds to its Chief: each a switch, with its position at rest. */
export const TEAM_SWITCHES = [
  { key: "counsel", label: "Private Counsel", hint: "Read-only second opinions", on: false },
  { key: "team", label: "Team", hint: "Leads and task roles", on: true },
] as const;

const CHIEF_WORKS: Duty = { who: "The Chief", how: "Directly in its own terminal, start to finish." };
const TEAM_WORKS: Duty = { who: "Leads and task roles", how: "Each in its own terminal, on tasks the Chief delegates." };

export const TEAM_SETUPS: readonly TeamSetup[] = [
  {
    key: "chief",
    counsel: false,
    team: false,
    name: "Chief only",
    works: CHIEF_WORKS,
    reviews: { who: "You", how: "The Chief reports straight back to you. No team overhead when one agent is enough." },
  },
  {
    key: "counsel",
    counsel: true,
    team: false,
    name: "Chief + Private Counsel",
    works: CHIEF_WORKS,
    reviews: {
      who: "You, with private Counsel",
      how: "Ask Counsel for a read-only second opinion from an agent that isn’t doing the work.",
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
  },
  {
    key: "full",
    counsel: true,
    team: true,
    name: "Chief + Private Counsel + Team",
    works: TEAM_WORKS,
    reviews: {
      who: "The team, then you with Counsel",
      how: "The team checks its own work; ask Counsel for an independent, read-only evaluation.",
    },
  },
];

/** The layout controls, in the picker's order. Projects and Board each fold to a rail, and each rail peeks. */
export const LAYOUT_CONTROLS = [
  {
    key: "rails",
    label: "Folded rails",
    title: "Folded rails",
    text: "Fold Projects and Board into thin vertical rails so the terminals you are working in get the full width.",
  },
  {
    key: "peek-projects",
    label: "Projects peek",
    title: "Hover to peek at Projects",
    text: "Hover the folded Projects rail to peek at your project list. It floats over the workspace, so your terminals never shift or reflow.",
  },
  {
    key: "peek-board",
    label: "Board peek",
    title: "Hover to peek at the Board",
    text: "Hover the folded Board rail to peek at task progress. Like Projects, the Board floats over the workspace, so your terminals never shift or reflow.",
  },
  {
    key: "board",
    label: "Board size",
    title: "Compact or expanded Board",
    text: "Narrow, the Board is a compact side rail grouped by role. Give it room and it opens into the full six-column board.",
  },
  {
    key: "counsel",
    label: "Counsel collapse",
    title: "Individual Counsel collapse",
    text: "Collapse any single Counsel pane out of the way while its session stays live.",
  },
  {
    key: "terminals",
    label: "Terminals",
    title: "On-demand Terminals",
    text: "Open the Terminals column beside the Board to inspect or steer active roles, then tuck it back when done.",
  },
] as const;

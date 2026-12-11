// The shape of `src/data/compare.json`, the facts behind the /compare/ table (SPEC §6.2, WEB-07). Every cell carries
// its value, an https:// source a reader can open, and the date it was checked. The dataset compares exactly five
// tools (ConsensFlow 4, Orca, T3 Code, bb, cmux) and never names the two excluded ones; rows about capabilities
// ConsensFlow 4 does not ship read exactly "No" in its column (SPEC §2). Pure: no I/O.
import { z } from "zod";

/** The compared tools, in column order. ConsensFlow 4 first; nothing else, ever (SPEC decision A3). */
export const COMPARE_TOOL_KEYS = ["cf4", "orca", "t3code", "bb", "cmux"] as const;
export type CompareToolKey = (typeof COMPARE_TOOL_KEYS)[number];

/** The tools SPEC §6.2 excludes from the comparison; neither may appear anywhere in the dataset. */
export const EXCLUDED_TOOLS = /\b1code\b|vibe\s*kanban/i;

/**
 * Rows about capabilities ConsensFlow 4 does not ship (SPEC §2 "Unshipped claims"): each must exist, and its
 * ConsensFlow 4 cell must read exactly "No".
 */
export const CF4_NO_ROW_IDS = ["phone-control", "embedded-browser", "diff-review"] as const;

const COMPUTER_USE = /\bcomputer use\b/i;

/**
 * SPEC §2 terms no compare cell value or tool name may contain (row labels are exempt: a row may be named after an
 * unshipped capability, as long as ConsensFlow 4's cell says "No"; {@link ROW_ALLOWED_TERMS} grants the one row-level
 * exception). WEB-10's check-site.ts enforces the full rule on
 * the built page; this keeps the data itself clean at build time.
 */
export const COMPARE_DENIED_TERMS: readonly RegExp[] = [
  /\bCF4_[A-Z_]+/i,
  /\bCHISEL_[A-Z_]+/i,
  /\.jsonl\b/i,
  /\bOSC ?7501\b/i,
  /\b(?:no|without) ACP\b/i,
  /\bcooldown\b/i,
  /\bnearest[_-]first\b/i,
  /\buse-backup\b/i,
  /\bfallback order\b/i,
  /\brest timer\b/i,
  /\bCodex[- ]only\b/i,
  /\bchangelog\b/i,
  /\bwhat['’]s new\b/i,
  /\bNew in 4\b/i,
  /\brelease notes\b/i,
  /\b4\.\d+\.\d+/,
  /\.msix\b/i,
  /\bconsulting\b/i,
  /\bpartner(?:ship)?s?\b/i,
  /\bembedded browser\b/i,
  COMPUTER_USE,
  /\bLinux\s+(?:desktop|GUI|app)\b/i,
  /\bmobile app\b/i,
  /\biOS\b/i,
  /\bAndroid\b/i,
  /\bdiff viewer\b/i,
  /\bpull request\b/i,
  /~\/\.consensflow(?!4)/i,
  /\bmigrate\b/i,
  /\bimport from ConsensFlow 3\b/i,
];

/** The terms of {@link COMPARE_DENIED_TERMS} that `text` contains, as their patterns. */
export function deniedTermsIn(text: string): string[] {
  return COMPARE_DENIED_TERMS.filter((pattern) => pattern.test(text)).map(String);
}

/**
 * Denied terms a row may still use because stating them accurately is the row's point. `unmodified-cli-setup` credits
 * browser and computer use to each harness's own setup, which keeps working because ConsensFlow 4 runs the harness
 * CLI unmodified; ConsensFlow 4 itself ships neither (its `embedded-browser` cell still reads "No").
 */
export const ROW_ALLOWED_TERMS: Readonly<Partial<Record<string, readonly RegExp[]>>> = {
  "unmodified-cli-setup": [COMPUTER_USE],
};

/** The terms of {@link COMPARE_DENIED_TERMS} a cell of row `rowId` contains, less those {@link ROW_ALLOWED_TERMS} grants it. */
export function deniedTermsInCell(rowId: string, text: string): string[] {
  const allowed = new Set((ROW_ALLOWED_TERMS[rowId] ?? []).map(String));
  return deniedTermsIn(text).filter((term) => !allowed.has(term));
}

/** A `YYYY-MM-DD` date. */
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a `YYYY-MM-DD` string names a real calendar day (`2026-02-30` does not). */
export function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// `z.url()` is Zod 4's form of `z.string().url()` (the method form is deprecated): a string that parses as a URL.
const httpsUrl = z
  .url()
  .refine((url) => url.startsWith("https://"), { message: "must be an https:// URL" });

/** One fact: what the table prints, where a reader can confirm it, and when it was last confirmed. */
export const CompareCellSchema = z.strictObject({
  value: z
    .string()
    .min(1)
    .refine((value) => value.trim() === value && value.trim() !== "", { message: "value must be non-blank and trimmed" }),
  source: httpsUrl,
  checked: z
    .string()
    .regex(ISO_DATE, { message: "checked must be YYYY-MM-DD" })
    .refine(isCalendarDate, { message: "checked must be a real calendar date" }),
});
export type CompareCell = z.infer<typeof CompareCellSchema>;

/** A compared tool: its name, homepage and source repository (column header links). */
export const CompareToolSchema = z.strictObject({
  name: z.string().min(1),
  homepage: httpsUrl,
  repository: httpsUrl.refine((url) => url.startsWith("https://github.com/"), { message: "repository must be on github.com" }),
});
export type CompareTool = z.infer<typeof CompareToolSchema>;

/** One cell per tool: exactly the five tool keys, no more, no fewer. */
const cellsShape = Object.fromEntries(COMPARE_TOOL_KEYS.map((key) => [key, CompareCellSchema])) as Record<
  CompareToolKey,
  typeof CompareCellSchema
>;
const toolsShape = Object.fromEntries(COMPARE_TOOL_KEYS.map((key) => [key, CompareToolSchema])) as Record<
  CompareToolKey,
  typeof CompareToolSchema
>;

/** One compared dimension: a stable id, the row header, and a cell per tool. */
export const CompareRowSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: "id must be kebab-case" }),
  label: z.string().min(1),
  cells: z.strictObject(cellsShape),
});
export type CompareRow = z.infer<typeof CompareRowSchema>;

/** `src/data/compare.json`. */
export const CompareSchema = z
  .strictObject({
    schema: z.literal(1),
    tools: z.strictObject(toolsShape),
    rows: z.array(CompareRowSchema).min(1),
  })
  .refine((data) => !EXCLUDED_TOOLS.test(JSON.stringify(data)), {
    message: "compare.json must not mention 1Code or Vibe Kanban",
    path: [],
  })
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    data.rows.forEach((row, index) => {
      if (seen.has(row.id)) ctx.addIssue({ code: "custom", message: `duplicate row id ${row.id}`, path: ["rows", index, "id"] });
      seen.add(row.id);
      for (const key of COMPARE_TOOL_KEYS) {
        const denied = deniedTermsInCell(row.id, row.cells[key].value);
        if (denied.length) {
          ctx.addIssue({ code: "custom", message: `denied term ${denied.join(", ")}`, path: ["rows", index, "cells", key, "value"] });
        }
      }
    });
    for (const id of CF4_NO_ROW_IDS) {
      const index = data.rows.findIndex((row) => row.id === id);
      const row = data.rows[index];
      if (row === undefined) {
        ctx.addIssue({ code: "custom", message: `row ${id} is required`, path: ["rows"] });
      } else if (row.cells.cf4.value !== "No") {
        ctx.addIssue({ code: "custom", message: `ConsensFlow 4 must read "No" on ${id}`, path: ["rows", index, "cells", "cf4", "value"] });
      }
    }
    for (const key of COMPARE_TOOL_KEYS) {
      const denied = deniedTermsIn(data.tools[key].name);
      if (denied.length) ctx.addIssue({ code: "custom", message: `denied term ${denied.join(", ")}`, path: ["tools", key, "name"] });
    }
  });
export type Compare = z.infer<typeof CompareSchema>;

/** Validates parsed `compare.json` data (throws a `ZodError` on any mismatch). */
export function parseCompare(data: unknown): Compare {
  return CompareSchema.parse(data);
}

/** The most recent `checked` date of any cell: the page's "last checked" date. */
export function lastChecked(compare: Compare): string {
  let latest = "";
  for (const row of compare.rows) {
    for (const key of COMPARE_TOOL_KEYS) {
      const { checked } = row.cells[key];
      if (checked > latest) latest = checked;
    }
  }
  return latest;
}

/** Where a reader proposes a correction to the dataset. */
export const COMPARE_DATA_URL = "https://github.com/ngvoicu/consensflow-site/blob/main/src/data/compare.json";

// WEB-09: import the approved site masters (Owner Gate 1) into the site.
//
//   node scripts/import-shots.ts [--src <dir>] [--out <dir>] [--manifest <file>]
//
// Reads the 15 site masters by name from .shots-masters/alpha34/ (never a glob: the 1920×1080 Store PNGs next to them are for
// the Microsoft Store listing and never enter the site), and for each writes three content-hashed files into
// public/screens/: `<slot>-1200.<hash>.avif`, `<slot>-2400.<hash>.avif` and `<slot>-1200.<hash>.webp` (hash = the first
// 8 hex digits of the SHA-256 of the encoded bytes), then src/data/screens.json for src/components/Screen.astro.
//
// - No metadata: Sharp writes none unless asked, and this script never asks (no EXIF, ICC, XMP or capture data).
// - Terminal text must stay sharp on Retina screens: each file starts at a quality that keeps it so and steps down
//   (by 4) only while it is over its soft budget, never below the legibility floor; a file still over budget at the
//   floor is kept and reported, not blurred further. AVIF keeps full 4:4:4 chroma (coloured text on dark).
// - All-or-nothing, in this order: every master is read and encoded in memory, and the files the current manifest
//   points to are noted, before anything is written; then each new file is written (temp file + rename; a file of the
//   same name and bytes is kept as it is); then the new manifest is written to a temp file and renamed over the old one;
//   only then are retired files deleted. A failure at any step leaves the old manifest and every file it points to.
// - Retired means: not written by this import, and either pointed to by the previous manifest or named exactly as this
//   script names its files (`<slot>-<1200|2400>.<8 hex>.<avif|webp>`). Nothing else in public/screens/ is touched.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";

/** The repository this script belongs to. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The site's screenshot slots (src/components/Screen.astro `ScreenSlot`), each a `<slot>.png` master. */
export const SLOTS = [
  "hero-team",
  "config-01-chief-only",
  "config-02-chief-counsel",
  "config-03-chief-team",
  "config-04-full-team",
  "counsel-workspace",
  "host-capabilities",
  "quota-management",
  "global-rules-standards",
  "global-rules-builtin",
  "pane-folded-rails",
  "pane-peek-projects",
  "pane-peek-board",
  "pane-counsel-collapse",
  "pane-terminals-column",
  "pane-multi-project-sidebar",
  "remote-machines",
  "switch-harness",
  "team-setup",
] as const;
export type Slot = (typeof SLOTS)[number];

/** Owner Gate 1 approval record. Fixed values, so a re-import writes the same manifest. */
export const APPROVED_BY = "owner (approved 2026-12-21)";
export const APPROVED_DATE = "2026-12-21";

/** One encoded variant: its width, starting quality, legibility floor and soft byte budget. */
interface Variant {
  key: "avif1200" | "avif2400" | "webp1200";
  width: 1200 | 2400;
  format: "avif" | "webp";
  quality: number;
  floor: number;
  budget: number;
}

export const VARIANTS: readonly Variant[] = [
  { key: "avif1200", width: 1200, format: "avif", quality: 62, floor: 50, budget: 120 * 1024 },
  { key: "avif2400", width: 2400, format: "avif", quality: 58, floor: 50, budget: 180 * 1024 },
  { key: "webp1200", width: 1200, format: "webp", quality: 80, floor: 72, budget: 120 * 1024 },
];
const QUALITY_STEP = 4;

export interface ScreenEntry {
  avifSrcSet: string;
  webpSrc: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  bytes: { avif1200: number; avif2400: number; webp1200: number };
}

export interface ScreenManifest {
  schema: 1;
  approvedBy: string;
  approvedDate: string;
  screens: Record<Slot, ScreenEntry>;
}

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportError";
  }
}

interface Encoded {
  slot: Slot;
  variant: Variant;
  name: string;
  bytes: Buffer;
  width: number;
  height: number;
  quality: number;
}

const hash8 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex").slice(0, 8);

/** A name this script gives a file: `<slot>-<1200|2400>.<8 hex>.<avif|webp>`, exactly. */
export const GENERATED_NAME = new RegExp(`^(?:${SLOTS.join("|")})-(?:1200|2400)\\.[0-9a-f]{8}\\.(?:avif|webp)$`);

/**
 * The files a manifest points to (bare names under `/screens/`), or none when it is missing or unreadable (then only
 * files named as this script names them are ever retired). A name with a path in it is never taken.
 */
export function referencedFiles(manifestFile: string): Set<string> {
  const names = new Set<string>();
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch {
    return names;
  }
  const screens = typeof data === "object" && data !== null ? (data as { screens?: unknown }).screens : undefined;
  if (typeof screens !== "object" || screens === null) return names;
  for (const entry of Object.values(screens as Record<string, unknown>)) {
    const { avifSrcSet, webpSrc } = (typeof entry === "object" && entry !== null ? entry : {}) as { avifSrcSet?: unknown; webpSrc?: unknown };
    const urls = [
      ...(typeof avifSrcSet === "string" ? avifSrcSet.split(",").map((candidate) => candidate.trim().split(/\s+/)[0] ?? "") : []),
      ...(typeof webpSrc === "string" ? [webpSrc] : []),
    ];
    for (const url of urls) {
      const name = /^\/screens\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(url)?.[1];
      if (name !== undefined && !name.includes("..")) names.add(name);
    }
  }
  return names;
}

let temps = 0;

/**
 * Writes a file whole or not at all: into a new temp file beside it (a dot name the retire rule never matches), then
 * renamed over it. The temp file is removed when anything fails.
 */
function writeAtomic(file: string, data: Buffer | string): void {
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}-${temps++}.import-shots.tmp`);
  try {
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

async function encodeAt(master: Buffer, variant: Variant, quality: number): Promise<{ data: Buffer; width: number; height: number }> {
  const image = sharp(master).resize({ width: variant.width, withoutEnlargement: true, kernel: "lanczos3" });
  const encoded = variant.format === "avif"
    ? image.avif({ quality, effort: 5, chromaSubsampling: "4:4:4" })
    : image.webp({ quality, effort: 6, smartSubsample: true });
  const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** A variant at the highest quality from its start down to its floor that fits the budget (else at the floor). */
async function encodeVariant(slot: Slot, master: Buffer, variant: Variant): Promise<Encoded> {
  let quality = variant.quality;
  let out = await encodeAt(master, variant, quality);
  while (out.data.length > variant.budget && quality - QUALITY_STEP >= variant.floor) {
    quality -= QUALITY_STEP;
    out = await encodeAt(master, variant, quality);
  }
  const name = `${slot}-${variant.width}.${hash8(out.data)}.${variant.format}`;
  return { slot, variant, name, bytes: out.data, width: out.width, height: out.height, quality };
}

/** The masters, read and checked: every slot present, a readable PNG. Fails with the whole list at once. */
async function readMasters(src: string): Promise<Map<Slot, { bytes: Buffer; width: number; height: number }>> {
  const masters = new Map<Slot, { bytes: Buffer; width: number; height: number }>();
  const problems: string[] = [];
  for (const slot of SLOTS) {
    const file = join(src, `${slot}.png`);
    if (!existsSync(file)) {
      problems.push(`${slot}.png: missing`);
      continue;
    }
    try {
      const bytes = readFileSync(file);
      const meta = await sharp(bytes).metadata();
      if (meta.format !== "png" || !meta.width || !meta.height) throw new Error(`not a PNG (${meta.format ?? "unknown"})`);
      await sharp(bytes).stats(); // decodes every pixel: a truncated file fails here
      masters.set(slot, { bytes, width: meta.width, height: meta.height });
    } catch (error) {
      problems.push(`${slot}.png: unreadable (${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim()})`);
    }
  }
  if (problems.length > 0) throw new ImportError(`${src}: ${problems.length} of ${SLOTS.length} site masters missing or unreadable:\n  ${problems.join("\n  ")}`);
  return masters;
}

/** src/data/screens.json, as written: keys in a fixed order, slots sorted, a final newline. */
export function manifestJson(manifest: ScreenManifest): string {
  const screens = Object.fromEntries(Object.keys(manifest.screens).sort().map((slot) => {
    const entry = manifest.screens[slot as Slot];
    return [slot, {
      avifSrcSet: entry.avifSrcSet,
      webpSrc: entry.webpSrc,
      width: entry.width,
      height: entry.height,
      sourceWidth: entry.sourceWidth,
      sourceHeight: entry.sourceHeight,
      bytes: { avif1200: entry.bytes.avif1200, avif2400: entry.bytes.avif2400, webp1200: entry.bytes.webp1200 },
    }];
  }));
  return `${JSON.stringify({ schema: manifest.schema, approvedBy: manifest.approvedBy, approvedDate: manifest.approvedDate, screens }, null, 2)}\n`;
}

export interface ImportPaths {
  src: string;
  out: string;
  manifest: string;
}

export function defaultPaths(): ImportPaths {
  return { src: join(ROOT, ".shots-masters", "alpha34"), out: join(ROOT, "public", "screens"), manifest: join(ROOT, "src", "data", "screens.json") };
}

export interface ImportResult {
  manifest: ScreenManifest;
  files: Encoded[];
  removed: string[];
  sources: Map<Slot, { width: number; height: number }>;
}

export async function importShots(paths: ImportPaths): Promise<ImportResult> {
  const masters = await readMasters(paths.src);
  const store = existsSync(paths.out) ? readdirSync(paths.out).filter((name) => /^store-/i.test(name) || /\.png$/i.test(name)) : [];
  if (store.length > 0) throw new ImportError(`${paths.out}: holds files that never belong to the site (Store PNGs or raw PNGs): ${store.join(", ")}`);
  const files: Encoded[] = [];
  for (const slot of SLOTS) {
    const master = masters.get(slot)!;
    for (const variant of VARIANTS) files.push(await encodeVariant(slot, master.bytes, variant));
  }

  const previous = referencedFiles(paths.manifest);

  const screens = {} as Record<Slot, ScreenEntry>;
  const sources = new Map<Slot, { width: number; height: number }>();
  for (const slot of SLOTS) {
    const master = masters.get(slot)!;
    sources.set(slot, { width: master.width, height: master.height });
    const of = (key: Variant["key"]): Encoded => files.find((file) => file.slot === slot && file.variant.key === key)!;
    const [small, large, webp] = [of("avif1200"), of("avif2400"), of("webp1200")];
    screens[slot] = {
      avifSrcSet: `/screens/${small.name} ${small.width}w, /screens/${large.name} ${large.width}w`,
      webpSrc: `/screens/${webp.name}`,
      width: large.width,
      height: large.height,
      sourceWidth: master.width,
      sourceHeight: master.height,
      bytes: { avif1200: small.bytes.length, avif2400: large.bytes.length, webp1200: webp.bytes.length },
    };
  }
  const manifest: ScreenManifest = { schema: 1, approvedBy: APPROVED_BY, approvedDate: APPROVED_DATE, screens };

  // 1. The new files (content-hashed: one already there with the same bytes is the same file).
  mkdirSync(paths.out, { recursive: true });
  for (const file of files) {
    const target = join(paths.out, file.name);
    if (existsSync(target) && statSync(target).isFile() && readFileSync(target).equals(file.bytes)) continue;
    writeAtomic(target, file.bytes);
  }
  // 2. The manifest, swapped in whole: until this rename the old one still points to files that all exist.
  mkdirSync(dirname(paths.manifest), { recursive: true });
  writeAtomic(paths.manifest, manifestJson(manifest));
  // 3. Only now, the retired files: the previous manifest's, or this script's by name, never one just written.
  const fresh = new Set(files.map((file) => file.name));
  const removed = readdirSync(paths.out).filter(
    (name) => !fresh.has(name) && (previous.has(name) || GENERATED_NAME.test(name)) && statSync(join(paths.out, name)).isFile(),
  );
  for (const name of removed) rmSync(join(paths.out, name), { force: true });
  return { manifest, files, removed, sources };
}

/** The import as a table: one row per file, with its size, quality and soft budget. */
export function report(result: ImportResult): string {
  const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`;
  const rows = result.files.map((file) => {
    const source = result.sources.get(file.slot)!;
    const within = file.bytes.length <= file.variant.budget;
    return [
      file.slot,
      file.variant.key,
      `${source.width}×${source.height}`,
      `${file.width}×${file.height}`,
      kb(file.bytes.length),
      `q${file.quality}${file.quality === file.variant.floor && !within ? " (floor)" : ""}`,
      within ? `ok ≤ ${kb(file.variant.budget)}` : `OVER ${kb(file.variant.budget)} (kept for legibility)`,
    ];
  });
  const head = ["slot", "variant", "master", "W×H", "bytes", "quality", "soft budget"];
  const widths = head.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]!.length)));
  const line = (cells: readonly string[]): string => cells.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd();
  return [line(head), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n");
}

const USAGE = "usage: node scripts/import-shots.ts [--src <dir>] [--out <dir>] [--manifest <file>]";

export function parseArgs(args: readonly string[]): ImportPaths & { help: boolean } {
  const paths = { ...defaultPaths(), help: false };
  const options = { "--src": "src", "--out": "out", "--manifest": "manifest" } as const;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";
    const value = args[at + 1];
    if (arg === "--help" || arg === "-h") {
      paths.help = true;
    } else if (arg in options && value !== undefined) {
      paths[options[arg as keyof typeof options]] = resolve(value);
      at++;
    } else {
      throw new ImportError(`unknown or incomplete argument ${JSON.stringify(arg)}\n${USAGE}`);
    }
  }
  return paths;
}

async function main(): Promise<number> {
  try {
    const paths = parseArgs(process.argv.slice(2));
    if (paths.help) {
      console.log(USAGE);
      return 0;
    }
    const result = await importShots(paths);
    console.log(report(result));
    const over = result.files.filter((file) => file.bytes.length > file.variant.budget).length;
    console.log(`import-shots: ${result.files.length} files in ${relative(process.cwd(), paths.out) || "."}, ${result.removed.length} stale removed, ${over} over soft budget; wrote ${relative(process.cwd(), paths.manifest)}`);
    return 0;
  } catch (error) {
    console.error(`import-shots: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isMain()) process.exitCode = await main();

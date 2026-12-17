// WEB-09: the site's two 1200×630 social cards, public/og/default.png and public/og/compare.png.
//
//   node scripts/og-card.ts [--renderer auto|chrome|sharp]
//
// One SVG layout per card (CF4 tokens: #09090b canvas, one top-left violet wash, #27272a hairlines, #fafafa display
// type, #a1a1aa subtitle, #a78bfa eyebrow, the app mark in a rounded tile, the site's address). Lines are broken by
// hand, so the layout is the same whoever draws it:
//   - chrome (default when Chrome is installed): headless Chrome draws the SVG with the site's own Geist font from
//     node_modules/@fontsource-variable/geist; CHROME_PATH picks the browser;
//   - sharp (fallback, e.g. CI without Chrome): librsvg draws the same SVG with the system's sans-serif.
// Either way Sharp re-encodes the result: exactly 1200×630 or the script fails, no metadata, palette PNG.
// The cards carry no version, no person's data and no raster art but the app's own mark.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";

/** The repository this script belongs to. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WIDTH = 1200;
export const HEIGHT = 630;

export interface Card {
  /** The file under public/og/. */
  name: string;
  eyebrow: string;
  /** The headline, one entry per line. */
  headline: readonly string[];
  /** The subtitle, one entry per line. */
  subtitle: readonly string[];
}

export const CARDS: readonly Card[] = [
  {
    name: "default.png",
    eyebrow: "Free and open source",
    headline: ["One agent or an entire", "AI team. Your choice."],
    subtitle: ["Claude Code, Codex, Pi, Devin, Muse Code, and Antigravity", "in real terminals around a shared task board. macOS & Windows."],
  },
  {
    name: "compare.png",
    eyebrow: "Compare",
    headline: ["How ConsensFlow 4 compares"],
    subtitle: ["Neutral, cited comparison against Orca, T3 Code, bb, and cmux."],
  },
];

/** The CF4 tokens the cards use (apps/ui/src/styles/tokens.css, as the site's styles carry them). */
const COLOR = { canvas: "#09090b", wash: "rgb(124,58,237)", washOpacity: 0.22, hairline: "#27272a", text: "#fafafa", muted: "#a1a1aa", eyebrow: "#a78bfa" };
const FONT = "Geist, 'Helvetica Neue', Helvetica, Arial, 'DejaVu Sans', sans-serif";
export const SITE_LABEL = "consensflow.ngvoicu.dev";

const escapeXml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A card's SVG. The text block (eyebrow, headline, subtitle) sits centred between the brand row and the footer rule,
 * whatever number of lines it has; `mark` is the app mark as a PNG data URL (drawn into the SVG only, never the site).
 */
export function cardSvg(card: Card, mark: string): string {
  const pad = 80;
  const headlineSize = 64;
  const headlineLeading = 76;
  const subtitleSize = 28;
  const subtitleLeading = 40;
  const eyebrowSize = 20;
  const ruleY = 526;
  // Heights from the first baseline's cap top to the last baseline, so the block centres optically.
  const blockHeight = eyebrowSize + 44 + (card.headline.length - 1) * headlineLeading + headlineSize * 0.74 + 34 + card.subtitle.length * subtitleLeading;
  const top = 152 + Math.max(0, (ruleY - 152 - blockHeight) / 2);
  const eyebrowY = top + eyebrowSize * 0.74;
  const headlineY = eyebrowY + 44 + headlineSize * 0.74;
  const subtitleY = headlineY + (card.headline.length - 1) * headlineLeading + 34 + subtitleSize * 0.74 + 6;
  const lines = (texts: readonly string[], y: number, leading: number): string =>
    texts.map((text, index) => `<tspan x="${pad}" y="${(y + index * leading).toFixed(1)}">${escapeXml(text)}</tspan>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <radialGradient id="wash" gradientUnits="userSpaceOnUse" cx="140" cy="-40" r="820">
      <stop offset="0" stop-color="${COLOR.wash}" stop-opacity="${COLOR.washOpacity}"/>
      <stop offset="0.55" stop-color="${COLOR.wash}" stop-opacity="${(COLOR.washOpacity * 0.32).toFixed(3)}"/>
      <stop offset="1" stop-color="${COLOR.wash}" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="tile"><rect x="${pad}" y="64" width="64" height="64" rx="15"/></clipPath>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="${COLOR.canvas}"/>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#wash)"/>
  <rect x="0.5" y="0.5" width="${WIDTH - 1}" height="${HEIGHT - 1}" fill="none" stroke="${COLOR.hairline}"/>
  <image x="${pad}" y="64" width="64" height="64" href="${mark}" clip-path="url(#tile)" preserveAspectRatio="xMidYMid slice"/>
  <rect x="${pad + 0.5}" y="64.5" width="63" height="63" rx="14.5" fill="none" stroke="#ffffff" stroke-opacity="0.08"/>
  <text x="${pad + 84}" y="107" font-family="${FONT}" font-size="30" font-weight="600" letter-spacing="-0.6" fill="${COLOR.text}">ConsensFlow 4</text>
  <text font-family="${FONT}" font-size="${eyebrowSize}" font-weight="600" letter-spacing="2.6" fill="${COLOR.eyebrow}">${lines([card.eyebrow.toUpperCase()], eyebrowY, 0)}</text>
  <text font-family="${FONT}" font-size="${headlineSize}" font-weight="650" letter-spacing="-2.2" fill="${COLOR.text}">${lines(card.headline, headlineY, headlineLeading)}</text>
  <text font-family="${FONT}" font-size="${subtitleSize}" font-weight="400" letter-spacing="-0.2" fill="${COLOR.muted}">${lines(card.subtitle, subtitleY, subtitleLeading)}</text>
  <line x1="${pad}" y1="${ruleY + 0.5}" x2="${WIDTH - pad}" y2="${ruleY + 0.5}" stroke="${COLOR.hairline}"/>
  <text x="${pad}" y="570" font-family="${FONT}" font-size="22" font-weight="500" letter-spacing="-0.1" fill="${COLOR.muted}">${SITE_LABEL}</text>
</svg>
`;
}

/** The site's Geist faces (latin + latin-ext), for Chrome; empty when node_modules has none. */
function geistFaces(): string {
  const files = ["geist-latin-wght-normal.woff2", "geist-latin-ext-wght-normal.woff2"].map((name) => join(ROOT, "node_modules", "@fontsource-variable", "geist", "files", name));
  return files
    .filter((file) => existsSync(file))
    .map((file) => `@font-face{font-family:"Geist";font-style:normal;font-weight:100 900;font-display:block;src:url("${pathToFileURL(file).href}") format("woff2")}`)
    .join("\n");
}

/** Chrome or Chromium: CHROME_PATH, else the usual install places and names. */
export function findChrome(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((candidate): candidate is string => Boolean(candidate) && existsSync(candidate!)) ?? null;
}

/** Headless Chrome's screenshot of the SVG at 1×, with the site's Geist font. */
function renderWithChrome(chrome: string, svg: string): Buffer {
  const work = mkdtempSync(join(tmpdir(), "cf4-og-"));
  try {
    const page = join(work, "card.html");
    const shot = join(work, "card.png");
    writeFileSync(
      page,
      `<!doctype html><html><head><meta charset="utf-8"><style>${geistFaces()}\nhtml,body{margin:0;width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;background:${COLOR.canvas}}svg{display:block}</style></head><body>${svg}</body></html>`,
    );
    const result = spawnSync(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-lcd-text",
        "--font-render-hinting=none",
        "--force-color-profile=srgb",
        "--force-device-scale-factor=1",
        `--user-data-dir=${join(work, "profile")}`,
        `--window-size=${WIDTH},${HEIGHT}`,
        // Fonts load before the shot: the page's virtual clock runs until nothing is pending.
        "--virtual-time-budget=5000",
        `--screenshot=${shot}`,
        pathToFileURL(page).href,
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    if (result.status !== 0 || !existsSync(shot)) throw new Error(`Chrome failed (${result.status ?? result.signal}): ${(result.stderr || "").trim().slice(-600)}`);
    return readFileSync(shot);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** librsvg's drawing of the SVG (system fonts). */
async function renderWithSharp(svg: string): Promise<Buffer> {
  return sharp(Buffer.from(svg), { density: 72 }).png().toBuffer();
}

/**
 * The final PNG: exactly 1200×630, no metadata (Sharp writes none unless asked), a dithered 128-colour palette
 * (about a third of the 256-colour size, the same card to the eye: the wash shows no banding).
 */
async function encode(png: Buffer): Promise<Buffer> {
  const { width, height } = await sharp(png).metadata();
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`rendered ${width}×${height}, expected ${WIDTH}×${HEIGHT}`);
  return sharp(png).removeAlpha().png({ compressionLevel: 9, adaptiveFiltering: true, palette: true, quality: 90, colours: 128, dither: 1, effort: 10 }).toBuffer();
}

export type Renderer = "auto" | "chrome" | "sharp";

export async function writeCards(renderer: Renderer = "auto", outDir = join(ROOT, "public", "og")): Promise<{ file: string; bytes: number; renderer: "chrome" | "sharp" }[]> {
  const chrome = renderer === "sharp" ? null : findChrome();
  if (renderer === "chrome" && !chrome) throw new Error("no Chrome found (set CHROME_PATH)");
  const markPng = await sharp(join(ROOT, "public", "mark.png")).resize(128, 128).png().toBuffer();
  const mark = `data:image/png;base64,${markPng.toString("base64")}`;
  mkdirSync(outDir, { recursive: true });
  const written: { file: string; bytes: number; renderer: "chrome" | "sharp" }[] = [];
  for (const card of CARDS) {
    const svg = cardSvg(card, mark);
    const used = chrome ? "chrome" : "sharp";
    const png = await encode(chrome ? renderWithChrome(chrome, svg) : await renderWithSharp(svg));
    const file = join(outDir, card.name);
    writeFileSync(file, png);
    written.push({ file, bytes: png.length, renderer: used });
  }
  return written;
}

const USAGE = "usage: node scripts/og-card.ts [--renderer auto|chrome|sharp] [--out <dir>]";

async function main(): Promise<number> {
  let renderer: Renderer = "auto";
  let out = join(ROOT, "public", "og");
  const args = process.argv.slice(2);
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    const value = args[at + 1];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      return 0;
    } else if (arg === "--renderer" && (value === "auto" || value === "chrome" || value === "sharp")) {
      renderer = value;
      at++;
    } else if (arg === "--out" && value !== undefined) {
      out = resolve(value);
      at++;
    } else {
      console.error(`og-card: unknown or incomplete argument ${JSON.stringify(arg)}\n${USAGE}`);
      return 2;
    }
  }
  try {
    for (const { file, bytes, renderer: used } of await writeCards(renderer, out)) {
      console.log(`og-card: ${relative(process.cwd(), file)}  ${WIDTH}×${HEIGHT}  ${bytes} B  (${used})`);
    }
    return 0;
  } catch (error) {
    console.error(`og-card: ${error instanceof Error ? error.message : String(error)}`);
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

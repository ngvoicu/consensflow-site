// The shape of `src/data/release.json`, the one file that carries version data onto the site (SPEC §2, WEB-02).
// `scripts/pin-release.ts` writes it only from an Ed25519-verified ConsensFlow 4 desktop feed whose targets match the
// tag's `SHA256SUMS.txt`; pages (WEB-06/07) and the finalizer (WEB-09) read it through `ReleaseSchema`. Pure: no I/O.
import { z } from "zod";

/** The ConsensFlow 4 repository every pinned URL points into. */
export const RELEASE_REPO_URL = "https://github.com/ngvoicu/consensflow-4";

/** The feeds the site pins from, newest-first preference: `stable`, else `alpha`. */
export const RELEASE_CHANNELS = ["stable", "alpha"] as const;
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];

/**
 * The five direct browser downloads, in display order: 2 macOS `.dmg`, the Windows setup `.exe`, and the Windows
 * portable `.exe`/`.zip`. Never an `.msix`, never a host archive, never the feed's `.app.tar.gz` (installer-only).
 */
export const DOWNLOAD_KEYS = [
  "macosArm64Dmg",
  "macosX64Dmg",
  "windowsX64Setup",
  "windowsX64PortableExe",
  "windowsX64PortableZip",
] as const;
export type DownloadKey = (typeof DOWNLOAD_KEYS)[number];

/** The file name suffix of each download after `ConsensFlow4-<version>` (as published by CF4 `release.yml`). */
export const DOWNLOAD_SUFFIX: Readonly<Record<DownloadKey, string>> = {
  macosArm64Dmg: "-macos-arm64.dmg",
  macosX64Dmg: "-macos-x64.dmg",
  windowsX64Setup: "-x64-setup.exe",
  windowsX64PortableExe: "-x64-portable.exe",
  windowsX64PortableZip: "-x64-portable.zip",
};

/** SemVer 2.0 in canonical form without `+build` metadata (CF4 `parse_canonical_semver`). */
export const CANONICAL_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
/** An OS floor: one to three dotted parts of one to nine digits (CF4 `parse_os_version`). */
export const OS_VERSION = /^\d{1,9}(?:\.\d{1,9}){0,2}$/;
/** An RFC 3339 timestamp, as the feed's `pubDate` carries it. */
export const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
/** A lowercase hex SHA-256 digest. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `ConsensFlow4-<version><suffix>`: the published name of one download. */
export function downloadFilename(key: DownloadKey, version: string): string {
  return `ConsensFlow4-${version}${DOWNLOAD_SUFFIX[key]}`;
}

/** The GitHub Releases URL of one asset of `tag`. */
export function releaseAssetUrl(tag: string, filename: string): string {
  return `${RELEASE_REPO_URL}/releases/download/${tag}/${filename}`;
}

/** The GitHub release page of `tag`. */
export function releaseTagUrl(tag: string): string {
  return `${RELEASE_REPO_URL}/releases/tag/${tag}`;
}

/** Whether any string anywhere in `value` names an `.msix` (case-insensitive). */
export function mentionsMsix(value: unknown): boolean {
  return JSON.stringify(value ?? null).toLowerCase().includes(".msix");
}

/** One direct download: its published file name, URL, SHA-256 (from `SHA256SUMS.txt`), and size (release API). */
export const DownloadSchema = z.strictObject({
  filename: z.string().regex(/^ConsensFlow4-[0-9A-Za-z.-]+$/),
  url: z.string().startsWith(`${RELEASE_REPO_URL}/releases/download/`),
  sha256: z.string().regex(SHA256_HEX),
  size: z.number().int().positive(),
});
export type Download = z.infer<typeof DownloadSchema>;

/** `src/data/release.json`. Every URL is derived from `tag`; nothing may mention `.msix`. */
export const ReleaseSchema = z
  .strictObject({
    schema: z.literal(1),
    channel: z.enum(RELEASE_CHANNELS),
    version: z.string().regex(CANONICAL_SEMVER),
    tag: z.string(),
    pubDate: z.string().regex(RFC3339),
    minimumSystem: z.strictObject({ macos: z.string().regex(OS_VERSION), windows: z.string().regex(OS_VERSION) }),
    windowsSigned: z.boolean(),
    releaseUrl: z.string(),
    downloads: z.strictObject({
      macosArm64Dmg: DownloadSchema,
      macosX64Dmg: DownloadSchema,
      windowsX64Setup: DownloadSchema,
      windowsX64PortableExe: DownloadSchema,
      windowsX64PortableZip: DownloadSchema,
    }),
  })
  .refine((release) => !mentionsMsix(release.downloads), {
    message: "release.json must never reference an .msix download",
    path: ["downloads"],
  })
  .superRefine((release, ctx) => {
    if (mentionsMsix(release)) {
      ctx.addIssue({ code: "custom", message: "release.json must never mention .msix", path: [] });
    }
    if (release.tag !== `v${release.version}`) {
      ctx.addIssue({ code: "custom", message: `tag must be v${release.version}`, path: ["tag"] });
    }
    if (release.releaseUrl !== releaseTagUrl(release.tag)) {
      ctx.addIssue({ code: "custom", message: `releaseUrl must be ${releaseTagUrl(release.tag)}`, path: ["releaseUrl"] });
    }
    for (const key of DOWNLOAD_KEYS) {
      const download = release.downloads[key];
      const filename = downloadFilename(key, release.version);
      if (download.filename !== filename) {
        ctx.addIssue({ code: "custom", message: `filename must be ${filename}`, path: ["downloads", key, "filename"] });
      }
      if (download.url !== releaseAssetUrl(release.tag, download.filename)) {
        ctx.addIssue({
          code: "custom",
          message: `url must be ${releaseAssetUrl(release.tag, download.filename)}`,
          path: ["downloads", key, "url"],
        });
      }
    }
  });
export type Release = z.infer<typeof ReleaseSchema>;

/** Validates parsed `release.json` data (throws a `ZodError` on any mismatch). */
export function parseRelease(data: unknown): Release {
  return ReleaseSchema.parse(data);
}

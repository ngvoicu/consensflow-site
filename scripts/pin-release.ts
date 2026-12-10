// WEB-02: pin the site to the newest Ed25519-verified ConsensFlow 4 release.
//
//   node scripts/pin-release.ts [--skip-sign-check] [--force]
//
// 1. Fetch `feeds/stable.json` (404 → `feeds/alpha.json`), verify its Ed25519 signature over
//    "cf4-desktop-feed-v1\n" ‖ payload with the pinned k1/k2 keys, and validate the payload (fail closed).
// 2. Refuse a SemVer downgrade of `src/data/release.json` (the `publish-feed.sh` `key()` order) unless `--force`.
// 3. Check that `crates/cf-host/src/release.rs` at tag `v<version>` pins the same k1/k2.
// 4. Cross-match the 3 feed targets with the tag's `SHA256SUMS.txt` and the GitHub release API, and select the
//    5 direct downloads (2 `.dmg`, setup `.exe`, portable `.exe`/`.zip`; never `.msix` or host archives).
// 5. `osslsigncode verify` both Windows `.exe`: both signed → `windowsSigned: true`, both unsigned → `false`,
//    anything else fails. `--skip-sign-check` (refused when `CI` is `true`/`1`) records `false`.
// 6. Pin `docs/PRIVACY.md` and `docs/CODE_SIGNING_POLICY.md` from the tag, rewriting repository links.
// 7. Write `src/data/release.json`, `privacy.pin.md`, `code-signing.pin.md` atomically, or report no change.
//
// Exit codes: 0 pinned or unchanged, 1 verification/network failure, 2 usage error, 3 the feed has `movedTo`.
// When `GITHUB_OUTPUT` is set, appends `changed`, `version`, `tag` and `channel` for `pin.yml`.
// The trusted keys are compiled in; only unit tests inject others, through `runPin`'s `keys` parameter.
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import {
  CANONICAL_SEMVER,
  DOWNLOAD_KEYS,
  downloadFilename,
  mentionsMsix,
  OS_VERSION,
  RELEASE_REPO_URL,
  ReleaseSchema,
  releaseAssetUrl,
  releaseTagUrl,
  RFC3339,
  SHA256_HEX,
} from "../src/core/release-schema.ts";
import type { Download, DownloadKey, Release, ReleaseChannel } from "../src/core/release-schema.ts";

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

export const REPO = "ngvoicu/consensflow-4";
export const FEED_BASE_URL = `https://raw.githubusercontent.com/${REPO}/refs/heads/feeds`;
export const RAW_BASE_URL = `https://raw.githubusercontent.com/${REPO}`;
export const API_BASE_URL = `https://api.github.com/repos/${REPO}`;
/** Domain-separation prefix of desktop feed signatures (`release.rs` `DESKTOP_FEED_DOMAIN`). */
export const FEED_DOMAIN = "cf4-desktop-feed-v1\n";
export const FEED_KIND = "cf4-desktop-feed";
/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows. */
export const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The release verifying keys, pinned (`release.rs` `DEFAULT_TRUSTED_KEYS`): k1 active, k2 offline backup. */
export const PINNED_KEYS: ReadonlyMap<string, string> = new Map([
  ["k1", "DI1k8yZadBgJWGIg38SDZUIzekpEXcqPWI7B2ZujdeQ="],
  ["k2", "oF81hz0wrPKqFyT1//9fn9MsirBuLPmOtDUEZxTXjek="],
]);

/** The feed targets an installer consumes, with the `kind` and file suffix each must have. */
export const FEED_TARGETS = {
  "darwin-arm64": { kind: "macos-app-tar-gz", suffix: "-macos-arm64.app.tar.gz" },
  "darwin-x64": { kind: "macos-app-tar-gz", suffix: "-macos-x64.app.tar.gz" },
  "windows-x64": { kind: "windows-nsis-setup", suffix: "-x64-setup.exe" },
} as const;
export type FeedTargetName = keyof typeof FEED_TARGETS;
export const FEED_TARGET_NAMES = Object.keys(FEED_TARGETS) as FeedTargetName[];

/** The two Windows executables whose Authenticode signatures decide `windowsSigned`. */
export const SIGNED_EXE_KEYS = ["windowsX64Setup", "windowsX64PortableExe"] as const satisfies readonly DownloadKey[];

const MAX_FEED_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_EXE_BYTES = 512 * 1024 * 1024;
const SMALL_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 600_000;
const USER_AGENT = "consensflow-site-pin (+https://consensflow.ngvoicu.dev)";

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

/** A refusal: printed as-is, then the process exits with `exitCode`. */
export class PinError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "PinError";
    this.exitCode = exitCode;
  }
}

/** The feed names a new home (`movedTo`): the site must be re-pointed by hand. */
export class FeedMovedError extends PinError {
  readonly url: string;
  constructor(url: string) {
    super(`the ConsensFlow 4 feed has moved to ${url}; refusing to pin (update scripts/pin-release.ts)`, 3);
    this.name = "FeedMovedError";
    this.url = url;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------------------------------------------
// Ed25519 feed verification
// ---------------------------------------------------------------------------------------------------------------

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Decodes canonical standard base64 of exactly `bytes` bytes, or throws. */
export function decodeBase64Strict(text: string, bytes: number, label: string): Buffer {
  if (!BASE64.test(text)) throw new PinError(`${label} is not valid base64`);
  const decoded = Buffer.from(text, "base64");
  if (decoded.toString("base64") !== text) throw new PinError(`${label} is not canonical base64`);
  if (decoded.length !== bytes) throw new PinError(`${label} is ${decoded.length} bytes, not ${bytes}`);
  return decoded;
}

/** Whether `signature` is a valid Ed25519 signature by the raw 32-byte `publicKeyB64` over `message`. */
export function ed25519Verify(message: Buffer, signature: Buffer, publicKeyB64: string): boolean {
  const raw = decodeBase64Strict(publicKeyB64, 32, "public key");
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
  return verifySignature(null, message, key, signature);
}

export interface FeedTarget {
  kind: string;
  url: string;
  sha256: string;
  size: number;
}

/** The parts of a verified desktop feed payload the site uses. */
export interface VerifiedFeed {
  keyId: string;
  channel: ReleaseChannel;
  version: string;
  tag: string;
  pubDate: string;
  minimumSystem: { macos: string; windows: string };
  targets: Record<FeedTargetName, FeedTarget>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a channel may carry `version` (CF4 `channel_admits_version`): alpha also takes `-alpha.*` prereleases. */
export function channelAdmitsVersion(channel: ReleaseChannel, version: string): boolean {
  const match = CANONICAL_SEMVER.exec(version);
  if (!match) return false;
  const pre = match[4];
  if (pre === undefined) return true;
  return channel === "alpha" && pre.split(".")[0] === "alpha";
}

/**
 * Verifies one fetched feed document for `channel` and returns its payload, in CF4's order: size, envelope,
 * `keyId` lookup, signature over the domain-prefixed payload, and only then the payload itself. Throws on anything
 * unexpected; `movedTo` throws `FeedMovedError`.
 */
export function verifyFeedEnvelope(
  document: string,
  channel: ReleaseChannel,
  keys: ReadonlyMap<string, string> = PINNED_KEYS,
): VerifiedFeed {
  const label = `${channel}.json`;
  if (Buffer.byteLength(document, "utf8") > MAX_FEED_BYTES) throw new PinError(`${label} is over 1 MiB`);
  let envelope: unknown;
  try {
    envelope = JSON.parse(document);
  } catch (error) {
    throw new PinError(`${label} is not valid JSON (${messageOf(error)})`);
  }
  if (!isRecord(envelope)) throw new PinError(`${label} is not a JSON object`);
  if (envelope.envelope !== 1) throw new PinError(`${label} has unsupported envelope ${JSON.stringify(envelope.envelope)}`);
  const keyId = envelope.keyId;
  if (typeof keyId !== "string") throw new PinError(`${label} has no keyId`);
  const publicKey = keys.get(keyId);
  if (publicKey === undefined) throw new PinError(`${label} is signed with unknown keyId ${JSON.stringify(keyId)}`);
  if (typeof envelope.signature !== "string") throw new PinError(`${label} has no signature`);
  const signature = decodeBase64Strict(envelope.signature, 64, `${label} signature`);
  if (typeof envelope.payload !== "string") throw new PinError(`${label} has no payload string`);
  const message = Buffer.from(FEED_DOMAIN + envelope.payload, "utf8");
  if (!ed25519Verify(message, signature, publicKey)) {
    throw new PinError(`${label} signature does not verify with ${keyId}`);
  }

  // Only now is anything in the payload looked at.
  let payload: unknown;
  try {
    payload = JSON.parse(envelope.payload);
  } catch (error) {
    throw new PinError(`${label} payload is not valid JSON (${messageOf(error)})`);
  }
  if (!isRecord(payload)) throw new PinError(`${label} payload is not a JSON object`);
  if (payload.schema !== 1) throw new PinError(`${label} has unsupported schema ${JSON.stringify(payload.schema)}`);
  if (payload.kind !== FEED_KIND) throw new PinError(`${label} kind ${JSON.stringify(payload.kind)} is not ${FEED_KIND}`);
  if (payload.channel !== channel) {
    throw new PinError(`${label} is for channel ${JSON.stringify(payload.channel)}, not ${channel}`);
  }
  if (payload.movedTo !== undefined && payload.movedTo !== null) {
    if (typeof payload.movedTo !== "string") throw new PinError(`${label} movedTo is not a string`);
    if (payload.movedTo !== "") throw new FeedMovedError(payload.movedTo);
  }
  const version = payload.version;
  if (typeof version !== "string" || !CANONICAL_SEMVER.test(version)) {
    throw new PinError(`${label} version ${JSON.stringify(version)} is not canonical SemVer`);
  }
  if (!channelAdmitsVersion(channel, version)) throw new PinError(`${label} channel ${channel} cannot carry ${version}`);
  const pubDate = payload.pubDate;
  if (typeof pubDate !== "string" || !RFC3339.test(pubDate) || Number.isNaN(Date.parse(pubDate))) {
    throw new PinError(`${label} pubDate ${JSON.stringify(pubDate)} is not an RFC 3339 timestamp`);
  }
  const minimumSystem = payload.minimumSystem;
  if (
    !isRecord(minimumSystem) ||
    typeof minimumSystem.macos !== "string" ||
    !OS_VERSION.test(minimumSystem.macos) ||
    typeof minimumSystem.windows !== "string" ||
    !OS_VERSION.test(minimumSystem.windows)
  ) {
    throw new PinError(`${label} minimumSystem is missing or malformed`);
  }
  const targets = payload.targets;
  if (!isRecord(targets)) throw new PinError(`${label} targets are missing`);
  const verified = {} as Record<FeedTargetName, FeedTarget>;
  for (const name of FEED_TARGET_NAMES) {
    const target = targets[name];
    if (
      !isRecord(target) ||
      typeof target.kind !== "string" ||
      typeof target.url !== "string" ||
      typeof target.sha256 !== "string" ||
      !SHA256_HEX.test(target.sha256) ||
      typeof target.size !== "number" ||
      !Number.isSafeInteger(target.size) ||
      target.size <= 0
    ) {
      throw new PinError(`${label} target ${name} is missing or malformed`);
    }
    if (target.kind !== FEED_TARGETS[name].kind) {
      throw new PinError(`${label} target ${name} kind ${JSON.stringify(target.kind)} is not ${FEED_TARGETS[name].kind}`);
    }
    verified[name] = { kind: target.kind, url: target.url, sha256: target.sha256, size: target.size };
  }
  return {
    keyId,
    channel,
    version,
    tag: `v${version}`,
    pubDate,
    minimumSystem: { macos: minimumSystem.macos, windows: minimumSystem.windows },
    targets: verified,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// SemVer order (exactly `scripts/publish-feed.sh` `key()` / `cmp()` in consensflow-4)
// ---------------------------------------------------------------------------------------------------------------

/** SemVer 2.0 with optional build metadata, as `publish-feed.sh` `SEMVER` matches it. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

type PreId = { numeric: true; value: bigint } | { numeric: false; value: string };
interface SemverKey {
  core: [bigint, bigint, bigint];
  /** `null` for a release, which outranks every prerelease of the same core. */
  pre: PreId[] | null;
}

function semverKey(version: string): SemverKey {
  const match = SEMVER.exec(version);
  if (!match) throw new PinError(`version ${JSON.stringify(version)} is not SemVer 2.0`);
  const core: [bigint, bigint, bigint] = [BigInt(match[1] ?? "0"), BigInt(match[2] ?? "0"), BigInt(match[3] ?? "0")];
  const pre = match[4];
  if (pre === undefined) return { core, pre: null };
  return {
    core,
    pre: pre.split(".").map((part): PreId => (/^\d+$/.test(part) ? { numeric: true, value: BigInt(part) } : { numeric: false, value: part })),
  };
}

function sign(a: bigint | string, b: bigint | string): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders two versions like `publish-feed.sh` `cmp()`: the core numerically; a release above any prerelease of the
 * same core; prerelease identifiers left to right, numeric below alphanumeric, numerics by value, alphanumerics by
 * code point; and with an equal prefix, the longer identifier list higher. Build metadata is ignored.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const ka = semverKey(a);
  const kb = semverKey(b);
  for (let i = 0; i < 3; i += 1) {
    const c = sign(ka.core[i] ?? 0n, kb.core[i] ?? 0n);
    if (c !== 0) return c;
  }
  if (ka.pre === null || kb.pre === null) return ka.pre === kb.pre ? 0 : ka.pre === null ? 1 : -1;
  const n = Math.min(ka.pre.length, kb.pre.length);
  for (let i = 0; i < n; i += 1) {
    const x = ka.pre[i];
    const y = kb.pre[i];
    if (x === undefined || y === undefined) break;
    if (x.numeric !== y.numeric) return x.numeric ? -1 : 1;
    const c = sign(x.value, y.value);
    if (c !== 0) return c;
  }
  return sign(BigInt(ka.pre.length), BigInt(kb.pre.length));
}

// ---------------------------------------------------------------------------------------------------------------
// release.rs key parity
// ---------------------------------------------------------------------------------------------------------------

/**
 * Checks that `release.rs` (at the pinned tag) trusts exactly the pinned keys: `DEFAULT_KEY_ID` "k1" with
 * `DEFAULT_RELEASE_PUBLIC_KEY_B64`, `BACKUP_KEY_ID` "k2" with `BACKUP_RELEASE_PUBLIC_KEY_B64`, no other public key
 * constant, and the same desktop feed domain. Throws on any difference.
 */
export function checkReleaseRsParity(source: string, keys: ReadonlyMap<string, string> = PINNED_KEYS): void {
  const consts = new Map<string, string>();
  for (const match of source.matchAll(/^pub const ([A-Z0-9_]+): &str = "([^"]*)";/gm)) {
    if (match[1] !== undefined && match[2] !== undefined) consts.set(match[1], match[2]);
  }
  const expect = (name: string, value: string | undefined) => {
    if (value === undefined || consts.get(name) !== value) {
      throw new PinError(`release.rs ${name} is ${JSON.stringify(consts.get(name) ?? null)}, not the pinned ${JSON.stringify(value ?? null)}`);
    }
  };
  expect("DEFAULT_KEY_ID", "k1");
  expect("BACKUP_KEY_ID", "k2");
  expect("DEFAULT_RELEASE_PUBLIC_KEY_B64", keys.get("k1"));
  expect("BACKUP_RELEASE_PUBLIC_KEY_B64", keys.get("k2"));
  const pinned = new Set(keys.values());
  for (const [name, value] of consts) {
    if (name.endsWith("PUBLIC_KEY_B64") && !pinned.has(value)) {
      throw new PinError(`release.rs ${name} ${JSON.stringify(value)} is not a pinned key`);
    }
  }
  if (!/^pub const DESKTOP_FEED_DOMAIN: &\[u8\] = b"cf4-desktop-feed-v1\\n";/m.test(source)) {
    throw new PinError(`release.rs DESKTOP_FEED_DOMAIN is not b"cf4-desktop-feed-v1\\n"`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// SHA256SUMS.txt and the release API
// ---------------------------------------------------------------------------------------------------------------

/** Parses `SHA256SUMS.txt` (`<sha256>  <name>` per line) into name → lowercase digest. Throws on anything else. */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const [index, rawLine] of text.split("\n").entries()) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const match = /^([0-9a-f]{64}) [ *]([^\s/\\]+)$/.exec(line);
    if (!match || match[1] === undefined || match[2] === undefined) {
      throw new PinError(`SHA256SUMS.txt line ${index + 1} is malformed: ${JSON.stringify(line)}`);
    }
    if (sums.has(match[2])) throw new PinError(`SHA256SUMS.txt lists ${match[2]} twice`);
    sums.set(match[2], match[1]);
  }
  if (sums.size === 0) throw new PinError("SHA256SUMS.txt is empty");
  return sums;
}

export interface ReleaseAsset {
  name: string;
  size: number;
  url: string;
  digest: string | null;
}

const ReleaseApiSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number().int().nonnegative(),
      browser_download_url: z.string(),
      digest: z.string().nullish(),
    }),
  ),
});

/** Parses `GET /repos/ngvoicu/consensflow-4/releases/tags/<tag>` into name → asset, for a published `tag`. */
export function parseReleaseAssets(json: string, tag: string): Map<string, ReleaseAsset> {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch (error) {
    throw new PinError(`release API response for ${tag} is not JSON (${messageOf(error)})`);
  }
  const parsed = ReleaseApiSchema.safeParse(data);
  if (!parsed.success) throw new PinError(`release API response for ${tag} is malformed: ${parsed.error.message}`);
  if (parsed.data.tag_name !== tag) throw new PinError(`release API returned tag ${parsed.data.tag_name}, not ${tag}`);
  if (parsed.data.draft) throw new PinError(`release ${tag} is still a draft`);
  const assets = new Map<string, ReleaseAsset>();
  for (const asset of parsed.data.assets) {
    if (assets.has(asset.name)) throw new PinError(`release ${tag} lists asset ${asset.name} twice`);
    assets.set(asset.name, { name: asset.name, size: asset.size, url: asset.browser_download_url, digest: asset.digest ?? null });
  }
  return assets;
}

/** Checks one published file against `SHA256SUMS.txt` and the release API, and returns it as a download. */
function matchAsset(
  filename: string,
  tag: string,
  sums: ReadonlyMap<string, string>,
  assets: ReadonlyMap<string, ReleaseAsset>,
): Download {
  const url = releaseAssetUrl(tag, filename);
  const sha256 = sums.get(filename);
  if (sha256 === undefined) throw new PinError(`SHA256SUMS.txt for ${tag} has no ${filename}`);
  const asset = assets.get(filename);
  if (asset === undefined) throw new PinError(`release ${tag} has no asset ${filename}`);
  if (asset.url !== url) throw new PinError(`release asset ${filename} URL ${asset.url} is not ${url}`);
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0) throw new PinError(`release asset ${filename} has size ${asset.size}`);
  if (asset.digest !== null && asset.digest !== `sha256:${sha256}`) {
    throw new PinError(`release asset ${filename} digest ${asset.digest} does not match SHA256SUMS.txt ${sha256}`);
  }
  return { filename, url, sha256, size: asset.size };
}

export interface CrossMatch {
  /** The 3 signed feed targets (installer-only; not direct links). */
  targets: Record<FeedTargetName, Download>;
  /** The 5 direct browser downloads. */
  downloads: Record<DownloadKey, Download>;
}

/**
 * Cross-matches the feed's 3 targets (exact URL, SHA-256 in `SHA256SUMS.txt`, size and URL in the release API) and
 * selects the 5 direct downloads by exact published name. `.msix` and host archives are never selected.
 */
export function crossMatchRelease(
  feed: VerifiedFeed,
  sums: ReadonlyMap<string, string>,
  assets: ReadonlyMap<string, ReleaseAsset>,
): CrossMatch {
  const targets = {} as Record<FeedTargetName, Download>;
  for (const name of FEED_TARGET_NAMES) {
    const target = feed.targets[name];
    const filename = `ConsensFlow4-${feed.version}${FEED_TARGETS[name].suffix}`;
    const expectedUrl = releaseAssetUrl(feed.tag, filename);
    if (target.url !== expectedUrl) throw new PinError(`feed target ${name} URL ${target.url} is not ${expectedUrl}`);
    const matched = matchAsset(filename, feed.tag, sums, assets);
    if (matched.sha256 !== target.sha256) {
      throw new PinError(`feed target ${name} SHA-256 ${target.sha256} does not match SHA256SUMS.txt ${matched.sha256}`);
    }
    if (matched.size !== target.size) {
      throw new PinError(`feed target ${name} size ${target.size} does not match the release asset size ${matched.size}`);
    }
    targets[name] = matched;
  }
  const downloads = {} as Record<DownloadKey, Download>;
  for (const key of DOWNLOAD_KEYS) downloads[key] = matchAsset(downloadFilename(key, feed.version), feed.tag, sums, assets);
  if (downloads.windowsX64Setup.sha256 !== targets["windows-x64"].sha256) {
    throw new PinError("the setup .exe download differs from the feed's windows-x64 target");
  }
  if (mentionsMsix(downloads)) throw new PinError("selected downloads mention .msix");
  return { targets, downloads };
}

// ---------------------------------------------------------------------------------------------------------------
// Windows Authenticode (osslsigncode)
// ---------------------------------------------------------------------------------------------------------------

export interface CommandResult {
  code: number | null;
  output: string;
}
export type OsslsigncodeRunner = (file: string) => Promise<CommandResult>;
export type SignState = "signed" | "unsigned" | "error";

/** Whether `--skip-sign-check` may be used: never in CI (`CI` = `true` or `1`). */
export function assertSkipSignCheckAllowed(skipSignCheck: boolean, env: Readonly<Record<string, string | undefined>>): void {
  if (skipSignCheck && (env.CI === "true" || env.CI === "1")) {
    throw new PinError(`--skip-sign-check is refused in CI (CI=${env.CI}): install osslsigncode and verify the Windows .exe`, 2);
  }
}

/** Classifies one `osslsigncode verify -in <file>` run: exit 0 is signed; a non-zero "No signature found" unsigned. */
export function classifyOsslsigncode(result: CommandResult): SignState {
  const noSignature = /no signature found/i.test(result.output);
  if (result.code === 0 && !noSignature) return "signed";
  if (result.code !== 0 && result.code !== null && noSignature) return "unsigned";
  return "error";
}

/** Runs the real `osslsigncode verify -in <file>`, with stdout and stderr combined. */
export const runOsslsigncode: OsslsigncodeRunner = (file) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn("osslsigncode", ["verify", "-in", file], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, output }));
  });

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

async function fetchResponse(fetchFn: FetchLike, url: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
  try {
    return await fetchFn(url, { headers: { "User-Agent": USER_AGENT, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new PinError(`GET ${url} failed: ${messageOf(error)}`);
  }
}

async function readBody(response: Response, url: string, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new PinError(`GET ${url}: ${declared} bytes is over the ${maxBytes}-byte limit`);
  let body: Buffer;
  try {
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new PinError(`GET ${url} failed while reading: ${messageOf(error)}`);
  }
  if (body.length > maxBytes) throw new PinError(`GET ${url}: ${body.length} bytes is over the ${maxBytes}-byte limit`);
  return body;
}

/** GET `url` as UTF-8 text; any non-2xx status or network error fails. */
async function fetchText(fetchFn: FetchLike, url: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await fetchResponse(fetchFn, url, headers, SMALL_TIMEOUT_MS);
  if (!response.ok) throw new PinError(`GET ${url} returned HTTP ${response.status}`);
  return (await readBody(response, url, MAX_TEXT_BYTES)).toString("utf8");
}

export function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface SignCheckOptions {
  skipSignCheck: boolean;
  env: Readonly<Record<string, string | undefined>>;
  fetch: FetchLike;
  runOsslsigncode: OsslsigncodeRunner;
  /** Parent of the temporary download directory (default: the OS temp dir). */
  tmpRoot?: string;
  warn?: (message: string) => void;
}

/**
 * Decides `windowsSigned`: downloads the setup and portable `.exe` into a temp dir, checks each against its pinned
 * SHA-256 and size, and runs `osslsigncode verify` on both. Both signed → true; both unsigned → false; a mix, a
 * missing `osslsigncode`, or any other result fails. The temp dir is always removed.
 */
export async function checkWindowsSigned(downloads: Record<DownloadKey, Download>, options: SignCheckOptions): Promise<boolean> {
  assertSkipSignCheckAllowed(options.skipSignCheck, options.env);
  if (options.skipSignCheck) {
    (options.warn ?? console.warn)(
      "note: --skip-sign-check: Windows Authenticode was not checked; recording windowsSigned: false (CI runs osslsigncode)",
    );
    return false;
  }
  const dir = await mkdtemp(join(options.tmpRoot ?? tmpdir(), "cf-pin-"));
  try {
    // Download and hash-check both files before osslsigncode looks at either.
    const files: string[] = [];
    for (const key of SIGNED_EXE_KEYS) {
      const download = downloads[key];
      const response = await fetchResponse(options.fetch, download.url, {}, DOWNLOAD_TIMEOUT_MS);
      if (!response.ok) throw new PinError(`GET ${download.url} returned HTTP ${response.status}`);
      const body = await readBody(response, download.url, MAX_EXE_BYTES);
      if (body.length !== download.size) {
        throw new PinError(`${download.filename} is ${body.length} bytes, not the pinned ${download.size}`);
      }
      const digest = sha256Hex(body);
      if (digest !== download.sha256) {
        throw new PinError(`${download.filename} SHA-256 ${digest} does not match SHA256SUMS.txt ${download.sha256}`);
      }
      const file = join(dir, download.filename);
      await writeFile(file, body);
      files.push(file);
    }
    const states: SignState[] = [];
    for (const [index, file] of files.entries()) {
      const filename = basename(file);
      let result: CommandResult;
      try {
        result = await options.runOsslsigncode(file);
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
        throw new PinError(
          missing
            ? "osslsigncode is not installed (apt-get install -y osslsigncode), or pass --skip-sign-check outside CI"
            : `osslsigncode failed on ${filename}: ${messageOf(error)}`,
        );
      }
      const state = classifyOsslsigncode(result);
      if (state === "error") {
        throw new PinError(`osslsigncode verify ${filename} gave an unexpected result (exit ${result.code}):\n${result.output.trim()}`);
      }
      states[index] = state;
    }
    if (states.every((state) => state === "signed")) return true;
    if (states.every((state) => state === "unsigned")) return false;
    throw new PinError(`the Windows .exe signatures disagree (${SIGNED_EXE_KEYS.map((key, i) => `${key}: ${states[i]}`).join(", ")})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Policy documents
// ---------------------------------------------------------------------------------------------------------------

/** The two policy documents and their site paths. */
export const POLICY_DOCS = [
  { source: "docs/PRIVACY.md", sitePath: "/privacy/", file: "privacy.pin.md" },
  { source: "docs/CODE_SIGNING_POLICY.md", sitePath: "/code-signing/", file: "code-signing.pin.md" },
] as const;

const REPO_BASE = "https://repo.invalid/";

/**
 * Rewrites one link destination found in `sourcePath` (a repository path) at `tag`: the policy docs become their site
 * pages, other repository paths become `blob/<tag>/<path>`; `#fragment`s are kept; absolute URLs (`https:`, `http:`,
 * `mailto:`, …), protocol-relative URLs and pure `#anchor`s are returned unchanged.
 */
export function rewriteLinkTarget(target: string, sourcePath: string, tag: string): string {
  if (target === "" || target.startsWith("#") || target.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) {
    return target;
  }
  let resolved: URL;
  try {
    resolved = new URL(target, REPO_BASE + sourcePath);
  } catch {
    return target;
  }
  if (resolved.origin !== new URL(REPO_BASE).origin) return target;
  const path = resolved.pathname.replace(/^\/+/, "");
  for (const doc of POLICY_DOCS) {
    if (path === doc.source) return `${doc.sitePath}${resolved.hash}`;
  }
  return `${RELEASE_REPO_URL}/blob/${tag}/${path}${resolved.search}${resolved.hash}`;
}

const CODE_MARK = "\uE000";

/**
 * Applies `fn` to one line with its inline code spans masked (so links inside code stay untouched, while a link
 * whose text holds code, like [`x`](../x), is still rewritten).
 */
function outsideCodeSpans(line: string, fn: (text: string) => string): string {
  if (line.includes(CODE_MARK)) throw new PinError("a policy document contains U+E000, which link rewriting reserves");
  const spans: string[] = [];
  let out = "";
  let i = 0;
  while (i < line.length) {
    const open = line.indexOf("`", i);
    if (open === -1) break;
    let run = open;
    while (line[run] === "`") run += 1;
    const fence = line.slice(open, run);
    // The span closes at the next backtick run of exactly the same length.
    let close = line.indexOf(fence, run);
    while (close !== -1 && line[close + fence.length] === "`") {
      let end = close;
      while (line[end] === "`") end += 1;
      close = line.indexOf(fence, end);
    }
    // An unmatched backtick run is literal text.
    if (close === -1) {
      out += line.slice(i, run);
      i = run;
      continue;
    }
    spans.push(line.slice(open, close + fence.length));
    out += `${line.slice(i, open)}${CODE_MARK}${spans.length - 1}${CODE_MARK}`;
    i = close + fence.length;
  }
  return fn(out + line.slice(i)).replace(new RegExp(`${CODE_MARK}(\\d+)${CODE_MARK}`, "g"), (_match, index: string) => spans[Number(index)] ?? "");
}

const INLINE_LINK = /(!?\[(?:[^\]\\]|\\.)*\]\(\s*)(<[^<>\n]*>|[^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)/g;
const REFERENCE_DEFINITION = /^( {0,3}\[(?!\^)(?:[^\]\\]|\\.)+\]:[ \t]*)(<[^<>\n]*>|\S+)/;
const HTML_URL_ATTRIBUTE = /(\b(?:href|src)=")([^"]*)(")/g;

/**
 * Rewrites the relative repository links of one Markdown document (inline links and images, reference definitions,
 * HTML `href`/`src`), leaving fenced code blocks and inline code untouched.
 */
export function rewriteMarkdownLinks(markdown: string, sourcePath: string, tag: string): string {
  const rewrite = (destination: string) =>
    destination.startsWith("<") && destination.endsWith(">")
      ? `<${rewriteLinkTarget(destination.slice(1, -1), sourcePath, tag)}>`
      : rewriteLinkTarget(destination, sourcePath, tag);
  let fence: string | null = null;
  return markdown
    .split("\n")
    .map((line) => {
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence !== null) {
        if (fenceMatch?.[1] !== undefined && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
        return line;
      }
      if (fenceMatch?.[1] !== undefined) {
        fence = fenceMatch[1];
        return line;
      }
      const definition = REFERENCE_DEFINITION.exec(line);
      if (definition?.[1] !== undefined && definition[2] !== undefined) {
        return definition[1] + rewrite(definition[2]) + line.slice(definition[0].length);
      }
      return outsideCodeSpans(line, (text) =>
        text
          .replace(INLINE_LINK, (_match, head: string, destination: string) => head + rewrite(destination))
          .replace(HTML_URL_ATTRIBUTE, (_match, head: string, url: string, tail: string) => head + rewriteLinkTarget(url, sourcePath, tag) + tail),
      );
    })
    .join("\n");
}

/**
 * The pinned file for one policy document: one HTML comment naming the exact source, a blank line, then the
 * document's own Markdown (its single `# ` H1 first) with links rewritten, ending in one newline.
 */
export function pinPolicyDoc(markdown: string, sourcePath: string, tag: string): string {
  const body = rewriteMarkdownLinks(markdown.replace(/\r\n/g, "\n"), sourcePath, tag).replace(/^\uFEFF/, "").trim();
  if (!/^# \S/.test(body)) throw new PinError(`${sourcePath} at ${tag} does not start with a "# " heading`);
  if (/^# /m.test(body.slice(1).replace(/^```[\s\S]*?^```/gm, ""))) {
    throw new PinError(`${sourcePath} at ${tag} has more than one "# " heading`);
  }
  const source = `${RELEASE_REPO_URL}/blob/${tag}/${sourcePath}`;
  return `<!-- Pinned from ${source} by scripts/pin-release.ts. Do not edit by hand. -->\n\n${body}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// The pin
// ---------------------------------------------------------------------------------------------------------------

/** The canonical bytes of `release.json`. */
export function serializeRelease(release: Release): string {
  return `${JSON.stringify(release, null, 2)}\n`;
}

export interface PinPaths {
  release: string;
  privacy: string;
  codeSigning: string;
}

export interface PinDeps {
  fetch: FetchLike;
  runOsslsigncode: OsslsigncodeRunner;
  env: Readonly<Record<string, string | undefined>>;
  paths: PinPaths;
  skipSignCheck: boolean;
  force: boolean;
  /** Trusted feed keys; production never passes this (the pinned k1/k2 apply). */
  keys?: ReadonlyMap<string, string>;
  tmpRoot?: string;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface PinResult {
  changed: boolean;
  release: Release;
  reason: string;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Writes `text` to `path` through a temp file in the same directory and a rename. */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(temp, text, "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Parses the existing `release.json`, or fails closed (unless `force`) when it does not validate. */
function parseExisting(text: string | null, force: boolean, warn: (message: string) => void): Release | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (force) return null;
    throw new PinError(`the existing release.json is not JSON (${messageOf(error)}); rerun with --force to replace it`);
  }
  const result = ReleaseSchema.safeParse(parsed);
  if (result.success) return result.data;
  if (force) {
    warn("note: --force: replacing an existing release.json that does not validate");
    return null;
  }
  throw new PinError(`the existing release.json does not validate (${result.error.message}); rerun with --force to replace it`);
}

/** Fetches `stable.json`, falling back to `alpha.json` only on HTTP 404, and verifies it. */
export async function fetchVerifiedFeed(
  fetchFn: FetchLike,
  keys: ReadonlyMap<string, string> = PINNED_KEYS,
  log: (message: string) => void = console.log,
): Promise<VerifiedFeed> {
  for (const channel of ["stable", "alpha"] as const) {
    const url = `${FEED_BASE_URL}/${channel}.json`;
    const response = await fetchResponse(fetchFn, url, {}, SMALL_TIMEOUT_MS);
    if (response.status === 404 && channel === "stable") {
      log("stable.json is not published (HTTP 404); falling back to alpha.json");
      continue;
    }
    if (!response.ok) throw new PinError(`GET ${url} returned HTTP ${response.status}`);
    const feed = verifyFeedEnvelope((await readBody(response, url, MAX_FEED_BYTES)).toString("utf8"), channel, keys);
    log(`verified ${channel}.json ${feed.version} (keyId ${feed.keyId})`);
    return feed;
  }
  throw new PinError("no feed is published");
}

/** The whole pin, with every side effect injected. Returns whether anything was written. */
export async function runPin(deps: PinDeps): Promise<PinResult> {
  const keys = deps.keys ?? PINNED_KEYS;
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  assertSkipSignCheckAllowed(deps.skipSignCheck, deps.env);

  const existingText = await readOptional(deps.paths.release);
  const existing = parseExisting(existingText, deps.force, warn);

  const feed = await fetchVerifiedFeed(deps.fetch, keys, log);
  if (existing !== null && !deps.force) {
    const order = compareVersions(feed.version, existing.version);
    if (order < 0) {
      throw new PinError(`refusing to downgrade release.json from ${existing.version} (${existing.channel}) to ${feed.version} (${feed.channel}); rerun with --force`);
    }
    if (existing.channel === "stable" && feed.channel === "alpha") {
      throw new PinError(`refusing to move release.json from the stable channel (${existing.version}) back to alpha (${feed.version}): stable.json is gone; rerun with --force`);
    }
    if (existing.channel !== feed.channel) log(`channel ${existing.channel} → ${feed.channel}`);
  }

  checkReleaseRsParity(await fetchText(deps.fetch, `${RAW_BASE_URL}/${feed.tag}/crates/cf-host/src/release.rs`), keys);
  log(`release.rs at ${feed.tag} pins the same k1/k2`);

  const sums = parseSha256Sums(await fetchText(deps.fetch, `${RELEASE_REPO_URL}/releases/download/${feed.tag}/SHA256SUMS.txt`));
  const apiHeaders: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (deps.env.GITHUB_TOKEN) apiHeaders.Authorization = `Bearer ${deps.env.GITHUB_TOKEN}`;
  const assets = parseReleaseAssets(await fetchText(deps.fetch, `${API_BASE_URL}/releases/tags/${feed.tag}`, apiHeaders), feed.tag);
  const { downloads } = crossMatchRelease(feed, sums, assets);
  log(`feed targets match SHA256SUMS.txt and the release API; selected ${DOWNLOAD_KEYS.length} direct downloads`);

  const windowsSigned = await checkWindowsSigned(downloads, {
    skipSignCheck: deps.skipSignCheck,
    env: deps.env,
    fetch: deps.fetch,
    runOsslsigncode: deps.runOsslsigncode,
    tmpRoot: deps.tmpRoot,
    warn,
  });
  log(`windowsSigned: ${windowsSigned}`);

  const docs: string[] = [];
  for (const doc of POLICY_DOCS) {
    docs.push(pinPolicyDoc(await fetchText(deps.fetch, `${RAW_BASE_URL}/${feed.tag}/${doc.source}`), doc.source, feed.tag));
  }
  const [privacy = "", codeSigning = ""] = docs;

  const parsed = ReleaseSchema.safeParse({
    schema: 1,
    channel: feed.channel,
    version: feed.version,
    tag: feed.tag,
    pubDate: feed.pubDate,
    minimumSystem: feed.minimumSystem,
    windowsSigned,
    releaseUrl: releaseTagUrl(feed.tag),
    downloads,
  } satisfies Release);
  if (!parsed.success) throw new PinError(`the new release.json does not validate: ${parsed.error.message}`);
  const release = parsed.data;
  const releaseText = serializeRelease(release);
  if (mentionsMsix(releaseText)) throw new PinError("release.json would mention .msix");

  const unchanged =
    existingText === releaseText &&
    (await readOptional(deps.paths.privacy)) === privacy &&
    (await readOptional(deps.paths.codeSigning)) === codeSigning;
  if (unchanged) return { changed: false, release, reason: `${release.tag} is already pinned; no change` };

  if (existing !== null && !deps.force && existing.version === release.version) {
    for (const key of DOWNLOAD_KEYS) {
      const before = existing.downloads[key];
      const after = release.downloads[key];
      if (before.sha256 !== after.sha256 || before.size !== after.size || before.url !== after.url) {
        throw new PinError(`${release.tag} is already pinned with a different ${key} (${before.sha256} → ${after.sha256}); rerun with --force`);
      }
    }
  }

  // The policy docs first: release.json is the commit point.
  await writeFileAtomic(deps.paths.privacy, privacy);
  await writeFileAtomic(deps.paths.codeSigning, codeSigning);
  await writeFileAtomic(deps.paths.release, releaseText);
  const from = existing === null ? "nothing" : `${existing.tag} (${existing.channel})`;
  return { changed: true, release, reason: `pinned ${release.tag} (${release.channel}) over ${from}` };
}

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------

const USAGE = `usage: node scripts/pin-release.ts [--skip-sign-check] [--force]

  --skip-sign-check  skip the osslsigncode Authenticode check and record windowsSigned: false
                     (refused when CI=true or CI=1)
  --force            replace release.json even on a downgrade, a same-version artifact change,
                     or an invalid existing file (feed verification is never skipped)`;

export interface CliOptions {
  skipSignCheck: boolean;
  force: boolean;
  help: boolean;
}

export function parseArgs(args: readonly string[]): CliOptions {
  const options: CliOptions = { skipSignCheck: false, force: false, help: false };
  for (const arg of args) {
    if (arg === "--skip-sign-check") options.skipSignCheck = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new PinError(`unknown argument ${JSON.stringify(arg)}\n${USAGE}`, 2);
  }
  return options;
}

/** The repository's own data paths. */
export function defaultPaths(root = resolve(dirname(fileURLToPath(import.meta.url)), "..")): PinPaths {
  const data = join(root, "src", "data");
  return { release: join(data, "release.json"), privacy: join(data, "privacy.pin.md"), codeSigning: join(data, "code-signing.pin.md") };
}

async function main(): Promise<number> {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
      return 0;
    }
    const result = await runPin({
      fetch: (url, init) => fetch(url, init),
      runOsslsigncode,
      env: process.env,
      paths: defaultPaths(),
      skipSignCheck: options.skipSignCheck,
      force: options.force,
    });
    console.log(result.reason);
    if (process.env.GITHUB_OUTPUT) {
      const r = result.release;
      await appendFile(process.env.GITHUB_OUTPUT, `changed=${result.changed}\nversion=${r.version}\ntag=${r.tag}\nchannel=${r.channel}\n`);
    }
    return 0;
  } catch (error) {
    if (error instanceof PinError) {
      console.error(`pin-release: ${error.message}`);
      return error.exitCode;
    }
    console.error(`pin-release: unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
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

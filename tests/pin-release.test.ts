// scripts/pin-release.ts (WEB-02), fully offline: the real public alpha.25 feed, SHA256SUMS.txt, release API data,
// release.rs excerpt and policy docs live in tests/fixtures/pin/; every network call, osslsigncode run and file path
// is injected. Ephemeral Ed25519 keys stand in for k2 and for tampered feeds.
import { generateKeyPairSync, sign as ed25519Sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_BASE_URL,
  assertSkipSignCheckAllowed,
  channelAdmitsVersion,
  checkReleaseRsParity,
  checkWindowsSigned,
  classifyOsslsigncode,
  compareVersions,
  crossMatchRelease,
  decodeBase64Strict,
  defaultPaths,
  ed25519Verify,
  FEED_BASE_URL,
  FEED_DOMAIN,
  FeedMovedError,
  fetchVerifiedFeed,
  parseArgs,
  parseReleaseAssets,
  parseSha256Sums,
  PinError,
  pinPolicyDoc,
  PINNED_KEYS,
  RAW_BASE_URL,
  rewriteLinkTarget,
  rewriteMarkdownLinks,
  runPin,
  serializeRelease,
  sha256Hex,
  verifyFeedEnvelope,
} from "../scripts/pin-release.ts";
import type { CommandResult, FetchLike, OsslsigncodeRunner, PinPaths, VerifiedFeed } from "../scripts/pin-release.ts";
import {
  DOWNLOAD_KEYS,
  downloadFilename,
  mentionsMsix,
  RELEASE_REPO_URL,
  ReleaseSchema,
  releaseAssetUrl,
  releaseTagUrl,
} from "../src/core/release-schema.ts";
import type { Download, DownloadKey, Release } from "../src/core/release-schema.ts";

// ---------------------------------------------------------------------------------------------------------------
// Fixtures and fakes
// ---------------------------------------------------------------------------------------------------------------

const FIXTURES = new URL("./fixtures/pin/", import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES), "utf8");

const ALPHA_FEED = fixture("alpha-feed.json");
const SUMS = fixture("SHA256SUMS.txt");
const RELEASE_API = fixture("release-api.json");
const RELEASE_RS = fixture("release.rs.txt");
const PRIVACY = fixture("PRIVACY.md");
const CODE_SIGNING = fixture("CODE_SIGNING_POLICY.md");

const REAL_VERSION = "4.0.0-alpha.25";
const REAL_TAG = `v${REAL_VERSION}`;
const K1 = "DI1k8yZadBgJWGIg38SDZUIzekpEXcqPWI7B2ZujdeQ=";
const K2 = "oF81hz0wrPKqFyT1//9fn9MsirBuLPmOtDUEZxTXjek=";

interface Signer {
  publicB64: string;
  privateKey: KeyObject;
}

function makeSigner(): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return { publicB64: Buffer.from(spki.subarray(12)).toString("base64"), privateKey };
}

/** A feed envelope signed by `signer` (over the domain-prefixed payload unless `domain` says otherwise). */
function seal(payload: unknown, signer: Signer, options: { keyId?: string; envelope?: unknown; domain?: string } = {}): string {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  const signature = ed25519Sign(null, Buffer.from((options.domain ?? FEED_DOMAIN) + text, "utf8"), signer.privateKey);
  return JSON.stringify({ envelope: "envelope" in options ? options.envelope : 1, keyId: options.keyId ?? "k2", signature: signature.toString("base64"), payload: text });
}

const realPayload = (): Record<string, unknown> => JSON.parse(JSON.parse(ALPHA_FEED).payload as string) as Record<string, unknown>;

type Route = () => Response | Promise<Response>;
interface FakeFetch {
  fetch: FetchLike;
  calls: { url: string; headers: Record<string, string> }[];
}

/** Serves `routes` by exact URL; anything else is a 404. */
function fakeFetch(routes: Record<string, Route>): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, headers: { ...init?.headers } });
      const route = routes[url];
      return route ? route() : new Response("Not Found", { status: 404 });
    },
  };
}

const text = (body: string | Buffer, status = 200): Route => () =>
  new Response(typeof body === "string" ? body : Uint8Array.from(body), { status });

const feedUrl = (channel: string) => `${FEED_BASE_URL}/${channel}.json`;
const rsUrl = (tag: string) => `${RAW_BASE_URL}/${tag}/crates/cf-host/src/release.rs`;
const sumsUrl = (tag: string) => `${RELEASE_REPO_URL}/releases/download/${tag}/SHA256SUMS.txt`;
const apiUrl = (tag: string) => `${API_BASE_URL}/releases/tags/${tag}`;
const docUrl = (tag: string, path: string) => `${RAW_BASE_URL}/${tag}/${path}`;

/** The real alpha.25 release, offline. */
function realRoutes(overrides: Record<string, Route> = {}): Record<string, Route> {
  return {
    [feedUrl("alpha")]: text(ALPHA_FEED),
    [rsUrl(REAL_TAG)]: text(RELEASE_RS),
    [sumsUrl(REAL_TAG)]: text(SUMS),
    [apiUrl(REAL_TAG)]: text(RELEASE_API),
    [docUrl(REAL_TAG, "docs/PRIVACY.md")]: text(PRIVACY),
    [docUrl(REAL_TAG, "docs/CODE_SIGNING_POLICY.md")]: text(CODE_SIGNING),
    ...overrides,
  };
}

interface World {
  version: string;
  tag: string;
  routes: Record<string, Route>;
  files: Map<string, Buffer>;
  keys: Map<string, string>;
}

/** A complete, self-consistent synthetic release signed by ephemeral k1/k2 keys (`signWith` signs the feed). */
function syntheticWorld(options: { version: string; channel?: "stable" | "alpha"; k1: Signer; k2: Signer; signWith?: "k1" | "k2" }): World {
  const { version } = options;
  const tag = `v${version}`;
  const channel = options.channel ?? "alpha";
  const names = [
    `ConsensFlow4-${version}-macos-arm64.app.tar.gz`,
    `ConsensFlow4-${version}-macos-arm64.dmg`,
    `ConsensFlow4-${version}-macos-x64.app.tar.gz`,
    `ConsensFlow4-${version}-macos-x64.dmg`,
    `ConsensFlow4-${version}-x64-portable.exe`,
    `ConsensFlow4-${version}-x64-portable.zip`,
    `ConsensFlow4-${version}-x64-setup.exe`,
    `ConsensFlow4-${version}-x64.msix`,
    "consensflow4-host-darwin-arm64.tar.gz",
    "consensflow4-host-windows-x64.zip",
  ];
  const files = new Map(names.map((name) => [name, Buffer.from(`synthetic ${name} bytes`)]));
  const entry = (name: string) => {
    const body = files.get(name) ?? Buffer.alloc(0);
    return { url: releaseAssetUrl(tag, name), sha256: sha256Hex(body), size: body.length };
  };
  const payload = {
    schema: 1,
    kind: "cf4-desktop-feed",
    channel,
    version,
    pubDate: "2026-12-11T09:00:00Z",
    notes: `ConsensFlow 4 v${version}\n`,
    protocol: { min: 20, max: 20 },
    minimumSystem: { macos: "11.0", windows: "10.0.19041" },
    targets: {
      "darwin-arm64": { kind: "macos-app-tar-gz", ...entry(`ConsensFlow4-${version}-macos-arm64.app.tar.gz`) },
      "darwin-x64": { kind: "macos-app-tar-gz", ...entry(`ConsensFlow4-${version}-macos-x64.app.tar.gz`) },
      "windows-x64": { kind: "windows-nsis-setup", ...entry(`ConsensFlow4-${version}-x64-setup.exe`) },
    },
  };
  const signWith = options.signWith ?? "k1";
  const feed = seal(payload, signWith === "k1" ? options.k1 : options.k2, { keyId: signWith });
  const sums = names.map((name) => `${sha256Hex(files.get(name) ?? Buffer.alloc(0))}  ${name}`).join("\n") + "\n";
  const api = JSON.stringify({
    tag_name: tag,
    draft: false,
    assets: names.map((name) => ({
      name,
      size: files.get(name)?.length ?? 0,
      browser_download_url: releaseAssetUrl(tag, name),
      digest: `sha256:${sha256Hex(files.get(name) ?? Buffer.alloc(0))}`,
    })),
  });
  const releaseRs = RELEASE_RS.replace(K1, options.k1.publicB64).replace(K2, options.k2.publicB64);
  const routes: Record<string, Route> = {
    [feedUrl(channel)]: text(feed),
    [rsUrl(tag)]: text(releaseRs),
    [sumsUrl(tag)]: text(sums),
    [apiUrl(tag)]: text(api),
    [docUrl(tag, "docs/PRIVACY.md")]: text(PRIVACY),
    [docUrl(tag, "docs/CODE_SIGNING_POLICY.md")]: text(CODE_SIGNING),
  };
  for (const [name, body] of files) routes[releaseAssetUrl(tag, name)] = text(body);
  return { version, tag, routes, files, keys: new Map([["k1", options.k1.publicB64], ["k2", options.k2.publicB64]]) };
}

const silent = { log: () => {}, warn: () => {} };
// Shaped like osslsigncode's own output (pe.c pe_check_file / osslsigncode.c main).
const unsigned: OsslsigncodeRunner = async () => ({
  code: 1,
  output: "Current PE checksum   : 00000000\nCalculated PE checksum: 00BD4F2A\nWarning: invalid PE checksum\nNo signature found\nFailed\n",
});
const signed: OsslsigncodeRunner = async () => ({ code: 0, output: "Signature verification: ok\n\nNumber of verified signatures: 1\nSucceeded\n" });
const neverRun: OsslsigncodeRunner = async () => {
  throw new Error("osslsigncode must not run");
};

async function expectPinError(promise: Promise<unknown> | (() => unknown), pattern: RegExp, exitCode = 1): Promise<PinError> {
  let caught: unknown;
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PinError);
  const error = caught as PinError;
  expect(error.message).toMatch(pattern);
  expect(error.exitCode).toBe(exitCode);
  return error;
}

let dir = "";
let paths: PinPaths;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pin-release-test-"));
  paths = { release: join(dir, "release.json"), privacy: join(dir, "privacy.pin.md"), codeSigning: join(dir, "code-signing.pin.md") };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Feed verification
// ---------------------------------------------------------------------------------------------------------------

describe("verifyFeedEnvelope: the real alpha.json", () => {
  it("verifies the live alpha.25 feed with the pinned k1", () => {
    const feed = verifyFeedEnvelope(ALPHA_FEED, "alpha");
    expect(feed).toMatchObject({
      keyId: "k1",
      channel: "alpha",
      version: REAL_VERSION,
      tag: REAL_TAG,
      pubDate: "2026-12-10T12:38:54Z",
      minimumSystem: { macos: "11.0", windows: "10.0.19041" },
    });
    expect(feed.targets["windows-x64"]).toEqual({
      kind: "windows-nsis-setup",
      url: releaseAssetUrl(REAL_TAG, "ConsensFlow4-4.0.0-alpha.25-x64-setup.exe"),
      sha256: "1593a357cde5db03a9da5ff5a677eb901d96c9cefbc1a7efde3ed444eefe419e",
      size: 12405322,
    });
  });

  it("pins exactly k1 and k2", () => {
    expect([...PINNED_KEYS]).toEqual([
      ["k1", K1],
      ["k2", K2],
    ]);
    for (const key of PINNED_KEYS.values()) expect(decodeBase64Strict(key, 32, "key")).toHaveLength(32);
  });

  it("needs the domain prefix: the payload alone does not verify", () => {
    const envelope = JSON.parse(ALPHA_FEED) as { signature: string; payload: string };
    const signature = Buffer.from(envelope.signature, "base64");
    expect(ed25519Verify(Buffer.from(FEED_DOMAIN + envelope.payload), signature, K1)).toBe(true);
    expect(ed25519Verify(Buffer.from(envelope.payload), signature, K1)).toBe(false);
    expect(ed25519Verify(Buffer.from(FEED_DOMAIN + envelope.payload), signature, K2)).toBe(false);
  });

  it("refuses the real feed when another channel was requested", async () => {
    await expectPinError(() => verifyFeedEnvelope(ALPHA_FEED, "stable"), /is for channel "alpha", not stable/);
  });

  it("refuses the real feed when the keys do not include its signer", async () => {
    const k1 = makeSigner();
    await expectPinError(() => verifyFeedEnvelope(ALPHA_FEED, "alpha", new Map([["k1", k1.publicB64], ["k2", K2]])), /does not verify with k1/);
  });
});

describe("verifyFeedEnvelope: keys", () => {
  const k2 = makeSigner();
  const keys = new Map([["k1", K1], ["k2", k2.publicB64]]);

  it("accepts a feed signed by the k2 key", () => {
    const feed = verifyFeedEnvelope(seal(realPayload(), k2, { keyId: "k2" }), "alpha", keys);
    expect(feed.keyId).toBe("k2");
    expect(feed.version).toBe(REAL_VERSION);
  });

  it.each(["k3", "K1", "", "constructor", "__proto__", "toString"])("refuses the unknown keyId %j", async (keyId) => {
    await expectPinError(() => verifyFeedEnvelope(seal(realPayload(), k2, { keyId }), "alpha", keys), /unknown keyId/);
  });

  it("refuses a k2 feed claiming to be k1", async () => {
    await expectPinError(() => verifyFeedEnvelope(seal(realPayload(), k2, { keyId: "k1" }), "alpha", keys), /does not verify with k1/);
  });

  it("refuses a missing or non-string keyId", async () => {
    const envelope = JSON.parse(seal(realPayload(), k2)) as Record<string, unknown>;
    delete envelope.keyId;
    await expectPinError(() => verifyFeedEnvelope(JSON.stringify(envelope), "alpha", keys), /no keyId/);
    await expectPinError(() => verifyFeedEnvelope(JSON.stringify({ ...envelope, keyId: 1 }), "alpha", keys), /no keyId/);
  });
});

describe("verifyFeedEnvelope: rejections", () => {
  const k2 = makeSigner();
  const keys = new Map([["k1", K1], ["k2", k2.publicB64]]);
  const sealed = (mutate: (payload: Record<string, unknown>) => void) => {
    const payload = realPayload();
    mutate(payload);
    return seal(payload, k2);
  };

  it("refuses a tampered signature", async () => {
    const envelope = JSON.parse(ALPHA_FEED) as { signature: string };
    const bytes = Buffer.from(envelope.signature, "base64");
    bytes[0] = (bytes[0] ?? 0) ^ 0x01;
    await expectPinError(() => verifyFeedEnvelope(JSON.stringify({ ...envelope, signature: bytes.toString("base64") }), "alpha"), /does not verify/);
  });

  it("refuses a tampered payload", async () => {
    const envelope = JSON.parse(ALPHA_FEED) as { payload: string };
    const payload = envelope.payload.replace("4.0.0-alpha.25", "4.0.0-alpha.99");
    expect(payload).not.toBe(envelope.payload);
    await expectPinError(() => verifyFeedEnvelope(JSON.stringify({ ...envelope, payload }), "alpha"), /does not verify/);
    const sha = envelope.payload.replace("1593a357", "0593a357");
    await expectPinError(() => verifyFeedEnvelope(JSON.stringify({ ...envelope, payload: sha }), "alpha"), /does not verify/);
  });

  it("refuses a signature made without the domain prefix", async () => {
    await expectPinError(() => verifyFeedEnvelope(seal(realPayload(), k2, { domain: "" }), "alpha", keys), /does not verify/);
    await expectPinError(() => verifyFeedEnvelope(seal(realPayload(), k2, { domain: "cf4-desktop-feed-v2\n" }), "alpha", keys), /does not verify/);
  });

  it.each([2, 0, "1", null])("refuses envelope %j", async (envelope) => {
    await expectPinError(() => verifyFeedEnvelope(seal(realPayload(), k2, { envelope }), "alpha", keys), /unsupported envelope/);
  });

  it("refuses schema !== 1", async () => {
    await expectPinError(() => verifyFeedEnvelope(sealed((p) => (p.schema = 2)), "alpha", keys), /unsupported schema 2/);
    await expectPinError(() => verifyFeedEnvelope(sealed((p) => delete p.schema), "alpha", keys), /unsupported schema/);
  });

  it("refuses another kind", async () => {
    await expectPinError(() => verifyFeedEnvelope(sealed((p) => (p.kind = "cf4-host-manifest")), "alpha", keys), /kind "cf4-host-manifest" is not cf4-desktop-feed/);
  });

  it("refuses a channel mismatch", async () => {
    await expectPinError(() => verifyFeedEnvelope(sealed((p) => (p.channel = "stable")), "alpha", keys), /is for channel "stable", not alpha/);
    await expectPinError(() => verifyFeedEnvelope(sealed((p) => (p.channel = "canary")), "stable", keys), /is for channel "canary", not stable/);
  });

  it("refuses movedTo with the new URL and exit code 3", async () => {
    const error = await expectPinError(
      () => verifyFeedEnvelope(sealed((p) => (p.movedTo = "https://example.org/feeds/alpha.json")), "alpha", keys),
      /moved to https:\/\/example\.org\/feeds\/alpha\.json/,
      3,
    );
    expect(error).toBeInstanceOf(FeedMovedError);
    expect((error as FeedMovedError).url).toBe("https://example.org/feeds/alpha.json");
    await expectPinError(() => verifyFeedEnvelope(sealed((p) => (p.movedTo = 7)), "alpha", keys), /movedTo is not a string/);
  });

  it("accepts an absent, null or empty movedTo", () => {
    expect(verifyFeedEnvelope(sealed((p) => (p.movedTo = null)), "alpha", keys).version).toBe(REAL_VERSION);
    expect(verifyFeedEnvelope(sealed((p) => (p.movedTo = "")), "alpha", keys).version).toBe(REAL_VERSION);
  });

  it("refuses invalid JSON and non-objects", async () => {
    await expectPinError(() => verifyFeedEnvelope("{not json", "alpha"), /not valid JSON/);
    await expectPinError(() => verifyFeedEnvelope("[]", "alpha"), /not a JSON object/);
    await expectPinError(() => verifyFeedEnvelope(seal("{oops", k2), "alpha", keys), /payload is not valid JSON/);
    await expectPinError(() => verifyFeedEnvelope(seal("[1]", k2), "alpha", keys), /payload is not a JSON object/);
    await expectPinError(() => verifyFeedEnvelope(" ".repeat(1024 * 1024 + 1), "alpha"), /over 1 MiB/);
  });

  it("refuses bad base64 or a signature that is not 64 bytes", async () => {
    const envelope = JSON.parse(seal(realPayload(), k2)) as Record<string, unknown>;
    const signature = envelope.signature as string;
    const withSignature = (value: unknown) => JSON.stringify({ ...envelope, signature: value });
    await expectPinError(() => verifyFeedEnvelope(withSignature(`${signature.slice(0, -2)}!=`), "alpha", keys), /not valid base64/);
    await expectPinError(() => verifyFeedEnvelope(withSignature(signature.replace(/==$/, "")), "alpha", keys), /not valid base64/);
    await expectPinError(() => verifyFeedEnvelope(withSignature(Buffer.alloc(63).toString("base64")), "alpha", keys), /63 bytes, not 64/);
    await expectPinError(() => verifyFeedEnvelope(withSignature(Buffer.alloc(65).toString("base64")), "alpha", keys), /65 bytes, not 64/);
    await expectPinError(() => verifyFeedEnvelope(withSignature(`${signature.slice(0, -3)}B==`), "alpha", keys), /canonical|does not verify/);
    await expectPinError(() => verifyFeedEnvelope(withSignature(42), "alpha", keys), /no signature/);
  });

  type Mutate = (payload: Record<string, unknown>) => void;
  const target = (payload: Record<string, unknown>, name: string): Record<string, unknown> =>
    (payload.targets as Record<string, Record<string, unknown>>)[name] ?? {};
  const payloadCases: [string, Mutate, RegExp][] = [
    ["missing version", (p) => { delete p.version; }, /version undefined is not canonical SemVer/],
    ["v-prefixed version", (p) => { p.version = "v4.0.0"; }, /not canonical SemVer/],
    ["build metadata", (p) => { p.version = "4.0.0-alpha.25+build.1"; }, /not canonical SemVer/],
    ["leading zero", (p) => { p.version = "4.0.0-alpha.025"; }, /not canonical SemVer/],
    ["a beta on alpha", (p) => { p.version = "4.0.0-beta.1"; }, /cannot carry 4\.0\.0-beta\.1/],
    ["missing pubDate", (p) => { delete p.pubDate; }, /pubDate/],
    ["malformed pubDate", (p) => { p.pubDate = "yesterday"; }, /pubDate/],
    ["missing minimumSystem", (p) => { delete p.minimumSystem; }, /minimumSystem/],
    ["malformed minimumSystem", (p) => { p.minimumSystem = { macos: "11", windows: "ten" }; }, /minimumSystem/],
    ["missing targets", (p) => { delete p.targets; }, /targets are missing/],
    ["missing target", (p) => { delete (p.targets as Record<string, unknown>)["darwin-x64"]; }, /target darwin-x64 is missing/],
    ["uppercase sha256", (p) => { target(p, "darwin-arm64").sha256 = String(target(p, "darwin-arm64").sha256).toUpperCase(); }, /target darwin-arm64 is missing or malformed/],
    ["zero size", (p) => { target(p, "windows-x64").size = 0; }, /target windows-x64 is missing or malformed/],
    ["fractional size", (p) => { target(p, "windows-x64").size = 1.5; }, /target windows-x64 is missing or malformed/],
    ["wrong target kind", (p) => { target(p, "windows-x64").kind = "windows-msix"; }, /kind "windows-msix" is not windows-nsis-setup/],
  ];

  it.each(payloadCases)("refuses %s", async (_name, mutate, pattern) => {
    await expectPinError(() => verifyFeedEnvelope(sealed(mutate), "alpha", keys), pattern);
  });

  it("applies CF4 channel admission", () => {
    expect(channelAdmitsVersion("stable", "4.0.0")).toBe(true);
    expect(channelAdmitsVersion("stable", "4.0.0-alpha.25")).toBe(false);
    expect(channelAdmitsVersion("alpha", "4.0.0-alpha.25")).toBe(true);
    expect(channelAdmitsVersion("alpha", "4.0.0")).toBe(true);
    expect(channelAdmitsVersion("alpha", "4.0.0-rc.1")).toBe(false);
    expect(channelAdmitsVersion("alpha", "4.0.0-alphabet.1")).toBe(false);
  });
});

describe("fetchVerifiedFeed: channel selection", () => {
  it("falls back to alpha.json when stable.json is 404", async () => {
    const logs: string[] = [];
    const fake = fakeFetch(realRoutes());
    const feed = await fetchVerifiedFeed(fake.fetch, PINNED_KEYS, (message) => logs.push(message));
    expect(feed.channel).toBe("alpha");
    expect(fake.calls.map((call) => call.url)).toEqual([feedUrl("stable"), feedUrl("alpha")]);
    expect(logs.join("\n")).toMatch(/stable\.json is not published \(HTTP 404\); falling back to alpha\.json/);
  });

  it("uses stable.json when it is published", async () => {
    const k2 = makeSigner();
    const payload = { ...realPayload(), channel: "stable", version: "4.0.0" };
    const fake = fakeFetch({ [feedUrl("stable")]: text(seal(payload, k2)) });
    const feed = await fetchVerifiedFeed(fake.fetch, new Map([["k1", K1], ["k2", k2.publicB64]]), () => {});
    expect(feed).toMatchObject({ channel: "stable", version: "4.0.0", keyId: "k2" });
    expect(fake.calls).toHaveLength(1);
  });

  it.each([500, 403, 301])("fails closed when stable.json returns HTTP %i", async (status) => {
    const fake = fakeFetch(realRoutes({ [feedUrl("stable")]: text("nope", status) }));
    await expectPinError(fetchVerifiedFeed(fake.fetch, PINNED_KEYS, () => {}), new RegExp(`stable\\.json returned HTTP ${status}`));
    expect(fake.calls).toHaveLength(1);
  });

  it("fails closed on a network error", async () => {
    const fetchFn: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    await expectPinError(fetchVerifiedFeed(fetchFn, PINNED_KEYS, () => {}), /stable\.json failed: fetch failed/);
  });

  it("fails closed when alpha.json is also missing", async () => {
    await expectPinError(fetchVerifiedFeed(fakeFetch({}).fetch, PINNED_KEYS, () => {}), /alpha\.json returned HTTP 404/);
  });

  it("does not fall back to alpha when stable.json is published but invalid", async () => {
    const fake = fakeFetch(realRoutes({ [feedUrl("stable")]: text(ALPHA_FEED) }));
    await expectPinError(fetchVerifiedFeed(fake.fetch, PINNED_KEYS, () => {}), /is for channel "alpha", not stable/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// SemVer order
// ---------------------------------------------------------------------------------------------------------------

describe("compareVersions (publish-feed.sh key() order)", () => {
  // Sorted by the publish-feed.sh Python key()/cmp() itself (checked once with python3).
  const ordered = [
    "3.9.9",
    "4.0.0-0",
    "4.0.0-1",
    "4.0.0-9",
    "4.0.0-10",
    "4.0.0-0a",
    "4.0.0-A",
    "4.0.0-Z.1",
    "4.0.0-alpha",
    "4.0.0-alpha.1",
    "4.0.0-alpha.9",
    "4.0.0-alpha.25",
    "4.0.0-alpha.25.1",
    "4.0.0-alpha.beta",
    "4.0.0-alpha-2",
    "4.0.0-beta",
    "4.0.0-beta.1",
    "4.0.0-beta.2",
    "4.0.0-beta.11",
    "4.0.0-rc.1",
    "4.0.0",
    "4.0.1-alpha.1",
    "4.0.1",
    "4.1.0",
    "4.10.0",
    "10.0.0",
  ];

  it("orders every pair exactly", () => {
    for (const [i, a] of ordered.entries()) {
      for (const [j, b] of ordered.entries()) {
        expect([a, b, compareVersions(a, b)]).toEqual([a, b, i < j ? -1 : i > j ? 1 : 0]);
      }
    }
  });

  it("keeps the documented examples", () => {
    expect(compareVersions("4.0.0-alpha.9", "4.0.0-alpha.25")).toBe(-1);
    expect(compareVersions("4.0.0-alpha.25", "4.0.0-beta.1")).toBe(-1);
    expect(compareVersions("4.0.0-beta.1", "4.0.0")).toBe(-1);
    expect(compareVersions("4.0.0-1", "4.0.0-alpha")).toBe(-1);
    expect(compareVersions("4.0.0-alpha.26", "4.0.0-alpha.25")).toBe(1);
  });

  it("ignores build metadata and handles huge numbers", () => {
    expect(compareVersions("4.0.0+build.7", "4.0.0")).toBe(0);
    expect(compareVersions("4.0.0-alpha.9007199254740993", "4.0.0-alpha.9007199254740992")).toBe(1);
  });

  it("refuses a non-SemVer version", async () => {
    await expectPinError(() => compareVersions("4.0", "4.0.0"), /not SemVer 2\.0/);
    await expectPinError(() => compareVersions("4.0.0", "04.0.0"), /not SemVer 2\.0/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// release.rs parity
// ---------------------------------------------------------------------------------------------------------------

describe("checkReleaseRsParity", () => {
  it("accepts release.rs at the real tag", () => {
    expect(() => checkReleaseRsParity(RELEASE_RS)).not.toThrow();
  });

  it("refuses a changed k1", async () => {
    await expectPinError(() => checkReleaseRsParity(RELEASE_RS.replace(K1, makeSigner().publicB64)), /DEFAULT_RELEASE_PUBLIC_KEY_B64/);
  });

  it("refuses a changed k2", async () => {
    await expectPinError(() => checkReleaseRsParity(RELEASE_RS.replace(K2, makeSigner().publicB64)), /BACKUP_RELEASE_PUBLIC_KEY_B64/);
  });

  it("refuses swapped key ids", async () => {
    const swapped = RELEASE_RS.replace('BACKUP_KEY_ID: &str = "k2"', 'BACKUP_KEY_ID: &str = "k1"');
    await expectPinError(() => checkReleaseRsParity(swapped), /BACKUP_KEY_ID/);
  });

  it("refuses an extra public key constant", async () => {
    const extra = `${RELEASE_RS}\npub const THIRD_RELEASE_PUBLIC_KEY_B64: &str = "${makeSigner().publicB64}";\n`;
    await expectPinError(() => checkReleaseRsParity(extra), /THIRD_RELEASE_PUBLIC_KEY_B64 .* is not a pinned key/);
  });

  it("refuses a missing key or another feed domain", async () => {
    await expectPinError(() => checkReleaseRsParity("// nothing here"), /DEFAULT_KEY_ID/);
    await expectPinError(() => checkReleaseRsParity(RELEASE_RS.replace("cf4-desktop-feed-v1", "cf4-desktop-feed-v2")), /DESKTOP_FEED_DOMAIN/);
  });

  it("checks against injected keys", async () => {
    const k1 = makeSigner();
    await expectPinError(() => checkReleaseRsParity(RELEASE_RS, new Map([["k1", k1.publicB64], ["k2", K2]])), /DEFAULT_RELEASE_PUBLIC_KEY_B64/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// SHA256SUMS.txt cross-match and download selection
// ---------------------------------------------------------------------------------------------------------------

describe("crossMatchRelease", () => {
  const feed = (): VerifiedFeed => verifyFeedEnvelope(ALPHA_FEED, "alpha");
  const sums = () => parseSha256Sums(SUMS);
  const assets = () => parseReleaseAssets(RELEASE_API, REAL_TAG);

  it("matches the real feed targets and selects exactly the 5 direct downloads", () => {
    const { targets, downloads } = crossMatchRelease(feed(), sums(), assets());
    expect(targets["darwin-arm64"]).toMatchObject({ filename: "ConsensFlow4-4.0.0-alpha.25-macos-arm64.app.tar.gz", size: 18680117 });
    expect(Object.keys(downloads)).toEqual([...DOWNLOAD_KEYS]);
    expect(downloads).toEqual({
      macosArm64Dmg: {
        filename: "ConsensFlow4-4.0.0-alpha.25-macos-arm64.dmg",
        url: releaseAssetUrl(REAL_TAG, "ConsensFlow4-4.0.0-alpha.25-macos-arm64.dmg"),
        sha256: "e30a627a1620012008a6bd03536d7a8ba51b7645980b4dd3e74bacd3dc33e737",
        size: 20619210,
      },
      macosX64Dmg: {
        filename: "ConsensFlow4-4.0.0-alpha.25-macos-x64.dmg",
        url: releaseAssetUrl(REAL_TAG, "ConsensFlow4-4.0.0-alpha.25-macos-x64.dmg"),
        sha256: "44472ec01afd31da18c4490b2319045204b7d45ca38f71f5edca8896eb010826",
        size: 22033681,
      },
      windowsX64Setup: {
        filename: "ConsensFlow4-4.0.0-alpha.25-x64-setup.exe",
        url: releaseAssetUrl(REAL_TAG, "ConsensFlow4-4.0.0-alpha.25-x64-setup.exe"),
        sha256: "1593a357cde5db03a9da5ff5a677eb901d96c9cefbc1a7efde3ed444eefe419e",
        size: 12405322,
      },
      windowsX64PortableExe: {
        filename: "ConsensFlow4-4.0.0-alpha.25-x64-portable.exe",
        url: releaseAssetUrl(REAL_TAG, "ConsensFlow4-4.0.0-alpha.25-x64-portable.exe"),
        sha256: "26d43a5ec8c0ec4f07aec1315100c8255c7f700c377111fde0f2ba597ec99b10",
        size: 12259783,
      },
      windowsX64PortableZip: {
        filename: "ConsensFlow4-4.0.0-alpha.25-x64-portable.zip",
        url: releaseAssetUrl(REAL_TAG, "ConsensFlow4-4.0.0-alpha.25-x64-portable.zip"),
        sha256: "c891594a4995d674444f76f6962c3e54618a49696d2238cb64415dbfe645a5c7",
        size: 17422163,
      },
    });
  });

  it("excludes .msix and host archives although SHA256SUMS.txt lists them", () => {
    expect([...sums().keys()].some((name) => name.endsWith(".msix"))).toBe(true);
    expect([...sums().keys()].some((name) => name.startsWith("consensflow4-host-"))).toBe(true);
    const { downloads } = crossMatchRelease(feed(), sums(), assets());
    const json = JSON.stringify(downloads);
    expect(json.toLowerCase()).not.toContain(".msix");
    expect(json).not.toContain("consensflow4-host-");
    expect(json).not.toContain(".app.tar.gz");
    expect(mentionsMsix(downloads)).toBe(false);
  });

  it("refuses a feed target whose SHA-256 is not the one in SHA256SUMS.txt", async () => {
    const tampered = parseSha256Sums(SUMS.replace("7f3d91d70f078c6c", "0f3d91d70f078c6c"));
    // The release API digest catches it first; without digests, the feed-vs-SHA256SUMS.txt check does.
    await expectPinError(() => crossMatchRelease(feed(), tampered, assets()), /macos-arm64\.app\.tar\.gz digest sha256:7f3d91d7.* does not match SHA256SUMS\.txt 0f3d91d7/);
    const noDigests = parseReleaseAssets(RELEASE_API.replace(/"digest": "sha256:[0-9a-f]{64}"/g, '"digest": null'), REAL_TAG);
    expect([...noDigests.values()].every((asset) => asset.digest === null)).toBe(true);
    expect(() => crossMatchRelease(feed(), sums(), noDigests)).not.toThrow();
    await expectPinError(() => crossMatchRelease(feed(), tampered, noDigests), /darwin-arm64 SHA-256 7f3d91d7.* does not match SHA256SUMS\.txt 0f3d91d7/);
    const feedSide = feed();
    feedSide.targets["windows-x64"].sha256 = "0".repeat(64);
    await expectPinError(() => crossMatchRelease(feedSide, sums(), assets()), /windows-x64 SHA-256 0{64} does not match SHA256SUMS\.txt 1593a357/);
  });

  it("refuses a feed target missing from SHA256SUMS.txt", async () => {
    const without = SUMS.split("\n").filter((line) => !line.endsWith("-x64-setup.exe")).join("\n");
    await expectPinError(() => crossMatchRelease(feed(), parseSha256Sums(without), assets()), /SHA256SUMS\.txt for v4\.0\.0-alpha\.25 has no ConsensFlow4-4\.0\.0-alpha\.25-x64-setup\.exe/);
  });

  it("refuses a release asset size that differs from the feed", async () => {
    const api = RELEASE_API.replace('"size": 19916533', '"size": 19916534');
    await expectPinError(() => crossMatchRelease(feed(), sums(), parseReleaseAssets(api, REAL_TAG)), /darwin-x64 size 19916533 does not match the release asset size 19916534/);
  });

  it("refuses a release asset URL or digest that differs", async () => {
    const url = RELEASE_API.replace(
      "download/v4.0.0-alpha.25/ConsensFlow4-4.0.0-alpha.25-macos-x64.dmg\"",
      "download/v4.0.0-alpha.24/ConsensFlow4-4.0.0-alpha.25-macos-x64.dmg\"",
    );
    expect(url).not.toBe(RELEASE_API);
    await expectPinError(() => crossMatchRelease(feed(), sums(), parseReleaseAssets(url, REAL_TAG)), /macos-x64\.dmg URL .* is not/);
    const digest = RELEASE_API.replace("sha256:c891594a", "sha256:0891594a");
    await expectPinError(() => crossMatchRelease(feed(), sums(), parseReleaseAssets(digest, REAL_TAG)), /portable\.zip digest .* does not match/);
  });

  it("refuses a missing direct download", async () => {
    const without = SUMS.split("\n").filter((line) => !line.endsWith("-x64-portable.zip")).join("\n");
    await expectPinError(() => crossMatchRelease(feed(), parseSha256Sums(without), assets()), /has no ConsensFlow4-4\.0\.0-alpha\.25-x64-portable\.zip/);
  });

  it("refuses a feed target URL outside the tag", async () => {
    const moved = feed();
    moved.targets["darwin-x64"].url = moved.targets["darwin-x64"].url.replace("v4.0.0-alpha.25/", "v4.0.0-alpha.24/");
    await expectPinError(() => crossMatchRelease(moved, sums(), assets()), /feed target darwin-x64 URL .* is not/);
  });

  it("parses SHA256SUMS.txt strictly", async () => {
    expect(parseSha256Sums(SUMS).size).toBe(23);
    expect(parseSha256Sums(`${"a".repeat(64)} *file.bin\r\n`).get("file.bin")).toBe("a".repeat(64));
    await expectPinError(() => parseSha256Sums(`${"A".repeat(64)}  file.bin\n`), /line 1 is malformed/);
    await expectPinError(() => parseSha256Sums(`${"a".repeat(63)}  file.bin\n`), /malformed/);
    await expectPinError(() => parseSha256Sums(`${"a".repeat(64)}  dir/file.bin\n`), /malformed/);
    await expectPinError(() => parseSha256Sums(`${"a".repeat(64)}  f\n${"b".repeat(64)}  f\n`), /lists f twice/);
    await expectPinError(() => parseSha256Sums("\n"), /empty/);
  });

  it("parses the release API strictly", async () => {
    expect(parseReleaseAssets(RELEASE_API, REAL_TAG).size).toBe(32);
    await expectPinError(() => parseReleaseAssets(RELEASE_API, "v4.0.0-alpha.26"), /returned tag v4\.0\.0-alpha\.25, not v4\.0\.0-alpha\.26/);
    await expectPinError(() => parseReleaseAssets(RELEASE_API.replace('"draft": false', '"draft": true'), REAL_TAG), /still a draft/);
    await expectPinError(() => parseReleaseAssets("<html>", REAL_TAG), /not JSON/);
    await expectPinError(() => parseReleaseAssets("{}", REAL_TAG), /malformed/);
  });
});

describe("ReleaseSchema", () => {
  const valid = (): Release => {
    const feed = verifyFeedEnvelope(ALPHA_FEED, "alpha");
    const { downloads } = crossMatchRelease(feed, parseSha256Sums(SUMS), parseReleaseAssets(RELEASE_API, REAL_TAG));
    return {
      schema: 1,
      channel: "alpha",
      version: REAL_VERSION,
      tag: REAL_TAG,
      pubDate: feed.pubDate,
      minimumSystem: feed.minimumSystem,
      windowsSigned: false,
      releaseUrl: releaseTagUrl(REAL_TAG),
      downloads,
    };
  };
  const issues = (data: unknown) => {
    const result = ReleaseSchema.safeParse(data);
    expect(result.success).toBe(false);
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
  };

  it("accepts a real release", () => {
    expect(ReleaseSchema.parse(valid())).toEqual(valid());
  });

  it("rejects an .msix download anywhere", () => {
    const release = valid();
    const msix = "ConsensFlow4-4.0.0-alpha.25-x64.msix";
    release.downloads.windowsX64PortableZip = { ...release.downloads.windowsX64PortableZip, filename: msix, url: releaseAssetUrl(REAL_TAG, msix) };
    expect(issues(release).join("\n")).toMatch(/\.msix/);
    const url = valid();
    url.downloads.windowsX64Setup.url = releaseAssetUrl(REAL_TAG, "ConsensFlow4-4.0.0-alpha.25-x64.MSIX");
    expect(issues(url).join("\n")).toMatch(/\.msix/);
  });

  it("rejects extra or missing downloads and extra keys", () => {
    const release = valid() as unknown as Record<string, unknown>;
    const downloads = release.downloads as Record<string, unknown>;
    expect(issues({ ...release, downloads: { ...downloads, windowsX64Msix: downloads.windowsX64Setup } }).length).toBeGreaterThan(0);
    const { macosX64Dmg: _dropped, ...fewer } = downloads;
    expect(issues({ ...release, downloads: fewer }).length).toBeGreaterThan(0);
    expect(issues({ ...release, softwareVersion: REAL_VERSION }).length).toBeGreaterThan(0);
  });

  it("rejects inconsistent tag, URLs and file names", () => {
    expect(issues({ ...valid(), tag: "v4.0.0-alpha.24" }).join("\n")).toMatch(/tag must be v4\.0\.0-alpha\.25/);
    expect(issues({ ...valid(), releaseUrl: "https://example.com/" }).join("\n")).toMatch(/releaseUrl must be/);
    const renamed = valid();
    renamed.downloads.macosArm64Dmg.filename = "ConsensFlow4-4.0.0-alpha.25-macos-x64.dmg";
    expect(issues(renamed).join("\n")).toMatch(/filename must be ConsensFlow4-4\.0\.0-alpha\.25-macos-arm64\.dmg/);
    expect(issues({ ...valid(), schema: 2 }).length).toBeGreaterThan(0);
    expect(issues({ ...valid(), channel: "canary" }).length).toBeGreaterThan(0);
  });

  it("names every download with its key's suffix", () => {
    expect(DOWNLOAD_KEYS.map((key) => downloadFilename(key, "4.1.0"))).toEqual([
      "ConsensFlow4-4.1.0-macos-arm64.dmg",
      "ConsensFlow4-4.1.0-macos-x64.dmg",
      "ConsensFlow4-4.1.0-x64-setup.exe",
      "ConsensFlow4-4.1.0-x64-portable.exe",
      "ConsensFlow4-4.1.0-x64-portable.zip",
    ]);
  });

  it("validates the committed src/data/release.json, which has zero .msix", () => {
    const committed = readFileSync(defaultPaths().release, "utf8");
    expect(committed.toLowerCase()).not.toContain(".msix");
    const release = ReleaseSchema.parse(JSON.parse(committed));
    expect(serializeRelease(release)).toBe(committed);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Windows Authenticode (osslsigncode)
// ---------------------------------------------------------------------------------------------------------------

describe("checkWindowsSigned", () => {
  const exe = { setup: Buffer.from("MZ synthetic setup"), portable: Buffer.from("MZ synthetic portable") };
  const download = (key: DownloadKey, body: Buffer): Download => {
    const filename = downloadFilename(key, "4.0.0");
    return { filename, url: releaseAssetUrl("v4.0.0", filename), sha256: sha256Hex(body), size: body.length };
  };
  const downloads = () => {
    const filler = download("macosArm64Dmg", Buffer.from("dmg"));
    return {
      macosArm64Dmg: filler,
      macosX64Dmg: download("macosX64Dmg", Buffer.from("dmg")),
      windowsX64Setup: download("windowsX64Setup", exe.setup),
      windowsX64PortableExe: download("windowsX64PortableExe", exe.portable),
      windowsX64PortableZip: download("windowsX64PortableZip", Buffer.from("zip")),
    } satisfies Record<DownloadKey, Download>;
  };
  const server = (setup = exe.setup, portable = exe.portable) =>
    fakeFetch({ [downloads().windowsX64Setup.url]: text(setup), [downloads().windowsX64PortableExe.url]: text(portable) });
  const tmpRoot = () => join(dir, "tmp");
  const check = async (runner: OsslsigncodeRunner, extra: { skipSignCheck?: boolean; env?: Record<string, string>; fetch?: FetchLike } = {}) => {
    await mkdir(tmpRoot(), { recursive: true });
    return checkWindowsSigned(downloads(), {
      skipSignCheck: extra.skipSignCheck ?? false,
      env: extra.env ?? {},
      fetch: extra.fetch ?? server().fetch,
      runOsslsigncode: runner,
      tmpRoot: tmpRoot(),
      warn: () => {},
    });
  };
  const runnerBy = (results: Record<string, CommandResult>): OsslsigncodeRunner & { files: string[] } => {
    const files: string[] = [];
    const runner = async (file: string) => {
      files.push(file);
      const kind = file.endsWith("-setup.exe") ? "setup" : "portable";
      const result = results[kind];
      if (!result) throw new Error(`unexpected ${file}`);
      return result;
    };
    return Object.assign(runner, { files });
  };
  const SIGNED: CommandResult = { code: 0, output: "Signature verification: ok\nSucceeded\n" };
  const UNSIGNED: CommandResult = { code: 1, output: "No signature found\n\nFailed\n" };
  const BROKEN: CommandResult = { code: 1, output: "Signature verification: failed\nFailed\n" };

  it("both signed → true, running osslsigncode on the downloaded, hash-checked files", async () => {
    const runner = runnerBy({ setup: SIGNED, portable: SIGNED });
    expect(await check(runner)).toBe(true);
    expect(runner.files.map((file) => file.slice(tmpRoot().length + 1).split("/").slice(1).join("/"))).toEqual([
      "ConsensFlow4-4.0.0-x64-setup.exe",
      "ConsensFlow4-4.0.0-x64-portable.exe",
    ]);
    expect(await readdir(tmpRoot())).toEqual([]);
  });

  it("both unsigned → false", async () => {
    expect(await check(runnerBy({ setup: UNSIGNED, portable: UNSIGNED }))).toBe(false);
    expect(await check(unsigned)).toBe(false);
    expect(await check(signed)).toBe(true);
  });

  it.each([
    ["signed setup, unsigned portable", { setup: SIGNED, portable: UNSIGNED }],
    ["unsigned setup, signed portable", { setup: UNSIGNED, portable: SIGNED }],
  ])("%s → fails", async (_name, results) => {
    await expectPinError(check(runnerBy(results)), /signatures disagree/);
    expect(await readdir(tmpRoot())).toEqual([]);
  });

  it("an invalid signature or an odd result fails", async () => {
    await expectPinError(check(runnerBy({ setup: BROKEN, portable: SIGNED })), /unexpected result \(exit 1\)/);
    await expectPinError(check(runnerBy({ setup: { code: 0, output: "No signature found" }, portable: SIGNED })), /unexpected result/);
    await expectPinError(check(runnerBy({ setup: { code: null, output: "killed" }, portable: SIGNED })), /unexpected result/);
    expect(await readdir(tmpRoot())).toEqual([]);
  });

  it("a missing osslsigncode fails", async () => {
    const missing: OsslsigncodeRunner = async () => {
      throw Object.assign(new Error("spawn osslsigncode ENOENT"), { code: "ENOENT" });
    };
    await expectPinError(check(missing), /osslsigncode is not installed/);
    const crashed: OsslsigncodeRunner = async () => {
      throw new Error("EPERM");
    };
    await expectPinError(check(crashed), /osslsigncode failed on ConsensFlow4-4\.0\.0-x64-setup\.exe: EPERM/);
    expect(await readdir(tmpRoot())).toEqual([]);
  });

  it("a downloaded .exe that does not match SHA256SUMS.txt fails before osslsigncode runs", async () => {
    const swapped = Buffer.from("MZ synthetic portabl3");
    await expectPinError(check(neverRun, { fetch: server(exe.setup, swapped).fetch }), /portable\.exe SHA-256 .* does not match/);
    await expectPinError(check(neverRun, { fetch: server(Buffer.from("MZ short")).fetch }), /setup\.exe is 8 bytes, not the pinned 18/);
    await expectPinError(check(neverRun, { fetch: fakeFetch({}).fetch }), /setup\.exe returned HTTP 404/);
    expect(await readdir(tmpRoot())).toEqual([]);
  });

  it("--skip-sign-check records false outside CI, with a note, without downloading", async () => {
    const fake = fakeFetch({});
    const warn = vi.fn();
    const result = await checkWindowsSigned(downloads(), { skipSignCheck: true, env: {}, fetch: fake.fetch, runOsslsigncode: neverRun, warn });
    expect(result).toBe(false);
    expect(fake.calls).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/--skip-sign-check: Windows Authenticode was not checked; recording windowsSigned: false/));
  });

  it.each(["true", "1"])("--skip-sign-check is refused when CI=%s", async (ci) => {
    await expectPinError(check(neverRun, { skipSignCheck: true, env: { CI: ci } }), /refused in CI/, 2);
    expect(() => assertSkipSignCheckAllowed(true, { CI: ci })).toThrow(PinError);
    expect(() => assertSkipSignCheckAllowed(false, { CI: ci })).not.toThrow();
    expect(() => assertSkipSignCheckAllowed(true, { CI: "false" })).not.toThrow();
  });

  it("classifies osslsigncode output", () => {
    expect(classifyOsslsigncode(SIGNED)).toBe("signed");
    expect(classifyOsslsigncode(UNSIGNED)).toBe("unsigned");
    expect(classifyOsslsigncode(BROKEN)).toBe("error");
    expect(classifyOsslsigncode({ code: 0, output: "No signature found" })).toBe("error");
    expect(classifyOsslsigncode({ code: null, output: "No signature found" })).toBe("error");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Policy documents
// ---------------------------------------------------------------------------------------------------------------

describe("policy link rewriting", () => {
  const tag = "v4.0.0-alpha.25";
  const blob = `https://github.com/ngvoicu/consensflow-4/blob/${tag}`;

  it.each([
    ["PRIVACY.md", "/privacy/"],
    ["./PRIVACY.md#data-we-do-not-collect", "/privacy/#data-we-do-not-collect"],
    ["/docs/PRIVACY.md", "/privacy/"],
    ["CODE_SIGNING_POLICY.md", "/code-signing/"],
    ["CODE_SIGNING_POLICY.md#current-status", "/code-signing/#current-status"],
    ["../LICENSE", `${blob}/LICENSE`],
    ["../README.md#install", `${blob}/README.md#install`],
    ["../crates/cf-host/src/release.rs", `${blob}/crates/cf-host/src/release.rs`],
    ["/scripts/publish-feed.sh", `${blob}/scripts/publish-feed.sh`],
    ["OTHER.md?plain=1#L3", `${blob}/docs/OTHER.md?plain=1#L3`],
    ["../../../../LICENSE", `${blob}/LICENSE`],
    ["#current-status", "#current-status"],
    ["https://github.com/ngvoicu/consensflow-4/issues", "https://github.com/ngvoicu/consensflow-4/issues"],
    ["http://example.com/PRIVACY.md", "http://example.com/PRIVACY.md"],
    ["mailto:support@signpath.io", "mailto:support@signpath.io"],
    ["//cdn.example.com/x.png", "//cdn.example.com/x.png"],
    ["", ""],
  ])("%j → %j", (target, expected) => {
    expect(rewriteLinkTarget(target, "docs/CODE_SIGNING_POLICY.md", tag)).toBe(expected);
  });

  it("rewrites inline links, images, reference definitions and HTML, but not code", () => {
    const source = [
      "# Policy",
      "",
      "See [privacy](PRIVACY.md), [signing](CODE_SIGNING_POLICY.md#roles), [MIT](../LICENSE \"MIT License\") and",
      "[issues](https://github.com/ngvoicu/consensflow-4/issues), [mail](mailto:a@example.com), [here](#here).",
      "![diagram](../assets/flow.png) and <a href=\"../README.md\">readme</a>, <https://example.com/x>.",
      "A path in code: `[x](../LICENSE)` and ``[y](PRIVACY.md)``.",
      "Code in link text: [`docs/PRIVACY.md`](PRIVACY.md) and [`LICENSE`](../LICENSE), unmatched ` tick [z](../z.md).",
      "Angle: [spaced](<../docs/My File.md>)",
      "",
      "```md",
      "[fenced](../LICENSE)",
      "```",
      "",
      "[ref]: ../README.md#top",
      "[^1]: PRIVACY.md is a footnote, not a link.",
    ].join("\n");
    expect(rewriteMarkdownLinks(source, "docs/CODE_SIGNING_POLICY.md", tag)).toBe(
      [
        "# Policy",
        "",
        `See [privacy](/privacy/), [signing](/code-signing/#roles), [MIT](${blob}/LICENSE "MIT License") and`,
        "[issues](https://github.com/ngvoicu/consensflow-4/issues), [mail](mailto:a@example.com), [here](#here).",
        `![diagram](${blob}/assets/flow.png) and <a href="${blob}/README.md">readme</a>, <https://example.com/x>.`,
        "A path in code: `[x](../LICENSE)` and ``[y](PRIVACY.md)``.",
        `Code in link text: [\`docs/PRIVACY.md\`](/privacy/) and [\`LICENSE\`](${blob}/LICENSE), unmatched \` tick [z](${blob}/z.md).`,
        `Angle: [spaced](<${blob}/docs/My%20File.md>)`,
        "",
        "```md",
        "[fenced](../LICENSE)",
        "```",
        "",
        `[ref]: ${blob}/README.md#top`,
        "[^1]: PRIVACY.md is a footnote, not a link.",
      ].join("\n"),
    );
  });

  it("pins the real CODE_SIGNING_POLICY.md: one H1, repo links to the tag, the privacy link on-site", () => {
    const pinned = pinPolicyDoc(CODE_SIGNING, "docs/CODE_SIGNING_POLICY.md", tag);
    expect(pinned.split("\n").slice(0, 3)).toEqual([
      `<!-- Pinned from ${blob}/docs/CODE_SIGNING_POLICY.md by scripts/pin-release.ts. Do not edit by hand. -->`,
      "",
      "# Code Signing Policy",
    ]);
    expect(pinned.match(/^# /gm)).toHaveLength(1);
    expect(pinned).toContain(`[MIT License](${blob}/LICENSE)`);
    expect(pinned).toContain("[docs/PRIVACY.md](/privacy/)");
    expect(pinned).not.toContain("](../");
    expect(pinned).not.toContain("](PRIVACY.md)");
    expect(pinned.match(/\]\(https:\/\/signpath/g)).toHaveLength(CODE_SIGNING.match(/\]\(https:\/\/signpath/g)?.length ?? -1);
    expect(pinned.endsWith("\n")).toBe(true);
    expect(pinned.endsWith("\n\n")).toBe(false);
  });

  it("pins the real PRIVACY.md unchanged apart from the header (it has only absolute links)", () => {
    const pinned = pinPolicyDoc(PRIVACY, "docs/PRIVACY.md", tag);
    expect(pinned).toBe(`<!-- Pinned from ${blob}/docs/PRIVACY.md by scripts/pin-release.ts. Do not edit by hand. -->\n\n${PRIVACY.trim()}\n`);
    expect(pinned.match(/^# /gm)).toHaveLength(1);
  });

  it("refuses a document without exactly one leading H1", async () => {
    await expectPinError(() => pinPolicyDoc("Intro\n\n# Late title\n", "docs/PRIVACY.md", tag), /does not start with a "# " heading/);
    await expectPinError(() => pinPolicyDoc("# One\n\n# Two\n", "docs/PRIVACY.md", tag), /more than one "# " heading/);
    expect(pinPolicyDoc("# One\n\n```sh\n# a shell comment\n```\n", "docs/PRIVACY.md", tag)).toContain("# a shell comment");
    await expectPinError(() => pinPolicyDoc("# One\n\nodd \uE000 char\n", "docs/PRIVACY.md", tag), /U\+E000/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The whole pin
// ---------------------------------------------------------------------------------------------------------------

describe("runPin", () => {
  const deps = (fetchFn: FetchLike, extra: Partial<Parameters<typeof runPin>[0]> = {}) => ({
    fetch: fetchFn,
    runOsslsigncode: neverRun,
    env: {},
    paths,
    skipSignCheck: true,
    force: false,
    ...silent,
    ...extra,
  });

  it("pins the real alpha.25 release, then reports no change on a second run", async () => {
    const first = await runPin(deps(fakeFetch(realRoutes()).fetch));
    expect(first.changed).toBe(true);
    expect(first.reason).toBe("pinned v4.0.0-alpha.25 (alpha) over nothing");
    const releaseText = await readFile(paths.release, "utf8");
    const release = ReleaseSchema.parse(JSON.parse(releaseText));
    expect(release).toMatchObject({
      schema: 1,
      channel: "alpha",
      version: REAL_VERSION,
      tag: REAL_TAG,
      pubDate: "2026-12-10T12:38:54Z",
      minimumSystem: { macos: "11.0", windows: "10.0.19041" },
      windowsSigned: false,
      releaseUrl: "https://github.com/ngvoicu/consensflow-4/releases/tag/v4.0.0-alpha.25",
    });
    expect(Object.keys(release)).toEqual(["schema", "channel", "version", "tag", "pubDate", "minimumSystem", "windowsSigned", "releaseUrl", "downloads"]);
    expect(releaseText.toLowerCase()).not.toContain(".msix");
    expect(await readFile(paths.privacy, "utf8")).toBe(pinPolicyDoc(PRIVACY, "docs/PRIVACY.md", REAL_TAG));
    expect(await readFile(paths.codeSigning, "utf8")).toBe(pinPolicyDoc(CODE_SIGNING, "docs/CODE_SIGNING_POLICY.md", REAL_TAG));
    expect((await readdir(dir)).sort()).toEqual(["code-signing.pin.md", "privacy.pin.md", "release.json"]);

    const before = await Promise.all([paths.release, paths.privacy, paths.codeSigning].map(async (path) => (await stat(path)).mtimeMs));
    const second = await runPin(deps(fakeFetch(realRoutes()).fetch));
    expect(second).toMatchObject({ changed: false, reason: "v4.0.0-alpha.25 is already pinned; no change" });
    const after = await Promise.all([paths.release, paths.privacy, paths.codeSigning].map(async (path) => (await stat(path)).mtimeMs));
    expect(after).toEqual(before);
    expect(await readFile(paths.release, "utf8")).toBe(releaseText);
  });

  it("matches the committed src/data files for the real alpha.25 fixtures", async () => {
    const committed = defaultPaths();
    const committedRelease = JSON.parse(readFileSync(committed.release, "utf8")) as Release;
    if (committedRelease.version !== REAL_VERSION) return; // a newer pin was committed; the fixtures stay at alpha.25
    await runPin(deps(fakeFetch(realRoutes()).fetch));
    expect(await readFile(paths.release, "utf8")).toBe(readFileSync(committed.release, "utf8"));
    expect(await readFile(paths.privacy, "utf8")).toBe(readFileSync(committed.privacy, "utf8"));
    expect(await readFile(paths.codeSigning, "utf8")).toBe(readFileSync(committed.codeSigning, "utf8"));
  });

  it("rewrites a pin whose policy doc drifted, without a version change", async () => {
    await runPin(deps(fakeFetch(realRoutes()).fetch));
    await writeFile(paths.privacy, "# edited by hand\n");
    const result = await runPin(deps(fakeFetch(realRoutes()).fetch));
    expect(result.changed).toBe(true);
    expect(await readFile(paths.privacy, "utf8")).toBe(pinPolicyDoc(PRIVACY, "docs/PRIVACY.md", REAL_TAG));
  });

  it("sends GITHUB_TOKEN only to the GitHub API", async () => {
    const withToken = fakeFetch(realRoutes());
    await runPin(deps(withToken.fetch, { env: { GITHUB_TOKEN: "test-token" } }));
    for (const call of withToken.calls) {
      expect([call.url, call.headers.Authorization]).toEqual([call.url, call.url.startsWith(API_BASE_URL) ? "Bearer test-token" : undefined]);
    }
    expect(withToken.calls.some((call) => call.url === apiUrl(REAL_TAG))).toBe(true);
    const without = fakeFetch(realRoutes());
    await runPin(deps(without.fetch, { paths: { ...paths, release: join(dir, "second.json") } }));
    expect(without.calls.every((call) => call.headers.Authorization === undefined)).toBe(true);
  });

  it("refuses --skip-sign-check in CI before any network request", async () => {
    const fake = fakeFetch(realRoutes());
    await expectPinError(runPin(deps(fake.fetch, { env: { CI: "true" } })), /refused in CI/, 2);
    expect(fake.calls).toEqual([]);
  });

  it("refuses a SemVer downgrade and writes nothing; --force overrides", async () => {
    const k1 = makeSigner();
    const k2 = makeSigner();
    const newer = syntheticWorld({ version: "4.0.0-alpha.26", k1, k2 });
    await runPin(deps(fakeFetch(newer.routes).fetch, { keys: newer.keys }));
    const pinned = await readFile(paths.release, "utf8");
    const older = syntheticWorld({ version: "4.0.0-alpha.25", k1, k2 });
    await expectPinError(runPin(deps(fakeFetch(older.routes).fetch, { keys: older.keys })), /refusing to downgrade release\.json from 4\.0\.0-alpha\.26 \(alpha\) to 4\.0\.0-alpha\.25/);
    expect(await readFile(paths.release, "utf8")).toBe(pinned);
    const forced = await runPin(deps(fakeFetch(older.routes).fetch, { keys: older.keys, force: true }));
    expect(forced.release.version).toBe("4.0.0-alpha.25");
  });

  it("upgrades alpha → stable, but refuses stable → alpha", async () => {
    const k1 = makeSigner();
    const k2 = makeSigner();
    const alpha = syntheticWorld({ version: "4.0.0-alpha.30", k1, k2 });
    await runPin(deps(fakeFetch(alpha.routes).fetch, { keys: alpha.keys }));
    const stable = syntheticWorld({ version: "4.0.0", channel: "stable", k1, k2, signWith: "k2" });
    const result = await runPin(deps(fakeFetch(stable.routes).fetch, { keys: stable.keys }));
    expect(result).toMatchObject({ changed: true, reason: "pinned v4.0.0 (stable) over v4.0.0-alpha.30 (alpha)" });
    const later = syntheticWorld({ version: "4.0.1-alpha.1", k1, k2 });
    await expectPinError(runPin(deps(fakeFetch(later.routes).fetch, { keys: later.keys })), /from the stable channel \(4\.0\.0\) back to alpha/);
  });

  it("refuses the same version with different artifacts", async () => {
    const k1 = makeSigner();
    const k2 = makeSigner();
    const world = syntheticWorld({ version: "4.0.0-alpha.30", k1, k2 });
    await runPin(deps(fakeFetch(world.routes).fetch, { keys: world.keys }));
    const pinned = JSON.parse(await readFile(paths.release, "utf8")) as Release;
    pinned.downloads.macosX64Dmg.sha256 = "0".repeat(64);
    await writeFile(paths.release, serializeRelease(pinned));
    await expectPinError(runPin(deps(fakeFetch(world.routes).fetch, { keys: world.keys })), /already pinned with a different macosX64Dmg/);
  });

  it("refuses an existing release.json that does not validate, unless --force", async () => {
    await writeFile(paths.release, '{"schema":1}\n');
    await expectPinError(runPin(deps(fakeFetch(realRoutes()).fetch)), /existing release\.json does not validate/);
    await writeFile(paths.release, "{nope");
    await expectPinError(runPin(deps(fakeFetch(realRoutes()).fetch)), /existing release\.json is not JSON/);
    expect((await runPin(deps(fakeFetch(realRoutes()).fetch, { force: true }))).changed).toBe(true);
  });

  it("runs the Authenticode check on a synthetic release: both unsigned → false, both signed → true", async () => {
    const k1 = makeSigner();
    const k2 = makeSigner();
    const world = syntheticWorld({ version: "4.0.0-alpha.31", k1, k2, signWith: "k2" });
    const tmpRoot = join(dir, "tmp");
    await mkdir(tmpRoot);
    const first = await runPin(deps(fakeFetch(world.routes).fetch, { keys: world.keys, skipSignCheck: false, runOsslsigncode: unsigned, tmpRoot }));
    expect(first.release.windowsSigned).toBe(false);
    const again = await runPin(deps(fakeFetch(world.routes).fetch, { keys: world.keys, skipSignCheck: false, runOsslsigncode: unsigned, tmpRoot }));
    expect(again.changed).toBe(false);
    const signedRun = await runPin(deps(fakeFetch(world.routes).fetch, { keys: world.keys, skipSignCheck: false, runOsslsigncode: signed, tmpRoot }));
    expect(signedRun).toMatchObject({ changed: true });
    expect(signedRun.release.windowsSigned).toBe(true);
    expect(await readdir(tmpRoot)).toEqual([]);
    const text = await readFile(paths.release, "utf8");
    expect(text.toLowerCase()).not.toContain(".msix");
    expect(world.files.has(`ConsensFlow4-4.0.0-alpha.31-x64.msix`)).toBe(true);
  });

  it("fails closed, writing nothing, on movedTo, release.rs drift or a SHA256SUMS.txt mismatch", async () => {
    const k1 = makeSigner();
    const k2 = makeSigner();
    const world = syntheticWorld({ version: "4.0.0-alpha.32", k1, k2 });

    const moved = { ...realPayload(), movedTo: "https://feeds.example.org/alpha.json" };
    const movedRoutes = { ...world.routes, [feedUrl("alpha")]: text(seal(moved, k1, { keyId: "k1" })) };
    await expectPinError(runPin(deps(fakeFetch(movedRoutes).fetch, { keys: world.keys })), /moved to https:\/\/feeds\.example\.org\/alpha\.json/, 3);

    const drift = { ...world.routes, [rsUrl(world.tag)]: text(RELEASE_RS) };
    await expectPinError(runPin(deps(fakeFetch(drift).fetch, { keys: world.keys })), /release\.rs DEFAULT_RELEASE_PUBLIC_KEY_B64/);

    const sumsRoute = world.routes[sumsUrl(world.tag)];
    const sums = sumsRoute ? await (await sumsRoute()).text() : "";
    const badSums = { ...world.routes, [sumsUrl(world.tag)]: text(sums.replace(/^[0-9a-f]{64}(?= {2}ConsensFlow4-4\.0\.0-alpha\.32-macos-arm64\.app\.tar\.gz)/m, "f".repeat(64))) };
    await expectPinError(runPin(deps(fakeFetch(badSums).fetch, { keys: world.keys })), /macos-arm64\.app\.tar\.gz digest sha256:[0-9a-f]{64} does not match SHA256SUMS\.txt f{64}/);

    const missingDoc = { ...world.routes, [docUrl(world.tag, "docs/CODE_SIGNING_POLICY.md")]: text("gone", 404) };
    await expectPinError(runPin(deps(fakeFetch(missingDoc).fetch, { keys: world.keys })), /CODE_SIGNING_POLICY\.md returned HTTP 404/);

    expect(await readdir(dir)).toEqual([]);
  });
});

describe("CLI", () => {
  it("parses its flags and refuses anything else", async () => {
    expect(parseArgs([])).toEqual({ skipSignCheck: false, force: false, help: false });
    expect(parseArgs(["--skip-sign-check", "--force"])).toEqual({ skipSignCheck: true, force: true, help: false });
    expect(parseArgs(["-h"]).help).toBe(true);
    await expectPinError(() => parseArgs(["--keys=k1:abc"]), /unknown argument/, 2);
    await expectPinError(() => parseArgs(["--channel", "alpha"]), /unknown argument/, 2);
  });

  it("writes into src/data", () => {
    const { release, privacy, codeSigning } = defaultPaths();
    expect(release).toMatch(/src\/data\/release\.json$/);
    expect(privacy).toMatch(/src\/data\/privacy\.pin\.md$/);
    expect(codeSigning).toMatch(/src\/data\/code-signing\.pin\.md$/);
  });
});

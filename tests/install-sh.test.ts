// Tests of public/install.sh: the real script, spawned with `sh`, against the real signed feed and
// host manifests in tests/fixtures/install (an offline mirror via CONSENSFLOW4_INSTALL_SOURCE),
// temporary folders for every target, and its own functions sourced from the same file (the
// script minus its last line, `main "$@"`). The verifying keys are never replaced: tampered
// fixtures must be refused by the real k1/k2 check. No test touches /Applications/ConsensFlow 4.app
// or ~/.consensflow4: HOME, TMPDIR, --install-dir and --home are always temporary folders.
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const script = join(root, "public", "install.sh");
const fixtures = join(root, "tests", "fixtures", "install");
const cacheDir = join(root, "tests", ".cache");
const isMac = process.platform === "darwin";
const scriptText = readFileSync(script, "utf8");
const lib = scriptText.replace(/\nmain "\$@"\n$/, "\n");

const VERSION = "4.0.0-alpha.25";
const K1 = "DI1k8yZadBgJWGIg38SDZUIzekpEXcqPWI7B2ZujdeQ=";
const DOMAIN = "cf4-desktop-feed-v1\n";
const L = (1n << 252n) + 27742317777372353535851937790883648493n;

// RFC 8032 section 7.1, tests 1-3 and SHA(abc).
const RFC8032 = [
  {
    key: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    message: "",
    signature:
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  },
  {
    key: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    message: "72",
    signature:
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  },
  {
    key: "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
    message: "af82",
    signature:
      "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
  },
  {
    key: "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf",
    message:
      "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
    signature:
      "dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704",
  },
];

// Made when the file loads, so that collection-time helpers (the verifier list) have it too.
const scratch = mkdtempSync(join(tmpdir(), "cf4-install-sh-test-"));
const tmpRoot = join(scratch, "tmp");
const homeRoot = join(scratch, "home");
mkdirSync(tmpRoot);
mkdirSync(homeRoot);
let real: { plistMtime: number | null; releases: string[] | null; current: string | null } = {
  plistMtime: null,
  releases: null,
  current: null,
};

function realState(): typeof real {
  const plist = "/Applications/ConsensFlow 4.app/Contents/Info.plist";
  const home4 = join(homedir(), ".consensflow4");
  const releases = join(home4, "releases");
  let current: string | null;
  try {
    current = readlinkSync(join(home4, "current"));
  } catch {
    current = null;
  }
  return {
    plistMtime: existsSync(plist) ? statSync(plist).mtimeMs : null,
    releases: existsSync(releases) ? readdirSync(releases).sort() : null,
    current,
  };
}

beforeAll(() => {
  real = realState();
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
  // The real app and the real host home are exactly as they were.
  expect(realState()).toEqual(real);
});

function freshDir(name: string): string {
  return mkdtempSync(join(scratch, `${name}-`));
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  out: string;
}

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeRoot,
    TMPDIR: tmpRoot,
    LANG: "C",
    ...extra,
  };
}

function runScript(args: string[], extra: Record<string, string> = {}): Run {
  const result = spawnSync("sh", [script, ...args], { env: env(extra), encoding: "utf8", timeout: 120_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, out: result.stdout + result.stderr };
}

// Runs `body` after the script's own functions, with its tools and helper programs set up.
function runLib(body: string, args: string[] = [], extra: Record<string, string> = {}): Run {
  const prelude = [
    "set -eu",
    'system=$(uname -s); if [ "$system" = Darwin ]; then cat=/bin/cat awk=/usr/bin/awk; else cat=cat awk=awk; fi',
    "setup_tools",
    'source_dir=""',
    'tmp=$(mktemp -d "$TMPDIR/lib.XXXXXX"); trap \'rm -rf "$tmp"\' EXIT',
    "write_programs",
  ].join("\n");
  const result = spawnSync("sh", ["-c", `${lib}\n${prelude}\n${body}`, "install-lib", ...args], {
    env: env(extra),
    encoding: "utf8",
    timeout: 120_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, out: result.stdout + result.stderr };
}

interface SourceOptions {
  feeds?: Record<string, string>;
  history?: Record<string, string>;
  assets?: Record<string, string | Buffer>;
  withoutDefaultAssets?: boolean;
}

// An offline mirror: feeds/alpha.json and every host manifest + .sig from the fixtures, then the
// given files (a fixture path relative to tests/fixtures/install, or literal content).
function makeSource(options: SourceOptions = {}): string {
  const dir = freshDir("source");
  mkdirSync(join(dir, "feeds", "history"), { recursive: true });
  mkdirSync(join(dir, "assets"));
  const feeds = options.feeds ?? { "alpha.json": "feeds/alpha.json" };
  for (const [name, from] of Object.entries(feeds)) copyFileSync(join(fixtures, from), join(dir, "feeds", name));
  for (const [name, from] of Object.entries(options.history ?? {})) {
    copyFileSync(join(fixtures, from), join(dir, "feeds", "history", name));
  }
  if (!options.withoutDefaultAssets) {
    for (const name of readdirSync(join(fixtures, "assets"))) {
      copyFileSync(join(fixtures, "assets", name), join(dir, "assets", name));
    }
  }
  for (const [name, content] of Object.entries(options.assets ?? {})) {
    if (typeof content === "string" && existsSync(join(fixtures, content))) {
      copyFileSync(join(fixtures, content), join(dir, "assets", name));
    } else {
      writeFileSync(join(dir, "assets", name), content);
    }
  }
  return dir;
}

function hostTarget(): string {
  if (isMac) {
    const arm = spawnSync("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], { encoding: "utf8" }).stdout.trim();
    return arm === "1" ? "darwin-arm64" : "darwin-x64";
  }
  return process.arch === "arm64" ? "linux-arm64" : "linux-x64";
}

function otherHostTarget(): string {
  return { "darwin-arm64": "darwin-x64", "darwin-x64": "darwin-arm64", "linux-x64": "linux-arm64", "linux-arm64": "linux-x64" }[
    hostTarget()
  ] as string;
}

function desktopFile(version = VERSION): string {
  return `ConsensFlow4-${version}-macos-${hostTarget() === "darwin-arm64" ? "arm64" : "x64"}.app.tar.gz`;
}

function realFeed(): { payload: string; signature: string } {
  return JSON.parse(readFileSync(join(fixtures, "feeds", "alpha.json"), "utf8")) as { payload: string; signature: string };
}

// The real release file `name` from tests/.cache (gitignored), downloaded once; null when it
// cannot be had (offline).
async function cachedRelease(name: string, version = VERSION): Promise<string | null> {
  const cached = join(cacheDir, name);
  if (existsSync(cached)) return cached;
  try {
    const response = await fetch(`https://github.com/ngvoicu/consensflow-4/releases/download/v${version}/${name}`);
    if (!response.ok) return null;
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cached, Buffer.from(await response.arrayBuffer()));
    return cached;
  } catch {
    return null;
  }
}

function hostDryRun(source: string, args: string[] = [], extra: Record<string, string> = {}): Run {
  const home = join(freshDir("host"), "home");
  return runScript(["--host-only", "--home", home, "--dry-run", ...args], {
    CONSENSFLOW4_INSTALL_SOURCE: source,
    ...extra,
  });
}

function desktopDryRun(source: string, args: string[] = [], extra: Record<string, string> = {}, dir = freshDir("apps")): Run {
  return runScript(["--install-dir", dir, "--dry-run", ...args], { CONSENSFLOW4_INSTALL_SOURCE: source, ...extra });
}

// A minimal ustar writer, so that archives with hostile entries can be made exactly.
function tarEntry(name: string, type: "0" | "1" | "2" | "5" | "6", options: { data?: Buffer; link?: string } = {}): Buffer {
  const data = options.data ?? Buffer.alloc(0);
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write(`${(type === "5" ? 0o755 : 0o644).toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${(type === "0" ? data.length : 0).toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("14000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write(type, 156, 1, "ascii");
  if (options.link) header.write(options.link, 157, 100, "utf8");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  if (type !== "0") return header;
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function tgz(entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

const APP = "ConsensFlow 4.app";
function appTree(extra: Buffer[] = []): Buffer[] {
  return [
    tarEntry(`${APP}/`, "5"),
    tarEntry(`${APP}/Contents/`, "5"),
    tarEntry(`${APP}/Contents/Info.plist`, "0", { data: Buffer.from("<plist/>\n") }),
    tarEntry(`${APP}/Contents/MacOS/`, "5"),
    tarEntry(`${APP}/Contents/MacOS/cf-desktop`, "0", { data: Buffer.from("bin") }),
    ...extra,
  ];
}

function archiveProblem(kind: "app" | "host", archive: Buffer): Run {
  const path = join(freshDir("archive"), "archive.tar.gz");
  writeFileSync(path, archive);
  return runLib('archive_problem "$1" "$2"', [kind, path]);
}

function hex(text: string): Buffer {
  return Buffer.from(text, "hex");
}

// Signature with S replaced by S + L: the same point equation holds, so only an S < L check
// refuses it (RFC 8032 malleability).
function malleable(signature: Buffer): Buffer {
  let s = 0n;
  for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(signature[i] ?? 0);
  s += L;
  const out = Buffer.from(signature);
  for (let i = 32; i < 64; i++) {
    out[i] = Number(s & 255n);
    s >>= 8n;
  }
  return out;
}

interface Verifier {
  name: string;
  check: (keyB64: string, sigB64: string, messagePath: string) => string;
  // openssl 3.5's pkeyutl -rawin cannot read an empty message (4.x can); never a release's case.
  emptyMessage?: "either";
}

function embedded(marker: string): string {
  const match = new RegExp(`<<'${marker}'\\n([\\s\\S]*?)\\n${marker}\\n`).exec(scriptText);
  if (!match?.[1]) throw new Error(`install.sh has no ${marker} program`);
  return match[1];
}

function findOpenssl(): string | null {
  const dir = freshDir("openssl-probe");
  const message = join(dir, "m");
  writeFileSync(message, Buffer.from("72", "hex"));
  // RFC 8032 test 2 (a one-byte message): openssl 3.5+'s pkeyutl -rawin cannot read an empty file.
  const vector = RFC8032[1];
  if (!vector) return null;
  const candidates = [
    "/opt/homebrew/opt/openssl@3/bin",
    "/opt/homebrew/opt/openssl/bin",
    "/opt/homebrew/bin",
    "/usr/local/opt/openssl@3/bin",
    "/usr/bin",
  ];
  for (const candidate of candidates) {
    if (!existsSync(join(candidate, "openssl"))) continue;
    const run = runLib(
      'verifier=openssl; if ed25519_verify "$1" "$2" "$3"; then echo VALID; else echo INVALID; fi',
      [hex(vector.key).toString("base64"), hex(vector.signature).toString("base64"), message],
      { PATH: `${candidate}:${process.env.PATH ?? ""}` },
    );
    if (run.stdout.trim() === "VALID") return candidate;
  }
  return null;
}

function verifiers(): Verifier[] {
  const dir = freshDir("verifiers");
  const list: Verifier[] = [];
  if (isMac) {
    const js = join(dir, "ed25519.js");
    writeFileSync(js, embedded("ED25519_JS"));
    list.push({
      name: "osascript JavaScript (macOS)",
      check: (key, sig, path) =>
        spawnSync("/usr/bin/osascript", ["-l", "JavaScript", js, key, sig, path], { encoding: "utf8" }).stdout.trim(),
    });
  }
  const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (python.status === 0) {
    const py = join(dir, "ed25519.py");
    writeFileSync(py, embedded("ED25519_PY"));
    list.push({
      name: "python3 (Linux fallback)",
      check: (key, sig, path) => spawnSync("python3", ["-I", py, key, sig, path], { encoding: "utf8" }).stdout.trim(),
    });
  }
  const openssl = findOpenssl();
  if (openssl) {
    list.push({
      emptyMessage: "either",
      name: `openssl pkeyutl -rawin (Linux, ${openssl})`,
      check: (key, sig, path) =>
        runLib('verifier=openssl; if ed25519_verify "$1" "$2" "$3"; then echo ok; else echo bad; fi', [key, sig, path], {
          PATH: `${openssl}:${process.env.PATH ?? ""}`,
        }).stdout.trim(),
    });
  }
  return list;
}

describe("install.sh: static shape", () => {
  it("keeps every command inside functions, with main on the last line", () => {
    expect(scriptText.endsWith('\nmain "$@"\n')).toBe(true);
    expect(lib).not.toBe(scriptText);
    expect(scriptText.startsWith("#!/bin/sh\n")).toBe(true);
    expect((statSync(script).mode & 0o111) !== 0).toBe(true);
  });

  it("pins k1 and k2 in a function, and reads no key from the environment", () => {
    expect(scriptText).toContain(`k1) printf '%s' '${K1}'`);
    expect(scriptText).toContain("k2) printf '%s' 'oF81hz0wrPKqFyT1//9fn9MsirBuLPmOtDUEZxTXjek='");
    const envNames = new Set(scriptText.match(/CONSENSFLOW4_[A-Z_]+/g) ?? []);
    expect([...envNames].sort()).toEqual([
      "CONSENSFLOW4_HOME",
      "CONSENSFLOW4_INSTALL_SOURCE",
      "CONSENSFLOW4_TEST_OS_VERSION",
      "CONSENSFLOW4_TEST_RUNNING",
    ]);
    expect(scriptText).not.toMatch(/\bsudo\s/);
  });

  it("calls every macOS tool by its absolute path", () => {
    for (const tool of ["/usr/bin/curl", "/usr/bin/shasum", "/usr/bin/tar", "/usr/bin/codesign", "/usr/sbin/spctl", "/usr/bin/osascript"]) {
      expect(scriptText).toContain(tool);
    }
  });
});

describe("install.sh: arguments", () => {
  it("prints its help and says it leaves ConsensFlow 3 alone", () => {
    const run = runScript(["--help"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Install ConsensFlow 4.");
    expect(run.stdout).toContain("never touches\n~/.consensflow or ConsensFlow.app");
    for (const flag of ["--alpha", "--version", "--host-only", "--install-dir", "--home", "--no-service", "--dry-run"]) {
      expect(run.stdout).toContain(flag);
    }
  });

  it("refuses an unknown flag", () => {
    const run = runScript(["--portable"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("unknown option '--portable'");
  });

  it.each(["4.0", "../4.0.0", "4.0.0/..", "4.0.0?x=1", "04.0.0", "4.0.0+build.1", "4.0.0-", "4.0.0-alpha..1", "4.0.0-01", "v", ""])(
    "refuses the version %j",
    (version) => {
      const run = runScript(["--version", version]);
      expect(run.status).toBe(2);
    },
  );

  it("refuses a flag that misses its value", () => {
    expect(runScript(["--install-dir"]).status).toBe(2);
    expect(runScript(["--home"]).status).toBe(2);
  });

  it("refuses --install-dir with --host-only", () => {
    const run = runScript(["--host-only", "--install-dir", "/tmp/x"]);
    expect(run.status).toBe(2);
  });
});

describe("install.sh: the signed feed (host dry run, every platform)", () => {
  it("verifies the real alpha.json and the real host manifest, falling back from stable.json", () => {
    const run = hostDryRun(makeSource());
    expect(run.status, run.out).toBe(0);
    expect(run.stdout).toContain("there is no stable ConsensFlow 4 release yet (stable.json: 404); using the alpha channel.");
    expect(run.stdout).toContain(`ConsensFlow 4 host ${VERSION} (alpha channel, ${hostTarget()}): feed signed by k1, host manifest signed by k1`);
    expect(run.stdout).toContain(`dry run: would download https://github.com/ngvoicu/consensflow-4/releases/download/v${VERSION}/consensflow4-host-${hostTarget()}.tar.gz`);
    expect(run.stdout).toContain("nothing was changed.");
  });

  it("goes straight to alpha with --alpha", () => {
    const run = hostDryRun(makeSource(), ["--alpha"]);
    expect(run.status, run.out).toBe(0);
    expect(run.stdout).not.toContain("stable.json: 404");
  });

  it("leaves nothing behind in TMPDIR and never creates the home on a dry run", () => {
    const home = join(freshDir("host"), "home");
    const before = readdirSync(tmpRoot).filter((name) => name.startsWith("consensflow4-install.")).length;
    const run = runScript(["--host-only", "--home", home, "--dry-run"], { CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
    expect(run.status, run.out).toBe(0);
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(tmpRoot).filter((name) => name.startsWith("consensflow4-install.")).length).toBe(before);
  });

  it.each([
    ["a tampered signature", "tampered/feed-bad-signature.json", "does not carry a valid Ed25519 signature by ConsensFlow 4's release key k1"],
    ["a tampered payload", "tampered/feed-tampered-payload.json", "does not carry a valid Ed25519 signature by ConsensFlow 4's release key k1"],
    ["a payload with movedTo but the old signature", "tampered/feed-moved-to.json", "does not carry a valid Ed25519 signature"],
    ["an unknown keyId", "tampered/feed-unknown-keyid.json", "signed by an unknown key 'k3' (trusted: k1, k2)"],
    ["k1's signature presented as k2's", "tampered/feed-k2-keyid.json", "does not carry a valid Ed25519 signature by ConsensFlow 4's release key k2"],
    ["envelope 2", "tampered/feed-envelope-2.json", "has an unsupported envelope (expected 1)"],
    [
      "a signature made without the domain prefix (the host manifest's own, real k1 signature)",
      "tampered/feed-missing-domain.json",
      "does not carry a valid Ed25519 signature by ConsensFlow 4's release key k1",
    ],
  ])("refuses %s", (_what, feed, message) => {
    const run = hostDryRun(makeSource({ feeds: { "alpha.json": feed } }));
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(message);
    expect(run.stderr).toContain("nothing was installed.");
  });

  it("refuses a real alpha feed served as stable.json (channel mismatch)", () => {
    const run = hostDryRun(makeSource({ feeds: { "stable.json": "feeds/alpha.json" } }));
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("the feed fetched as the stable channel is signed for the 'alpha' channel.");
  });

  it("refuses a feed that is not JSON, or that has a duplicate key", () => {
    const feed = readFileSync(join(fixtures, "feeds", "alpha.json"), "utf8");
    const source = makeSource();
    writeFileSync(join(source, "feeds", "alpha.json"), feed.replace('"envelope": 1,', '"envelope": 1,\n  "envelope": 1,'));
    expect(hostDryRun(source).stderr).toContain("duplicate key envelope");
    writeFileSync(join(source, "feeds", "alpha.json"), feed.slice(0, 200));
    expect(hostDryRun(source).stderr).toContain("is not well-formed JSON");
  });

  it("installs the current version when --version names it", () => {
    const run = hostDryRun(makeSource(), ["--version", VERSION]);
    expect(run.status, run.out).toBe(0);
    expect(run.stdout).toContain(`ConsensFlow 4 host ${VERSION}`);
  });

  it("finds an older --version in the signed feed history and verifies it the same way", () => {
    const source = makeSource({ history: { "alpha-4.0.0-alpha.24.json": "feeds/history/alpha-4.0.0-alpha.24.json" } });
    const manifest = `consensflow4-host-${hostTarget()}-manifest.json`;
    // The mirror serves the alpha.25 host manifest (validly signed): the alpha.24 feed was picked,
    // and a manifest of another version is refused.
    const run = hostDryRun(source, ["--version", "4.0.0-alpha.24"]);
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(`${manifest} is for version '${VERSION}', not 4.0.0-alpha.24.`);
    if (isMac) {
      const desktop = desktopDryRun(source, ["--version", "4.0.0-alpha.24"]);
      expect(desktop.status, desktop.out).toBe(0);
      expect(desktop.stdout).toContain(`ConsensFlow 4 4.0.0-alpha.24 (alpha channel, ${hostTarget()}): feed signed by release key k1`);
      expect(desktop.stdout).toContain(`/v4.0.0-alpha.24/${desktopFile("4.0.0-alpha.24")}`);
    }
  });

  it("refuses a --version the history does not have, pointing at the releases page", () => {
    const run = hostDryRun(makeSource(), ["--version", "4.0.0-alpha.23"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("ConsensFlow 4 4.0.0-alpha.23 is not in the signed release feed history. See https://github.com/ngvoicu/consensflow-4/releases");
  });

  it("refuses a history feed whose version is not the one asked for", () => {
    const source = makeSource({ history: { "alpha-4.0.0-alpha.23.json": "feeds/history/alpha-4.0.0-alpha.24.json" } });
    const run = hostDryRun(source, ["--version", "4.0.0-alpha.23"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("the history feed for 4.0.0-alpha.23 names 4.0.0-alpha.24.");
  });
});

describe("install.sh: the signed host manifest", () => {
  const target = hostTarget();
  const manifest = `consensflow4-host-${target}-manifest.json`;
  const sig = `consensflow4-host-${target}-manifest.sig`;

  it("refuses a tampered manifest", () => {
    const real = readFileSync(join(fixtures, "assets", manifest), "utf8");
    const source = makeSource({ assets: { [manifest]: real.replace(/"archiveSha256": "(.)/, (_m, c: string) => `"archiveSha256": "${c === "0" ? "1" : "0"}`) } });
    const run = hostDryRun(source);
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(`${manifest} does not carry a valid Ed25519 signature by ConsensFlow 4's release keys (k1, k2)`);
  });

  it("refuses a tampered signature", () => {
    const real = readFileSync(join(fixtures, "assets", sig), "utf8");
    const source = makeSource({ assets: { [sig]: `${real[0] === "A" ? "B" : "A"}${real.slice(1)}` } });
    const run = hostDryRun(source);
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("does not carry a valid Ed25519 signature");
  });

  it("refuses a signature by neither key (a signature of another manifest)", () => {
    const source = makeSource({ assets: { [sig]: `assets/consensflow4-host-${otherHostTarget()}-manifest.sig` } });
    const run = hostDryRun(source);
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("does not carry a valid Ed25519 signature");
  });

  it("refuses a validly signed manifest for another target", () => {
    const other = otherHostTarget();
    const source = makeSource({
      assets: {
        [manifest]: `assets/consensflow4-host-${other}-manifest.json`,
        [sig]: `assets/consensflow4-host-${other}-manifest.sig`,
      },
    });
    const run = hostDryRun(source);
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(`${manifest} is for target '${other}', not ${target}.`);
  });

  it("refuses an archive whose SHA-256 is not the manifest's", () => {
    const home = join(freshDir("host"), "home");
    const source = makeSource({ assets: { [`consensflow4-host-${target}.tar.gz`]: tgz([tarEntry("./", "5")]) } });
    const run = runScript(["--host-only", "--home", home, "--no-service"], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toMatch(/consensflow4-host-.*\.tar\.gz has SHA-256 [0-9a-f]{64}; the signed manifest says/);
    expect(existsSync(join(home, "releases", VERSION))).toBe(false);
  });

  it("refuses a newer current host release (downgrade) unless --version names the release", () => {
    const home = join(freshDir("host"), "home");
    mkdirSync(join(home, "releases", "99.0.0"), { recursive: true });
    symlinkSync(join(home, "releases", "99.0.0"), join(home, "current"));
    const run = runScript(["--host-only", "--home", home, "--dry-run"], { CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(`ConsensFlow 4 host 99.0.0 is current in ${realpathSync(home)}, newer than ${VERSION}`);
    const named = runScript(["--host-only", "--home", home, "--dry-run", "--version", VERSION], { CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
    expect(named.status, named.out).toBe(0);
    expect(named.stdout).toContain("(current: 99.0.0)");
  });

  it("refuses while a host runs for the home (test seam) and never stops it", () => {
    const run = hostDryRun(makeSource(), [], { CONSENSFLOW4_TEST_RUNNING: "1" });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("a ConsensFlow 4 host is running for");
    expect(run.stderr).toContain("the installer never stops it.");
  });

  it("refuses ConsensFlow 3's home and a relative home", () => {
    const cf3 = runScript(["--host-only", "--home", join(homeRoot, ".consensflow"), "--dry-run"], { CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
    expect(cf3.status).toBe(1);
    expect(cf3.stderr).toContain("ConsensFlow 3's ~/.consensflow is never touched");
    const relative = runScript(["--host-only", "--home", "relative/home", "--dry-run"], { CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
    expect(relative.status).toBe(1);
    expect(relative.stderr).toContain("must be an absolute path");
  });

  it("installs the real host archive into a temporary home, verifying every file (no service)", async (context) => {
    const archiveName = `consensflow4-host-${target}.tar.gz`;
    const cached = await cachedRelease(archiveName);
    if (!cached) {
      context.skip();
      return;
    }
    const home = join(freshDir("host"), "home");
    const source = makeSource({ assets: { [archiveName]: readFileSync(cached) } });
    const run = runScript(["--host-only", "--home", home, "--no-service"], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(run.status, run.out).toBe(0);
    const homeReal = realpathSync(home);
    const release = join(homeReal, "releases", VERSION);
    const manifestJson = JSON.parse(readFileSync(join(fixtures, "assets", manifest), "utf8")) as { files: { name: string; sha256: string; size: number }[] };
    for (const file of manifestJson.files) {
      const bytes = readFileSync(join(release, file.name));
      expect(bytes.length).toBe(file.size);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
    }
    expect(readFileSync(join(release, "manifest.json"))).toEqual(readFileSync(join(fixtures, "assets", manifest)));
    expect(lstatSync(join(homeReal, "current")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(homeReal, "current"))).toBe(release);
    expect(run.stdout).toContain("the host service was not registered (--no-service)");
    expect(readdirSync(join(homeReal, "releases")).filter((name) => name.startsWith("."))).toEqual([]);

    // Again: the same release is replaced by a fresh verified copy, and nothing is left aside.
    const again = runScript(["--host-only", "--home", home, "--no-service"], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(again.status, again.out).toBe(0);
    expect(readdirSync(join(homeReal, "releases"))).toEqual([VERSION]);
  });
});

describe.skipIf(!isMac)("install.sh: the macOS app (dry run and refusals)", () => {
  it("plans the real alpha.json's darwin build without writing anything", () => {
    const dir = freshDir("apps");
    const run = desktopDryRun(makeSource(), [], {}, dir);
    expect(run.status, run.out).toBe(0);
    expect(run.stdout).toContain("stable.json: 404); using the alpha channel.");
    expect(run.stdout).toContain(`ConsensFlow 4 ${VERSION} (alpha channel, ${hostTarget()}): feed signed by release key k1`);
    expect(run.stdout).toContain(`dry run: would download https://github.com/ngvoicu/consensflow-4/releases/download/v${VERSION}/${desktopFile()}`);
    expect(run.stdout).toContain(`dry run: would install ${realpathSync(dir)}/ConsensFlow 4.app`);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses an OS below the feed's floor (test seam that can only lower the version)", () => {
    const run = desktopDryRun(makeSource(), [], { CONSENSFLOW4_TEST_OS_VERSION: "10.15.7" });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(`ConsensFlow 4 ${VERSION} needs macOS 11.0 or later (the signed feed). This Mac has macOS 10.15.7.`);
    const higher = desktopDryRun(makeSource(), [], { CONSENSFLOW4_TEST_OS_VERSION: "999.0" });
    expect(higher.status, higher.out).toBe(0);
    expect(higher.stdout).not.toContain("macOS 999.0");
  });

  it("ignores the OS test seam without an offline source", () => {
    const run = runLib('source_dir=""; mac_os_version', [], { CONSENSFLOW4_TEST_OS_VERSION: "10.0" });
    expect(run.stdout.trim()).toBe(spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout.trim());
  });

  it("refuses a downgrade without --version, and allows it with --version", () => {
    const dir = freshDir("apps");
    mkdirSync(join(dir, APP, "Contents"), { recursive: true });
    writeFileSync(
      join(dir, APP, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.ngvoicu.consensflow4</string>
<key>CFBundleShortVersionString</key><string>99.0.0</string>
<key>CF4ReleaseVersion</key><string>99.0.0</string>
</dict></plist>
`,
    );
    const run = desktopDryRun(makeSource(), [], {}, dir);
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(`ConsensFlow 4 99.0.0 is installed in ${realpathSync(dir)}, newer than ${VERSION}`);
    expect(run.stderr).toContain(`run this with --version ${VERSION}`);
    const named = desktopDryRun(makeSource(), ["--version", VERSION], {}, dir);
    expect(named.status, named.out).toBe(0);
    expect(named.stdout).toContain("(replacing 99.0.0)");
    expect(readFileSync(join(dir, APP, "Contents", "Info.plist"), "utf8")).toContain("99.0.0");
  });

  it("leaves an app of another bundle identifier alone", () => {
    const dir = freshDir("apps");
    mkdirSync(join(dir, APP, "Contents"), { recursive: true });
    writeFileSync(
      join(dir, APP, "Contents", "Info.plist"),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.other</string></dict></plist>\n',
    );
    const run = desktopDryRun(makeSource(), [], {}, dir);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("is not ConsensFlow 4 (its bundle identifier is 'com.example.other')");
  });

  it("refuses a target that is a link", () => {
    const dir = freshDir("apps");
    symlinkSync(freshDir("elsewhere"), join(dir, APP));
    const run = desktopDryRun(makeSource(), [], {}, dir);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("is a link");
  });

  it("refuses while ConsensFlow 4 runs from the target (test seam), never stopping it", () => {
    const run = desktopDryRun(makeSource(), [], { CONSENSFLOW4_TEST_RUNNING: "1" });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("ConsensFlow 4 is running from");
    expect(run.stderr).toContain("the installer never stops it.");
  });

  it("counts no running copy for a target that is not running (the real JXA check)", () => {
    const run = runLib('running_apps "$1"', [join(freshDir("apps"), APP)]);
    expect(run.stdout.trim()).toBe("0");
  });

  it("installs the real notarized app from the mirror, then replaces an older copy in place", async (context) => {
    const cached = await cachedRelease(desktopFile());
    if (!cached) {
      context.skip();
      return;
    }
    const dir = freshDir("apps");
    const source = makeSource({ assets: { [desktopFile()]: readFileSync(cached) } });
    const first = runScript(["--install-dir", dir], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(first.status, first.out).toBe(0);
    expect(first.stdout).toContain("its listing holds only folders and regular files under ConsensFlow 4.app/");
    expect(first.stdout).toContain("Developer ID team 3K53U2H749 (dev.ngvoicu.consensflow4), notarized (Gatekeeper accepts it)");
    const app = join(dir, APP);
    expect(spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]).status).toBe(0);
    expect(readdirSync(dir)).toEqual([APP]);

    const plist = join(app, "Contents", "Info.plist");
    expect(spawnSync("/usr/libexec/PlistBuddy", ["-c", "Set :CF4ReleaseVersion 4.0.0-alpha.20", plist]).status).toBe(0);
    const second = runScript(["--install-dir", dir], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(second.status, second.out).toBe(0);
    expect(second.stdout).toContain(`ConsensFlow 4 ${VERSION} is installed: ${realpathSync(dir)}/${APP} (was 4.0.0-alpha.20)`);
    expect(second.stdout).toContain("renamex_np RENAME_SWAP");
    expect(readdirSync(dir)).toEqual([APP]);
    expect(spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :CF4ReleaseVersion", plist], { encoding: "utf8" }).stdout.trim()).toBe(VERSION);
  });

  it("refuses an archive of the wrong size", () => {
    const dir = freshDir("apps");
    const run = runScript(["--install-dir", dir], {
      CONSENSFLOW4_INSTALL_SOURCE: makeSource({ assets: { [desktopFile()]: Buffer.from("not the app") } }),
    });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toMatch(/\.app\.tar\.gz is 11 bytes; the signed feed says \d+\./);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses an archive of the right size and the wrong SHA-256", () => {
    const payload = JSON.parse(realFeed().payload) as { targets: Record<string, { size: number; sha256: string }> };
    const size = payload.targets[hostTarget()]?.size ?? 0;
    const dir = freshDir("apps");
    const run = runScript(["--install-dir", dir], {
      CONSENSFLOW4_INSTALL_SOURCE: makeSource({ assets: { [desktopFile()]: Buffer.alloc(size) } }),
    });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toMatch(/\.app\.tar\.gz has SHA-256 [0-9a-f]{64}; the signed feed says [0-9a-f]{64}\./);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("install.sh: review fixes (T-212 #4-#6)", () => {
  // A fresh HOME holding a fake ConsensFlow 3 home (with a folder inside), and a link elsewhere to it.
  function fakeCf3(): { home: string; cf3: string; link: string; tree: () => string[] } {
    const home = freshDir("cf3-home");
    const cf3 = join(home, ".consensflow");
    mkdirSync(join(cf3, "inside"), { recursive: true });
    writeFileSync(join(cf3, "inside", "board.json"), "{}\n");
    const link = join(freshDir("elsewhere"), "link");
    symlinkSync(cf3, link);
    const tree = (): string[] => readdirSync(cf3, { recursive: true }).map(String).sort();
    return { home, cf3, link, tree };
  }

  it.each([
    ["the leaf does not exist yet", "cf4-home"],
    ["the link itself", ""],
    ["an existing folder inside", "inside"],
  ])("#5 refuses a host home that leads into ConsensFlow 3's home through a link (%s), making nothing", (_what, leaf) => {
    const cf3 = fakeCf3();
    const before = cf3.tree();
    const home = leaf ? join(cf3.link, leaf) : cf3.link;
    const run = runScript(["--host-only", "--home", home, "--no-service"], { HOME: cf3.home, CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("through its links");
    expect(run.stderr).toContain("ConsensFlow 3's ~/.consensflow (or inside it)");
    expect(cf3.tree()).toEqual(before);
  });

  it("#5 resolves links before anything is made: physical_path of a missing leaf under a link", () => {
    const cf3 = fakeCf3();
    const run = runLib('physical_path "$1"', [join(cf3.link, "not", "yet")]);
    expect(run.stdout.trim()).toBe(`${realpathSync(cf3.cf3)}/not/yet`);
    const dangling = join(freshDir("dangling"), "nowhere");
    symlinkSync(join(scratch, "does-not-exist"), dangling);
    expect(runLib('physical_path "$1"', [join(dangling, "x")]).status).toBe(1);
  });

  it("#5 refuses a releases folder that is a link", () => {
    const home = freshDir("host-releases-link");
    symlinkSync(freshDir("somewhere"), join(home, "releases"));
    const run = runScript(["--host-only", "--home", home, "--dry-run"], { CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("releases is a link, which ConsensFlow 4 never makes");
  });

  it("#6 leaves an existing release folder holding a stray file alone, refusing", async (context) => {
    const archiveName = `consensflow4-host-${hostTarget()}.tar.gz`;
    const cached = await cachedRelease(archiveName);
    if (!cached) {
      context.skip();
      return;
    }
    const home = join(freshDir("host-stray"), "home");
    const source = makeSource({ assets: { [archiveName]: readFileSync(cached) } });
    const first = runScript(["--host-only", "--home", home, "--no-service"], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(first.status, first.out).toBe(0);
    const release = join(realpathSync(home), "releases", VERSION);
    writeFileSync(join(release, "my-notes.txt"), "mine\n");
    const before = readdirSync(release, { recursive: true }).map(String).sort();
    const again = runScript(["--host-only", "--home", home, "--no-service"], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(again.status, again.out).toBe(1);
    expect(again.stderr).toContain("holds a file that is not part of the release: my-notes.txt");
    expect(again.stderr).toContain("so it was left alone");
    expect(readFileSync(join(release, "my-notes.txt"), "utf8")).toBe("mine\n");
    expect(readdirSync(release, { recursive: true }).map(String).sort()).toEqual(before);
    expect(readdirSync(join(realpathSync(home), "releases"))).toEqual([VERSION]);
  });

  it("#6 never retries a failed removal without its file-system boundary", () => {
    const body = /\nremove_tree\(\) \{\n([\s\S]*?)\n\}\n/.exec(scriptText)?.[1] ?? "";
    expect(body).toContain('"$rm" -rf -x "$1"');
    expect(body).toContain('"$rm" -rf --one-file-system "$1"');
    expect(body).not.toContain("||");
  });

  it.skipIf(!isMac)("#4 keeps both copies and the staging folder when stopped while the swap is pending (T-214)", () => {
    const dir = freshDir("pending");
    const stage = join(dir, ".consensflow4-install.ABCDEF");
    const staged = join(stage, APP);
    const dest = join(dir, APP);
    mkdirSync(staged, { recursive: true });
    mkdirSync(dest);
    writeFileSync(join(staged, "who"), "one copy");
    writeFileSync(join(dest, "who"), "the other copy");
    const run = runLib('commit=swap-pending stage="$1" staged="$2" dest="$3"; cleanup; echo "commit=[$commit] keep=[$keep_stage]"', [stage, staged, dest]);
    expect(run.stdout.trim()).toBe("commit=[] keep=[1]");
    expect(run.stderr).toContain(`the install stopped while it renamed ${dest} and ${staged}; nothing was deleted`);
    expect(run.stderr).toContain(`the staging folder ${stage} is kept`);
    expect(readFileSync(join(staged, "who"), "utf8")).toBe("one copy");
    expect(readFileSync(join(dest, "who"), "utf8")).toBe("the other copy");
    // The state is pending before the rename is called, and confirmed only after the check.
    expect(scriptText).toMatch(/commit=swap-pending\n\s+if rename_np "\$staged" "\$dest" 2; then\n\s+commit=swapped/);
    expect(scriptText).toMatch(/commit=confirmed\n\s+# Only now that the new copy reports its version/);
  });

  it.skipIf(!isMac)("#5 refuses a case variant of ConsensFlow 3's home on macOS, making nothing (T-214)", () => {
    const home = freshDir("cf3-case");
    const cf3 = join(home, ".consensflow");
    mkdirSync(join(cf3, "inside"), { recursive: true });
    const before = readdirSync(home, { recursive: true }).map(String).sort();
    for (const variant of [join(home, ".ConsensFlow", "sub"), join(home, ".CONSENSFLOW"), join(home, ".Consensflow", "Inside")]) {
      const run = runScript(["--host-only", "--home", variant, "--no-service"], { HOME: home, CONSENSFLOW4_INSTALL_SOURCE: makeSource() });
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain("ConsensFlow 3's ~/.consensflow (or inside it)");
    }
    expect(readdirSync(home, { recursive: true }).map(String).sort()).toEqual(before);
  });

  it("#5 refuses by device:inode even where the path strings differ (T-214)", () => {
    const home = freshDir("cf3-inode");
    mkdirSync(join(home, ".consensflow"));
    const linkedHome = join(freshDir("linked-home"), "me");
    symlinkSync(home, linkedHome);
    // physical_path stood in for by one that resolves nothing: only the device:inode walk can tell
    // that <link>/.consensflow/x is inside ConsensFlow 3's home.
    const body = 'physical_path() { printf "%s\\n" "$1"; }\nHOME="$1"; refuse_if_protected "$2"; echo allowed';
    const run = runLib(body, [home, join(linkedHome, ".consensflow", "x")]);
    expect(run.stdout).not.toContain("allowed");
    expect(run.stderr).toContain("ConsensFlow 3's ~/.consensflow (or inside it)");
    expect(runLib(body, [home, join(linkedHome, ".consensflow4")]).stdout.trim()).toBe("allowed");
  });

  it("#5 still installs where HOME does not exist yet (nothing to compare by identity)", () => {
    const missingHome = join(freshDir("no-home"), "not-yet");
    const run = runScript(["--host-only", "--home", join(freshDir("host-home"), "home"), "--dry-run"], {
      HOME: missingHome,
      CONSENSFLOW4_INSTALL_SOURCE: makeSource(),
    });
    expect(run.status, run.out).toBe(0);
    expect(existsSync(missingHome)).toBe(false);
  });

  it("#6 refuses a release folder holding only an unsigned manifest.json, leaving it alone (T-214)", async (context) => {
    const archiveName = `consensflow4-host-${hostTarget()}.tar.gz`;
    const cached = await cachedRelease(archiveName);
    if (!cached) {
      context.skip();
      return;
    }
    const home = join(freshDir("host-bogus"), "home");
    const release = join(home, "releases", VERSION);
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "manifest.json"), '{"not": "a release"}\n');
    const source = makeSource({ assets: { [archiveName]: readFileSync(cached) } });
    const run = runScript(["--host-only", "--home", home, "--no-service"], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain("holds manifest.json, which is not the release's own");
    expect(run.stderr).toContain("so it was left alone");
    expect(readdirSync(release)).toEqual(["manifest.json"]);
    expect(readFileSync(join(release, "manifest.json"), "utf8")).toBe('{"not": "a release"}\n');
    expect(readdirSync(join(realpathSync(home), "releases"))).toEqual([VERSION]);
  });

  it("#6 probes rm --one-file-system only inside the run's own temporary folder (T-214)", () => {
    const body = /\nprobe_rm\(\) \{\n([\s\S]*?)\n\}\n/.exec(scriptText)?.[1] ?? "";
    expect(body).toContain('"$rm" -rf --one-file-system "$tmp/rm-probe"');
    expect(scriptText).not.toContain("/nonexistent");
    expect(scriptText.indexOf("    probe_rm\n")).toBeGreaterThan(scriptText.indexOf('tmp=$("$mktemp" -d "${TMPDIR:-/tmp}/consensflow4-install.XXXXXX")'));
  });

  it.skipIf(!isMac)("#4 swaps with renamex_np (RENAME_SWAP), refuses RENAME_EXCL onto an existing path, and swaps back on undo", () => {
    const dir = freshDir("rename");
    for (const name of ["a", "b"]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "who"), name);
    }
    const a = join(dir, "a");
    const b = join(dir, "b");
    expect(runLib('rename_np "$1" "$2" 2 && echo swapped', [a, b]).stdout.trim()).toBe("swapped");
    expect(readFileSync(join(a, "who"), "utf8")).toBe("b");
    expect(readFileSync(join(b, "who"), "utf8")).toBe("a");
    expect(runLib('rename_np "$1" "$2" 4 && echo moved || echo refused', [a, b]).stdout.trim()).toBe("refused");
    // undo_commit after a swap that was not confirmed: the two trade places again.
    expect(runLib('commit=swapped staged="$1" dest="$2"; undo_commit; echo "commit=[$commit]"', [a, b]).stdout.trim()).toBe("commit=[]");
    expect(readFileSync(join(a, "who"), "utf8")).toBe("a");
    expect(readFileSync(join(b, "who"), "utf8")).toBe("b");
  });

  it.skipIf(!isMac)("#4 re-checks the target at commit time: another app, a newer copy, a running copy", () => {
    const dir = freshDir("commit-check");
    const app = join(dir, APP);
    mkdirSync(join(app, "Contents"), { recursive: true });
    const plist = (id: string, version: string): string =>
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CF4ReleaseVersion</key><string>${version}</string></dict></plist>\n`;
    const check = (extra: Record<string, string> = {}, body = 'check_target_app "$1"; echo "ok installed=$installed"'): Run =>
      runLib(`feed_version=${VERSION} feed_channel=alpha opt_version=""\n${body}`, [app], extra);
    writeFileSync(join(app, "Contents", "Info.plist"), plist("com.example.other", VERSION));
    expect(check().stderr).toContain("is not ConsensFlow 4 (its bundle identifier is 'com.example.other')");
    writeFileSync(join(app, "Contents", "Info.plist"), plist("dev.ngvoicu.consensflow4", "99.0.0"));
    expect(check().stderr).toContain("ConsensFlow 4 99.0.0 is installed in");
    writeFileSync(join(app, "Contents", "Info.plist"), plist("dev.ngvoicu.consensflow4", "4.0.0-alpha.20"));
    expect(check().stdout).toContain("ok installed=4.0.0-alpha.20");
    expect(check({ CONSENSFLOW4_TEST_RUNNING: "1" }, 'source_dir=/x; check_target_app "$1"').stderr).toContain("ConsensFlow 4 is running from");
  });

  it.skipIf(!isMac)("#4 upgrades the real app with one renamex_np swap, leaving no lock or staging folder", async (context) => {
    const cached = await cachedRelease(desktopFile());
    if (!cached) {
      context.skip();
      return;
    }
    const dir = freshDir("apps-swap");
    const source = makeSource({ assets: { [desktopFile()]: readFileSync(cached) } });
    const first = runScript(["--install-dir", dir], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(first.status, first.out).toBe(0);
    expect(first.stdout).not.toContain("RENAME_SWAP");
    const app = join(dir, APP);
    const plist = join(app, "Contents", "Info.plist");
    expect(spawnSync("/usr/libexec/PlistBuddy", ["-c", "Set :CF4ReleaseVersion 4.0.0-alpha.20", plist]).status).toBe(0);
    const inodeBefore = statSync(app).ino;
    const second = runScript(["--install-dir", dir], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(second.status, second.out).toBe(0);
    expect(second.stdout).toContain("swapped the new app in with one atomic rename (renamex_np RENAME_SWAP)");
    expect(second.stdout).toContain("(was 4.0.0-alpha.20)");
    expect(statSync(app).ino).not.toBe(inodeBefore);
    expect(readdirSync(dir)).toEqual([APP]);
    expect(spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]).status).toBe(0);
  });

  it.skipIf(!isMac)("#4 refuses while another install holds the folder's lock, leaving the lock and the app alone", async (context) => {
    const cached = await cachedRelease(desktopFile());
    if (!cached) {
      context.skip();
      return;
    }
    const dir = freshDir("apps-locked");
    const source = makeSource({ assets: { [desktopFile()]: readFileSync(cached) } });
    expect(runScript(["--install-dir", dir], { CONSENSFLOW4_INSTALL_SOURCE: source }).status).toBe(0);
    const app = join(dir, APP);
    const plist = join(app, "Contents", "Info.plist");
    expect(spawnSync("/usr/libexec/PlistBuddy", ["-c", "Set :CF4ReleaseVersion 4.0.0-alpha.20", plist]).status).toBe(0);
    const lock = join(dir, ".consensflow4.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "4242\n");
    const run = runScript(["--install-dir", dir], { CONSENSFLOW4_INSTALL_SOURCE: source });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain(`another ConsensFlow 4 install holds the lock ${realpathSync(dir)}/.consensflow4.lock (process 4242)`);
    expect(readFileSync(join(lock, "pid"), "utf8")).toBe("4242\n");
    expect(spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :CF4ReleaseVersion", plist], { encoding: "utf8" }).stdout.trim()).toBe("4.0.0-alpha.20");
    expect(readdirSync(dir).sort()).toEqual([".consensflow4.lock", APP]);
  });
});

describe("install.sh: archive listing checks (before anything is unpacked)", () => {
  it("accepts a plain app tree and a plain host tree", () => {
    expect(archiveProblem("app", tgz(appTree())).stdout).toBe("");
    const host = tgz([tarEntry("./", "5"), tarEntry("./cf-host", "0", { data: Buffer.from("a") }), tarEntry("./cf4", "0", { data: Buffer.from("b") })]);
    expect(archiveProblem("host", host).stdout).toBe("");
  });

  it.each([
    ["a '..' path", [tarEntry(`${APP}/../evil`, "0", { data: Buffer.from("x") })], /leaves its folder/],
    // GNU tar may list a leading "../" or "/" stripped; the entry is then outside the app, refused all the same.
    ["a leading '..' path", [tarEntry("../evil", "0", { data: Buffer.from("x") })], /leaves its folder|outside ConsensFlow 4\.app\//],
    ["an absolute path", [tarEntry("/tmp/evil", "0", { data: Buffer.from("x") })], /absolute path: \/tmp\/evil|outside ConsensFlow 4\.app\//],
    ["a symlink that escapes", [tarEntry(`${APP}/Contents/escape`, "2", { link: "../../../../etc/passwd" })], "link or special file"],
    ["an absolute symlink", [tarEntry(`${APP}/Contents/abs`, "2", { link: "/etc/passwd" })], "link or special file"],
    ["a relative symlink inside the app", [tarEntry(`${APP}/Contents/inner`, "2", { link: "MacOS/cf-desktop" })], "link or special file"],
    ["a hardlink", [tarEntry(`${APP}/Contents/hard`, "1", { link: `${APP}/Contents/MacOS/cf-desktop` })], "link or special file"],
    ["a FIFO", [tarEntry(`${APP}/Contents/fifo`, "6")], "link or special file"],
    ["an entry outside the app", [tarEntry("Other.app/x", "0", { data: Buffer.from("x") })], "outside ConsensFlow 4.app/"],
    ["a backslash", [tarEntry(`${APP}/Contents/a\\b`, "0", { data: Buffer.from("x") })], "backslash"],
    ["an empty segment", [tarEntry(`${APP}//x`, "0", { data: Buffer.from("x") })], "not plain"],
  ])("refuses %s", (_what, extra, message) => {
    const run = archiveProblem("app", tgz(appTree(extra)));
    if (message instanceof RegExp) expect(run.stdout).toMatch(message);
    else expect(run.stdout).toContain(message);
  });

  it("refuses a link or a '..' path in a host archive", () => {
    expect(archiveProblem("host", tgz([tarEntry("./", "5"), tarEntry("./cf-host", "2", { link: "/bin/sh" })])).stdout).toContain(
      "link or special file",
    );
    expect(archiveProblem("host", tgz([tarEntry("./", "5"), tarEntry("./../cf-host", "0", { data: Buffer.from("x") })])).stdout).toContain(
      "leaves its folder",
    );
  });

  it("refuses something that is not a tar.gz", () => {
    expect(archiveProblem("app", Buffer.from("not an archive")).stdout).toContain("cannot be read");
  });

  it.skipIf(!isMac)("finds no link in the real app archive when it is cached", (context) => {
    const cached = join(cacheDir, desktopFile());
    if (!existsSync(cached)) {
      context.skip();
      return;
    }
    expect(archiveProblem("app", readFileSync(cached)).stdout).toBe("");
  });
});

describe("install.sh: the JSON reader", () => {
  function flat(json: string | Buffer): Run {
    const path = join(freshDir("json"), "doc.json");
    writeFileSync(path, json);
    return runLib('json_flat "$1"', [path]);
  }
  function raw(json: string | Buffer, key: string): Buffer {
    const path = join(freshDir("json"), "doc.json");
    writeFileSync(path, json);
    const result = spawnSync(
      "sh",
      ["-c", `${lib}\nsystem=$(uname -s); if [ "$system" = Darwin ]; then cat=/bin/cat awk=/usr/bin/awk; else cat=cat awk=awk; fi\nsetup_tools\ntmp=$(mktemp -d "$TMPDIR/lib.XXXXXX")\nwrite_programs\njson_raw "$1" "$2"; status=$?\nrm -rf "$tmp"\nexit $status`, "x", path, key],
      { env: env(), timeout: 60_000 },
    );
    if (result.status !== 0) throw new Error(`json_raw exited ${result.status}`);
    return result.stdout;
  }

  it("extracts the real payload byte for byte", () => {
    const envelope = readFileSync(join(fixtures, "feeds", "alpha.json"));
    expect(raw(envelope, "payload")).toEqual(Buffer.from(realFeed().payload, "utf8"));
  });

  it("decodes escapes, surrogate pairs and raw UTF-8 exactly", () => {
    const text = 'é😀 "q" \\ / \u2014 ascii';
    const json = JSON.stringify({ a: text }).replace("—", "\\u2014").replace("😀", "\\ud83d\\ude00");
    expect(raw(json, "a")).toEqual(Buffer.from(text, "utf8"));
  });

  it("lists paths and types", () => {
    const run = flat('{"a":[1,-0.5e+3,true,false,null,{}],"b":{"c":"x\\ny","d":"plain"}}');
    expect(run.status).toBe(0);
    expect(run.stdout.split("\n")).toEqual(
      expect.arrayContaining(["$.a[0]\tn\t1", "$.a[1]\tn\t-0.5e+3", "$.a[2]\tt\ttrue", "$.a[4]\tz\tnull", "$.a\ta\t6", "$.b.c\tx\t", "$.b.d\ts\tplain", "$\to\t2"]),
    );
  });

  it.each([
    ['{"a":1,"a":2}', "duplicate key"],
    ['{"a":1}x', "trailing data"],
    ['{"a":01}', "expected ','"],
    ['{"a":"\u0001"}', "control character"],
    ["[1,]", "unexpected character"],
    ['{"a b":1}', "unsupported key"],
    ['{"a":"\\ud800"}', "unpaired surrogate"],
    ['{"a":"\\u0000"}', "NUL in a string"],
    ['{"a":"\\x"}', "bad escape"],
    ["{}{}", "trailing data"],
    ['{"a":', "unexpected end"],
    [`${"[".repeat(40)}${"]".repeat(40)}`, "nested too deep"],
  ])("refuses %j", (json, message) => {
    const run = flat(json);
    expect(run.status).toBe(3);
    expect(run.stderr).toContain(message);
  });
});

describe("install.sh: payload, version and floor rules", () => {
  function payloadCheck(mutate: (payload: Record<string, unknown>) => void, channel = "alpha"): Run {
    const payload = JSON.parse(realFeed().payload) as Record<string, unknown>;
    mutate(payload);
    const path = join(freshDir("payload"), "payload.json");
    writeFileSync(path, JSON.stringify(payload));
    return runLib('check_feed_payload "$1" "$2"; echo "version=$feed_version floor=$feed_min_macos"', [path, channel]);
  }

  it("accepts the real payload", () => {
    const run = payloadCheck(() => undefined);
    expect(run.status, run.out).toBe(0);
    expect(run.stdout).toContain(`version=${VERSION} floor=11.0`);
  });

  it.each([
    ["movedTo", (p: Record<string, unknown>) => (p.movedTo = "https://example.com/next"), "the alpha channel has moved to https://example.com/next."],
    ["schema 2", (p: Record<string, unknown>) => (p.schema = 2), "unsupported schema"],
    ["another kind", (p: Record<string, unknown>) => (p.kind = "cf4-host-manifest"), "not a ConsensFlow 4 desktop feed"],
    ["another channel", (p: Record<string, unknown>) => (p.channel = "canary"), "signed for the 'canary' channel"],
    ["a non-canonical version", (p: Record<string, unknown>) => (p.version = "v4.0.0"), "names no valid version"],
    ["a beta on alpha", (p: Record<string, unknown>) => (p.version = "4.0.0-beta.1"), "may not carry the prerelease"],
    ["an unreadable floor", (p: Record<string, unknown>) => (p.minimumSystem = { macos: "eleven", windows: "10.0.19041" }), "cannot be read"],
    ["no targets", (p: Record<string, unknown>) => delete p.targets, "lists no targets"],
  ])("refuses %s", (_what, mutate, message) => {
    const run = payloadCheck(mutate);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(message);
  });

  it("refuses a prerelease on the stable channel", () => {
    const run = payloadCheck((p) => (p.channel = "stable"), "stable");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`the stable channel may not carry the prerelease ${VERSION}.`);
  });

  it.each([
    ["4.0.0", "4.0.0-alpha.25", true],
    ["4.0.0-alpha.25", "4.0.0-alpha.9", true],
    ["4.0.0-alpha.9", "4.0.0-alpha.25", false],
    ["4.0.0-alpha.25", "4.0.0-alpha.25", false],
    ["4.0.0-beta", "4.0.0-alpha.99", true],
    ["4.0.0-alpha.1.1", "4.0.0-alpha.1", true],
    ["4.0.0-alpha.x", "4.0.0-alpha.99", true],
    ["4.10.0", "4.9.9", true],
    ["99.0.0", "4.0.0-alpha.25", true],
  ])("orders %s after %s: %s", (a, b, expected) => {
    expect(runLib('newer_than "$1" "$2" && echo yes || echo no', [a, b]).stdout.trim()).toBe(expected ? "yes" : "no");
  });

  it.each([
    ["27.0.1", "11.0", 0],
    ["11.0", "11", 0],
    ["10.15.7", "11.0", 1],
    ["14.6-beta", "14.6", 0],
    ["garbage", "11.0", 2],
    ["11.0", "eleven", 3],
    ["11.0", "1.2.3.4", 3],
  ])("checks macOS %s against the floor %s: status %d", (have, need, status) => {
    expect(runLib('os_at_least "$1" "$2"', [have, need]).status).toBe(status);
  });
});

describe("install.sh: the embedded Ed25519 verifiers", () => {
  const list = verifiers();

  it("has a verifier to test on this machine", () => {
    expect(list.length).toBeGreaterThan(0);
  });

  for (const verifier of list) {
    describe(verifier.name, () => {
      const dir = freshDirLater();
      function check(keyB64: string, sig: Buffer, message: Buffer): string {
        const path = join(dir(), `m-${createHash("sha256").update(message).digest("hex").slice(0, 12)}`);
        writeFileSync(path, message);
        return verifier.check(keyB64, sig.toString("base64"), path);
      }

      it("accepts the RFC 8032 test vectors and refuses them altered", () => {
        for (const vector of RFC8032) {
          const key = hex(vector.key).toString("base64");
          const sig = hex(vector.signature);
          const message = hex(vector.message);
          if (message.length > 0 || verifier.emptyMessage !== "either") expect(check(key, sig, message)).toBe("ok");
          expect(check(key, sig, Buffer.concat([message, Buffer.from("!")]))).not.toBe("ok");
          const flipped = Buffer.from(sig);
          flipped[0] = (flipped[0] ?? 0) ^ 1;
          expect(check(key, flipped, message)).not.toBe("ok");
        }
      });

      it("refuses S >= L (malleability)", () => {
        for (const vector of RFC8032) {
          const sig = malleable(hex(vector.signature));
          expect(check(hex(vector.key).toString("base64"), sig, hex(vector.message))).not.toBe("ok");
        }
      });

      it("agrees with Node's Ed25519 on fresh keys", () => {
        for (let i = 0; i < 3; i++) {
          const { publicKey, privateKey } = generateKeyPairSync("ed25519");
          const rawKey = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
          const message = Buffer.from(`message ${i} ${Date.now()}`);
          const sig = sign(null, message, privateKey);
          expect(check(rawKey, sig, message)).toBe("ok");
          expect(check(rawKey, sig, Buffer.from(`other ${i}`))).not.toBe("ok");
        }
      });

      it("verifies the real feed only over the domain prefix and its payload (k1)", () => {
        const feed = realFeed();
        const sig = Buffer.from(feed.signature, "base64");
        expect(check(K1, sig, Buffer.from(DOMAIN + feed.payload, "utf8"))).toBe("ok");
        expect(check(K1, sig, Buffer.from(feed.payload, "utf8"))).not.toBe("ok");
      });

      it("verifies the real host manifests over their exact bytes (k1)", () => {
        for (const target of ["darwin-arm64", "linux-x64"]) {
          const manifest = readFileSync(join(fixtures, "assets", `consensflow4-host-${target}-manifest.json`));
          const sig = Buffer.from(readFileSync(join(fixtures, "assets", `consensflow4-host-${target}-manifest.sig`), "utf8").trim(), "base64");
          expect(check(K1, sig, manifest)).toBe("ok");
          expect(check(K1, sig, manifest.subarray(0, manifest.length - 1))).not.toBe("ok");
        }
      });
    });
  }

  it("the fixtures are what Node's own Ed25519 says they are", () => {
    const key = createPublicKey({ key: Buffer.concat([hex("302a300506032b6570032100"), Buffer.from(K1, "base64")]), format: "der", type: "spki" });
    const feed = realFeed();
    expect(verify(null, Buffer.from(DOMAIN + feed.payload), key, Buffer.from(feed.signature, "base64"))).toBe(true);
    const missing = JSON.parse(readFileSync(join(fixtures, "tampered", "feed-missing-domain.json"), "utf8")) as { payload: string; signature: string };
    // Valid over the bare payload (it is the host manifest's real signature), invalid as a feed.
    expect(verify(null, Buffer.from(missing.payload), key, Buffer.from(missing.signature, "base64"))).toBe(true);
    expect(verify(null, Buffer.from(DOMAIN + missing.payload), key, Buffer.from(missing.signature, "base64"))).toBe(false);
  });
});

function freshDirLater(): () => string {
  let dir = "";
  return () => {
    if (!dir) dir = freshDir("verify");
    return dir;
  };
}

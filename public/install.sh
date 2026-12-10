#!/bin/sh
# shellcheck disable=SC2016 # every single-quoted $ below belongs to awk, never to the shell
# ConsensFlow 4 installer for macOS (the desktop app) and for macOS/Linux (the headless host):
#
#     curl -fsSL https://consensflow.ngvoicu.dev/install.sh | sh
#     curl -fsSL https://consensflow.ngvoicu.dev/install.sh | sh -s -- --help
#
# It installs ConsensFlow 4 side by side with ConsensFlow 3: it never reads, moves or deletes
# ~/.consensflow or ConsensFlow.app. ConsensFlow 4 lives in "ConsensFlow 4.app" and ~/.consensflow4.
#
# Nothing is installed until every check below has passed, and everything it installs is
# Ed25519-verified against the two release keys built into this script (k1 active, k2 offline
# spare: the keys ConsensFlow 4 itself pins). No flag or environment variable changes them.
#
# - The release comes from ConsensFlow 4's signed update feed (stable.json, or alpha.json while
#   there is no stable release, or with --alpha), or from that feed's history for --version. The
#   feed's signature is checked over "cf4-desktop-feed-v1\n" followed by its exact payload; its
#   envelope, schema, kind and channel must be the expected ones, and a feed that says the
#   channel has moved is refused.
# - Desktop (macOS): the feed pins the darwin-<arch> .app.tar.gz by size and SHA-256. Its listing
#   must hold only folders and regular files under "ConsensFlow 4.app/" (no absolute path, no
#   "..", no link, no device). This Mac must meet the feed's macOS floor and the app's own
#   LSMinimumSystemVersion. The unpacked app must pass codesign --verify --deep --strict, be
#   signed by ConsensFlow's Developer ID (dev.ngvoicu.consensflow4, team 3K53U2H749) and be
#   accepted by Gatekeeper as notarized. It is then swapped in on the same volume; the previous
#   copy is deleted only once the new one reports the expected version.
# - Host (--host-only; always on Linux): the release's signed host manifest (a detached Ed25519
#   signature over its exact bytes, by k1 or k2) pins the archive and every file in it.
#
# An installed ConsensFlow 4 newer than the release is never replaced unless --version names
# the release. A ConsensFlow 4 running from the target is never stopped: the install refuses.
# Every macOS tool is called by its absolute path; nothing is installed to run these checks
# (macOS: osascript's JavaScript; Linux: openssl >= 1.1.1, else python3). It never uses sudo.
#
# Everything is inside functions and main runs on the last line, so a download cut short runs
# nothing. It writes only into its own temporary folder and the target.

usage() {
    "$cat" <<'HELP'
Install ConsensFlow 4.

    curl -fsSL https://consensflow.ngvoicu.dev/install.sh | sh
    curl -fsSL https://consensflow.ngvoicu.dev/install.sh | sh -s -- [options]

ConsensFlow 4 installs side by side with ConsensFlow 3: this never touches
~/.consensflow or ConsensFlow.app.

Options:
  --alpha              use the alpha channel (default: stable, or alpha while
                       there is no stable release yet)
  --version VERSION    install exactly this release, e.g. 4.0.0; also the way
                       to go back to an older release
  --host-only          install only the headless host (cf-host and cf4) into
                       ~/.consensflow4; always the case on Linux
  --install-dir DIR    the folder "ConsensFlow 4.app" goes into (default:
                       /Applications, or ~/Applications if that is not yours)
  --home DIR           with --host-only: the host's home (default:
                       $CONSENSFLOW4_HOME, else ~/.consensflow4)
  --no-service         with --host-only: do not register or start the host
                       service
  --dry-run            check the release and print what would be installed;
                       change nothing
  -h, --help           this help

Every release is verified against ConsensFlow 4's Ed25519 release keys before
anything is written. Releases: https://github.com/ngvoicu/consensflow-4/releases
HELP
}

say() {
    printf 'consensflow4: %s\n' "$*"
}

# Refuses: says why, and that nothing was installed.
refuse() {
    printf 'consensflow4: %s\n' "$*" >&2
    printf 'consensflow4: nothing was installed.\n' >&2
    exit 1
}

# Fails after something was put in place.
fail() {
    printf 'consensflow4: %s\n' "$*" >&2
    exit 1
}

usage_error() {
    printf 'consensflow4: %s (see --help)\n' "$*" >&2
    exit 2
}

# The release verifying keys ConsensFlow 4 pins (crates/cf-host/src/release.rs): raw 32-byte
# Ed25519 keys in base64. A function, never a variable, so nothing from outside can set them.
trusted_key() {
    case "$1" in
        k1) printf '%s' 'DI1k8yZadBgJWGIg38SDZUIzekpEXcqPWI7B2ZujdeQ=' ;;
        k2) printf '%s' 'oF81hz0wrPKqFyT1//9fn9MsirBuLPmOtDUEZxTXjek=' ;;
        *) return 1 ;;
    esac
}

feeds_url=https://raw.githubusercontent.com/ngvoicu/consensflow-4/refs/heads/feeds
history_api=https://api.github.com/repos/ngvoicu/consensflow-4/commits
raw_url=https://raw.githubusercontent.com/ngvoicu/consensflow-4
download_prefix=https://github.com/ngvoicu/consensflow-4/releases/download
releases_page=https://github.com/ngvoicu/consensflow-4/releases
bundle_id=dev.ngvoicu.consensflow4
team_id=3K53U2H749
app_name="ConsensFlow 4.app"

# Every tool by its path on macOS, so a tool earlier on PATH (Homebrew's GNU ones among them)
# changes nothing. Linux has no fixed layout: the system folders come first on PATH.
setup_tools() {
    if [ "$system" = Darwin ]; then
        awk=/usr/bin/awk cat=/bin/cat chmod=/bin/chmod codesign=/usr/bin/codesign curl=/usr/bin/curl
        find=/usr/bin/find head=/usr/bin/head ln=/bin/ln mkdir=/bin/mkdir mktemp=/usr/bin/mktemp mv=/bin/mv
        od=/usr/bin/od osascript=/usr/bin/osascript plistbuddy=/usr/libexec/PlistBuddy ps=/bin/ps
        readlink=/usr/bin/readlink rm=/bin/rm rmdir=/bin/rmdir sed=/usr/bin/sed shasum=/usr/bin/shasum
        spctl=/usr/sbin/spctl stat=/usr/bin/stat sw_vers=/usr/bin/sw_vers sysctl=/usr/sbin/sysctl tar=/usr/bin/tar
        tr=/usr/bin/tr wc=/usr/bin/wc
        for tool in "$awk" "$cat" "$chmod" "$codesign" "$curl" "$find" "$head" "$ln" "$mkdir" "$mktemp" "$mv" \
            "$od" "$osascript" "$plistbuddy" "$ps" "$readlink" "$rm" "$rmdir" "$sed" "$shasum" "$spctl" \
            "$stat" "$sw_vers" "$sysctl" "$tar" "$tr" "$wc"; do
            [ -x "$tool" ] || refuse "this Mac has no $tool, which the install needs."
        done
    else
        PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
        export PATH
        for tool in awk cat chmod find head ln mkdir mktemp mv od readlink rm rmdir sed stat tar tr wc gzip; do
            command -v "$tool" >/dev/null 2>&1 || refuse "this machine has no $tool, which the install needs."
        done
        awk=awk cat=cat chmod=chmod curl=curl find=find head=head ln=ln mkdir=mkdir mktemp=mktemp mv=mv
        od=od readlink=readlink rm=rm rmdir=rmdir sed=sed stat=stat tar=tar tr=tr wc=wc
        if command -v sha256sum >/dev/null 2>&1; then
            sha256sum=sha256sum
        elif command -v shasum >/dev/null 2>&1; then
            sha256sum="shasum -a 256"
        else
            refuse "this machine has neither sha256sum nor shasum, which the install needs."
        fi
    fi
}

sha256_of() {
    if [ "$system" = Darwin ]; then
        "$shasum" -a 256 "$1" | "$awk" '{ print $1 }'
    else
        # shellcheck disable=SC2086 # "shasum -a 256" is meant to split into words
        $sha256sum "$1" | "$awk" '{ print $1 }'
    fi
}

size_of() {
    "$wc" -c <"$1" | "$tr" -d ' \t\n'
}

# The device:inode of the existing path $1, which tells a folder apart whatever its spelling.
file_id() {
    if [ "$system" = Darwin ]; then "$stat" -f '%d:%i' "$1"; else "$stat" -c '%d:%i' "$1"; fi
}

# Whether rm can keep to one file system (GNU rm can, BusyBox's cannot), asked once on a folder
# inside this run's own temporary folder, never by retrying a removal that failed. Linux only.
probe_rm() {
    rm_one_fs=""
    [ "$system" != Darwin ] || return 0
    "$mkdir" "$tmp/rm-probe" || return 0
    if "$rm" -rf --one-file-system "$tmp/rm-probe" 2>/dev/null && [ ! -e "$tmp/rm-probe" ]; then rm_one_fs=1; fi
    return 0
}

# Removes a folder tree this run made, never crossing onto another volume where rm can say so
# (macOS rm -x, GNU rm --one-file-system). A removal that fails is reported, never retried.
remove_tree() {
    if [ "$system" = Darwin ]; then
        "$rm" -rf -x "$1"
    elif [ -n "${rm_one_fs:-}" ]; then
        "$rm" -rf --one-file-system "$1"
    else
        "$rm" -rf "$1"
    fi
}

uname_m() {
    if [ -x /usr/bin/uname ]; then /usr/bin/uname -m; else uname -m; fi
}

# Whether $1 is a canonical SemVer version without build metadata, as the release feeds write
# one (crates/cf-host/src/desktop_feed.rs parse_canonical_semver): no "v", no leading zeros.
valid_semver() {
    case "$1" in
        "" | *[!0-9A-Za-z.-]*) return 1 ;;
    esac
    [ "${#1}" -le 128 ] || return 1
    LC_ALL=C "$awk" -v v="$1" 'BEGIN {
        id = "(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
        exit !(v ~ ("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-" id "(\\." id ")*)?$"))
    }'
}

# version order: begin
# Whether the version $1 comes after $2 by SemVer precedence, as scripts/publish-feed.sh key()
# orders them: the numbers first, then a release after any of its prereleases, then the
# prerelease identifiers one by one (numbers by value and below words; words by their bytes),
# a longer list after its own prefix.
newer_than() {
    LC_ALL=C "$awk" -v a="$1" -v b="$2" '
        function numeric(x) { return x ~ /^[0-9]+$/ }
        function field(x, y) {
            if (numeric(x) && numeric(y)) return (x + 0 > y + 0) - (x + 0 < y + 0)
            if (numeric(x)) return -1
            if (numeric(y)) return 1
            return (x > y) - (x < y)
        }
        function order(x, y,    xm, ym, xp, yp, i, n, c, xs, ys) {
            sub(/\+.*/, "", x); sub(/\+.*/, "", y)
            xp = index(x, "-") ? substr(x, index(x, "-") + 1) : ""
            yp = index(y, "-") ? substr(y, index(y, "-") + 1) : ""
            if (index(x, "-")) x = substr(x, 1, index(x, "-") - 1)
            if (index(y, "-")) y = substr(y, 1, index(y, "-") - 1)
            split(x, xm, "."); split(y, ym, ".")
            for (i = 1; i <= 3; i++) { c = field(xm[i] + 0, ym[i] + 0); if (c) return c }
            if (xp == "" && yp == "") return 0
            if (xp == "") return 1
            if (yp == "") return -1
            xs = split(xp, xm, "."); ys = split(yp, ym, ".")
            n = xs < ys ? xs : ys
            for (i = 1; i <= n; i++) { c = field(xm[i], ym[i]); if (c) return c }
            return (xs > ys) - (xs < ys)
        }
        BEGIN { exit !(order(a, b) > 0) }'
}
# version order: end

# os floor: begin
# Whether the OS version $1 is at least the floor $2, as ConsensFlow 4 compares them
# (desktop_feed.rs os_version_meets_floor): one to three dotted parts of one to nine digits,
# missing parts counting as 0. Of $1 only the dotted digits it begins with count (14.6-beta is
# 14.6). Status 0 where it is, 1 where it is not, 2 where $1 cannot be read, 3 where $2 cannot.
os_at_least() {
    LC_ALL=C "$awk" -v have="$1" -v need="$2" '
        function numbers(text, out,    n, i) {
            n = split(text, out, ".")
            if (n == 0) return 0
            for (i = 1; i <= n; i++) if (out[i] !~ /^[0-9]+$/ || length(out[i]) > 9) return 0
            return n
        }
        BEGIN {
            m = numbers(need, want)
            if (m == 0 || m > 3) exit 3
            match(have, /^[0-9.]*/)
            h = numbers(substr(have, 1, RLENGTH), got)
            if (h == 0) exit 2
            n = h > m ? h : m
            for (i = 1; i <= n; i++) {
                a = i <= h ? got[i] + 0 : 0
                b = i <= m ? want[i] + 0 : 0
                if (a != b) exit !(a > b)
            }
            exit 0
        }'
}
# os floor: end

# Writes the helper programs this run uses into its own folder: the JSON reader (awk), and on
# macOS the Ed25519 verifier and the running-app check (osascript's JavaScript), on Linux the
# python3 Ed25519 verifier. Untrusted text is never put into a program: every input reaches
# them as a file path or an already validated argument.
write_programs() {
    "$cat" >"$tmp/json.awk" <<'JSON_AWK'
# A strict JSON (RFC 8259) reader. mode=flat prints one line per value: its path ($ for the
# document, $.key for a member, $[0] for an element), a tab, its type (o object, a array,
# s string, n number, t true, f false, z null, x a string holding a control character), a tab,
# and its text (a string's decoded text; a container's count). mode=raw prints the string at
# the top-level key `want`, byte for byte, and nothing else (status 4 where there is none).
# Anything but one well-formed document, a duplicate key, a key outside [A-Za-z0-9_-] or
# nesting deeper than 32 levels ends it with status 3.
BEGIN {
    RS = sprintf("%c", 1)
    for (i = 1; i < 32; i++) ctl = ctl sprintf("%c", i)
    hexdigits = "0123456789abcdef"
}
{ text = text sep $0; sep = RS }
END {
    n = split(text, ch, "")
    pos = 1
    found = 0
    parse_value("$", 0)
    skip_space()
    if (pos <= n) fail("trailing data")
    if (mode == "raw" && !found) exit 4
    exit 0
}
function fail(why) {
    printf "json: %s at byte %d\n", why, pos > "/dev/stderr"
    exit 3
}
function skip_space(    c) {
    while (pos <= n) {
        c = ch[pos]
        if (c == " " || c == "\t" || c == "\n" || c == "\r") pos++
        else break
    }
}
function emit(path, type, value) {
    if (mode == "flat") printf "%s\t%s\t%s\n", path, type, value
}
function parse_value(path, depth,    c) {
    if (depth > 32) fail("nested too deep")
    skip_space()
    if (pos > n) fail("unexpected end")
    c = ch[pos]
    if (c == "{") parse_object(path, depth)
    else if (c == "[") parse_array(path, depth)
    else if (c == "\"") {
        parse_string()
        if (mode == "raw" && depth == 1 && path == "$." want) { printf "%s", sval; found = 1 }
        if (sbad) emit(path, "x", "")
        else emit(path, "s", sval)
    }
    else if (c == "t") { literal("true"); emit(path, "t", "true") }
    else if (c == "f") { literal("false"); emit(path, "f", "false") }
    else if (c == "n") { literal("null"); emit(path, "z", "null") }
    else parse_number(path)
}
function parse_object(path, depth,    count, key) {
    pos++
    count = 0
    skip_space()
    if (ch[pos] == "}") { pos++; emit(path, "o", 0); return }
    while (1) {
        skip_space()
        if (ch[pos] != "\"") fail("expected a key")
        parse_string()
        key = sval
        if (sbad || key !~ /^[A-Za-z0-9_-]+$/) fail("unsupported key")
        if ((path "." key) in seen) fail("duplicate key " key)
        seen[path "." key] = 1
        skip_space()
        if (ch[pos] != ":") fail("expected ':'")
        pos++
        parse_value(path "." key, depth + 1)
        count++
        skip_space()
        if (ch[pos] == ",") { pos++; continue }
        if (ch[pos] == "}") { pos++; break }
        fail("expected ',' or '}'")
    }
    emit(path, "o", count)
}
function parse_array(path, depth,    count) {
    pos++
    count = 0
    skip_space()
    if (ch[pos] == "]") { pos++; emit(path, "a", 0); return }
    while (1) {
        parse_value(path "[" count "]", depth + 1)
        count++
        skip_space()
        if (ch[pos] == ",") { pos++; continue }
        if (ch[pos] == "]") { pos++; break }
        fail("expected ',' or ']'")
    }
    emit(path, "a", count)
}
function literal(word,    i) {
    for (i = 1; i <= length(word); i++) {
        if (ch[pos] != substr(word, i, 1)) fail("unexpected character")
        pos++
    }
}
function digit(c) {
    return c != "" && index("0123456789", c) > 0
}
function parse_number(path,    start) {
    start = pos
    if (ch[pos] == "-") pos++
    if (ch[pos] == "0") pos++
    else if (digit(ch[pos])) { while (digit(ch[pos])) pos++ }
    else fail("unexpected character")
    if (ch[pos] == ".") {
        pos++
        if (!digit(ch[pos])) fail("bad number")
        while (digit(ch[pos])) pos++
    }
    if (ch[pos] == "e" || ch[pos] == "E") {
        pos++
        if (ch[pos] == "+" || ch[pos] == "-") pos++
        if (!digit(ch[pos])) fail("bad number")
        while (digit(ch[pos])) pos++
    }
    emit(path, "n", substr(text, start, pos - start))
}
function hex4(at,    i, c, d, v) {
    v = 0
    for (i = 0; i < 4; i++) {
        c = tolower(ch[at + i])
        d = c == "" ? 0 : index(hexdigits, c)
        if (d == 0) fail("bad \\u escape")
        v = v * 16 + d - 1
    }
    return v
}
function utf8(cp) {
    if (cp < 128) return sprintf("%c", cp)
    if (cp < 2048) return sprintf("%c%c", 192 + int(cp / 64), 128 + cp % 64)
    if (cp < 65536) return sprintf("%c%c%c", 224 + int(cp / 4096), 128 + int(cp / 64) % 64, 128 + cp % 64)
    return sprintf("%c%c%c%c", 240 + int(cp / 262144), 128 + int(cp / 4096) % 64, 128 + int(cp / 64) % 64, 128 + cp % 64)
}
function parse_string(    out, c, e, start, cp, low) {
    pos++
    out = ""
    sbad = 0
    start = pos
    while (1) {
        if (pos > n) fail("unterminated string")
        c = ch[pos]
        if (c == "\"" || c == "\\") {
            if (pos > start) out = out substr(text, start, pos - start)
            if (c == "\"") { pos++; break }
            e = ch[pos + 1]
            if (e == "\"" || e == "\\" || e == "/") { out = out e; pos += 2 }
            else if (e == "b") { out = out "\b"; sbad = 1; pos += 2 }
            else if (e == "f") { out = out "\f"; sbad = 1; pos += 2 }
            else if (e == "n") { out = out "\n"; sbad = 1; pos += 2 }
            else if (e == "r") { out = out "\r"; sbad = 1; pos += 2 }
            else if (e == "t") { out = out "\t"; sbad = 1; pos += 2 }
            else if (e == "u") {
                cp = hex4(pos + 2)
                pos += 6
                if (cp >= 55296 && cp <= 56319) {
                    if (ch[pos] != "\\" || ch[pos + 1] != "u") fail("unpaired surrogate")
                    low = hex4(pos + 2)
                    if (low < 56320 || low > 57343) fail("unpaired surrogate")
                    pos += 6
                    cp = 65536 + (cp - 55296) * 1024 + (low - 56320)
                } else if (cp >= 56320 && cp <= 57343) fail("unpaired surrogate")
                if (cp == 0) fail("NUL in a string")
                if (cp < 32 || cp == 127) sbad = 1
                out = out utf8(cp)
            }
            else fail("bad escape")
            start = pos
            continue
        }
        if (index(ctl, c)) fail("control character in a string")
        pos++
    }
    if (index(out, "\177")) sbad = 1
    sval = out
}
JSON_AWK

    if [ "$system" = Darwin ]; then
        "$cat" >"$tmp/ed25519.js" <<'ED25519_JS'
// Ed25519 (RFC 8032 5.1.7) signature check, run by macOS's own JavaScript (osascript -l
// JavaScript), because no tool a Mac ships checks Ed25519. run(argv) takes the public key
// (base64, 32 bytes), the signature (base64, 64 bytes) and the path of the message file, and
// answers "ok" or "bad: " and why. Strict: canonical base64, a canonical A and R that decode
// to curve points, S below L, and [S]B = R + [k]A checked by encoding (cofactorless).
ObjC.import("Foundation");

const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const MASK64 = (1n << 64n) - 1n;

function mod(a, m) {
  const r = a % m;
  return r < 0n ? r + m : r;
}

function power(base, exponent, m) {
  let result = 1n;
  let b = mod(base, m);
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function inverse(a) {
  return power(a, P - 2n, P);
}

const D = mod(-121665n * inverse(121666n), P);
const SQRT_M1 = power(2n, (P - 1n) / 4n, P);

function bytesToNumber(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

function numberToBytes(n, length) {
  const out = new Uint8Array(length);
  let v = n;
  for (let i = 0; i < length; i++) {
    out[i] = Number(v & 255n);
    v >>= 8n;
  }
  return out;
}

// Points in extended coordinates (X, Y, Z, T): x = X/Z, y = Y/Z, x*y = T/Z.
function add(p, q) {
  const a = mod((p[1] - p[0]) * (q[1] - q[0]), P);
  const b = mod((p[1] + p[0]) * (q[1] + q[0]), P);
  const c = mod(2n * D * p[3] * q[3], P);
  const d = mod(2n * p[2] * q[2], P);
  const e = b - a;
  const f = d - c;
  const g = d + c;
  const h = b + a;
  return [mod(e * f, P), mod(g * h, P), mod(f * g, P), mod(e * h, P)];
}

function multiply(scalar, point) {
  let result = [0n, 1n, 1n, 0n];
  let p = point;
  let s = scalar;
  while (s > 0n) {
    if (s & 1n) result = add(result, p);
    p = add(p, p);
    s >>= 1n;
  }
  return result;
}

function negate(p) {
  return [mod(-p[0], P), p[1], p[2], mod(-p[3], P)];
}

function encode(p) {
  const zi = inverse(p[2]);
  const x = mod(p[0] * zi, P);
  const y = mod(p[1] * zi, P);
  return numberToBytes(y | ((x & 1n) << 255n), 32);
}

// RFC 8032 5.1.3; a point not on the curve, or not in canonical form, is null.
function decode(bytes) {
  const n = bytesToNumber(bytes);
  const sign = n >> 255n;
  const y = n & ((1n << 255n) - 1n);
  if (y >= P) return null;
  const u = mod(y * y - 1n, P);
  const v = mod(D * y * y + 1n, P);
  const x2 = mod(u * inverse(v), P);
  let x = power(x2, (P + 3n) / 8n, P);
  if (mod(x * x - x2, P) !== 0n) x = mod(x * SQRT_M1, P);
  if (mod(x * x - x2, P) !== 0n) return null;
  if (x === 0n && sign === 1n) return null;
  if ((x & 1n) !== sign) x = P - x;
  return [x, y, 1n, mod(x * y, P)];
}

const BASE = decode(numberToBytes(mod(4n * inverse(5n), P), 32));

const SHA512_K = [
  "428a2f98d728ae22", "7137449123ef65cd", "b5c0fbcfec4d3b2f", "e9b5dba58189dbbc",
  "3956c25bf348b538", "59f111f1b605d019", "923f82a4af194f9b", "ab1c5ed5da6d8118",
  "d807aa98a3030242", "12835b0145706fbe", "243185be4ee4b28c", "550c7dc3d5ffb4e2",
  "72be5d74f27b896f", "80deb1fe3b1696b1", "9bdc06a725c71235", "c19bf174cf692694",
  "e49b69c19ef14ad2", "efbe4786384f25e3", "0fc19dc68b8cd5b5", "240ca1cc77ac9c65",
  "2de92c6f592b0275", "4a7484aa6ea6e483", "5cb0a9dcbd41fbd4", "76f988da831153b5",
  "983e5152ee66dfab", "a831c66d2db43210", "b00327c898fb213f", "bf597fc7beef0ee4",
  "c6e00bf33da88fc2", "d5a79147930aa725", "06ca6351e003826f", "142929670a0e6e70",
  "27b70a8546d22ffc", "2e1b21385c26c926", "4d2c6dfc5ac42aed", "53380d139d95b3df",
  "650a73548baf63de", "766a0abb3c77b2a8", "81c2c92e47edaee6", "92722c851482353b",
  "a2bfe8a14cf10364", "a81a664bbc423001", "c24b8b70d0f89791", "c76c51a30654be30",
  "d192e819d6ef5218", "d69906245565a910", "f40e35855771202a", "106aa07032bbd1b8",
  "19a4c116b8d2d0c8", "1e376c085141ab53", "2748774cdf8eeb99", "34b0bcb5e19b48a8",
  "391c0cb3c5c95a63", "4ed8aa4ae3418acb", "5b9cca4f7763e373", "682e6ff3d6b2b8a3",
  "748f82ee5defb2fc", "78a5636f43172f60", "84c87814a1f0ab72", "8cc702081a6439ec",
  "90befffa23631e28", "a4506cebde82bde9", "bef9a3f7b2c67915", "c67178f2e372532b",
  "ca273eceea26619c", "d186b8c721c0c207", "eada7dd6cde0eb1e", "f57d4f7fee6ed178",
  "06f067aa72176fba", "0a637dc5a2c898a6", "113f9804bef90dae", "1b710b35131c471b",
  "28db77f523047d84", "32caab7b40c72493", "3c9ebe0a15c9bebc", "431d67c49c100d4c",
  "4cc5d4becb3e42b6", "597f299cfc657e2a", "5fcb6fab3ad6faec", "6c44198c4a475817",
].map((hex) => BigInt(`0x${hex}`));

function rotr(x, n) {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

function sha512(bytes) {
  const h = [
    0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
    0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
  ];
  const padded = new Uint8Array(Math.ceil((bytes.length + 17) / 128) * 128);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const bits = BigInt(bytes.length) * 8n;
  for (let i = 0; i < 16; i++) {
    padded[padded.length - 1 - i] = Number((bits >> BigInt(8 * i)) & 255n);
  }
  const w = new Array(80);
  for (let block = 0; block < padded.length; block += 128) {
    for (let t = 0; t < 16; t++) {
      let word = 0n;
      for (let i = 0; i < 8; i++) word = (word << 8n) | BigInt(padded[block + t * 8 + i]);
      w[t] = word;
    }
    for (let t = 16; t < 80; t++) {
      const s0 = rotr(w[t - 15], 1n) ^ rotr(w[t - 15], 8n) ^ (w[t - 15] >> 7n);
      const s1 = rotr(w[t - 2], 19n) ^ rotr(w[t - 2], 61n) ^ (w[t - 2] >> 6n);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) & MASK64;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let t = 0; t < 80; t++) {
      const S1 = rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n);
      const ch = (e & f) ^ (~e & MASK64 & g);
      const t1 = (hh + S1 + ch + SHA512_K[t] + w[t]) & MASK64;
      const S0 = rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & MASK64;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) & MASK64;
    }
    const next = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = (h[i] + next[i]) & MASK64;
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) out[i * 8 + j] = Number((h[i] >> BigInt(56 - 8 * j)) & 255n);
  }
  return out;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function equal(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// RFC 8032 5.1.7: the 64-byte `signature` of `message` by the 32-byte public `key`.
function ed25519Verify(key, message, signature) {
  if (key.length !== 32 || signature.length !== 64) return "wrong key or signature length";
  const a = decode(key);
  if (a === null) return "the public key is not a canonical curve point";
  const r = signature.subarray(0, 32);
  if (decode(r) === null) return "R is not a canonical curve point";
  const s = bytesToNumber(signature.subarray(32));
  if (s >= L) return "S is not below L";
  const k = mod(bytesToNumber(sha512(concat([r, key, message]))), L);
  const expected = encode(add(multiply(s, BASE), negate(multiply(k, a))));
  return equal(expected, r) ? null : "the signature does not match";
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Strict base64: padded, no other character, and the encoding of what it decodes to (no stray
// bits), or null.
function fromBase64(text) {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let at = 0;
  for (let i = 0; i < text.length; i += 4) {
    const n = [0, 1, 2, 3].reduce(
      (acc, j) => acc * 64 + (text[i + j] === "=" ? 0 : BASE64.indexOf(text[i + j])),
      0,
    );
    for (const byte of [(n >> 16) & 255, (n >> 8) & 255, n & 255]) {
      if (at < out.length) out[at++] = byte;
    }
  }
  return toBase64(out) === text ? out : null;
}

function toBase64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    text += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63];
    text += i + 1 < bytes.length ? BASE64[(n >> 6) & 63] : "=";
    text += i + 2 < bytes.length ? BASE64[n & 63] : "=";
  }
  return text;
}

// The bytes of the file at `path`, read through Latin-1 so that every byte is one character.
function readFile(path) {
  const data = $.NSData.dataWithContentsOfFile(path);
  if (data.isNil()) return null;
  const text = $.NSString.alloc.initWithDataEncoding(data, $.NSISOLatin1StringEncoding).js;
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

function run(argv) {
  try {
    if (argv.length !== 3) return "bad: the check takes a key, a signature and a message file";
    const key = fromBase64(argv[0]);
    const signature = fromBase64(argv[1]);
    if (key === null || signature === null) return "bad: the key or signature is not strict base64";
    const message = readFile(argv[2]);
    if (message === null) return "bad: the message file cannot be read";
    const problem = ed25519Verify(key, message, signature);
    return problem === null ? "ok" : `bad: ${problem}`;
  } catch (error) {
    return `bad: ${error}`;
  }
}
ED25519_JS

        "$cat" >"$tmp/rename.js" <<'RENAME_JS'
// renamex_np(2), the one-step rename ConsensFlow 4's own updater swaps apps with
// (apps/desktop/src/updates/macos_install.rs): argv is from, to, and the flags, 2 (RENAME_SWAP:
// the two existing paths trade places) or 4 (RENAME_EXCL: from moves to `to` only where nothing
// is there). Both paths on the same volume. Answers "ok" or "failed".
ObjC.import("stdlib");
function run(argv) {
  if (argv.length !== 3) return "failed: from, to and flags";
  const flags = Number(argv[2]);
  if (flags !== 2 && flags !== 4) return "failed: flags";
  ObjC.bindFunction("renamex_np", ["int", ["string", "string", "unsigned int"]]);
  return $.renamex_np(argv[0], argv[1], flags) === 0 ? "ok" : "failed";
}
RENAME_JS

        "$cat" >"$tmp/running.js" <<'RUNNING_JS'
// How many running applications with the bundle identifier argv[0] run from the bundle at
// argv[1], told by device and inode (never by spelling), as the system lists them
// (NSWorkspace.runningApplications). Nothing is asked to quit.
ObjC.import("AppKit");
ObjC.import("Foundation");
function run(argv) {
  const manager = $.NSFileManager.defaultManager;
  const identity = (path) => {
    const attributes = manager.attributesOfItemAtPathError(path, $());
    if (attributes.isNil()) return "";
    return attributes.objectForKey("NSFileSystemNumber").js + ":" + attributes.objectForKey("NSFileSystemFileNumber").js;
  };
  const folder = identity(argv[1]);
  if (folder === "") return "0";
  const list = $.NSWorkspace.sharedWorkspace.runningApplications;
  let found = 0;
  for (let i = 0; i < list.count; i++) {
    const app = list.objectAtIndex(i);
    if (app.bundleIdentifier.isNil() || app.bundleURL.isNil()) continue;
    if (app.bundleIdentifier.js === argv[0] && identity(app.bundleURL.path.js) === folder) found++;
  }
  return String(found);
}
RUNNING_JS
    else
        "$cat" >"$tmp/ed25519.py" <<'ED25519_PY'
# Ed25519 (RFC 8032 5.1.7) signature check in plain python3 (standard library only), for Linux
# machines whose openssl cannot check Ed25519. argv: the public key (base64, 32 bytes), the
# signature (base64, 64 bytes) and the path of the message file. Prints "ok" or "bad: " and why.
# Strict: canonical base64, a canonical A and R that decode to curve points, S below L, and
# [S]B = R + [k]A checked by encoding (cofactorless).
import base64
import binascii
import hashlib
import re
import sys

P = 2 ** 255 - 19
L = 2 ** 252 + 27742317777372353535851937790883648493
D = (-121665 * pow(121666, P - 2, P)) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)


def add(p, q):
    a = (p[1] - p[0]) * (q[1] - q[0]) % P
    b = (p[1] + p[0]) * (q[1] + q[0]) % P
    c = 2 * D * p[3] * q[3] % P
    d = 2 * p[2] * q[2] % P
    e, f, g, h = b - a, d - c, d + c, b + a
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def multiply(s, p):
    result = (0, 1, 1, 0)
    while s > 0:
        if s & 1:
            result = add(result, p)
        p = add(p, p)
        s >>= 1
    return result


def encode(p):
    zi = pow(p[2], P - 2, P)
    x = p[0] * zi % P
    y = p[1] * zi % P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def decode(data):
    n = int.from_bytes(data, "little")
    sign = n >> 255
    y = n & ((1 << 255) - 1)
    if y >= P:
        return None
    u = (y * y - 1) % P
    v = (D * y * y + 1) % P
    x2 = u * pow(v, P - 2, P) % P
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P != 0:
        x = x * SQRT_M1 % P
    if (x * x - x2) % P != 0:
        return None
    if x == 0 and sign == 1:
        return None
    if (x & 1) != sign:
        x = P - x
    return (x, y, 1, x * y % P)


BASE = decode((4 * pow(5, P - 2, P) % P).to_bytes(32, "little"))


def strict_base64(text, length):
    if len(text) % 4 != 0 or not re.match(r"\A[A-Za-z0-9+/]*={0,2}\Z", text):
        return None
    try:
        data = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        return None
    if base64.b64encode(data).decode("ascii") != text or len(data) != length:
        return None
    return data


def verify(key, message, signature):
    a = decode(key)
    if a is None:
        return "the public key is not a canonical curve point"
    r = signature[:32]
    if decode(r) is None:
        return "R is not a canonical curve point"
    s = int.from_bytes(signature[32:], "little")
    if s >= L:
        return "S is not below L"
    k = int.from_bytes(hashlib.sha512(r + key + message).digest(), "little") % L
    a_negated = ((P - a[0]) % P, a[1], a[2], (P - a[3]) % P)
    expected = encode(add(multiply(s, BASE), multiply(k, a_negated)))
    return None if expected == r else "the signature does not match"


def main(argv):
    if len(argv) != 3:
        return "bad: the check takes a key, a signature and a message file"
    key = strict_base64(argv[0], 32)
    signature = strict_base64(argv[1], 64)
    if key is None or signature is None:
        return "bad: the key or signature is not strict base64"
    try:
        with open(argv[2], "rb") as handle:
            message = handle.read()
    except OSError as error:
        return "bad: the message file cannot be read: %s" % error
    problem = verify(key, message, signature)
    return "ok" if problem is None else "bad: " + problem


print(main(sys.argv[1:]))
ED25519_PY
    fi
}

# Whether $1 is the strict base64 of 64 bytes (an Ed25519 signature): 86 characters, the last
# of which carries no stray bits, and "==".
signature_text_ok() {
    case "$1" in
        "" | *[!A-Za-z0-9+/=]*) return 1 ;;
    esac
    LC_ALL=C "$awk" -v s="$1" 'BEGIN { exit !(length(s) == 88 && s ~ /^[A-Za-z0-9+\/]+[AQgw]==$/) }'
}

# Whether S, the second half of the 64-byte signature file $1 (little-endian), is below the
# group order L. openssl does not promise to check this everywhere, so it is checked here.
s_below_l() {
    hex=$("$od" -An -tx1 -v -j 32 -N 32 "$1" | "$tr" -d ' \n')
    LC_ALL=C "$awk" -v h="$hex" 'BEGIN {
        if (length(h) != 64 || h !~ /^[0-9a-f]+$/) exit 1
        big = ""
        for (i = 63; i >= 1; i -= 2) big = big substr(h, i, 2)
        exit !(big < "1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed")
    }'
}

# Linux: openssl's Ed25519 check over raw input (openssl >= 1.1.1), with the key wrapped as an
# SPKI DER (302a300506032b6570032100 followed by the raw key).
openssl_verify() {
    printf '\060\052\060\005\006\003\053\145\160\003\041\000' >"$tmp/key.der"
    printf '%s' "$1" | openssl base64 -d -A >>"$tmp/key.der" 2>/dev/null || return 1
    printf '%s' "$2" | openssl base64 -d -A >"$tmp/signature.bin" 2>/dev/null || return 1
    [ "$(size_of "$tmp/key.der")" = 44 ] && [ "$(size_of "$tmp/signature.bin")" = 64 ] || return 1
    s_below_l "$tmp/signature.bin" || return 1
    said=$(openssl pkeyutl -verify -pubin -inkey "$tmp/key.der" -keyform DER -rawin \
        -in "$3" -sigfile "$tmp/signature.bin" 2>&1) || return 1
    case "$said" in
        *"Signature Verified Successfully"*) return 0 ;;
    esac
    return 1
}

# Whether the Ed25519 signature $2 (base64) of the file $3 holds under the public key $1 (base64).
ed25519_verify() {
    signature_text_ok "$2" || return 1
    case "$verifier" in
        jxa)
            said=$("$osascript" -l JavaScript "$tmp/ed25519.js" "$1" "$2" "$3" 2>&1 </dev/null) || return 1
            [ "$said" = ok ]
            ;;
        python)
            said=$("$python3" -I "$tmp/ed25519.py" "$1" "$2" "$3" 2>&1 </dev/null) || return 1
            [ "$said" = ok ]
            ;;
        openssl) openssl_verify "$1" "$2" "$3" ;;
        *) return 1 ;;
    esac
}

# Checks the chosen verifier on RFC 8032 test 2 (the message "r": it must accept it) and on the
# same signature over another message (it must refuse it) before it is trusted with a release.
# (Test 1's empty message is not used: openssl 3.5's pkeyutl -rawin cannot read an empty file.)
verifier_works() {
    printf 'r' >"$tmp/selftest-message"
    printf 's' >"$tmp/selftest-other"
    selftest_key='PUAXw+hDiVqStwqnTRt+vJyYLM8uxJaMwM1V8Sr0Zgw='
    selftest_sig='kqAJqfDUyrhyDoILX2QlQKKye1QWUD+Ps3YiI+vbadoIWsHkPhWZbkWPNhPQ8R2MOHsurrQwKu6wDSkWErsMAA=='
    ed25519_verify "$selftest_key" "$selftest_sig" "$tmp/selftest-message" || return 1
    if ed25519_verify "$selftest_key" "$selftest_sig" "$tmp/selftest-other"; then return 1; fi
    return 0
}

# macOS: osascript's JavaScript. Linux: openssl if it checks Ed25519, else python3; neither: refuse.
select_verifier() {
    if [ "$system" = Darwin ]; then
        verifier=jxa
        verifier_works || refuse "this Mac's JavaScript (osascript) could not run the Ed25519 check; macOS 11 or later is needed."
        return 0
    fi
    if command -v openssl >/dev/null 2>&1; then
        verifier=openssl
        verifier_works && return 0
    fi
    if command -v python3 >/dev/null 2>&1; then
        python3=python3
        verifier=python
        verifier_works && return 0
    fi
    verifier=none
    refuse "this machine can check Ed25519 signatures neither with openssl (1.1.1 or later) nor with python3, and nothing is installed unverified. Install one of them, or add this machine from the ConsensFlow 4 desktop app (Remote Machines), which installs the host over SSH."
}

# Downloads $1 into $2, at most $3 bytes, over HTTPS only ($4: an optional Accept header).
# Status 0 on 200, 44 on 404, 1 on anything else.
download() {
    if [ "$system" != Darwin ] && ! command -v curl >/dev/null 2>&1; then
        refuse "this machine has no curl, which the install needs to download ConsensFlow 4."
    fi
    if [ -n "${4:-}" ]; then
        code=$("$curl" --proto '=https' --proto-redir '=https' --tlsv1.2 -sS -L --retry 3 --connect-timeout 20 \
            --max-filesize "$3" -H "Accept: $4" -o "$2" -w '%{http_code}' "$1" 2>"$tmp/curl.err") || return 1
    else
        code=$("$curl" --proto '=https' --proto-redir '=https' --tlsv1.2 -sS -L --retry 3 --connect-timeout 20 \
            --max-filesize "$3" -o "$2" -w '%{http_code}' "$1" 2>"$tmp/curl.err") || return 1
    fi
    case "$code" in
        200) return 0 ;;
        404) return 44 ;;
    esac
    return 1
}

# Copies the offline mirror's file $1 (CONSENSFLOW4_INSTALL_SOURCE) into $2. Status 44 where
# there is none.
from_source() {
    [ -f "$source_dir/$1" ] || return 44
    "$cat" "$source_dir/$1" >"$2"
}

# Fetches the channel $1's current feed into $2: status 0, or 44 where the channel has none.
fetch_feed() {
    if [ -n "$source_dir" ]; then
        if from_source "feeds/$1.json" "$2"; then return 0; else return $?; fi
    fi
    if download "$feeds_url/$1.json" "$2" 1048576; then return 0; else status=$?; fi
    [ "$status" = 44 ] && return 44
    refuse "could not download the $1 release feed ($feeds_url/$1.json): $("$cat" "$tmp/curl.err" 2>/dev/null)"
}

# The JSON reader. json_flat prints the flat listing of the file $1; json_raw the string at
# its top-level key $2, byte for byte.
json_flat() {
    LC_ALL=C "$awk" -v mode=flat -f "$tmp/json.awk" "$1"
}

json_raw() {
    LC_ALL=C "$awk" -v mode=raw -v want="$2" -f "$tmp/json.awk" "$1"
}

# The text of the value at path $2 of the flat listing $1, where it has the type $3; nothing
# where it has not. Always status 0, so `$(...)` never stops the script on its own.
jget() {
    LC_ALL=C "$awk" -F '\t' -v p="$2" -v t="$3" '$1 == p { if ($2 == t) print $3; exit }' "$1" || :
}

# Whether the flat listing $1 has any value at path $2.
jhas() {
    LC_ALL=C "$awk" -F '\t' -v p="$2" '$1 == p { found = 1; exit } END { exit !found }' "$1"
}

# Checks a signed feed payload ($1, its exact bytes) for the channel $2, as ConsensFlow 4's
# own updater does once the signature holds: schema 1, kind cf4-desktop-feed, the channel, no
# movedTo, a canonical version the channel admits, a readable macOS floor, and targets.
# Sets feed_version, feed_min_macos and feed_flat.
check_feed_payload() {
    feed_flat="$tmp/payload.flat"
    json_flat "$1" >"$feed_flat" 2>"$tmp/json.err" || refuse "the signed $2 feed's payload is not well-formed JSON: $("$cat" "$tmp/json.err")"
    [ -n "$(jget "$feed_flat" '$' o)" ] || refuse "the signed $2 feed's payload is not a JSON object."
    [ "$(jget "$feed_flat" '$.schema' n)" = 1 ] || refuse "the $2 feed has an unsupported schema (expected 1)."
    [ "$(jget "$feed_flat" '$.kind' s)" = cf4-desktop-feed ] || refuse "the $2 feed is not a ConsensFlow 4 desktop feed (kind cf4-desktop-feed)."
    said=$(jget "$feed_flat" '$.channel' s)
    [ "$said" = "$2" ] || refuse "the feed fetched as the $2 channel is signed for the '${said:-?}' channel."
    if jhas "$feed_flat" '$.movedTo'; then
        moved=$(jget "$feed_flat" '$.movedTo' s)
        refuse "the $2 channel has moved${moved:+ to $moved}. See $releases_page"
    fi
    feed_version=$(jget "$feed_flat" '$.version' s)
    valid_semver "$feed_version" || refuse "the $2 feed names no valid version."
    case "$feed_version" in
        *-*)
            pre=${feed_version#*-}
            [ "$2" = alpha ] && [ "${pre%%.*}" = alpha ] ||
                refuse "the $2 channel may not carry the prerelease $feed_version."
            ;;
    esac
    feed_min_macos=$(jget "$feed_flat" '$.minimumSystem.macos' s)
    if os_at_least 0 "$feed_min_macos"; then :; else
        [ $? != 3 ] || refuse "the $2 feed's macOS floor '$feed_min_macos' cannot be read."
    fi
    [ -n "$(jget "$feed_flat" '$.targets' o)" ] || refuse "the $2 feed lists no targets."
}

# Verifies the feed document $1 for the channel $2 ($3 says where it came from): envelope 1, a
# keyId of k1 or k2, and that key's Ed25519 signature over "cf4-desktop-feed-v1\n" followed by
# the exact payload; then the payload itself (check_feed_payload).
verify_feed() {
    size=$(size_of "$1")
    [ "$size" -gt 0 ] && [ "$size" -le 1048576 ] || refuse "the $2 feed from $3 is empty or larger than 1 MiB."
    envelope_flat="$tmp/envelope.flat"
    json_flat "$1" >"$envelope_flat" 2>"$tmp/json.err" || refuse "the $2 feed from $3 is not well-formed JSON: $("$cat" "$tmp/json.err")"
    [ -n "$(jget "$envelope_flat" '$' o)" ] || refuse "the $2 feed from $3 is not a JSON object."
    [ "$(jget "$envelope_flat" '$.envelope' n)" = 1 ] || refuse "the $2 feed from $3 has an unsupported envelope (expected 1)."
    key_id=$(jget "$envelope_flat" '$.keyId' s)
    key=$(trusted_key "$key_id") || refuse "the $2 feed from $3 is signed by an unknown key '$key_id' (trusted: k1, k2)."
    signature=$(jget "$envelope_flat" '$.signature' s)
    signature_text_ok "$signature" || refuse "the $2 feed from $3 carries no well-formed Ed25519 signature."
    json_raw "$1" payload >"$tmp/payload.json" 2>"$tmp/json.err" || refuse "the $2 feed from $3 has no payload text."
    {
        printf 'cf4-desktop-feed-v1\n'
        "$cat" "$tmp/payload.json"
    } >"$tmp/feed.message"
    ed25519_verify "$key" "$signature" "$tmp/feed.message" ||
        refuse "the $2 feed from $3 does not carry a valid Ed25519 signature by ConsensFlow 4's release key $key_id; nothing from it was used."
    check_feed_payload "$tmp/payload.json" "$2"
    feed_key_id=$key_id
}

# Where the channel $1's current feed comes from, in words.
feed_where() {
    if [ -n "$source_dir" ]; then echo "$source_dir/feeds/$1.json"; else echo "$feeds_url/$1.json"; fi
}

# The latest release: stable, or alpha (said so) while there is no stable feed; --alpha forces alpha.
resolve_latest() {
    for channel in $channels; do
        if fetch_feed "$channel" "$tmp/feed.json"; then
            verify_feed "$tmp/feed.json" "$channel" "$(feed_where "$channel")"
            feed_channel=$channel
            return 0
        fi
        if [ "$channel" = stable ]; then
            say "there is no stable ConsensFlow 4 release yet (stable.json: 404); using the alpha channel."
        fi
    done
    refuse "no ConsensFlow 4 release feed was found. See $releases_page"
}

# The release --version names: the channel's current feed if it is that version, else the
# feed history (each candidate verified the same way), newest first.
resolve_version() {
    for channel in $channels; do
        if fetch_feed "$channel" "$tmp/feed.json"; then
            verify_feed "$tmp/feed.json" "$channel" "$(feed_where "$channel")"
            if [ "$feed_version" = "$opt_version" ]; then
                feed_channel=$channel
                return 0
            fi
        elif [ "$channel" = stable ]; then
            say "there is no stable ConsensFlow 4 release yet (stable.json: 404); looking in the alpha channel."
            continue
        fi
        if find_in_history "$channel"; then
            feed_channel=$channel
            return 0
        fi
    done
    refuse "ConsensFlow 4 $opt_version is not in the signed release feed history. See $releases_page"
}

# Looks through the channel $1's feed history for --version: status 0 with that feed verified.
find_in_history() {
    if [ -n "$source_dir" ]; then
        from_source "feeds/history/$1-$opt_version.json" "$tmp/feed.json" || return 1
        verify_feed "$tmp/feed.json" "$1" "$source_dir/feeds/history/$1-$opt_version.json"
        [ "$feed_version" = "$opt_version" ] || refuse "the history feed for $opt_version names $feed_version."
        return 0
    fi
    list="$history_api?sha=feeds&path=$1.json&per_page=100"
    if download "$list" "$tmp/history.json" 8388608 application/vnd.github+json; then :; else
        refuse "could not list the $1 feed history ($list): $("$cat" "$tmp/curl.err" 2>/dev/null)"
    fi
    json_flat "$tmp/history.json" >"$tmp/history.flat" 2>"$tmp/json.err" ||
        refuse "the $1 feed history from $list is not well-formed JSON."
    [ -n "$(jget "$tmp/history.flat" '$' a)" ] || refuse "the $1 feed history from $list is not a list."
    LC_ALL=C "$awk" -F '\t' '$1 ~ /^\$\[[0-9]+\]\.sha$/ && $2 == "s" { print $3 }' "$tmp/history.flat" >"$tmp/history.shas"
    while IFS= read -r sha; do
        case "$sha" in
            *[!0-9a-f]*) refuse "the $1 feed history lists a commit '$sha' that is no commit id." ;;
        esac
        [ "${#sha}" = 40 ] || refuse "the $1 feed history lists a commit '$sha' that is no commit id."
        url="$raw_url/$sha/$1.json"
        if download "$url" "$tmp/feed.json" 1048576; then :; else
            refuse "could not download $url: $("$cat" "$tmp/curl.err" 2>/dev/null)"
        fi
        verify_feed "$tmp/feed.json" "$1" "$url"
        [ "$feed_version" = "$opt_version" ] && return 0
        # The history only ever goes back in version: once past the one asked for, it is not there.
        newer_than "$opt_version" "$feed_version" && return 1
    done <"$tmp/history.shas"
    return 1
}

# Checks the feed's target $1 of kind $2, whose file must end in $3: an HTTPS URL under
# ConsensFlow 4's GitHub release for this version naming one plain file that carries the
# version (desktop_feed.rs validate_release_download_url), a SHA-256 and a size.
# Sets target_url, target_file, target_sha256 and target_size.
check_target() {
    [ -n "$(jget "$feed_flat" "\$.targets.$1" o)" ] || refuse "ConsensFlow 4 $feed_version has no $1 build in the feed."
    [ "$(jget "$feed_flat" "\$.targets.$1.kind" s)" = "$2" ] || refuse "the feed's $1 target is not a $2."
    target_url=$(jget "$feed_flat" "\$.targets.$1.url" s)
    target_sha256=$(jget "$feed_flat" "\$.targets.$1.sha256" s)
    target_size=$(jget "$feed_flat" "\$.targets.$1.size" n)
    prefix="$download_prefix/v$feed_version/"
    case "$target_url" in
        "$prefix"*) target_file=${target_url#"$prefix"} ;;
        *) refuse "the feed's $1 URL is not under $prefix: $target_url" ;;
    esac
    case "$target_file" in
        "" | . | .. | *[!A-Za-z0-9._-]*) refuse "the feed's $1 URL does not name one plain file: $target_url" ;;
        *"$feed_version"*"$3") ;;
        *) refuse "the feed's $1 file '$target_file' does not carry the version $feed_version and end in $3." ;;
    esac
    case "$target_sha256" in
        *[!0-9a-f]*) refuse "the feed's $1 SHA-256 is not 64 lowercase hex digits." ;;
    esac
    [ "${#target_sha256}" = 64 ] || refuse "the feed's $1 SHA-256 is not 64 lowercase hex digits."
    case "$target_size" in
        "" | 0* | *[!0-9]*) refuse "the feed's $1 size is not a positive whole number." ;;
    esac
    [ "${#target_size}" -le 10 ] && [ "$target_size" -le 1073741824 ] || refuse "the feed's $1 size is too large."
}

# archive check: begin
# Why the .tar.gz $2 must not be unpacked, or nothing where it may: every entry must be a
# folder or a regular file (no symlink, hardlink, device, FIFO or socket) at a safe relative
# path (no absolute path, no "." or ".." segment, no empty segment, no backslash, no control
# character), and with $1 = app, under "ConsensFlow 4.app/". Read from tar's own listing (names
# with -t, types with -tv, which must agree line by line) before anything is unpacked.
archive_problem() {
    "$tar" -tzf "$2" >"$tmp/archive.names" 2>"$tmp/archive.err" || { echo "the archive cannot be read"; return 0; }
    "$tar" -tzvf "$2" >"$tmp/archive.long" 2>"$tmp/archive.err" || { echo "the archive cannot be read"; return 0; }
    LC_ALL=C "$awk" -v kind="$1" -v root="$app_name/" '
        BEGIN { for (i = 1; i < 32; i++) ctl = ctl sprintf("%c", i); ctl = ctl sprintf("%c", 127) }
        FILENAME == ARGV[1] { name[FNR] = $0; names = FNR; next }
        { line[FNR] = $0; lines = FNR }
        END {
            if (names == 0) { print "the archive is empty"; exit }
            if (lines != names) { print "the archive listing is inconsistent"; exit }
            for (i = 1; i <= names; i++) {
                n = name[i]; l = line[i]; type = substr(l, 1, 1)
                if (type != "-" && type != "d") { print "the archive holds a link or special file: " n; exit }
                if (n == "") { print "the archive holds an entry without a name"; exit }
                if (length(l) <= length(n) || substr(l, length(l) - length(n) + 1) != n || substr(l, length(l) - length(n), 1) != " ") {
                    print "the archive listing does not match its entry " n; exit
                }
                for (j = 1; j <= length(n); j++) if (index(ctl, substr(n, j, 1))) { print "the archive holds a name with a control character"; exit }
                if (index(n, "\\")) { print "the archive holds a name with a backslash: " n; exit }
                if (substr(n, 1, 1) == "/") { print "the archive holds an absolute path: " n; exit }
                p = n
                if (substr(p, 1, 2) == "./") p = substr(p, 3)
                if (p == "") { if (type == "d") continue; print "the archive holds a file without a name"; exit }
                if (substr(p, length(p), 1) == "/") {
                    if (type != "d") { print "the archive holds a file named like a folder: " n; exit }
                    p = substr(p, 1, length(p) - 1)
                }
                count = split(p, part, "/")
                for (j = 1; j <= count; j++) {
                    if (part[j] == "..") { print "the archive holds a path that leaves its folder: " n; exit }
                    if (part[j] == "" || part[j] == ".") { print "the archive holds a path that is not plain: " n; exit }
                }
                if (kind == "app" && (p "/") != root && index(p "/", root) != 1) { print "the archive holds an entry outside " root ": " n; exit }
            }
        }' "$tmp/archive.names" "$tmp/archive.long"
}

# Why the folder $1, just unpacked, must not be used, or nothing: it must hold only folders
# and regular files (checked again after unpacking, whatever tar did).
unpacked_problem() {
    odd=$("$find" "$1" \( -type l -o \( ! -type f ! -type d \) \) -print 2>/dev/null | "$head" -n 1)
    [ -z "$odd" ] || echo "the unpacked archive holds a link or special file: $odd"
}
# archive check: end

# Downloads the release file $1 (from the URL $2; the mirror's assets/<file> offline) into $3,
# at most $4 bytes.
fetch_release_file() {
    if [ -n "$source_dir" ]; then
        from_source "assets/$1" "$3" || refuse "the offline source has no assets/$1."
        return 0
    fi
    if download "$2" "$3" "$4"; then return 0; else status=$?; fi
    [ "$status" = 44 ] && refuse "$2 does not exist (404). See $releases_page"
    refuse "could not download $2: $("$cat" "$tmp/curl.err" 2>/dev/null)"
}

# The value of the key $2 in the Info.plist $1, or nothing.
plist_value() {
    "$plistbuddy" -c "Print :$2" "$1" 2>/dev/null || :
}

# The version the app at $1 says: CF4ReleaseVersion, else CFBundleShortVersionString.
installed_app_version() {
    v=$(plist_value "$1/Contents/Info.plist" CF4ReleaseVersion)
    [ -n "$v" ] || v=$(plist_value "$1/Contents/Info.plist" CFBundleShortVersionString)
    printf '%s' "$v"
}

# This Mac's macOS version. Test seam, honored only with an offline source: CONSENSFLOW4_TEST_OS_VERSION
# can only lower the version the floors are checked against, never raise it.
mac_os_version() {
    v=$("$sw_vers" -productVersion 2>/dev/null || :)
    if [ -n "$source_dir" ] && [ -n "${CONSENSFLOW4_TEST_OS_VERSION:-}" ]; then
        if os_at_least "$v" "$CONSENSFLOW4_TEST_OS_VERSION"; then v=$CONSENSFLOW4_TEST_OS_VERSION; fi
    fi
    printf '%s' "$v"
}

# Refuses unless this Mac's macOS ($1) meets the floor $2 that $3 declares.
hold_to_floor() {
    if os_at_least "$1" "$2"; then return 0; else status=$?; fi
    case "$status" in
        1) refuse "ConsensFlow 4 $feed_version needs macOS $2 or later ($3). This Mac has macOS $1." ;;
        2) refuse "ConsensFlow 4 $feed_version needs macOS $2 or later ($3), and this Mac's version could not be read ('$1')." ;;
    esac
    refuse "the macOS floor '$2' in $3 cannot be read."
}

# How many ConsensFlow 4 apps run from the bundle $1. Test seam, honored only with an offline
# source: CONSENSFLOW4_TEST_RUNNING=1 can only add a running copy, never hide one.
running_apps() {
    if [ -n "$source_dir" ] && [ "${CONSENSFLOW4_TEST_RUNNING:-}" = 1 ]; then
        echo 1
        return 0
    fi
    "$osascript" -l JavaScript "$tmp/running.js" "$bundle_id" "$1" 2>/dev/null </dev/null || echo unknown
}

refuse_if_running() {
    count=$(running_apps "$1")
    case "$count" in
        0) return 0 ;;
        unknown | "" | *[!0-9]*) refuse "could not tell whether ConsensFlow 4 is running from $1. Quit it (ConsensFlow 4 > Quit) and run this again." ;;
    esac
    refuse "ConsensFlow 4 is running from $1. Quit it (ConsensFlow 4 > Quit) and run this again, or update from inside the app; the installer never stops it."
}

# Checks the code signature of the app at $1 ($2 in words): whole and strict, ConsensFlow 4's
# identifier and Developer ID team, notarized as Gatekeeper sees it. Sets signed_team.
check_app_signature() {
    "$codesign" --verify --deep --strict "$1" 2>"$tmp/codesign.txt" ||
        refuse "the code signature of $2 does not hold: $("$cat" "$tmp/codesign.txt")"
    "$codesign" --verify -R="anchor apple generic and identifier \"$bundle_id\" and certificate leaf[subject.OU] = \"$team_id\"" "$1" 2>"$tmp/codesign.txt" ||
        refuse "$2 is not signed by ConsensFlow 4's Developer ID ($bundle_id, team $team_id): $("$cat" "$tmp/codesign.txt")"
    assessed=$("$spctl" --assess --type execute -vv "$1" 2>&1) || refuse "Gatekeeper refuses $2: $assessed"
    case "$assessed" in
        *"source=Notarized Developer ID"*) ;;
        *) refuse "Gatekeeper does not take $2 as notarized: $assessed" ;;
    esac
    signed_team=$("$codesign" -dvv "$1" 2>&1 | "$sed" -n 's/^TeamIdentifier=//p')
    [ "$signed_team" = "$team_id" ] || refuse "$2 is signed by team '$signed_team', not $team_id."
}

# Renames $1 to $2 in one step with renamex_np; $3 is 2 (RENAME_SWAP) or 4 (RENAME_EXCL).
# rename_said is "ok", "failed..." (the call returned: nothing was renamed), or anything else
# (whether it happened is not known).
rename_np() {
    rename_said=$("$osascript" -l JavaScript "$tmp/rename.js" "$1" "$2" "$3" 2>&1 </dev/null) || rename_said="unknown: ${rename_said:-no answer}"
    [ "$rename_said" = ok ]
}

# The checks the target bundle $1 must pass when the install starts, and again inside the lock
# right before the swap: not a link; where it exists, a ConsensFlow 4 app folder
# (dev.ngvoicu.consensflow4) no newer than the release (unless --version names it); and no
# ConsensFlow 4 running from it. Sets installed.
check_target_app() {
    [ ! -L "$1" ] || refuse "$1 is a link. Replace it with the app, or install into the folder it points to."
    installed=""
    if [ -e "$1" ]; then
        [ -d "$1" ] || refuse "$1 is not an app folder."
        found_id=$(plist_value "$1/Contents/Info.plist" CFBundleIdentifier)
        [ "$found_id" = "$bundle_id" ] || refuse "$1 is not ConsensFlow 4 (its bundle identifier is '${found_id:-none}'); it was left alone."
        installed=$(installed_app_version "$1")
        if [ -n "$installed" ] && [ -z "$opt_version" ] && newer_than "$installed" "$feed_version"; then
            refuse "ConsensFlow 4 $installed is installed in ${1%/*}, newer than $feed_version, which the $feed_channel channel names. To go back to $feed_version, run this with --version $feed_version."
        fi
    fi
    refuse_if_running "$1"
}

# Takes the install lock of the folder $1 (a folder made by mkdir, which only one process can
# make), so that two installs into the same folder never swap at once. Released by cleanup.
take_lock() {
    lock="$1/.consensflow4.lock"
    if "$mkdir" "$lock" 2>/dev/null; then
        lock_held=1
        printf '%s\n' "$$" >"$lock/pid" || :
        return 0
    fi
    holder=$("$cat" "$lock/pid" 2>/dev/null || :)
    case "$holder" in
        "" | *[!0-9]*) holder="" ;;
    esac
    refuse "another ConsensFlow 4 install holds the lock $lock${holder:+ (process $holder)}. If no install is running, remove that folder and run this again."
}

# Undoes a commit that was not confirmed, by its state (commit): swapped, the previous app is
# swapped back (RENAME_SWAP); placed, a fresh app is taken back into the staging folder
# (RENAME_EXCL); pending (stopped while the rename ran, so whether it happened is not known),
# nothing is touched: both copies stay on disk and are named, and the staging folder is kept.
undo_commit() {
    case "${commit:-}" in
        swapped)
            commit=""
            if ! rename_np "$staged" "$dest" 2; then
                keep_stage=1
                printf 'consensflow4: could not swap the previous ConsensFlow 4 back into place; it is kept at %s\n' "$staged" >&2
            fi
            ;;
        placed)
            commit=""
            rename_np "$dest" "$staged" 4 || printf 'consensflow4: could not take the new app back out of %s\n' "$dest" >&2
            ;;
        swap-pending | place-pending)
            commit=""
            keep_stage=1
            printf 'consensflow4: the install stopped while it renamed %s and %s; nothing was deleted. One is the previous ConsensFlow 4 (if there was one), the other the new one; the staging folder %s is kept.\n' "$dest" "$staged" "$stage" >&2
            ;;
    esac
}

install_desktop() {
    if [ "$("$sysctl" -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
        # Apple silicon, Rosetta included: the native build.
        target=darwin-arm64
    else
        case "$(uname_m)" in
            x86_64) target=darwin-x64 ;;
            *) refuse "this Mac's processor ($(uname_m)) has no ConsensFlow 4 build." ;;
        esac
    fi
    check_target "$target" macos-app-tar-gz .app.tar.gz
    host_os=$(mac_os_version)
    hold_to_floor "$host_os" "$feed_min_macos" "the signed feed"

    if [ -n "$opt_install_dir" ]; then
        dir=$opt_install_dir
    elif [ -d "/Applications/$app_name" ]; then
        dir=/Applications
    elif [ -d "$HOME/Applications/$app_name" ]; then
        dir="$HOME/Applications"
    elif [ -w /Applications ]; then
        dir=/Applications
    else
        dir="$HOME/Applications"
    fi
    case "$dir" in
        /*) ;;
        *) dir="$(pwd -P)/$dir" ;;
    esac
    if [ -d "$dir" ]; then
        dir=$(cd -P "$dir" 2>/dev/null && pwd -P) || refuse "could not read the folder $dir."
        [ -w "$dir" ] || refuse "$dir is not yours to write to, and the installer never uses sudo. Run it with --install-dir \"$HOME/Applications\"."
    elif [ -e "$dir" ] || [ -L "$dir" ]; then
        refuse "$dir is not a folder."
    fi
    dest="$dir/$app_name"
    check_target_app "$dest"

    say "ConsensFlow 4 $feed_version ($feed_channel channel, $target): feed signed by release key $feed_key_id"
    if [ -n "$opt_dry_run" ]; then
        say "dry run: would download $target_url"
        say "dry run: SHA-256 $target_sha256, $target_size bytes"
        say "dry run: would install $dest${installed:+ (replacing $installed)}"
        say "dry run: macOS $host_os meets the floor $feed_min_macos; nothing was changed."
        return 0
    fi

    archive="$tmp/$target_file"
    say "downloading $target_file ($target_size bytes)"
    fetch_release_file "$target_file" "$target_url" "$archive" "$target_size"
    got_size=$(size_of "$archive")
    [ "$got_size" = "$target_size" ] || refuse "$target_file is $got_size bytes; the signed feed says $target_size."
    got_sha=$(sha256_of "$archive")
    [ "$got_sha" = "$target_sha256" ] || refuse "$target_file has SHA-256 $got_sha; the signed feed says $target_sha256."
    say "$target_file matches the signed feed (size and SHA-256)"
    problem=$(archive_problem app "$archive")
    [ -z "$problem" ] || refuse "$target_file: $problem"
    say "its listing holds only folders and regular files under $app_name/"

    if [ ! -d "$dir" ]; then
        "$mkdir" -p "$dir" || refuse "could not make the folder $dir."
        dir=$(cd -P "$dir" && pwd -P) || refuse "could not read the folder $dir."
        dest="$dir/$app_name"
    fi
    stage=$("$mktemp" -d "$dir/.consensflow4-install.XXXXXX") || refuse "could not make a staging folder in $dir."
    "$tar" -xzf "$archive" -C "$stage" 2>"$tmp/tar.err" || refuse "could not unpack $target_file: $("$cat" "$tmp/tar.err")"
    problem=$(unpacked_problem "$stage")
    [ -z "$problem" ] || refuse "$target_file: $problem"
    staged="$stage/$app_name"
    [ -d "$staged" ] && [ ! -L "$staged" ] || refuse "$target_file holds no $app_name."
    for program in cf-desktop cf-host cf4; do
        [ -f "$staged/Contents/MacOS/$program" ] || refuse "$target_file has no Contents/MacOS/$program."
    done
    [ -f "$staged/Contents/CodeResources" ] || refuse "$target_file carries no stapled notarization ticket."
    [ "$(plist_value "$staged/Contents/Info.plist" CFBundleIdentifier)" = "$bundle_id" ] ||
        refuse "the app in $target_file is not $bundle_id."
    staged_version=$(plist_value "$staged/Contents/Info.plist" CF4ReleaseVersion)
    [ "$staged_version" = "$feed_version" ] || refuse "the app in $target_file is version '$staged_version', not $feed_version."
    app_floor=$(plist_value "$staged/Contents/Info.plist" LSMinimumSystemVersion)
    [ -z "$app_floor" ] || hold_to_floor "$host_os" "$app_floor" "the app's LSMinimumSystemVersion"
    check_app_signature "$staged" "the app in $target_file"
    say "the app is ConsensFlow 4's: codesign --deep --strict holds, Developer ID team $signed_team ($bundle_id), notarized (Gatekeeper accepts it)"

    # The commit: one install at a time in this folder; the target checked again as at the start;
    # then one atomic step (no moment without an app): an installed copy and the verified new one
    # trade places (renamex_np RENAME_SWAP), or the new one moves in where none is (RENAME_EXCL).
    take_lock "$dir"
    check_target_app "$dest"
    # The state is pending before the rename starts, so that a stop at any moment (a signal right
    # after the call returned) never deletes a copy whose fate is not known.
    if [ -e "$dest" ]; then
        commit=swap-pending
        if rename_np "$staged" "$dest" 2; then
            commit=swapped
        else
            case "$rename_said" in
                failed*) commit="" ;;
            esac
            refuse "could not swap the new ConsensFlow 4 into $dest (renamex_np RENAME_SWAP: $rename_said)."
        fi
        say "swapped the new app in with one atomic rename (renamex_np RENAME_SWAP); the previous copy waits in $stage"
    else
        commit=place-pending
        if rename_np "$staged" "$dest" 4; then
            commit=placed
        else
            case "$rename_said" in
                failed*) commit="" ;;
            esac
            refuse "could not move the new ConsensFlow 4 into $dest (renamex_np RENAME_EXCL: $rename_said)."
        fi
    fi
    now=$(plist_value "$dest/Contents/Info.plist" CF4ReleaseVersion)
    if [ "$now" != "$feed_version" ] || [ "$(plist_value "$dest/Contents/Info.plist" CFBundleIdentifier)" != "$bundle_id" ] ||
        ! "$codesign" --verify --strict "$dest" 2>/dev/null; then
        undo_commit
        refuse "the app put in $dir does not report version $feed_version, so the change was undone."
    fi
    commit=confirmed
    # Only now that the new copy reports its version does the previous one (in the stage) go.
    remove_tree "$stage" || say "could not remove $stage, which holds the previous copy; remove it by hand."
    stage=""
    say "ConsensFlow 4 $now is installed: $dest${installed:+ (was $installed)}"
    say "open it from there, or with: open \"$dest\""
}

# The version the host home $1's current release is, from its current link (or nothing).
current_host_version() {
    [ -L "$1/current" ] || return 0
    link=$("$readlink" "$1/current" 2>/dev/null || :)
    link=${link%/}
    v=${link##*/}
    if valid_semver "$v"; then printf '%s' "$v"; fi
    return 0
}

# The cf-host processes that run from the home $1 (or serve its socket), one a line.
# Test seam, honored only with an offline source: CONSENSFLOW4_TEST_RUNNING=1 adds one.
running_hosts() {
    if [ -n "$source_dir" ] && [ "${CONSENSFLOW4_TEST_RUNNING:-}" = 1 ]; then
        echo "(test) cf-host"
        return 0
    fi
    if [ "$system" = Darwin ]; then
        # Every process whose program is a cf-host (ps names it by its full path here), then
        # those of them that run from the home or serve its socket.
        "$ps" -axww -o pid=,comm= 2>/dev/null | LC_ALL=C "$awk" '{
            pid = $1; sub(/^[ \t]*[0-9]+[ \t]+/, "")
            n = split($0, part, "/")
            if (part[n] == "cf-host") print pid " " $0
        }' >"$tmp/hosts" || :
        while IFS=' ' read -r pid exe; do
            case "$exe" in
                "$1"/*)
                    echo "$pid $exe"
                    continue
                    ;;
            esac
            command=$("$ps" -ww -o command= -p "$pid" 2>/dev/null) || continue
            case "$command" in
                *" --socket $1/host.sock"*) echo "$pid $exe" ;;
            esac
        done <"$tmp/hosts"
        return 0
    fi
    for process in /proc/[0-9]*; do
        exe=$("$readlink" "$process/exe" 2>/dev/null) || continue
        case "${exe##*/}" in
            cf-host | "cf-host (deleted)") ;;
            *) continue ;;
        esac
        case "$exe" in
            "$1"/*)
                echo "${process#/proc/} $exe"
                continue
                ;;
        esac
        command=$("$tr" '\000' ' ' <"$process/cmdline" 2>/dev/null) || continue
        case "$command" in
            *" --socket $1/host.sock"*) echo "${process#/proc/} $command" ;;
        esac
    done
    return 0
}

# Whether $1 is a safe relative path: plain segments only (no absolute path, no ".", ".." or
# empty segment, no backslash, no ':' and no control character).
safe_relative_path() {
    case "$1" in
        "" | /* | *\\* | *:* | */ | *//*) return 1 ;;
    esac
    LC_ALL=C "$awk" -v p="$1" 'BEGIN {
        for (i = 1; i < 32; i++) ctl = ctl sprintf("%c", i)
        for (i = 1; i <= length(p); i++) if (index(ctl, substr(p, i, 1))) exit 1
        n = split(p, part, "/")
        for (i = 1; i <= n; i++) if (part[i] == "" || part[i] == "." || part[i] == "..") exit 1
        exit 0
    }'
}

# The physical path the absolute path $1 names, without making anything: its deepest existing
# folder resolved with pwd -P (every link in it followed), then the rest as written. Status 1
# where a part that does not exist as a folder is a link (it would lead somewhere unknown).
physical_path() {
    p=$1
    rest=""
    while [ ! -d "$p" ]; do
        if [ -L "$p" ] || [ -e "$p" ]; then return 1; fi
        case "$p" in
            /*/*) ;;
            /?*) ;;
            *) return 1 ;;
        esac
        rest="/${p##*/}$rest"
        p=${p%/*}
        [ -n "$p" ] || p=/
    done
    resolved=$(cd -P "$p" 2>/dev/null && pwd -P) || return 1
    [ "$resolved" != / ] || resolved=""
    printf '%s%s\n' "$resolved" "$rest"
}

# Refuses where the folder $1 is, physically (links followed, before anything is made),
# ConsensFlow 3's ~/.consensflow or inside it, or the home folder itself. Compared twice: by the
# resolved path (on macOS with case folded, as its volumes usually ignore case, so ~/.ConsensFlow
# is ~/.consensflow), and by device:inode, from the deepest folder of $1 that exists up to /.
refuse_if_protected() {
    where=$(physical_path "$1") || refuse "could not tell where $1 leads: part of it is a file, or a link that points nowhere. Nothing was made."
    cf3=$(physical_path "$HOME/.consensflow") || refuse "could not tell where $HOME/.consensflow leads."
    own=$(physical_path "$HOME") || refuse "could not tell where $HOME leads."
    said_where=$where
    if [ "$system" = Darwin ]; then
        where=$(printf '%s' "$where" | "$tr" '[:upper:]' '[:lower:]')
        cf3=$(printf '%s' "$cf3" | "$tr" '[:upper:]' '[:lower:]')
        own=$(printf '%s' "$own" | "$tr" '[:upper:]' '[:lower:]')
    fi
    protected="'$1' is, through its links, ${said_where:-/}: ConsensFlow 3's ~/.consensflow (or inside it) or the home folder itself, which ConsensFlow 4 never uses."
    case "$where" in
        "" | "$own" | "$cf3" | "$cf3"/*) refuse "$protected" ;;
    esac
    cf3_id=""
    if [ -e "$HOME/.consensflow" ]; then cf3_id=$(file_id "$HOME/.consensflow") || refuse "could not read $HOME/.consensflow."; fi
    own_id=""
    if [ -e "$HOME" ]; then own_id=$(file_id "$HOME") || refuse "could not read $HOME."; fi
    p=${said_where:-/}
    whole=1
    while [ ! -e "$p" ]; do
        p=${p%/*}
        [ -n "$p" ] || p=/
        whole=""
    done
    id=$(file_id "$p") || refuse "could not read $p."
    if [ -n "$whole" ] && [ -n "$own_id" ] && [ "$id" = "$own_id" ]; then refuse "$protected"; fi
    while [ -n "$cf3_id" ]; do
        [ "$(file_id "$p")" != "$cf3_id" ] || refuse "$protected"
        [ "$p" != / ] || break
        p=${p%/*}
        [ -n "$p" ] || p=/
    done
}

# Why the existing release folder $1 must not be replaced, or nothing where it may: everything in
# it must be a regular file the signed manifest lists (or its manifest.json / manifest.sig, which
# installs write), or a folder on the way to one; no link, no special file, nothing else. A
# folder with anything else in it is not only a ConsensFlow 4 release, and is left alone.
release_owned_problem() {
    odd=$("$find" "$1" -mindepth 1 \( -type l -o \( ! -type f ! -type d \) \) -print 2>/dev/null | "$head" -n 1)
    [ -z "$odd" ] || { echo "a link or special file: $odd"; return 0; }
    {
        LC_ALL=C "$awk" '{ sub(/^[^ ]+ [^ ]+ /, ""); print }' "$tmp/manifest.files"
        echo manifest.json
        echo manifest.sig
    } >"$tmp/release.allowed"
    {
        "$find" "$1" -mindepth 1 -type f -print | LC_ALL=C "$awk" '{ print "f " $0 }'
        "$find" "$1" -mindepth 1 -type d -print | LC_ALL=C "$awk" '{ print "d " $0 }'
    } >"$tmp/release.entries" || { echo "it cannot be listed"; return 0; }
    LC_ALL=C "$awk" -v root="$1/" '
        FILENAME == ARGV[1] {
            allowed[$0] = 1
            n = split($0, part, "/"); d = ""
            for (i = 1; i < n; i++) { d = d (i > 1 ? "/" : "") part[i]; folders[d] = 1 }
            next
        }
        {
            kind = substr($0, 1, 1); path = substr($0, 3)
            if (index(path, root) != 1) { print "an entry outside it: " path; exit }
            rel = substr(path, length(root) + 1)
            if (kind == "f" && !(rel in allowed)) { print "a file that is not part of the release: " rel; exit }
            if (kind == "d" && !(rel in folders)) { print "a folder that is not part of the release: " rel; exit }
        }' "$tmp/release.allowed" "$tmp/release.entries" >"$tmp/release.problem"
    if [ -s "$tmp/release.problem" ]; then
        "$cat" "$tmp/release.problem"
        return 0
    fi
    # Names are no proof. It is ConsensFlow 4's only if it is empty, or its manifest.json carries a
    # manifest.sig by k1 or k2, or every file in it is, byte for byte, the verified release's.
    any=$("$find" "$1" -mindepth 1 -type f -print | "$head" -n 1)
    [ -n "$any" ] || return 0
    if [ -f "$1/manifest.json" ] && [ -f "$1/manifest.sig" ] && [ "$(size_of "$1/manifest.sig")" -le 4096 ]; then
        held=$("$tr" -d ' \t\r\n' <"$1/manifest.sig")
        for key_id in k1 k2; do
            if ed25519_verify "$(trusted_key "$key_id")" "$held" "$1/manifest.json"; then return 0; fi
        done
    fi
    while IFS= read -r entry; do
        case "$entry" in
            "f "*) ;;
            *) continue ;;
        esac
        path=${entry#f }
        rel=${path#"$1"/}
        case "$rel" in
            manifest.json) [ "$(sha256_of "$path")" = "$(sha256_of "$tmp/manifest.json")" ] && continue ;;
            manifest.sig) [ "$("$tr" -d ' \t\r\n' <"$path")" = "$manifest_sig" ] && continue ;;
            *)
                listed=$(LC_ALL=C "$awk" -v p="$rel" '{ n = $0; sub(/^[^ ]+ [^ ]+ /, "", n) } n == p { print $1 " " $2; exit }' "$tmp/manifest.files")
                if [ -n "$listed" ] && [ "$(size_of "$path")" = "${listed#* }" ] && [ "$(sha256_of "$path")" = "${listed%% *}" ]; then continue; fi
                ;;
        esac
        echo "$rel, which is not the release's own (no manifest.sig by ConsensFlow 4's release keys vouches for it, and its bytes are not the verified release's)"
        return 0
    done <"$tmp/release.entries"
    return 0
}

install_host() {
    case "$system:$(uname_m)" in
        Darwin:*)
            if [ "$("$sysctl" -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then target=darwin-arm64; else target=darwin-x64; fi
            ;;
        Linux:x86_64 | Linux:amd64) target=linux-x64 ;;
        Linux:aarch64 | Linux:arm64) target=linux-arm64 ;;
        *) refuse "there is no ConsensFlow 4 host for $system on $(uname_m)." ;;
    esac
    if [ "$system" = Darwin ]; then
        host_os=$(mac_os_version)
        hold_to_floor "$host_os" "$feed_min_macos" "the signed feed"
    fi

    home=${opt_home:-${CONSENSFLOW4_HOME:-$HOME/.consensflow4}}
    case "$home" in
        /*) ;;
        *) refuse "the host home must be an absolute path, not '$home'." ;;
    esac
    while [ "${home%/}" != "$home" ]; do home=${home%/}; done
    case "$home" in
        "" | "$HOME" | "$HOME/.consensflow" | "$HOME/.consensflow/"*)
            refuse "'${home:-/}' cannot be ConsensFlow 4's host home (ConsensFlow 3's ~/.consensflow is never touched)."
            ;;
    esac
    safe_relative_path "${home#/}" || refuse "the host home '$home' is not a plain path."
    refuse_if_protected "$home"
    if [ -d "$home" ]; then
        home=$(cd -P "$home" 2>/dev/null && pwd -P) || refuse "could not read the folder $home."
    elif [ -e "$home" ] || [ -L "$home" ]; then
        refuse "$home is not a folder."
    fi
    for part in "$home/releases" "$home/releases/$feed_version"; do
        [ ! -L "$part" ] || refuse "$part is a link, which ConsensFlow 4 never makes; it was left alone."
    done
    if [ -e "$home/current" ] && [ ! -L "$home/current" ]; then
        refuse "$home/current is not a link, as ConsensFlow 4 makes it; it was left alone."
    fi

    installed=$(current_host_version "$home")
    if [ -n "$installed" ] && [ -z "$opt_version" ] && newer_than "$installed" "$feed_version"; then
        refuse "ConsensFlow 4 host $installed is current in $home, newer than $feed_version, which the $feed_channel channel names. To go back to $feed_version, run this with --version $feed_version."
    fi
    hosts=$(running_hosts "$home")
    [ -z "$hosts" ] || refuse "a ConsensFlow 4 host is running for $home ($hosts). Stop it first (\"$home/current/cf-host\" service uninstall --mode user --home \"$home\", or quit ConsensFlow 4); the installer never stops it."

    manifest_name="consensflow4-host-$target-manifest.json"
    sig_name="consensflow4-host-$target-manifest.sig"
    base="$download_prefix/v$feed_version"
    fetch_release_file "$manifest_name" "$base/$manifest_name" "$tmp/manifest.json" 1048576
    fetch_release_file "$sig_name" "$base/$sig_name" "$tmp/manifest.sig" 4096
    size=$(size_of "$tmp/manifest.json")
    [ "$size" -gt 0 ] && [ "$size" -le 1048576 ] || refuse "$manifest_name is empty or larger than 1 MiB."
    [ "$(size_of "$tmp/manifest.sig")" -le 4096 ] || refuse "$sig_name is larger than 4 KiB."
    manifest_sig=$("$tr" -d ' \t\r\n' <"$tmp/manifest.sig")
    signature_text_ok "$manifest_sig" || refuse "$sig_name holds no well-formed Ed25519 signature."
    manifest_key=""
    for key_id in k1 k2; do
        if ed25519_verify "$(trusted_key "$key_id")" "$manifest_sig" "$tmp/manifest.json"; then
            manifest_key=$key_id
            break
        fi
    done
    [ -n "$manifest_key" ] || refuse "$manifest_name does not carry a valid Ed25519 signature by ConsensFlow 4's release keys (k1, k2); nothing from it was used."

    flat="$tmp/manifest.flat"
    json_flat "$tmp/manifest.json" >"$flat" 2>"$tmp/json.err" || refuse "$manifest_name is not well-formed JSON."
    said=$(jget "$flat" '$.version' s)
    [ "$said" = "$feed_version" ] || refuse "$manifest_name is for version '$said', not $feed_version."
    said=$(jget "$flat" '$.target' s)
    [ "$said" = "$target" ] || refuse "$manifest_name is for target '$said', not $target."
    archive_name=$(jget "$flat" '$.archiveName' s)
    case "$archive_name" in
        "" | . | .. | *[!A-Za-z0-9._-]*) refuse "$manifest_name names an archive that is not one plain file name." ;;
        *.tar.gz) ;;
        *) refuse "$manifest_name names an archive that is not a .tar.gz: $archive_name" ;;
    esac
    archive_sha=$(jget "$flat" '$.archiveSha256' s)
    case "$archive_sha" in
        *[!0-9a-f]*) refuse "$manifest_name's archiveSha256 is not 64 lowercase hex digits." ;;
    esac
    [ "${#archive_sha}" = 64 ] || refuse "$manifest_name's archiveSha256 is not 64 lowercase hex digits."
    file_count=$(jget "$flat" '$.files' a)
    case "$file_count" in
        "" | 0 | *[!0-9]*) refuse "$manifest_name lists no files." ;;
    esac
    : >"$tmp/manifest.files"
    i=0
    while [ "$i" -lt "$file_count" ]; do
        name=$(jget "$flat" "\$.files[$i].name" s)
        sha=$(jget "$flat" "\$.files[$i].sha256" s)
        bytes=$(jget "$flat" "\$.files[$i].size" n)
        safe_relative_path "$name" || refuse "$manifest_name lists a file at an unsafe path: '$name'."
        case "$sha" in
            *[!0-9a-f]*) refuse "$manifest_name lists $name with a SHA-256 that is not 64 lowercase hex digits." ;;
        esac
        [ "${#sha}" = 64 ] || refuse "$manifest_name lists $name with a SHA-256 that is not 64 lowercase hex digits."
        case "$bytes" in
            "" | *[!0-9]*) refuse "$manifest_name lists $name without a whole-number size." ;;
        esac
        printf '%s %s %s\n' "$sha" "$bytes" "$name" >>"$tmp/manifest.files"
        i=$((i + 1))
    done
    for program in cf-host cf4; do
        LC_ALL=C "$awk" -v p="$program" '{ sub(/^[^ ]+ [^ ]+ /, "") } $0 == p { found = 1 } END { exit !found }' "$tmp/manifest.files" ||
            refuse "$manifest_name does not list $program."
    done

    release="$home/releases/$feed_version"
    say "ConsensFlow 4 host $feed_version ($feed_channel channel, $target): feed signed by $feed_key_id, host manifest signed by $manifest_key"
    if [ -n "$opt_dry_run" ]; then
        say "dry run: would download $base/$archive_name"
        say "dry run: SHA-256 $archive_sha"
        say "dry run: would install $release${installed:+ (current: $installed)} and point $home/current at it"
        if [ -n "$opt_no_service" ]; then
            say "dry run: would not register the host service (--no-service); nothing was changed."
        else
            say "dry run: would run \"$release/cf-host\" service install --mode user --from \"$release\" --home \"$home\"; nothing was changed."
        fi
        release=""
        return 0
    fi

    archive="$tmp/$archive_name"
    say "downloading $archive_name"
    fetch_release_file "$archive_name" "$base/$archive_name" "$archive" 536870912
    got_sha=$(sha256_of "$archive")
    [ "$got_sha" = "$archive_sha" ] || refuse "$archive_name has SHA-256 $got_sha; the signed manifest says $archive_sha."
    problem=$(archive_problem host "$archive")
    [ -z "$problem" ] || refuse "$archive_name: $problem"

    refuse_if_protected "$home/releases"
    "$mkdir" -p "$home/releases" || refuse "could not make $home/releases."
    home=$(cd -P "$home" && pwd -P) || refuse "could not read the folder $home."
    # Checked again once made: what was made is where it was meant to be.
    [ ! -L "$home/releases" ] || refuse "$home/releases is a link, which ConsensFlow 4 never makes."
    refuse_if_protected "$home/releases"
    release="$home/releases/$feed_version"
    stage=$("$mktemp" -d "$home/releases/.staging.XXXXXX") || refuse "could not make a staging folder in $home/releases."
    # The files become the installing user's, never the archive's (matters when root installs).
    if "$tar" --no-same-owner -xzf "$archive" -C "$stage" 2>"$tmp/tar.err"; then
        :
    else
        remove_tree "$stage" || refuse "could not empty the staging folder $stage."
        "$mkdir" -m 700 "$stage" || refuse "could not make a staging folder in $home/releases."
        "$tar" -xzf "$archive" -C "$stage" 2>"$tmp/tar.err" || refuse "could not unpack $archive_name: $("$cat" "$tmp/tar.err")"
    fi
    problem=$(unpacked_problem "$stage")
    [ -z "$problem" ] || refuse "$archive_name: $problem"
    while IFS=' ' read -r sha bytes name; do
        file="$stage/$name"
        [ -f "$file" ] && [ ! -L "$file" ] || refuse "$archive_name has no regular file $name, which the signed manifest lists."
        [ "$(size_of "$file")" = "$bytes" ] || refuse "$name in $archive_name is not the $bytes bytes the signed manifest says."
        [ "$(sha256_of "$file")" = "$sha" ] || refuse "$name in $archive_name does not have the SHA-256 the signed manifest says."
    done <"$tmp/manifest.files"
    "$cat" "$tmp/manifest.json" >"$stage/manifest.json"
    printf '%s\n' "$manifest_sig" >"$stage/manifest.sig"
    "$chmod" 755 "$stage"
    say "every file matches the signed manifest (size and SHA-256)"

    if [ -e "$release" ] || [ -L "$release" ]; then
        [ -d "$release" ] && [ ! -L "$release" ] || refuse "$release is not a release folder; it was left alone."
        problem=$(release_owned_problem "$release")
        [ -z "$problem" ] || refuse "$release holds $problem. It is not only ConsensFlow 4 host $feed_version, so it was left alone: move that away and run this again."
        old=$("$mktemp" -d "$home/releases/.old.XXXXXX") || refuse "could not make a folder to set $release aside."
        "$mv" "$release" "$old/$feed_version" || refuse "could not set the existing $release aside."
    fi
    [ ! -e "$release" ] && [ ! -L "$release" ] || refuse "$release appeared while the install ran; nothing was replaced."
    "$mv" "$stage" "$release" || refuse "could not move the new release into $release."
    stage=""
    if [ -n "$old" ]; then
        remove_tree "$old" || say "could not remove $old; remove it by hand."
        old=""
    fi
    "$ln" -s "$release" "$home/.current.$$" || fail "could not point $home/current at $release."
    if [ "$system" = Darwin ]; then
        "$mv" -fh "$home/.current.$$" "$home/current" || fail "could not point $home/current at $release."
    elif "$mv" -fT "$home/.current.$$" "$home/current" 2>/dev/null; then
        :
    else
        "$rm" -f "$home/.current.$$"
        "$ln" -sfn "$release" "$home/current" || fail "could not point $home/current at $release."
    fi
    say "ConsensFlow 4 host $feed_version is installed in $release ($home/current points at it)"
    if [ -n "$opt_no_service" ]; then
        say "the host service was not registered (--no-service). To start it: \"$release/cf-host\" service install --mode user --from \"$release\" --home \"$home\""
        return 0
    fi
    say "registering the host service: \"$release/cf-host\" service install --mode user --from \"$release\" --home \"$home\""
    "$release/cf-host" service install --mode user --from "$release" --home "$home" ||
        fail "the host is installed in $release, but its service could not be registered; run the command above to see why."
}

# Takes away only what this run made: where a swap was not confirmed, it is undone first (the
# previous app swapped back); then the staging folder (unless it still holds the previous app),
# the lock, and the temporary folder.
cleanup() {
    undo_commit
    if [ -n "${stage:-}" ] && [ -d "$stage" ] && [ -z "${keep_stage:-}" ]; then remove_tree "$stage"; fi
    if [ -n "${lock_held:-}" ]; then
        "$rm" -f "$lock/pid"
        "$rmdir" "$lock" 2>/dev/null || printf 'consensflow4: could not remove the lock %s\n' "$lock" >&2
        lock_held=""
    fi
    if [ -n "${old:-}" ] && [ -d "$old" ]; then
        if [ -n "${release:-}" ] && [ ! -e "$release" ] && [ -e "$old/$feed_version" ]; then
            "$mv" "$old/$feed_version" "$release" 2>/dev/null || :
        fi
        if [ -e "$old/$feed_version" ]; then
            printf 'consensflow4: the previous release is kept at %s\n' "$old/$feed_version" >&2
        else
            remove_tree "$old"
        fi
    fi
    if [ -n "${tmp:-}" ] && [ -d "$tmp" ]; then remove_tree "$tmp"; fi
}

parse_args() {
    opt_host_only="" opt_version="" opt_alpha="" opt_install_dir="" opt_home="" opt_no_service="" opt_dry_run=""
    while [ $# -gt 0 ]; do
        case "$1" in
            --alpha) opt_alpha=1 ;;
            --host-only) opt_host_only=1 ;;
            --no-service) opt_no_service=1 ;;
            --dry-run) opt_dry_run=1 ;;
            --version | --install-dir | --home)
                [ $# -ge 2 ] && [ -n "$2" ] || usage_error "$1 needs a value"
                case "$1" in
                    --version) opt_version=$2 ;;
                    --install-dir) opt_install_dir=$2 ;;
                    *) opt_home=$2 ;;
                esac
                shift
                ;;
            --version=?*) opt_version=${1#--version=} ;;
            --install-dir=?*) opt_install_dir=${1#--install-dir=} ;;
            --home=?*) opt_home=${1#--home=} ;;
            -h | --help)
                usage
                exit 0
                ;;
            *) usage_error "unknown option '$1'" ;;
        esac
        shift
    done
    if [ -n "$opt_version" ]; then
        opt_version=${opt_version#v}
        valid_semver "$opt_version" || usage_error "a version is a release number such as 4.0.0 or 4.0.0-alpha.25, not '$opt_version'"
    fi
}

main() {
    set -eu
    umask 022
    unset CDPATH
    tmp="" stage="" staged="" old="" dest="" release="" commit="" keep_stage="" lock="" lock_held=""
    feed_version="" verifier="" rm_one_fs=""

    if [ -x /usr/bin/uname ]; then system=$(/usr/bin/uname -s); else system=$(uname -s); fi
    case "$system" in
        Darwin | Linux) ;;
        *)
            printf 'consensflow4: there is no ConsensFlow 4 for %s here. On Windows, run in PowerShell: irm https://consensflow.ngvoicu.dev/install.ps1 | iex\n' "$system" >&2
            exit 1
            ;;
    esac
    if [ "$system" = Darwin ]; then cat=/bin/cat awk=/usr/bin/awk; else cat=cat awk=awk; fi
    parse_args "$@"
    setup_tools

    if [ "$system" = Linux ] && [ -z "$opt_host_only" ]; then
        [ -z "$opt_install_dir" ] || usage_error "--install-dir is for the macOS app; on Linux use --home"
        say "Linux: installing the headless ConsensFlow 4 host (there is no Linux desktop app)."
        opt_host_only=1
    fi
    if [ -n "$opt_host_only" ] && [ -n "$opt_install_dir" ]; then
        usage_error "--install-dir is for the desktop app; with --host-only use --home"
    fi
    if [ -z "$opt_host_only" ] && { [ -n "$opt_home" ] || [ -n "$opt_no_service" ]; }; then
        usage_error "--home and --no-service go with --host-only"
    fi
    [ -n "${HOME:-}" ] || refuse "HOME is not set."

    source_dir=""
    if [ -n "${CONSENSFLOW4_INSTALL_SOURCE:-}" ]; then
        case "$CONSENSFLOW4_INSTALL_SOURCE" in
            /*) ;;
            *) refuse "CONSENSFLOW4_INSTALL_SOURCE must be an absolute folder path." ;;
        esac
        [ -d "$CONSENSFLOW4_INSTALL_SOURCE" ] || refuse "CONSENSFLOW4_INSTALL_SOURCE ($CONSENSFLOW4_INSTALL_SOURCE) is not a folder."
        source_dir=$CONSENSFLOW4_INSTALL_SOURCE
        say "offline source: $source_dir (still verified against the built-in release keys)"
    fi

    tmp=$("$mktemp" -d "${TMPDIR:-/tmp}/consensflow4-install.XXXXXX") || refuse "could not make a temporary folder."
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    probe_rm
    write_programs
    select_verifier

    say "installing ConsensFlow 4, side by side with ConsensFlow 3 (which is left alone)"
    if [ -n "$opt_alpha" ]; then
        channels=alpha
    elif [ -n "$opt_version" ] && [ "${opt_version#*-}" != "$opt_version" ]; then
        channels=alpha
    else
        channels="stable alpha"
    fi
    if [ -n "$opt_version" ]; then resolve_version; else resolve_latest; fi

    if [ -n "$opt_host_only" ]; then install_host; else install_desktop; fi
}

main "$@"

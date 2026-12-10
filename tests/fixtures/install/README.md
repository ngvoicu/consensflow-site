# Installer fixtures (WEB-03)

Real, public, signed ConsensFlow 4 release documents (fetched 2026-12-10) and tampered copies, used by
`tests/install-sh.test.ts`, `tests/install-ps1.Tests.ps1` and `tests/install-ps1-run.ps1` through the
offline mirror `CONSENSFLOW4_INSTALL_SOURCE` (`feeds/<channel>.json`, `feeds/history/<channel>-<v>.json`,
`assets/<file>`). The installers' k1/k2 keys are never replaced: every tampered copy must be refused by
the real Ed25519 check. No archive is committed; tests download real archives into the gitignored
`tests/.cache/` when they need them.

| File | Source |
|---|---|
| `feeds/alpha.json` | `raw.githubusercontent.com/ngvoicu/consensflow-4/refs/heads/feeds/alpha.json` (`4.0.0-alpha.25`, k1) |
| `feeds/history/alpha-4.0.0-alpha.24.json` | the same file at feeds commit `56521a8ccdd7b571a16151c9bf8b9a68f1d39805` (k1) |
| `assets/consensflow4-host-<target>-manifest.{json,sig}` | release `v4.0.0-alpha.25` assets, `darwin-{arm64,x64}`, `linux-{x64,arm64}`, `windows-x64` (k1) |
| `tampered/feed-bad-signature.json` | `alpha.json` with the signature's first character changed |
| `tampered/feed-tampered-payload.json` | `alpha.json` with the payload's version changed, signature kept |
| `tampered/feed-moved-to.json` | `alpha.json` with `movedTo` added to the payload, signature kept |
| `tampered/feed-unknown-keyid.json` | `alpha.json` with `keyId` `k3` |
| `tampered/feed-k2-keyid.json` | `alpha.json` with `keyId` `k2` (the signature is k1's) |
| `tampered/feed-envelope-2.json` | `alpha.json` with `envelope` 2 |
| `tampered/feed-missing-domain.json` | an envelope whose payload is the darwin-arm64 host manifest and whose signature is that manifest's real k1 signature: valid over the bare payload, invalid as a feed (no `cf4-desktop-feed-v1\n` prefix) |
| `tampered/consensflow4-host-darwin-arm64-manifest-tampered.json` | the darwin-arm64 manifest with one `archiveSha256` digit changed |
| `tampered/consensflow4-host-darwin-arm64-manifest-bad.sig` | the darwin-arm64 `.sig` with its first character changed |

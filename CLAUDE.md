# consensflow-site — agent guide

The website of **ConsensFlow 4** at `https://consensflow.ngvoicu.dev`. The active refresh plan is
`/Users/gabrielvoicu/Projects/ngvoicu/consensflow-4/.specs/website-refresh/SPEC.md` (with the initial
v4 launch record in `/Users/gabrielvoicu/Projects/ngvoicu/consensflow-4/.specs/website-v4/SPEC.md`,
WEB-01 … WEB-12); read them before changing anything. `AGENTS.md` and `CLAUDE.md` are byte-identical:
edit one, copy it over the other, and check with `cmp -s AGENTS.md CLAUDE.md`.

## Stack

- **Astro 7**, static: `output: "static"`, `trailingSlash: "always"`, `build.format: "directory"`,
  `build.inlineStylesheets: "never"` (`astro.config.mjs`). No UI framework.
- **Tailwind v4** through `@tailwindcss/vite`. Fonts self-hosted (`@fontsource-variable/geist`, `geist-mono`).
- **TypeScript 6, strict** (`verbatimModuleSyntax`, `erasableSyntaxOnly`, `noUncheckedIndexedAccess`). Node
  scripts run as `.ts` directly (`node scripts/x.ts`, Node ≥ 24). The Worker imports its types from
  `@cloudflare/workers-types` (`import type { ExportedHandler, Fetcher } from "@cloudflare/workers-types"`);
  `tsconfig.json` keeps `types: ["node"]`.
- **Cloudflare Workers Free** + static assets. Static files (`/_astro/*`, `/screens/*`, `/og/*`, `/install.sh`,
  `/install.ps1`, `/release.json`, `/llms.txt`, icons) bypass the Worker. `run_worker_first` lists only the page
  paths and the retired ConsensFlow 3 paths, to protect the shared 100k requests/day cap and `<10 ms` CPU.
- **Vitest** (`tests/**/*.test.ts`), ESLint (`eslint.config.js`), `astro check`; later Playwright, Pester,
  `shellcheck`.
- Pure shared modules live in `src/core/` (`agents`, `markdown`, `product-agents`, `structured-data`,
  `cache-control`): no I/O, imported by pages, `scripts/`, `worker/` and tests.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | `astro dev --port 8791` |
| `npm run build` | `astro build` (WEB-09 adds `&& node scripts/finalize-site.ts`) |
| `npm run preview` | `wrangler dev --port 8791` |
| `npm run typecheck` | `tsc --noEmit && astro check` |
| `npm run lint` | `eslint .` |
| `npm test` | `vitest run` |
| `npm run check` | lint + typecheck + test |
| `npm run pin` | `node scripts/pin-release.ts` (WEB-02) |

## Hard Altitude Rule (SPEC §2, mandatory)

A sentence belongs on the site only if it describes something visible in primary UI or required to choose,
install, or trust ConsensFlow 4, and changing it would be a product redesign rather than an engine/adapter
patch. Versions appear only in generated release data (`release.json`, download URLs, pinned tag references on
the policy pages). `scripts/check-site.ts` (WEB-10) enforces this denylist case-insensitively on `/`, `/compare/`,
`404`, their `.md` twins and `llms.txt` (the pinned policy pages are exempt from text terms only):

- Internal env vars: `CHISEL_PURE_ACP_WIRE_LOG`, `CF4_SESSION_FROM`, any `CF4_*` / `CHISEL_*` name.
- Internal files/logs: `session.jsonl`, `devin-wire.jsonl`, any `.jsonl` filename.
- Protocol/wire: `OSC 7501`, `OSC7501`, `no ACP`, `without ACP`.
- Routing internals: `cooldown`, `nearest_first`, `nearest-first`, `use-backup`, `fallback order`, `rest timer`.
- Role harness clamps: `Codex-only`, `Codex only`.
- Changelog: `changelog`, `what's new`, `New in 4`, `release notes`, and any `4.x.y` version outside `[data-release]`.
- Site-wide: `.msix` in any `href` or in `release.json`; `Consulting`; `partner` / `partnership`; JSON-LD keys
  `founder`, `offers`, `aggregateRating`, `review`, `award`, `interactionStatistic`.
- Unshipped claims: embedded browser (in-app preview browser), a Linux desktop/GUI/app, mobile/iOS/Android apps,
  a diff viewer, a pull-request UI. On `/compare/` the ConsensFlow 4 cell for these reads `No`. (Host-level Browser
  Use and Computer Use are shipped as selectable Native or ConsensFlow modes; desktop Computer Use in the pinned
  release covers interactive macOS sessions.)
- Migration promises: `~/.consensflow` without `4`, `migrate`, `import from ConsensFlow 3`.
- Private strings: runtime `PII_DENY_PATTERNS` only, never committed.

JSON-LD (`src/core/structured-data.ts`): `#website`, `#app` (`SoftwareApplication`, **no `softwareVersion`**),
`#source`, and `https://ngvoicu.dev/#person` as author. `forbiddenKeys()` must return `[]` for every graph.

## Companion presentation contract (SPEC §6.1-8, providers-dev-sme rules)

- Framing: *"optional MIT companion tools by the same author"*. Never "partner" or "partnership".
- Keep verbatim: *"None of these are required — every harness works directly with its own login or API key, and
  ConsensFlow 4 never proxies model traffic."* Reuse the ConsensFlow 4 `README.md` companion wording.
- Order: **pi-cache-keeper** (standalone; its four benefits in the README's order: cache warming timed by
  providers.dev published lifetimes, compacting from the warm cache before expiry, compacting at a context
  threshold, optional guarded keeper-pinning with Provimux via pi-provimux) → **Provimux + pi-provimux** (API keys
  first, credit CLIProxyAPI, no migration promise, at most one neutral sentence about subscription logins) →
  **providers.dev**.
- Write "Pi" capitalized. No savings figures.

## Owner gates

- **Owner Gate 1:** the owner approves the raw `.shots-masters/` set (after the `tesseract` OCR PII gate) before any
  shot is imported into the site. `.shots-masters/` is never committed.
- **Owner Gate 2:** the owner explicitly approves any `git push`, any GitHub Pages change, and any live Cloudflare
  deploy (production only; there is no staging Worker). Until then: local commits, `--dry-run` and `wrangler dev` only.

## Dual-remote sync

- Remotes: `upstream` = `https://github.com/ngvoicu/consensflow-site.git` (GitHub; Pages is disabled);
  `origin` = `ssh://git@zeenas:2222/ngvoicu/consensflow-site.git` (NAS).
- Pull `upstream` first (`git fetch --multiple origin upstream`), then fast-forward `main`; never merge-commit a sync.
- Push `upstream` first, then `origin`. Fast-forward only. Never `--force`, never rewrite history, never
  `git reset` / `git stash` / `git clean` shared work.
- GitHub Pages is disabled (WEB-12); the Worker alone serves `consensflow.ngvoicu.dev`. Do not re-add `CNAME`.

## Ports & safety

- Preview and dev on `--port 8791`. **Never** use ports `8317` or `8787`.
- Never touch `/Applications/ConsensFlow 4.app`, `~/.consensflow`, `~/.consensflow4`,
  `/Users/gabrielvoicu/Projects/ngvoicu/consensflow-trees/p2-b1-site-validator`, or user harness config/credential
  dirs (`~/.claude`, `~/.codex`, `~/.pi`, `~/.gemini`, `~/.config/devin`, `~/.config/muse`).
- Installer tests use temp dirs, `--dry-run` / `-DryRun`, and `CONSENSFLOW4_INSTALL_SOURCE`; verification keys are
  never overridable.
- `providers.dev/site` is a read-only reference. No `provimux/*` model and no `8317`/`8787` in screenshots.
- Never scan `~`, `~/Music`, or `~/Pictures`.

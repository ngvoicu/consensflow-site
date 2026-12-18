# consensflow-site

The website of **ConsensFlow 4**, served at [consensflow.ngvoicu.dev](https://consensflow.ngvoicu.dev). ConsensFlow 4
orchestrates a team of coding agents, each inside its own real terminal. The app itself is
[ngvoicu/consensflow-4](https://github.com/ngvoicu/consensflow-4) (MIT).

## Stack

- [Astro 7](https://astro.build), fully static (`trailingSlash: "always"`, directory format, external stylesheets).
- Tailwind v4 via `@tailwindcss/vite`; Geist and Geist Mono self-hosted.
- TypeScript 6 (strict) for pages, build scripts and the Worker.
- Cloudflare Workers (Free) with static assets: the Worker answers only page paths and retired paths; everything
  else is served as a static file.
- Vitest, ESLint and `astro check`.

## Scripts

```sh
npm install
npm run dev        # http://localhost:8791
npm run build      # static site in dist/
npm run preview    # wrangler dev on port 8791
npm run check      # lint + typecheck + tests
```

Node 24 or later is required.

For local verification of canonical headers and redirects, run `npm run preview -- --infer-origin-from-routes=false`
after building, then `node scripts/smoke-live.ts http://127.0.0.1:8791` from another terminal.
The flag keeps Wrangler’s local proxy from rewriting production links to the preview address.

## Layout

| Path | Contents |
|---|---|
| `src/pages/` | Home, product guides, comparisons, policy pages and 404 |
| `src/core/` | Pure shared modules: content negotiation, markdown twins, JSON-LD, cache lifetimes |
| `src/data/` | Generated release data and the site's own data files |
| `public/` | Static files: icons, harness icons, install scripts |
| `scripts/` | Build and check scripts |
| `worker/` | The Cloudflare Worker |
| `tests/` | Vitest suites |

## Icons

- `public/favicon.svg`, `favicon.ico`, `favicon.png` (32×32), `apple-touch-icon.png` (180×180), `mark.png` (512×512):
  the ConsensFlow 4 app icon, from `apps/ui/public/favicon.svg` and `apps/desktop/icons/icon.{ico,png}` in the app
  repository.
- `public/harness-icons/`: `claude-code.svg`, `codex.png`, `devin-on-light.svg`, `devin-on-dark.svg`, `muse-code.svg`
  and `pi.svg` are each vendor's own file, byte for byte as downloaded on 2026-11-01. Their sources and each vendor's
  brand terms are recorded in this README as of commit `757b870` (`git show 757b870:README.md`).
- `public/harness-icons/antigravity.svg` is a minimal monochrome mark drawn for this site (`currentColor`), not a
  vendor file.

## Remotes

`main` lives on two remotes: `upstream` (GitHub) and `origin` (a private mirror). Sync from `upstream` first and
push to `upstream`, then `origin`, fast-forward only. Agents: see `AGENTS.md`.

## License

The site's code follows the ConsensFlow 4 project's MIT license. ConsensFlow and the harness names and icons belong
to their respective owners.

// How long a browser or any other cache may keep what the site answers (SPEC §5.2). The Worker (worker/index.ts) sets
// these on the responses it answers; public/_headers sets the same values on static files. Nothing here is a cache of
// the Worker's own. Adapted from providers.dev/site/src/core/cache-control.ts.

/** A page's HTML: five minutes, then served while it is checked again for up to an hour (the daily pin redeploys). */
export const PAGE_CACHE = "public, max-age=300, stale-while-revalidate=3600";

/** A page's markdown twin: the same lifetime as the page it mirrors. */
export const TWIN_CACHE = PAGE_CACHE;

/** A retired ConsensFlow 3 path, answered `410 Gone` (with `noindex`): a day. */
export const RETIRED_CACHE = "public, max-age=86400";

/** `/install.sh` and `/install.ps1`: five minutes, so a new installer reaches every one-liner quickly. */
export const INSTALL_SCRIPT_CACHE = "public, max-age=300";

/** A file whose name carries a hash of its content (`/_astro/*`, `/screens/*`): it never changes under that name. */
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

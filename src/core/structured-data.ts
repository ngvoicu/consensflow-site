// The site's structured data (JSON-LD, schema.org): one @graph per page, claiming nothing the page does not show.
// SPEC §5.3: the website, the application (no softwareVersion: versions live only in release data), its source code,
// and the owner as author. SPEC §2: no rating, review, offer, award, founder or interaction counts, ever
// (FORBIDDEN_JSON_LD_KEYS; `forbiddenKeys` finds any). Adapted from providers.dev/site/src/core/structured-data.ts.
import screensJson from "../data/screens.json" with { type: "json" };
import {
  canonicalUrl,
  GUIDE_DATES,
  PRODUCT_NAME,
  RELEASES_URL,
  REPOSITORY_URL,
  SITE_ORIGIN,
  type GuidePath,
  type PagePath,
} from "./product-agents.ts";

export type JsonLd = Record<string, unknown>;

export const WEBSITE_ID = `${SITE_ORIGIN}/#website`;
export const APP_ID = `${SITE_ORIGIN}/#app`;
export const SOURCE_ID = `${SITE_ORIGIN}/#source`;
/** The owner's identity, as his own site gives it. */
export const PERSON_ID = "https://ngvoicu.dev/#person";

export const LICENSE_URL = `${REPOSITORY_URL}/blob/main/LICENSE`;
export const OPERATING_SYSTEMS = "macOS 11.0 or later; Windows 10 build 19041 or later";
export const HERO_SCREENSHOT_URL = new URL(screensJson.screens["hero-team"].webpSrc, SITE_ORIGIN).toString();

/** Keys that never appear anywhere in the site's JSON-LD (SPEC §2). */
export const FORBIDDEN_JSON_LD_KEYS = ["founder", "offers", "aggregateRating", "review", "award", "interactionStatistic"] as const;

const author = { "@id": PERSON_ID };

export const PERSON: JsonLd = {
  "@type": "Person",
  "@id": PERSON_ID,
  name: "Gabriel Voicu",
  url: "https://ngvoicu.dev/",
  sameAs: ["https://github.com/ngvoicu"],
};

export const WEBSITE: JsonLd = {
  "@type": "WebSite",
  "@id": WEBSITE_ID,
  name: PRODUCT_NAME,
  url: `${SITE_ORIGIN}/`,
  inLanguage: "en",
  publisher: author,
  about: { "@id": APP_ID },
};

export const APP: JsonLd = {
  "@type": "SoftwareApplication",
  "@id": APP_ID,
  name: PRODUCT_NAME,
  description:
    "Open-source desktop app for coordinating an AI engineering team around a shared task board in unmodified CLI terminals, with native specs, project memory, clean task sessions, browser and desktop verification, and quota recovery.",
  url: `${SITE_ORIGIN}/`,
  image: `${SITE_ORIGIN}/mark.png`,
  screenshot: HERO_SCREENSHOT_URL,
  downloadUrl: RELEASES_URL,
  applicationCategory: "DeveloperApplication",
  operatingSystem: OPERATING_SYSTEMS,
  license: LICENSE_URL,
  isAccessibleForFree: true,
  sameAs: [REPOSITORY_URL],
  codeRepository: REPOSITORY_URL,
  author,
};

export const SOURCE: JsonLd = {
  "@type": "SoftwareSourceCode",
  "@id": SOURCE_ID,
  name: PRODUCT_NAME,
  codeRepository: REPOSITORY_URL,
  url: REPOSITORY_URL,
  license: LICENSE_URL,
  targetProduct: { "@id": APP_ID },
  author,
};

/** The nodes every page carries: the website, the application, its source code and the owner. */
export function siteGraph(): JsonLd[] {
  return [WEBSITE, APP, SOURCE, PERSON];
}

/** What a page node says of its page: its title and description, as its <title> and meta description write them. */
export interface PageInfo {
  path: PagePath;
  title: string;
  description: string;
  ogImage?: string;
}

const PAGE_OG_IMAGE: Readonly<Partial<Record<PagePath, string>>> = {
  "/": "/og/default.png",
  "/compare/": "/og/compare.png",
  "/privacy/": "/og/default.png",
  "/code-signing/": "/og/default.png",
};

export function breadcrumbId(path: PagePath): string {
  return `${canonicalUrl(path)}#breadcrumb`;
}

/** BreadcrumbList node for subpages (`Home → <Page>`, or `Home → Compare → <Page>`), or null on `/`. */
export function breadcrumbNode(page: PageInfo): JsonLd | null {
  if (page.path === "/") return null;
  const url = canonicalUrl(page.path);
  let label = page.title;
  for (const suffix of [` \u2014 ${PRODUCT_NAME}`, ` | ${PRODUCT_NAME}`]) {
    if (label.endsWith(suffix)) {
      label = label.slice(0, -suffix.length);
      break;
    }
  }
  label = label.trim() || page.path.slice(1, -1);
  const items: JsonLd[] = [{ "@type": "ListItem", position: 1, name: "Home", item: canonicalUrl("/") }];
  if (page.path.startsWith("/compare/") && page.path !== "/compare/") {
    items.push({ "@type": "ListItem", position: 2, name: "Compare", item: canonicalUrl("/compare/") });
    items.push({ "@type": "ListItem", position: 3, name: label, item: url });
  } else {
    items.push({ "@type": "ListItem", position: 2, name: label, item: url });
  }
  return {
    "@type": "BreadcrumbList",
    "@id": breadcrumbId(page.path),
    itemListElement: items,
  };
}

function guideModifiedDate(path: PagePath): string | undefined {
  return path in GUIDE_DATES ? GUIDE_DATES[path as GuidePath] : undefined;
}

/** A page of the site: part of the website, about the application. */
export function webPageNode(page: PageInfo): JsonLd {
  const url = canonicalUrl(page.path);
  const ogUrl = new URL(page.ogImage ?? PAGE_OG_IMAGE[page.path] ?? "/og/default.png", SITE_ORIGIN).toString();
  const dateModified = guideModifiedDate(page.path);
  return {
    "@type": "WebPage",
    "@id": url,
    url,
    name: page.title,
    description: page.description,
    inLanguage: "en",
    isPartOf: { "@id": WEBSITE_ID },
    about: { "@id": APP_ID },
    ...(dateModified ? { dateModified } : {}),
    ...(page.path === "/" ? { mainEntity: { "@id": APP_ID } } : { breadcrumb: { "@id": breadcrumbId(page.path) } }),
    primaryImageOfPage: {
      "@type": "ImageObject",
      url: ogUrl,
      contentUrl: ogUrl,
      width: 1200,
      height: 630,
    },
  };
}

/** A page's whole graph: the site's nodes, any subpage breadcrumb, then the page. */
export function pageGraph(page: PageInfo): JsonLd[] {
  const breadcrumb = breadcrumbNode(page);
  return [...siteGraph(), ...(breadcrumb ? [breadcrumb] : []), webPageNode(page)];
}

/**
 * A <script type="application/ld+json"> of one graph (the only inline script the CSP allows). `<`, `>` and `&` are
 * written as escapes, so that no value can end the script or start a comment; the JSON reads the same.
 */
export function jsonLdScript(graph: readonly JsonLd[]): string {
  const json = JSON.stringify({ "@context": "https://schema.org", "@graph": graph })
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `<script type="application/ld+json">${json}</script>`;
}

/** Every forbidden key (SPEC §2) found anywhere in a JSON-LD value, as `path.to.key`; empty when there is none. */
export function forbiddenKeys(value: unknown, at = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => forbiddenKeys(item, `${at}[${index}]`));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...((FORBIDDEN_JSON_LD_KEYS as readonly string[]).includes(key) ? [`${at}.${key}`] : []),
    ...forbiddenKeys(child, `${at}.${key}`),
  ]);
}

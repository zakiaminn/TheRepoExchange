// the site's absolute origin, for anything seo or sharing related: metadataBase,
// canonicals, the sitemap, json-ld, og image urls. defaults to therepo.exchange, and
// NEXT_PUBLIC_SITE_URL overrides it so preview deploys can canonicalise to themselves
export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL ?? "https://therepo.exchange"
).replace(/\/$/, "");

export const SITE_NAME = "The Repo Exchange";
export const SITE_SHORT = "TRX";

// the homepage's title after the name, same words as the landing headline
export const SITE_TAGLINE = "A market in open source";

// other names people search for the site by, for the json-ld alternateName
export const SITE_ALIASES = [SITE_SHORT, "therepo.exchange", "TheRepoExchange"];

// the site's source code, and who built it
export const SOURCE_URL = "https://github.com/zakiaminn/TheRepoExchange";
export const AUTHOR_URL = "https://github.com/zakiaminn";

// public profiles that belong to the site, for the json-ld sameAs
export const SITE_PROFILES = [SOURCE_URL];

// the default meta description, also used in the json-ld. it opens with the name so a
// search for the name can use it as the snippet
export const SITE_DESCRIPTION =
  "The Repo Exchange is a market in open source. Listings are priced every hour from public GitHub activity. Trading is simulated.";

// absolute url for a site-relative path, e.g. `abs("/asset/x/y")`
export function abs(path = "/"): string {
  return `${SITE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

// the path, query and hash of an address on this site, and "/" for any other address or one that
// can't be read. it's parsed the way a browser does it, and always comes back with one leading slash
export function sitePath(address: string | null | undefined): string {
  try {
    const url = new URL(address ?? "/", SITE_URL);
    const path = url.pathname + url.search + url.hash;
    return url.origin === new URL(SITE_URL).origin && /^\/(?!\/)/.test(path) ? path : "/";
  } catch {
    return "/";
  }
}

// whether github could have a repo by this name: owners are up to 39 letters, digits and hyphens,
// repos up to 100 letters, digits, dots, hyphens and underscores
export function isRepoName(owner: string, repo: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) && /^(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i.test(repo);
}

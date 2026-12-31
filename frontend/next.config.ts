import type { NextConfig } from "next";

// what a page may load, and which addresses it may talk to: the site itself, the ledger,
// supabase, google's sign-in button and cloudflare's bot check
function contentSecurityPolicy(): string {
  const ledger = new URL(process.env.NEXT_PUBLIC_API_URL!).origin;
  const supabase = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin;
  const google = "https://accounts.google.com/gsi/";
  const cloudflare = "https://challenges.cloudflare.com";

  const allowed = {
    "default-src": ["'self'"],
    // next puts each page's data in inline scripts, which are different on every page. react only
    // uses eval in development
    "script-src": [
      "'self'",
      "'unsafe-inline'",
      google,
      cloudflare,
      ...(process.env.NODE_ENV === "development" ? ["'unsafe-eval'"] : []),
    ],
    // scripts written into an element's attributes, like onclick="". the site has none
    "script-src-attr": ["'none'"],
    "style-src": ["'self'", "'unsafe-inline'", google],
    "img-src": ["'self'", "data:"],
    "connect-src": ["'self'", ledger, supabase, google],
    "frame-src": [google, cloudflare],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return Object.entries(allowed)
    .map(([kind, sources]) => `${kind} ${sources.join(" ")}`)
    .join("; ");
}

// mostly just security headers here, next.js doesn't set these by default and there's
// no backend framework (like express) in front of the frontend to add them for us
const nextConfig: NextConfig = {
  // turbopack's on-disk cache is off for builds and dev. vercel restores .next/cache
  // between deploys, and a build from that cache can pair new javascript with a stale
  // globals.css. a cold compile is a few seconds slower and always matches the source
  experimental: {
    turbopackFileSystemCacheForBuild: false,
    turbopackFileSystemCacheForDev: false,
  },
  async headers() {
    return [
      {
        source: "/:path*", // applies to literally every route in the app
        headers: [
          {
            // stops the site from being loaded in an iframe on someone else's page,
            // protects against clickjacking
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            // stops the browser from trying to guess a file's content type, which can
            // be used to sneak scripts past filters that only check the declared type
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            // only send the full referrer url on same-origin requests, trimmed down to
            // just the origin for cross-origin ones so we don't leak full urls elsewhere
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "X-DNS-Prefetch-Control",
            value: "on",
          },
          {
            // forces https for 2 years (in seconds), including subdomains, and opts into
            // browser hsts preload lists
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          {
            // we don't need any of these apis, so just turn them off entirely rather than
            // leaving the door open
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          {
            // report-only: the browser lists what the policy would block in its console, and
            // blocks nothing
            key: "Content-Security-Policy-Report-Only",
            value: contentSecurityPolicy(),
          },
        ],
      },
    ];
  },
};

export default nextConfig;

import { createHash } from "node:crypto";
import { cookies } from "next/headers";
import type { DiscoveryResponse } from "@/lib/api";
import { FRESH_MS, type ListingsCopy } from "@/lib/listings";

// when the ledger sent an answer. the date header next keeps with it says when, and the age header
// how many seconds a cache in between had it before that
function sentAt(res: Response): number {
  const kept = Number(res.headers.get("age")) || 0;
  return (Date.parse(res.headers.get("date") ?? "") || 0) - kept * 1000;
}

// the listings, fetched on the server so the first html already has prices in it. next's data
// cache keeps the last good response and refreshes it in the background, so a slow or cold ledger
// only costs the timeout when there's nothing cached. after a quiet hour, or with the ledger
// down, that response is old, and `age` says how old
export async function discoverySnapshot(): Promise<ListingsCopy | null> {
  try {
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/discovery`, {
      next: { revalidate: FRESH_MS / 1000 },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const listings = (await res.json()) as DiscoveryResponse;
    if (Object.keys(listings).length === 0) return null;
    const at = sentAt(res);
    return { listings, sentAt: at, age: Math.max(0, Date.now() - at) };
  } catch {
    return null;
  }
}

// the names of every listed repo, as the ledger hashes them, and whether they're recent
async function askListed(how: RequestInit): Promise<{ names: Set<string>; fresh: boolean } | null> {
  try {
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/listed`, {
      ...how,
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    return { names: new Set<string>(await res.json()), fresh: Date.now() - sentAt(res) < FRESH_MS };
  } catch {
    return null;
  }
}

// next's copy of the names, or new ones if that's from before a quiet spell. with the ledger down an
// old copy still counts, and it's null when there's no copy either
async function listedNames(): Promise<Set<string> | null> {
  const kept = await askListed({ next: { revalidate: FRESH_MS / 1000 } });
  if (kept?.fresh) return kept.names;
  return ((await askListed({ cache: "no-store" })) ?? kept)?.names ?? null;
}

let listed: { at: number; names: Promise<Set<string> | null> } | null = null;

// whether a repo is on the main listings or on someone's own, or null when that can't be told.
// everyone who asks this server within a minute gets it from the same names, so the ledger hears
// from it at most twice a minute however many repos are asked about
export async function isListed(owner: string, repo: string): Promise<boolean | null> {
  if (!listed || Date.now() - listed.at >= FRESH_MS) listed = { at: Date.now(), names: listedNames() };
  const names = await listed.names;
  const name = `${owner}/${repo}`.toLowerCase();
  return names && names.has(createHash("sha256").update(name).digest("hex").slice(0, 12));
}

// whether the ledger offers demo accounts. it says no while supabase doesn't take anonymous
// sign-ins, and a ledger that can't be asked counts as a no
export async function demoOffered(): Promise<boolean> {
  try {
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/demo`, {
      next: { revalidate: 60 },
      signal: AbortSignal.timeout(3000),
    });
    return res.ok && (await res.json()).available === true;
  } catch {
    return false;
  }
}

// whether the request carries a supabase session cookie. it's only a hint for the first
// render: the browser reads the session itself, and the ledger checks its token before it sends
// anything private
export async function hasSessionCookie(): Promise<boolean> {
  const store = await cookies();
  return store.getAll().some((c) => c.name.startsWith("sb-") && c.name.includes("-auth-token"));
}

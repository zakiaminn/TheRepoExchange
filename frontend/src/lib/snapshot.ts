import { cookies } from "next/headers";
import type { DiscoveryResponse } from "@/lib/api";
import { FRESH_MS, type ListingsCopy } from "@/lib/listings";

// the listings, fetched on the server so the first html already has prices in it. next's data
// cache keeps the last good response and refreshes it in the background, so a slow or cold ledger
// only costs the timeout when there's nothing cached. after a quiet hour, or with the ledger
// down, that response is old. the date header kept with it says how old, and the age header how
// many seconds a cache in between had it before that
export async function discoverySnapshot(): Promise<ListingsCopy | null> {
  try {
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/discovery`, {
      next: { revalidate: FRESH_MS / 1000 },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const listings = (await res.json()) as DiscoveryResponse;
    if (Object.keys(listings).length === 0) return null;
    const kept = Number(res.headers.get("age")) || 0;
    const sentAt = (Date.parse(res.headers.get("date") ?? "") || 0) - kept * 1000;
    return { listings, sentAt, age: Math.max(0, Date.now() - sentAt) };
  } catch {
    return null;
  }
}

let board: { at: number; names: Promise<Set<string>> } | null = null;

async function boardNames(): Promise<Set<string>> {
  const copy = await discoverySnapshot();
  return new Set(Object.values(copy?.listings ?? {}).flat().map((row) => row.ticker.toLowerCase()));
}

// whether a repo is on the main listings. the names are read once a minute and shared by everyone
// who asks this server in between. nothing is on them when there's no copy of the listings
export async function isOnBoard(owner: string, repo: string): Promise<boolean> {
  if (!board || Date.now() - board.at >= FRESH_MS) board = { at: Date.now(), names: boardNames() };
  return (await board.names).has(`${owner}/${repo}`.toLowerCase());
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

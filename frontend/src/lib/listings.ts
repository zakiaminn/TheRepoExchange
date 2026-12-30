import type { DiscoveryResponse } from "@/lib/api";

// the server's copy of the listings, sent along in the html. `sentAt` is when the ledger sent
// it, and `age` is how many ms old it was when the page was made
export type ListingsCopy = { listings: DiscoveryResponse; sentAt: number; age: number };

// how old a copy can be before a page that opens with it asks for a new one. the server keeps its
// own copy for as long, but it can hand out an older one while it gets the next
export const FRESH_MS = 60 * 1000;

// a request that's been out for longer than this isn't waited for by anyone new
const WAIT_MS = 30 * 1000;

// the newest listings this tab has and when they're from, for everything that shows or searches
// them, and the request for newer ones while there is one
let newest: { listings: DiscoveryResponse; at: number } | null = null;
let asking: { at: number; answer: Promise<DiscoveryResponse> } | null = null;

// when the ledger sent the last copy taken from the server. the back button can bring a page back
// with the copy it had, and that copy's age was only right the first time
let lastSentAt = 0;

// what a page draws first: the server's copy, or what this tab already has if that's newer
export function firstListings(copy: ListingsCopy | null): DiscoveryResponse | null {
  if (typeof window === "undefined") return copy?.listings ?? null;
  if (copy && (!newest || copy.sentAt > lastSentAt)) {
    lastSentAt = copy.sentAt;
    const at = Date.now() - copy.age;
    if (!newest || at > newest.at) newest = { listings: copy.listings, at };
  }
  return newest?.listings ?? null;
}

// the listings, from this tab's newest copy if it's under `maxAge` ms old and from the ledger if
// it isn't. everyone who asks while a request is out gets its answer
export function getListings(maxAge = 0): Promise<DiscoveryResponse> {
  const now = Date.now();
  if (newest && now - newest.at < maxAge) return Promise.resolve(newest.listings);
  if (asking && now - asking.at < WAIT_MS) return asking.answer;

  const request = { at: now, answer: askLedger(now) };
  asking = request;
  const done = () => {
    if (asking === request) asking = null;
  };
  request.answer.then(done, done);
  return request.answer;
}

async function askLedger(at: number): Promise<DiscoveryResponse> {
  const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/discovery`);
  if (!res.ok) throw new Error(String(res.status));
  const listings: DiscoveryResponse = await res.json();
  if (Object.keys(listings).length > 0 && (!newest || at > newest.at)) newest = { listings, at };
  return listings;
}

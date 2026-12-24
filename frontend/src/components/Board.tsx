"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "@/utils/supabase/client";
import { LandingPage } from "@/components/LandingPage";
import { Toast, ToastMessage } from "@/components/Toast";
import { ConfirmTradeModal } from "@/components/ConfirmTradeModal";
import { MiniSparkline } from "@/components/MiniSparkline";
import { SectionRule, Empty, Skeleton, SkeletonBoard } from "@/components/ui";
import { ListingMorph } from "@/components/ListingMorph";
import { useDemo, DemoButton, DemoNote } from "@/components/Demo";
import type { DiscoveryResponse } from "@/lib/api";
import { usePriceRefresh } from "@/lib/usePriceRefresh";
import { usd, pct, count, countCompact, change, toneClass, tickerParts, plural, pricedTime } from "@/lib/format";
import { SECTIONS, COLUMNS, LABELS, STATE, ERROR, ORDER, BOARD, AUTH } from "@/lib/copy";

type Repository = {
  ticker: string;
  current_price: number;
  description: string;
  category: string;
  raw_stars: number;
  priced_at?: string | null;
  sparkline: number[];
};

type Holding = {
  ticker: string;
  shares: number;
  average_price: number | string;
  current_price: number | string;
};

// the open order ticket. `notice` says why its price changed
type PendingTrade = { ticker: string; quantity: number; price: number; notice?: string | null } | null;

// prices are recalculated every hour, so two hours without one means an update was missed
const LATE_MS = 2 * 60 * 60 * 1000;

// the signed-in user and what they added and hold, kept while moving between pages. coming back
// then draws the whole list at once, so the browser can return to the old scroll position
type Account = { userId: string | null; mine: Repository[]; portfolio: Holding[] };
let account: Account = { userId: null, mine: [], portfolio: [] };

// the latest time any listing was priced, or null if the feed doesn't say
function newestPricing(repos: Repository[]): Date | null {
  const times = repos.map((r) => Date.parse(r.priced_at ?? "")).filter(Number.isFinite);
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

// the listings: the market overview, one board per category, then your positions. anyone can
// read it, and trading needs an account. on the home page (`landing`) visitors get the landing
// page instead. each row has one buy button, and quantity gets set in the order ticket.
// `initial` is the server's snapshot of the listings, so the first paint has prices, and
// `maybeSignedIn` says whether the request had a session cookie. without one there's no
// session to wait for, so a visitor gets the page straight away
export function Board({
  landing = false,
  initial = null,
  maybeSignedIn = true,
}: {
  landing?: boolean;
  initial?: DiscoveryResponse | null;
  maybeSignedIn?: boolean;
}) {
  const [discovery, setDiscovery] = useState<Record<string, Repository[]>>(
    () => (initial ?? {}) as Record<string, Repository[]>
  );
  const [message, setMessage] = useState<ToastMessage>(null);
  const [pending, setPending] = useState<PendingTrade>(null);
  const [processing, setProcessing] = useState(false);
  const [mine, setMine] = useState<Repository[]>(account.mine);

  const [userId, setUserId] = useState<string | null>(account.userId);
  const [initializing, setInitializing] = useState(maybeSignedIn && account.userId === null);
  const [balance, setBalance] = useState<number | null>(null);
  const [portfolio, setPortfolio] = useState<Holding[]>(account.portfolio);

  // the tick: last seen mark per listing, so a poll can tell which figures
  // actually moved and flash only those
  const lastMarks = useRef<Record<string, number>>(
    Object.fromEntries(
      Object.values(initial ?? {}).flat().map((r) => [r.ticker, Number(r.current_price)])
    )
  );
  const [flash, setFlash] = useState<Record<string, "pos" | "neg">>({});

  // when the prices on screen were calculated, when the page last asked for new ones, and
  // whether that failed
  const [pricedAt, setPricedAt] = useState<Date | null>(() =>
    newestPricing(Object.values(initial ?? {}).flat() as Repository[])
  );
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [feedDown, setFeedDown] = useState(false);

  const supabase = createClient();
  const router = useRouter();
  const demo = useDemo("/listings");

  useEffect(() => {
    const check = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      const id = user?.id ?? null;
      // someone else, or nobody: what was kept belongs to the last account
      if (id !== account.userId) {
        account = { userId: id, mine: [], portfolio: [] };
        setMine([]);
        setPortfolio([]);
      }
      setUserId(id);
      setInitializing(false);
    };
    check();
  }, [supabase.auth]);

  const fetchBalance = async () => {
    if (!userId) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/balance/${userId}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (res.ok) setBalance(Number((await res.json()).balance));
    } catch {
      console.error(ERROR.ledger);
    }
  };

  const fetchPortfolio = async () => {
    if (!userId) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/portfolio/${userId}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) return;
      account.portfolio = (await res.json()).portfolio || [];
      setPortfolio(account.portfolio);
    } catch {
      console.error(ERROR.ledger);
    }
  };

  // the listings you added yourself, which only show on your board. returns them too
  const fetchMine = async (): Promise<Repository[]> => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return [];
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/listings/mine`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) return [];
      const listings: Repository[] = (await res.json()).listings || [];
      account.mine = listings;
      setMine(listings);
      return listings;
    } catch {
      console.error(ERROR.ledger);
      return [];
    }
  };

  // the main listings. returns them too, or null if the ledger can't be reached
  const fetchDiscovery = async (): Promise<Repository[] | null> => {
    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/discovery`);
      if (!res.ok) throw new Error(String(res.status));
      const data: Record<string, Repository[]> = await res.json();
      const repos = Object.values(data).flat();
      setDiscovery(data);
      setPricedAt(newestPricing(repos));
      setFeedDown(false);

      // work out which marks moved since the last time and flash just those. the number
      // itself changes straight away and only the cell animates
      const moved: Record<string, "pos" | "neg"> = {};
      repos.forEach((r) => {
        const prev = lastMarks.current[r.ticker];
        const now = Number(r.current_price);
        if (prev !== undefined && now !== prev) moved[r.ticker] = now > prev ? "pos" : "neg";
        lastMarks.current[r.ticker] = now;
      });
      if (Object.keys(moved).length > 0) {
        setFlash(moved);
        window.setTimeout(() => setFlash({}), 900);
      }
      return repos;
    } catch {
      setFeedDown(true);
      console.error(ERROR.engine);
      return null;
    } finally {
      setCheckedAt(new Date());
    }
  };

  // every price on the page: the main listings and your own
  const refreshPrices = async (): Promise<Repository[] | null> => {
    const [listed, own] = await Promise.all([fetchDiscovery(), userId ? fetchMine() : []]);
    return listed && [...listed, ...own];
  };

  // on the home page a visitor sees the landing page, which loads its own prices
  usePriceRefresh(async () => (await refreshPrices()) !== null, {
    on: userId !== null || !landing,
    key: userId ?? "",
  });

  useEffect(() => {
    if (!userId) return;
    const loadAccount = async () => {
      await Promise.all([fetchPortfolio(), fetchBalance()]);
    };
    loadAccount();
  }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps

  // opens at the price on the board, which can be a few minutes old, and gets the current one
  // straight away. if it's different, the ticket changes to it and says so
  const openTicket = async (trade: NonNullable<PendingTrade>) => {
    setPending(trade);
    const repo = (await refreshPrices())?.find((r) => r.ticker === trade.ticker);
    const price = Number(repo?.current_price ?? trade.price);
    if (price === trade.price) return;
    setPending((p) =>
      p?.ticker === trade.ticker && p.price === trade.price
        ? { ...p, price, notice: ORDER.repriced(usd(price)) }
        : p
    );
  };

  const confirmTrade = async () => {
    if (!pending || !userId) return;
    const { ticker, quantity, price } = pending;

    setProcessing(true);
    setMessage(null);
    setPending({ ...pending, notice: null });
    let keepOpen = false;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error("no session");
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/buy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ ticker, shares: quantity, expectedPrice: Number(price) }),
      });
      const result = await res.json();

      if (res.ok) {
        setMessage({ text: ORDER.filled("BUY", quantity, result.ticker ?? ticker, usd(result.price ?? price)), type: "success" });
        fetchBalance();
        fetchPortfolio();
        fetchMine();
      } else if (res.status === 409 && typeof result.price === "number") {
        // the price moved: the ticket stays open at the new price with the reason in it
        keepOpen = true;
        setPending((p) => p && { ...p, price: result.price, notice: result.error });
      } else {
        setMessage({ text: ORDER.rejected(result.error), type: "error" });
      }
    } catch {
      setMessage({ text: ERROR.ledgerRefused, type: "error" });
    } finally {
      setProcessing(false);
      if (!keepOpen) setPending(null);
    }
  };

  if (initializing) {
    return (
      <div className="flex-1">
        <main className="mx-auto w-full max-w-[76rem] px-5 py-10 sm:px-8 sm:py-12">
          <div className="mb-12 border-b border-rule-2 pb-6">
            <Skeleton className="h-3 w-24" />
            <div className="mt-6 flex flex-wrap items-end justify-between gap-6">
              <div className="space-y-3">
                <Skeleton className="h-10 w-64 max-w-full" />
                <Skeleton className="h-4 w-52" />
              </div>
              <div className="space-y-2 text-right">
                <Skeleton className="ml-auto h-3 w-28" />
                <Skeleton className="ml-auto h-7 w-40" />
              </div>
            </div>
          </div>
          <SkeletonBoard rows={8} />
        </main>
      </div>
    );
  }

  if (!userId && landing) return <LandingPage initial={initial} />;

  // buying needs an account, so a visitor's buy button goes to sign in and comes back here
  const buy = (trade: NonNullable<PendingTrade>) => {
    if (userId) openTicket(trade);
    else router.push(`/login?next=${encodeURIComponent("/listings")}`);
  };

  // dedupe by ticker inside each category, since the feed can return the same repo twice.
  // your own listings go last as their own section
  const sections = Object.entries(discovery);
  if (mine.length > 0) sections.push([BOARD.yours, mine]);
  const categories = sections.map(([cat, repos]) => {
    const seen = new Set<string>();
    const unique = repos.filter((r) => {
      const key = r.ticker.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return [cat, unique] as [string, Repository[]];
  });
  const morphed = new Set<string>();
  const totalListings = categories.reduce((n, [, repos]) => n + repos.length, 0);

  const late = pricedAt !== null && checkedAt !== null && checkedAt.getTime() - pricedAt.getTime() > LATE_MS;

  // the masthead figures, derived from the same quotes as the board below:
  //   listedValue     every listing's mark, summed
  //   positionsValue  your holdings at the live quote, or at the price that came with the
  //                   portfolio for anything not on the feed
  const marks: Record<string, number> = {};
  categories.forEach(([, repos]) => repos.forEach((r) => { marks[r.ticker] = Number(r.current_price); }));
  const listedValue = Object.values(marks).reduce((s, m) => s + m, 0);
  const positionsValue = portfolio.reduce((s, h) => s + h.shares * (marks[h.ticker] ?? Number(h.current_price)), 0);

  // the index strip: ruled cells, the market first, then your account when you have one
  const indexCells: { label: string; value: string; sub: string }[] = [
    { label: LABELS.listedValue, value: usd(listedValue), sub: "all prices, summed" },
    { label: SECTIONS.listings, value: count(totalListings), sub: "tracked" },
    ...(userId
      ? [
          { label: LABELS.purchasingPower, value: balance !== null ? usd(balance) : "-", sub: "cash" },
          { label: LABELS.positionsValue, value: usd(positionsValue), sub: portfolio.length ? `${count(portfolio.length)} held` : "none held" },
        ]
      : []),
  ];

  // vertical rules between columns (2-up on mobile, 4-up from lg) plus a top
  // rule under the mobile second row; the <dl>'s own border-y closes the band.
  const indexCellCls = (i: number) =>
    [
      "px-4 py-4 sm:px-5",
      i % 2 === 1 && "border-l border-rule",
      "lg:border-l lg:border-rule",
      i === 0 && "lg:border-l-0",
      i >= 2 && "border-t border-rule lg:border-t-0",
    ]
      .filter(Boolean)
      .join(" ");

  return (
    <div className="flex-1">
      <main className="mx-auto w-full max-w-[76rem] px-5 py-10 sm:px-8 sm:py-12">
        {/* overview: the size of the market, how many listings, what you can spend and
            what you hold, all priced off the same poll as the boards below */}
        <div className="mb-12">
          <SectionRule label={SECTIONS.market} className="mb-5" />
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1.5">
            <h1 className="display text-[clamp(1.75rem,3.4vw,2.5rem)] text-ink">
              {SECTIONS.board}
            </h1>
            <p className="text-[13px] text-ink-2" aria-live="off">
              {pricedAt === null || checkedAt === null ? (
                categories.length === 0 && STATE.quotes
              ) : (
                <>
                  {feedDown ? BOARD.feedDown : late ? BOARD.pricedLate : BOARD.priced}{" "}
                  {/* keyed on the time so the reading flashes when new prices come in */}
                  <time key={pricedAt.getTime()} dateTime={pricedAt.toISOString()} className="figure tick-read whitespace-nowrap text-ink">
                    {pricedTime(pricedAt, checkedAt)}
                  </time>
                </>
              )}
            </p>
          </div>

          <dl className={`mt-6 grid grid-cols-2 border-y border-rule-2 ${userId ? "lg:grid-cols-4" : ""}`}>
            {indexCells.map((c, i) => (
              <div key={c.label} className={indexCellCls(i)}>
                <dt className="label mb-2">{c.label}</dt>
                <dd className="figure text-xl leading-none text-ink sm:text-2xl">{c.value}</dd>
                <dd className="ref mt-1.5">{c.sub}</dd>
              </div>
            ))}
          </dl>

          {!userId && (
            <div className="mt-6">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
                <p className="text-[13px] text-ink-2">{BOARD.visitor}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Link href="/login?mode=signup" className="ctl ctl-primary ctl-sm">
                    {AUTH.signUp}
                  </Link>
                  <DemoButton demo={demo} className="ctl-sm" />
                  <Link href={`/login?next=${encodeURIComponent("/listings")}`} className="ctl ctl-sm">
                    {AUTH.signIn}
                  </Link>
                </div>
              </div>
              <DemoNote demo={demo} className="mt-3" />
            </div>
          )}
        </div>

        {/* the columns legend, which says what mark and Δ measure */}
        {categories.length > 0 && (
          <p className="ref mb-6 block">{BOARD.columnsNote}</p>
        )}

        {/* the boards, one per category */}
        {categories.length === 0 ? (
          <SkeletonBoard rows={8} />
        ) : (
          <div className="space-y-14">
            {/* a listing can sit in more than one category. only its first row gets
                the shared morph name, since a name can only be on the page once */}
            {categories.map(([category, repos]) => (
              <section key={category}>
                <SectionRule label={category} meta={plural(repos.length, "listing")} className="mb-5" />
                <div className="overflow-x-auto no-bar">
                  <table className="board min-w-0 sm:min-w-[40rem]">
                    <thead>
                      <tr>
                        <th>{COLUMNS.listing}</th>
                        <th className="text-right">{COLUMNS.mark}</th>
                        <th className="text-right" title="Move across each listing's last ten recorded marks">
                          {COLUMNS.change}
                        </th>
                        <th className="hidden text-right md:table-cell">{COLUMNS.stars}</th>
                        <th className="hidden w-[76px] sm:table-cell" />
                        <th className="w-[64px] sm:w-[92px]" />
                      </tr>
                    </thead>
                    <tbody>
                      {repos.map((repo) => {
                        const { owner, repo: name } = tickerParts(repo.ticker);
                        const delta =
                          repo.sparkline.length > 1
                            ? change(repo.sparkline[0], repo.sparkline[repo.sparkline.length - 1])
                            : null;
                        const tick = flash[repo.ticker];
                        const morph = !morphed.has(repo.ticker);
                        morphed.add(repo.ticker);

                        return (
                          <tr key={repo.ticker}>
                            <td className="max-w-0">
                              {/* one line per listing, with the name and owner inline */}
                              {/* full prefetch so the listing page can render in the
                                  same frame as the click, which is what lets its
                                  name morph out of this row */}
                              <Link
                                href={`/asset/${owner.toLowerCase()}/${name.toLowerCase()}`}
                                prefetch
                                className="group flex min-w-0 items-baseline gap-2"
                              >
                                <ListingMorph ticker={repo.ticker} morph={morph}>
                                  <span className="truncate text-[12px] font-medium uppercase text-ink sig">
                                    {name}
                                  </span>
                                </ListingMorph>
                                <span className="hidden truncate text-[11px] text-ink-3 sm:inline">
                                  {owner}
                                </span>
                              </Link>
                            </td>
                            <td className={`num text-[13px] text-ink ${tick ? `tick-${tick}` : ""}`}>
                              {usd(repo.current_price)}
                            </td>
                            <td className={`num text-[13px] ${toneClass(delta)}`}>
                              {delta === null ? "-" : pct(delta)}
                            </td>
                            <td className="num hidden text-[13px] text-ink-2 md:table-cell">
                              {countCompact(repo.raw_stars)}
                            </td>
                            <td className="hidden pr-3 text-right sm:table-cell">
                              <MiniSparkline
                                data={repo.sparkline}
                                positive={(delta ?? 0) >= 0}
                                className="inline-block align-middle"
                              />
                            </td>
                            <td className="pr-3 text-right">
                              <button
                                onClick={() =>
                                  buy({
                                    ticker: repo.ticker,
                                    quantity: 1,
                                    price: Number(repo.current_price),
                                  })
                                }
                                className="press rounded-full bg-brand px-3.5 py-1.5 text-[12px] font-medium leading-none text-brand-fg hover:brightness-95"
                                aria-label={`Buy ${repo.ticker}`}
                              >
                                {ORDER.buy}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            ))}
          </div>
        )}

        {/* positions */}
        {userId && (
          <section className="mt-16">
            <SectionRule
              label={SECTIONS.positions}
              meta={<Link href="/portfolio" className="link">All positions</Link>}
              className="mb-5"
            />
            <div className="panel">
              {portfolio.length === 0 ? (
                <Empty>{STATE.noPositions}</Empty>
              ) : (
                <div className="overflow-x-auto no-bar">
                  <table className="board min-w-[28rem]">
                    <thead>
                      <tr>
                        <th>{COLUMNS.listing}</th>
                        <th className="text-right">{COLUMNS.qty}</th>
                        <th className="text-right">{COLUMNS.avg}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {portfolio.map((h) => {
                        const { owner, repo } = tickerParts(h.ticker);
                        return (
                          <tr key={h.ticker}>
                            <td>
                              <Link
                                href={`/asset/${owner.toLowerCase()}/${repo.toLowerCase()}`}
                                className="text-[13px] text-ink sig"
                              >
                                {h.ticker}
                              </Link>
                            </td>
                            <td className="num text-[13px] text-ink">{count(h.shares)}</td>
                            <td className="num text-[13px] text-ink-2">{usd(h.average_price)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      <ConfirmTradeModal
        trade={pending && { action: "BUY", ...pending }}
        onQuantityChange={(q) => setPending((p) => p && { ...p, quantity: q })}
        balance={balance}
        processing={processing}
        notice={pending?.notice}
        onConfirm={confirmTrade}
        onCancel={() => setPending(null)}
      />

      <Toast message={message} />
    </div>
  );
}

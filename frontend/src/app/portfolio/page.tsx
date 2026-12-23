"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { createClient } from "@/utils/supabase/client";
import { SectionRule, Panel, Empty, Skeleton, SkeletonBoard, Delta, Notice } from "@/components/ui";
import { ListingMorph } from "@/components/ListingMorph";
import { usd, signedUsd, count, change, toneClass, tickerParts, plural } from "@/lib/format";
import { isDemo } from "@/lib/demo";
import { SECTIONS, COLUMNS, LABELS, PORTFOLIO, STATE, ERROR, DEMO } from "@/lib/copy";
import type { AccountResponse } from "@/lib/api";

// one part of the account's gain or loss, with a line on what it covers
function ProfitRow({ label, note, value, percent }: { label: string; note: string; value: number; percent?: number | null }) {
  return (
    <div className="flex items-baseline justify-between gap-8 border-b border-rule py-3">
      <dt className="min-w-0">
        <span className="block text-[13px] text-ink">{label}</span>
        <span className="mt-0.5 block prose-measure text-xs leading-relaxed text-ink-3">{note}</span>
      </dt>
      <dd className="shrink-0 text-right">
        <span className={`figure block text-[13px] ${toneClass(value)}`}>{signedUsd(value)}</span>
        {percent != null && <Delta value={percent} className="text-[11px]" />}
      </dd>
    </div>
  );
}

// the portfolio page, laid out like a brokerage statement: what the account is worth and what
// that's made of, where its gain or loss since it opened came from, then every position row by
// row. the totals come added up from the ledger
export default function PortfolioPage() {
  const [userId, setUserId] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);
  const [account, setAccount] = useState<AccountResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const supabase = createClient();

  useEffect(() => {
    const check = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        window.location.href = "/login?next=%2Fportfolio";
        return;
      }
      setDemo(isDemo(user));
      setUserId(user.id);
    };
    check();
  }, [supabase]);

  useEffect(() => {
    if (!userId) return;

    const load = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) { window.location.href = "/login?next=%2Fportfolio"; return; }
        const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/account`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const data = await res.json();
        if (res.ok) setAccount(data);
        else setFailure(data.error ?? PORTFOLIO.failed);
      } catch {
        setFailure(ERROR.ledgerRefused);
      } finally {
        setLoading(false);
      }
    };

    load();
  }, [userId, supabase.auth]);

  if (loading) {
    return (
      <div className="flex-1 pb-20">
        <main className="mx-auto w-full max-w-[64rem] px-5 py-10 sm:px-8 sm:py-12">
          <Skeleton className="h-3 w-24" />
          <div className="mt-8 border-b border-rule-2 pb-10">
            <Skeleton className="h-14 w-80 max-w-full" />
            <Skeleton className="mt-4 h-4 w-48" />
          </div>
          <div className="mt-10">
            <SkeletonBoard rows={5} />
          </div>
        </main>
      </div>
    );
  }

  if (!account) {
    return (
      <div className="flex-1 pb-20">
        <main className="mx-auto w-full max-w-[64rem] px-5 py-10 sm:px-8 sm:py-12">
          <SectionRule label={SECTIONS.summary} className="mb-10" />
          <Panel>
            <Empty>{failure ?? PORTFOLIO.failed}</Empty>
          </Panel>
        </main>
      </div>
    );
  }

  const { cash, positions, openStakes, netAssetValue, holdings } = account;
  const totalPct = change(account.startingCash, netAssetValue);
  const shareOf = (part: number) => (netAssetValue > 0 ? Math.min(1, Math.max(0, part / netAssetValue)) : 0);
  const invested = shareOf(positions + openStakes);

  return (
    <div className="flex-1 pb-20">
      <main className="mx-auto w-full max-w-[64rem] px-5 py-10 sm:px-8 sm:py-12">
        <SectionRule label={SECTIONS.summary} className="mb-10" />

        {demo && (
          <Notice tone="brand" className="mb-10">
            {holdings.length > 0 ? DEMO.portfolio : DEMO.portfolioEmpty}{" "}
            <Link href="/listings" className="link">
              {holdings.length > 0 ? DEMO.portfolioLink : DEMO.portfolioEmptyLink}
            </Link>.
          </Notice>
        )}

        {/* statement head: net asset value and its change since the account opened on the left,
            and on the right how it adds up */}
        <div className="grid gap-x-12 gap-y-9 border-b border-rule-2 pb-10 lg:grid-cols-[1.15fr_1fr] lg:items-end">
          <div>
            <div className="label mb-3">{LABELS.netWorth}</div>
            <div className="display text-[clamp(2.5rem,9vw,4.75rem)] leading-none text-ink">
              {usd(netAssetValue)}
            </div>
            <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className={`figure text-base ${toneClass(account.change)}`}>
                {signedUsd(account.change)}
              </span>
              <Delta value={totalPct} className="text-base" />
              <span className="text-[13px] text-ink-2">{PORTFOLIO.since(usd(account.startingCash))}</span>
            </div>
          </div>

          <dl className="border-t border-rule-2">
            <div className="flex items-baseline justify-between border-b border-rule py-2.5">
              <dt className="text-[13px] text-ink-2">{LABELS.cash}</dt>
              <dd className="figure text-[13px] text-ink">{usd(cash)}</dd>
            </div>
            <div className="flex items-baseline justify-between border-b border-rule py-2.5">
              <dt className="text-[13px] text-ink-2">
                {LABELS.positionsValue}
                <span className="ref ml-2">{plural(holdings.length, "listing")}</span>
              </dt>
              <dd className="figure text-[13px] text-ink">{usd(positions)}</dd>
            </div>
            <div className="flex items-baseline justify-between border-b-2 border-rule-2 py-2.5">
              <dt className="text-[13px] text-ink-2">
                {LABELS.openCalls}
                <span className="ref ml-2">{plural(account.openCalls, "stake")}</span>
              </dt>
              <dd className="figure text-[13px] text-ink">{usd(openStakes)}</dd>
            </div>
            <div className="flex items-baseline justify-between py-2.5">
              <dt className="label label-ink">{LABELS.netWorth}</dt>
              <dd className="figure text-sm text-ink">{usd(netAssetValue)}</dd>
            </div>
          </dl>
        </div>

        {/* the change since the account opened, split into parts that add up to it */}
        <section className="mt-10">
          <SectionRule label={SECTIONS.profit} className="mb-2" />
          <dl>
            <ProfitRow
              label={PORTFOLIO.held}
              note={holdings.length === 0 ? PORTFOLIO.noneHeld : PORTFOLIO.heldNote(usd(positions), usd(account.costBasis))}
              value={account.heldProfit}
              percent={change(account.costBasis, positions)}
            />
            <ProfitRow label={PORTFOLIO.sold} note={PORTFOLIO.soldNote(account.sales)} value={account.salesProfit} />
            <ProfitRow label={PORTFOLIO.settled} note={PORTFOLIO.settledNote(account.settledCalls)} value={account.settledProfit} />
            {(account.formulaChange !== 0 || account.salesWithoutCost > 0) && (
              <ProfitRow
                label={PORTFOLIO.formula}
                note={[
                  PORTFOLIO.formulaNote,
                  account.salesWithoutCost > 0 ? PORTFOLIO.unknownCost(account.salesWithoutCost) : "",
                ].join(" ").trim()}
                value={account.formulaChange}
              />
            )}
            <div className="flex items-baseline justify-between gap-8 border-t border-rule-2 py-3">
              <dt className="label label-ink">{PORTFOLIO.total}</dt>
              <dd className={`figure text-sm ${toneClass(account.change)}`}>{signedUsd(account.change)}</dd>
            </div>
          </dl>
        </section>

        {/* allocation: how much is in positions and open calls against cash */}
        <section className="mt-10">
          <SectionRule label={SECTIONS.allocation} meta={`${(invested * 100).toFixed(1)}% deployed`} className="mb-4" />
          {/* the fills are full-width bars scaled from the left instead of a width, so animating
              them doesn't re-lay out the row on every frame. positions sit on top of the bar for
              everything that isn't cash, and open calls are what's left showing of it */}
          <div className="relative h-2 w-full overflow-hidden border border-rule bg-paper-3" aria-hidden="true">
            {[{ share: invested, fill: "bg-ink-3" }, { share: shareOf(positions), fill: "bg-brand" }].map(({ share, fill }) => (
              <div
                key={fill}
                className={`absolute inset-0 origin-left transition-transform duration-[240ms] ease-[var(--ease)] ${fill}`}
                style={{ transform: `scaleX(${share})` }}
              />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap justify-between gap-x-6 gap-y-1">
            <span className="ref">{LABELS.positionsValue} · {usd(positions)}</span>
            <span className="ref">{LABELS.openCalls} · {usd(openStakes)}</span>
            <span className="ref">{LABELS.cash} · {usd(cash)}</span>
          </div>
        </section>

        {/* holdings */}
        <section className="mt-12">
          <SectionRule
            label={SECTIONS.holdings}
            meta={`${count(holdings.length)} held`}
            className="mb-5"
          />

          <Panel>
            {holdings.length === 0 ? (
              <Empty>
                {STATE.noPositions}{" "}
                <Link href="/" className="link">
                  View the board
                </Link>
                .
              </Empty>
            ) : (
              <div className="overflow-x-auto no-bar">
                <table className="board min-w-[52rem]">
                  <thead>
                    <tr>
                      <th>{COLUMNS.listing}</th>
                      <th className="text-right">{COLUMNS.qty}</th>
                      <th className="text-right">{COLUMNS.avg}</th>
                      <th className="text-right">{COLUMNS.mark}</th>
                      <th className="text-right">{COLUMNS.value}</th>
                      <th className="hidden text-right sm:table-cell">{COLUMNS.weight}</th>
                      <th className="text-right">{COLUMNS.pnl}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {holdings.map((h) => {
                      const mark = Number(h.current_price);
                      const avg = Number(h.average_price);
                      const value = mark * h.shares;
                      const pnl = (mark - avg) * h.shares;
                      const pnlPct = change(avg, mark);
                      const weight = positions > 0 ? (value / positions) * 100 : 0;
                      const { owner, repo } = tickerParts(h.ticker);

                      return (
                        <tr key={h.ticker}>
                          <td className="max-w-0">
                            <Link
                              href={`/asset/${owner.toLowerCase()}/${repo.toLowerCase()}`}
                              prefetch
                              className="group block"
                            >
                              <ListingMorph ticker={h.ticker}>
                                <span className="block truncate text-[13px] font-medium uppercase text-ink sig">
                                  {repo}
                                </span>
                              </ListingMorph>
                              <span className="block truncate text-[11px] text-ink-3">
                                {owner}
                              </span>
                            </Link>
                          </td>
                          <td className="num text-[13px] text-ink">{count(h.shares)}</td>
                          <td className="num text-[13px] text-ink-2">{usd(avg)}</td>
                          <td className="num text-[13px] text-ink">{usd(mark)}</td>
                          <td className="num text-[13px] text-ink">{usd(value)}</td>
                          <td className="hidden pr-3 align-middle sm:table-cell">
                            {/* weight = this position's share of all positions,
                                with a small bar next to the number */}
                            <div className="flex items-center justify-end gap-2">
                              <span className="figure text-[12px] text-ink-2">{weight.toFixed(1)}%</span>
                              <span className="inline-block h-1 w-12 bg-paper-3" aria-hidden="true">
                                <span
                                  className="block h-full bg-brand"
                                  style={{ width: `${Math.min(100, weight)}%` }}
                                />
                              </span>
                            </div>
                          </td>
                          <td className="num pr-3">
                            <div className={`text-[13px] ${toneClass(pnl)}`}>{signedUsd(pnl)}</div>
                            <Delta value={pnlPct} className="text-[11px]" />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </section>
      </main>
    </div>
  );
}

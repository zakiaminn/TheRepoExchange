"use client";

import type { ReactNode } from "react";
import { Panel } from "@/components/ui";
import { VALUATION } from "@/lib/copy";
import { count, countCompact, dateTime, decimal, signedCount, usd } from "@/lib/format";
import {
  DAY_MS, GROWTH_BASE, GROWTH_CAP, PRICING_VERSION, W_GROWTH,
  type AssetMetrics, type PastCount, type Valuation as Breakdown,
} from "@/lib/pricing";

// one line: its label, the number it comes from, how it's worked out, and what it adds. `detail`
// goes underneath
function Row({ label, from, how, value, detail, strong = false, tone = "text-ink" }: {
  label: string;
  from?: string;
  how?: string;
  value: ReactNode;
  detail?: string;
  strong?: boolean;
  tone?: string;
}) {
  return (
    <div className={`border-t px-4 py-3 first:border-t-0 sm:px-6 ${strong ? "border-rule-2" : "border-rule"}`}>
      <div className="flex items-baseline justify-between gap-4">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="label label-ink">{label}</span>
          {from && <span className="figure text-[12px] text-ink-3">{from}</span>}
        </div>
        <div className="flex items-baseline gap-3">
          {how && <span className="ref hidden whitespace-nowrap sm:block">{how}</span>}
          <span className={`figure whitespace-nowrap text-[13px] ${tone}`}>{value}</span>
        </div>
      </div>
      {detail && <p className="mt-1.5 max-w-[34rem] text-[12px] leading-relaxed text-ink-3">{detail}</p>}
    </div>
  );
}

const when = (at: string) => dateTime(new Date(at));

// where an earlier star count comes from, with its date
function source(past: PastCount, pricedAt: string): string {
  if (past.source === "reading") return VALUATION.reading(when(past.from.at));
  const at = Date.parse(pricedAt) - past.days * DAY_MS;
  const then = when(new Date(at).toISOString());
  const to = { stars: count(past.to!.stars), at: when(past.to!.at) };
  if (past.source === "line") return VALUATION.line(then, { stars: count(past.from.stars), at: when(past.from.at) }, to);
  if (Date.parse(past.from.at) >= at) return VALUATION.notCreated(when(past.from.at));
  return VALUATION.created(then, when(past.from.at), to);
}

// how a listing's price is worked out: what its size adds up to, how fast it's growing, and the
// mark they come to
export function Valuation({ asset, valuation, mark }: { asset: AssetMetrics; valuation: Breakdown; mark: number | null }) {
  const { lines, drag, growth } = valuation;
  const pricedAt = asset.priced_at ?? "";
  const rate = (unit: number, log: boolean) => `${log ? "ln(1 + n) " : ""}× $${unit.toFixed(unit < 1 ? 3 : 2)}`;

  let growthDetail = "";
  if (growth) {
    const percent = decimal(growth.percent, 2);
    growthDetail = `${VALUATION.pace(signedCount(growth.week.gained), signedCount(growth.day.gained), decimal(growth.pace, 2))} ${
      growth.pace < 0 ? VALUATION.falling
      : growth.percent === GROWTH_CAP ? VALUATION.percentCapped
      : growth.small ? VALUATION.percentSmall(percent)
      : VALUATION.percent(percent, count(asset.raw_stars))
    }`;
  }

  return (
    <>
      <Panel>
        <Row label={VALUATION.base} value={`+${usd(valuation.base)}`} tone="text-pos" />
        {lines.map((l) => (
          <Row key={l.key} label={l.label} from={countCompact(l.count)} how={rate(l.unit, l.log)}
            value={`+${usd(l.contrib)}`} tone="text-pos" />
        ))}
        <Row label={VALUATION.gross} value={usd(valuation.gross)} strong />
        <Row label={VALUATION.issues} from={countCompact(drag.count)}
          how={drag.capped ? VALUATION.capped : rate(drag.unit, drag.log)} value={usd(-drag.applied)} tone="text-neg" />
        <Row label={VALUATION.size} value={usd(valuation.size)} strong />
        {growth && (
          <>
            <Row label={VALUATION.weekAgo} value={count(growth.week.stars)} detail={source(growth.week, pricedAt)} />
            <Row label={VALUATION.dayAgo} value={count(growth.day.stars)} detail={source(growth.day, pricedAt)} />
            <Row label={VALUATION.growth} how={`${GROWTH_BASE.toFixed(2)} + ${W_GROWTH.toFixed(2)} × ln(1 + ${decimal(growth.percent, 2)})`}
              value={`× ${growth.factor.toFixed(4)}`} detail={growthDetail} />
          </>
        )}
        <Row label="Mark" value={<span className="text-base">{mark !== null ? usd(mark) : "-"}</span>} strong />
      </Panel>
      <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
        {valuation.reconciles !== false ? VALUATION.note(when(pricedAt))
          : asset.pricing_version !== PRICING_VERSION ? VALUATION.older
          : VALUATION.noReadings}
      </p>
    </>
  );
}

// the same pricing formula as ledger/pricing.js and data-engine/pricing.py, used by the
// asset page to rebuild a stored price line by line from the repo's public numbers and
// TRX's own past star counts. `reconciles` says whether the rebuild matches the price the
// ledger reports

export const PRICING_VERSION = "PRICING-3";
export const BASE_LISTING = 5.0;
export const W_STAR = 0.001;
export const W_FORK = 0.01;
export const W_WATCH = 0.05;
export const W_PR = 1.0;
export const W_ISSUE = 1.0;
export const ISSUE_DRAG_CAP = 0.6;
export const PRICE_FLOOR = 1.0;

export const GROWTH_BASE = 0.9; // the growth multiplier of a repo that isn't gaining stars
export const W_GROWTH = 0.3; // and what it adds per ln(1 + weekly growth in percent)
export const WEEK_WEIGHT = 0.75; // how much of the weekly pace comes from the last 7 days,
export const DAY_WEIGHT = 0.25; // and from the last day
export const GROWTH_MIN_STARS = 5000; // a repo with fewer is measured as if it had this many
export const GROWTH_CAP = 100; // percent a week

export const DAY_MS = 24 * 60 * 60 * 1000;
const READING_REACH_MS = 3 * 60 * 60 * 1000; // a past count is a single reading if there's one this close before

export interface AssetMetrics {
  current_price?: number | string | null;
  raw_stars?: number | string | null;
  raw_forks?: number | string | null;
  raw_watchers?: number | string | null;
  raw_open_prs?: number | string | null;
  raw_open_issues?: number | string | null;
  stars_day_ago?: number | null;
  stars_week_ago?: number | null;
  repo_created_at?: string | null;
  priced_at?: string | null;
  pricing_version?: string | null;
  description?: string | null;
  is_active?: boolean | null;
}

// open prs and open issues count as ln(1 + n), same as the ledger and the worker
export function activity(n: number): number {
  return Math.log1p(Math.max(0, n));
}

// a star count at a moment, in ms
export interface Reading {
  at: number;
  stars: number;
}

export interface PastInputs {
  days: number;
  now: Reading;
  before?: Reading | null;
  after?: Reading | null;
  created?: number | null;
}

// a repo's star count `days` days before `now`, from the readings on either side of that
// moment. a gap in the readings is filled with a straight line. before the first one, the line
// starts at no stars on the day the repo was created. null if there's nothing to go on
export function pastStars({ days, now, before = null, after = null, created = null }: PastInputs): number | null {
  const at = now.at - days * DAY_MS;
  if (before && at - before.at <= READING_REACH_MS) return before.stars;
  const start = before || (created == null ? null : { at: created, stars: 0 });
  if (!start) return null;
  if (at <= start.at) return start.stars;
  const end = after || now;
  return Math.floor(start.stars + (end.stars - start.stars) * ((at - start.at) / (end.at - start.at)) + 0.5);
}

export interface GrowthInputs {
  stars: number;
  starsDayAgo?: number | null;
  starsWeekAgo?: number | null;
}

// how fast a repo gains stars, in percent of its stars a week, from 0 to 100. three quarters of
// it is the last 7 days and a quarter is the last day times 7. a missing count reads as no growth
export function weeklyGrowth({ stars, starsDayAgo = null, starsWeekAgo = null }: GrowthInputs): number {
  const week = stars - (starsWeekAgo ?? stars);
  const day = stars - (starsDayAgo ?? stars);
  const pace = WEEK_WEIGHT * week + DAY_WEIGHT * 7 * day;
  return Math.min(GROWTH_CAP, Math.max(0, (100 * pace) / Math.max(stars, GROWTH_MIN_STARS)));
}

// what the size of a repo is multiplied by: 0.90 with no growth, 1.11 at 1% a week
export function growthMultiplier(growth: number): number {
  return GROWTH_BASE + W_GROWTH * Math.log1p(growth);
}

export interface PriceInputs {
  stars?: number | null;
  forks?: number | null;
  watchers?: number | null;
  openIssues?: number | null;
  openPrs?: number | null;
  starsDayAgo?: number | null;
  starsWeekAgo?: number | null;
}

// the price from raw metrics, the same function as computePrice in ledger/pricing.js
export function computePrice(i: PriceInputs): number {
  const stars = i.stars || 0;
  const forks = i.forks || 0;
  let openIssues = i.openIssues || 0;
  const watchers = i.watchers ?? stars * 0.03;
  let openPrs = i.openPrs;
  if (openPrs == null) {
    openPrs = openIssues * 0.15;
    openIssues = Math.max(0, openIssues - openPrs);
  }
  const gross =
    BASE_LISTING + stars * W_STAR + forks * W_FORK + watchers * W_WATCH + activity(openPrs) * W_PR;
  const debt = Math.min(activity(openIssues) * W_ISSUE, ISSUE_DRAG_CAP * gross);
  const growth = weeklyGrowth({ stars, starsDayAgo: i.starsDayAgo, starsWeekAgo: i.starsWeekAgo });
  const price = (gross - debt) * growthMultiplier(growth);
  return Math.round(Math.max(PRICE_FLOOR, price) * 100) / 100;
}

export interface MetricLine {
  key: string;
  label: string;
  count: number;
  unit: number;
  contrib: number;
  log: boolean;
}

// the readings on either side of a moment in the past, as the ledger sends them
export interface PastReadings {
  days: number;
  before: { at: string; stars: number } | null;
  after: { at: string; stars: number } | null;
}

// a star count from 1 or 7 days before the price, and what it comes from: one reading, a line
// between two, or a line from the day the repo was created
export interface PastCount {
  days: number;
  stars: number;
  gained: number;
  source: "reading" | "line" | "created";
  from: { at: string; stars: number };
  to: { at: string; stars: number } | null;
}

export interface Valuation {
  base: number;
  lines: MetricLine[];
  gross: number;
  drag: { count: number; unit: number; uncapped: number; applied: number; capped: boolean; log: boolean };
  size: number;
  growth: { week: PastCount; day: PastCount; pace: number; percent: number; small: boolean; factor: number } | null;
  mark: number | null;
  reconciles: boolean | null;
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

// works out one past star count from the readings around it, and says where it comes from. null
// unless it's the count the stored price used. a count on a line can round to the star next to
// it, because the ledger sends times to the millisecond and the worker has them to the microsecond
function pastCount(a: AssetMetrics, readings: PastReadings | undefined, used: number | null | undefined): PastCount | null {
  if (!readings || !a.priced_at || used == null) return null;
  const { days, before, after } = readings;
  const stars = num(a.raw_stars);
  const ms = (r: { at: string; stars: number } | null) => (r ? { at: Date.parse(r.at), stars: r.stars } : null);
  const now = { at: Date.parse(a.priced_at), stars };
  const created = a.repo_created_at ? Date.parse(a.repo_created_at) : null;
  const then = pastStars({ days, now, before: ms(before), after: ms(after), created });
  if (then === null || Math.abs(then - used) > 1) return null;
  const end = after ?? { at: a.priced_at, stars };
  const shared = { days, stars: used, gained: stars - used };
  if (!before) return { ...shared, source: "created", from: { at: a.repo_created_at!, stars: 0 }, to: end };
  const single = now.at - days * DAY_MS - Date.parse(before.at) <= READING_REACH_MS;
  return { ...shared, source: single ? "reading" : "line", from: before, to: single ? null : end };
}

// rebuilds the price from stored public metrics and the star readings from a day and a week
// earlier. `mark` is the price the ledger reports, and the result says whether the rebuild
// matches it
export function deriveValuation(a: AssetMetrics, past: PastReadings[], mark: number | null): Valuation {
  const stars = num(a.raw_stars);
  const forks = num(a.raw_forks);
  const watchers = num(a.raw_watchers);
  const openPrs = num(a.raw_open_prs);
  const openIssues = num(a.raw_open_issues);

  const lines: MetricLine[] = [
    { key: "raw_stars", label: "Stars", count: stars, unit: W_STAR, contrib: stars * W_STAR, log: false },
    { key: "raw_forks", label: "Forks", count: forks, unit: W_FORK, contrib: forks * W_FORK, log: false },
    { key: "raw_watchers", label: "Watchers", count: watchers, unit: W_WATCH, contrib: watchers * W_WATCH, log: false },
    { key: "raw_open_prs", label: "Open PRs", count: openPrs, unit: W_PR, contrib: activity(openPrs) * W_PR, log: true },
  ];

  const gross = BASE_LISTING + lines.reduce((s, l) => s + l.contrib, 0);
  const uncapped = activity(openIssues) * W_ISSUE;
  const cap = ISSUE_DRAG_CAP * gross;
  const applied = Math.min(uncapped, cap);
  const size = gross - applied;

  const week = pastCount(a, past.find((p) => p.days === 7), a.stars_week_ago);
  const day = pastCount(a, past.find((p) => p.days === 1), a.stars_day_ago);
  let growth: Valuation["growth"] = null;
  if (week && day && a.pricing_version === PRICING_VERSION) {
    const percent = weeklyGrowth({ stars, starsDayAgo: day.stars, starsWeekAgo: week.stars });
    growth = {
      week,
      day,
      pace: WEEK_WEIGHT * week.gained + DAY_WEIGHT * 7 * day.gained,
      percent,
      small: stars < GROWTH_MIN_STARS,
      factor: growthMultiplier(percent),
    };
  }

  const rebuilt = growth ? Math.round(Math.max(PRICE_FLOOR, size * growth.factor) * 100) / 100 : null;
  const reconciles = mark === null ? null : rebuilt !== null && Math.abs(rebuilt - mark) <= 0.01;

  return {
    base: BASE_LISTING,
    lines,
    gross,
    drag: { count: openIssues, unit: W_ISSUE, uncapped, applied, capped: uncapped > cap, log: true },
    size,
    growth,
    mark,
    reconciles,
  };
}

// response shapes from the ledger. the api hands back numbers as strings in some columns
// and numbers in others (postgres numerics via node-postgres), so any field that can be
// either is typed as both and coerced where it's used

import type { AssetMetrics, PastReadings } from "./pricing";

export type ListingRow = {
  ticker: string;
  current_price: number | string;
  description?: string;
  raw_stars?: number | string;
  priced_at?: string | null;
  sparkline?: number[];
};

// /api/discovery: listings grouped by category
export type DiscoveryResponse = Record<string, ListingRow[]>;

export type HoldingRow = {
  ticker: string;
  shares: number;
  average_price: number | string;
  current_price?: number | string;
};

// /api/portfolio/:id
export type PortfolioResponse = { portfolio?: HoldingRow[] };

// /api/account: the account's totals and holdings, in dollars. the four profits add up to
// `change`
export type AccountResponse = {
  startingCash: number;
  cash: number;
  positions: number;
  costBasis: number;
  openStakes: number;
  openCalls: number;
  netAssetValue: number;
  change: number;
  heldProfit: number;
  salesProfit: number;
  settledProfit: number;
  formulaChange: number;
  sales: number;
  salesWithoutCost: number;
  settledCalls: number;
  holdings: Required<HoldingRow>[];
};

// /api/limits/:owner/:repo: the account's buying limit for a repo in dollars, and how much of
// it is used. `shared` means it covers every small or just added repo together
export type LimitResponse = {
  ticker: string;
  limit: number;
  shared: boolean;
  held: number;
  bought: number;
  left: number;
};

// /api/history/:owner/:repo: the last price of each day, and the numbers behind the current one.
// `scaled` is how many changes of formula a price was scaled for, out of `adjustments`, which
// has the newest first. `readings` are the star counts on either side of a day and a week before
// the current price
export type HistoryPoint = { time: string; value: number; scaled?: number };
export type Adjustment = { version: string; switchedAt: string; ratio: number };
export type HistoryResponse = {
  ticker?: string;
  pricingVersion?: string;
  history?: HistoryPoint[];
  adjustments?: Adjustment[];
  readings?: PastReadings[];
  asset: AssetMetrics;
};

// response shapes from the ledger. the api hands back numbers as strings in some columns
// and numbers in others (postgres numerics via node-postgres), so any field that can be
// either is typed as both and coerced where it's used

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
// it is used. `shared` means it covers every small repo together
export type LimitResponse = {
  ticker: string;
  limit: number;
  shared: boolean;
  held: number;
  bought: number;
  left: number;
};

// /api/history/:owner/:repo: the last price of each day under the current formula
export type HistoryPoint = { time: string; value: number; adjusted?: boolean };
export type HistoryResponse = {
  ticker?: string;
  pricingVersion?: string;
  history?: HistoryPoint[];
  adjustment?: { switchedAt: string; ratio: number } | null;
};

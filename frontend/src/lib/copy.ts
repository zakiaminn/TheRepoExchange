// all the user-facing strings in one place

import { DEMO_DAYS, DEMO_LISTINGS } from "./demo";
import { count, plural, usd } from "./format";
import { DAY_WEIGHT, GROWTH_BASE, GROWTH_CAP, GROWTH_MIN_STARS, ISSUE_DRAG_CAP, WEEK_WEIGHT, W_GROWTH, growthMultiplier } from "./pricing";
import { JUST_ADDED_DAYS, LIMIT_DAYS, LIMIT_PER_STAR, SMALL_REPO_LIMIT, SMALL_REPO_STARS } from "./limits";

// the growth multiplier at a percentage a week
export const times = (percent: number) => growthMultiplier(percent).toFixed(2);

export const BRAND = {
  ticker: "TRX",
  name: "The Repo Exchange",
  full: "TRX · The Repo Exchange",
  tagline: "A market in open source.",
} as const;

export const HERO = {
  headline: "A market in open source.",
  // what it is, where the prices come from, and that it isn't real
  dek: "Listings are priced every hour from public GitHub activity. Positions are simulated, and nothing offered here is a security.",
  primary: "Open an account",
  secondary: "Read the mechanics",
} as const;

// how the market works, one fact per row
export const MECHANICS: ReadonlyArray<{ term: string; value: string }> = [
  { term: "Pricing basis", value: `Stars, forks, watchers and open pull requests add to a price, and open issues take from it. Pull requests and issues count on a log scale. The total is multiplied by how fast the repository is gaining stars: ${times(0)} if it isn't, ${times(1)} at 1% a week, ${times(10)} at 10%. Recalculated every hour.` },
  { term: "Settlement", value: "Immediate. T+0." },
  { term: "Opening capital", value: "$100,000.00, credited once, non-renewable." },
  { term: "Order types", value: "Market only. Slippage is checked at the ledger and rejected, not absorbed." },
  { term: "Buying limits", value: `${usd(LIMIT_PER_STAR)} per star in each repository. Those under ${count(SMALL_REPO_STARS)} stars, and ones people added in the last ${JUST_ADDED_DAYS} days, share one ${usd(SMALL_REPO_LIMIT)} limit. It applies to what you hold, at cost, and to what you buy in any ${LIMIT_DAYS} days. Selling has no limit.` },
  { term: "Hours", value: "Continuous. The exchange does not close." },
  { term: "Data source", value: "The GitHub REST API, read once an hour." },
  { term: "Custody", value: "None. Positions are entries in a ledger, not assets." },
];

// the three steps, in the order they happen
export const CLAUSES: ReadonlyArray<{ title: string; body: string }> = [
  {
    title: "Open an account",
    body: "Sign up with an email address and the account is credited with $100,000 of simulated capital. There is nothing to deposit.",
  },
  {
    title: "Place an order",
    body: "Orders fill at the current price. If the price moves past tolerance between sending and filling, the order is rejected rather than filled at a worse price.",
  },
  {
    title: "Hold or sell",
    body: "Positions are valued against live prices. Profit and loss stays unrealised until you sell.",
  },
];

export const NOTICE = {
  label: "Simulation",
  body: "TRX is a simulation. No securities are offered, sold, or held. Positions give no ownership of, or claim on, any repository or its maintainers. Cash balances are fictional and can't be transferred. Prices come from public activity metrics and are not a valuation of anything.",
} as const;

// the landing page's sections, top to bottom
export const LANDING = {
  fieldNote: "Each line is one listing. Its height is its price; its shape is its last ten prices.",
  index: [
    { word: "Trade", href: "#trade" },
    { word: "Call", href: "#call" },
    { word: "Verify", href: "#verify" },
  ],
  trade: {
    kicker: "Trade",
    title: "Buy and sell in two clicks.",
    body: "Pick a listing, set a size, confirm. The order fills at the published price, or it's rejected if the price moved too far in between. Every account starts with $100,000 of simulated capital.",
    link: "Open an account",
  },
  phone: {
    kicker: "On a phone",
    title: "Works the same in one hand.",
    body: "On a phone the order ticket slides up from the bottom of the screen. Set the size with the plus and minus buttons, then confirm. To close it without buying, drag it down.",
  },
  call: {
    kicker: "Call",
    title: "Call a repository's stars.",
    body: "Predict that a repository reaches a star count by a date. It settles automatically against the public count: a correct call returns twice the stake.",
    link: "How calls settle",
  },
  verify: {
    kicker: "Verify",
    title: "Every price shows its working.",
    body: "A price comes from a published formula: five public GitHub numbers, and how fast the stars are coming in. Each listing page works it out line by line, with the star counts it used and when they were read.",
    link: "Read the mechanics",
  },
  morph: "Slowed down: the name you click carries into the page it opens.",
  statement: {
    title: "Priced from public numbers, not a hidden model.",
    body: "Stars, forks, watchers, open pull requests and open issues, plus the star counts from a day and a week earlier. That's the whole input. The current numbers are on GitHub, and each listing shows where the earlier counts come from.",
    link: "Read the source on GitHub",
  },
} as const;

// the sign-up panel at the bottom of the landing page
export const CTA = {
  headline: "Start with $100,000 of simulated capital.",
  body: "Sign up with an email address. The capital is credited as soon as you confirm it.",
  action: "Open an account",
} as const;

// what the columns on the listings table mean. Δ is measured over each listing's last
// ten recorded marks, not a calendar period
export const BOARD = {
  columnsNote: "Mark is the price now. Δ is the move across each listing's last ten recorded marks.",
  priced: "Prices updated",
  pricedLate: "The hourly update is late. Prices last updated",
  feedDown: "Price feed unavailable. Prices last updated",
  yours: "Your listings",
  visitor: "Anyone can browse. Trading needs an account, which starts with $100,000 of simulated cash.",
} as const;

// a repository that isn't listed yet, and adding it to your own listings
export const LISTING = {
  notListed: "Not listed",
  addBody: (ticker: string) =>
    `${ticker} isn't listed yet. Adding it prices it from its public GitHub numbers, and it shows in your listings only.`,
  add: "Add to your listings",
  adding: "Adding",
  signIn: "Sign in to add it.",
  visitor: "Anyone can read a listing. Trading needs an account, which starts with $100,000 of simulated cash.",
  chartPending: "The chart starts with the next hourly price.",
  inactive:
    "This listing isn't being priced, because its repository is no longer public under this name. Shares can still be sold at the last price, but not bought.",
  // the changes of formula that the prices on the chart were scaled for, newest first
  adjusted: ([last, earlier]: { date: string; ratio: string }[]) =>
    earlier
      ? `Prices before ${last.date} came from earlier formulas. They're scaled by ${last.ratio}, this listing's price change when the current one came in. Prices before ${earlier.date} are also scaled by ${earlier.ratio}, for the change that day.`
      : `Prices before ${last.date} came from an earlier formula. They're scaled by ${last.ratio}, this listing's price change when the formula changed.`,
} as const;

// the worked-out price on a listing's page, line by line
type PastStars = { stars: string; at: string };
export const VALUATION = {
  base: "Base listing",
  gross: "Gross",
  issues: "Open issues",
  capped: `capped at ${ISSUE_DRAG_CAP * 100}% of gross`,
  size: "Size",
  weekAgo: "Stars 7 days before",
  dayAgo: "Stars 1 day before",
  growth: "Growth",
  // where an earlier star count comes from
  reading: (at: string) => `TRX's own reading, ${at}.`,
  line: (at: string, from: PastStars, to: PastStars) =>
    `TRX has no reading from the 3 hours before ${at}. This is on a straight line from ${from.stars} on ${from.at} to ${to.stars} on ${to.at}.`,
  created: (at: string, created: string, to: PastStars) =>
    `TRX has no reading from before ${at}. This is on a straight line from 0 when the repository was created, ${created}, to ${to.stars} on ${to.at}.`,
  notCreated: (created: string) => `The repository was created after that, ${created}.`,
  pace: (week: string, day: string, pace: string) =>
    `Stars gained: ${week} in 7 days and ${day} in the last day. ${WEEK_WEIGHT} × ${week} + ${DAY_WEIGHT} × 7 × ${day} = ${pace} a week`,
  percent: (percent: string, stars: string) => `, which is ${percent}% of its ${stars} stars.`,
  percentSmall: (percent: string) =>
    `, which is ${percent}% of ${count(GROWTH_MIN_STARS)}. Repositories with fewer stars than that are measured against it.`,
  percentCapped: `, and growth counts up to ${GROWTH_CAP}% a week.`,
  falling: ". A repository that's losing stars counts as not growing.",
  multiplier: (percent: string) => ` The multiplier is ${GROWTH_BASE.toFixed(2)} + ${W_GROWTH.toFixed(2)} × ln(1 + ${percent}).`,
  note: (at: string) =>
    `Stars, forks, watchers, issues and pull requests are GitHub's public numbers at ${at}. The two earlier star counts come from TRX's own hourly readings where it has them, because a repository's page on GitHub only shows the current count. The lines add up to the mark.`,
  older: "This doesn't add up to the mark because the mark came from an earlier version of the formula.",
  noReadings: "This doesn't add up to the mark because the star counts it was worked out with aren't on record.",
} as const;

// section headings across the product
export const SECTIONS = {
  board: "Listings",
  market: "Market",
  listings: "Listings",
  mechanics: "Mechanics",
  clauses: "How it works",
  positions: "Positions",
  holdings: "Holdings",
  account: "Account",
  history: "Price history",
  ticket: "Order ticket",
  summary: "Summary",
  profit: "Profit and loss",
  allocation: "Allocation",
  valuation: "Valuation",
  calls: "Your calls",
  newCall: "Open a call",
} as const;

// the portfolio page: what each part of the account's gain or loss covers
export const PORTFOLIO = {
  since: (start: string) => `since the account opened with ${start}`,
  held: "Shares held",
  heldNote: (value: string, cost: string) => `Worth ${value} against a cost basis of ${cost}.`,
  noneHeld: "No shares held.",
  sold: "Shares sold",
  soldNote: (sales: number) =>
    sales === 0 ? "No sales yet." : `${plural(sales, "sale")}. What the shares sold for, less their average price.`,
  settled: "Settled calls",
  settledNote: (calls: number) =>
    calls === 0 ? "No calls settled yet." : `${plural(calls, "call")}. Payouts less stakes.`,
  formula: "Formula change",
  formulaNote:
    "When the pricing formula changes, entry prices are scaled to the new prices. This is how much that has moved the cost of the shares held at the time.",
  unknownCost: (sales: number) => `It includes the profit or loss on ${plural(sales, "sale")} with no cost on record.`,
  total: "Total change",
  failed: "Couldn't load your account. Reload the page to try again.",
} as const;

// repo calls: a prediction that a repository reaches a star target by a date
export const CALLS = {
  title: "Repo calls",
  intro:
    "A call is a prediction that a repository reaches a star target by a date. It settles even-money against the public star count: a correct call returns twice the stake, a wrong one forfeits it.",
  repo: "Repository",
  repoHint: "owner/repo",
  repoExample: "microsoft/vscode",
  targetExample: "200000",
  target: "Target stars",
  now: "Now",
  deadline: "Deadline",
  stake: "Stake",
  open: "Open call",
  opening: "Opening",
  resolvesIn: "Resolves in",
  resolved: "Resolved",
  reached: "Reached",
  needs: "To reach",
  payout: "Payout",
  empty: "No calls yet.",
  status: { open: "Open", won: "Won", lost: "Lost", void: "Void" },
  noticeLabel: "How calls settle",
  noticeBody:
    "A call is judged on the first star count recorded after its deadline, usually within the hour. The lowest target follows the repository's recent growth and the length of the call. On past star counts, a call at the lowest target would have won about three times in ten. Settlement is even-money and simulated. A repository that goes private or disappears is judged on its last recorded count.",
  minTarget: "Minimum",
  targetTooLow: (min: string) => `Target must be at least ${min} stars for that deadline.`,
  overStake: "Stake exceeds purchasing power.",
  overOpen: (cap: string) => `Open calls are capped at ${cap} in total.`,
  settling: "Settling",
} as const;

// column headers
export const COLUMNS = {
  listing: "Listing",
  mark: "Mark",
  change: "Δ",
  stars: "Stars",
  qty: "Qty",
  avg: "Avg",
  value: "Value",
  weight: "Weight",
  pnl: "P/L",
  action: "",
} as const;

// loading, empty and error states

export const STATE = {
  session: "Loading",
  quotes: "Loading prices",
  history: "Loading price history",
  verifying: "Checking listing",
  portfolio: "Loading positions",

  noPositions: "No positions yet.",
  noListings: "No listings returned.",
  noHistory: "No price history for this listing yet.",
  noSuggestions: "No matching listings.",
} as const;

export const ERROR = {
  ledger: "Ledger unreachable. Retrying.",
  ledgerRefused: "Couldn't reach the ledger.",
  engine: "Data engine unavailable.",
  notListed: (ticker: string) =>
    `${ticker} isn't listed. The repository is private, renamed, or doesn't exist.`,
  suspended: "Trading suspended.",
  auth: "Authentication failed.",
  credentials: "Email or password not recognised.",
  unconfirmed: "Email not confirmed. Check your inbox, then sign in.",
  registered: "An account already exists for this email.",
  rateLimit: "Too many attempts. Try again shortly.",
  emailSend: "The email couldn't be sent. Try again in a few minutes.",
  password: "Password must be at least six characters.",
  unexpected: "Request failed.",
  authCode: "The sign-in code didn't load. Check your connection and try again.",
  signOut: "The sign-out code didn't load, so you're still signed in. Check your connection and try again.",
  captcha: "The bot check didn't pass. Wait a moment and try again, or refresh the page.",
} as const;

export const ORDER = {
  confirmBuy: "Confirm purchase",
  confirmSell: "Confirm sale",
  buy: "Buy",
  sell: "Sell",
  routing: "Sending",
  cancel: "Cancel",
  filled: (action: string, qty: number, ticker: string, price: string) =>
    `${action === "SELL" ? "Sold" : "Bought"} ${qty} ${ticker} at ${price}.`,
  rejected: (reason: string) => `Rejected. ${reason}`,
  insufficient: "Insufficient purchasing power.",
  noPosition: "No position to close.",
  notLoaded: "The order ticket didn't load. Check your connection and try again.",
  repriced: (price: string) => `The price changed to ${price} after this page last loaded it.`,
  // the buying limit, and which half of it an order goes over
  limitShared: `Repositories under ${count(SMALL_REPO_STARS)} stars, and ones people added in the last ${JUST_ADDED_DAYS} days, share one limit. It covers what you hold, at cost, and what you buy in any ${LIMIT_DAYS} days.`,
  limitOwn: `The limit is ${usd(LIMIT_PER_STAR)} per star. It covers what you hold, at cost, and what you buy in any ${LIMIT_DAYS} days.`,
  overLimit: (limit: string, room: string) => `Over the ${limit} limit. This order can be up to ${room}.`,
  overHolding: (held: string, limit: string, room: string) =>
    `Over the ${limit} holding limit. You hold ${held} at cost, so this order can be up to ${room}.`,
  overBuying: (bought: string, limit: string, room: string) =>
    `Over the ${limit} limit for ${LIMIT_DAYS} days. You've bought ${bought} in that time, so this order can be up to ${room}.`,
} as const;

export const AUTH = {
  signIn: "Sign in",
  signUp: "Open account",
  signOut: "Sign out",
  applyKicker: "New account",
  applyTitle: "Open an account",
  applyBody: "You start with $100,000 of simulated capital. There is nothing to deposit.",
  returnKicker: "Account",
  returnTitle: "Sign in",
  returnBody: "Your positions and balance are tied to your email.",
  divider: "or",
  google: "Continue with Google",
  connecting: "Connecting",
  submitting: "Submitting",
  confirmSent: "Check your email to confirm your address, then sign in.",
  toApply: "No account?",
  toReturn: "Already have an account?",
  email: "Email address",
  password: "Password",
  firstName: "First name",
  lastName: "Last name",
  // password recovery
  forgotLink: "Forgot your password?",
  forgotKicker: "Password reset",
  forgotTitle: "Reset your password",
  forgotBody: "Enter your email. If it matches an account, a reset link follows.",
  sendReset: "Send reset link",
  sending: "Sending",
  resetSent: "If that email matches an account, a reset link is on its way.",
  backToSignIn: "Back to sign in",
  resetKicker: "Password reset",
  resetTitle: "Set a new password",
  resetBody: "Choose a new password for your account.",
  verifyingLink: "Verifying link",
  linkInvalid: "This reset link is invalid or has expired. Request a new one.",
  linkExpired: "This reset link is invalid or has expired.",
  newPassword: "New password",
  confirmPassword: "Confirm password",
  updatePassword: "Update password",
  updating: "Updating",
  passwordUpdated: "Password updated. You are signed in.",
  mismatch: "Passwords do not match.",
} as const;

// demo accounts: opening one, what's said while it's in use, and keeping or leaving it
export const DEMO = {
  name: "Demo account",
  open: "Try a demo account",
  opening: "Opening",
  note: `Demo accounts need no email and last ${DEMO_DAYS} days.`,
  off: "Demo accounts are switched off right now. You can still open an account with an email address.",
  tooMany: "Too many accounts have been opened from your network. Try again later.",
  failed: "The demo account couldn't be opened. Try again in a moment.",
  strip: "This is a demo account. It will be deleted after",
  stripKeep: "Add an email to keep it",
  portfolio: `Demo accounts open with shares already bought, in up to ${DEMO_LISTINGS} listings, at the prices then and within the usual limits. The rest is cash.`,
  portfolioLink: "Buy more from the listings",
  portfolioEmpty: "This demo account holds no shares.",
  portfolioEmptyLink: "Buy some from the listings",
  leaveTitle: "Delete this demo account?",
  leaveBody:
    "It has no password, so you couldn't sign in to it again. Signing out deletes it, along with its cash, shares, calls and trade history.",
  keep: "Keep this account",
  leave: "Sign out and delete",
  leaving: "Deleting",
  notDeleted: "Couldn't reach the ledger, so the account wasn't deleted. Try again in a moment.",
  // on the sign-in page, for someone who's already in a demo account
  signInAnyway:
    "You're using a demo account. If you sign in or open an account here, you can't get back into the demo, and its trades don't move across.",
  signInKeep: "Add an email to the demo account to keep it",
  accountBody: "This account has no email address or password, so it only works in this browser.",
  opened: "Opened",
  lasts: "Lasts until",
  noEmail: "None",
} as const;

// turning a demo account into a full one
export const KEEP = {
  body: `Add an email address and a password to turn this into a full account. Its cash, shares, calls and trade history stay as they are, and it isn't deleted after ${DEMO_DAYS} days.`,
  send: "Send confirmation link",
  resend: "Send another link",
  sent: (email: string) => `A confirmation link was sent to ${email}. Open it, then choose a password.`,
  linkFailed: "That confirmation link is invalid or has expired. Send another one.",
  linkFailedElsewhere:
    "That confirmation link is invalid or has expired. To send another one, go to the account page in the browser the demo account is open in.",
  badEmail: "That email address isn't valid.",
  kicker: "Full account",
  title: "Set a password",
  passwordBody: "Your email address is confirmed, so this account won't be deleted. Choose a password to sign in with.",
  save: "Set password",
  saving: "Setting",
  saved: "Password set. You are signed in.",
} as const;

export const ACCOUNT = {
  title: "Account",
  kicker: "Profile",
  body: "Your email is how you sign in, so it can't be changed here.",
  save: "Save changes",
  saving: "Saving",
  saved: "Saved.",
  emailLocked: "Used to sign in",
  details: "Details",
  name: "Name",
  joined: "Joined",
  email: "Email",
  editName: "Edit name",
} as const;

export const NAV = {
  board: "Market",
  positions: "Positions",
  calls: "Calls",
  account: "Account",
  search: "Listing or owner/repo",
  back: "All listings",
  theme: "Toggle theme",
  menu: "Menu",
} as const;

export const LABELS = {
  purchasingPower: "Purchasing power",
  listedValue: "Listed value",
  netWorth: "Net asset value",
  cash: "Cash",
  positionsValue: "Positions",
  openCalls: "Open calls",
  unrealised: "Unrealised P/L",
  mark: "Mark",
  position: "Position",
  quantity: "Quantity",
  limitLeft: "Limit left",
  estimated: "Estimated cost",
  proceeds: "Estimated proceeds",
  total: "Total",
  session: "Session",
  open: "Open",
  live: "Live",
  high: "Period high",
  low: "Period low",
  range: "Range",
  observations: "Observations",
  shares: "shrs",
} as const;

export const FOOTER = {
  colophon:
    "Set in Bricolage Grotesque and Spline Sans Mono. Prices derived from the GitHub REST API. Simulated trading only.",
  source: "Source on GitHub",
  author: "Built by Zaki Amin Ahmad",
  rights: (year: number) => `© ${year} ${BRAND.name}`,
} as const;

const DAY_MS = 86400000;
const MIN_GROWTH = 10; // stars above today's count, at least
const SHORT_SHARE = 0.9; // share of the projected growth a short call needs
const FULL_SHARE_DAYS = 45; // the length at which it needs all of it

// the lowest target a call can have: the recent pace projected to the deadline, slowing down as
// the gain gets large next to the stars the repo has now. the same rule as minTarget in
// ledger/calls.js, which checks it again when the call is opened
export function minTarget(currentStars: number, velocityPerDay: number, horizonMs: number): number {
  const days = Math.max(0, horizonMs) / DAY_MS;
  const growth =
    currentStars > 0 ? currentStars * Math.log1p((Math.max(0, velocityPerDay) * days) / currentStars) : 0;
  const share = SHORT_SHARE + (1 - SHORT_SHARE) * Math.min(1, days / FULL_SHARE_DAYS);
  return currentStars + Math.max(MIN_GROWTH, Math.ceil(growth * share));
}

// a yyyy-mm-dd date in the viewer's own timezone, `days` from now
export function localDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// a call's deadline is the end of the chosen day in the viewer's timezone
export function deadlineMs(date: string): number {
  return new Date(`${date}T23:59:59`).getTime();
}

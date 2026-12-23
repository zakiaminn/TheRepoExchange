// the repo pricing formula. data-engine/pricing.py and frontend/src/lib/pricing.ts are the
// other copies, and all three are tested against the same cases in pricing/fixtures.json.
// raw numbers in, a price out

const PRICING_VERSION = 'PRICING-3';

const W_STAR = 0.001, W_FORK = 0.01, W_WATCH = 0.05, W_PR = 1.00, W_ISSUE = 1.00;
const ISSUE_DRAG_CAP = 0.60, BASE_LISTING = 5.00, PRICE_FLOOR = 1.00;

const GROWTH_BASE = 0.90;           // the growth multiplier of a repo that isn't gaining stars
const W_GROWTH = 0.30;              // and what it adds per ln(1 + weekly growth in percent)
const WEEK_WEIGHT = 0.75;           // how much of the weekly pace comes from the last 7 days,
const DAY_WEIGHT = 0.25;            // and from the last day
const GROWTH_MIN_STARS = 5000;      // a repo with fewer is measured as if it had this many
const GROWTH_CAP = 100;             // percent a week

const DAY_MS = 24 * 60 * 60 * 1000;
const READING_REACH_MS = 3 * 60 * 60 * 1000; // a past count is a single reading if there's one this close before

// open prs and open issues count as ln(1 + n), so a few thousand of either moves the price
// by a few dollars instead of a few thousand
function activity(n) {
    return Math.log1p(Math.max(0, n));
}

// a repo's star count `days` days before `now`. `now`, `before` and `after` are { at: ms, stars }
// readings, the last two from either side of that moment. a gap in the readings is filled with a
// straight line. before the first one, the line starts at no stars on the day the repo was
// created. null if there's nothing to go on
function pastStars({ days, now, before = null, after = null, created = null }) {
    const at = now.at - days * DAY_MS;
    if (before && at - before.at <= READING_REACH_MS) return before.stars;
    const start = before || (created == null ? null : { at: created, stars: 0 });
    if (!start) return null;
    if (at <= start.at) return start.stars;
    const end = after || now;
    return Math.floor(start.stars + (end.stars - start.stars) * ((at - start.at) / (end.at - start.at)) + 0.5);
}

// how fast a repo gains stars, in percent of its stars a week, from 0 to 100. three quarters of
// it is the last 7 days and a quarter is the last day times 7. a missing count reads as no growth
function weeklyGrowth({ stars, starsDayAgo = null, starsWeekAgo = null }) {
    const week = stars - (starsWeekAgo ?? stars);
    const day = stars - (starsDayAgo ?? stars);
    const pace = WEEK_WEIGHT * week + DAY_WEIGHT * 7 * day;
    return Math.min(GROWTH_CAP, Math.max(0, 100 * pace / Math.max(stars, GROWTH_MIN_STARS)));
}

// what the size of a repo is multiplied by: 0.90 with no growth, 1.11 at 1% a week
function growthMultiplier(growth) {
    return GROWTH_BASE + W_GROWTH * Math.log1p(growth);
}

function computePrice({ stars = 0, forks = 0, watchers = null, openIssues = 0, openPrs = null, starsDayAgo = null, starsWeekAgo = null }) {
    stars = stars || 0; forks = forks || 0; openIssues = openIssues || 0;
    if (watchers == null) watchers = stars * 0.03;           // guess for missing data
    if (openPrs == null) {
        const estPrs = openIssues * 0.15;                    // ~15% of open issues are really prs
        openPrs = estPrs;
        openIssues = Math.max(0, openIssues - estPrs);
    }
    const gross = BASE_LISTING + stars * W_STAR + forks * W_FORK + watchers * W_WATCH + activity(openPrs) * W_PR;
    const debt = Math.min(activity(openIssues) * W_ISSUE, ISSUE_DRAG_CAP * gross); // capped so small repos don't go negative
    const price = (gross - debt) * growthMultiplier(weeklyGrowth({ stars, starsDayAgo, starsWeekAgo }));
    return Math.round(Math.max(PRICE_FLOOR, price) * 100) / 100;
}

module.exports = {
    PRICING_VERSION, computePrice, pastStars, weeklyGrowth, growthMultiplier, activity,
    W_STAR, W_FORK, W_WATCH, W_PR, W_ISSUE, ISSUE_DRAG_CAP, BASE_LISTING, PRICE_FLOOR,
};

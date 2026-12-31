// rules for repo calls. a call is a prediction that a repo reaches a star target by a
// deadline, settled even-money from the simulated wallet: a correct call returns 2x the stake,
// a wrong one loses it. the lowest target follows the repo's recent growth and the length of the
// call, and a call at it wins about three times in ten. no db, no network

const MIN_STAKE = 1.0;
const MAX_STAKE = 10000.0;                          // per call
const MAX_OPEN_STAKE = 10000.0;                     // across all of a user's open calls
const MIN_CALL_STARS = 1000;                        // calls only on established repos
const MAX_TARGET_STARS = Number.MAX_SAFE_INTEGER;   // above this, a number isn't exact any more
const MIN_HORIZON_MS = 24 * 60 * 60 * 1000;         // deadline at least 1 day out
const MAX_HORIZON_MS = 365 * 24 * 60 * 60 * 1000;   // and at most 1 year out
const MAX_READING_AGE_MS = 2 * 60 * 60 * 1000;      // the star count has to be this fresh
const MIN_HISTORY_MS = 24 * 60 * 60 * 1000;         // star history needed before calls open
const SETTLE_GRACE_HOURS = 6;                       // hours of pricing settlement waits for a reading
const PAYOUT_MULTIPLIER = 2;                        // even-money: a win returns 2x stake
const DAY_MS = 24 * 60 * 60 * 1000;
const SURGE_MS = 6 * 60 * 60 * 1000;                // the last few hours count towards the pace too,
const SURGE_WEIGHT = 0.6;                           // at this share of theirs
const MIN_GROWTH = 10;                              // stars the lowest target asks for at least
const SHORT_SHARE = 0.9;                            // share of the projected growth a short call needs,
const FULL_SHARE_DAYS = 45;                         // rising to all of it at this length

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const fmt = (n) => Number(n).toLocaleString('en-US');
const money = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// a number someone sent, as a number or as text. a list or an object gives NaN
const readNumber = (value) => (typeof value === 'object' ? NaN : Number(value));

// stars gained per day, from a repo's star readings ({ at: ms, stars }, oldest first). takes the
// fastest of the pace across the whole window, the last day's, and 60% of the last six hours',
// so a repo that just started trending is judged on its new pace. null until the readings span
// a full day
function starVelocity(readings) {
    const rs = (readings || []).filter((r) => Number.isFinite(r.at) && Number.isFinite(r.stars));
    if (rs.length < 2) return null;
    const latest = rs[rs.length - 1];
    if (latest.at - rs[0].at < MIN_HISTORY_MS) return null;

    // the pace since the newest reading that's at least `ms` older than the latest one
    const paceOver = (ms) => {
        const from = rs.findLast((r) => r.at <= latest.at - ms);
        return (latest.stars - from.stars) / ((latest.at - from.at) / DAY_MS);
    };
    return Math.max(0, paceOver(latest.at - rs[0].at), paceOver(DAY_MS), SURGE_WEIGHT * paceOver(SURGE_MS));
}

// the lowest target a call can have. it projects the recent pace to the deadline, slowing down
// as the gain gets large next to the stars the repo has now, and asks for 90% of that on a short
// call, rising to all of it at 45 days. it's always at least 10 stars above today's count
function minTarget({ currentStars, velocityPerDay, horizonMs }) {
    const days = Math.max(0, horizonMs) / DAY_MS;
    const growth = currentStars > 0
        ? currentStars * Math.log1p((Math.max(0, velocityPerDay) * days) / currentStars)
        : 0;
    const share = SHORT_SHARE + (1 - SHORT_SHARE) * Math.min(1, days / FULL_SHARE_DAYS);
    return currentStars + Math.max(MIN_GROWTH, Math.ceil(growth * share));
}

// whether a repo can take calls right now. returns { ok: true } or { ok: false, error }
function eligibility({ source, isActive, currentStars, pricedAtMs, velocityPerDay, now = Date.now() }) {
    if (source !== 'worker' || isActive !== true) {
        return { ok: false, error: "Calls are only open on the main listings, not on repositories you added." };
    }
    if (!Number.isFinite(currentStars) || currentStars < MIN_CALL_STARS) {
        return { ok: false, error: `Calls need a repository with at least ${fmt(MIN_CALL_STARS)} stars.` };
    }
    if (!Number.isFinite(pricedAtMs) || now - pricedAtMs > MAX_READING_AGE_MS) {
        return { ok: false, error: "The star count is more than two hours old. Try again after the next update." };
    }
    if (velocityPerDay == null) {
        return { ok: false, error: "Calls open on a repository once it has a day of star history." };
    }
    return { ok: true };
}

// validates a call-open request. `openStake` is what the user already has in open calls.
// returns { ok: true, stake, targetStars, minTarget } or { ok: false, error }
function validateOpen({ stake, targetStars, currentStars, velocityPerDay = 0, deadlineMs, openStake = 0, now = Date.now() }) {
    const s = readNumber(stake);
    if (!Number.isFinite(s) || s < MIN_STAKE || s > MAX_STAKE) {
        return { ok: false, error: `Stake must be between ${money(MIN_STAKE)} and ${money(MAX_STAKE)}.` };
    }
    const t = readNumber(targetStars);
    if (!Number.isInteger(t) || t <= 0) {
        return { ok: false, error: "Target stars must be a positive whole number." };
    }
    if (t > MAX_TARGET_STARS) {
        return { ok: false, error: `Target can be at most ${fmt(MAX_TARGET_STARS)} stars.` };
    }
    const c = Number(currentStars);
    if (!Number.isFinite(c) || c < 0) {
        return { ok: false, error: "Current star count is unavailable for this repository." };
    }
    if (!Number.isFinite(deadlineMs)) {
        return { ok: false, error: "Invalid deadline." };
    }
    const horizon = deadlineMs - now;
    if (horizon < MIN_HORIZON_MS) {
        return { ok: false, error: "Deadline must be at least 24 hours away." };
    }
    if (horizon > MAX_HORIZON_MS) {
        return { ok: false, error: "Deadline must be within a year." };
    }
    const floor = minTarget({ currentStars: c, velocityPerDay, horizonMs: horizon });
    if (t < floor) {
        return { ok: false, error: `Target must be at least ${fmt(floor)} stars for that deadline.` };
    }
    if (round2(Number(openStake) + s) > MAX_OPEN_STAKE) {
        return { ok: false, error: `Open calls are capped at ${money(MAX_OPEN_STAKE)} in total. You have ${money(openStake)} open.` };
    }
    return { ok: true, stake: round2(s), targetStars: t, minTarget: floor };
}

// picks the star count a due call is judged on. the first reading at or after the deadline
// wins. if this repo still has no reading after the worker has priced the main listings in six
// separate hours since then (it went private or was deleted), it falls back to the last reading
// on record, so hiding a repo can't turn a loss into a refund. `pricedHours` only counts hours
// the worker ran in, so an outage never adds to it. returns { stars }, 'wait', or 'void' when
// there's no data
function resolveStars({ readingAfter, pricedHours, lastKnownStars }) {
    if (readingAfter && Number.isFinite(Number(readingAfter.stars))) {
        return { stars: Number(readingAfter.stars) };
    }
    if (!(pricedHours >= SETTLE_GRACE_HOURS)) return 'wait';
    if (lastKnownStars != null && Number.isFinite(Number(lastKnownStars))) {
        return { stars: Number(lastKnownStars) };
    }
    return 'void';
}

// decides a due call against the resolved star count. returns { status: 'won' | 'lost',
// payout } where payout is what gets credited to the wallet (2x stake on a win, 0 on a loss)
function settle({ targetStars, stake, resolvedStars, direction = 'above' }) {
    const won = direction === 'below'
        ? Number(resolvedStars) <= Number(targetStars)
        : Number(resolvedStars) >= Number(targetStars);
    return {
        status: won ? 'won' : 'lost',
        payout: won ? round2(Number(stake) * PAYOUT_MULTIPLIER) : 0,
    };
}

// a call with no star data at all is voided and the stake refunded in full
function voidRefund({ stake }) {
    return { status: 'void', payout: round2(stake) };
}

module.exports = {
    starVelocity, minTarget, eligibility, validateOpen, resolveStars, settle, voidRefund,
    MIN_STAKE, MAX_STAKE, MAX_OPEN_STAKE, MIN_CALL_STARS, MAX_TARGET_STARS, MIN_HORIZON_MS, MAX_HORIZON_MS,
    MAX_READING_AGE_MS, MIN_HISTORY_MS, SETTLE_GRACE_HOURS, PAYOUT_MULTIPLIER,
};

// how much of a repo one account can buy. a repo's owner can move its price by opening and
// closing issues and prs, and by getting it stars, and a small repo's price moves furthest. so
// the limit grows with a repo's stars, and all the small repos share one. a repo someone just
// added shares it too: until there's a week of readings, its price assumes the pace it has had
// since it was created, which someone who has seen it take off knows is too low. selling has no
// limit. no db, no network

const SMALL_REPO_STARS = 5000;      // repos under this share one limit
const SMALL_REPO_LIMIT = 100;       // across all of them
const LIMIT_PER_STAR = 0.10;        // for each repo at or above it
const LIMIT_DAYS = 7;               // how far back purchases count
const JUST_ADDED_DAYS = 7;          // how long a repo someone added stays on the shared limit

const cents = (n) => Math.round(Number(n) * 100);
const fmt = (n) => Number(n).toLocaleString('en-US');
const money = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const isSmall = (stars) => !(Number(stars) >= SMALL_REPO_STARS);

// the most an account can hold of a repo at cost, and the most it can buy of it in LIMIT_DAYS.
// for a small or just added repo that covers all of those together
function buyLimit(stars, justAdded = false) {
    return isSmall(stars) || justAdded ? SMALL_REPO_LIMIT : cents(Number(stars) * LIMIT_PER_STAR) / 100;
}

// what's left of the limit. `held` is the cost of the shares the account holds and `bought` is
// what it spent in the last LIMIT_DAYS, both on the repos that share this limit. the larger
// one counts, so selling and buying again doesn't free any of it up until the week has passed
function quote({ stars, justAdded = false, held, bought }) {
    const limit = buyLimit(stars, justAdded);
    const left = Math.max(0, cents(limit) - Math.max(cents(held), cents(bought))) / 100;
    return { limit, shared: isSmall(stars) || justAdded, held: cents(held) / 100, bought: cents(bought) / 100, left };
}

// checks a buy against the limit. returns { ok: true } or { ok: false, error }, where the
// error names the limit it hit
function checkBuy({ ticker, stars, justAdded = false, cost, held, bought }) {
    const q = quote({ stars, justAdded, held, bought });
    if (cents(cost) <= cents(q.left)) return { ok: true };

    let kind = 'limit';
    let used = '';
    if (cents(held) > 0 && cents(held) >= cents(bought)) {
        kind = 'holding limit';
        used = `. You hold ${money(held)} at cost`;
    } else if (cents(bought) > 0) {
        kind = `${LIMIT_DAYS}-day buying limit`;
        used = `. You've bought ${money(bought)} in the last ${LIMIT_DAYS} days`;
    }
    const rule = q.shared
        ? `Repositories under ${fmt(SMALL_REPO_STARS)} stars, and ones people added in the last ${JUST_ADDED_DAYS} days, share one ${money(q.limit)} ${kind}`
        : `The ${kind} for ${ticker} is ${money(q.limit)} (${money(LIMIT_PER_STAR)} per star)`;
    return { ok: false, error: `${rule}${used}, so an order can be up to ${money(q.left)}.` };
}

module.exports = {
    isSmall, buyLimit, quote, checkBuy,
    SMALL_REPO_STARS, SMALL_REPO_LIMIT, LIMIT_PER_STAR, LIMIT_DAYS, JUST_ADDED_DAYS,
};

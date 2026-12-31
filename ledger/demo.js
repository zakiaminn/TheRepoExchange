// demo accounts. one is a supabase anonymous user, so it's a real account that trades by the
// same rules, but it has no email or password. this is what one opens with and how it's removed

const { buyLimit, isSmall } = require('./limits');

const DEMO_DAYS = 7;            // how long one lasts
const MAX_LISTINGS = 3;         // repos it can add to its own listings
const START_LISTINGS = 4;       // listings it opens with shares in, at most
const START_SPEND = 10000;      // the most it spends on each
const CONFIRM_DAYS = 1;         // how long a confirmation email holds off its removal
const BATCH = 500;              // accounts removed in one transaction

// whether supabase's public sign-in settings let someone open one
function isOffered(settings) {
    return settings?.external?.anonymous_users === true && settings.disable_signup !== true;
}

// the listings a demo account opens with: the one with the most stars in each category, in the
// order of the board. repos under the small repo line are left out, since they share a limit
function startingListings(board) {
    return Object.values(board)
        .map((repos) => repos[0])
        .filter((repo) => repo && !isSmall(repo.raw_stars))
        .slice(0, START_LISTINGS)
        .map((repo) => repo.ticker);
}

// how many shares it opens with in one of them. at least half the buying limit stays free
function startingShares({ price, stars }) {
    return Math.floor(Math.min(START_SPEND, buyLimit(stars) / 2) / price);
}

// removes demo accounts and everything tied to them, inside the caller's transaction: the one
// with `userId`, or a batch of those that have run out. returns how many went. a function in the
// database does it (see migrations/017_limited_logins.sql), since the ledger's own login can't
// delete anything
async function removeDemoAccounts(client, userId = null) {
    const res = await client.query(
        'SELECT private.remove_demo_accounts($1, $2, $3, $4) AS removed', [userId, DEMO_DAYS, CONFIRM_DAYS, BATCH]
    );
    return res.rows[0].removed;
}

module.exports = {
    isOffered, startingListings, startingShares, removeDemoAccounts,
    DEMO_DAYS, MAX_LISTINGS, START_LISTINGS, START_SPEND, BATCH,
};

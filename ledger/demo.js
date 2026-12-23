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
// with `userId`, or a batch of those that have run out. returns how many went.
//
// the supabase row is locked first. one that's becoming a full account holds that lock, and
// once it lets go the row isn't anonymous any more, so it doesn't match
async function removeDemoAccounts(client, userId = null) {
    const demos = await client.query(
        `SELECT id FROM auth.users
         WHERE is_anonymous AND CASE WHEN $1::uuid IS NOT NULL THEN id = $1 ELSE
               created_at < now() - make_interval(days => $2)
               AND (email_change_sent_at IS NULL OR email_change_sent_at < now() - make_interval(days => $3)) END
         ORDER BY created_at LIMIT $4
         FOR UPDATE`,
        [userId, DEMO_DAYS, CONFIRM_DAYS, BATCH]
    );
    const ids = demos.rows.map((row) => row.id);
    if (ids.length === 0) return 0;

    // calls before accounts, the order settlement locks them in. an order that's already
    // running finishes first, and a later one finds no account
    await client.query('SELECT 1 FROM calls WHERE user_id = ANY($1) ORDER BY id FOR UPDATE', [ids]);
    await client.query('SELECT 1 FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids]);

    const added = await client.query(
        `SELECT DISTINCT r.ticker FROM user_listings ul JOIN repositories r ON r.ticker = ul.ticker
         WHERE ul.user_id = ANY($1) AND r.source = 'user'`,
        [ids]
    );

    // trades have no foreign key to the account. everything else goes with the supabase user
    await client.query('DELETE FROM transactions WHERE user_id = ANY($1)', [ids]);
    await client.query('DELETE FROM auth.users WHERE id = ANY($1) AND is_anonymous', [ids]);
    await removeUnusedListings(client, added.rows.map((row) => row.ticker));
    return ids.length;
}

// takes down repos added from the app that no account has any more, so the worker doesn't go on
// pricing them. they're locked before the check, so nobody can add one in between
async function removeUnusedListings(client, tickers) {
    if (tickers.length === 0) return;
    await client.query('SELECT 1 FROM repositories WHERE ticker = ANY($1) ORDER BY ticker FOR UPDATE', [tickers]);
    const gone = await client.query(
        `DELETE FROM repositories r
         WHERE r.ticker = ANY($1) AND r.source = 'user'
           AND NOT EXISTS (SELECT 1 FROM user_listings WHERE ticker = r.ticker)
           AND NOT EXISTS (SELECT 1 FROM portfolios WHERE ticker = r.ticker)
           AND NOT EXISTS (SELECT 1 FROM transactions WHERE ticker = r.ticker)
           AND NOT EXISTS (SELECT 1 FROM calls WHERE ticker = r.ticker)
         RETURNING r.ticker`,
        [tickers]
    );
    const removed = gone.rows.map((row) => row.ticker);
    await client.query('DELETE FROM price_history WHERE ticker = ANY($1)', [removed]);
    await client.query('DELETE FROM price_adjustments WHERE ticker = ANY($1)', [removed]);
}

module.exports = {
    isOffered, startingListings, startingShares, removeDemoAccounts,
    DEMO_DAYS, MAX_LISTINGS, START_LISTINGS, START_SPEND, BATCH,
};

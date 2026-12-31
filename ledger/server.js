require('dotenv').config();
const crypto = require('crypto');
const { promisify } = require('util');
const gzip = promisify(require('zlib').gzip);
const express = require('express');
const compression = require('compression');
const cors = require('cors');
const { Pool } = require('pg');
const { createClient, isAuthSessionMissingError } = require('@supabase/supabase-js');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

// custom error class so we can throw stuff with a specific http status code attached
// and catch it separately from actual unexpected server errors down in the route handlers.
// `details` gets merged into the json response
class TradeError extends Error {
    constructor(message, statusCode = 400, details = {}) {
        super(message);
        this.name = 'TradeError';
        this.statusCode = statusCode;
        this.details = details;
    }
}

// sends a TradeError as its own status and message, anything else as a generic 500
function sendError(res, error, context) {
    if (error instanceof TradeError) {
        return res.status(error.statusCode).json({ error: error.message, ...error.details });
    }
    console.error(`[Ledger Error] ${context}: ${error.message}`);
    res.status(500).json({ error: "The ledger hit an internal error. Try again in a moment." });
}

// postgres aborts one transaction to break a deadlock (sqlstate 40P01) or when a
// serializable conflict can't be resolved (40001). the losing transaction gets rolled
// back cleanly, so we run it again on a fresh connection instead of returning a 500
const RETRYABLE_SQLSTATES = new Set(['40P01', '40001']);

// runs `executor` inside begin/commit on its own client and always releases it. on a
// retryable abort it rolls back and tries again (a few times, no backoff, since trades
// are quick), so callers only ever see a real result or a real error. the trade routes
// lock users before portfolios so concurrent trades can't deadlock
async function runInTransaction(executor, attempts = 3) {
    for (let attempt = 1; ; attempt++) {
        const client = await pool.connect();
        let broken;
        try {
            await client.query('BEGIN');
            const result = await executor(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            // rollback fails too if the connection is broken. the original error is still the
            // one that surfaces, and the connection is closed instead of going back to the pool
            try {
                await client.query({ text: 'ROLLBACK', query_timeout: 2000 });
            } catch (rollbackError) {
                broken = rollbackError;
            }
            if (RETRYABLE_SQLSTATES.has(error.code) && attempt < attempts) {
                console.warn(`[Ledger] retrying trade after ${error.code} (attempt ${attempt})`);
                continue;
            }
            throw error;
        } finally {
            client.release(broken);
        }
    }
}

// tickers are always "owner/repo" like "vercel/next.js". this makes sure whatever gets typed
// in doesn't have weird characters in it before it touches the db, and that neither half is
// "." or "..", which would turn into a different github api path
const TICKER_REGEX = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
function isValidTicker(ticker) {
    if (typeof ticker !== 'string' || ticker.length > 140 || !TICKER_REGEX.test(ticker)) return false;
    return ticker.split('/').every((part) => part !== '.' && part !== '..');
}

const money = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// the pricing formula is in ./pricing.js. the ledger only prices a repo itself when someone
// adds one to their own listings, and it uses the same inputs the worker does
const { computePrice, pastStars, PRICING_VERSION } = require('./pricing');
// the formula before it, and prices from the one before that, scaled to PRICING-2 when it came in
const PREVIOUS_VERSION = 'PRICING-2';
const ADJUSTED_VERSION = 'PRICING-2-adjusted';
// when the oldest prices a chart can draw were recorded: none from before this were scaled
const CHART_START = '2026-08-27T16:00:00Z';
const calls = require('./calls');
const limits = require('./limits');
const { totals } = require('./account');
const demo = require('./demo');
const { tokenChecker } = require('./auth');
const { connectionTo } = require('./database');

const MAX_USER_LISTINGS = 20;

const app = express();
app.disable('x-powered-by');
// we're behind render's proxy, so trust the x-forwarded-for header for req.ip
app.set('trust proxy', 1);

// the visitor's ip for rate limiting. render sits behind cloudflare, which puts the real
// client address in cf-connecting-ip and overwrites whatever a client sends in that header.
// locally there's no cloudflare, so it falls back to req.ip
function clientKey(req) {
    return ipKeyGenerator(req.get('cf-connecting-ip') || req.ip || '');
}

// signed-in routes are limited per user instead of per ip, so people sharing a network
// don't eat each other's allowance
function userKey(req) {
    return req.user ? `user:${req.user.id}` : clientKey(req);
}

const HOUR_MS = 60 * 60 * 1000;

// a limit per minute unless `options` says otherwise
function limiter(limit, message, keyGenerator = clientKey, options = {}) {
    return rateLimit({
        windowMs: 60 * 1000,
        limit,
        message: { error: message },
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator,
        ...options,
    });
}

// CLIENT_ORIGIN is a comma separated list of urls that are allowed to actually call this
// api. if it's not set we just default to localhost so local dev still works
const allowedOrigins = process.env.CLIENT_ORIGIN
? process.env.CLIENT_ORIGIN.split(',').map(o => o.trim().replace(/\/$/, ''))
  : ['http://localhost:3000'];

const siteOnly = {
    origin: function (origin, callback) {
        if (!origin) return callback(null, true); // no origin header = probably a server-to-server request or curl, let it through

        if (allowedOrigins.includes(origin.replace(/\/$/, ''))) {
            callback(null, true);
        } else {
            console.warn(`CORS rejected origin: ${origin}`);
            callback(null, false);
        }
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    credentials: true,
    maxAge: 2 * 60 * 60, // seconds a browser remembers this for. chrome stops at two hours
    optionsSuccessStatus: 200
};
// any site can read the listings, so a cache can give everyone the same copy
const anySite = { origin: '*', methods: ['GET'] };
app.use(cors((req, callback) => callback(null, req.path === '/api/discovery' ? anySite : siteOnly)));
// compresses answers over 1 kb, except the listings, which are compressed when they're read
app.use(compression());
app.use(express.json({ limit: '10kb' }));

// log posts with no origin header, could be someone poking around
app.use((req, res, next) => {
    if (req.method === 'POST' && !req.headers.origin) {
        console.warn(`[Security] POST request without Origin header to ${req.path} from IP ${req.ip}`);
    }
    next();
});

// health check for render and the keepalive workflow
app.get('/', (req, res) => {
    res.json({ status: 'ok', service: 'trx-ledger' });
});

// runs before auth, so a flood of bad tokens can't hammer supabase's auth api
const authGate = limiter(300, "Too many requests. Wait a minute and try again.");
// writes that lock rows get a much stricter limit than reads
const tradeLimiter = limiter(30, "Too many orders in a minute. Wait a moment and try again.", userKey);
const readLimiter = limiter(240, "Too many requests. Wait a moment and try again.", userKey);
// for the chart, which is asked for once per page view, and whether there are demo accounts
const publicLimiter = [
    limiter(120, "Too many requests. Wait a moment and try again."),
    limiter(600, "Too many requests from your network in an hour. Try again later.", clientKey, { windowMs: HOUR_MS }),
];
const settleLimiter = limiter(10, "Too many settlement requests.");
const cleanupLimiter = limiter(10, "Too many clean-up requests.");
// anyone can open another demo account, so what they add is limited per ip on top. the worker
// prices every repo that's added, every hour
const demoListingLimiter = limiter(10, "Too many requests to add repositories from demo accounts on your network today. A full account has its own, higher limit.", clientKey, {
    windowMs: 24 * HOUR_MS,
    skip: (req) => !req.user.is_anonymous,
});
// adding a repo that isn't listed takes one or two of the ledger's requests to github, which allows
// 5,000 an hour for all accounts together. 50 a day is all 20 listings and 30 names that were wrong
const lookupLimiter = limiter(50, "Too many repositories looked up on GitHub from your account in a day. Try again tomorrow.", userKey, {
    windowMs: 24 * HOUR_MS,
    skip: (req) => Boolean(req.listing),
});

// the connection pool for postgres. the timeouts make a busy pool or a slow query
// fail in seconds instead of hanging the request. query_timeout is the ledger's own clock, for
// when the connection is dead and the database can't answer at all.
// up to `min` connections stay open however long they're idle, and any above that close after 30
// idle seconds. keepalive checks each one after 10 quiet seconds, so a dead one gets closed
const pool = new Pool({
    ...connectionTo(process.env.DATABASE_URL),
    min: 4,
    max: 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    statement_timeout: 10000,
    query_timeout: 12000,
});

// a lost connection is an 'error' event, which would stop the process if nothing listened. the
// pool removes an idle one and opens another when it's needed. one that's lost during a
// transaction has its own event, and the query that fails reports it
pool.on('error', (error) => console.warn(`[Ledger] Idle database connection lost: ${error.message}`));
pool.on('connect', (client) => client.on('error', () => {}));

// this is a separate supabase client just for verifying jwts server-side, it doesn't touch
// the database directly at all, that's what the pg pool above is for. each check has five seconds,
// and one that takes longer has failed
const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const supabase = createClient(supabaseUrl, supabaseKey, {
    global: { fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) }) },
});

const checkToken = tokenChecker(supabaseUrl);

// the token from the authorization header, or null
function bearerToken(req) {
    const header = req.headers.authorization;
    return header && header.startsWith('Bearer ') ? header.split(' ')[1] : null;
}

const SIGNED_OUT = "You're signed out. Sign in again to continue.";
const SESSION_EXPIRED = "Your session expired. Sign in again to continue.";

// whether an error from supabase's client means the token was refused. supabase does that with a
// 400, 401 or 403 and a code of its own, and the client has a separate error for a session that has
// ended. any other error, like a lost connection or a rate limit, says nothing about the token
const isRefusal = (error) =>
    isAuthSessionMissingError(error) || ([400, 401, 403].includes(error.status) && Boolean(error.code));

// middleware that asks supabase whose token it is and puts the user on req. a session that was
// signed out or an account that was deleted is refused right away, so every route that writes or
// deletes something runs through this. nothing gets through if supabase can't say
const verifyAuth = async (req, res, next) => {
    const token = bearerToken(req);
    if (token === null) return res.status(401).json({ error: SIGNED_OUT });

    try {
        const { data, error } = await supabase.auth.getUser(token);
        if (error && isRefusal(error)) {
            console.warn(`[Auth] Supabase refused a token: ${error.message}`);
            return res.status(401).json({ error: SESSION_EXPIRED });
        }
        if (error) throw error;
        if (!data.user?.id) throw new Error("no user in the answer");
        req.user = data.user;
        next();
    } catch (error) {
        console.error(`[Auth] Supabase couldn't check a token: ${error.message} (status ${error.status || 'unknown'})`);
        res.status(503).json({ error: "Sign-in check failed. Try again in a moment." });
    }
};

// the same for routes that only read the account's own data, but the token is checked here, so it
// works until it expires, even after signing out. supabase is only asked about a token that can't
// be checked here. the only thing sure to be on req.user is the id
const verifyRead = async (req, res, next) => {
    const token = bearerToken(req);
    if (token === null) return res.status(401).json({ error: SIGNED_OUT });

    const { userId, refused, unsure } = await checkToken(token);
    if (userId) {
        req.user = { id: userId };
        return next();
    }
    if (refused) {
        console.warn(`[Auth] Token refused: ${refused}`);
        return res.status(401).json({ error: SESSION_EXPIRED });
    }
    console.warn(`[Auth] Asking Supabase about a token: ${unsure}`);
    return verifyAuth(req, res, next);
};

// finds a listing however the ticker was typed. returns the row or null
async function findRepo(db, ticker, columns = 'ticker', lock = '') {
    const res = await db.query(`SELECT ${columns} FROM repositories WHERE lower(ticker) = lower($1) ${lock}`, [ticker]);
    return res.rows[0] || null;
}

// the same for an order, which keeps the row until it's done. the price can't change while the
// order fills, so a holding's average price and its listing are always on the same formula (see
// data-engine/switch_pricing.py)
const findRepoToTrade = (client, ticker, columns) => findRepo(client, ticker, columns, 'FOR SHARE');

// finds an active listing by github's id for the repo, which stays the same through a rename.
// main listings come first. returns the row or null
async function findRepoByNodeId(db, nodeId) {
    if (!nodeId) return null;
    const res = await db.query(
        `SELECT ticker, source FROM repositories WHERE github_node_id = $1 AND is_active
         ORDER BY (source = 'worker') DESC, (lower(ticker) = lower(github_name)) DESC LIMIT 1`,
        [nodeId]
    );
    return res.rows[0] || null;
}

// checks the body of a buy or sell before anything touches the db
function readOrder(body) {
    const { ticker, shares, expectedPrice } = body || {};
    if (typeof expectedPrice !== 'number' || !Number.isFinite(expectedPrice) || expectedPrice <= 0) {
        throw new TradeError("Invalid expected price.");
    }
    if (typeof shares !== 'number' || !Number.isInteger(shares) || shares <= 0 || shares > 1000000) {
        throw new TradeError("Invalid share quantity.");
    }
    if (!isValidTicker(ticker)) {
        throw new TradeError("Invalid ticker format. Expected 'owner/repo'.");
    }
    return { ticker, shares, expectedPrice };
}

// reject if the price moved more than 1% since the user opened the ticket. this is the
// slippage check, so nobody can quote an old price and get a better deal than what's live
// right now. the new price goes back with the error so the ticket can update
function checkSlippage(price, expectedPrice) {
    if (Math.abs(price - expectedPrice) / expectedPrice > 0.01) {
        throw new TradeError(`Price moved to ${money(price)} since you opened the ticket.`, 409, { price });
    }
}

// whether a listing was added by someone and has less than a week of readings
const justAddedSql = (table) => `(${table}.source = 'user' AND NOT EXISTS (
    SELECT 1 FROM price_history h WHERE h.ticker = ${table}.ticker AND h.stars IS NOT NULL
    AND h.created_at <= now() - interval '${limits.JUST_ADDED_DAYS} days'))`;
const JUST_ADDED = `${justAddedSql('repositories')} AS just_added`;

// what an account has already put into the repos that share a buying limit with this one: the
// cost of the shares it holds, and what it spent in the last week. a small or just added repo
// shares its limit with all the others, on the main listings or not. a larger one only shares
// it with a second listing of the same github repo
async function limitUsage(db, userId, { ticker, stars, justAdded }) {
    const [sharing, key] = limits.isSmall(stars) || justAdded
        ? [`(COALESCE(r.raw_stars, 0) < $2 OR ${justAddedSql('r')})`, limits.SMALL_REPO_STARS]
        : ['(r.ticker = $2 OR r.github_node_id = (SELECT github_node_id FROM repositories WHERE ticker = $2))', ticker];
    const res = await db.query(
        `SELECT
            (SELECT COALESCE(SUM(p.shares * p.average_price), 0)
             FROM portfolios p JOIN repositories r ON r.ticker = p.ticker
             WHERE p.user_id = $1 AND p.shares > 0 AND ${sharing}) AS held,
            (SELECT COALESCE(SUM(t.shares * t.execution_price), 0)
             FROM transactions t JOIN repositories r ON r.ticker = t.ticker
             WHERE t.user_id = $1 AND t.action = 'BUY'
               AND t.created_at > now() - make_interval(days => $3) AND ${sharing}) AS bought`,
        [userId, key, limits.LIMIT_DAYS]
    );
    return { held: Number(res.rows[0].held), bought: Number(res.rows[0].bought) };
}

// buys shares, inside the caller's transaction. checks the price hasn't moved too much, locks
// the user's row so two trades can't race each other, and updates three tables. every purchase
// goes through this. returns the fill
async function buyShares(client, userId, { ticker, shares, expectedPrice }) {
    const stock = await findRepoToTrade(client, ticker, `ticker, current_price, raw_stars, source, is_active, ${JUST_ADDED}`);
    if (!stock || stock.is_active !== true) throw new TradeError("Not listed.", 404);
    const price = Number(stock.current_price);
    checkSlippage(price, expectedPrice);

    const totalCost = Number((price * shares).toFixed(2));
    // this ticker comes from the db so we know it's the right casing
    const trueTicker = stock.ticker;

    // lock the row so nobody else can mess with the balance mid-trade. without this
    // two buy requests firing at the same time could both read the same balance and
    // both succeed even if the user can only actually afford one of them. users get
    // locked before portfolios here and in the sell route, so a buy and a sell
    // racing on the same holding can't deadlock
    const userRes = await client.query('SELECT cash_balance FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (userRes.rows.length === 0) throw new TradeError("Account not found.", 404);
    const cash = Number(userRes.rows[0].cash_balance);

    // check the user can actually afford this
    if (cash < totalCost) throw new TradeError("Insufficient purchasing power.");

    // and that it's within the buying limit. the row lock is already held, so orders
    // sent at the same moment count each other
    const repo = { ticker: trueTicker, stars: stock.raw_stars, justAdded: stock.just_added };
    const usage = await limitUsage(client, userId, repo);
    const allowed = limits.checkBuy({ ...repo, cost: totalCost, ...usage });
    if (!allowed.ok) throw new TradeError(allowed.error);

    await client.query('UPDATE users SET cash_balance = cash_balance - $1 WHERE id = $2', [totalCost, userId]);

    // upsert. if they already own this stock, add to it and recalc the avg price as
    // a weighted average: (old shares * old avg price + new shares * new price) /
    // total shares, which gives the new blended cost basis. it's only rounded where
    // it's shown, so shares * average_price stays what was paid
    const portfolioQuery = `
        INSERT INTO portfolios (user_id, ticker, shares, average_price)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id, ticker)
        DO UPDATE SET
            shares = portfolios.shares + $3,
            average_price = ((portfolios.shares * portfolios.average_price) + ($3 * $4)) / (portfolios.shares + $3);
    `;
    await client.query(portfolioQuery, [userId, trueTicker, shares, price]);

    // append-only log of every trade ever made, mostly just for a paper trail
    await client.query(
        'INSERT INTO transactions (user_id, ticker, action, shares, execution_price) VALUES ($1, $2, $3, $4, $5)',
        [userId, trueTicker, 'BUY', shares, price]
    );

    // buying a repo someone added puts it on your own listings too
    if (stock.source === 'user') {
        await client.query(
            'INSERT INTO user_listings (user_id, ticker) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [userId, trueTicker]
        );
    }

    return { ticker: trueTicker, price, total: totalCost };
}

// the buy route. the whole trade runs in one transaction, and retries itself if postgres
// aborts it for a deadlock
app.post('/api/buy', authGate, verifyAuth, tradeLimiter, async (req, res) => {
    try {
        const order = readOrder(req.body);
        const fill = await runInTransaction((client) => buyShares(client, req.user.id, order));
        res.json({ success: true, action: 'BUY', shares: order.shares, ...fill });
    } catch (error) {
        sendError(res, error, 'Buy transaction failed');
    }
});

// the buying limit for a repo and how much of it the account has used, for the order ticket
app.get('/api/limits/:owner/:repo', authGate, verifyRead, readLimiter, async (req, res) => {
    const ticker = `${req.params.owner}/${req.params.repo}`;
    if (!isValidTicker(ticker)) {
        return res.status(400).json({ error: "Invalid repository format." });
    }
    try {
        const found = await findRepo(pool, ticker, `ticker, raw_stars, ${JUST_ADDED}`);
        if (!found) throw new TradeError("Not listed.", 404);
        const repo = { ticker: found.ticker, stars: found.raw_stars, justAdded: found.just_added };
        const usage = await limitUsage(pool, req.user.id, repo);
        res.json({ ticker: repo.ticker, ...limits.quote({ ...repo, ...usage }) });
    } catch (error) {
        sendError(res, error, 'Limit quote failed');
    }
});

// same as buy but in reverse. checks they own enough shares instead of checking they
// have enough cash. a listing that went inactive can still be sold at its last price, and
// the buying limit doesn't apply
app.post('/api/sell', authGate, verifyAuth, tradeLimiter, async (req, res) => {
    const userId = req.user.id;

    try {
        const { ticker, shares, expectedPrice } = readOrder(req.body);

        const fill = await runInTransaction(async (client) => {
            const stock = await findRepoToTrade(client, ticker, 'ticker, current_price');
            if (!stock) throw new TradeError("Not listed.", 404);
            const price = Number(stock.current_price);
            checkSlippage(price, expectedPrice);

            // this ticker comes from the db so we know it's the right casing
            const trueTicker = stock.ticker;
            const totalValue = Number((price * shares).toFixed(2));

            // lock users before portfolios, same as the buy route, so a buy and a sell on
            // the same holding can't grab the two rows in opposite orders and deadlock. the
            // balance isn't read here, the lock just keeps the ordering
            const userRes = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
            if (userRes.rows.length === 0) throw new TradeError("Account not found.", 404);

            // then the portfolio row: check they actually own enough shares to sell. same
            // race protection as the buy route, just on shares instead of cash
            const portRes = await client.query('SELECT shares FROM portfolios WHERE user_id = $1 AND ticker = $2 FOR UPDATE', [userId, trueTicker]);
            if (portRes.rows.length === 0 || portRes.rows[0].shares < shares) {
                throw new TradeError("You don't hold that many shares.");
            }

            await client.query('UPDATE users SET cash_balance = cash_balance + $1 WHERE id = $2', [totalValue, userId]);

            // the average price stays the same on a sale. what these shares cost goes on the
            // trade, so the profit from it is settled even if the average is scaled later
            const left = await client.query(
                `UPDATE portfolios SET shares = shares - $1 WHERE user_id = $2 AND ticker = $3
                 RETURNING $1::int * average_price AS cost`,
                [shares, userId, trueTicker]
            );

            await client.query(
                `INSERT INTO transactions (user_id, ticker, action, shares, execution_price, cost)
                 VALUES ($1, $2, 'SELL', $3, $4, $5)`,
                [userId, trueTicker, shares, price, left.rows[0].cost]
            );

            return { ticker: trueTicker, price, total: totalValue };
        });

        res.json({ success: true, action: 'SELL', shares, ...fill });
    } catch (error) {
        sendError(res, error, 'Sell transaction failed');
    }
});

// just returns how much cash the logged in user has, used for the "purchasing power" display
app.get('/api/balance/:userId', authGate, verifyRead, readLimiter, async (req, res) => {
    // req.params.userId is ignored. the id comes from the verified token, so changing the
    // url can't read someone else's balance
    const userId = req.user.id;

    try {
        const result = await pool.query('SELECT cash_balance FROM users WHERE id = $1', [userId]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: "Account not found." });
        }

        res.json({ balance: Number(result.rows[0].cash_balance) });
    } catch (error) {
        sendError(res, error, 'Balance query failed');
    }
});

// returns everything the user currently owns, joined against repositories so we can send
// back the live current price alongside their average entry price
app.get('/api/portfolio/:userId', authGate, verifyRead, readLimiter, async (req, res) => {
    const userId = req.user.id; // verified token id, not the url param, same as balance

    try {
        const query = `
            SELECT p.ticker, p.shares, p.average_price, r.current_price
            FROM portfolios p
            JOIN repositories r ON p.ticker = r.ticker
            WHERE p.user_id = $1 AND p.shares > 0
        `;
        const result = await pool.query(query, [userId]);
        res.json({ portfolio: result.rows });
    } catch (error) {
        sendError(res, error, 'Portfolio query failed');
    }
});

// everything on the portfolio page: the holdings, what the account is worth, and where its gain
// or loss since it opened came from (see ./account.js). it's one query, so a trade can't land
// between two of the numbers
app.get('/api/account', authGate, verifyRead, readLimiter, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT u.cash_balance, u.starting_cash, h.*, c.*, s.*
             FROM users u
             CROSS JOIN LATERAL (
                SELECT COALESCE(json_agg(json_build_object(
                           'ticker', p.ticker, 'shares', p.shares,
                           'average_price', p.average_price, 'current_price', r.current_price
                       ) ORDER BY p.shares * r.current_price DESC, p.ticker), '[]') AS holdings,
                       COALESCE(sum(p.shares * r.current_price), 0) AS positions,
                       COALESCE(sum(p.shares * p.average_price), 0) AS cost_basis
                FROM portfolios p JOIN repositories r ON r.ticker = p.ticker
                WHERE p.user_id = u.id AND p.shares > 0
             ) h
             CROSS JOIN LATERAL (
                SELECT COALESCE(sum(stake) FILTER (WHERE status = 'open'), 0) AS open_stakes,
                       count(*) FILTER (WHERE status = 'open')::int AS open_calls,
                       COALESCE(sum(payout - stake) FILTER (WHERE status <> 'open'), 0) AS settled_profit,
                       count(*) FILTER (WHERE status <> 'open')::int AS settled_calls
                FROM calls WHERE user_id = u.id
             ) c
             CROSS JOIN LATERAL (
                SELECT COALESCE(sum(shares * execution_price - cost), 0) AS sales_profit,
                       count(cost)::int AS sales,
                       (count(*) - count(cost))::int AS sales_without_cost
                FROM transactions WHERE user_id = u.id AND action = 'SELL'
             ) s
             WHERE u.id = $1`,
            [req.user.id]
        );
        const row = result.rows[0];
        if (!row) throw new TradeError("Account not found.", 404);
        res.json({
            startingCash: Number(row.starting_cash),
            cash: Number(row.cash_balance),
            positions: Number(row.positions),
            costBasis: Math.round(Number(row.cost_basis) * 100) / 100,
            openStakes: Number(row.open_stakes),
            openCalls: row.open_calls,
            sales: row.sales,
            salesWithoutCost: row.sales_without_cost,
            settledCalls: row.settled_calls,
            ...totals({
                cash: row.cash_balance, startingCash: row.starting_cash,
                positions: row.positions, costBasis: row.cost_basis, openStakes: row.open_stakes,
                salesProfit: row.sales_profit, saleCount: row.sales, settledProfit: row.settled_profit,
            }),
            holdings: row.holdings,
        });
    } catch (error) {
        sendError(res, error, 'Account query failed');
    }
});

// repo calls: a prediction that a repo reaches a star target by a deadline, settled
// even-money from the same wallet. the rules are in ./calls.js, and calls are opened and
// judged against the star readings the worker records each pass

// the last week of star readings for a ticker, oldest first, as { at, stars }
async function starReadings(db, ticker) {
    const res = await db.query(
        `SELECT created_at, stars FROM price_history
         WHERE ticker = $1 AND stars IS NOT NULL AND created_at > now() - interval '7 days'
         ORDER BY created_at ASC`,
        [ticker]
    );
    return res.rows.map((r) => ({ at: new Date(r.created_at).getTime(), stars: Number(r.stars) }));
}

// everything the calls form needs to know about a repo before a call is opened: whether it
// can take calls, its star count, and its recent pace (the min target depends on the
// deadline, so the form works it out with the same formula)
async function callQuote(db, ticker, userId) {
    const repo = await findRepo(db, ticker, 'ticker, raw_stars, is_active, source, priced_at');
    if (!repo) throw new TradeError("Not listed.", 404);
    const velocityPerDay = calls.starVelocity(await starReadings(db, repo.ticker));
    const currentStars = Number(repo.raw_stars);
    const pricedAtMs = repo.priced_at ? new Date(repo.priced_at).getTime() : NaN;
    const eligible = calls.eligibility({
        source: repo.source, isActive: repo.is_active, currentStars, pricedAtMs, velocityPerDay,
    });
    const open = await db.query(
        "SELECT COALESCE(SUM(stake), 0) AS open FROM calls WHERE user_id = $1 AND status = 'open'",
        [userId]
    );
    return {
        ticker: repo.ticker,
        currentStars,
        pricedAt: repo.priced_at,
        velocityPerDay,
        eligible: eligible.ok,
        reason: eligible.ok ? null : eligible.error,
        openStake: Number(open.rows[0].open),
        maxOpenStake: calls.MAX_OPEN_STAKE,
        maxStake: calls.MAX_STAKE,
    };
}

app.get('/api/calls/quote/:owner/:repo', authGate, verifyRead, readLimiter, async (req, res) => {
    const ticker = `${req.params.owner}/${req.params.repo}`;
    if (!isValidTicker(ticker)) {
        return res.status(400).json({ error: "Invalid repository format." });
    }
    try {
        res.json(await callQuote(pool, ticker, req.user.id));
    } catch (error) {
        sendError(res, error, 'Call quote failed');
    }
});

// opens a call: checks the repo can take calls and the target clears its recent pace,
// debits the stake, and records the call, all in one locked transaction like a buy
app.post('/api/calls', authGate, verifyAuth, tradeLimiter, async (req, res) => {
    const { ticker, targetStars, stake, deadline } = req.body || {};
    const userId = req.user.id;

    if (!isValidTicker(ticker)) {
        return res.status(400).json({ error: "Invalid ticker format. Expected 'owner/repo'." });
    }
    const deadlineMs = typeof deadline === 'string' ? Date.parse(deadline) : NaN;
    if (Number.isNaN(deadlineMs)) {
        return res.status(400).json({ error: "Invalid deadline." });
    }

    try {
        const created = await runInTransaction(async (client) => {
            const repo = await findRepo(client, ticker, 'ticker, raw_stars, is_active, source, priced_at');
            if (!repo) throw new TradeError("Not listed.", 404);
            const trueTicker = repo.ticker;
            const currentStars = Number(repo.raw_stars);
            const velocityPerDay = calls.starVelocity(await starReadings(client, trueTicker));

            const eligible = calls.eligibility({
                source: repo.source, isActive: repo.is_active, currentStars,
                pricedAtMs: repo.priced_at ? new Date(repo.priced_at).getTime() : NaN,
                velocityPerDay,
            });
            if (!eligible.ok) throw new TradeError(eligible.error);

            // lock the wallet row first, so two calls opened at once see each other's stake
            const userRes = await client.query('SELECT cash_balance FROM users WHERE id = $1 FOR UPDATE', [userId]);
            if (userRes.rows.length === 0) throw new TradeError("Account not found.", 404);
            const open = await client.query(
                "SELECT COALESCE(SUM(stake), 0) AS open FROM calls WHERE user_id = $1 AND status = 'open'",
                [userId]
            );

            const v = calls.validateOpen({
                stake, targetStars, currentStars, velocityPerDay, deadlineMs,
                openStake: Number(open.rows[0].open),
            });
            if (!v.ok) throw new TradeError(v.error);
            if (Number(userRes.rows[0].cash_balance) < v.stake) throw new TradeError("Insufficient purchasing power.");

            await client.query('UPDATE users SET cash_balance = cash_balance - $1 WHERE id = $2', [v.stake, userId]);

            const insert = await client.query(
                `INSERT INTO calls (user_id, ticker, direction, target_stars, stake, deadline, opening_stars)
                 VALUES ($1, $2, 'above', $3, $4, $5, $6)
                 RETURNING id, ticker, direction, target_stars, stake, deadline, status, opening_stars, created_at`,
                [userId, trueTicker, v.targetStars, v.stake, new Date(deadlineMs).toISOString(), currentStars]
            );
            return insert.rows[0];
        });

        res.json({ success: true, call: created });
    } catch (error) {
        sendError(res, error, 'Call open failed');
    }
});

// lists the logged-in user's calls, open ones first, then by deadline. keyed off the
// verified token id
app.get('/api/calls', authGate, verifyRead, readLimiter, async (req, res) => {
    const userId = req.user.id;
    try {
        const result = await pool.query(
            `SELECT id, ticker, direction, target_stars, stake, deadline, status,
                    opening_stars, created_at, resolved_at, resolved_stars, payout
             FROM calls WHERE user_id = $1
             ORDER BY (status = 'open') DESC, deadline ASC, created_at DESC`,
            [userId]
        );
        res.json({ calls: result.rows });
    } catch (error) {
        sendError(res, error, 'Calls list failed');
    }
});

// constant-time check of the scheduler's shared secret
function secretMatches(given, expected) {
    if (typeof given !== 'string' || !expected) return false;
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
}

// claims up to 500 open calls past their deadline, oldest first, along with what each one is
// judged on: the first star count at or after its deadline (null while there's none) and the last
// one on record. calls that another run has claimed are passed over
async function claimDueCalls(client) {
    const res = await client.query(
        `WITH due AS MATERIALIZED (
            SELECT id, user_id, ticker, direction, target_stars, stake, deadline
            FROM calls
            WHERE status = 'open' AND deadline <= now()
            ORDER BY deadline
            LIMIT 500
            FOR UPDATE SKIP LOCKED
         )
         SELECT due.*, after.stars AS stars_after, COALESCE(last.stars, r.raw_stars) AS last_stars
         FROM due
         LEFT JOIN LATERAL (
            SELECT stars FROM price_history
            WHERE ticker = due.ticker AND stars IS NOT NULL AND created_at >= due.deadline
            ORDER BY created_at LIMIT 1
         ) AS after ON TRUE
         LEFT JOIN LATERAL (
            SELECT stars FROM price_history
            WHERE ticker = due.ticker AND stars IS NOT NULL
            ORDER BY created_at DESC LIMIT 1
         ) AS last ON TRUE
         LEFT JOIN repositories r ON r.ticker = due.ticker
         ORDER BY due.deadline`
    );
    return res.rows;
}

// how many separate hours since each call's deadline the worker priced the main listings in, by
// call id. an hour counts once at least half of the active ones have a star reading from it, so a
// pass that stopped early doesn't. only the part of the hour after the deadline counts, so for
// each hour this finds the latest deadline that still has half of them after it. `due` has the
// oldest deadline first
async function pricedHoursSince(db, due) {
    if (due.length === 0) return new Map();
    const res = await db.query(
        `WITH latest AS (
            SELECT date_trunc('hour', ph.created_at) AS hour, max(ph.created_at) AS at
            FROM price_history ph JOIN repositories r ON r.ticker = ph.ticker
            WHERE r.source = 'worker' AND ph.stars IS NOT NULL AND ph.created_at >= $2
            GROUP BY 1, ph.ticker
         ), ranked AS (
            SELECT at, row_number() OVER (PARTITION BY hour ORDER BY at DESC) AS place FROM latest
         ), priced AS MATERIALIZED (
            SELECT at AS until FROM ranked
            WHERE place = (SELECT GREATEST(1, (count(*) + 1) / 2) FROM repositories WHERE source = 'worker' AND is_active)
         )
         SELECT c.id, (SELECT count(*)::int FROM priced WHERE until >= c.deadline) AS hours
         FROM calls c WHERE c.id = ANY($1)`,
        [due.map((call) => call.id), due[0].deadline]
    );
    return new Map(res.rows.map((row) => [row.id, row.hours]));
}

// writes the results in trx.results and pays them out, all inside the database. the accounts to
// pay are locked first, in the order of their ids like everywhere that locks several, and each
// gets the sum of its payouts in one update. a second update of the same account would also lock
// its row in auth.users, which an account's removal holds while it waits for the calls.
// if anything fails, or an account stays locked for four seconds, all of that is undone and the
// calls are written one at a time, each in a block that's undone alone. this part never waits for
// a lock, so it can't deadlock either. the first error goes in trx.undone and each call's in trx.failed
const WRITE_RESULTS = `DO $$
DECLARE
    result record;
    failed jsonb := '{}';
BEGIN
    BEGIN
        SET LOCAL lock_timeout = '4s';
        PERFORM 1 FROM users WHERE id IN (
            SELECT user_id FROM jsonb_to_recordset(current_setting('trx.results')::jsonb) AS r (user_id uuid, payout numeric)
            WHERE payout > 0
        ) ORDER BY id FOR NO KEY UPDATE;

        WITH settled AS (
            UPDATE calls SET status = r.status, payout = r.payout, resolved_at = now(), resolved_stars = r.stars
            FROM jsonb_to_recordset(current_setting('trx.results')::jsonb) AS r (id uuid, status text, payout numeric, stars bigint)
            WHERE calls.id = r.id AND calls.status = 'open'
            RETURNING calls.user_id, calls.payout
        )
        UPDATE users SET cash_balance = cash_balance + paid.total
        FROM (SELECT user_id, sum(payout) AS total FROM settled WHERE payout > 0 GROUP BY user_id) paid
        WHERE users.id = paid.user_id;
    EXCEPTION WHEN OTHERS THEN
        PERFORM set_config('trx.undone', SQLERRM, true);
        FOR result IN
            SELECT * FROM jsonb_to_recordset(current_setting('trx.results')::jsonb)
                AS r (id uuid, user_id uuid, status text, payout numeric, stars bigint)
        LOOP
            BEGIN
                UPDATE calls SET status = result.status, payout = result.payout, resolved_at = now(), resolved_stars = result.stars
                WHERE id = result.id AND status = 'open';
                IF FOUND AND result.payout > 0 THEN
                    PERFORM 1 FROM auth.users WHERE id = result.user_id FOR KEY SHARE NOWAIT;
                    PERFORM 1 FROM users WHERE id = result.user_id FOR NO KEY UPDATE NOWAIT;
                    UPDATE users SET cash_balance = cash_balance + result.payout WHERE id = result.user_id;
                END IF;
            EXCEPTION WHEN OTHERS THEN
                failed := failed || jsonb_build_object(result.id, SQLERRM);
            END;
        END LOOP;
    END;
    PERFORM set_config('trx.failed', failed::text, true);
END $$`;

// records what each call was settled as and credits the payouts, inside the caller's transaction.
// returns the error of each call that couldn't be written, by id
async function writeResults(client, results) {
    if (results.length === 0) return {};
    await client.query("SELECT set_config('trx.results', $1, true)", [JSON.stringify(results)]);
    await client.query(WRITE_RESULTS);
    const res = await client.query("SELECT current_setting('trx.failed')::jsonb AS failed, current_setting('trx.undone', true) AS undone");
    const { failed, undone } = res.rows[0];
    if (undone) console.warn(`[Ledger] Settled ${results.length} calls one at a time: ${undone}`);
    return failed;
}

// settles open calls past their deadline. each call is judged on the first star reading at
// or after its deadline (see resolveStars in ./calls.js). a scheduler calls it, not a user,
// so it's behind a shared secret instead of user auth. however many calls are due, it sends the
// same few queries
app.post('/api/calls/settle', settleLimiter, async (req, res) => {
    if (!secretMatches(req.get('x-cron-secret'), process.env.CRON_SECRET)) {
        return res.status(401).json({ error: "Unauthorized." });
    }

    try {
        const tally = await runInTransaction(async (client) => {
            const due = await claimDueCalls(client);
            const pricedHours = await pricedHoursSince(client, due.filter((call) => call.stars_after === null));

            const counts = { won: 0, lost: 0, void: 0, waiting: 0, failed: 0 };
            const fail = (id, message) => {
                console.error(`[Ledger Error] Settling call ${id} failed: ${message}`);
                counts.failed++;
            };

            const results = [];
            for (const call of due) {
                try {
                    const resolved = calls.resolveStars({
                        readingAfter: call.stars_after === null ? null : { stars: call.stars_after },
                        pricedHours: pricedHours.get(call.id) ?? 0,
                        lastKnownStars: call.last_stars,
                    });
                    if (resolved === 'wait') {
                        counts.waiting++;
                        continue;
                    }
                    const decision = resolved === 'void'
                        ? calls.voidRefund({ stake: call.stake })
                        : calls.settle({
                            targetStars: call.target_stars, stake: call.stake,
                            resolvedStars: resolved.stars, direction: call.direction,
                        });
                    results.push({ id: call.id, user_id: call.user_id, stars: resolved.stars ?? null, ...decision });
                } catch (error) {
                    fail(call.id, error.message);
                }
            }

            const errors = await writeResults(client, results);
            for (const { id, status } of results) {
                if (id in errors) fail(id, errors[id]);
                else counts[status]++;
            }
            return counts;
        });

        res.json(tally);
    } catch (error) {
        sendError(res, error, 'Call settle failed');
    }
});

// the star readings on either side of the moments a day and a week before a listing was priced.
// the two past counts in its price come from these (see pastStars in ./pricing.js)
async function readingsBefore(db, ticker) {
    const res = await db.query(
        `SELECT d.days, b.created_at AS before_at, b.stars AS before_stars,
                a.created_at AS after_at, a.stars AS after_stars
         FROM repositories r CROSS JOIN (VALUES (1), (7)) AS d (days)
         LEFT JOIN LATERAL (
            SELECT created_at, stars FROM price_history
            WHERE ticker = r.ticker AND stars IS NOT NULL
              AND created_at <= r.priced_at - d.days * interval '24 hours'
            ORDER BY created_at DESC LIMIT 1
         ) b ON TRUE
         LEFT JOIN LATERAL (
            SELECT created_at, stars FROM price_history
            WHERE ticker = r.ticker AND stars IS NOT NULL
              AND created_at > r.priced_at - d.days * interval '24 hours' AND created_at < r.priced_at
            ORDER BY created_at LIMIT 1
         ) a ON TRUE
         WHERE r.ticker = $1 ORDER BY d.days`,
        [ticker]
    );
    const reading = (at, stars) => (at ? { at, stars } : null);
    return res.rows.map((r) => ({
        days: r.days, before: reading(r.before_at, r.before_stars), after: reading(r.after_at, r.after_stars),
    }));
}

// price history for the chart on the asset page, plus the numbers behind the current price.
// public and read-only. the chart draws one point per day, so this sends the last price of each
// day, found with one index lookup per day. after 90 days it's the only one that's kept (see
// data-engine/thin_history.sql). prices from before a formula change are scaled by the
// listing's own price change at it. `scaled` on a point is how many of the changes in
// `adjustments`, newest first, it was scaled by
app.get('/api/history/:owner/:repo', publicLimiter, async (req, res) => {
    const ticker = `${req.params.owner}/${req.params.repo}`;

    if (!isValidTicker(ticker)) {
        return res.status(400).json({ error: "Invalid repository format." });
    }

    try {
        const asset = await findRepo(
            pool, ticker,
            `ticker, current_price, raw_stars, raw_forks, raw_watchers, raw_open_issues, raw_open_prs,
             stars_day_ago, stars_week_ago, repo_created_at, priced_at, description, source, is_active,
             pricing_version`
        );
        if (!asset) {
            return res.status(404).json({ error: "Not listed.", listed: false });
        }

        const [points, switches, readings] = await Promise.all([
            pool.query(
                `SELECT TO_CHAR(p.created_at, 'YYYY-MM-DD') AS time, p.price AS value, p.pricing_version
                 FROM (
                    SELECT min(created_at)::date AS first, max(created_at)::date AS last
                    FROM price_history WHERE ticker = $1 AND created_at >= $5
                 ) span
                 CROSS JOIN LATERAL generate_series(0, span.last - span.first) AS d (n)
                 CROSS JOIN LATERAL (
                    SELECT price, pricing_version, created_at FROM price_history
                    WHERE ticker = $1 AND pricing_version IN ($2, $3, $4)
                      AND created_at >= span.first + d.n AND created_at < span.first + d.n + 1
                    ORDER BY created_at DESC LIMIT 1
                 ) p
                 ORDER BY p.created_at ASC`,
                [asset.ticker, PRICING_VERSION, PREVIOUS_VERSION, ADJUSTED_VERSION, CHART_START]
            ),
            pool.query(
                `SELECT DISTINCT ON (to_version) to_version, switched_at, ratio FROM price_adjustments
                 WHERE ticker = $1 AND to_version IN ($2, $3) ORDER BY to_version DESC, switched_at DESC`,
                [asset.ticker, PRICING_VERSION, PREVIOUS_VERSION]
            ),
            readingsBefore(pool, asset.ticker),
        ]);

        // a listing that hasn't moved to the current formula yet has nothing to scale by for it
        const latest = switches.rows.find((s) => s.to_version === PRICING_VERSION);
        const moved = asset.pricing_version === PRICING_VERSION && latest ? 1 : 0;
        const history = points.rows.map((row) => {
            const older = row.pricing_version !== PRICING_VERSION;
            const value = Number(row.value) * (older && moved ? Number(latest.ratio) : 1);
            const scaled = (older ? moved : 0) + (row.pricing_version === ADJUSTED_VERSION ? 1 : 0);
            return { time: row.time, value: Math.round(value * 100) / 100, scaled };
        });
        const adjustments = switches.rows
            .filter((s) => s.to_version !== PRICING_VERSION || moved)
            .map((s) => ({ version: s.to_version, switchedAt: s.switched_at, ratio: Number(s.ratio) }));

        res.json({ ticker: asset.ticker, pricingVersion: PRICING_VERSION, history, adjustments, readings, asset });
    } catch (error) {
        sendError(res, error, 'History query failed');
    }
});

// github requests for listings added from the app. a token raises the rate limit from 60 an
// hour to 5,000
function github(path) {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'trx-ledger' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    return fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(10000) });
}

function githubFailure(status) {
    if (status === 403 || status === 429) {
        return new TradeError("GitHub is rate limiting the exchange. Try again in a few minutes.", 503);
    }
    return new TradeError("GitHub didn't respond. Try again in a minute.", 502);
}

// whether github has blocked a repo: a 451 for a legal takedown, or a 403 whose body says why
async function isBlocked(res) {
    if (res.status === 451) return true;
    if (res.status !== 403) return false;
    const body = await res.json().catch(() => null);
    return Boolean(body && body.block);
}

// a public repo's metrics straight from github, the same inputs the worker prices with. the
// open pr count comes from asking for one pr per page and reading the page count out of the
// Link header, and a repo with pull requests turned off (a 404 there) has none open. github
// follows renames, so the ticker that comes back is the canonical one
async function fetchRepoMetrics(ticker) {
    let repoRes;
    try { repoRes = await github(`/repos/${ticker}`); }
    catch { throw githubFailure(502); }
    if (repoRes.status === 404) {
        throw new TradeError("That repository doesn't exist on GitHub, or it's private.", 404);
    }
    if (await isBlocked(repoRes)) {
        throw new TradeError("GitHub has blocked access to that repository.", 404);
    }
    if (!repoRes.ok) throw githubFailure(repoRes.status);
    const d = await repoRes.json();
    if (d.private || typeof d.full_name !== 'string' || !isValidTicker(d.full_name)) {
        throw new TradeError("That repository doesn't exist on GitHub, or it's private.", 404);
    }

    let prRes;
    try { prRes = await github(`/repos/${d.full_name}/pulls?state=open&per_page=1`); }
    catch { throw githubFailure(502); }
    let openPrs = 0;
    if (prRes.status !== 404) {
        if (!prRes.ok) throw githubFailure(prRes.status);
        const link = prRes.headers.get('link') || '';
        const last = link.match(/[?&]page=(\d+)>;\s*rel="last"/);
        openPrs = last ? Number(last[1]) : (await prRes.json()).length;
    }

    const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const openIssuesTotal = n(d.open_issues_count); // github counts open prs in here too
    let description = typeof d.description === 'string' ? d.description : '';
    if (description.length > 500) description = description.substring(0, 497) + '...';

    return {
        ticker: d.full_name,
        nodeId: typeof d.node_id === 'string' ? d.node_id : null,
        stars: n(d.stargazers_count),
        forks: n(d.forks_count),
        watchers: n(d.subscribers_count),
        openPrs,
        openIssues: Math.max(0, openIssuesTotal - openPrs),
        pushedAt: d.pushed_at || null,
        createdAt: d.created_at || null,
        description,
        category: typeof d.language === 'string' ? d.language : null,
    };
}

// lists a repo nobody has listed yet, inside the caller's transaction, with a price from github's
// numbers and one history point
async function listRepo(client, m) {
    // there are no readings yet, so both past counts come from the repo's average since it was
    // created
    const pricedAt = new Date();
    const [starsDayAgo, starsWeekAgo] = [1, 7].map((days) => pastStars({
        days, now: { at: pricedAt.getTime(), stars: m.stars },
        created: m.createdAt && Date.parse(m.createdAt),
    }));
    const price = computePrice({
        stars: m.stars, forks: m.forks, watchers: m.watchers,
        openIssues: m.openIssues, openPrs: m.openPrs, starsDayAgo, starsWeekAgo,
    });
    const inserted = await client.query(
        `INSERT INTO repositories (ticker, current_price, description, category, raw_stars,
                                   raw_forks, raw_watchers, raw_open_issues, raw_open_prs,
                                   stars_day_ago, stars_week_ago, pushed_at, repo_created_at,
                                   priced_at, is_active, source, pricing_version,
                                   github_node_id, github_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, TRUE, 'user', $15, $16, $1)
         ON CONFLICT (ticker) DO NOTHING`,
        [m.ticker, price, m.description, m.category, m.stars, m.forks, m.watchers,
         m.openIssues, m.openPrs, starsDayAgo, starsWeekAgo, m.pushedAt, m.createdAt,
         pricedAt, PRICING_VERSION, m.nodeId]
    );
    if (inserted.rowCount === 1) {
        await client.query(
            `INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
             VALUES ($1, $2, $3, $4, $5)`,
            [m.ticker, price, m.stars, PRICING_VERSION, pricedAt]
        );
    }
}

// whether a repo is on an account's own listings already. if it isn't, there has to be room for it.
// ones the account bought are in its listings too, so they count, but buying never checks for room
async function isOnListings(db, user, ticker) {
    const mine = await db.query(
        `SELECT count(*)::int AS n, bool_or(lower(ticker) = lower($2)) AS has
         FROM user_listings WHERE user_id = $1`,
        [user.id, ticker]
    );
    const { n, has } = mine.rows[0];
    if (has) return true;
    if (user.is_anonymous === true && n >= demo.MAX_LISTINGS) {
        throw new TradeError(`A demo account can add repositories until its listings have ${demo.MAX_LISTINGS}, counting ones it bought.`);
    }
    if (n >= MAX_USER_LISTINGS) {
        throw new TradeError(`You can add repositories until your listings have ${MAX_USER_LISTINGS}, counting ones you bought.`);
    }
    return false;
}

// the first half of adding a repo, before anything is asked of github. answers if the repo is on
// the main listings or the account's own, or if there's no room for it. if someone else added it,
// the listing goes on req
async function findListing(req, res, next) {
    const { ticker } = req.body || {};
    if (!isValidTicker(ticker)) {
        return res.status(400).json({ error: "Invalid ticker format. Expected 'owner/repo'." });
    }
    try {
        const repo = await findRepo(pool, ticker, 'ticker, source');
        if (repo && repo.source === 'worker') {
            return res.json({ ticker: repo.ticker, listedOn: 'main' });
        }
        if (await isOnListings(pool, req.user, repo ? repo.ticker : ticker)) {
            return res.json({ ticker: repo.ticker, listedOn: 'yours' });
        }
        req.listing = repo;
        next();
    } catch (error) {
        sendError(res, error, 'Add listing failed');
    }
}

// adds a repo to the signed-in user's own listings. a repo already on the main listings just
// gets pointed at, and one nobody has listed yet gets listed. user listings show on that user's
// board only
app.post('/api/listings', authGate, verifyAuth, tradeLimiter, demoListingLimiter, findListing, lookupLimiter, async (req, res) => {
    const { ticker } = req.body;
    const userId = req.user.id;

    try {
        let repo = req.listing;
        let metrics = null; // github's numbers, for a repo that isn't listed yet
        if (!repo) {
            metrics = await fetchRepoMetrics(ticker);
            // what was typed can be a rename or a different casing of a repo that's listed
            const sameName = await findRepo(pool, metrics.ticker, 'ticker, source, github_node_id');
            // a listing belongs to the repo it started with, even if another one has the name now
            if (sameName && sameName.github_node_id && sameName.github_node_id !== metrics.nodeId) {
                throw new TradeError(`${sameName.ticker} is already listed for a different repository that had the name first.`, 409);
            }
            repo = sameName || await findRepoByNodeId(pool, metrics.nodeId);
            if (repo && repo.source === 'worker') {
                return res.json({ ticker: repo.ticker, listedOn: 'main' });
            }
        }
        const listing = repo ? repo.ticker : metrics.ticker;

        // the account is locked before the count, so repos added at the same moment count each
        // other. a trade has already locked its listing when it gets to the account, but in a way
        // that nothing here waits for
        await runInTransaction(async (client) => {
            const account = await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
            if (account.rows.length === 0) throw new TradeError("Account not found.", 404);
            if (await isOnListings(client, req.user, listing)) return;

            if (!repo) await listRepo(client, metrics);
            await client.query(
                'INSERT INTO user_listings (user_id, ticker) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                [userId, listing]
            );
        });
        res.json({ ticker: listing, listedOn: 'yours' });
    } catch (error) {
        sendError(res, error, 'Add listing failed');
    }
});

// the last 10 prices for each ticker, oldest first, for the sparklines on the board. ones from
// before the formula changed are scaled by the listing's own price change at it. the lateral join
// walks the (ticker, created_at) index once per ticker instead of ranking the whole history table
async function sparklines(db, tickers) {
    if (tickers.length === 0) return {};
    const res = await db.query(
        `SELECT t.ticker, round(s.price * CASE WHEN s.pricing_version = $2 THEN 1 ELSE a.ratio END, 2) AS price
         FROM unnest($1::text[]) AS t(ticker)
         CROSS JOIN LATERAL (
            SELECT COALESCE((
                SELECT pa.ratio FROM price_adjustments pa JOIN repositories r ON r.ticker = pa.ticker
                WHERE pa.ticker = t.ticker AND pa.to_version = $2 AND r.pricing_version = $2
                ORDER BY pa.switched_at DESC LIMIT 1
            ), 1) AS ratio
         ) a
         CROSS JOIN LATERAL (
            SELECT price, pricing_version, created_at FROM price_history ph
            WHERE ph.ticker = t.ticker AND ph.pricing_version IN ($2, $3)
            ORDER BY created_at DESC LIMIT 10
         ) s
         ORDER BY t.ticker, s.created_at ASC`,
        [tickers, PRICING_VERSION, PREVIOUS_VERSION]
    );
    return res.rows.reduce((acc, row) => {
        (acc[row.ticker] ||= []).push(Number(row.price));
        return acc;
    }, {});
}

// the signed-in user's own listings, in the same shape as a discovery category
app.get('/api/listings/mine', authGate, verifyRead, readLimiter, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT r.ticker, r.current_price, r.category, r.raw_stars
             FROM user_listings ul JOIN repositories r ON r.ticker = ul.ticker
             WHERE ul.user_id = $1 AND r.source = 'user' AND r.is_active = TRUE
             ORDER BY ul.created_at DESC`,
            [req.user.id]
        );
        const lines = await sparklines(pool, result.rows.map((r) => r.ticker));
        res.json({ listings: result.rows.map((r) => ({ ...r, sparkline: lines[r.ticker] || [] })) });
    } catch (error) {
        sendError(res, error, 'Own listings query failed');
    }
});

// in-memory cache so the db is asked about the listings at most once every 5 seconds however much
// traffic there is. concurrent misses share the one query that's already running. it's short
// because order tickets take their price from here. `json` is `data` as it's sent, with its etag,
// and `gzipped` is that compressed. `lines` has each listing's sparkline with the version of its
// row it was read for
const CACHE_TTL_MS = 5000;
const MORE_REPOS = 'More repos'; // same name as in data-engine/worker.py
const discovery = {
    data: null, json: '', etag: '', gzipped: null, lines: new Map(), at: 0, failed: false, inflight: null,
};

async function loadDiscovery() {
    // xmin is the transaction that last wrote the row. a new price, or a move to another formula,
    // is written in the same transaction as the history the sparkline is drawn from
    const result = await pool.query(
        `SELECT ticker, current_price, category, raw_stars, priced_at,
                github_node_id, github_name, xmin::text AS version
         FROM repositories WHERE is_active = TRUE AND source = 'worker'
         ORDER BY raw_stars DESC`
    );

    // sparklines are only read for the listings that were written since the last time, or that
    // weren't on the board then
    const isKept = (r) => discovery.lines.get(r.ticker)?.version === r.version;
    const read = await sparklines(pool, result.rows.filter((r) => !isKept(r)).map((r) => r.ticker));
    const lines = new Map(result.rows.map((r) => [
        r.ticker, isKept(r) ? discovery.lines.get(r.ticker) : { version: r.version, prices: read[r.ticker] || [] },
    ]));

    // dedupe listings of the same repo under different tickers (react/react and
    // facebook/react). github redirects an alias to the canonical repo and returns the
    // same data, so the key is the github node id when the row has one, otherwise
    // stars + mark. when two collide we keep the ticker that isn't the repo named
    // after itself, then the one that's the repo's current name on github
    const selfNamed = (r) => {
        const [o = "", n = ""] = String(r.ticker).split("/");
        return o.toLowerCase() === n.toLowerCase();
    };
    const isCurrentName = (r) => String(r.github_name).toLowerCase() === r.ticker.toLowerCase();
    const rank = (r) => (selfNamed(r) ? 0 : 2) + (isCurrentName(r) ? 1 : 0);
    const identity = (r) => r.github_node_id ?? `${r.raw_stars}:${r.current_price}`;
    const byIdentity = new Map();
    for (const repo of result.rows) {
        const key = identity(repo);
        const kept = byIdentity.get(key);
        if (!kept || rank(repo) > rank(kept)) byIdentity.set(key, repo);
    }

    // group everything by category so the frontend can render each key as its own
    // board without doing any grouping on its end
    const grouped = {};
    for (const { github_node_id, github_name, version, ...repo } of byIdentity.values()) {
        const categoryName = repo.category || "Uncategorized";
        (grouped[categoryName] ||= []).push({ ...repo, sparkline: lines.get(repo.ticker).prices });
    }
    // repos that aged out of the new ones go last
    if (grouped[MORE_REPOS]) {
        const more = grouped[MORE_REPOS];
        delete grouped[MORE_REPOS];
        grouped[MORE_REPOS] = more;
    }

    // prices change once an hour, so most checks find the same board and keep its compressed copy
    const json = JSON.stringify(grouped);
    if (json !== discovery.json) {
        const gzipped = await gzip(json, { level: 9 });
        const etag = `W/"${crypto.createHash('sha1').update(json).digest('base64')}"`;
        Object.assign(discovery, { json, etag, gzipped });
    }
    Object.assign(discovery, { data: grouped, lines });
    return grouped;
}

const discoveryIsFresh = () => discovery.data !== null && Date.now() - discovery.at < CACHE_TTL_MS;

// the board from the cache, or from the database once that's run out. after a failure the last
// good copy counts as fresh too, so a database that's down is only tried every 5 seconds
function currentDiscovery() {
    if (discoveryIsFresh()) return discovery.data;
    const finished = (failed) => Object.assign(discovery, { failed, at: Date.now(), inflight: null });
    discovery.inflight ||= loadDiscovery().then(
        (data) => { finished(false); return data; },
        (error) => { finished(true); throw error; }
    );
    return discovery.inflight;
}

// the pages with prices on them ask for this every five minutes, when someone comes back to the
// tab, and when an order ticket opens on the listings page. a tab that stays open makes about 12
// requests an hour
const discoveryLimiter = limiter(300, "Too many requests from your network in an hour. Try again later.", clientKey, {
    windowMs: HOUR_MS,
});
app.get('/api/discovery', discoveryLimiter, async (req, res) => {
    // a browser keeps the listings for 5 seconds and a shared cache for 30. an error isn't kept.
    // x-cache header is handy for debugging in devtools. a request that already has this board,
    // going by its etag, gets an empty 304 from express
    const sendBoard = (cache) => {
        res.set({ 'Cache-Control': 'public, max-age=5, s-maxage=30', 'X-Cache': cache, ETag: discovery.etag });
        res.type('json').vary('Accept-Encoding');
        if (req.fresh || !req.acceptsEncodings('gzip')) return res.send(discovery.json);
        res.set('Content-Encoding', 'gzip').send(discovery.gzipped);
    };
    if (discoveryIsFresh()) return sendBoard(discovery.failed ? 'STALE' : 'HIT');

    try {
        await currentDiscovery();
        sendBoard('MISS');
    } catch (error) {
        // a failed refresh keeps serving the last good data rather than an error
        if (discovery.data) {
            console.error(`[Ledger Error] Discovery refresh failed, serving stale: ${error.message}`);
            return sendBoard('STALE');
        }
        // table might not exist yet if we haven't run migrations
        if (error.code === '42P01') {
            console.warn(`[Ledger Warning] Repositories table does not exist yet. Returning empty state.`);
            return res.json({});
        }
        sendError(res, error, 'Discovery fetch failed');
    }
});

// whether someone can open a demo account: supabase has to allow anonymous sign-ins. its answer is
// kept for a minute. when it can't be asked that's a "no", and it's asked again after 5 seconds
const DEMO_TTL_MS = 60 * 1000;
const demoStatus = { available: false, until: 0, inflight: null };

async function loadDemoStatus() {
    try {
        const res = await fetch(new URL('/auth/v1/settings', supabaseUrl), {
            headers: { apikey: supabaseKey }, signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`status ${res.status}`);
        demoStatus.available = demo.isOffered(await res.json());
        demoStatus.until = Date.now() + DEMO_TTL_MS;
    } catch (error) {
        console.error(`[Ledger Error] Couldn't read Supabase's sign-in settings: ${error.message}`);
        demoStatus.available = false;
        demoStatus.until = Date.now() + CACHE_TTL_MS;
    }
}

app.get('/api/demo', publicLimiter, async (req, res) => {
    if (Date.now() >= demoStatus.until) {
        demoStatus.inflight ||= loadDemoStatus().finally(() => { demoStatus.inflight = null; });
        await demoStatus.inflight;
    }
    res.json({ available: demoStatus.available });
});

// buys a new demo account its first shares, at the current prices and through the same checks
// as any order. it only happens once, and not after the account has traded
app.post('/api/demo/start', authGate, verifyAuth, tradeLimiter, async (req, res) => {
    const userId = req.user.id;
    try {
        if (req.user.is_anonymous !== true) throw new TradeError("This isn't a demo account.", 403);
        const tickers = demo.startingListings(await currentDiscovery());
        const trades = await runInTransaction(async (client) => {
            const account = await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
            if (account.rows.length === 0) throw new TradeError("Account not found.", 404);
            const traded = await client.query('SELECT 1 FROM transactions WHERE user_id = $1 LIMIT 1', [userId]);
            if (traded.rows.length > 0) return [];

            const fills = [];
            for (const ticker of tickers) {
                const repo = await findRepo(client, ticker, 'current_price, raw_stars');
                const price = Number(repo.current_price);
                const shares = demo.startingShares({ price, stars: repo.raw_stars });
                if (shares < 1) continue;
                fills.push({ shares, ...await buyShares(client, userId, { ticker, shares, expectedPrice: price }) });
            }
            return fills;
        });
        res.json({ trades });
    } catch (error) {
        sendError(res, error, 'Demo start failed');
    }
});

// deletes the demo account that asks for it, which is what signing out of one does: with no
// email or password, nobody could get back in
app.post('/api/demo/end', authGate, verifyAuth, tradeLimiter, async (req, res) => {
    try {
        const removed = await runInTransaction((client) => demo.removeDemoAccounts(client, req.user.id));
        if (removed === 0) throw new TradeError("This isn't a demo account.", 403);
        res.json({ success: true });
    } catch (error) {
        sendError(res, error, 'Demo end failed');
    }
});

// removes the demo accounts that have run out, a batch per transaction. a scheduler calls it,
// so it's behind the same secret as settlement
app.post('/api/demo/cleanup', cleanupLimiter, async (req, res) => {
    if (!secretMatches(req.get('x-cron-secret'), process.env.CRON_SECRET)) {
        return res.status(401).json({ error: "Unauthorized." });
    }
    try {
        let removed = 0;
        for (let batch = 1; batch <= 20; batch++) {
            const count = await runInTransaction((client) => demo.removeDemoAccounts(client));
            removed += count;
            if (count < demo.BATCH) break;
        }
        res.json({ removed });
    } catch (error) {
        sendError(res, error, 'Demo clean-up failed');
    }
});

// unknown routes and requests that can't be read get json errors instead of express's html pages.
// express puts a 4xx on an address or a body it can't decode
app.use((req, res) => {
    res.status(404).json({ error: "Not found." });
});
app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: "Malformed JSON." });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: "Request body too large." });
    if (error.status >= 400 && error.status < 500) {
        return res.status(error.status).json({ error: "The request couldn't be read." });
    }
    sendError(res, error, 'Unhandled');
});

// render sets PORT for us in prod, 8080 is just a fallback for running this locally
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`[Ledger] Online on port ${PORT}`));

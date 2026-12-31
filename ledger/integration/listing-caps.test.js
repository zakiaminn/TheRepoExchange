// how many repos an account can add to its own listings, and how many it can look up on github

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { MAX_LISTINGS } = require('../demo');

const ledger = useLedger();

const FULL_CAP = 20;
const LOOKUPS = 50; // a day
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const names = (count, prefix = 'owner/repo') => Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
const count = (responses, status) => responses.filter((r) => r.status === status).length;
const add = (user, ticker) => user.post('/api/listings', { ticker });
const rows = async (sql, params) => (await ledger.db.query(sql, params)).rows;
const listings = async (user) =>
    (await rows('SELECT ticker FROM user_listings WHERE user_id = $1 ORDER BY ticker', [user.id])).map((r) => r.ticker);
const listed = async () => (await rows('SELECT ticker FROM repositories ORDER BY ticker')).map((r) => r.ticker);

// puts repos on github that nobody has listed
function newRepos(tickers) {
    for (const ticker of tickers) ledger.onGitHub(ticker, { nodeId: `R_${ticker}`, stars: 10 });
    return tickers;
}

// lists repos that someone else added
async function addedRepos(tickers) {
    for (const ticker of tickers) await ledger.addRepo(ticker, { price: 1, source: 'user' });
    return tickers;
}

for (const { kind, demo, sent, cap } of [
    { kind: 'a demo account', demo: true, sent: 10, cap: MAX_LISTINGS },
    { kind: 'a full account', demo: false, sent: 29, cap: FULL_CAP },
]) {
    test(`new repos added at the same moment stop at the cap for ${kind}`, async () => {
        const user = await ledger.signUp({ demo });
        const tickers = newRepos(names(sent));
        // the full account's 29 wait for github together, and the ledger has ten database connections
        const responses = await ledger.lookUpAtOnce(tickers.map((ticker) => () => add(user, ticker)));
        const own = await listings(user);
        assert.strictEqual(own.length, cap);
        assert.deepStrictEqual([count(responses, 200), count(responses, 400)], [cap, sent - cap]);

        // one that was refused isn't priced or listed for anyone
        assert.deepStrictEqual(await listed(), own);
        assert.deepStrictEqual((await rows('SELECT ticker FROM price_history ORDER BY ticker')).map((r) => r.ticker), own);
    });

    test(`repos other people added stop at the cap for ${kind} too`, async () => {
        const user = await ledger.signUp({ demo });
        const [before, together] = [cap - 2, 10];
        const tickers = await addedRepos(names(before + together));
        for (const ticker of tickers.slice(0, before)) assert.strictEqual((await add(user, ticker)).status, 200);
        const responses = await ledger.atOnce(user, tickers.slice(before).map((ticker) => () => add(user, ticker)));
        assert.deepStrictEqual([count(responses, 200), count(responses, 400)], [2, together - 2]);
        assert.strictEqual((await listings(user)).length, cap);
    });
}

test('adding the same repo several times at once lists it once', async () => {
    const [user, other] = [await ledger.signUp({ demo: true }), await ledger.signUp()];
    const [ticker] = newRepos(['owner/same']);
    const responses = await ledger.lookUpAtOnce([user, user, user, user, other, other].map((who) => () => add(who, ticker)));
    for (const { status, body } of responses) assert.deepStrictEqual([status, body], [200, { ticker, listedOn: 'yours' }]);
    assert.deepStrictEqual([await listings(user), await listings(other), await listed()], [[ticker], [ticker], [ticker]]);
    assert.strictEqual((await rows('SELECT 1 FROM price_history')).length, 1);
});

test('a repo that is already on full listings can be added again', async () => {
    const user = await ledger.signUp({ demo: true });
    const tickers = newRepos(names(MAX_LISTINGS + 1));
    // all but one, then the last place and the one in it again at the same moment
    for (const ticker of tickers.slice(0, MAX_LISTINGS - 1)) await add(user, ticker);
    const last = tickers[MAX_LISTINGS - 1];
    const together = await ledger.lookUpAtOnce([() => add(user, last), () => add(user, last)]);
    assert.deepStrictEqual(together.map((r) => r.status), [200, 200]);

    const lookups = ledger.lookups();
    assert.deepStrictEqual((await add(user, last)).body, { ticker: last, listedOn: 'yours' });
    assert.strictEqual((await add(user, tickers[MAX_LISTINGS])).status, 400);
    assert.strictEqual(ledger.lookups(), lookups, 'full listings cost a lookup');
});

test('a purchase is never refused by the cap, and the listing it adds counts', async () => {
    const user = await ledger.signUp({ demo: true });
    const tickers = await addedRepos(names(MAX_LISTINGS + 3));
    for (const ticker of tickers.slice(0, MAX_LISTINGS - 1)) await add(user, ticker);
    const [first, second, third] = tickers.slice(MAX_LISTINGS - 1);

    assert.strictEqual((await user.buy(first, 1, 1)).status, 200);
    const refused = await add(user, second);
    assert.deepStrictEqual([refused.status, refused.body.error],
        [400, 'A demo account can add repositories until its listings have 3, counting ones it bought.']);
    assert.strictEqual((await user.buy(third, 1, 1)).status, 200);
    assert.deepStrictEqual(await listings(user), [...tickers.slice(0, MAX_LISTINGS - 1), first, third].sort());
});

test("adding, buying and selling at the same moment don't lock each other out", async () => {
    // a deadlock isn't broken for longer than the ledger waits, so it shows up as a failed request
    const { rows: [{ name }] } = await ledger.db.query('SELECT current_database() AS name');
    await ledger.db.query(`ALTER DATABASE ${name} SET deadlock_timeout = '60s'`);
    await ledger.dropConnections();
    try {
        const [bought, held, other] = await addedRepos(['owner/bought', 'owner/held', 'owner/other']);
        for (let round = 0; round < 5; round++) {
            const user = await ledger.signUp();
            assert.strictEqual((await user.buy(held, 2, 1)).status, 200);
            const sends = [
                () => add(user, bought), () => user.buy(bought, 1, 1), () => add(user, other),
                () => user.sell(held, 1, 1), () => user.buy(held, 1, 1), () => user.buy(other, 1, 1),
                () => add(user, bought),
            ];
            // a different one gets the lock first each time
            const responses = await ledger.atOnce(user, [...sends.slice(round), ...sends.slice(0, round)]);
            assert.deepStrictEqual(responses.map((r) => r.status), sends.map(() => 200));
            assert.deepStrictEqual(await listings(user), [bought, held, other]);

            // a new repo at the same moment as orders for the others
            const [ticker] = newRepos([`new/round-${round}`]);
            const unlock = await ledger.lockAccount(user);
            const all = Promise.all([add(user, ticker), user.buy(bought, 1, 1), user.sell(held, 1, 1)]);
            try { await ledger.waiting(3); } finally { await unlock(); }
            assert.deepStrictEqual((await all).map((r) => r.status), [200, 200, 200]);
        }
    } finally {
        await ledger.db.query(`ALTER DATABASE ${name} RESET deadlock_timeout`);
        await ledger.dropConnections();
    }
});

test('repos added while a demo account is being removed leave nothing behind', async () => {
    const [added, ...tickers] = newRepos(names(3));
    const demo = await ledger.signUp({ demo: true });
    await add(demo, added);
    const [end, ...adds] = await ledger.atOnce(demo, [
        () => demo.post('/api/demo/end'), ...tickers.map((ticker) => () => add(demo, ticker)),
    ]);
    assert.strictEqual(end.status, 200);
    for (const { status, body } of adds) assert.ok([200, 404].includes(status), JSON.stringify(body));
    assert.deepStrictEqual([await listings(demo), await listed()], [[], []]);
});

test('an account can look up a set number of repos on github a day, found or not', async () => {
    const [user, other] = [await ledger.signUp(), await ledger.signUp()];
    const [found, late] = newRepos(['owner/found', 'owner/late']);
    const [known] = await addedRepos(['owner/known']);
    const before = ledger.lookups();

    // there's also a limit a minute, which adding a repo shares with orders
    assert.strictEqual((await add(user, found)).status, 200);
    const missing = names(LOOKUPS - 1, 'owner/missing');
    for (const part of [missing.slice(0, 25), missing.slice(25)]) {
        await ledger.passTime(MINUTE);
        assert.strictEqual(count(await Promise.all(part.map((ticker) => add(user, ticker))), 404), part.length);
    }
    await ledger.passTime(MINUTE);
    const refused = await add(user, late);
    assert.deepStrictEqual([refused.status, refused.body.error],
        [429, 'Too many repositories looked up on GitHub from your account in a day. Try again tomorrow.']);
    assert.strictEqual(ledger.lookups() - before, LOOKUPS);

    // repos that are already listed don't need one, and other accounts have their own
    assert.strictEqual((await add(user, known)).status, 200);
    assert.strictEqual((await add(user, found)).status, 200);
    assert.strictEqual((await add(other, late)).status, 200);

    await ledger.passTime(DAY);
    assert.strictEqual((await add(user, 'owner/missing')).status, 404);
});

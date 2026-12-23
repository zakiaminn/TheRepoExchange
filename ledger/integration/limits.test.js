// what someone who controls a repo can earn by moving its price, and the buying limit that
// bounds it

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { computePrice } = require('../pricing');

const ledger = useLedger();

const START = 100000;
const BOUND = 1000; // the most a week of this can earn, 1% of the starting cash
const WEEK = 7 * 24;

// a repo's price with 20 open issues, and after its owner closes them and opens 50 prs
const steady = (stars) => ({ stars, starsDayAgo: stars, starsWeekAgo: stars });
const low = (stars = 0) => computePrice({ ...steady(stars), openIssues: 20, openPrs: 0 });
const high = (stars = 0) => computePrice({ ...steady(stars), openIssues: 0, openPrs: 50 });

const count = (responses, status) => responses.filter((r) => r.status === status).length;
const quote = async (user, ticker) => (await user.get(`/api/limits/${ticker}`)).body;
const gain = async (user) => Number(await user.cash()) - START;

// spends the whole balance on a repo, or as much as the limit leaves. returns the shares bought
async function buyMost(user, ticker, price) {
    const affordable = Math.min(Math.floor(Number(await user.cash()) / price), 1000000);
    if ((await user.buy(ticker, affordable, price)).status === 200) return affordable;
    const shares = Math.floor((await quote(user, ticker)).left / price);
    if (shares > 0) assert.strictEqual((await user.buy(ticker, shares, price)).status, 200);
    return shares;
}

async function refused(user, order, message) {
    const before = [await user.cash(), await user.trades()];
    const res = await order();
    assert.deepStrictEqual([res.status, res.body.error], [400, message]);
    assert.deepStrictEqual([await user.cash(), await user.trades()], before);
}

test("moving a small repo's price up and down earns under $1,000 a week, and doesn't compound", async () => {
    await ledger.addRepo('me/empty', { price: low(), stars: 0, source: 'user' });
    const user = await ledger.signUp();

    const earned = [];
    for (let week = 0; week < 3; week++) {
        const before = await gain(user);
        for (let round = 0; round < 3; round++) {
            await ledger.priceRepo('me/empty', { price: low() });
            const shares = await buyMost(user, 'me/empty', low());
            await ledger.priceRepo('me/empty', { price: high() });
            if (shares > 0) assert.strictEqual((await user.sell('me/empty', shares, high())).status, 200);
            await ledger.elapse(1);
        }
        earned.push(Math.round((await gain(user) - before) * 100) / 100);
        await ledger.elapse(WEEK);
    }
    assert.ok(earned[0] > 0 && earned[0] <= BOUND, `earned $${earned[0]} in a week`);
    assert.deepStrictEqual(earned, [earned[0], earned[0], earned[0]]);
});

test('spreading it over many small repos, added or on the main listings, earns no more', async () => {
    const tickers = Array.from({ length: 10 }, (_, i) => `me/small-${i}`);
    for (const [i, ticker] of tickers.entries()) {
        await ledger.addRepo(ticker, { price: low(), stars: 0, source: i % 2 ? 'user' : 'worker' });
    }
    const user = await ledger.signUp();

    const shares = Math.floor(25 / low());
    const bought = [];
    for (const ticker of tickers) {
        if ((await user.buy(ticker, shares, low())).status === 200) bought.push(ticker);
    }
    assert.strictEqual(bought.length, 4);
    for (const ticker of tickers) await ledger.priceRepo(ticker, { price: high() });
    for (const ticker of bought) assert.strictEqual((await user.sell(ticker, shares, high())).status, 200);

    const earned = await gain(user);
    assert.ok(earned > 0 && earned <= BOUND, `earned $${earned}`);
});

test('the same change to a larger repo earns under $1,000 at every size', async () => {
    for (const stars of [5000, 10000, 50000, 250000]) {
        const ticker = `me/stars-${stars}`;
        await ledger.addRepo(ticker, { price: low(stars), stars });
        const user = await ledger.signUp();
        const shares = await buyMost(user, ticker, low(stars));
        await ledger.priceRepo(ticker, { price: high(stars) });
        await user.sell(ticker, shares, high(stars));
        const earned = await gain(user);
        assert.ok(earned > 0 && earned <= BOUND, `earned $${earned} with ${stars} stars`);
    }
});

test('several buys count together, up to the exact limit', async () => {
    await ledger.addRepo('me/a', { price: 7.5, stars: 4999 });
    await ledger.addRepo('me/b', { price: 5, stars: 12, source: 'user' });
    await ledger.addRepo('big/repo', { price: 100, stars: 10003 });
    const user = await ledger.signUp();

    assert.strictEqual((await user.buy('me/a', 5, 7.5)).status, 200);
    assert.strictEqual((await user.buy('me/b', 10, 5)).status, 200);
    assert.deepStrictEqual(await quote(user, 'me/a'), {
        ticker: 'me/a', limit: 100, shared: true, held: 87.5, bought: 87.5, left: 12.5,
    });
    await refused(user, () => user.buy('me/b', 3, 5),
        'Repositories under 5,000 stars, and ones people added in the last 7 days, share one $100.00 holding limit. You hold $87.50 at cost, so an order can be up to $12.50.');
    assert.strictEqual((await user.buy('me/b', 2, 5)).status, 200);

    // a larger repo has its own limit
    assert.strictEqual((await user.buy('big/repo', 10, 100)).status, 200);
    await refused(user, () => user.buy('big/repo', 1, 100),
        'The holding limit for big/repo is $1,000.30 ($0.10 per star). You hold $1,000.00 at cost, so an order can be up to $0.30.');
});

test("selling doesn't free up the limit until a week after the purchase", async () => {
    await ledger.addRepo('me/repo', { price: 2, stars: 0 });
    const user = await ledger.signUp();
    await user.buy('me/repo', 40, 2);
    await user.sell('me/repo', 40, 2);
    await refused(user, () => user.buy('me/repo', 11, 2),
        "Repositories under 5,000 stars, and ones people added in the last 7 days, share one $100.00 7-day buying limit. You've bought $80.00 in the last 7 days, so an order can be up to $20.00.");
    await ledger.elapse(WEEK - 1);
    assert.strictEqual((await user.buy('me/repo', 11, 2)).status, 400);
    await ledger.elapse(2);
    assert.strictEqual((await user.buy('me/repo', 50, 2)).status, 200);
});

test('buying a little every week stops at the same limit', async () => {
    await ledger.addRepo('me/repo', { price: 2, stars: 0 });
    const user = await ledger.signUp();
    for (const [shares, status] of [[30, 200], [30, 400], [20, 200], [1, 400]]) {
        assert.strictEqual((await user.buy('me/repo', shares, 2)).status, status);
        await ledger.elapse(WEEK + 1);
    }
    assert.strictEqual((await user.holding('me/repo')).shares, 50);
});

test('a holding over the limit can be sold in full but not added to', async () => {
    await ledger.addRepo('me/old', { price: 8, stars: 3, source: 'user' });
    await ledger.addRepo('me/other', { price: 5, stars: 3 });
    const user = await ledger.signUp();
    // bought before there was a limit
    await ledger.db.query(
        "INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES ($1, 'me/old', 5000, 4)", [user.id]
    );
    const full = 'Repositories under 5,000 stars, and ones people added in the last 7 days, share one $100.00 holding limit. You hold $20,000.00 at cost, so an order can be up to $0.00.';
    await refused(user, () => user.buy('me/old', 1, 8), full);
    await refused(user, () => user.buy('me/other', 1, 5), full);
    assert.strictEqual((await user.sell('me/old', 1, 8)).status, 200);
    assert.strictEqual((await user.sell('me/old', 4999, 8)).status, 200);
    assert.strictEqual(await user.cash(), '140000.00');
    assert.strictEqual((await user.buy('me/other', 20, 5)).status, 200);
});

test('a holding whose price went up only counts for what it cost', async () => {
    await ledger.addRepo('me/repo', { price: 2, stars: 0 });
    const user = await ledger.signUp();
    await user.buy('me/repo', 20, 2);
    await ledger.priceRepo('me/repo', { price: 10 });
    assert.deepStrictEqual(await quote(user, 'me/repo'), {
        ticker: 'me/repo', limit: 100, shared: true, held: 40, bought: 40, left: 60,
    });
});

test("a repo's limit follows its star count", async () => {
    await ledger.addRepo('me/growing', { price: 10, stars: 4999 });
    await ledger.addRepo('me/small', { price: 10, stars: 1 });
    const user = await ledger.signUp();
    await user.buy('me/growing', 10, 10);
    assert.strictEqual((await quote(user, 'me/small')).left, 0);

    await ledger.priceRepo('me/growing', { stars: 5000 });
    assert.deepStrictEqual(await quote(user, 'me/growing'), {
        ticker: 'me/growing', limit: 500, shared: false, held: 100, bought: 100, left: 400,
    });
    assert.strictEqual((await quote(user, 'me/small')).left, 100);
    assert.strictEqual((await user.buy('me/growing', 40, 10)).status, 200);

    // once it's small again, everything in it counts towards the shared limit
    await ledger.priceRepo('me/growing', { stars: 4999 });
    assert.strictEqual((await user.buy('me/small', 1, 10)).status, 400);
    assert.strictEqual((await user.sell('me/growing', 50, 10)).status, 200);
});

test('a repo someone added shares the small limit until it has a week of readings', async () => {
    await ledger.addRepo('me/added', { price: 10, stars: 20000, source: 'user' });
    await ledger.addRepo('me/small', { price: 10, stars: 1 });
    await ledger.addRepo('main/new', { price: 10, stars: 20000 });
    const user = await ledger.signUp();
    await ledger.priceRepo('me/added');
    assert.strictEqual((await user.buy('me/added', 6, 10)).status, 200);
    assert.strictEqual((await quote(user, 'me/small')).left, 40);
    await refused(user, () => user.buy('me/added', 5, 10),
        'Repositories under 5,000 stars, and ones people added in the last 7 days, share one $100.00 holding limit. You hold $60.00 at cost, so an order can be up to $40.00.');
    assert.strictEqual((await quote(user, 'main/new')).limit, 2000);

    await ledger.elapse(WEEK - 1);
    assert.strictEqual((await quote(user, 'me/added')).limit, 100);
    await ledger.elapse(2);
    assert.deepStrictEqual(await quote(user, 'me/added'), {
        ticker: 'me/added', limit: 2000, shared: false, held: 60, bought: 0, left: 1940,
    });
    assert.strictEqual((await quote(user, 'me/small')).left, 100);
});

test('two listings of one repo share its limit', async () => {
    await ledger.addRepo('new/name', { price: 10, stars: 5000, nodeId: 'R_same' });
    await ledger.addRepo('old/name', { price: 10, stars: 5000, nodeId: 'R_same', name: 'new/name' });
    await ledger.addRepo('other/repo', { price: 10, stars: 5000 });
    const user = await ledger.signUp();
    await user.buy('new/name', 50, 10);
    assert.strictEqual((await quote(user, 'old/name')).left, 0);
    assert.strictEqual((await user.buy('old/name', 1, 10)).status, 400);
    assert.strictEqual((await user.buy('other/repo', 50, 10)).status, 200);
});

test("simultaneous buys can't get past the limit, on one repo or across several", async () => {
    const tickers = Array.from({ length: 8 }, (_, i) => `me/small-${i}`);
    for (const ticker of tickers) await ledger.addRepo(ticker, { price: 2, stars: 0 });

    for (const target of [() => tickers[0], (i) => tickers[i]]) {
        const user = await ledger.signUp();
        const orders = await ledger.atOnce(user, tickers.map((_, i) => () => user.buy(target(i), 20, 2)));
        assert.deepStrictEqual([count(orders, 200), count(orders, 400)], [2, 6]);
        assert.strictEqual(await user.cash(), '99920.00');
    }
});

test('the limit needs a signed-in account and a listed repo', async () => {
    const user = await ledger.signUp();
    assert.strictEqual((await ledger.request('GET', '/api/limits/me/repo')).status, 401);
    assert.strictEqual((await user.get('/api/limits/me/unlisted')).status, 404);
});

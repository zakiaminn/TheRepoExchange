// the totals on the portfolio page: what an account is worth, and where its gain or loss came
// from

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

const cents = (n) => Math.round(n * 100);

// the account's totals, once the parts are checked against each other and the balance
async function account(user) {
    const a = await user.account();
    assert.strictEqual(cents(a.cash) + cents(a.positions) + cents(a.openStakes), cents(a.netAssetValue));
    assert.strictEqual(cents(a.netAssetValue) - cents(a.startingCash), cents(a.change));
    assert.strictEqual(
        cents(a.heldProfit) + cents(a.salesProfit) + cents(a.settledProfit) + cents(a.formulaChange),
        cents(a.change)
    );
    assert.strictEqual(a.cash, Number(await user.cash()));
    return a;
}

const profits = (a) => ({ held: a.heldProfit, sales: a.salesProfit, calls: a.settledProfit, formula: a.formulaChange });

// lists a repo that can take calls, with a flat star count
async function addCallable(ticker, stars = 5000) {
    await ledger.addRepo(ticker, { stars });
    await ledger.priceRepo(ticker);
    await ledger.elapse(25);
    await ledger.priceRepo(ticker);
}

test('a new account is worth its starting cash', async () => {
    const a = await account(await ledger.signUp());
    assert.deepStrictEqual(a, {
        startingCash: 100000, cash: 100000, positions: 0, costBasis: 0, openStakes: 0, openCalls: 0,
        sales: 0, salesWithoutCost: 0, settledCalls: 0,
        netAssetValue: 100000, change: 0, heldProfit: 0, salesProfit: 0, settledProfit: 0, formulaChange: 0,
        holdings: [],
    });
});

test('the totals need a sign-in, and only show your own account', async () => {
    assert.strictEqual((await ledger.request('GET', '/api/account')).status, 401);
    await ledger.addRepo('owner/repo', { price: 10 });
    const [one, other] = [await ledger.signUp(), await ledger.signUp({ cash: 500 })];
    await one.buy('owner/repo', 5, 10);
    await ledger.priceRepo('owner/repo', { price: 12 });
    assert.deepStrictEqual([(await account(one)).change, (await account(other)).change], [10, 0]);
});

test("buying at the current price never changes profit or loss, whatever the size", async () => {
    await ledger.addRepo('owner/repo', { price: 10.01, stars: 600000 });
    const user = await ledger.signUp();
    let spent = 0;
    for (const [price, shares] of [[10.01, 1000], [10.02, 2000], [10.13, 700], [9.97, 1], [10.02, 1111]]) {
        await ledger.priceRepo('owner/repo', { price });
        const before = await account(user);
        assert.strictEqual((await user.buy('owner/repo', shares, price)).status, 200);
        spent += cents(price) * shares;
        const after = await account(user);
        assert.deepStrictEqual([after.change, profits(after)], [before.change, profits(before)]);
        assert.strictEqual(cents(after.costBasis), spent);
    }
    // and the buying limit reads the same cost
    assert.deepStrictEqual((await user.get('/api/limits/owner/repo')).body, {
        ticker: 'owner/repo', limit: 60000, shared: false,
        held: spent / 100, bought: spent / 100, left: (6000000 - spent) / 100,
    });
});

test('profit from a sale moves from the shares held to the sales, and stays there', async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 1000 });
    await user.buy('owner/repo', 1, 10);
    await ledger.priceRepo('owner/repo', { price: 10.01 });
    await user.buy('owner/repo', 2, 10.01); // 3 shares for 30.02
    await ledger.priceRepo('owner/repo', { price: 13 });
    assert.deepStrictEqual(profits(await account(user)), { held: 8.98, sales: 0, calls: 0, formula: 0 });

    await user.sell('owner/repo', 2, 13);
    let a = await account(user);
    assert.deepStrictEqual(profits(a), { held: 2.99, sales: 5.99, calls: 0, formula: 0 });
    assert.deepStrictEqual([a.change, a.sales, a.costBasis], [8.98, 1, 10.01]);

    await user.sell('owner/repo', 1, 13);
    await ledger.priceRepo('owner/repo', { price: 1 });
    a = await account(user);
    assert.deepStrictEqual(profits(a), { held: 0, sales: 8.98, calls: 0, formula: 0 });
    assert.deepStrictEqual([a.positions, a.holdings], [0, []]);
});

test("an open call counts at its stake, then as a gain or loss once it settles", async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 1000 });
    await user.openCall('owner/repo', { target: 5100, stake: 100.5 });
    await user.openCall('owner/repo', { target: 5200, stake: 40 });
    let a = await account(user);
    assert.deepStrictEqual([a.openStakes, a.openCalls, a.cash, a.netAssetValue, a.change], [140.5, 2, 859.5, 1000, 0]);

    await ledger.elapse(49);
    await ledger.priceRepo('owner/repo', { stars: 5150 });
    await ledger.settle();
    a = await account(user);
    assert.deepStrictEqual([a.openStakes, a.openCalls, a.settledCalls], [0, 0, 2]);
    assert.deepStrictEqual(profits(a), { held: 0, sales: 0, calls: 60.5, formula: 0 });
});

test('a refunded call is neither a gain nor a loss', async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 1000 });
    await user.openCall('owner/repo', { target: 5100, stake: 100 });
    await ledger.db.query("UPDATE calls SET status = 'void', payout = stake");
    await ledger.db.query('UPDATE users SET cash_balance = 1000 WHERE id = $1', [user.id]);
    const a = await account(user);
    assert.deepStrictEqual([a.change, a.settledProfit, a.settledCalls], [0, 0, 1]);
});

test('the parts add up through a long run of trades, calls and price changes', async () => {
    const prices = { 'owner/a': 7.77, 'owner/b': 15.54, 'owner/c': 23.31 };
    const tickers = Object.keys(prices);
    for (const ticker of tickers) await ledger.addRepo(ticker, { price: prices[ticker], stars: 20000 });
    const priceAll = () => Promise.all(tickers.map((t) => ledger.priceRepo(t, { price: prices[t], stars: 20000 + random(200) })));

    let seed = 11;
    const random = (max) => { seed = (seed * 48271) % 2147483647; return seed % max; };
    await priceAll();
    await ledger.elapse(25);
    const user = await ledger.signUp({ cash: '25000.37' });

    // 28 orders is just under what one account can send in a minute
    for (let i = 0; i < 28; i++) {
        for (const t of tickers) prices[t] = (cents(prices[t]) + random(300) - 140) / 100;
        await priceAll();
        const ticker = tickers[random(3)];
        if (i % 4 === 3) await user.openCall(ticker, { target: 20900, stake: 1 + random(9000) / 100 });
        else if (i % 4 === 2) await user.sell(ticker, 1 + random(12), prices[ticker]);
        else await user.buy(ticker, 1 + random(40), prices[ticker]);
        if (i === 14) {
            await ledger.elapse(49);
            await priceAll();
            await ledger.db.query("UPDATE calls SET target_stars = 20100");
            await ledger.settle();
        }
        const a = await account(user);
        assert.deepStrictEqual([a.formulaChange, a.salesWithoutCost], [0, 0]);
    }
    const a = await account(user);
    assert.ok(a.sales >= 4 && a.settledCalls >= 3 && a.openCalls >= 3 && a.holdings.length === 3, JSON.stringify(a));
    for (const part of [a.heldProfit, a.salesProfit, a.settledProfit]) assert.notStrictEqual(part, 0);
});

test('a formula change has its own part, and leaves the profit on earlier sales alone', async () => {
    await ledger.addRepo('owner/repo', { price: 100, stars: 50000 });
    const user = await ledger.signUp();
    await user.buy('owner/repo', 10, 100);
    await ledger.priceRepo('owner/repo', { price: 120 });
    await user.sell('owner/repo', 4, 120);
    assert.deepStrictEqual(profits(await account(user)), { held: 120, sales: 80, calls: 0, formula: 0 });

    // the new formula halves the price, and the 6 shares' average with it, from 100 to 50
    await ledger.priceRepo('owner/repo', { price: 60 });
    await ledger.db.query('UPDATE portfolios SET average_price = average_price * 0.5');
    assert.deepStrictEqual(profits(await account(user)), { held: 60, sales: 80, calls: 0, formula: -300 });

    await user.sell('owner/repo', 6, 60);
    assert.deepStrictEqual(profits(await account(user)), { held: 0, sales: 140, calls: 0, formula: -300 });
});

test("a sale without a cost on record is counted, and doesn't pass for a profit", async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp();
    await user.buy('owner/repo', 10, 10);
    await ledger.priceRepo('owner/repo', { price: 15 });
    await user.sell('owner/repo', 4, 15);
    await ledger.db.query('UPDATE transactions SET cost = NULL');
    const a = await account(user);
    assert.deepStrictEqual([a.sales, a.salesWithoutCost], [0, 1]);
    assert.deepStrictEqual(profits(a), { held: 30, sales: 0, calls: 0, formula: 20 });
});

test('the holdings add up to the positions and the cost basis', async () => {
    await ledger.addRepo('owner/small', { price: 3.33 });
    await ledger.addRepo('owner/large', { price: 250.1, stars: 90000 });
    const user = await ledger.signUp();
    await user.buy('owner/small', 3, 3.33);
    await user.buy('owner/large', 7, 250.1);
    const a = await account(user);
    assert.deepStrictEqual(a.holdings, [
        { ticker: 'owner/large', shares: 7, average_price: 250.1, current_price: 250.1 },
        { ticker: 'owner/small', shares: 3, average_price: 3.33, current_price: 3.33 },
    ]);
    assert.deepStrictEqual([a.positions, a.costBasis], [1760.69, 1760.69]);
});

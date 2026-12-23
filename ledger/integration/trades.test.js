// buying and selling through the ledger's routes

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

// what an account's own trade log says its cash should be, worked out in whole cents
async function cashFromTrades(user, start) {
    const cents = (amount) => BigInt(String(amount).replace('.', ''));
    let total = cents(start);
    for (const t of await user.trades()) {
        const value = cents(t.execution_price) * BigInt(t.shares);
        total += t.action === 'BUY' ? -value : value;
    }
    const digits = String(total).padStart(3, '0');
    return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

// asserts that an order comes back with this status and message, and changes nothing
async function refused(user, order, status, message) {
    const state = async () => [await user.cash(), await user.trades(), (await user.get('/api/portfolio/me')).body];
    const before = await state();
    const res = await order();
    assert.deepStrictEqual([res.status, res.body.error], [status, message]);
    assert.deepStrictEqual(await state(), before);
    return res;
}

const count = (responses, status) => responses.filter((r) => r.status === status).length;

test('buys and sells fill, and the cash adds up to the cent', async () => {
    await ledger.addRepo('owner/odd', { price: 17.37 });
    await ledger.addRepo('owner/big', { price: 1234.56, stars: 50000 });
    const user = await ledger.signUp({ cash: '10000.00' });

    const bought = await user.buy('owner/odd', 7, 17.37);
    assert.deepStrictEqual(bought, {
        ...bought, status: 200,
        body: { success: true, action: 'BUY', shares: 7, ticker: 'owner/odd', price: 17.37, total: 121.59 },
    });
    assert.strictEqual(await user.cash(), '9878.41');

    assert.strictEqual((await user.buy('owner/big', 3, 1234.56)).body.total, 3703.68);
    assert.strictEqual((await user.sell('owner/odd', 2, 17.37)).body.total, 34.74);
    await ledger.priceRepo('owner/odd', { price: 19.01 });
    const sold = await user.sell('owner/odd', 5, 19.01);
    assert.deepStrictEqual(sold.body, { success: true, action: 'SELL', shares: 5, ticker: 'owner/odd', price: 19.01, total: 95.05 });

    assert.strictEqual(await user.cash(), '6304.52');
    assert.strictEqual(await cashFromTrades(user, '10000.00'), '6304.52');
    assert.strictEqual((await user.holding('owner/odd')).shares, 0);
    assert.strictEqual((await user.holding('owner/big')).shares, 3);
});

test('the portfolio shows each holding with its average price paid and the current price', async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 1000 });
    await user.buy('owner/repo', 1, 10);
    await ledger.priceRepo('owner/repo', { price: 13 });
    await user.buy('owner/repo', 2, 13);
    const { portfolio } = (await user.get('/api/portfolio/me')).body;
    assert.deepStrictEqual(portfolio.map((h) => ({ ...h, average_price: Number(h.average_price) })), [
        { ticker: 'owner/repo', shares: 3, average_price: 12, current_price: '13.00' },
    ]);
});

test('a ticker typed in another case trades the same listing', async () => {
    await ledger.addRepo('Owner/Repo', { price: 10 });
    const user = await ledger.signUp({ cash: 100 });
    assert.strictEqual((await user.buy('owner/repo', 1, 10)).body.ticker, 'Owner/Repo');
    assert.strictEqual((await user.holding('Owner/Repo')).shares, 1);
});

test("a buy can spend the whole balance but not a cent more", async () => {
    await ledger.addRepo('owner/repo', { price: 33.33 });
    const exact = await ledger.signUp({ cash: '99.99' });
    assert.strictEqual((await exact.buy('owner/repo', 3, 33.33)).status, 200);
    assert.strictEqual(await exact.cash(), '0.00');

    const short = await ledger.signUp({ cash: '99.98' });
    await refused(short, () => short.buy('owner/repo', 3, 33.33), 400, 'Insufficient purchasing power.');
});

test("selling more than you hold is refused", async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 100 });
    await refused(user, () => user.sell('owner/repo', 1, 10), 400, "You don't hold that many shares.");
    await user.buy('owner/repo', 2, 10);
    await refused(user, () => user.sell('owner/repo', 3, 10), 400, "You don't hold that many shares.");
});

test('an order is refused once the price has moved more than 1%, and fills at the live price within it', async () => {
    await ledger.addRepo('owner/repo', { price: 100 });
    const user = await ledger.signUp({ cash: 1000 });
    await user.buy('owner/repo', 1, 100);
    for (const expected of [95, 105]) {
        for (const side of ['buy', 'sell']) {
            const res = await refused(user, () => user[side]('owner/repo', 1, expected), 409,
                'Price moved to $100.00 since you opened the ticket.');
            assert.strictEqual(res.body.price, 100);
        }
    }
    const filled = await user.buy('owner/repo', 1, 100.5);
    assert.deepStrictEqual([filled.status, filled.body.price], [200, 100]);
    assert.strictEqual(await user.cash(), '800.00');
});

test('an order with a bad quantity, price or ticker is refused', async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 1000 });
    for (const shares of [0, -1, 1.5, '1', null, 1000001]) {
        await refused(user, () => user.buy('owner/repo', shares, 10), 400, 'Invalid share quantity.');
        await refused(user, () => user.sell('owner/repo', shares, 10), 400, 'Invalid share quantity.');
    }
    for (const price of [0, -10, '10', null, undefined]) {
        await refused(user, () => user.buy('owner/repo', 1, price), 400, 'Invalid expected price.');
    }
    await refused(user, () => user.buy('../repo', 1, 10), 400, "Invalid ticker format. Expected 'owner/repo'.");
    await refused(user, () => user.buy('owner/unlisted', 1, 10), 404, 'Not listed.');
});

test("an inactive repo can't be bought, but a holding in it can be sold", async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 100 });
    await user.buy('owner/repo', 2, 10);
    await ledger.db.query("UPDATE repositories SET is_active = false WHERE ticker = 'owner/repo'");
    await refused(user, () => user.buy('owner/repo', 1, 10), 404, 'Not listed.');
    assert.strictEqual((await user.sell('owner/repo', 2, 10)).status, 200);
    assert.strictEqual(await user.cash(), '100.00');
});

test("simultaneous buys can't overspend", async () => {
    await ledger.addRepo('owner/repo', { price: 30 });
    const user = await ledger.signUp({ cash: '100.00' });
    const orders = await ledger.atOnce(user, Array(8).fill(() => user.buy('owner/repo', 1, 30)));
    assert.deepStrictEqual([count(orders, 200), count(orders, 400)], [3, 5]);
    assert.strictEqual(await user.cash(), '10.00');
    assert.strictEqual((await user.holding('owner/repo')).shares, 3);
    assert.strictEqual((await user.trades()).length, 3);
});

test("simultaneous sells can't oversell", async () => {
    await ledger.addRepo('owner/repo', { price: 30 });
    const user = await ledger.signUp({ cash: '150.00' });
    await user.buy('owner/repo', 5, 30);
    const orders = await ledger.atOnce(user, Array(8).fill(() => user.sell('owner/repo', 2, 30)));
    assert.deepStrictEqual([count(orders, 200), count(orders, 400)], [2, 6]);
    assert.strictEqual(await user.cash(), '120.00');
    assert.strictEqual((await user.holding('owner/repo')).shares, 1);
});

test('simultaneous buys and sells of one holding all fill and add up', async () => {
    await ledger.addRepo('owner/repo', { price: 12.34 });
    const user = await ledger.signUp({ cash: '1000.00' });
    await user.buy('owner/repo', 10, 12.34);
    const orders = await ledger.atOnce(user, [0, 1, 2, 3].flatMap(() => [
        () => user.buy('owner/repo', 3, 12.34), () => user.sell('owner/repo', 2, 12.34),
    ]));
    assert.strictEqual(count(orders, 200), 8);
    assert.strictEqual((await user.holding('owner/repo')).shares, 14);
    assert.strictEqual(await user.cash(), '827.24');
    assert.strictEqual(await cashFromTrades(user, '1000.00'), '827.24');
});

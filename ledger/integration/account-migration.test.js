// migration 011 on accounts that traded before it: what they started with, their exact average
// prices, and what their earlier sales cost

const assert = require('assert');
const { test, before, after, beforeEach } = require('node:test');
const { randomUUID } = require('crypto');
const { createDatabase, migrate } = require('./harness');

const SWITCH = '2026-09-25T00:30:00Z'; // when PRICING-2 came in

let database, db;
before(async () => {
    database = await createDatabase();
    db = database.db;
});
after(() => database?.drop());

// every test starts from the tables as they were before 011
beforeEach(async () => {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; TRUNCATE auth.users CASCADE');
    await db.query('DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users');
    await migrate(db, (n) => n < 11);
});

const run = () => migrate(db, (n) => n === 11);
const cents = (n) => Math.round(Number(n) * 100) / 100;

// an account that opened with `cash`, traded by the rules the ledger had before 011: averages
// rounded to the cent on every buy, and no cost on sales
async function account(cash) {
    const id = randomUUID();
    await db.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
    await db.query('UPDATE users SET cash_balance = $2 WHERE id = $1', [id, cash]);

    async function trade(action, at, ticker, shares, price) {
        const sign = action === 'BUY' ? 1 : -1;
        await db.query('INSERT INTO repositories (ticker, current_price) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ticker, price]);
        await db.query('UPDATE users SET cash_balance = cash_balance - $2::int * $3::numeric WHERE id = $1', [id, sign * shares, price]);
        await db.query(
            'INSERT INTO transactions (user_id, ticker, action, shares, execution_price, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [id, ticker, action, shares, price, at]
        );
        await db.query(action === 'BUY'
            ? `INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES ($1, $2, $3, $4)
               ON CONFLICT (user_id, ticker) DO UPDATE SET shares = portfolios.shares + $3,
                   average_price = round((portfolios.shares * portfolios.average_price + $3 * $4) / (portfolios.shares + $3), 2)`
            : 'UPDATE portfolios SET shares = shares - $3 WHERE user_id = $1 AND ticker = $2 AND $4::numeric > 0',
        [id, ticker, shares, price]);
    }
    return {
        id,
        buy: (...order) => trade('BUY', ...order),
        sell: (...order) => trade('SELL', ...order),
        average: async (ticker) => Number((await db.query(
            'SELECT average_price FROM portfolios WHERE user_id = $1 AND ticker = $2', [id, ticker]
        )).rows[0].average_price),
        costs: async () => (await db.query(
            "SELECT cost FROM transactions WHERE user_id = $1 AND action = 'SELL' ORDER BY created_at", [id]
        )).rows.map((r) => (r.cost === null ? null : cents(r.cost))),
        start: async () => (await db.query('SELECT starting_cash FROM users WHERE id = $1', [id])).rows[0].starting_cash,
    };
}

// the switch to PRICING-2: records the listing's ratio, and scales what's held by `scale`, which
// is another number when some of it was bought under an even older formula
async function switchFormula(ticker, ratio, scale = ratio) {
    await db.query(
        "INSERT INTO price_adjustments VALUES ($1, $2, 'PRICING-2', 100, 100 * $3::numeric, $3)", [ticker, SWITCH, ratio]
    );
    await db.query(
        'UPDATE portfolios SET average_price = round(average_price * $2::numeric, 2) WHERE ticker = $1 AND shares > 0', [ticker, scale]
    );
}

test('the starting cash is worked out from trades and calls, whatever it was', async () => {
    const early = await account('10000.00');
    await early.buy('2026-09-12', 'owner/repo', 3, 33.33);
    await early.sell('2026-09-13', 'owner/repo', 1, 40.01);
    for (const [stake, status, payout] of [[50, 'open', null], [20, 'won', 40], [30, 'lost', 0], [15, 'void', 15]]) {
        await db.query(
            "INSERT INTO calls (user_id, ticker, target_stars, stake, deadline, status, payout) VALUES ($1, 'owner/repo', 1, $2, now(), $3, $4)",
            [early.id, stake, status, payout]
        );
        await db.query('UPDATE users SET cash_balance = cash_balance - $2 + $3 WHERE id = $1', [early.id, stake, payout ?? 0]);
    }
    const later = await account('100000.00');
    await later.buy('2026-12-01', 'owner/repo', 100, 12.5);

    await run();
    assert.deepStrictEqual([await early.start(), await later.start()], ['10000.00', '100000.00']);

    const signedUp = randomUUID();
    await db.query('INSERT INTO auth.users (id) VALUES ($1)', [signedUp]);
    const { rows } = await db.query('SELECT cash_balance, starting_cash FROM users WHERE id = $1', [signedUp]);
    assert.deepStrictEqual(rows, [{ cash_balance: '100000.00', starting_cash: '100000.00' }]);
});

test('averages that were rounded on every buy become exact, and sales get what they cost', async () => {
    const user = await account('100000.00');
    await user.buy('2026-10-01', 'owner/repo', 1, 10.01);
    await user.buy('2026-10-02', 'owner/repo', 2, 10.02);
    await user.sell('2026-10-03', 'owner/repo', 2, 12);
    await user.buy('2026-10-04', 'owner/repo', 999, 10.04);
    assert.strictEqual(await user.average('owner/repo'), 10.04);

    await run();
    const first = (10.01 + 2 * 10.02) / 3;
    assert.ok(Math.abs(await user.average('owner/repo') - (first + 999 * 10.04) / 1000) < 1e-9);
    assert.deepStrictEqual(await user.costs(), [cents(first * 2)]);
});

test('a holding scaled by a formula change keeps its scaled average, and each sale the average of its time', async () => {
    const user = await account('100000.00');
    await user.buy('2026-09-10', 'owner/repo', 10, 100);
    await user.sell('2026-09-20', 'owner/repo', 2, 120);
    await switchFormula('owner/repo', 0.5);
    await user.sell('2026-10-01', 'owner/repo', 3, 60);
    await user.buy('2026-10-02', 'owner/repo', 5, 70);
    await user.sell('2026-10-03', 'owner/repo', 4, 80);

    await run();
    assert.deepStrictEqual(await user.costs(), [200, 150, 240]);
    assert.strictEqual(await user.average('owner/repo'), 60);
});

test('a later change of formula scales the average too, wherever it falls between trades', async () => {
    const user = await account('100000.00');
    await user.buy('2026-09-10', 'owner/repo', 10, 100);
    await switchFormula('owner/repo', 0.5);
    await user.buy('2026-10-02', 'owner/repo', 10, 60);
    await user.sell('2026-10-03', 'owner/repo', 5, 80);
    // PRICING-3, and back, and again
    for (const [day, version, from, to] of [
        ['2026-12-23', 'PRICING-3', 80, 100], ['2026-12-24', 'PRICING-2-restored', 100, 80], ['2026-12-25', 'PRICING-3', 80, 96],
    ]) {
        await db.query('INSERT INTO price_adjustments VALUES ($1, $2, $3, $4, $5, $5::numeric / $4::numeric)', ['owner/repo', day, version, from, to]);
        await db.query("UPDATE portfolios SET average_price = average_price * $1::numeric / $2 WHERE ticker = 'owner/repo'", [to, from]);
    }
    await user.sell('2026-12-26', 'owner/repo', 5, 99);

    for (let i = 0; i < 2; i++) {
        await run();
        assert.deepStrictEqual(await user.costs(), [275, 330]);
        assert.ok(Math.abs(await user.average('owner/repo') - 66) < 1e-9);
    }
});

test("shares from before the older formula are costed from the average on record", async () => {
    const user = await account('10000.00');
    await user.buy('2026-08-01', 'owner/repo', 10, 100);
    await user.buy('2026-09-10', 'owner/repo', 10, 40);
    await switchFormula('owner/repo', 0.5, 2 / 7); // an average of 70 became 20
    await user.sell('2026-10-01', 'owner/repo', 5, 30);
    await user.buy('2026-10-02', 'owner/repo', 15, 30);
    await user.sell('2026-10-03', 'owner/repo', 30, 31);

    await run();
    assert.deepStrictEqual(await user.costs(), [100, 750]);
    assert.strictEqual(await user.average('owner/repo'), 25);
});

test("a cost that can't be worked out is left empty", async () => {
    const user = await account('10000.00');
    // sold out after the change and bought again, so the scaled average is gone
    await user.buy('2026-08-01', 'owner/old', 10, 100);
    await user.sell('2026-09-01', 'owner/old', 1, 110);
    await switchFormula('owner/old', 0.5, 0.2);
    await user.sell('2026-10-01', 'owner/old', 9, 30);
    await user.buy('2026-10-02', 'owner/old', 2, 35);
    await user.sell('2026-10-03', 'owner/old', 1, 36);

    // the same, but every share was bought under the formula the ratio is for
    await user.buy('2026-09-10', 'owner/new', 10, 100);
    await switchFormula('owner/new', 0.5);
    await user.sell('2026-10-04', 'owner/new', 10, 55);
    await user.buy('2026-10-05', 'owner/new', 1, 60);

    // an average that doesn't come from the trades
    await user.buy('2026-10-06', 'owner/odd', 2, 10);
    await user.sell('2026-10-07', 'owner/odd', 1, 12);
    await db.query("UPDATE portfolios SET average_price = 4 WHERE ticker = 'owner/odd'");
    await db.query("INSERT INTO repositories (ticker, current_price) VALUES ('owner/none', 1)");
    await db.query("INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES ($1, 'owner/none', 5, 3.21)", [user.id]);

    await run();
    assert.deepStrictEqual(await user.costs(), [100, null, 35, 500, null]);
    assert.deepStrictEqual(
        [await user.average('owner/old'), await user.average('owner/new'), await user.average('owner/odd'), await user.average('owner/none')],
        [35, 60, 4, 3.21]
    );
});

test('a second run changes nothing, except to fill in sales the older ledger made since', async () => {
    const user = await account('100000.00');
    await user.buy('2026-09-10', 'owner/repo', 3, 33.33);
    await user.buy('2026-09-11', 'owner/repo', 4, 35.01);
    await switchFormula('owner/repo', 0.31415927);
    await user.sell('2026-10-01', 'owner/repo', 2, 12);
    await user.buy('2026-11-01', 'owner/other', 3, 5.55);
    await user.buy('2026-11-02', 'owner/other', 4, 5.56);

    const tables = async () => Promise.all(['users', 'portfolios', 'transactions'].map(async (t) =>
        (await db.query(`SELECT * FROM ${t} ORDER BY id`)).rows));
    await run();
    const once = await tables();
    await run();
    assert.deepStrictEqual(await tables(), once);

    await user.buy('2026-12-01', 'owner/other', 6, 5.51);
    await user.sell('2026-12-02', 'owner/other', 5, 6);
    await run();
    assert.ok(Math.abs(await user.average('owner/other') - (3 * 5.55 + 4 * 5.56 + 6 * 5.51) / 13) < 1e-9);
    const costs = await user.costs();
    assert.deepStrictEqual([costs.length, costs[1]], [2, cents((3 * 5.55 + 4 * 5.56 + 6 * 5.51) / 13 * 5)]);
    assert.strictEqual(await user.start(), '100000.00');
});

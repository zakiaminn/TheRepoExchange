// orders sent while a listing moves to a new pricing formula. data-engine/test_switch_db.py
// covers the move itself

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

// moves a listing to a new price like data-engine/switch_pricing.py, with orders sent while it
// holds the row. returns their responses and when it finished
async function switchDuring(ticker, ratio, orders) {
    const client = await ledger.db.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM repositories WHERE ticker = $1 FOR UPDATE', [ticker]);
        const responses = Promise.all(orders.map((send) => send()));
        await ledger.waiting(orders.length);
        await client.query('UPDATE repositories SET current_price = current_price * $2::numeric WHERE ticker = $1', [ticker, ratio]);
        await client.query('UPDATE portfolios SET average_price = average_price * $2::numeric WHERE ticker = $1 AND shares > 0', [ticker, ratio]);
        const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at;
        await client.query('COMMIT');
        return { responses: await responses, at };
    } finally {
        client.release();
    }
}

test('an order waits for its listing, and is refused at the old price', async () => {
    await ledger.addRepo('owner/repo', { price: 10, stars: 50000 });
    const [holder, buyer] = [await ledger.signUp(), await ledger.signUp()];
    await holder.buy('owner/repo', 10, 10);

    const { responses } = await switchDuring('owner/repo', 1.5, [
        () => buyer.buy('owner/repo', 1, 10), () => holder.sell('owner/repo', 1, 10), () => holder.buy('owner/repo', 1, 10),
    ]);
    assert.deepStrictEqual(responses.map((r) => [r.status, r.body.price]), [[409, 15], [409, 15], [409, 15]]);
    assert.strictEqual(await buyer.cash(), '100000.00');
    assert.strictEqual(Number((await holder.holding('owner/repo')).average_price), 15);
    assert.strictEqual((await holder.account()).heldProfit, 0);
});

test('one within 1% of the new price fills at it, and is timed after the change', async () => {
    await ledger.addRepo('owner/repo', { price: 10, stars: 50000 });
    const [holder, buyer] = [await ledger.signUp(), await ledger.signUp()];
    await holder.buy('owner/repo', 10, 10);

    const { responses, at } = await switchDuring('owner/repo', 1.005, [
        () => buyer.buy('owner/repo', 2, 10), () => holder.sell('owner/repo', 4, 10),
    ]);
    assert.deepStrictEqual(responses.map((r) => [r.status, r.body.price]), [[200, 10.05], [200, 10.05]]);
    assert.strictEqual(Number((await buyer.holding('owner/repo')).average_price), 10.05);
    assert.strictEqual(await holder.cash(), '99940.20');
    const late = await ledger.db.query('SELECT cost FROM transactions WHERE created_at > $1 ORDER BY action', [at]);
    assert.deepStrictEqual(late.rows.map((r) => r.cost && Number(r.cost)), [null, 40.2]);
});

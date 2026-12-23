// what a listing's page is sent: the numbers behind its price, the readings its past star counts
// come from, and its past prices across changes of formula

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { computePrice, pastStars } = require('../pricing');

const ledger = useLedger();

const HOUR = 3600_000;
const history = async (ticker) => (await ledger.request('GET', `/api/history/${ticker}`)).body;

// a point in the history, `days` ago
const point = (ticker, days, { price = 5, stars = null, version = 'PRICING-3' }) => ledger.db.query(
    `INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
     VALUES ($1, $2, $3, $4, now() - $5 * interval '24 hours')`, [ticker, price, stars, version, days]
);
const adjust = (ticker, days, version, from, to) => ledger.db.query(
    `INSERT INTO price_adjustments (ticker, switched_at, to_version, old_price, new_price, ratio)
     VALUES ($1, now() - $2 * interval '24 hours', $3, $4::numeric, $5::numeric, $5::numeric / $4::numeric)`,
    [ticker, days, version, from, to]
);
const values = (body) => body.history.map((p) => [p.value, p.scaled]);

test('older prices are scaled by each change of formula since, and say how many', async () => {
    await ledger.addRepo('owner/repo', { price: 24 });
    await point('owner/repo', 90, { price: 900, version: 'PRICING-1' });
    await point('owner/repo', 60, { price: 8, version: 'PRICING-2-adjusted' });
    await point('owner/repo', 40, { price: 10, version: 'PRICING-2' });
    await point('owner/repo', 2, { price: 24 });
    await adjust('owner/repo', 50, 'PRICING-2', 80, 8);
    await adjust('owner/repo', 20, 'PRICING-3', 10, 15);

    const body = await history('owner/repo');
    assert.strictEqual(body.pricingVersion, 'PRICING-3');
    assert.deepStrictEqual(values(body), [[12, 2], [15, 1], [24, 0]]);
    assert.deepStrictEqual(body.adjustments.map((a) => [a.version, a.ratio]), [['PRICING-3', 1.5], ['PRICING-2', 0.1]]);
    assert.ok(Math.abs(Date.parse(body.adjustments[0].switchedAt) - (Date.now() - 20 * 24 * HOUR)) < HOUR * 2);

    // the board's sparkline is scaled the same way
    const [listing] = (await ledger.discovery())['Rust and C++'];
    assert.deepStrictEqual(listing.sparkline, [15, 24]);
});

test("a listing that hasn't moved to the new formula shows its prices as they were", async () => {
    await ledger.addRepo('owner/repo', { price: 10, version: 'PRICING-2' });
    await point('owner/repo', 60, { price: 8, version: 'PRICING-2-adjusted' });
    await point('owner/repo', 40, { price: 10, version: 'PRICING-2' });
    await adjust('owner/repo', 50, 'PRICING-2', 80, 8);
    // moved, and then moved back
    await adjust('owner/repo', 20, 'PRICING-3', 10, 15);
    await adjust('owner/repo', 19, 'PRICING-2-restored', 15, 10);

    const body = await history('owner/repo');
    assert.deepStrictEqual(values(body), [[8, 1], [10, 0]]);
    assert.deepStrictEqual(body.adjustments.map((a) => a.version), ['PRICING-2']);
    assert.strictEqual(body.asset.pricing_version, 'PRICING-2');
});

test('the readings it sends give the past star counts, with a line across a gap', async () => {
    await ledger.addRepo('owner/repo', { stars: 10000 });
    await ledger.db.query("UPDATE repositories SET priced_at = now() - interval '10 minutes'");
    await point('owner/repo', 8, { stars: 9000 });
    await point('owner/repo', 6, { stars: 9200 });
    await point('owner/repo', 1.05, { stars: 9950 });
    await point('owner/repo', 0.5, { stars: 9990 });

    const { asset, readings } = await history('owner/repo');
    assert.deepStrictEqual(readings.map((r) => [r.days, r.before?.stars, r.after?.stars]), [[1, 9950, 9990], [7, 9000, 9200]]);
    const reading = (r) => r && { at: Date.parse(r.at), stars: r.stars };
    const counts = readings.map((r) => pastStars({
        days: r.days, now: { at: Date.parse(asset.priced_at), stars: 10000 }, before: reading(r.before), after: reading(r.after),
    }));
    assert.strictEqual(counts[0], 9950);
    assert.ok(Math.abs(counts[1] - 9099) <= 1, String(counts[1]));
});

test('a repo that was just added shows how its price was worked out', async () => {
    ledger.onGitHub('owner/new', { nodeId: 'R_new', stars: 7000, daysOld: 35 });
    await (await ledger.signUp()).post('/api/listings', { ticker: 'owner/new' });
    const { asset, readings, history: points, adjustments } = await history('owner/new');
    assert.deepStrictEqual([asset.stars_day_ago, asset.stars_week_ago], [6800, 5600]);
    assert.deepStrictEqual(readings, [{ days: 1, before: null, after: null }, { days: 7, before: null, after: null }]);
    assert.deepStrictEqual([points.length, adjustments], [1, []]);
    assert.strictEqual(Number(asset.current_price), computePrice({ stars: 7000, openPrs: 0, watchers: 0, starsDayAgo: 6800, starsWeekAgo: 5600 }));
});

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

test("each day's point is its last price from a formula the chart draws", async () => {
    await ledger.addRepo('owner/repo', { price: 24 });
    // times are in the database's own time zone, which is what splits the days
    const at = (time, price, version) => ledger.db.query(
        `INSERT INTO price_history (ticker, price, pricing_version, created_at)
         VALUES ('owner/repo', $1, $2, $3::text::timestamptz)`, [price, version, time]
    );
    // the first adjusted prices are from this moment
    await at('2026-08-27 15:59:59+00', 900, null);
    await at('2026-08-27 16:00:00+00', 1, 'PRICING-2-adjusted');
    // a day with only old prices, and one where they came last
    await at('2026-09-10 12:00', 900, null);
    await at('2026-09-12 12:00', 2, 'PRICING-2-adjusted');
    await at('2026-09-12 13:00', 900, null);
    await at('2026-09-12 14:00', 900, 'PRICING-1');
    // either side of midnight
    await at('2026-10-01 00:00', 3, 'PRICING-2');
    await at('2026-10-01 23:59:59.999999', 4, 'PRICING-2');
    await at('2026-10-02 00:00', 5, 'PRICING-2');
    // the day the formula changed, then weeks without prices
    await at('2026-10-03 09:00', 6, 'PRICING-2');
    await at('2026-10-03 10:00', 7, 'PRICING-3');
    await at('2026-11-20 10:00', 8, 'PRICING-3');

    const days = (await history('owner/repo')).history.map((p) => [p.time, p.value]);
    assert.strictEqual(days.length, 6);
    assert.strictEqual(days[0][1], 1); // which day this is depends on the time zone
    assert.deepStrictEqual(days.slice(1), [
        ['2026-09-12', 2], ['2026-10-01', 4], ['2026-10-02', 5], ['2026-10-03', 7], ['2026-11-20', 8],
    ]);
});

test('a listing with only old prices, or none, has an empty history', async () => {
    await ledger.addRepo('owner/old', { price: 24 });
    await ledger.addRepo('owner/none', { price: 24 });
    await point('owner/old', 3, { price: 900, version: null });
    await point('owner/old', 2, { price: 900, version: 'PRICING-1' });
    assert.deepStrictEqual((await history('owner/old')).history, []);
    assert.deepStrictEqual((await history('owner/none')).history, []);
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

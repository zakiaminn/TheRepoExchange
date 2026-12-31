// the board the ledger keeps in memory: what makes it read the listings and their sparklines
// again, and what it answers while the database is down

const assert = require('assert');
const { test, beforeEach } = require('node:test');
const { useLedger } = require('./harness');

const ledger = useLedger({ proxied: true });

// how often the ledger has asked the database for each since this was last called. the sparkline
// query has two of these joins in it
const LISTINGS = "FROM repositories WHERE is_active = TRUE AND source = 'worker'";
const SPARKLINES = 'CROSS JOIN LATERAL';
function queries() {
    const count = (sql) => ledger.proxy.sent.split(sql).length - 1;
    const asked = { listings: count(LISTINGS), sparklines: count(SPARKLINES) / 2 };
    ledger.proxy.sent = '';
    return asked;
}

const board = () => ledger.request('GET', '/api/discovery');
const cacheOf = (res) => res.headers.get('x-cache');
const listed = (body) => Object.fromEntries(
    Object.entries(body).map(([category, repos]) => [category, repos.map((r) => r.ticker)])
);
const find = (body, ticker) => Object.values(body).flat().find((r) => r.ticker === ticker);

// two priced listings that the ledger already has
beforeEach(async () => {
    await ledger.addRepo('owner/a', { price: 10, stars: 9000, nodeId: 'R_a' });
    await ledger.addRepo('owner/b', { price: 20, stars: 8000, nodeId: 'R_b' });
    for (const ticker of ['owner/a', 'owner/b']) await ledger.priceRepo(ticker);
    await ledger.discovery();
    queries();
});

// the next board after a change, which should take one listings query and this many for sparklines
async function afterChange(sparklines) {
    const body = await ledger.discovery();
    assert.deepStrictEqual(queries(), { listings: 1, sparklines });
    return body;
}

test('with no new prices the listings are asked for every five seconds and the sparklines never', async () => {
    const first = await board();
    assert.strictEqual(cacheOf(first), 'HIT');
    assert.deepStrictEqual(queries(), { listings: 0, sparklines: 0 });

    // a minute of traffic
    for (let i = 0; i < 12; i++) {
        await ledger.passTime(5000);
        const [checked, kept] = [await board(), await board()];
        assert.deepStrictEqual([cacheOf(checked), cacheOf(kept)], ['MISS', 'HIT']);
        assert.deepStrictEqual([checked.body, kept.body], [first.body, first.body]);
    }
    assert.deepStrictEqual(queries(), { listings: 12, sparklines: 0 });
});

test('requests at the same moment share one check', async () => {
    await ledger.priceRepo('owner/a', { price: 11 });
    await ledger.passTime(5000);
    const answers = await Promise.all(Array.from({ length: 20 }, board));
    assert.deepStrictEqual(queries(), { listings: 1, sparklines: 1 });
    for (const { body } of answers) assert.deepStrictEqual(find(body, 'owner/a').sparkline, [10, 11]);
});

test('the answer is json with the same headers whether or not it was kept', async () => {
    await ledger.passTime(5000);
    for (const cache of ['MISS', 'HIT']) {
        const { headers } = await board();
        assert.strictEqual(headers.get('x-cache'), cache);
        assert.strictEqual(headers.get('content-type'), 'application/json; charset=utf-8');
        assert.strictEqual(headers.get('cache-control'), 'public, max-age=5, s-maxage=30');
    }
});

test('a new price shows up at the next check, and one that stays the same adds a point', async () => {
    await ledger.priceRepo('owner/a', { price: 12.5, stars: 9100 });
    const priced = find(await afterChange(1), 'owner/a');
    assert.deepStrictEqual([priced.current_price, priced.raw_stars, priced.sparkline], ['12.50', 9100, [10, 12.5]]);

    await ledger.priceRepo('owner/b');
    const body = await afterChange(1);
    assert.deepStrictEqual(find(body, 'owner/b').sparkline, [20, 20]);
    assert.deepStrictEqual(find(body, 'owner/a').sparkline, [10, 12.5]);
});

test('listings of one batch that share a time are each picked up when they are written', async () => {
    const at = new Date();
    const price = async (ticker, value) => {
        await ledger.db.query(
            `WITH listing AS (UPDATE repositories SET current_price = $2, priced_at = $3 WHERE ticker = $1 RETURNING *)
             INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
             SELECT ticker, current_price, raw_stars, pricing_version, priced_at FROM listing`,
            [ticker, value, at]
        );
    };
    const lines = (body) => ['owner/a', 'owner/b'].map((ticker) => find(body, ticker).sparkline);

    await price('owner/a', 11);
    assert.deepStrictEqual(lines(await afterChange(1)), [[10, 11], [20]]);
    await price('owner/b', 21);
    assert.deepStrictEqual(lines(await afterChange(1)), [[10, 11], [20, 21]]);
    assert.deepStrictEqual(lines(await afterChange(0)), [[10, 11], [20, 21]]);
});

test('a price that is still being written is left out until it is there with its history', async () => {
    const worker = await ledger.db.connect();
    try {
        await worker.query('BEGIN');
        await worker.query("UPDATE repositories SET current_price = 15, priced_at = now() WHERE ticker = 'owner/a'");
        assert.strictEqual(find(await afterChange(0), 'owner/a').current_price, '10.00');
        await worker.query(
            `INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
             SELECT ticker, current_price, raw_stars, pricing_version, priced_at FROM repositories WHERE ticker = 'owner/a'`
        );
        await worker.query('COMMIT');
    } finally { worker.release(); }
    const { current_price, sparkline } = find(await afterChange(1), 'owner/a');
    assert.deepStrictEqual([current_price, sparkline], ['15.00', [10, 15]]);
});

test('a listing taken off the board goes at the next check, and comes back with its sparkline', async () => {
    await ledger.db.query("UPDATE repositories SET is_active = FALSE WHERE ticker = 'owner/a'");
    assert.deepStrictEqual(listed(await afterChange(0)), { 'Rust and C++': ['owner/b'] });
    await ledger.db.query("UPDATE repositories SET is_active = TRUE WHERE ticker = 'owner/a'");
    const body = await afterChange(1);
    assert.deepStrictEqual(listed(body), { 'Rust and C++': ['owner/a', 'owner/b'] });
    assert.deepStrictEqual(find(body, 'owner/a').sparkline, [10]);
});

test('a new listing and one a search promotes show up at the next check', async () => {
    await ledger.addRepo('owner/new', { price: 5, stars: 700, nodeId: 'R_new', category: 'New repos' });
    await ledger.addRepo('owner/added', { price: 6, stars: 600, nodeId: 'R_added', source: 'user', category: 'Go' });
    await ledger.priceRepo('owner/added');
    assert.deepStrictEqual(listed(await afterChange(1)), { 'Rust and C++': ['owner/a', 'owner/b'], 'New repos': ['owner/new'] });

    await ledger.db.query("UPDATE repositories SET source = 'worker', category = 'New repos' WHERE ticker = 'owner/added'");
    const body = await afterChange(1);
    assert.deepStrictEqual(listed(body)['New repos'], ['owner/new', 'owner/added']);
    assert.deepStrictEqual(find(body, 'owner/added').sparkline, [6]);
});

test('a new category and a new name on github show up at the next check', async () => {
    await ledger.db.query("UPDATE repositories SET category = 'More repos' WHERE ticker = 'owner/a'");
    let body = await ledger.discovery();
    assert.deepStrictEqual(listed(body), { 'Rust and C++': ['owner/b'], 'More repos': ['owner/a'] });
    assert.deepStrictEqual(find(body, 'owner/a').sparkline, [10]);

    // two listings of one repo. the board shows the one with its current name
    await ledger.addRepo('owner/renamed', { stars: 8000, nodeId: 'R_b', name: 'owner/b' });
    assert.deepStrictEqual(listed(await ledger.discovery())['Rust and C++'], ['owner/b']);
    await ledger.db.query("UPDATE repositories SET github_name = 'owner/renamed' WHERE github_node_id = 'R_b'");
    assert.deepStrictEqual(listed(await ledger.discovery())['Rust and C++'], ['owner/renamed']);
});

test('a move to the current formula rescales the sparkline at the next check', async () => {
    await ledger.addRepo('owner/older', { price: 10, stars: 500, nodeId: 'R_older', version: 'PRICING-2' });
    await ledger.priceRepo('owner/older');
    assert.deepStrictEqual(find(await afterChange(1), 'owner/older').sparkline, [10]);

    // the same writes as data-engine/switch_pricing.py, which leaves priced_at alone
    const client = await ledger.db.connect();
    try {
        await client.query('BEGIN');
        await client.query("UPDATE repositories SET current_price = 15, pricing_version = 'PRICING-3' WHERE ticker = 'owner/older'");
        await client.query(
            `INSERT INTO price_adjustments (ticker, switched_at, to_version, old_price, new_price, ratio)
             VALUES ('owner/older', clock_timestamp(), 'PRICING-3', 10, 15, 1.5)`
        );
        await client.query('COMMIT');
    } finally { client.release(); }
    const { current_price, sparkline } = find(await afterChange(1), 'owner/older');
    assert.deepStrictEqual([current_price, sparkline], ['15.00', [15]]);
});

test('an order does not make the sparklines read again', async () => {
    const user = await ledger.signUp();
    assert.strictEqual((await user.buy('owner/a', 1, 10)).status, 200);
    queries();
    await afterChange(0);
});

test("your own listings keep their sparklines, which don't come from the board's copy", async () => {
    await ledger.addRepo('owner/added', { price: 6, source: 'user', category: 'Go' });
    await ledger.priceRepo('owner/added');
    const user = await ledger.signUp();
    await user.post('/api/listings', { ticker: 'owner/added' });
    const mine = async () => (await user.get('/api/listings/mine')).body.listings.map((r) => r.sparkline);
    assert.deepStrictEqual(await mine(), [[6]]);
    await ledger.priceRepo('owner/added', { price: 7 });
    assert.deepStrictEqual(await mine(), [[6, 7]]);
});

test('an empty board replaces the last one', async () => {
    await ledger.db.query('UPDATE repositories SET is_active = FALSE');
    assert.deepStrictEqual(await afterChange(0), {});
});

test('while the database is down the last board is served, and it is tried every five seconds', async () => {
    const before = (await board()).body;
    await ledger.priceRepo('owner/a', { price: 11 });
    ledger.proxy.cut();
    try {
        await ledger.passTime(5000);
        assert.deepStrictEqual((await Promise.all([board(), board()])).map(cacheOf), ['STALE', 'STALE']);
        ledger.proxy.tried = 0;
        for (let i = 0; i < 20; i++) {
            const res = await board();
            assert.deepStrictEqual([res.status, cacheOf(res), res.body], [200, 'STALE', before]);
        }
        assert.strictEqual(ledger.proxy.tried, 0);

        await ledger.passTime(5000);
        assert.strictEqual(cacheOf(await board()), 'STALE');
        assert.ok(ledger.proxy.tried > 0);
    } finally { ledger.proxy.restore(); }

    await ledger.passTime(5000);
    const back = await board();
    assert.strictEqual(cacheOf(back), 'MISS');
    assert.deepStrictEqual(find(back.body, 'owner/a').sparkline, [10, 11]);
    assert.strictEqual(cacheOf(await board()), 'HIT');
});

test("sparklines that couldn't be read are read at the next check", async () => {
    const before = (await board()).body;
    await ledger.priceRepo('owner/a', { price: 11 });
    await ledger.db.query('ALTER TABLE price_history RENAME TO price_history_away');
    try {
        await ledger.passTime(5000);
        const res = await board();
        assert.deepStrictEqual([cacheOf(res), res.body], ['STALE', before]);
    } finally { await ledger.db.query('ALTER TABLE price_history_away RENAME TO price_history'); }
    queries();
    assert.deepStrictEqual(find(await afterChange(1), 'owner/a').sparkline, [10, 11]);
});

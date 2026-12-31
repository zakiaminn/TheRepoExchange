// the worker thins prices from more than 90 days ago to one a day. this runs its statement and
// checks that charts, the numbers behind a price, the board and calls come out the same

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

const THIN = fs.readFileSync(path.join(__dirname, '..', '..', 'data-engine', 'thin_history.sql'), 'utf8')
    .replaceAll('%(ticker)s', '$1');

const rows = async (sql, params) => (await ledger.db.query(sql, params)).rows;
const chart = async (ticker) => (await ledger.request('GET', `/api/history/${ticker}`)).body;

// thins a listing's prices and returns how many went
const thin = async (ticker) => (await ledger.db.query(THIN, [ticker])).rowCount;

// adds a price from `daysAgo` at a time of that day, or one for each of several times
async function add(ticker, daysAgo, times, { price = 5, stars = 1000, version = 'PRICING-3' } = {}) {
    await rows(
        `INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
         SELECT $1, $4::numeric + n, $5::int + n, $6, (now()::date - $2::int) + time::interval
         FROM unnest($3::text[]) WITH ORDINALITY AS t (time, n)`,
        [ticker, daysAgo, [times].flat(), price, stars, version]
    );
}
const HOURS = Array.from({ length: 24 }, (_, hour) => `${hour}:01`);

// what's left of a listing's history, as "days ago, time"
const left = async (ticker) => (await rows(
    `SELECT now()::date - created_at::date || ', ' || to_char(created_at, 'HH24:MI') AS line
     FROM price_history WHERE ticker = $1 ORDER BY created_at`, [ticker]
)).map((r) => r.line);

// a listing that was priced just now, and in ten hours of today or yesterday
async function addActive(ticker, options) {
    await ledger.addRepo(ticker, options);
    await rows(`INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
                SELECT $1, 9, 2000, 'PRICING-3', now() - h * interval '1 hour' FROM generate_series(1, 10) AS h`, [ticker]);
    await ledger.priceRepo(ticker);
}

// sets the database's time zone, and replaces every connection that still has the one before
async function setTimeZone(zone) {
    const [{ name }] = await rows('SELECT current_database() AS name');
    await rows(`ALTER DATABASE ${name} ${zone ? `SET timezone = '${zone}'` : 'RESET timezone'}`);
    const open = await Promise.all(Array.from({ length: ledger.db.options.max }, () => ledger.db.connect()));
    for (const client of open) client.release(true);
    await ledger.dropConnections();
}

test('the price that stays is the one the chart shows, in whatever time zone the database is', async () => {
    try {
        for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Kolkata']) {
            await ledger.reset();
            await setTimeZone(zone);
            await addActive('owner/repo');
            // half past each hour for five days, so midnight falls between two of them
            await rows(`INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
                        SELECT 'owner/repo', 100 + h, h, 'PRICING-3', now()::date - 97 + h * interval '1 hour' + interval '30 minutes'
                        FROM generate_series(0, 119) AS h`);

            const before = await chart('owner/repo');
            assert.deepStrictEqual(before.history.slice(0, 5).map((p) => p.value), [123, 147, 171, 195, 219]);
            assert.strictEqual(await thin('owner/repo'), 5 * 23);
            assert.deepStrictEqual(await chart('owner/repo'), before);
            assert.strictEqual(await thin('owner/repo'), 0);
        }
    } finally { await setTimeZone(null); }
});

test('a day with two formulas keeps its last price, and the chart is scaled as before', async () => {
    await addActive('owner/repo');
    const adjust = (daysAgo, version, ratio) => rows(
        `INSERT INTO price_adjustments (ticker, switched_at, to_version, old_price, new_price, ratio)
         VALUES ('owner/repo', now()::date - $1::int + interval '9.5 hours', $2, 1, 1, $3)`, [daysAgo, version, ratio]);
    // adjusted prices are one a day and have no star count
    await add('owner/repo', 99, '20:00', { stars: null, version: 'PRICING-2-adjusted' });
    await add('owner/repo', 98, '9:00', { stars: null, version: 'PRICING-2-adjusted' });
    await adjust(98, 'PRICING-2', 0.5);
    await add('owner/repo', 98, ['10:00', '11:00'], { version: 'PRICING-2' });
    await add('owner/repo', 95, ['8:00', '9:00'], { version: 'PRICING-2' });
    await adjust(95, 'PRICING-3', 1.25);
    await add('owner/repo', 95, ['10:00', '11:00']);
    await add('owner/repo', 94, ['8:00', '9:00', '10:00']);

    const before = await chart('owner/repo');
    assert.deepStrictEqual(before.history.slice(0, 4).map((p) => p.scaled), [2, 1, 0, 0]);
    assert.strictEqual(await thin('owner/repo'), 7);
    assert.deepStrictEqual((await left('owner/repo')).slice(0, 4), ['99, 20:00', '98, 11:00', '95, 11:00', '94, 10:00']);
    assert.deepStrictEqual(await chart('owner/repo'), before);
});

test("a later price without a star count doesn't replace one that has it", async () => {
    await addActive('owner/repo');
    await add('owner/repo', 95, ['8:00', '9:00']);
    await add('owner/repo', 95, ['10:00', '11:00'], { stars: null });
    const before = await chart('owner/repo');
    assert.strictEqual(await thin('owner/repo'), 2);
    assert.deepStrictEqual((await left('owner/repo')).slice(0, 2), ['95, 09:00', '95, 11:00']);
    assert.deepStrictEqual(await chart('owner/repo'), before);
});

test('prices from the last 90 days, from other listings and without a version all stay', async () => {
    await addActive('owner/repo');
    await addActive('owner/other');
    await add('owner/repo', 89, HOURS);
    await add('owner/repo', 95, HOURS, { stars: null, version: null });
    await add('owner/other', 95, HOURS);
    assert.strictEqual(await thin('owner/repo'), 0);
    assert.strictEqual(await thin('owner/other'), 23);
});

test('an inactive listing keeps the star counts its last price came from', async () => {
    await ledger.addRepo('owner/gone', { active: false, version: 'PRICING-2' });
    for (let day = 104; day >= 92; day--) await add('owner/gone', day, HOURS, { stars: 9000 - day * 24, version: 'PRICING-2' });
    await rows("UPDATE repositories SET priced_at = (SELECT max(created_at) FROM price_history)");

    const before = await chart('owner/gone');
    assert.deepStrictEqual(before.readings.map((r) => [r.before.stars, r.after.stars]), [[6792, 6793], [6648, 6649]]);
    // four whole days are older than the last eight, and all but the last price of the fifth
    assert.strictEqual(await thin('owner/gone'), 5 * 23);
    assert.deepStrictEqual(await chart('owner/gone'), before);

    // the reading from before a gap is the last one of its day
    await rows("DELETE FROM price_history WHERE created_at BETWEEN now()::date - 101 AND now()::date - 98");
    const gap = await chart('owner/gone');
    assert.strictEqual(gap.readings[1].before.stars, 6576);
    assert.strictEqual(await thin('owner/gone'), 0);
    assert.deepStrictEqual(await chart('owner/gone'), gap);
});

test('a listing that comes back has the same sparkline, from prices that are months old', async () => {
    await ledger.addRepo('owner/back', { active: false });
    await add('owner/back', 101, HOURS);
    await add('owner/back', 100, HOURS, { price: 50 });
    await add('owner/back', 91, ['1:00', '2:00', '3:00'], { price: 100 });
    const sparkline = async () => (await ledger.discovery())['Rust and C++'][0].sparkline;

    await rows("UPDATE repositories SET is_active = true, priced_at = now()");
    await ledger.priceRepo('owner/back', { price: 200 });
    const before = await sparkline();
    assert.deepStrictEqual(before, [69, 70, 71, 72, 73, 74, 101, 102, 103, 200]);
    assert.strictEqual(await thin('owner/back'), 23 + 18);
    await rows('UPDATE repositories SET description = NULL'); // so the ledger reads it again
    assert.deepStrictEqual(await sparkline(), before);

    // and each new price frees an old one
    await ledger.priceRepo('owner/back', { price: 201 });
    assert.strictEqual(await thin('owner/back'), 1);
});

test('nothing goes that an open call could still be judged on, however late that is', async () => {
    await addActive('owner/repo');
    await ledger.addRepo('owner/hidden', { active: false });
    await add('owner/repo', 95, HOURS, { stars: 5000 });
    await add('owner/hidden', 95, HOURS.slice(0, 18), { stars: 7000 });
    await add('owner/repo', 93, HOURS, { stars: 6000 });

    const user = await ledger.signUp();
    const call = (ticker, hour, target) => rows(
        `INSERT INTO calls (user_id, ticker, target_stars, stake, deadline)
         VALUES ($1, $2, $3, 10, now()::date - 95 + $4::int * interval '1 hour')`, [user.id, ticker, target, hour]);
    await call('owner/repo', 12, 5014);
    await call('owner/hidden', 18, 7018);
    // the main listings were only priced in the six hours after the second deadline since then
    await rows("DELETE FROM price_history WHERE ticker = 'owner/repo' AND created_at >= now()::date - 94");

    // what's from before the first deadline can go, apart from a listing's last ten prices
    assert.deepStrictEqual([await thin('owner/repo'), await thin('owner/hidden')], [12, 8]);
    assert.deepStrictEqual(await ledger.settle(), { won: 1, lost: 1, void: 0, waiting: 0, failed: 0 });
    const calls = await user.calls();
    assert.deepStrictEqual(calls.map((c) => [c.ticker, c.status, c.resolved_stars]).sort(),
        [['owner/hidden', 'won', '7018'], ['owner/repo', 'lost', '5013']]);
});

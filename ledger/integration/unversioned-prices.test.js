// migration 014 on a table that has prices without a version

const assert = require('assert');
const { test, before, after, beforeEach } = require('node:test');
const { createDatabase, migrate } = require('./harness');

let database, db;
before(async () => {
    database = await createDatabase();
    db = database.db;
    await migrate(db);
});
after(() => database?.drop());
beforeEach(() => db.query('TRUNCATE price_history'));

const run = () => migrate(db, (n) => n === 14);
const add = (at, { version = null, stars = null } = {}) => db.query(
    "INSERT INTO price_history (ticker, price, stars, pricing_version, created_at) VALUES ('owner/repo', 1, $1, $2, $3)",
    [stars, version, at]
);
const left = async () => (await db.query('SELECT pricing_version AS v FROM price_history ORDER BY v')).rows.map((r) => r.v);

test('it deletes the prices without a version and no others, also the second time', async () => {
    await add('2026-04-18T09:44:02Z');
    await add('2026-09-25T00:22:22Z');
    await add('2026-09-25T00:22:22Z', { version: 'PRICING-2-adjusted' });
    await add('2026-09-25T00:34:23Z', { version: 'PRICING-2', stars: 10 });
    await run();
    assert.deepStrictEqual(await left(), ['PRICING-2', 'PRICING-2-adjusted']);
    await run();
    assert.deepStrictEqual(await left(), ['PRICING-2', 'PRICING-2-adjusted']);
});

for (const [what, at, options] of [
    ['newer than 25 september', '2026-09-26T00:00:00Z'],
    ['undated', null],
    ['one with a star count', '2026-09-01T00:00:00Z', { stars: 10 }],
]) {
    test(`it deletes nothing if there's one it doesn't expect: ${what}`, async () => {
        await add('2026-04-18T09:44:02Z');
        await add(at, options);
        await assert.rejects(run(), /nothing was deleted: of 2 prices without a version/);
        assert.deepStrictEqual(await left(), [null, null]);
    });
}

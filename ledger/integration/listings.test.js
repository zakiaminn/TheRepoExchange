// the shared board, and the listings people add for themselves

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

test('the board shows each repo once, under its current name, and hides inactive and user-added ones', async () => {
    // one repo listed as itself and under its owner's name, with the same id on github
    await ledger.addRepo('react/react', { stars: 240000, nodeId: 'R_react', name: 'facebook/react' });
    await ledger.addRepo('facebook/react', { stars: 240001, nodeId: 'R_react' });
    // one repo that was renamed
    await ledger.addRepo('owner/old-name', { stars: 9001, nodeId: 'R_renamed', name: 'owner/new-name' });
    await ledger.addRepo('owner/new-name', { stars: 9000, nodeId: 'R_renamed' });
    // two repos that happen to have the same numbers
    await ledger.addRepo('owner/twin-a', { stars: 7000, nodeId: 'R_a' });
    await ledger.addRepo('owner/twin-b', { stars: 7000, nodeId: 'R_b' });
    // two listings of one repo from before github ids were stored
    await ledger.addRepo('vuejs/vue', { stars: 6000 });
    await ledger.addRepo('vue/vue', { stars: 6000 });
    await ledger.addRepo('owner/aged', { stars: 99000, category: 'More repos', nodeId: 'R_aged' });
    await ledger.addRepo('owner/inactive', { stars: 8000, active: false, nodeId: 'R_inactive' });
    await ledger.addRepo('owner/added', { stars: 8000, source: 'user', nodeId: 'R_added' });
    await ledger.priceRepo('owner/aged', { price: 11 });
    await ledger.priceRepo('owner/aged', { price: 12.5 });

    const board = await ledger.discovery();
    assert.deepStrictEqual(Object.keys(board), ['Rust and C++', 'More repos']);
    assert.deepStrictEqual(board['Rust and C++'].map((r) => r.ticker).sort(), [
        'facebook/react', 'owner/new-name', 'owner/twin-a', 'owner/twin-b', 'vuejs/vue',
    ]);

    const [{ priced_at, ...aged }] = board['More repos'];
    assert.ok(Date.now() - Date.parse(priced_at) < 60_000);
    assert.deepStrictEqual(aged, {
        ticker: 'owner/aged', current_price: '12.50', category: 'More repos',
        raw_stars: 99000, sparkline: [11, 12.5],
    });
});

test('a repo someone added shows on their own listings, and on yours once you buy it', async () => {
    await ledger.addRepo('owner/added', { price: 10, source: 'user', category: 'Go' });
    const [adder, buyer] = [await ledger.signUp({ cash: 100 }), await ledger.signUp({ cash: 100 })];
    const mine = async (user) => (await user.get('/api/listings/mine')).body.listings.map((r) => r.ticker);

    assert.deepStrictEqual((await adder.post('/api/listings', { ticker: 'owner/added' })).body, { ticker: 'owner/added', listedOn: 'yours' });
    assert.deepStrictEqual([await mine(adder), await mine(buyer)], [['owner/added'], []]);
    assert.deepStrictEqual((await adder.get('/api/listings/mine')).body.listings, [
        { ticker: 'owner/added', current_price: '10.00', category: 'Go', raw_stars: 10000, sparkline: [] },
    ]);
    await buyer.buy('owner/added', 1, 10);
    assert.deepStrictEqual(await mine(buyer), ['owner/added']);
});

test('adding a repo that is already on the main listings points at it', async () => {
    await ledger.addRepo('Owner/Main');
    const user = await ledger.signUp();
    assert.deepStrictEqual((await user.post('/api/listings', { ticker: 'owner/main' })).body, { ticker: 'Owner/Main', listedOn: 'main' });
    assert.deepStrictEqual((await user.get('/api/listings/mine')).body.listings, []);
});

// a listing's ticker, price, star count and whether it's active, plus its prices so far
const listing = async (ticker) => (await ledger.db.query(
    `SELECT ticker, current_price AS price, raw_stars AS stars, is_active AS active, github_node_id AS id,
            ARRAY(SELECT price::text FROM price_history h WHERE h.ticker = r.ticker ORDER BY created_at) AS prices
     FROM repositories r WHERE ticker = $1`, [ticker]
)).rows[0];

test('adding a repo nobody has listed prices it from github', async () => {
    // 1,000 stars in 70 days is 100 a week and 14 a day, so it's growing by 1.99% a week
    ledger.onGitHub('Owner/New', { nodeId: 'R_new', stars: 1000, daysOld: 70 });
    const user = await ledger.signUp();
    assert.deepStrictEqual((await user.post('/api/listings', { ticker: 'owner/missing' })).status, 404);
    assert.deepStrictEqual((await user.post('/api/listings', { ticker: 'Owner/New' })).body, { ticker: 'Owner/New', listedOn: 'yours' });
    assert.deepStrictEqual(await listing('Owner/New'), {
        ticker: 'Owner/New', price: '7.37', stars: 1000, active: true, id: 'R_new', prices: ['7.37'],
    });
    const { rows: [counts] } = await ledger.db.query('SELECT stars_day_ago, stars_week_ago FROM repositories');
    assert.deepStrictEqual(counts, { stars_day_ago: 986, stars_week_ago: 900 });
});

test('adding a renamed repo by its new name finds the listing it already has', async () => {
    await ledger.addRepo('owner/old-name', { source: 'user', nodeId: 'R_repo' });
    ledger.onGitHub('owner/new-name', { nodeId: 'R_repo', oldNames: ['owner/old-name'] });
    const user = await ledger.signUp();
    assert.deepStrictEqual((await user.post('/api/listings', { ticker: 'owner/new-name' })).body, { ticker: 'owner/old-name', listedOn: 'yours' });
});

test("a listing can't be moved to a bigger repo that took its name", async () => {
    // small was listed as owner/name and renamed, then big was renamed to owner/name
    await ledger.addRepo('owner/name', { price: 5, stars: 0, source: 'user', nodeId: 'R_small' });
    await ledger.priceRepo('owner/name');
    ledger.onGitHub('owner/small', { nodeId: 'R_small' });
    ledger.onGitHub('owner/name', { nodeId: 'R_big', stars: 100000, oldNames: ['owner/big'] });
    const before = await listing('owner/name');
    const user = await ledger.signUp();

    // big's old name leads to a name that belongs to small's listing
    assert.deepStrictEqual(await user.post('/api/listings', { ticker: 'owner/big' }).then(({ status, body }) => ({ status, body })), {
        status: 409, body: { error: 'owner/name is already listed for a different repository that had the name first.' },
    });

    // the worker has taken the listing down. adding it again doesn't bring it back or reprice it
    await user.buy('owner/name', 10, 5);
    await ledger.db.query("UPDATE repositories SET is_active = FALSE WHERE ticker = 'owner/name'");
    await user.post('/api/listings', { ticker: 'owner/name' });
    assert.deepStrictEqual(await listing('owner/name'), { ...before, active: false });
    assert.deepStrictEqual((await user.get('/api/listings/mine')).body.listings, []);
    assert.strictEqual((await user.buy('owner/name', 1, 5)).status, 404);

    // whoever holds it can sell at the last price it had, and small can be listed under its new name
    assert.strictEqual((await user.sell('owner/name', 10, 5)).body.total, 50);
    assert.strictEqual(await user.cash(), '100000.00');
    assert.deepStrictEqual((await user.post('/api/listings', { ticker: 'owner/small' })).body, { ticker: 'owner/small', listedOn: 'yours' });
});

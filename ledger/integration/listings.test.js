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
        ticker: 'owner/aged', current_price: '12.50', description: null, category: 'More repos',
        raw_stars: 99000, sparkline: [11, 12.5],
    });
});

test('a repo someone added shows on their own listings, and on yours once you buy it', async () => {
    await ledger.addRepo('owner/added', { price: 10, source: 'user', category: 'Go' });
    const [adder, buyer] = [await ledger.signUp({ cash: 100 }), await ledger.signUp({ cash: 100 })];
    const mine = async (user) => (await user.get('/api/listings/mine')).body.listings.map((r) => r.ticker);

    assert.deepStrictEqual((await adder.post('/api/listings', { ticker: 'owner/added' })).body, { ticker: 'owner/added', listedOn: 'yours' });
    assert.deepStrictEqual([await mine(adder), await mine(buyer)], [['owner/added'], []]);
    await buyer.buy('owner/added', 1, 10);
    assert.deepStrictEqual(await mine(buyer), ['owner/added']);
});

test('adding a repo that is already on the main listings points at it', async () => {
    await ledger.addRepo('Owner/Main');
    const user = await ledger.signUp();
    assert.deepStrictEqual((await user.post('/api/listings', { ticker: 'owner/main' })).body, { ticker: 'Owner/Main', listedOn: 'main' });
    assert.deepStrictEqual((await user.get('/api/listings/mine')).body.listings, []);
});

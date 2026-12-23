// tests for what a demo account opens with. plain node, exits non-zero on failure

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const demo = require('./demo');
const { buyLimit } = require('./limits');

let failures = 0;
function check(name, fn) {
    try { fn(); console.log(`ok    ${name}`); }
    catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

check('a demo is offered only when supabase takes anonymous sign-ins and sign-ups', () => {
    assert.strictEqual(demo.isOffered({ external: { anonymous_users: true }, disable_signup: false }), true);
    assert.strictEqual(demo.isOffered({ external: { anonymous_users: false }, disable_signup: false }), false);
    assert.strictEqual(demo.isOffered({ external: { anonymous_users: true }, disable_signup: true }), false);
    for (const settings of [null, {}, { external: {} }]) assert.strictEqual(demo.isOffered(settings), false);
});

check('it opens with the largest repo of each category, up to four', () => {
    const board = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((name) => [name, [
        { ticker: `${name}/first`, raw_stars: 50000 }, { ticker: `${name}/second`, raw_stars: 40000 },
    ]]));
    assert.deepStrictEqual(demo.startingListings(board), ['a/first', 'b/first', 'c/first', 'd/first']);
    board.a[0].raw_stars = 4999;
    assert.deepStrictEqual(demo.startingListings(board), ['b/first', 'c/first', 'd/first', 'e/first']);
    assert.deepStrictEqual(demo.startingListings({}), []);
});

check('it spends up to $10,000 on each and leaves half the buying limit', () => {
    assert.strictEqual(demo.startingShares({ price: 1352.91, stars: 200329 }), 7);
    assert.strictEqual(demo.startingShares({ price: 100, stars: 20000 }), 20);
    assert.strictEqual(demo.startingShares({ price: 10001, stars: 200000 }), 0);
    for (const stars of [5000, 12345, 41171, 508539]) {
        const cost = demo.startingShares({ price: 7.77, stars }) * 7.77;
        assert.ok(cost <= demo.START_SPEND && cost <= buyLimit(stars) / 2, `${stars} stars`);
    }
});

// the site's copy has its own copy of the numbers
(async () => {
    const frontend = await import(
        pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'lib', 'demo.ts')).href
    );
    check('the numbers in the frontend copy match the ledger', () => {
        assert.strictEqual(frontend.DEMO_DAYS, demo.DEMO_DAYS);
        assert.strictEqual(frontend.DEMO_LISTINGS, demo.START_LISTINGS);
        assert.strictEqual(frontend.DEMO_ADDED, demo.MAX_LISTINGS);
    });

    if (failures) {
        console.error(`\n${failures} test(s) FAILED`);
        process.exit(1);
    }
    console.log('\nAll demo account tests pass.');
})();

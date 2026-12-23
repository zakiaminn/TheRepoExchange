// tests for the buying limit. plain node, exits non-zero on failure

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const limits = require('./limits');
const { computePrice } = require('./pricing');

const { buyLimit, quote, checkBuy } = limits;

let failures = 0;
function check(name, fn) {
    try { fn(); console.log(`ok    ${name}`); }
    catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

check('a small repo has the shared limit and a larger one $0.20 per star', () => {
    for (const stars of [0, 1, 4999, null, undefined, NaN]) assert.strictEqual(buyLimit(stars), 200);
    assert.strictEqual(buyLimit(5000), 1000);
    assert.strictEqual(buyLimit(10003), 2000.6);
    assert.strictEqual(buyLimit(251606), 50321.2);
});

check('the larger of what you hold and what you bought this week counts', () => {
    assert.strictEqual(quote({ stars: 0, held: 150, bought: 20 }).left, 50);
    assert.strictEqual(quote({ stars: 0, held: 20, bought: 150.01 }).left, 49.99);
    assert.strictEqual(quote({ stars: 0, held: 500, bought: 0 }).left, 0);
});

check('an order can use the whole limit but not a cent more', () => {
    const order = { ticker: 'owner/repo', stars: 5003, held: 0.1, bought: 0.2 };
    assert.deepStrictEqual(checkBuy({ ...order, cost: 1000.4 }), { ok: true });
    assert.strictEqual(checkBuy({ ...order, cost: 1000.41 }).ok, false);
});

check('a refused order names the limit it hit', () => {
    const large = { ticker: 'owner/repo', stars: 10000, cost: 600 };
    assert.strictEqual(checkBuy({ ...large, held: 1500, bought: 0 }).error,
        'The holding limit for owner/repo is $2,000.00 ($0.20 per star). You hold $1,500.00 at cost, so an order can be up to $500.00.');
    assert.strictEqual(checkBuy({ ...large, held: 0, bought: 1500 }).error,
        "The 7-day buying limit for owner/repo is $2,000.00 ($0.20 per star). You've bought $1,500.00 in the last 7 days, so an order can be up to $500.00.");
    assert.strictEqual(checkBuy({ ...large, stars: 10, held: 0, bought: 0 }).error,
        'Repositories under 5,000 stars share one $200.00 limit, so an order can be up to $200.00.');
    assert.strictEqual(checkBuy({ ...large, cost: 2000.01, held: 0, bought: 0 }).error,
        'The limit for owner/repo is $2,000.00 ($0.20 per star), so an order can be up to $2,000.00.');
});

// buying at the limit with 20 issues open, then selling with them closed and 50 prs open.
// this fails if a new pricing formula lets that move prices too far for the limits
check('closing 20 issues and opening 50 prs earns under $1,000 at any size', () => {
    for (const stars of [0, 100, 1000, 4999, 5000, 7500, 10000, 20000, 50000, 100000, 250000, 500000]) {
        const low = computePrice({ stars, openIssues: 20, openPrs: 0 });
        const high = computePrice({ stars, openIssues: 0, openPrs: 50 });
        const earned = buyLimit(stars) * (high / low - 1);
        assert.ok(earned < 1000, `$${earned.toFixed(2)} at ${stars} stars`);
    }
});

// the site's copy has its own copy of the numbers
(async () => {
    const frontend = await import(
        pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'lib', 'limits.ts')).href
    );
    check('the numbers in the frontend copy match the ledger', () => {
        for (const name of ['SMALL_REPO_STARS', 'SMALL_REPO_LIMIT', 'LIMIT_PER_STAR', 'LIMIT_DAYS']) {
            assert.strictEqual(frontend[name], limits[name], name);
        }
    });

    if (failures) {
        console.error(`\n${failures} test(s) FAILED`);
        process.exit(1);
    }
    console.log('\nAll buying limit tests pass.');
})();

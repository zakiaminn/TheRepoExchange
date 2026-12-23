// tests for the portfolio totals. plain node, exits non-zero on failure

const assert = require('assert');
const { totals } = require('./account');

let failures = 0;
function check(name, fn) {
    try { fn(); console.log(`ok    ${name}`); }
    catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

const cents = (n) => Math.round(n * 100);
const parts = (t) => cents(t.heldProfit) + cents(t.salesProfit) + cents(t.settledProfit) + cents(t.formulaChange);

const fresh = {
    cash: '100000.00', startingCash: '100000.00', positions: '0', costBasis: '0',
    openStakes: '0', salesProfit: '0', saleCount: 0, settledProfit: '0',
};
const NOTHING = { heldProfit: 0, salesProfit: 0, settledProfit: 0, formulaChange: 0 };

check('a new account is worth what it started with', () => {
    assert.deepStrictEqual(totals(fresh), { netAssetValue: 100000, change: 0, ...NOTHING });
});
check('buying at the current price and opening a call change nothing', () => {
    const t = totals({ ...fresh, cash: '88999.50', positions: '1000.50', costBasis: '1000.50', openStakes: '10000.00' });
    assert.deepStrictEqual(t, { netAssetValue: 100000, change: 0, ...NOTHING });
});
check('each kind of gain or loss lands in its own part', () => {
    // 200.00 up on shares held, 35.10 down on sales, 50.00 up on calls
    const t = totals({
        ...fresh, cash: '98014.90', positions: '2200.00', costBasis: '2000.00',
        salesProfit: '-35.10', saleCount: 2, settledProfit: '50.00',
    });
    assert.deepStrictEqual(t, {
        netAssetValue: 100214.9, change: 214.9,
        heldProfit: 200, salesProfit: -35.1, settledProfit: 50, formulaChange: 0,
    });
});
check('an account that started with another amount is measured from that', () => {
    const t = totals({ ...fresh, startingCash: '10000.00', cash: '10250.00', salesProfit: '250', saleCount: 1 });
    assert.deepStrictEqual([t.change, t.salesProfit, t.formulaChange], [250, 250, 0]);
});
check("a formula change that halved a holding shows as its own part, not as the holding's loss", () => {
    // 10 shares bought at 100, scaled to 50 with the price
    const t = totals({ ...fresh, cash: '99000.00', positions: '500.00', costBasis: '500.00' });
    assert.deepStrictEqual([t.change, t.heldProfit, t.formulaChange], [-500, 0, -500]);
});
check('a cent left over from rounding goes to the sales', () => {
    // 3 shares cost 10.00. one sold for 5.005 at cost would leave half a cent on each side
    const t = totals({ ...fresh, cash: '99995.01', positions: '6.68', costBasis: '6.665', salesProfit: '1.675', saleCount: 1 });
    assert.strictEqual(t.formulaChange, 0);
    assert.strictEqual(parts(t), cents(t.change));
});
check('the parts add up for large and small amounts', () => {
    let seed = 7;
    const random = (max) => { seed = (seed * 48271) % 2147483647; return (seed / 2147483647) * max; };
    for (let i = 0; i < 5000; i++) {
        const size = 10 ** (i % 9);
        const t = totals({
            cash: random(size).toFixed(2), startingCash: random(size).toFixed(2), positions: random(size).toFixed(2),
            costBasis: String(random(size)), openStakes: random(size).toFixed(2),
            salesProfit: String(random(size) - size / 2), saleCount: i % 3, settledProfit: (random(size) - size / 2).toFixed(2),
        });
        assert.strictEqual(parts(t), cents(t.change));
    }
});

if (failures) {
    console.error(`\n${failures} test(s) FAILED`);
    process.exit(1);
}
console.log('\nAll account total tests pass.');

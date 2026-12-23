// an account's totals for the portfolio page. everything is added up in whole cents, so the
// parts sum to the total exactly. no db, no network

const cents = (n) => Math.round(Number(n) * 100);

// splits an account's value into cash, positions and open calls, and its change since it opened
// into shares held, shares sold, settled calls, and what's left. amounts are in dollars.
// `salesProfit` is what sales brought in less what those shares cost, over the sales with a cost
// on record. `settledProfit` is payouts less stakes.
//
// what's left is `formulaChange`. when the pricing formula changes, entry prices are scaled to
// the new prices, so the change in value shows up in no holding and no sale. sales without a
// cost on record end up in it too
function totals({ cash, startingCash, positions, costBasis, openStakes, salesProfit, saleCount, settledProfit }) {
    const value = cents(cash) + cents(positions) + cents(openStakes);
    const change = value - cents(startingCash);
    const held = cents(positions) - cents(costBasis);
    const settled = cents(settledProfit);
    let sold = cents(salesProfit);
    let rest = change - held - sold - settled;

    // the cost of a sale isn't always whole cents, so rounding can leave one over
    if (saleCount > 0 && Math.abs(rest) === 1) {
        sold += rest;
        rest = 0;
    }
    return {
        netAssetValue: value / 100,
        change: change / 100,
        heldProfit: held / 100,
        salesProfit: sold / 100,
        settledProfit: settled / 100,
        formulaChange: rest / 100,
    };
}

module.exports = { totals };

// opening calls and settling them through the ledger's routes

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

const NONE = { won: 0, lost: 0, void: 0, waiting: 0, failed: 0 };

// lists a repo that can take calls: a day of star readings, the latest one from just now.
// its star count is flat, so the lowest target is 10 stars above it
async function addCallable(ticker, stars = 5000) {
    await ledger.addRepo(ticker, { stars });
    await ledger.priceRepo(ticker);
    await ledger.db.query("UPDATE price_history SET created_at = created_at - interval '25 hours' WHERE ticker = $1", [ticker]);
    await ledger.priceRepo(ticker);
}

// opens a two day call and moves time on to an hour after its deadline
async function openAndExpire(user, ticker, { target = 5100, stake = 50 } = {}) {
    const res = await user.openCall(ticker, { target, stake, hours: 48 });
    assert.strictEqual(res.status, 200, res.body.error);
    await ledger.elapse(49);
}

async function refused(user, ticker, call, message) {
    const before = [await user.cash(), await user.calls()];
    const res = await user.openCall(ticker, call);
    assert.deepStrictEqual([res.status, res.body.error], [400, message]);
    assert.deepStrictEqual([await user.cash(), await user.calls()], before);
}

test('opening a call takes the stake', async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 1000 });
    const res = await user.openCall('owner/repo', { target: 5010, stake: 250.5 });
    assert.deepStrictEqual([res.status, res.body.success], [200, true]);
    assert.strictEqual(await user.cash(), '749.50');

    const [call, ...rest] = await user.calls();
    assert.deepStrictEqual(rest, []);
    assert.deepStrictEqual(
        [call.ticker, call.status, call.stake, call.target_stars, call.opening_stars, call.payout],
        ['owner/repo', 'open', '250.50', '5010', '5000', null]
    );
});

test('a call is refused below the lowest target, over the stake limits, or without the cash for it', async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 20000 });
    const quote = (await user.get('/api/calls/quote/owner/repo')).body;
    assert.deepStrictEqual([quote.eligible, quote.currentStars, quote.velocityPerDay], [true, 5000, 0]);

    await refused(user, 'owner/repo', { target: 5009, stake: 10 },
        'Target must be at least 5,010 stars for that deadline.');
    await refused(user, 'owner/repo', { target: 5100, stake: 10001 }, 'Stake must be between $1.00 and $10,000.00.');
    await refused(user, 'owner/repo', { target: 5100, stake: 10, hours: 23 }, 'Deadline must be at least 24 hours away.');

    const poor = await ledger.signUp({ cash: 9 });
    await refused(poor, 'owner/repo', { target: 5100, stake: 10 }, 'Insufficient purchasing power.');
});

test("the lowest target follows the repo's pace and the length of the call", async () => {
    await ledger.addRepo('owner/fast', { stars: 49000 });
    await ledger.priceRepo('owner/fast');
    await ledger.elapse(48);
    await ledger.priceRepo('owner/fast', { stars: 50000 });
    const user = await ledger.signUp({ cash: 1000 });
    const quote = (await user.get('/api/calls/quote/owner/fast')).body;
    assert.strictEqual(Math.round(quote.velocityPerDay), 500);

    // 500 a day projects to 990 stars in 2 days and 13,118 in 30, slowed down, and the call needs
    // 90.4% and 96.7% of that
    await refused(user, 'owner/fast', { target: 50800, stake: 10 },
        'Target must be at least 50,896 stars for that deadline.');
    assert.strictEqual((await user.openCall('owner/fast', { target: 50896, stake: 10 })).status, 200);
    await refused(user, 'owner/fast', { target: 50896, stake: 10, hours: 30 * 24 },
        'Target must be at least 62,681 stars for that deadline.');
});

test('a call opened under an earlier rule keeps its target', async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 100 });
    await openAndExpire(user, 'owner/repo', { target: 5100 });
    await ledger.db.query('UPDATE calls SET target_stars = 5001');
    await ledger.priceRepo('owner/repo', { stars: 5001 });
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: 1 });
});

test('calls only open on active main listings with a recent star count', async () => {
    const user = await ledger.signUp({ cash: 1000 });
    const call = { target: 9000, stake: 10 };
    const notMain = 'Calls are only open on the main listings, not on repositories you added.';

    await addCallable('owner/added');
    await ledger.db.query("UPDATE repositories SET source = 'user' WHERE ticker = 'owner/added'");
    await refused(user, 'owner/added', call, notMain);

    await addCallable('owner/hidden');
    await ledger.db.query("UPDATE repositories SET is_active = false WHERE ticker = 'owner/hidden'");
    await refused(user, 'owner/hidden', call, notMain);

    await ledger.addRepo('owner/new');
    await ledger.priceRepo('owner/new');
    await refused(user, 'owner/new', call, 'Calls open on a repository once it has a day of star history.');

    await addCallable('owner/stale');
    await ledger.elapse(3);
    await refused(user, 'owner/stale', call, 'The star count is more than two hours old. Try again after the next update.');
});

test("simultaneous calls can't go over the stake limit or the balance", async () => {
    await addCallable('owner/repo');
    const capped = await ledger.signUp({ cash: 50000 });
    const four = await ledger.atOnce(capped, Array(4).fill(() => capped.openCall('owner/repo', { target: 5100, stake: 4000 })));
    assert.deepStrictEqual(four.map((r) => r.status).sort(), [200, 200, 400, 400]);
    assert.strictEqual(await capped.cash(), '42000.00');

    const short = await ledger.signUp({ cash: 100 });
    const mixed = await ledger.atOnce(short, [
        () => short.openCall('owner/repo', { target: 5100, stake: 60 }),
        () => short.openCall('owner/repo', { target: 5100, stake: 60 }),
        () => short.buy('owner/repo', 6, 10),
    ]);
    assert.deepStrictEqual(mixed.map((r) => r.status).sort(), [200, 400, 400]);
    assert.strictEqual(await short.cash(), '40.00');
});

test('a won call pays twice the stake, a lost one pays nothing, and neither settles again', async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 1000 });
    await user.openCall('owner/repo', { target: 5100, stake: 33.33 });
    await openAndExpire(user, 'owner/repo', { target: 5101, stake: 50 });
    assert.strictEqual(await user.cash(), '916.67');

    await ledger.priceRepo('owner/repo', { stars: 5100 });
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: 1, lost: 1 });
    assert.strictEqual(await user.cash(), '983.33');
    const settled = (await user.calls()).map((c) => [c.status, c.target_stars, c.resolved_stars, c.payout]);
    assert.deepStrictEqual(settled.sort(), [['lost', '5101', '5100', '0.00'], ['won', '5100', '5100', '66.66']]);

    assert.deepStrictEqual(await ledger.settle(), NONE);
    assert.strictEqual(await user.cash(), '983.33');
});

test("a call that isn't due yet is left alone", async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 100 });
    await user.openCall('owner/repo', { target: 5100, stake: 50, hours: 48 });
    await ledger.elapse(47);
    await ledger.priceRepo('owner/repo', { stars: 9000 });
    assert.deepStrictEqual(await ledger.settle(), NONE);
    assert.strictEqual((await user.calls())[0].status, 'open');
});

test('a call is judged on the first star count after its deadline', async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 100 });
    await user.openCall('owner/repo', { target: 5100, stake: 50, hours: 48 });
    await ledger.elapse(47.5);
    await ledger.priceRepo('owner/repo', { stars: 5200 });
    await ledger.elapse(1);
    await ledger.priceRepo('owner/repo', { stars: 5099 });
    await ledger.elapse(1);
    await ledger.priceRepo('owner/repo', { stars: 5300 });
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, lost: 1 });
    assert.strictEqual((await user.calls())[0].resolved_stars, '5099');
});

test("a settlement that overlaps another skips the calls it's working on", async () => {
    await addCallable('owner/repo');
    const user = await ledger.signUp({ cash: 100 });
    await openAndExpire(user, 'owner/repo');
    await ledger.priceRepo('owner/repo', { stars: 5200 });

    // the first run gets as far as paying out and waits there for the account's row
    const unlock = await ledger.lockAccount(user);
    const first = ledger.settle();
    let second;
    try {
        await ledger.waiting(1);
        second = await ledger.settle();
    } finally {
        await unlock();
    }
    assert.deepStrictEqual(second, NONE);
    assert.deepStrictEqual(await first, { ...NONE, won: 1 });
    assert.strictEqual(await user.cash(), '150.00');
});

test("settlements started together can't pay twice", async () => {
    await addCallable('owner/repo');
    const users = await Promise.all(Array.from({ length: 10 }, () => ledger.signUp({ cash: 100 })));
    await Promise.all(users.map((u) => u.openCall('owner/repo', { target: 5100, stake: 50 })));
    await ledger.elapse(49);
    await ledger.priceRepo('owner/repo', { stars: 5200 });

    const tallies = await Promise.all(Array.from({ length: 6 }, () => ledger.settle()));
    assert.strictEqual(tallies.reduce((sum, t) => sum + t.won, 0), 10);
    assert.deepStrictEqual(await Promise.all(users.map((u) => u.cash())), Array(10).fill('150.00'));
});

test('settlement waits while pricing is down, then for a reading of the repo itself', async () => {
    await addCallable('owner/repo');
    await addCallable('owner/other');
    const user = await ledger.signUp({ cash: 100 });
    await openAndExpire(user, 'owner/repo');

    await ledger.elapse(30 * 24);
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, waiting: 1 });

    await ledger.priceRepo('owner/other');
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, waiting: 1 });
    assert.strictEqual(await user.cash(), '50.00');

    await ledger.priceRepo('owner/repo', { stars: 5200 });
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: 1 });
    assert.strictEqual(await user.cash(), '150.00');
});

test("an outage after a deadline doesn't count towards the six hours", async () => {
    for (const ticker of ['owner/first', 'owner/second', 'owner/repo']) await addCallable(ticker);
    const user = await ledger.signUp({ cash: 100 });
    await openAndExpire(user, 'owner/repo');

    // the worker prices one listing, stops for nine hours, then starts again from the first one
    await ledger.priceRepo('owner/first');
    await ledger.elapse(9);
    await ledger.priceRepo('owner/first');
    await ledger.priceRepo('owner/second');
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, waiting: 1 });
    assert.strictEqual((await user.calls())[0].status, 'open');

    await ledger.priceRepo('owner/repo', { stars: 5200 });
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: 1 });
    assert.strictEqual((await user.calls())[0].resolved_stars, '5200');
});

test("passes that stop early don't count towards the six hours either", async () => {
    for (const ticker of ['owner/first', 'owner/second', 'owner/repo']) await addCallable(ticker);
    const user = await ledger.signUp({ cash: 100 });
    await openAndExpire(user, 'owner/repo');
    for (let hour = 0; hour < 10; hour++) {
        await ledger.priceRepo('owner/first');
        await ledger.elapse(1);
    }
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, waiting: 1 });
});

test('a hidden repo is judged on its last count, only after six hours of pricing', async () => {
    await addCallable('owner/hidden');
    await addCallable('owner/other');
    const user = await ledger.signUp({ cash: 100 });
    await user.openCall('owner/hidden', { target: 5100, stake: 50, hours: 48 });
    await ledger.elapse(47);
    await ledger.priceRepo('owner/hidden', { stars: 5099 });
    await ledger.db.query("UPDATE repositories SET is_active = false WHERE ticker = 'owner/hidden'");
    await ledger.elapse(2);

    for (let hour = 0; hour < 6; hour++) {
        assert.deepStrictEqual(await ledger.settle(), { ...NONE, waiting: 1 }, `${hour} hours of pricing`);
        await ledger.elapse(1);
        await ledger.priceRepo('owner/other');
    }
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, lost: 1 });
    const [call] = await user.calls();
    assert.deepStrictEqual([call.status, call.resolved_stars, call.payout], ['lost', '5099', '0.00']);
    assert.strictEqual(await user.cash(), '50.00');
});

test('a call on a repo with no star data left is voided and refunded', async () => {
    await addCallable('owner/gone');
    await addCallable('owner/other');
    const user = await ledger.signUp({ cash: 100 });
    await openAndExpire(user, 'owner/gone');
    await ledger.db.query("DELETE FROM repositories WHERE ticker = 'owner/gone'");
    await ledger.db.query("DELETE FROM price_history WHERE ticker = 'owner/gone'");

    for (let hour = 0; hour < 6; hour++) {
        await ledger.priceRepo('owner/other');
        await ledger.elapse(1);
    }
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, void: 1 });
    assert.strictEqual(await user.cash(), '100.00');
});

// settling many calls at once: how much the ledger sends, calls that can't be written, overlapping
// runs, and connections that are lost. what a call is judged on is in calls.test.js

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger({ proxied: true });

const NONE = { won: 0, lost: 0, void: 0, waiting: 0, failed: 0 };
const BATCH = 500; // the most calls one run settles

const rows = async (sql, params) => (await ledger.db.query(sql, params)).rows;
const add = (tallies) => tallies.reduce((sum, t) => Object.fromEntries(Object.keys(sum).map((k) => [k, sum[k] + t[k]])));

// signs up `count` people with $1,000 each, and returns their ids in order
async function addPeople(count) {
    await rows('INSERT INTO auth.users (id) SELECT gen_random_uuid() FROM generate_series(1, $1)', [count]);
    await rows('UPDATE users SET cash_balance = 1000');
    return (await rows('SELECT id FROM users ORDER BY id')).map((user) => user.id);
}

// adds `count` calls that are due, shared out among `people`. the stakes are odd amounts, and the
// target is 5,000 stars on every second one and 6,000 on the others. `deadline` is sql, for call i
const addDueCalls = (people, count, { ticker = 'owner/repo', deadline = "now() - interval '1 hour' - i * interval '1 second'" } = {}) => rows(
    `INSERT INTO calls (user_id, ticker, target_stars, stake, deadline)
     SELECT ($1::uuid[])[i % $2 + 1], $4, 5000 + (i % 2) * 1000, 1 + i * 0.37, ${deadline}
     FROM generate_series(1, $3::int) AS i`,
    [people, people.length, count, ticker]
);

// asserts that everyone has the $1,000 they started with, plus the payouts of the calls they won,
// and what they sold, bought and staked in the app since
async function assertPaidOnce() {
    const wrong = await rows(`
        SELECT * FROM (
            SELECT u.id, u.cash_balance, 1000
                + COALESCE((SELECT sum(stake * 2) FROM calls WHERE user_id = u.id AND status = 'won'), 0)
                - COALESCE((SELECT sum(stake) FROM calls WHERE user_id = u.id AND opening_stars IS NOT NULL), 0)
                + COALESCE((SELECT sum(CASE action WHEN 'SELL' THEN 1 ELSE -1 END * shares * execution_price)
                            FROM transactions WHERE user_id = u.id), 0) AS expected
            FROM users u
        ) balances WHERE cash_balance <> expected`);
    assert.deepStrictEqual(wrong, []);
}

// settles, and returns the counts, the sql, and how many statements it was. one without
// parameters is a single message (Q), and one with parameters ends with a message of its own (S)
async function countStatements() {
    ledger.proxy.sent = '';
    const tally = await ledger.settle();
    const { sent } = ledger.proxy;
    return { tally, sent, statements: sent.match(/Q\0[^]{3}|S\0\0\0\x04/g).length };
}

test('500 calls settle in as many statements as one, and everyone gets the sum of their payouts', async () => {
    await ledger.addRepo('owner/repo');
    await ledger.priceRepo('owner/repo', { stars: 5000 });
    const people = await addPeople(121);

    await addDueCalls(people, 1);
    const one = await countStatements();
    assert.deepStrictEqual(one.tally, { ...NONE, lost: 1 });

    await addDueCalls(people, BATCH);
    const many = await countStatements();
    assert.deepStrictEqual(many.tally, { ...NONE, won: 250, lost: 250 });
    assert.deepStrictEqual([many.statements, one.statements], [6, 6]);

    await assertPaidOnce();
    assert.deepStrictEqual(await rows(
        `SELECT status, target_stars, resolved_stars, sum(payout) = sum(stake) * 2 AS doubled, count(resolved_at)::int AS resolved
         FROM calls GROUP BY 1, 2, 3 ORDER BY 1`
    ), [
        { status: 'lost', target_stars: '6000', resolved_stars: '5000', doubled: false, resolved: 251 },
        { status: 'won', target_stars: '5000', resolved_stars: '5000', doubled: true, resolved: 250 },
    ]);
});

test('the hours of pricing are looked up once for all the calls without a later reading, and only for those', async () => {
    await ledger.addRepo('owner/repo');
    await ledger.addRepo('owner/hidden', { stars: 5000, active: false });
    const people = await addPeople(121);
    const lookups = ({ sent }) => sent.split("date_trunc('hour'").length - 1;

    // six passes, half past each hour. the deadlines are a second apart, and only the first 250 are
    // early enough for all six to count. the last of those is the moment of the first pass
    const FIRST_PASS = "date_trunc('hour', now()) - interval '7.5 hours'";
    await rows(`INSERT INTO price_history (ticker, price, stars, created_at)
                SELECT 'owner/repo', 10, 5000, ${FIRST_PASS} + h * interval '1 hour' FROM generate_series(0, 5) AS h`);
    const deadline = `${FIRST_PASS} + (i - 250) * interval '1 second'`;

    await addDueCalls(people, BATCH, { deadline });
    const read = await countStatements();
    assert.deepStrictEqual([read.tally, lookups(read), read.statements], [{ ...NONE, won: 250, lost: 250 }, 0, 6]);

    await addDueCalls(people, BATCH, { deadline, ticker: 'owner/hidden' });
    const hidden = await countStatements();
    assert.deepStrictEqual([hidden.tally, lookups(hidden), hidden.statements],
        [{ ...NONE, won: 125, lost: 125, waiting: 250 }, 1, 7]);
    const [open] = await rows(`SELECT count(*)::int AS n, min(deadline) > ${FIRST_PASS} AS later FROM calls WHERE status = 'open'`);
    assert.deepStrictEqual(open, { n: 250, later: true });
    await assertPaidOnce();
});

test("calls that can't be written fail alone, in as many statements as when all of them can", async () => {
    await ledger.addRepo('owner/repo');
    await ledger.priceRepo('owner/repo', { stars: 5000 });
    const people = await addPeople(121);
    await addDueCalls(people, BATCH);

    // three accounts are so full that a payout doesn't fit
    const full = people.slice(50, 53);
    await rows('UPDATE users SET cash_balance = 9999999999999.99 WHERE id = ANY($1)', [full]);
    const [{ failed }] = await rows('SELECT count(*)::int AS failed FROM calls WHERE user_id = ANY($1) AND target_stars = 5000', [full]);
    assert.ok(failed >= 3);

    const run = await countStatements();
    assert.deepStrictEqual([run.tally, run.statements], [{ ...NONE, won: 250 - failed, lost: 250, failed }, 6]);
    assert.deepStrictEqual(
        await rows("SELECT count(*)::int AS n, count(payout)::int AS paid FROM calls WHERE status = 'open'"), [{ n: failed, paid: 0 }]
    );

    await rows('UPDATE users SET cash_balance = 1000 WHERE id = ANY($1)', [full]);
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: failed });
    await assertPaidOnce();
});

test("an account that stays locked doesn't hold up the others", async () => {
    await ledger.addRepo('owner/repo');
    await ledger.priceRepo('owner/repo', { stars: 5000 });
    const people = await addPeople(121);
    await addDueCalls(people, BATCH);
    const [{ failed }] = await rows('SELECT count(*)::int AS failed FROM calls WHERE user_id = $1 AND target_stars = 5000', [people[60]]);

    const unlock = await ledger.lockAccount({ id: people[60] });
    try {
        assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: 250 - failed, lost: 250, failed });
    } finally { await unlock(); }
    assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: failed });
    await assertPaidOnce();
});

test("paying an account doesn't wait for its sign-in row, which its removal locks first", async () => {
    await ledger.addRepo('owner/repo');
    await ledger.priceRepo('owner/repo', { stars: 5000 });
    const people = await addPeople(1);
    await addDueCalls(people, 10);

    const removal = await ledger.db.connect();
    try {
        await removal.query('BEGIN');
        await removal.query('SELECT 1 FROM auth.users WHERE id = $1 FOR UPDATE', people);
        assert.deepStrictEqual(await ledger.settle(), { ...NONE, won: 5, lost: 5 });
    } finally {
        await removal.query('ROLLBACK');
        removal.release();
    }
    await assertPaidOnce();
});

test('large runs that overlap with each other, trades and new calls settle every call once', async () => {
    await ledger.addRepo('owner/repo');
    await ledger.priceRepo('owner/repo', { stars: 5000 });
    await ledger.elapse(25);
    await ledger.priceRepo('owner/repo');
    const signedUp = await Promise.all(Array.from({ length: 7 }, () => ledger.signUp()));
    const [last, ...traders] = signedUp.sort((a, b) => (a.id < b.id ? 1 : -1));
    const people = await addPeople(54);
    for (const trader of traders) assert.strictEqual((await trader.buy('owner/repo', 3, 10)).status, 200);
    await addDueCalls(people, 1200);

    // the first run waits for an account that comes after the traders' in the order of locking, so
    // it has locked theirs by the time the rest arrives
    const unlock = await ledger.lockAccount(last);
    let runs, orders;
    try {
        runs = [ledger.settle()];
        await ledger.waiting(1);
        runs.push(ledger.settle(), ledger.settle());
        orders = traders.map((trader, i) => [
            () => trader.buy('owner/repo', 2, 10), () => trader.sell('owner/repo', 1, 10),
            () => trader.openCall('owner/repo', { target: 5100, stake: 12.34 }),
        ][i % 3]());
        await ledger.waiting(9);
    } finally { await unlock(); }

    assert.deepStrictEqual((await Promise.all(orders)).map((res) => res.status), Array(6).fill(200));
    assert.deepStrictEqual(add(await Promise.all(runs)), { ...NONE, won: 600, lost: 600 });
    await assertPaidOnce();
    assert.deepStrictEqual(await ledger.settle(), NONE);
});

test('a run whose request timed out still finishes, and the one sent again pays nobody twice', async () => {
    await ledger.addRepo('owner/repo');
    await ledger.priceRepo('owner/repo', { stars: 5000 });
    const people = await addPeople(121);
    await addDueCalls(people, BATCH);

    const unlock = await ledger.lockAccount({ id: people[120] });
    try {
        const gaveUp = new AbortController();
        const first = fetch(`${ledger.base}/api/calls/settle`, {
            method: 'POST', headers: { 'x-cron-secret': 'test-cron-secret' }, signal: gaveUp.signal,
        });
        await ledger.waiting(1);
        gaveUp.abort();
        await assert.rejects(first, { name: 'AbortError' });
        assert.deepStrictEqual(await ledger.settle(), NONE);
    } finally { await unlock(); }

    // waits for the first run to let go of the calls
    await rows('SELECT 1 FROM calls FOR UPDATE');
    assert.deepStrictEqual(await rows("SELECT count(*)::int AS n FROM calls WHERE status = 'open'"), [{ n: 0 }]);
    await assertPaidOnce();
    assert.deepStrictEqual(await ledger.settle(), NONE);
});

for (const [answered, when] of [[false, 'before the commit arrives'], [true, 'after the commit, but before the answer']]) {
    test(`nobody is paid twice when the connection is lost ${when}`, async () => {
        await ledger.addRepo('owner/repo');
        await ledger.priceRepo('owner/repo', { stars: 5000 });
        await addDueCalls(await addPeople(121), BATCH);

        ledger.proxy.cutAt('COMMIT', { answered });
        assert.match((await ledger.settle()).error, /internal error/);
        await rows('SELECT 1 FROM calls FOR UPDATE');
        assert.deepStrictEqual(await rows("SELECT count(*)::int AS n FROM calls WHERE status = 'open'"), [{ n: answered ? 0 : BATCH }]);
        assert.deepStrictEqual(await ledger.settle(), answered ? NONE : { ...NONE, won: 250, lost: 250 });
        await assertPaidOnce();
    });
}

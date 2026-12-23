// removing demo accounts. it has to take everything one had, and never touch a full account or a
// demo that was turned into one

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { BATCH, DEMO_DAYS } = require('../demo');

const ledger = useLedger();
const EXPIRED = DEMO_DAYS * 24 + 1;

const rows = async (sql, params) => (await ledger.db.query(sql, params)).rows;
const count = async (table, user) =>
    (await rows(`SELECT count(*)::int AS n FROM ${table} WHERE ${table === 'users' ? 'id' : 'user_id'} = $1`, [user.id]))[0].n;

// how many rows an account has in each table
const footprint = async (user) => ({
    supabase: (await rows('SELECT 1 FROM auth.users WHERE id = $1', [user.id])).length,
    users: await count('users', user),
    portfolios: await count('portfolios', user),
    transactions: await count('transactions', user),
    calls: await count('calls', user),
    user_listings: await count('user_listings', user),
});
const NOTHING = { supabase: 0, users: 0, portfolios: 0, transactions: 0, calls: 0, user_listings: 0 };

async function listBoard() {
    await ledger.addRepo('web/large', { price: 700, stars: 200000 });
    await ledger.addRepo('ml/large', { price: 33.33, stars: 90000 });
}

// an account with a row in every table: a trade, an open call and a repo it added
async function busyAccount(options) {
    const user = await ledger.signUp(options);
    assert.strictEqual((await user.buy('web/large', 2, 700)).status, 200);
    assert.strictEqual((await user.sell('web/large', 1, 700)).status, 200);
    await rows(
        `INSERT INTO calls (user_id, ticker, target_stars, stake, deadline) VALUES ($1, 'web/large', 300000, 50, now() + interval '90 days')`,
        [user.id]
    );
    ledger.onGitHub(`${user.id}/added`, { nodeId: user.id, stars: 10 });
    assert.strictEqual((await user.post('/api/listings', { ticker: `${user.id}/added` })).body.listedOn, 'yours');
    return user;
}

test('a full account gets no first shares, and asking to end it deletes nothing', async () => {
    await listBoard();
    const user = await busyAccount();
    const before = await footprint(user);
    assert.strictEqual((await user.post('/api/demo/start')).status, 403);
    assert.strictEqual((await user.post('/api/demo/end')).status, 403);
    assert.deepStrictEqual(await footprint(user), before);
});

test('ending a demo account deletes everything it had, and only that', async () => {
    await listBoard();
    const [demo, otherDemo, full] = [await busyAccount({ demo: true }), await busyAccount({ demo: true }), await busyAccount()];
    const kept = [await footprint(otherDemo), await footprint(full)];

    assert.strictEqual((await demo.post('/api/demo/end')).status, 200);
    assert.deepStrictEqual(await footprint(demo), NOTHING);
    assert.deepStrictEqual([await footprint(otherDemo), await footprint(full)], kept);
    assert.strictEqual((await demo.buy('web/large', 1, 700)).status, 401);
});

test('clean-up removes demo accounts after their time, and never a full one', async () => {
    await listBoard();
    const [old, full] = [await busyAccount({ demo: true }), await busyAccount()];
    await ledger.elapse(EXPIRED);
    const recent = await busyAccount({ demo: true });
    const kept = [await footprint(recent), await footprint(full)];

    assert.deepStrictEqual(await ledger.removeDemos(), { removed: 1 });
    assert.deepStrictEqual(await footprint(old), NOTHING);
    assert.deepStrictEqual([await footprint(recent), await footprint(full)], kept);
    assert.deepStrictEqual(await ledger.removeDemos(), { removed: 0 });
});

test('a demo account turned into a full one keeps everything, however old it is', async () => {
    await listBoard();
    const user = await busyAccount({ demo: true });
    const [before, cash] = [await footprint(user), await user.cash()];
    await ledger.confirmEmail(user);
    await ledger.elapse(EXPIRED * 10);

    assert.deepStrictEqual(await ledger.removeDemos(), { removed: 0 });
    assert.strictEqual((await user.post('/api/demo/end')).status, 403);
    assert.deepStrictEqual(await footprint(user), before);
    assert.strictEqual(await user.cash(), cash);
    assert.strictEqual((await user.buy('web/large', 1, 700)).status, 200);
});

test('an account being turned into a full one while clean-up runs is kept', async () => {
    await listBoard();
    const user = await busyAccount({ demo: true });
    const before = await footprint(user);
    await ledger.elapse(EXPIRED);

    const supabase = await ledger.db.connect();
    let result;
    try {
        await supabase.query('BEGIN');
        await ledger.confirmEmail(user, supabase);
        result = ledger.removeDemos();
        await ledger.waiting(1);
        await supabase.query('COMMIT');
    } finally {
        supabase.release();
    }
    assert.deepStrictEqual(await result, { removed: 0 });
    assert.deepStrictEqual(await footprint(user), before);
});

test('a confirmation email sent in the last day holds off the clean-up', async () => {
    const user = await ledger.signUp({ demo: true });
    await ledger.elapse(EXPIRED);
    await rows('UPDATE auth.users SET email_change_sent_at = now() WHERE id = $1', [user.id]);
    assert.deepStrictEqual(await ledger.removeDemos(), { removed: 0 });
    await ledger.elapse(25);
    assert.deepStrictEqual(await ledger.removeDemos(), { removed: 1 });
});

test('an order racing the removal leaves no trade behind', async () => {
    await listBoard();
    const demo = await busyAccount({ demo: true });
    const [end, ...orders] = await ledger.atOnce(demo, [
        () => demo.post('/api/demo/end'),
        () => demo.buy('web/large', 1, 700), () => demo.buy('ml/large', 1, 33.33), () => demo.sell('web/large', 1, 700),
    ]);
    assert.strictEqual(end.status, 200);
    for (const order of orders) assert.ok([200, 404].includes(order.status), JSON.stringify(order.body));
    assert.deepStrictEqual(await footprint(demo), NOTHING);
});

test('clean-up takes more than one batch when it has to', async () => {
    await rows(
        `INSERT INTO auth.users (id, is_anonymous, created_at)
         SELECT gen_random_uuid(), true, now() - interval '${EXPIRED} hours' FROM generate_series(1, $1)`,
        [BATCH + 20]
    );
    const full = await ledger.signUp();
    assert.deepStrictEqual(await ledger.removeDemos(), { removed: BATCH + 20 });
    assert.deepStrictEqual(await rows('SELECT id FROM users'), [{ id: full.id }]);
});

test('a repo only demo accounts had is taken down with the last of them', async () => {
    ledger.onGitHub('owner/shared', { nodeId: 'R_shared', stars: 10 });
    ledger.onGitHub('owner/kept', { nodeId: 'R_kept', stars: 10 });
    const [first, second, full] = [await ledger.signUp({ demo: true }), await ledger.signUp({ demo: true }), await ledger.signUp()];
    for (const user of [first, second]) await user.post('/api/listings', { ticker: 'owner/shared' });
    for (const user of [first, full]) await user.post('/api/listings', { ticker: 'owner/kept' });
    const listed = async () => (await rows('SELECT ticker FROM repositories ORDER BY ticker')).map((r) => r.ticker);

    await first.post('/api/demo/end');
    assert.deepStrictEqual(await listed(), ['owner/kept', 'owner/shared']);
    await second.post('/api/demo/end');
    assert.deepStrictEqual(await listed(), ['owner/kept']);
    assert.deepStrictEqual(await rows('SELECT DISTINCT ticker FROM price_history'), [{ ticker: 'owner/kept' }]);
});

test('a main listing stays up when a demo account that traded it is removed', async () => {
    await listBoard();
    const demo = await busyAccount({ demo: true });
    await demo.post('/api/demo/end');
    assert.deepStrictEqual(await rows('SELECT ticker FROM repositories ORDER BY 1'), [{ ticker: 'ml/large' }, { ticker: 'web/large' }]);
});

// opening a demo account: when it's offered, what it opens with, and what it can't do

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { MAX_LISTINGS } = require('../demo');

const ledger = useLedger();

// a board with a listing or two in each category. every test lists the same one, so the
// ledger's cache only has to run out before the first
let cached = false;
async function listBoard() {
    await ledger.addRepo('web/large', { price: 700, stars: 200000, category: 'TypeScript and JavaScript' });
    await ledger.addRepo('web/second', { price: 300, stars: 150000, category: 'TypeScript and JavaScript' });
    await ledger.addRepo('ml/large', { price: 33.33, stars: 90000, category: 'Machine learning' });
    await ledger.addRepo('sys/medium', { price: 40.01, stars: 6000, category: 'Rust and C++' });
    await ledger.addRepo('new/small', { price: 4, stars: 900, category: 'New repos' });
    if (!cached) await ledger.discovery();
    cached = true;
}

test('a demo account opens with only cash when nothing is listed', async () => {
    await ledger.discovery();
    const demo = await ledger.signUp({ demo: true });
    assert.deepStrictEqual((await demo.post('/api/demo/start')).body, { trades: [] });
    assert.strictEqual(await demo.cash(), '100000.00');
});

test('a demo account opens with shares bought at the current prices, within the limits', async () => {
    await listBoard();
    const demo = await ledger.signUp({ demo: true });
    const { status, body } = await demo.post('/api/demo/start');
    assert.strictEqual(status, 200);

    // $10,000 of each or half its limit, whichever is less, and nothing under 5,000 stars
    const expected = [
        { ticker: 'web/large', shares: 14, price: 700, total: 9800 },
        { ticker: 'ml/large', shares: 135, price: 33.33, total: 4499.55 },
        { ticker: 'sys/medium', shares: 7, price: 40.01, total: 280.07 },
    ];
    assert.deepStrictEqual(body.trades.map(({ ticker, shares, price, total }) => ({ ticker, shares, price, total })), expected);
    assert.deepStrictEqual(
        (await demo.trades()).map((t) => [t.ticker, t.action, t.shares, Number(t.execution_price)]).sort(),
        expected.map((t) => [t.ticker, 'BUY', t.shares, t.price]).sort()
    );

    const account = await demo.account();
    assert.strictEqual(account.startingCash, 100000);
    assert.strictEqual(account.cash, 85420.38);
    assert.strictEqual(account.netAssetValue, 100000);
    assert.strictEqual(account.change, 0);
    assert.strictEqual(account.formulaChange, 0);

    for (const { ticker, total } of expected) {
        const limit = (await demo.get(`/api/limits/${ticker}`)).body;
        assert.strictEqual(limit.bought, total);
        assert.ok(limit.left >= limit.limit / 2, ticker);
    }
});

test('the first shares are only bought once, and not after a trade', async () => {
    await listBoard();
    const demo = await ledger.signUp({ demo: true });
    const both = await ledger.atOnce(demo, [() => demo.post('/api/demo/start'), () => demo.post('/api/demo/start')]);
    assert.deepStrictEqual(both.map((res) => res.body.trades.length).sort(), [0, 3]);
    assert.strictEqual((await demo.trades()).length, 3);

    const trader = await ledger.signUp({ demo: true });
    await trader.buy('web/second', 1, 300);
    assert.deepStrictEqual((await trader.post('/api/demo/start')).body, { trades: [] });
    assert.strictEqual(await trader.cash(), '99700.00');
});

test('a demo account can add a few repos and a full one more', async () => {
    const [demo, full] = [await ledger.signUp({ demo: true }), await ledger.signUp()];
    for (let i = 0; i <= MAX_LISTINGS; i++) ledger.onGitHub(`owner/r${i}`, { nodeId: `R_${i}`, stars: 1 });
    for (let i = 0; i < MAX_LISTINGS; i++) {
        assert.strictEqual((await demo.post('/api/listings', { ticker: `owner/r${i}` })).status, 200);
    }
    const refused = await demo.post('/api/listings', { ticker: `owner/r${MAX_LISTINGS}` });
    assert.strictEqual(refused.status, 400);
    assert.match(refused.body.error, /up to 3 added repositories/);
    for (let i = 0; i <= MAX_LISTINGS; i++) {
        assert.strictEqual((await full.post('/api/listings', { ticker: `owner/r${i}` })).status, 200);
    }
});

test('one address can only add ten repos a day from demo accounts', async () => {
    const add = (user) => ledger.request('POST', '/api/listings', {
        token: user.token, body: { ticker: 'owner/listed' }, headers: { 'cf-connecting-ip': '203.0.113.7' },
    });
    await ledger.addRepo('owner/listed');
    for (let i = 0; i < 10; i++) assert.strictEqual((await add(await ledger.signUp({ demo: true }))).status, 200);
    assert.strictEqual((await add(await ledger.signUp({ demo: true }))).status, 429);
    assert.strictEqual((await add(await ledger.signUp())).status, 200);
});

const offered = async () => (await ledger.request('GET', '/api/demo')).body.available;

test('demo accounts are offered only while supabase allows anonymous sign-ins', async () => {
    await ledger.passTime(60_000);
    ledger.auth.settingsAsked = 0;
    assert.deepStrictEqual(await Promise.all([offered(), offered(), offered()]), [true, true, true]);
    ledger.settings.external.anonymous_users = false;
    await ledger.passTime(55_000);
    assert.strictEqual(await offered(), true);
    assert.strictEqual(ledger.auth.settingsAsked, 1);

    await ledger.passTime(5000);
    assert.strictEqual(await offered(), false);
    ledger.settings.external.anonymous_users = true;
    await ledger.passTime(60_000);
    assert.strictEqual(await offered(), true);
    assert.strictEqual(ledger.auth.settingsAsked, 3);
});

test("when supabase can't be asked that's a no, and it's asked again five seconds later", async () => {
    await ledger.passTime(60_000);
    ledger.auth.settingsAsked = 0;
    ledger.settings.down = true;
    assert.strictEqual(await offered(), false);
    ledger.settings.down = false;
    assert.strictEqual(await offered(), false);
    assert.strictEqual(ledger.auth.settingsAsked, 1);
    await ledger.passTime(5000);
    assert.strictEqual(await offered(), true);
});

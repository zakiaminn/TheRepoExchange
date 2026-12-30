// what happens to requests when the database closes the ledger's connections, which are kept open
// between requests

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

test('requests work after the database closes the idle connections', async () => {
    await ledger.addRepo('owner/repo');
    const user = await ledger.signUp();
    const page = () => Promise.all([
        user.get('/api/account'), user.get('/api/calls'), ledger.request('GET', '/api/history/owner/repo'),
    ]);
    const statuses = async () => (await page()).map((res) => res.status);
    assert.deepStrictEqual(await statuses(), [200, 200, 200]);

    for (let round = 0; round < 2; round++) {
        assert.ok(await ledger.dropConnections() > 0);
        assert.deepStrictEqual(await statuses(), [200, 200, 200]);
    }
    // a trade runs in a transaction on a connection of its own
    await ledger.dropConnections();
    assert.strictEqual((await user.buy('owner/repo', 1, 10)).status, 200);
});

test('an order whose connection closes halfway fails without a trade, and the next one fills', async () => {
    await ledger.addRepo('owner/repo');
    const user = await ledger.signUp();

    const unlock = await ledger.lockAccount(user);
    const order = user.buy('owner/repo', 1, 10);
    try {
        await ledger.waiting(1);
        await ledger.dropConnections();
        assert.strictEqual((await order).status, 500);
    } finally { await unlock(); }
    assert.deepStrictEqual(await user.trades(), []);

    assert.strictEqual((await user.buy('owner/repo', 1, 10)).status, 200);
    assert.strictEqual((await user.trades()).length, 1);
});

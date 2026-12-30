// signing in: whose account a request acts on, and what a request without one can do

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

test('a new account has $100,000 and holds nothing', async () => {
    const user = await ledger.signUp();
    assert.deepStrictEqual((await user.get(`/api/balance/${user.id}`)).body, { balance: 100000 });
    assert.deepStrictEqual((await user.get(`/api/portfolio/${user.id}`)).body, { portfolio: [] });
    assert.deepStrictEqual(await user.calls(), []);
});

test('account routes refuse a request with no token or a bad one', async () => {
    const routes = [
        ['POST', '/api/buy'], ['POST', '/api/sell'], ['POST', '/api/calls'], ['POST', '/api/listings'],
        ['POST', '/api/demo/start'], ['POST', '/api/demo/end'],
        ['GET', '/api/balance/x'], ['GET', '/api/portfolio/x'], ['GET', '/api/account'], ['GET', '/api/calls'],
        ['GET', '/api/calls/quote/owner/repo'], ['GET', '/api/limits/owner/repo'], ['GET', '/api/listings/mine'],
    ];
    for (const [method, route] of routes) {
        const body = method === 'POST' ? {} : undefined;
        assert.strictEqual((await ledger.request(method, route, { body })).status, 401, `${method} ${route}, no token`);
        assert.strictEqual((await ledger.request(method, route, { body, token: 'made-up' })).status, 401, `${method} ${route}, bad token`);
    }
});

test("another user's id in the url still returns your own account", async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const rich = await ledger.signUp({ cash: 5000 });
    const other = await ledger.signUp({ cash: 20 });
    await rich.buy('owner/repo', 3, 10);
    assert.deepStrictEqual((await other.get(`/api/balance/${rich.id}`)).body, { balance: 20 });
    assert.deepStrictEqual((await other.get(`/api/portfolio/${rich.id}`)).body, { portfolio: [] });
});

test('the scheduled jobs need the shared secret', async () => {
    for (const route of ['/api/calls/settle', '/api/demo/cleanup']) {
        for (const headers of [{}, { 'x-cron-secret': 'wrong' }]) {
            const res = await ledger.request('POST', route, { headers });
            assert.strictEqual(res.status, 401, route);
        }
    }
});

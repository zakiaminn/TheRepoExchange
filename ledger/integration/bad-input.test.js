// requests the ledger can't read or use. each one is refused as the sender's mistake, not
// reported as the ledger's

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

const UNREADABLE = "The request couldn't be read.";

test("an address that can't be decoded is a 400", async () => {
    const { token } = await ledger.signUp();
    const routes = [
        '/api/history/%ff/repo', '/api/history/owner/%', '/api/limits/%ff/repo',
        '/api/calls/quote/%ff/repo', '/api/balance/%ff', '/api/portfolio/%ff',
    ];
    for (const route of routes) {
        const res = await ledger.request('GET', route, { token });
        assert.deepStrictEqual([res.status, res.body], [400, { error: UNREADABLE }], route);
    }
});

test("a body that can't be decoded is a 400, or a 415 if the ledger doesn't know its format", async () => {
    const { token } = await ledger.signUp();
    const formats = [
        [{ 'content-encoding': 'gzip' }, 400],
        [{ 'content-encoding': 'br' }, 400],
        [{ 'content-encoding': 'unknown' }, 415],
        [{ 'content-type': 'application/json; charset=unknown' }, 415],
    ];
    for (const [headers, status] of formats) {
        const res = await ledger.request('POST', '/api/buy', { token, headers, body: { ticker: 'owner/repo' } });
        assert.deepStrictEqual([res.status, res.body], [status, { error: UNREADABLE }], JSON.stringify(headers));
    }
});

test("a call with a target the database can't hold, or a value of the wrong kind, is a 400", async () => {
    await ledger.addRepo('owner/repo', { stars: 5000 });
    await ledger.priceRepo('owner/repo');
    await ledger.elapse(25);
    await ledger.priceRepo('owner/repo');
    const user = await ledger.signUp({ cash: 1000 });
    const call = {
        ticker: 'owner/repo', targetStars: 6000, stake: 10, deadline: new Date(Date.now() + 48 * 3600_000).toISOString(),
    };
    const notText = { toString: 1, valueOf: 1 };
    const refused = [
        [{ targetStars: 1e300 }, 'Target can be at most 9,007,199,254,740,991 stars.'],
        [{ targetStars: 9.3e18 }, 'Target can be at most 9,007,199,254,740,991 stars.'],
        [{ targetStars: notText }, 'Target stars must be a positive whole number.'],
        [{ stake: notText }, 'Stake must be between $1.00 and $10,000.00.'],
        [{ deadline: notText }, 'Invalid deadline.'],
    ];
    for (const [change, error] of refused) {
        const res = await user.post('/api/calls', { ...call, ...change });
        assert.deepStrictEqual([res.status, res.body], [400, { error }], JSON.stringify(change));
    }
    assert.deepStrictEqual([await user.cash(), await user.calls()], ['1000.00', []]);

    assert.strictEqual((await user.post('/api/calls', call)).status, 200);
});

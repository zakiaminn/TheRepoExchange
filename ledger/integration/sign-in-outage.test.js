// trading and everything else that writes while supabase can't say whose token it is. nothing goes
// through, and nobody is told their session expired unless supabase refused it

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { afterEach } = require('node:test');

const ledger = useLedger();
afterEach(() => { ledger.auth.answer = null; });

const WRITES = ['/api/buy', '/api/sell', '/api/calls', '/api/listings', '/api/demo/start', '/api/demo/end'];
const NOT_CHECKED = { error: 'Sign-in check failed. Try again in a moment.' };
const EXPIRED = { error: 'Your session expired. Sign in again to continue.' };

// an answer from supabase itself, the way it sends errors to the client the ledger uses
const supabase = (status, code) => (res) => {
    res.writeHead(status, { 'content-type': 'application/json', 'x-supabase-api-version': '2024-01-01' });
    res.end(JSON.stringify({ code, message: code }));
};
// an answer from something in front of it, like the api gateway or a firewall
const gateway = (status, body) => (res) => {
    res.writeHead(status);
    res.end(body);
};

// sends a good order to buy and an empty request to every other route
const writeAll = (user) => Promise.all(WRITES.map(async (route) => {
    const body = route === '/api/buy' ? { ticker: 'owner/repo', shares: 1, expectedPrice: 10 } : {};
    return [route, await user.post(route, body)];
}));

async function assertAll(user, status, body) {
    for (const [route, res] of await writeAll(user)) {
        assert.strictEqual(res.status, status, route);
        assert.deepStrictEqual(res.body, body, route);
    }
    assert.strictEqual(await user.cash(), '100.00');
    assert.deepStrictEqual(await user.trades(), []);
}

const UNABLE = {
    'the connection drops': (res) => res.destroy(),
    'supabase has an error': supabase(500, 'unexpected_failure'),
    'supabase takes too long inside': supabase(504, 'request_timeout'),
    'supabase gets too many requests': supabase(429, 'over_request_rate_limit'),
    'the gateway gets too many requests': gateway(429, '<html>'),
    "the gateway can't reach supabase": gateway(502, '<html>'),
    'the gateway has an error': gateway(500, '<html>'),
    "the gateway refuses the ledger's own key": gateway(401, '{"message":"Invalid API key"}'),
    'a firewall blocks the ledger': gateway(403, '<html>'),
    'the project is paused': gateway(540, '{"message":"paused"}'),
    "the answer isn't json": gateway(200, '<html>'),
    'the answer has no user in it': gateway(200, '{}'),
};
for (const [name, answer] of Object.entries(UNABLE)) {
    test(`a write gets a 503 when ${name}`, async () => {
        await ledger.addRepo('owner/repo', { price: 10 });
        const user = await ledger.signUp({ cash: 100 });
        ledger.auth.answer = answer;
        await assertAll(user, 503, NOT_CHECKED);
    });
}

// half of the requests get no answer at all, and the others only the start of one
test('a write gets a 503 after five seconds when supabase never finishes its answer', { timeout: 20_000 }, async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 100 });
    let asked = 0;
    ledger.auth.answer = (res) => {
        asked += 1;
        if (asked % 2) res.write(`{"id":"${user.id}",`);
    };
    const start = Date.now();
    await assertAll(user, 503, NOT_CHECKED);
    assert.strictEqual(asked, WRITES.length);
    assert.ok(Date.now() - start >= 4900, 'a slow answer still has time to arrive');
});

const REFUSED = {
    'the token is bad': supabase(403, 'bad_jwt'),
    "the token's user id is malformed": supabase(400, 'bad_jwt'),
    'the token is for another audience': supabase(400, 'validation_failed'),
    "it doesn't take the token as one": supabase(401, 'no_authorization'),
    'the session was signed out': supabase(403, 'session_not_found'),
    'the account was deleted': supabase(403, 'user_not_found'),
    'the account is banned': supabase(403, 'user_banned'),
};
for (const [name, answer] of Object.entries(REFUSED)) {
    test(`a write gets a 401 when supabase says ${name}`, async () => {
        await ledger.addRepo('owner/repo', { price: 10 });
        const user = await ledger.signUp({ cash: 100 });
        ledger.auth.answer = answer;
        await assertAll(user, 401, EXPIRED);
    });
}

test('a write gets a 503 while supabase refuses connections, and the same token works afterwards', async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 100 });
    await ledger.auth.cut();
    try { await assertAll(user, 503, NOT_CHECKED); } finally { await ledger.auth.restore(); }

    assert.strictEqual((await user.buy('owner/repo', 1, 10)).status, 200);
    assert.strictEqual(await user.cash(), '90.00');
});

test("a demo account that couldn't be checked is still there, and signing out again deletes it", async () => {
    const user = await ledger.signUp({ demo: true });
    const accounts = async () => (await ledger.db.query('SELECT 1 FROM auth.users WHERE id = $1', [user.id])).rowCount;
    ledger.auth.answer = UNABLE['supabase has an error'];
    assert.strictEqual((await user.post('/api/demo/end')).status, 503);
    assert.strictEqual(await accounts(), 1);

    ledger.auth.answer = null;
    assert.strictEqual((await user.post('/api/demo/end')).status, 200);
    assert.strictEqual(await accounts(), 0);
    assert.strictEqual((await user.post('/api/demo/end')).status, 401);
});

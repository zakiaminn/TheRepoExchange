// how a request proves who it's from. reading your own data only needs a real token that hasn't
// expired, and anything that writes needs supabase to say the session is still there

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { makeKey } = require('./tokens');

const ledger = useLedger();

const READS = [
    '/api/balance/me', '/api/portfolio/me', '/api/account', '/api/calls', '/api/listings/mine',
    '/api/calls/quote/owner/repo', '/api/limits/owner/repo',
];
const WRITES = ['/api/buy', '/api/sell', '/api/calls', '/api/listings', '/api/demo/start', '/api/demo/end'];
const seconds = (n) => Math.floor(Date.now() / 1000) + n;

const read = (route, token) => ledger.request('GET', route, { token });
const write = (route, token) => ledger.request('POST', route, { token, body: {} });

// how many times supabase was asked about a token while `run` ran
async function asks(run) {
    const before = ledger.auth.asked;
    await run();
    return ledger.auth.asked - before;
}

test("reading an account's own data doesn't ask supabase", async () => {
    await ledger.addRepo('owner/repo');
    for (const user of [await ledger.signUp(), await ledger.signUp({ demo: true })]) {
        for (const route of READS) {
            const asked = await asks(async () => assert.strictEqual((await user.get(route)).status, 200, route));
            assert.strictEqual(asked, 0, route);
        }
    }
});

test('every route that writes asks supabase each time', async () => {
    const user = await ledger.signUp();
    for (const route of WRITES) {
        for (let i = 0; i < 2; i++) {
            const asked = await asks(async () => assert.notStrictEqual((await user.post(route, {})).status, 401, route));
            assert.strictEqual(asked, 1, route);
        }
    }
});

test('a trade asks supabase, right after reads that did not', async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 100 });
    assert.strictEqual(await asks(() => user.get('/api/account')), 0);
    assert.strictEqual(await asks(async () => assert.strictEqual((await user.buy('owner/repo', 2, 10)).status, 200)), 1);
    assert.strictEqual(await asks(async () => assert.strictEqual((await user.sell('owner/repo', 1, 10)).status, 200)), 1);
    assert.deepStrictEqual((await user.get('/api/balance/me')).body, { balance: 90 });
});

test('after signing out somewhere else, reads work until the token expires and nothing can be changed', async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ cash: 100 });
    await user.buy('owner/repo', 2, 10);
    ledger.auth.signOut(user);

    for (const route of READS) assert.strictEqual((await user.get(route)).status, 200, route);
    for (const route of WRITES) assert.strictEqual((await user.post(route, {})).status, 401, route);
    assert.strictEqual((await user.buy('owner/repo', 1, 10)).status, 401);
    assert.strictEqual((await user.sell('owner/repo', 1, 10)).status, 401);
    assert.strictEqual(await user.cash(), '80.00');
    assert.strictEqual((await user.trades()).length, 1);

    const expired = ledger.auth.tokenFor(user, { exp: seconds(-1) });
    for (const route of READS) assert.strictEqual((await read(route, expired)).status, 401, route);
});

test("a deleted account's token shows nothing and can't change anything", async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    const user = await ledger.signUp({ demo: true });
    await user.buy('owner/repo', 1, 10);
    assert.strictEqual((await user.post('/api/demo/end')).status, 200);

    assert.strictEqual((await user.get('/api/balance/me')).status, 404);
    assert.strictEqual((await user.get('/api/account')).status, 404);
    assert.deepStrictEqual((await user.get('/api/portfolio/me')).body, { portfolio: [] });
    assert.deepStrictEqual((await user.get('/api/calls')).body, { calls: [] });
    assert.deepStrictEqual((await user.get('/api/listings/mine')).body, { listings: [] });
    for (const route of WRITES) assert.strictEqual((await user.post(route, {})).status, 401, route);
});

test('expired and forged tokens are refused on every route', async () => {
    await ledger.addRepo('owner/repo');
    const user = await ledger.signUp();
    const { tokenFor, key } = ledger.auth;
    const other = makeKey();
    const swapped = () => {
        const [header, , signature] = user.token.split('.');
        return [header, tokenFor({ id: 'someone-else' }).split('.')[1], signature].join('.');
    };
    const tokens = {
        expired: tokenFor(user, { exp: seconds(-1) }),
        'signed with another key': tokenFor(user, {}, { key: other }),
        "signed with another key under the real key's id": tokenFor(user, {}, { key: other, kid: key.kid }),
        'signed with the public key as a shared secret': tokenFor(user, {}, { alg: 'HS256' }),
        unsigned: tokenFor(user, {}, { alg: 'none' }),
        'for another audience': tokenFor(user, { aud: 'someone-else' }),
        'changed after signing': swapped(),
        'from another issuer and signed with another key': tokenFor(user, { iss: 'https://example.test/auth/v1' }, { key: other }),
        malformed: 'a.b.c',
    };
    for (const [name, token] of Object.entries(tokens)) {
        for (const route of READS) assert.strictEqual((await read(route, token)).status, 401, `${name}, GET ${route}`);
        for (const route of WRITES) assert.strictEqual((await write(route, token)).status, 401, `${name}, POST ${route}`);
    }
});

test('a token with the wrong role is refused on reads', async () => {
    const token = ledger.auth.tokenFor(await ledger.signUp(), { role: 'service_role' });
    for (const route of READS) assert.strictEqual((await read(route, token)).status, 401, route);
});

test("a token from another issuer only works if supabase says it's good", async () => {
    const user = await ledger.signUp({ cash: 25 });
    const token = ledger.auth.tokenFor(user, { iss: 'https://example.test/auth/v1' });
    assert.strictEqual(await asks(async () => {
        assert.deepStrictEqual((await read('/api/balance/me', token)).body, { balance: 25 });
    }), 1);
    ledger.auth.signOut(user);
    assert.strictEqual((await read('/api/balance/me', token)).status, 401);
});

test('reads are limited per account, not per address', async () => {
    const [user, other] = [await ledger.signUp(), await ledger.signUp()];
    const left = async (who, address) => Number((await ledger.request('GET', '/api/balance/me', {
        token: who.token, headers: { 'cf-connecting-ip': address },
    })).headers.get('ratelimit-remaining'));

    const first = await left(user, '203.0.113.1');
    assert.strictEqual(await left(user, '203.0.113.2'), first - 1);
    assert.strictEqual(await left(other, '203.0.113.1'), first);
});

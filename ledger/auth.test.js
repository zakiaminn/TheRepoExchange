// tests for checking a sign-in token in the ledger: which ones it takes, which ones it refuses, and
// which ones it leaves to supabase

const assert = require('assert');
const { once } = require('events');
const http = require('http');
const { test, before, after, afterEach, mock } = require('node:test');
const { tokenChecker } = require('./auth');
const { makeKey, claimsFor, signToken } = require('./integration/tokens');

const user = { id: '7d5b8c1e-2f0a-4a59-9c1b-3f1de1f1a001', email: 'someone@example.test' };
const [key, otherKey] = [makeKey(), makeKey()];

// supabase's address, where the only thing to read is its published keys. `answer` replaces how
// they're sent
const published = { keys: [key.jwk], requests: 0, answer: null };
let url, issuer;
const server = http.createServer((req, res) => {
    assert.strictEqual(req.url, '/auth/v1/.well-known/jwks.json');
    published.requests += 1;
    if (published.answer) return published.answer(res);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: published.keys }));
});

before(async () => {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    url = `http://127.0.0.1:${server.address().port}`;
    issuer = `${url}/auth/v1`;
});
afterEach(() => {
    Object.assign(published, { keys: [key.jwk], requests: 0, answer: null });
    mock.timers.reset();
});
after(() => {
    server.closeAllConnections();
    server.close();
});

const token = (changes, { signer = key, ...options } = {}) => signToken(claimsFor(user, issuer, changes), signer, options);
const outcome = async (check, value) => Object.keys(await check(value))[0];
const seconds = (n) => Math.floor(Date.now() / 1000) + n;

test('a real token gives its user, and the key is only fetched once', async () => {
    const check = tokenChecker(url);
    const all = await Promise.all(Array.from({ length: 5 }, () => check(token())));
    for (const result of [...all, await check(token({ is_anonymous: true, email: '' }))]) {
        assert.deepStrictEqual(result, { userId: user.id });
    }
    assert.strictEqual(published.requests, 1);
});

test('the address in the settings can end with a slash', async () => {
    assert.deepStrictEqual(await tokenChecker(`${url}/`)(token()), { userId: user.id });
});

const [header, claims, signature] = signToken(claimsFor(user, 'x'), key).split('.');
const BAD = {
    'an expired token': () => token({ exp: seconds(-1) }),
    'a token without an expiry': () => token({ exp: undefined }),
    'a token without a user': () => token({ sub: undefined }),
    'a token for another audience': () => token({ aud: 'someone-else' }),
    'a token without an audience': () => token({ aud: undefined }),
    'a token with the public role': () => token({ role: 'anon' }),
    'a token with the service role': () => token({ role: 'service_role' }),
    'a token without a role': () => token({ role: undefined }),
    "a token signed with another key under the real key's id": () => token({}, { signer: otherKey, kid: key.kid }),
    'an unsigned token': () => token({}, { alg: 'none' }),
    'a token whose claims were changed after signing': () => {
        const [head, , signed] = token().split('.');
        return [head, token({ sub: 'someone-else' }).split('.')[1], signed].join('.');
    },
    'a token with its signature cut off': () => `${header}.${claims}.`,
    'a token with two parts': () => `${header}.${claims}`,
    'a token whose header is not json': () => `made.${claims}.${signature}`,
    'something that is not a token': () => 'made-up',
    'an empty token': () => '',
};
for (const [name, make] of Object.entries(BAD)) {
    test(`${name} is refused`, async () => {
        assert.strictEqual(await outcome(tokenChecker(url), make()), 'refused');
    });
}

test('a token stops working the second it expires', async () => {
    const check = tokenChecker(url);
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const real = token({ exp: seconds(60) });
    mock.timers.tick(59_000);
    assert.strictEqual(await outcome(check, real), 'userId');
    mock.timers.tick(1000);
    assert.strictEqual(await outcome(check, real), 'refused');
});

const UNSURE = {
    'signed with a key that is not published': () => token({}, { signer: otherKey }),
    'signed with a shared secret': () => token({}, { alg: 'HS256' }),
    'from another issuer': () => token({ iss: 'https://example.test/auth/v1' }),
    'without an issuer': () => token({ iss: undefined }),
};
for (const [name, make] of Object.entries(UNSURE)) {
    test(`a token ${name} is left to supabase`, async () => {
        assert.strictEqual(await outcome(tokenChecker(url), make()), 'unsure');
    });
}

const NO_KEYS = {
    'supabase answers with an error': (res) => { res.statusCode = 500; res.end('{}'); },
    'the answer is not json': (res) => res.end('<html>'),
    'the answer has no keys in it': (res) => res.end('{}'),
    'the list of keys is empty': (res) => res.end('{"keys":[]}'),
    'the key is broken': (res) => res.end(JSON.stringify({ keys: [{ ...key.jwk, x: 'AAAA' }] })),
    'the connection drops': (res) => res.destroy(),
    'supabase never answers': () => {},
};
for (const [name, answer] of Object.entries(NO_KEYS)) {
    test(`every token is left to supabase when ${name}`, async () => {
        published.answer = answer;
        assert.strictEqual(await outcome(tokenChecker(url, { timeout: 100 }), token()), 'unsure');
    });
}

test('tokens are checked here again as soon as the keys can be read', async () => {
    const check = tokenChecker(url);
    published.answer = NO_KEYS['supabase answers with an error'];
    assert.strictEqual(await outcome(check, token()), 'unsure');
    published.answer = null;
    assert.strictEqual(await outcome(check, token()), 'userId');
});

test('made-up key ids do not fetch the keys again and again', async () => {
    const check = tokenChecker(url);
    for (let i = 0; i < 10; i++) assert.strictEqual(await outcome(check, token({}, { signer: otherKey, kid: `made-up-${i}` })), 'unsure');
    assert.ok(published.requests <= 2, `${published.requests} requests`);
});

test('a new signing key is picked up, and one that was taken down stops working', async () => {
    const check = tokenChecker(url);
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const [old, fresh] = [token(), token({}, { signer: otherKey })];
    assert.strictEqual(await outcome(check, old), 'userId');

    published.keys = [key.jwk, otherKey.jwk];
    mock.timers.tick(31_000);
    assert.strictEqual(await outcome(check, fresh), 'userId');

    published.keys = [otherKey.jwk];
    mock.timers.tick(10 * 60_000);
    assert.strictEqual(await outcome(check, old), 'unsure');
    assert.strictEqual(await outcome(check, fresh), 'userId');
});

// signing in while supabase's public key can't be read: the ledger asks supabase about every token,
// so nobody is locked out and nothing bad gets in

const assert = require('assert');
const { test, useLedger } = require('./harness');
const { makeKey } = require('./tokens');

const ledger = useLedger();
const balance = (token) => ledger.request('GET', '/api/balance/me', { token });

test('without the public key, reads ask supabase', async () => {
    ledger.auth.published = false;
    const user = await ledger.signUp({ cash: 25 });
    const before = ledger.auth.asked;
    for (let i = 0; i < 3; i++) assert.deepStrictEqual((await balance(user.token)).body, { balance: 25 });
    assert.strictEqual(ledger.auth.asked, before + 3);

    const { tokenFor, key } = ledger.auth;
    const bad = {
        expired: tokenFor(user, { exp: Math.floor(Date.now() / 1000) - 1 }),
        forged: tokenFor(user, {}, { key: makeKey(), kid: key.kid }),
        unsigned: tokenFor(user, {}, { alg: 'none' }),
    };
    for (const [name, token] of Object.entries(bad)) assert.strictEqual((await balance(token)).status, 401, name);
    ledger.auth.signOut(user);
    assert.strictEqual((await balance(user.token)).status, 401, 'signed out');
});

test("without the public key, a read fails when supabase can't check the token either", async () => {
    ledger.auth.published = false;
    const user = await ledger.signUp({ cash: 25 });
    ledger.auth.answer = (res) => { res.statusCode = 503; res.end('{}'); };
    const res = await balance(user.token);
    assert.strictEqual(res.status, 503);
    assert.deepStrictEqual(res.body, { error: 'Sign-in check failed. Try again in a moment.' });
    ledger.auth.answer = null;
    assert.deepStrictEqual((await balance(user.token)).body, { balance: 25 });
});

test('once the key can be read again, reads stop asking supabase', async () => {
    ledger.auth.published = true;
    const user = await ledger.signUp({ cash: 25 });
    const before = ledger.auth.asked;
    assert.deepStrictEqual((await balance(user.token)).body, { balance: 25 });
    assert.strictEqual(ledger.auth.asked, before);
});

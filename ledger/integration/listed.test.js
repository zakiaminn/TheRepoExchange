// the names the site checks before it draws a share image

const assert = require('assert');
const { createHash } = require('crypto');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

const HOUR = 60 * 60 * 1000;
const hash = (name) => createHash('sha256').update(name).digest('hex').slice(0, 12);
const listed = async () => (await ledger.request('GET', '/api/listed')).body;

test('every listing is there in lowercase, whoever added it and whether or not it is priced', async () => {
    assert.deepStrictEqual(await listed(), []);
    await ledger.addRepo('Owner/Main');
    await ledger.addRepo('owner/inactive', { active: false });
    await ledger.addRepo('owner/added.js', { source: 'user' });
    assert.deepStrictEqual(await listed(), ['owner/main', 'owner/inactive', 'owner/added.js'].map(hash).sort());
});

test('a repo is there as soon as someone adds it', async () => {
    ledger.onGitHub('owner/New_Repo', { nodeId: 'R_new', stars: 50 });
    const user = await ledger.signUp();
    assert.ok(!(await listed()).includes(hash('owner/new_repo')));
    assert.strictEqual((await user.post('/api/listings', { ticker: 'owner/New_Repo' })).status, 200);
    assert.ok((await listed()).includes(hash('owner/new_repo')));
});

test('one address can ask 300 times an hour', async () => {
    const ask = async () => (await ledger.request('GET', '/api/listed', { headers: { 'cf-connecting-ip': '10.1.0.1' } })).status;
    for (let i = 0; i < 300; i++) assert.strictEqual(await ask(), 200);
    assert.strictEqual(await ask(), 429);
    assert.strictEqual((await ledger.request('GET', '/api/discovery', { headers: { 'cf-connecting-ip': '10.1.0.1' } })).status, 200);
    await ledger.passTime(HOUR);
    assert.strictEqual(await ask(), 200);
});

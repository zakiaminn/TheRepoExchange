// which sites a browser lets call the ledger, and how long it remembers the answer

const assert = require('assert');
const { test, useLedger } = require('./harness');

const ledger = useLedger();

const SITE = 'http://localhost:3000'; // what the ledger allows without CLIENT_ORIGIN
const ALLOWED = 'access-control-allow-origin';

// what a browser asks before it sends a request with a token
const preflight = (route, method, origin) => fetch(ledger.base + route, {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': 'authorization,content-type' },
});

test("the site can send tokens, and a browser doesn't have to ask again for two hours", async () => {
    for (const [method, route] of [['GET', '/api/balance/me'], ['GET', '/api/account'], ['POST', '/api/buy']]) {
        const { status, headers } = await preflight(route, method, SITE);
        assert.strictEqual(status, 200, route);
        assert.strictEqual(headers.get(ALLOWED), SITE, route);
        assert.strictEqual(headers.get('access-control-allow-headers'), 'authorization,content-type', route);
        assert.ok(headers.get('access-control-allow-methods').split(',').includes(method), route);
        assert.strictEqual(headers.get('access-control-max-age'), '7200', route);
    }
});

test('no other site is let in, and nothing is remembered for it', async () => {
    for (const origin of ['https://example.test', 'http://localhost:3001', 'https://localhost:3000', 'null']) {
        const { headers } = await preflight('/api/balance/me', 'GET', origin);
        assert.strictEqual(headers.get(ALLOWED), null, origin);
        assert.strictEqual(headers.get('access-control-max-age'), null, origin);

        for (const route of ['/api/demo', '/api/history/owner/repo', '/api/account', '/api/discovery/more']) {
            const read = await ledger.request('GET', route, { headers: { origin } });
            assert.strictEqual(read.headers.get(ALLOWED), null, `${route} from ${origin}`);
        }
    }
});

test('the listings come with the same headers whichever site asks, or none', async () => {
    await ledger.addRepo('owner/repo');
    await ledger.discovery();
    const ask = async (headers) => {
        const res = await fetch(`${ledger.base}/api/discovery`, { headers });
        return Object.fromEntries([ALLOWED, 'access-control-allow-credentials', 'vary', 'cache-control', 'etag']
            .map((name) => [name, res.headers.get(name)]));
    };
    const alone = await ask({});
    assert.strictEqual(alone[ALLOWED], '*');
    assert.strictEqual(alone['access-control-allow-credentials'], null);
    assert.strictEqual(alone.vary, 'Accept-Encoding');
    for (const origin of [SITE, 'https://example.test', 'null']) assert.deepStrictEqual(await ask({ origin }), alone, origin);
});

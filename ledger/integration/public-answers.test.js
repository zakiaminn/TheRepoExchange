// the answers anyone can ask for: how they're compressed, when a 304 is enough, and how many one
// address gets

const assert = require('assert');
const http = require('http');
const zlib = require('zlib');
const { once } = require('events');
const { test, useLedger } = require('./harness');

const ledger = useLedger({ proxied: true });

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const BOARD = '/api/discovery';
const DECODE = { gzip: zlib.gunzipSync, br: zlib.brotliDecompressSync };

// a request with only the headers it's given. `bytes` is the body as it was sent, and `json` is
// what's in it
let addresses = 0;
async function ask(route, headers = {}) {
    const n = ++addresses;
    const req = http.get(ledger.base + route, {
        headers: { 'cf-connecting-ip': `10.9.${n >> 8}.${n & 255}`, ...headers },
    });
    const [res] = await once(req, 'response');
    const bytes = Buffer.concat(await res.toArray());
    const encoding = res.headers['content-encoding'];
    const text = (encoding ? DECODE[encoding](bytes) : bytes).toString();
    return { status: res.statusCode, headers: res.headers, encoding, bytes, json: text && JSON.parse(text) };
}
const varies = (res) => res.headers.vary.split(', ').includes('Accept-Encoding');

// how many requests out of `count` one address gets an answer to
async function answered(route, address, count) {
    let answers = 0;
    for (let i = 0; i < count; i++) {
        const { status, json } = await ask(route, { 'cf-connecting-ip': address });
        if (status === 200) answers += 1;
        else assert.deepStrictEqual([status, typeof json.error], [429, 'string']);
    }
    return answers;
}

// enough listings that the board is over a kilobyte
async function fillBoard() {
    for (let i = 0; i < 20; i++) await ledger.addRepo(`owner/repo-${i}`, { price: 10 + i, stars: 9000 - i });
    await ledger.passTime(5000);
}

// first, while the ledger has no listings to fall back on
test("a cache doesn't keep an error", async () => {
    ledger.proxy.cut();
    try {
        const { status, headers } = await ask(BOARD);
        assert.deepStrictEqual([status, headers['cache-control']], [500, undefined]);
    } finally { ledger.proxy.restore(); }
});

test('the listings are sent gzipped to whoever takes it, and as they are to anyone else', async () => {
    await fillBoard();
    const plain = await ask(BOARD);
    assert.deepStrictEqual([plain.status, plain.encoding, varies(plain)], [200, undefined, true]);
    assert.strictEqual(plain.json['Rust and C++'].length, 20);

    for (const accepts of ['gzip', 'br, gzip', 'gzip, deflate, br, zstd']) {
        const packed = await ask(BOARD, { 'accept-encoding': accepts });
        assert.deepStrictEqual([packed.status, packed.encoding, varies(packed)], [200, 'gzip', true], accepts);
        assert.deepStrictEqual(packed.json, plain.json);
        assert.strictEqual(packed.headers['content-type'], 'application/json; charset=utf-8');
        assert.strictEqual(packed.headers['content-length'], String(packed.bytes.length));
        assert.strictEqual(packed.headers.etag, plain.headers.etag);
        assert.ok(packed.bytes.length < plain.bytes.length / 3, `${packed.bytes.length} of ${plain.bytes.length} bytes`);
    }
    for (const accepts of ['identity', 'gzip;q=0', 'deflate;q=0']) {
        assert.strictEqual((await ask(BOARD, { 'accept-encoding': accepts })).encoding, undefined, accepts);
    }
});

test('whoever has the current listings gets a 304 with no body until they change', async () => {
    await fillBoard();
    const first = await ask(BOARD, { 'accept-encoding': 'gzip' });
    const { etag } = first.headers;

    for (const accepts of ['gzip', 'identity']) {
        await ledger.passTime(5000);
        const same = await ask(BOARD, { 'accept-encoding': accepts, 'if-none-match': etag });
        assert.deepStrictEqual([same.status, same.bytes.length, same.encoding], [304, 0, undefined], accepts);
        assert.deepStrictEqual([same.headers.etag, varies(same)], [etag, true]);
    }

    await ledger.priceRepo('owner/repo-0', { price: 99 });
    await ledger.passTime(5000);
    for (const accepts of ['gzip', 'identity']) {
        const next = await ask(BOARD, { 'accept-encoding': accepts, 'if-none-match': etag });
        assert.strictEqual(next.status, 200, accepts);
        assert.notStrictEqual(next.headers.etag, etag);
        assert.strictEqual(next.json['Rust and C++'][0].current_price, '99.00');
    }
});

test('the last listings are still gzipped while the database is down', async () => {
    await fillBoard();
    const before = await ask(BOARD, { 'accept-encoding': 'gzip' });
    ledger.proxy.cut();
    try {
        await ledger.passTime(5000);
        const stale = await ask(BOARD, { 'accept-encoding': 'gzip' });
        assert.deepStrictEqual([stale.headers['x-cache'], stale.encoding, stale.json], ['STALE', 'gzip', before.json]);
    } finally { ledger.proxy.restore(); }
});

test('a chart is compressed too, and an answer under a kilobyte is not', async () => {
    await ledger.addRepo('owner/repo', { price: 10 });
    await ledger.db.query(
        `INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
         SELECT 'owner/repo', 10 + d, 10000, pricing_version, now() - d * interval '1 day'
         FROM repositories, generate_series(0, 60) AS d`
    );
    const chart = '/api/history/owner/repo';
    const plain = await ask(chart);
    assert.deepStrictEqual([plain.status, plain.encoding], [200, undefined]);
    for (const accepts of ['gzip', 'br']) {
        const packed = await ask(chart, { 'accept-encoding': accepts });
        assert.deepStrictEqual([packed.encoding, varies(packed), packed.json], [accepts, true, plain.json]);
        assert.ok(packed.bytes.length < plain.bytes.length / 2, `${packed.bytes.length} of ${plain.bytes.length} bytes`);
        const same = await ask(chart, { 'accept-encoding': accepts, 'if-none-match': packed.headers.etag });
        assert.deepStrictEqual([same.status, same.bytes.length], [304, 0]);
    }

    const small = await ask('/api/demo', { 'accept-encoding': 'gzip' });
    assert.deepStrictEqual([small.encoding, small.json], [undefined, { available: true }]);
});

test('one address gets the listings 300 times an hour, and the others are not affected', async () => {
    await fillBoard();
    assert.strictEqual(await answered(BOARD, '10.1.0.1', 310), 300);
    assert.strictEqual(await answered(BOARD, '10.1.0.2', 5), 5);

    const refused = await ask(BOARD, { 'cf-connecting-ip': '10.1.0.1' });
    const wait = Number(refused.headers['retry-after']);
    assert.ok(wait > 0 && wait <= 3600, `${wait} seconds`);
    assert.strictEqual(refused.headers['cache-control'], undefined);

    await ledger.passTime(HOUR / 2);
    assert.strictEqual(await answered(BOARD, '10.1.0.1', 5), 0);
    await ledger.passTime(HOUR / 2);
    assert.strictEqual(await answered(BOARD, '10.1.0.1', 5), 5);
});

test('charts and the demo check share 120 requests a minute and 600 an hour', async () => {
    const address = '10.1.0.3';
    for (let minute = 0; minute < 5; minute++) {
        assert.strictEqual(await answered('/api/demo', address, 125), 120);
        await ledger.passTime(MINUTE);
    }
    assert.strictEqual(await answered('/api/demo', address, 5), 0);
    assert.strictEqual((await ask('/api/history/owner/repo', { 'cf-connecting-ip': address })).status, 429);
    // the listings have their own count
    assert.strictEqual(await answered(BOARD, address, 5), 5);

    await ledger.passTime(HOUR);
    assert.strictEqual(await answered('/api/demo', address, 5), 5);
});

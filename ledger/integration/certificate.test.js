// which servers the ledger agrees to send its password to. a stand-in for supabase's pooler sits in
// front of the local postgres and answers with a certificate made for the test

const assert = require('assert');
const { test, before, after } = require('node:test');
const { execFileSync } = require('child_process');
const { once } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { Client } = require('pg');
const { connectionTo } = require('../database');
const { createDatabase, localServer } = require('./harness');

const HOST = 'pooler.example.test'; // the name on the certificate
let database, certificate, pooler, startups;

// a key and a certificate that vouches for itself
function makeCertificate() {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'trx-certificate-'));
    try {
        const [key, cert] = ['key.pem', 'cert.pem'].map((name) => path.join(folder, name));
        execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${HOST}`,
            '-addext', `subjectAltName=DNS:${HOST}`, '-keyout', key, '-out', cert,
        ], { stdio: 'pipe' });
        return { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(cert, 'utf8') };
    } finally { fs.rmSync(folder, { recursive: true }); }
}

// agrees to tls, then passes what's inside on to postgres. `startups` counts the clients that went on
// to say who they are
async function startPooler() {
    const { host, port } = localServer(database.url);
    const server = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.once('data', () => {
            socket.write('S');
            const client = new tls.TLSSocket(socket, { isServer: true, ...certificate });
            const postgres = net.connect(port, host);
            client.once('data', () => { startups += 1; });
            client.pipe(postgres).pipe(client);
            for (const [side, other] of [[client, postgres], [postgres, client]]) {
                side.on('error', () => {});
                side.on('close', () => other.destroy());
            }
        });
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
}

// connects with the ledger's settings for the pooler at `host`, and says what went wrong or that it
// worked. `ca` replaces supabase's roots
async function connect(host, { query = '', ca } = {}) {
    const url = new URL(database.url);
    url.host = `${host}:6543`;
    const config = connectionTo(url.href + query);
    if (ca) config.ssl.ca = ca;
    startups = 0;

    // every name leads to the stand-in
    const stream = new net.Socket();
    const { connect: open } = stream;
    stream.connect = () => open.call(stream, pooler.address().port, '127.0.0.1');
    const client = new Client({ ...config, stream, connectionTimeoutMillis: 5000 });
    client.on('error', () => {});
    try {
        await client.connect();
        return (await client.query("SELECT 'connected' AS result")).rows[0].result;
    } catch (error) {
        return error.code;
    } finally { await client.end().catch(() => {}); }
}

before(async () => {
    database = await createDatabase();
    certificate = makeCertificate();
    pooler = await startPooler();
});
after(async () => {
    pooler?.close();
    await database?.drop();
});

test("a certificate that isn't from supabase is refused before the ledger says who it is", async () => {
    assert.strictEqual(await connect(HOST), 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.strictEqual(startups, 0);
});

test("and the address can't turn that off", async () => {
    for (const query of ['?sslmode=disable', '?sslmode=no-verify', '?sslmode=require&uselibpqcompat=true', '?ssl=false']) {
        assert.strictEqual(await connect(HOST, { query }), 'DEPTH_ZERO_SELF_SIGNED_CERT', query);
        assert.strictEqual(startups, 0);
    }
});

test('a trusted certificate works for the name on it and no other', async () => {
    const ca = certificate.cert;
    assert.strictEqual(await connect(HOST, { ca }), 'connected');
    assert.strictEqual(await connect('other.example.test', { ca }), 'ERR_TLS_CERT_ALTNAME_INVALID');
    assert.strictEqual(startups, 0);
});

test('a database on this computer works without tls', async () => {
    const client = new Client(connectionTo(database.url));
    await client.connect();
    assert.strictEqual((await client.query("SELECT 'connected' AS result")).rows[0].result, 'connected');
    await client.end();
});

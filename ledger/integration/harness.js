// runs the real ledger against a real postgres for the integration tests. each test file gets
// its own database, built from migrations/ and dropped at the end, and its own server.
// supabase auth is a small local http server that signs tokens with its own key, and github is
// another one that knows the repos a test gives it.
//
// TEST_DATABASE_URL picks the postgres server, and it has to be a local one

const { test, before, after, beforeEach } = require('node:test');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { once } = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { Client, Pool } = require('pg');
const { PRICING_VERSION } = require('../pricing');
const { makeKey, claimsFor, signToken, readToken } = require('./tokens');

const DEFAULT_URL = 'postgres://postgres@localhost:55432/postgres';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const MIGRATIONS = path.join(__dirname, '..', '..', 'migrations');
const CRON_SECRET = 'test-cron-secret';
const POOL_SIZE = 10; // the ledger's own limit on open connections
const LOGIN = process.env.TEST_LEDGER_LOGIN || 'trx_ledger'; // who the ledger signs in as
const TEST_APP = 'trx-tests'; // the name on the tests' own connections, so they can be told from the ledger's

// where pg would really connect for a url, after any host in the query string or environment.
// throws unless that's this machine
function localServer(url) {
    const { host, port, user, password } = new Client({ connectionString: url });
    if (!LOCAL_HOSTS.includes(host)) {
        throw new Error(`The integration tests only run against a local Postgres, and TEST_DATABASE_URL points at ${host}.`);
    }
    return { host, port, user, password: password || undefined };
}

// creates an empty database with supabase's auth schema in it. returns a pool for it, its url,
// and drop()
async function createDatabase(url = process.env.TEST_DATABASE_URL || DEFAULT_URL) {
    const server = localServer(url);
    const database = `trx_test_${randomUUID().replaceAll('-', '')}`;

    const asAdmin = async (run) => {
        const client = new Client({ ...server, database: 'postgres' });
        await client.connect().catch((cause) => {
            throw new Error(`Couldn't connect to Postgres at ${server.host}:${server.port}.`, { cause });
        });
        try { await run(client); } finally { await client.end(); }
    };
    await asAdmin((client) => client.query(`CREATE DATABASE ${database} TEMPLATE template0`));

    const auth = [server.user, server.password].filter(Boolean).map(encodeURIComponent).join(':');
    const host = server.host.includes(':') ? `[${server.host}]` : server.host;
    const db = new Pool({ ...server, database, max: 4, application_name: TEST_APP });
    await db.query(fs.readFileSync(path.join(__dirname, 'supabase.sql'), 'utf8'));

    return {
        db,
        url: `postgres://${auth}@${host}:${server.port}/${database}`,
        // the url for the ledger's own login, once the migrations have made it. it gets the server's
        // password. logins belong to the whole server, so test files take turns
        async ledgerUrl() {
            if (server.password && LOGIN !== server.user) {
                await asAdmin(async (client) => {
                    await client.query('SELECT pg_advisory_lock(1)');
                    await client.query(`ALTER ROLE ${LOGIN} PASSWORD ${client.escapeLiteral(server.password)}`);
                });
            }
            const url = new URL(this.url);
            url.username = LOGIN;
            return url;
        },
        // the pool's connections are still closing when end() returns, so this waits for them
        async drop() {
            await db.end();
            await asAdmin(async (client) => {
                for (let i = 0; i < 100; i++) {
                    const open = await client.query('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [database]);
                    if (open.rowCount === 0) break;
                    await sleep(20);
                }
                await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
            });
        },
    };
}

// runs the files in migrations/ in order, or only those whose number `pick` accepts
async function migrate(db, pick = () => true) {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && pick(parseInt(f, 10)));
    for (const file of files.sort()) {
        try {
            await db.query(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
        } catch (error) {
            throw new Error(`${file} failed: ${error.message}`, { cause: error });
        }
    }
}

// answers for supabase's auth api: the public key its tokens are signed with, whose token one is,
// from the database like supabase does, and its public settings from `settings`. `asked` counts
// the times it was asked about a token and `settingsAsked` the times for its settings, which are an
// error while `settings.down` is true. nobody can read the key while `published` is false, and
// `answer` replaces what it says about a token. cut() refuses every connection until restore()
async function startAuth(settings, db) {
    const key = makeKey();
    const signedOut = new Set();
    const auth = { key, asked: 0, settingsAsked: 0, published: true, answer: null };

    const server = auth.server = http.createServer(async (req, res) => {
        const send = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
        };
        if (req.url === '/auth/v1/settings') {
            auth.settingsAsked += 1;
            return settings.down ? send(500, { msg: 'unavailable' }) : send(200, settings);
        }
        if (req.url === '/auth/v1/.well-known/jwks.json') {
            return auth.published ? send(200, { keys: [key.jwk] }) : send(500, { msg: 'unavailable' });
        }
        if (req.url !== '/auth/v1/user') return send(404, {});

        auth.asked += 1;
        if (auth.answer) return auth.answer(res);
        const claims = readToken((req.headers.authorization || '').replace('Bearer ', ''), key);
        const user = claims && claims.aud === 'authenticated' && !signedOut.has(claims.sub)
            && (await db.query('SELECT id, email, is_anonymous, created_at FROM auth.users WHERE id = $1', [claims.sub])).rows[0];
        if (user) send(200, { ...user, aud: 'authenticated', role: 'authenticated' });
        else send(403, { code: 403, error_code: 'bad_jwt', msg: 'invalid JWT' });
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');

    const { port } = server.address();
    auth.issuer = `http://127.0.0.1:${port}/auth/v1`;
    // a token for a user. `changes` replaces its claims, and `options` how it's signed
    auth.tokenFor = (user, changes, { key: signer = key, ...options } = {}) =>
        signToken(claimsFor(user, auth.issuer, changes), signer, options);
    // ends a user's sessions, like signing out does. their tokens stay the same
    auth.signOut = (user) => signedOut.add(user.id);
    auth.cut = async () => {
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
    };
    auth.restore = () => once(server.listen(port, '127.0.0.1'), 'listening');
    return auth;
}

// answers for github's api from `repos`, a map of the names that work to the repo each leads to.
// they have no open prs, and any other name is a 404. `asked` counts the repos it was asked about,
// and no answer goes out before `ready` resolves
async function startGitHub(repos) {
    const github = { asked: 0, ready: null };
    const server = github.server = http.createServer(async (req, res) => {
        const [, owner, name, pulls] = req.url.match(/^\/repos\/([^/]+)\/([^/?]+)(\/pulls)?/) || [];
        if (!pulls) github.asked += 1;
        await github.ready;
        const repo = repos.get(`${owner}/${name}`);
        res.writeHead(repo ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(repo ? (pulls ? [] : repo) : { message: 'Not Found' }));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return github;
}

// stands between the ledger and postgres. `sent` is everything the ledger has sent, sql included,
// and `tried` counts its connections. cut() closes them and refuses new ones until restore().
// cutAt() only closes the one that sends `text` next, before postgres gets it, or once postgres has
// answered if `answered` is true
async function startProxy({ host, port }) {
    const open = new Set();
    const proxy = { sent: '', tried: 0, down: false };
    proxy.server = net.createServer((ledger) => {
        proxy.tried += 1;
        if (proxy.down) return ledger.destroy();
        const postgres = net.connect(port, host);
        ledger.on('data', (data) => {
            const text = data.toString('latin1');
            proxy.sent += text;
            if (!proxy.cutting || !text.includes(proxy.cutting.text)) return;
            if (proxy.cutting.answered) postgres.unpipe(ledger).once('data', () => ledger.destroy()).resume();
            else postgres.destroy();
            proxy.cutting = null;
        });
        ledger.pipe(postgres).pipe(ledger);
        for (const [socket, other] of [[ledger, postgres], [postgres, ledger]]) {
            open.add(socket);
            socket.on('error', () => {});
            socket.on('close', () => { open.delete(socket); other.destroy(); });
        }
    }).listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');

    proxy.cut = () => {
        proxy.down = true;
        for (const socket of open) socket.destroy();
    };
    proxy.restore = () => { proxy.down = false; };
    proxy.cutAt = (text, { answered }) => { proxy.cutting = { text, answered }; };
    return proxy;
}

// starts server.js on a port the system picks, and waits until child.js says which. it runs from this folder and with its own
// environment, so it never reads ledger/.env
async function startServer(databaseUrl, authPort, githubPort) {
    const child = spawn(process.execPath, ['--require', path.join(__dirname, 'child.js'), path.join(__dirname, '..', 'server.js')], {
        cwd: __dirname,
        env: {
            PATH: process.env.PATH,
            PORT: '0',
            DATABASE_URL: databaseUrl,
            SUPABASE_URL: `http://127.0.0.1:${authPort}`,
            SUPABASE_ANON_KEY: 'test-anon-key',
            CRON_SECRET,
            GITHUB_STAND_IN: `http://127.0.0.1:${githubPort}`,
        },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    process.once('exit', () => child.kill());

    const started = await Promise.race([
        once(child, 'message'), once(child, 'exit').then(() => null), sleep(10_000, null, { ref: false }),
    ]);
    if (started) return { base: `http://127.0.0.1:${started[0].port}`, child };
    child.kill();
    throw new Error('The ledger did not start.');
}

// starts a database, the two stubs and the ledger, and returns the helpers the tests use. the
// ledger reaches the database through startProxy() if `proxied` is true, and directly if not
async function startLedger({ proxied = false } = {}) {
    const database = await createDatabase();
    const { db } = database;
    const settings = { external: { anonymous_users: true }, disable_signup: false };
    const github = new Map();
    let auth, githubApi, proxy, server;

    async function stop() {
        if (server && server.child.exitCode === null) {
            server.child.kill();
            await once(server.child, 'exit');
        }
        for (const stub of [auth?.server, githubApi?.server].filter(Boolean)) {
            stub.closeAllConnections();
            stub.close();
        }
        proxy?.cut();
        proxy?.server.close();
        await database.drop();
    }

    try {
        await migrate(db);
        auth = await startAuth(settings, db);
        githubApi = await startGitHub(github);
        const databaseUrl = await database.ledgerUrl();
        if (proxied) {
            proxy = await startProxy(localServer(database.url));
            databaseUrl.host = `127.0.0.1:${proxy.server.address().port}`;
        }
        server = await startServer(databaseUrl.href, auth.server.address().port, githubApi.server.address().port);
    } catch (error) {
        await stop();
        throw error;
    }

    // every request comes from its own address, so the per-ip rate limits never apply
    let requests = 0;
    async function request(method, route, { body, token, headers } = {}) {
        const n = ++requests;
        const res = await fetch(server.base + route, {
            method,
            headers: {
                'content-type': 'application/json',
                origin: 'http://localhost:3000',
                'cf-connecting-ip': `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
                ...(token && { authorization: `Bearer ${token}` }),
                ...headers,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json(), headers: res.headers };
    }

    // creates an account the way a sign-up does, through the trigger on auth.users. `cash`
    // replaces the $100,000 it starts with, and a `demo` account has no email
    async function signUp({ cash, demo = false } = {}) {
        const id = randomUUID();
        const email = demo ? undefined : `${id}@example.test`;
        await db.query('INSERT INTO auth.users (id, email, is_anonymous) VALUES ($1, $2, $3)', [id, email, demo]);
        const token = auth.tokenFor({ id, email, demo });
        if (cash !== undefined) await db.query('UPDATE users SET cash_balance = $2, starting_cash = $2 WHERE id = $1', [id, cash]);

        const get = (route) => request('GET', route, { token });
        const post = (route, body) => request('POST', route, { token, body });
        return {
            id, token, get, post,
            buy: (ticker, shares, expectedPrice) => post('/api/buy', { ticker, shares, expectedPrice }),
            sell: (ticker, shares, expectedPrice) => post('/api/sell', { ticker, shares, expectedPrice }),
            openCall: (ticker, { target, stake, hours = 48 }) => post('/api/calls', {
                ticker, targetStars: target, stake, deadline: new Date(Date.now() + hours * 3600_000).toISOString(),
            }),
            calls: async () => (await get('/api/calls')).body.calls,
            account: async () => (await get('/api/account')).body,

            // straight from the database. cash is text, so it's exact to the cent
            cash: async () => (await db.query('SELECT cash_balance FROM users WHERE id = $1', [id])).rows[0].cash_balance,
            holding: async (ticker) => (await db.query(
                'SELECT shares, average_price FROM portfolios WHERE user_id = $1 AND ticker = $2', [id, ticker]
            )).rows[0] || null,
            trades: async () => (await db.query(
                'SELECT ticker, action, shares, execution_price FROM transactions WHERE user_id = $1 ORDER BY created_at', [id]
            )).rows,
        };
    }

    // lists a repo. the defaults are an active main listing that hasn't been priced yet
    async function addRepo(ticker, repo = {}) {
        const {
            price = 10, stars = 10000, source = 'worker', active = true, category = 'Rust and C++', nodeId = null,
            name = ticker, version = PRICING_VERSION,
        } = repo;
        await db.query(
            `INSERT INTO repositories (ticker, current_price, raw_stars, source, is_active, category,
                                       github_node_id, github_name, pricing_version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [ticker, price, stars, source, active, category, nodeId, name, version]
        );
    }

    // puts a repo on github under its name, and under any old names that lead to it
    function onGitHub(name, { nodeId, stars = 0, daysOld = 1000, oldNames = [] }) {
        const repo = {
            full_name: name, node_id: nodeId, stargazers_count: stars, forks_count: 0, subscribers_count: 0,
            open_issues_count: 0, pushed_at: new Date().toISOString(), language: 'Go', private: false,
            created_at: new Date(Date.now() - daysOld * 24 * 3600_000).toISOString(),
        };
        for (const known of [name, ...oldNames]) github.set(known, repo);
    }

    // records what the worker does when it prices a repo: the new numbers on the listing and a
    // point in the history. a price or star count that isn't given stays the same
    async function priceRepo(ticker, { price = null, stars = null } = {}) {
        await db.query(
            `WITH listing AS (
                UPDATE repositories SET current_price = COALESCE($2, current_price),
                                        raw_stars = COALESCE($3, raw_stars),
                                        priced_at = now()
                WHERE ticker = $1 RETURNING *
             )
             INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
             SELECT ticker, current_price, raw_stars, pricing_version, priced_at FROM listing`,
            [ticker, price, stars]
        );
    }

    // makes everything recorded so far `hours` older, as if that much time had passed
    async function elapse(hours) {
        await db.query(`
            UPDATE price_history SET created_at = created_at - interval '1 hour' * ${Number(hours)};
            UPDATE repositories SET priced_at = priced_at - interval '1 hour' * ${Number(hours)};
            UPDATE calls SET created_at = created_at - interval '1 hour' * ${Number(hours)},
                             deadline = deadline - interval '1 hour' * ${Number(hours)};
            UPDATE transactions SET created_at = created_at - interval '1 hour' * ${Number(hours)};
            UPDATE auth.users SET created_at = created_at - interval '1 hour' * ${Number(hours)},
                                  email_change_sent_at = email_change_sent_at - interval '1 hour' * ${Number(hours)};
        `);
    }

    // what supabase does when someone in a demo account confirms an email address
    const confirmEmail = (user, on = db) =>
        on.query('UPDATE auth.users SET is_anonymous = false, email = $2 WHERE id = $1', [user.id, `${user.id}@example.test`]);

    const scheduled = (route) => async (secret = CRON_SECRET) =>
        (await request('POST', route, { headers: { 'x-cron-secret': secret } })).body;
    const settle = scheduled('/api/calls/settle');
    const removeDemos = scheduled('/api/demo/cleanup');

    // moves the ledger's clock ahead, for what it keeps for a while
    async function passTime(ms) {
        server.child.send({ pass: ms });
        await once(server.child, 'message');
    }

    // the board once the ledger's five second cache has run out
    async function discovery() {
        await passTime(5000);
        return (await request('GET', '/api/discovery')).body;
    }

    // waits until `count` of the ledger's queries are waiting on a lock. a busy computer can take
    // seconds to get there, and after ten the ledger gives up on the first of them
    async function waiting(count) {
        const until = Date.now() + 8000;
        for (;;) {
            const res = await db.query(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'`
            );
            const { n } = res.rows[0];
            if (n >= count) return;
            if (Date.now() > until) throw new Error(`Expected ${count} queries waiting on a lock, and there are ${n}.`);
            await sleep(20);
        }
    }

    // closes the ledger's connections from the database's side and waits until they're gone.
    // returns how many there were
    async function dropConnections() {
        const theirs = 'FROM pg_stat_activity WHERE datname = current_database() AND application_name <> $1';
        const dropped = await db.query(`SELECT pg_terminate_backend(pid) ${theirs}`, [TEST_APP]);
        for (let i = 0; i < 100; i++) {
            const open = await db.query(`SELECT 1 ${theirs}`, [TEST_APP]);
            if (open.rowCount === 0) return dropped.rowCount;
            await sleep(20);
        }
        throw new Error("The ledger's connections are still open.");
    }

    // locks an account's row like a trade does, and returns the function that lets go
    async function lockAccount(user) {
        const client = await db.connect();
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id]);
        return async () => {
            await client.query('COMMIT');
            client.release();
        };
    }

    // sends requests that all reach the account's row while it's locked, then lets them race
    // for it. returns the responses in order
    async function atOnce(user, sends) {
        if (sends.length > POOL_SIZE) throw new Error(`The ledger only runs ${POOL_SIZE} queries at once.`);
        const unlock = await lockAccount(user);
        const responses = Promise.all(sends.map((send) => send()));
        try { await waiting(sends.length); } finally { await unlock(); }
        return responses;
    }

    // sends requests that each look up a repo, and holds github's answers until it has been asked
    // for all of them. returns the responses in order
    async function lookUpAtOnce(sends) {
        const before = githubApi.asked;
        let answer;
        githubApi.ready = new Promise((resolve) => { answer = resolve; });
        const responses = Promise.all(sends.map((send) => send()));
        try {
            for (const until = Date.now() + 8000; githubApi.asked - before < sends.length;) {
                if (Date.now() > until) throw new Error(`GitHub was asked for ${githubApi.asked - before} of ${sends.length} repos.`);
                await sleep(20);
            }
        } finally {
            answer();
        }
        return responses;
    }

    // how many repos github has been asked about
    const lookups = () => githubApi.asked;

    // empties every table, and github
    const reset = () => {
        github.clear();
        return db.query('TRUNCATE auth.users, repositories, transactions, price_history, price_adjustments CASCADE');
    };

    return {
        base: server.base, db, auth, proxy, settings, request, signUp, confirmEmail, addRepo, onGitHub, priceRepo,
        elapse, settle, removeDemos, passTime, discovery, waiting, dropConnections, lockAccount, atOnce, lookUpAtOnce,
        lookups, reset, stop,
    };
}

// one ledger for all the tests in a file, with empty tables before each one. `options` are for
// startLedger()
function useLedger(options) {
    const ledger = {};
    before(async () => { Object.assign(ledger, await startLedger(options)); });
    beforeEach(() => ledger.reset());
    after(() => ledger.stop?.());
    return ledger;
}

module.exports = { test, useLedger, createDatabase, migrate, localServer };

// what the ledger's and the worker's logins can do in the database, and what they can't

const assert = require('assert');
const { test, before, after } = require('node:test');
const { randomUUID } = require('crypto');
const { createDatabase, migrate } = require('./harness');

const NOT_ALLOWED = '42501'; // the error for both a missing grant and a row that a policy refuses
const USER = randomUUID();
let database, db;
before(async () => {
    database = await createDatabase();
    db = database.db;
    await migrate(db);
    await db.query('INSERT INTO auth.users (id) VALUES ($1)', [USER]);
    await db.query("INSERT INTO repositories (ticker, current_price) VALUES ('owner/repo', 10)");
    await db.query("INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES ($1, 'owner/repo', 3, 10)", [USER]);
    await db.query(`INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
                    SELECT 'owner/repo', 10, 5, 'PRICING-3', now() - d * interval '1 day' FROM unnest(ARRAY[1, 89, 91]) AS d`);
});
after(() => database?.drop());

// runs a statement as a login, undoes it, and gives the number of rows or the error's code
async function as(login, sql, params) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL ROLE ${login}`);
        return (await client.query(sql, params)).rowCount;
    } catch (error) {
        return error.code;
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
}

test('neither login has rights beyond the ones it was given', async () => {
    const { rows } = await db.query(`
        SELECT rolname FROM pg_roles
        WHERE rolname IN ('trx_ledger', 'trx_worker')
          AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication
               OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_roles.oid))`);
    assert.deepStrictEqual(rows, []);
});

test("neither login can open supabase's sign-in tables", async () => {
    for (const login of ['trx_ledger', 'trx_worker']) {
        assert.strictEqual(await as(login, 'SELECT 1 FROM auth.users'), NOT_ALLOWED);
        assert.strictEqual(await as(login, 'DELETE FROM auth.users'), NOT_ALLOWED);
    }
});

test("the ledger's login can't delete anything, set a price or change a trade", async () => {
    for (const table of ['users', 'portfolios', 'transactions', 'calls', 'user_listings', 'repositories', 'price_history', 'price_adjustments']) {
        assert.strictEqual(await as('trx_ledger', `DELETE FROM ${table}`), NOT_ALLOWED, table);
    }
    for (const change of [
        'UPDATE repositories SET current_price = 1', 'UPDATE repositories SET updated_at = now()', 'UPDATE price_history SET price = 1',
        'UPDATE transactions SET shares = 1', 'UPDATE users SET starting_cash = 1',
        "INSERT INTO repositories (ticker, current_price, source) VALUES ('owner/main', 1, 'worker')",
    ]) assert.strictEqual(await as('trx_ledger', change), NOT_ALLOWED, change);
});

test('but it can lock a listing for an order, and pay an account', async () => {
    assert.strictEqual(await as('trx_ledger', 'SELECT 1 FROM repositories FOR SHARE'), 1);
    assert.strictEqual(await as('trx_ledger', 'UPDATE users SET cash_balance = 5 WHERE id = $1', [USER]), 1);
});

test('its two functions leave full accounts alone, and nobody else can run them', async () => {
    const remove = 'SELECT private.remove_demo_accounts($1, 0, 0, 10)';
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE trx_ledger');
        assert.deepStrictEqual((await client.query(remove, [USER])).rows, [{ remove_demo_accounts: 0 }]);
        assert.deepStrictEqual((await client.query(remove, [null])).rows, [{ remove_demo_accounts: 0 }]);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
    for (const login of ['trx_worker', 'anon', 'authenticated']) {
        assert.strictEqual(await as(login, remove, [USER]), NOT_ALLOWED, login);
        assert.strictEqual(await as(login, 'SELECT private.hold_account($1)', [USER]), NOT_ALLOWED, login);
    }
});

test("the worker's login can't see accounts, trades or whose a holding is", async () => {
    for (const query of [
        'SELECT 1 FROM users', 'SELECT 1 FROM transactions', 'SELECT 1 FROM user_listings',
        'SELECT user_id FROM portfolios', 'SELECT user_id FROM calls', 'SELECT stake FROM calls',
        'UPDATE portfolios SET shares = 1', 'UPDATE users SET cash_balance = 1', 'DELETE FROM repositories',
    ]) assert.strictEqual(await as('trx_worker', query), NOT_ALLOWED, query);
    assert.strictEqual(await as('trx_worker', 'SELECT ticker, shares FROM portfolios'), 1);
});

test('and it can only delete prices from more than 90 days ago', async () => {
    assert.strictEqual(await as('trx_worker', 'DELETE FROM price_history'), 1);
    assert.strictEqual(await as('trx_worker', 'UPDATE price_history SET id = gen_random_uuid()'), NOT_ALLOWED);
});

// builds a database from migrations/ and checks what comes out

const assert = require('assert');
const { test, before, after } = require('node:test');
const { randomUUID } = require('crypto');
const { createDatabase, migrate, localServer } = require('./harness');

let database, db;
before(async () => {
    database = await createDatabase();
    db = database.db;
    await migrate(db);
});
after(() => database?.drop());

const rows = async (sql, params) => (await db.query(sql, params)).rows;

// every column, constraint, index, policy, function and trigger, as text
async function describeSchema() {
    const found = await rows(`
        SELECT c.oid::regclass || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
               || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
               || COALESCE(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS line
        FROM pg_class c
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        UNION ALL
        SELECT conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
        FROM pg_constraint WHERE connamespace = 'public'::regnamespace
        UNION ALL
        SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
        UNION ALL
        SELECT tablename || ' ' || policyname || ' ' || cmd || ' ' || qual FROM pg_policies WHERE schemaname = 'public'
        UNION ALL
        SELECT pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        UNION ALL
        SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
        ORDER BY 1`);
    return found.map((r) => r.line);
}

test('running every migration a second time changes nothing', async () => {
    const id = randomUUID();
    await db.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
    await db.query('UPDATE users SET cash_balance = 12.34 WHERE id = $1', [id]);
    await db.query(`INSERT INTO repositories (ticker, current_price, category, source) VALUES
        ('owner/a', 1, 'Machine learning', 'worker'), ('owner/b', 1, 'Rust and C++', 'worker'),
        ('owner/c', 1, 'TypeScript and JavaScript', 'worker'), ('owner/d', 1, 'New repos', 'worker'),
        ('owner/e', 1, 'More repos', 'worker'), ('owner/f', 1, 'Go', 'user')`);
    const schema = await describeSchema();
    const users = await rows('SELECT * FROM users ORDER BY id');
    const listings = await rows('SELECT * FROM repositories ORDER BY ticker');

    await migrate(db);
    assert.deepStrictEqual(await rows('SELECT * FROM users ORDER BY id'), users);
    assert.deepStrictEqual(await rows('SELECT * FROM repositories ORDER BY ticker'), listings);
    assert.deepStrictEqual(await describeSchema(), schema);
});

test('signing up opens an account with $100,000, and deleting the user removes it', async () => {
    const id = randomUUID();
    await db.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
    assert.deepStrictEqual(await rows('SELECT cash_balance FROM users WHERE id = $1', [id]), [{ cash_balance: '100000.00' }]);
    await db.query('DELETE FROM auth.users WHERE id = $1', [id]);
    assert.deepStrictEqual(await rows('SELECT 1 FROM users WHERE id = $1', [id]), []);
});

test('every table has row level security on', async () => {
    const open = await rows(`SELECT relname FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT relrowsecurity`);
    assert.deepStrictEqual(open, []);
});

test('the browser roles can read calls and nothing else', async () => {
    const grants = await rows(`SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')`);
    assert.deepStrictEqual(grants, [{ table_name: 'calls', grantee: 'authenticated', privilege_type: 'SELECT' }]);
});

test("the browser roles can't run a function or use a sequence, including ones added later", async () => {
    // a new function or sequence would show up here with the rights it starts with
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query('CREATE FUNCTION public.added_later() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$');
        await client.query('CREATE SEQUENCE public.numbers_added_later');
        const { rows: functions } = await client.query(`SELECT proname, role FROM pg_proc,
            unnest(ARRAY['anon', 'authenticated']) AS role
            WHERE pronamespace = 'public'::regnamespace AND has_function_privilege(role, oid, 'EXECUTE')`);
        const { rows: sequences } = await client.query(`SELECT relname, role FROM pg_class,
            unnest(ARRAY['anon', 'authenticated']) AS role
            WHERE relnamespace = 'public'::regnamespace AND relkind = 'S'
              AND has_sequence_privilege(role, oid, 'USAGE, SELECT, UPDATE')`);
        assert.deepStrictEqual([functions, sequences], [[], []]);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test("signing up opens an account when the role that adds the user can't run the trigger's function", async () => {
    const id = randomUUID();
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query('GRANT INSERT ON auth.users TO authenticated');
        await client.query('SET LOCAL ROLE authenticated');
        await client.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
        await client.query('RESET ROLE');
        const { rows: opened } = await client.query('SELECT cash_balance FROM users WHERE id = $1', [id]);
        assert.deepStrictEqual(opened, [{ cash_balance: '100000.00' }]);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test('a signed-in user reading calls directly only sees their own', async () => {
    const [mine, theirs] = [randomUUID(), randomUUID()];
    for (const id of [mine, theirs]) {
        await db.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
        await db.query(
            "INSERT INTO calls (user_id, ticker, target_stars, stake, deadline) VALUES ($1, 'owner/repo', 100, 10, now())", [id]
        );
    }
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE authenticated');
        await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [mine]);
        assert.deepStrictEqual((await client.query('SELECT user_id FROM calls')).rows, [{ user_id: mine }]);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test('every policy looks up the signed-in user once per query, not once per row', async () => {
    // "( SELECT auth.uid() AS uid)" is how postgres prints the subquery that runs once
    const perRow = await rows(`SELECT policyname FROM pg_policies WHERE schemaname = 'public'
        AND replace(concat(qual, with_check), '( SELECT auth.uid() AS uid)', '') LIKE '%auth.uid()%'`);
    assert.deepStrictEqual(perRow, []);
});

test('every foreign key has an index that starts with its columns', async () => {
    const missing = await rows(`
        SELECT conrelid::regclass || ' ' || pg_get_constraintdef(c.oid) AS key FROM pg_constraint c
        WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND NOT EXISTS (
            SELECT 1 FROM pg_index i
            WHERE i.indrelid = c.conrelid AND i.indisvalid AND i.indpred IS NULL
              AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey
        )`);
    assert.deepStrictEqual(missing, []);
});

test('the integration tests refuse a database that is not local', async () => {
    const remote = [
        'postgres://postgres:pw@db.example.supabase.co:5432/postgres',
        'postgres://postgres@localhost.example.com/postgres',
        'postgres://postgres@localhost:55432/postgres?host=db.example.supabase.co',
        'postgres://localhost@db.example.com/localhost',
    ];
    for (const url of remote) {
        assert.throws(() => localServer(url), /only run against a local Postgres/, url);
        await assert.rejects(createDatabase(url), /only run against a local Postgres/, url);
    }
    assert.strictEqual(localServer('postgres://postgres@127.0.0.1:55432/postgres').host, '127.0.0.1');
});

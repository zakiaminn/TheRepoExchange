-- a login for the ledger and one for the worker, each with only what it uses. until now both have
-- signed in as postgres, which can read and change everything. nobody can sign in with these until
-- they've been given a password, so running this changes nothing for what's live.
-- run it before the ledger that calls the two functions below ships.
-- a table, column or function that's added later has to be given to them too.
-- safe to run more than once.

DO $$ BEGIN CREATE ROLE trx_ledger LOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE trx_worker LOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;

-- what each login can do. every line becomes a grant on the columns, or all of them, and a policy
-- for the rows. to lock a row, postgres wants the right to update one of its columns. where a login
-- locks rows that it never changes, `writes` is false, so an update fails
DO $$
DECLARE
    access record;
BEGIN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM trx_ledger, trx_worker;

    FOR access IN SELECT * FROM (VALUES
        ('trx_ledger', 'users',             'SELECT', NULL,                                        'true', NULL),
        ('trx_ledger', 'users',             'UPDATE', 'cash_balance',                              'true', 'true'),
        ('trx_ledger', 'portfolios',        'SELECT', NULL,                                        'true', NULL),
        ('trx_ledger', 'portfolios',        'INSERT', NULL,                                        NULL,   'true'),
        ('trx_ledger', 'portfolios',        'UPDATE', 'shares, average_price',                     'true', 'true'),
        ('trx_ledger', 'transactions',      'SELECT', NULL,                                        'true', NULL),
        ('trx_ledger', 'transactions',      'INSERT', NULL,                                        NULL,   'true'),
        ('trx_ledger', 'calls',             'SELECT', NULL,                                        'true', NULL),
        ('trx_ledger', 'calls',             'INSERT', NULL,                                        NULL,   'true'),
        ('trx_ledger', 'calls',             'UPDATE', 'status, payout, resolved_at, resolved_stars', 'true', 'true'),
        ('trx_ledger', 'user_listings',     'SELECT', NULL,                                        'true', NULL),
        ('trx_ledger', 'user_listings',     'INSERT', NULL,                                        NULL,   'true'),
        ('trx_ledger', 'repositories',      'SELECT', NULL,                                        'true', NULL),
        ('trx_ledger', 'repositories',      'INSERT', NULL,                                        NULL,   $w$source = 'user'$w$),
        ('trx_ledger', 'repositories',      'UPDATE', 'updated_at',                                'true', 'false'),
        ('trx_ledger', 'price_history',     'SELECT', NULL,                                        'true', NULL),
        ('trx_ledger', 'price_history',     'INSERT', NULL,                                        NULL,   'true'),
        ('trx_ledger', 'price_adjustments', 'SELECT', NULL,                                        'true', NULL),

        ('trx_worker', 'repositories',      'SELECT', NULL,                                        'true', NULL),
        ('trx_worker', 'repositories',      'INSERT', NULL,                                        NULL,   'true'),
        ('trx_worker', 'repositories',      'UPDATE', NULL,                                        'true', 'true'),
        ('trx_worker', 'price_history',     'SELECT', NULL,                                        'true', NULL),
        ('trx_worker', 'price_history',     'INSERT', NULL,                                        NULL,   'true'),
        -- the same 90 days as in data-engine/thin_history.sql
        ('trx_worker', 'price_history',     'UPDATE', 'id', $w$created_at < now() - interval '90 days'$w$,  'false'),
        ('trx_worker', 'price_history',     'DELETE', NULL, $w$created_at < now() - interval '90 days'$w$,  NULL),
        ('trx_worker', 'price_adjustments', 'INSERT', NULL,                                        NULL,   'true'),
        ('trx_worker', 'portfolios',        'SELECT', 'ticker, shares, average_price',             'true', NULL),
        ('trx_worker', 'portfolios',        'UPDATE', 'average_price',                             'true', 'true'),
        ('trx_worker', 'calls',             'SELECT', 'ticker, status, deadline',                  'true', NULL)
    ) AS list (login, tab, command, cols, covers, writes)
    LOOP
        EXECUTE format('GRANT %s%s ON public.%I TO %I',
                       access.command, ' (' || access.cols || ')', access.tab, access.login);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', access.login || '_' || lower(access.command), access.tab);
        EXECUTE format('CREATE POLICY %I ON public.%I FOR %s TO %I%s%s',
                       access.login || '_' || lower(access.command), access.tab, access.command, access.login,
                       ' USING (' || access.covers || ')', ' WITH CHECK (' || access.writes || ')');
    END LOOP;
END $$;

-- on supabase, postgres can lock and delete rows in auth.users but can't pass that on. these two
-- functions run as postgres and do only what the ledger needs there. supabase's api doesn't serve
-- this schema
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO trx_ledger;

-- removes demo accounts and everything tied to them: `account`, or up to `at_most` of those older than
-- `days`, unless they were sent a confirmation email in the last `confirming_days`. returns how many went.
--
-- the supabase row is locked first. one that's becoming a full account holds that lock, and once it
-- lets go the row isn't anonymous any more, so it doesn't match
CREATE OR REPLACE FUNCTION private.remove_demo_accounts(account uuid, days int, confirming_days int, at_most int)
 RETURNS int
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
DECLARE
    accounts uuid[];
    added text[];
    unused text[];
BEGIN
    SELECT array_agg(id) INTO accounts FROM (
        SELECT id FROM auth.users
        WHERE is_anonymous AND CASE WHEN account IS NOT NULL THEN id = account ELSE
              created_at < now() - make_interval(days => days)
              AND (email_change_sent_at IS NULL OR email_change_sent_at < now() - make_interval(days => confirming_days)) END
        ORDER BY created_at LIMIT at_most
        FOR UPDATE
    ) demos;
    IF accounts IS NULL THEN RETURN 0; END IF;

    -- calls before accounts, the order settlement locks them in. an order that's already running
    -- finishes first, and a later one finds no account
    PERFORM 1 FROM public.calls WHERE user_id = ANY (accounts) ORDER BY id FOR UPDATE;
    PERFORM 1 FROM public.users WHERE id = ANY (accounts) ORDER BY id FOR UPDATE;

    SELECT array_agg(DISTINCT r.ticker) INTO added
    FROM public.user_listings ul JOIN public.repositories r ON r.ticker = ul.ticker
    WHERE ul.user_id = ANY (accounts) AND r.source = 'user';

    -- trades have no foreign key to the account. everything else goes with the supabase user
    DELETE FROM public.transactions WHERE user_id = ANY (accounts);
    DELETE FROM auth.users WHERE id = ANY (accounts) AND is_anonymous;

    -- takes down repos added from the app that no account has any more, so the worker doesn't go on
    -- pricing them. they're locked before the check, so nobody can add one in between
    PERFORM 1 FROM public.repositories WHERE ticker = ANY (added) ORDER BY ticker FOR UPDATE;
    WITH gone AS (
        DELETE FROM public.repositories r
        WHERE r.ticker = ANY (added) AND r.source = 'user'
          AND NOT EXISTS (SELECT 1 FROM public.user_listings WHERE ticker = r.ticker)
          AND NOT EXISTS (SELECT 1 FROM public.portfolios WHERE ticker = r.ticker)
          AND NOT EXISTS (SELECT 1 FROM public.transactions WHERE ticker = r.ticker)
          AND NOT EXISTS (SELECT 1 FROM public.calls WHERE ticker = r.ticker)
        RETURNING r.ticker
    )
    SELECT array_agg(ticker) INTO unused FROM gone;
    DELETE FROM public.price_history WHERE ticker = ANY (unused);
    DELETE FROM public.price_adjustments WHERE ticker = ANY (unused);
    RETURN cardinality(accounts);
END;
$function$;

-- keeps an account's supabase row from being removed until the transaction ends. it fails right away
-- if something else has the row
CREATE OR REPLACE FUNCTION private.hold_account(account uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
BEGIN
    PERFORM 1 FROM auth.users WHERE id = account FOR KEY SHARE NOWAIT;
END;
$function$;

REVOKE ALL ON FUNCTION private.remove_demo_accounts(uuid, int, int, int), private.hold_account(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.remove_demo_accounts(uuid, int, int, int), private.hold_account(uuid) TO trx_ledger;

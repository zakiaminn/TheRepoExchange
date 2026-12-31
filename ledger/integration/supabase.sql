-- the parts of a supabase project that the migrations use, for a plain postgres: the browser
-- roles, the auth schema, and supabase's default of granting everything new to those roles.
-- safe to run more than once.

-- roles belong to the whole server, so test files running side by side can race to create them
DO $$ BEGIN CREATE ROLE anon NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (
    id                   uuid PRIMARY KEY,
    email                text,
    is_anonymous         boolean NOT NULL DEFAULT false,
    created_at           timestamptz DEFAULT now(),
    email_change_sent_at timestamptz
);

-- the signed-in user's id, which supabase puts in this setting for each request
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;

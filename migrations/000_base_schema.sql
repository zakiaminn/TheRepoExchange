-- the tables the app started with, before 001: accounts, listings, holdings, trades and
-- prices, plus the trigger that opens an account when someone signs up. it needs supabase's
-- auth schema. later migrations add the rest, including the current starting balance.
-- safe to run more than once.

-- one row per supabase user, holding their simulated cash
CREATE TABLE IF NOT EXISTS public.users (
    id           uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
    cash_balance numeric(15, 2) DEFAULT 10000.00
);

-- one row per listed repo, with its latest price. the ticker is "owner/repo"
CREATE TABLE IF NOT EXISTS public.repositories (
    ticker        text PRIMARY KEY,
    current_price numeric(10, 2) NOT NULL,
    updated_at    timestamptz DEFAULT now(),
    description   text,
    category      varchar(100),
    raw_stars     integer DEFAULT 0,
    is_active     boolean DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_repositories_category ON public.repositories (category);

-- what each account holds, and the average price paid for it
CREATE TABLE IF NOT EXISTS public.portfolios (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       uuid REFERENCES public.users (id) ON DELETE CASCADE,
    ticker        varchar(255) NOT NULL,
    shares        integer NOT NULL DEFAULT 0,
    average_price numeric(15, 2) NOT NULL DEFAULT 0.00,
    CONSTRAINT unique_user_ticker UNIQUE (user_id, ticker)
);
CREATE INDEX IF NOT EXISTS idx_portfolios_user_id ON public.portfolios (user_id);

-- every filled order. it has no foreign key to users, so the log outlives a deleted account
CREATE TABLE IF NOT EXISTS public.transactions (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         uuid,
    ticker          text REFERENCES public.repositories (ticker) ON DELETE CASCADE,
    action          text NOT NULL CHECK (action IN ('BUY', 'SELL')),
    shares          integer NOT NULL CHECK (shares > 0),
    execution_price numeric(10, 2) NOT NULL,
    created_at      timestamptz DEFAULT now()
);

-- every price a listing has had, newest first in the index
CREATE TABLE IF NOT EXISTS public.price_history (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ticker     varchar(255) NOT NULL,
    price      numeric(15, 2) NOT NULL,
    created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_price_history_ticker_time ON public.price_history (ticker, created_at DESC);

-- with row level security on and no policies, only the ledger and the worker can read these
ALTER TABLE public.users         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repositories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portfolios    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transactions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_history ENABLE ROW LEVEL SECURITY;

-- opens an account when supabase creates a user. both are only created when missing, so a
-- second run keeps the version from 005 and 006
DO $do$
BEGIN
    IF to_regprocedure('public.handle_new_user()') IS NULL THEN
        CREATE FUNCTION public.handle_new_user()
         RETURNS trigger
         LANGUAGE plpgsql
         SECURITY DEFINER
        AS $function$
        BEGIN
          INSERT INTO public.users (id, cash_balance)
          VALUES (new.id, 10000.00);
          RETURN new;
        END;
        $function$;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'on_auth_user_created' AND tgrelid = 'auth.users'::regclass
    ) THEN
        CREATE TRIGGER on_auth_user_created
            AFTER INSERT ON auth.users
            FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
    END IF;
END
$do$;

-- drops an index that repeats another, adds the two that were missing on foreign keys, and has
-- the calls policy look up the signed-in user once per query. nothing breaks without it.
-- safe to run more than once.

-- unique_user_ticker starts with user_id too, so it already finds an account's holdings. trades
-- lock this table before the next two, and the same order here means they can't deadlock
DROP INDEX IF EXISTS idx_portfolios_user_id;

-- deleting or renaming a listing checks both tables for its ticker
CREATE INDEX IF NOT EXISTS idx_transactions_ticker ON transactions (ticker);
CREATE INDEX IF NOT EXISTS idx_user_listings_ticker ON user_listings (ticker);

-- same rule as in 004, an account can only read its own calls. as a subquery, auth.uid() runs
-- once per query and not once per row
ALTER POLICY calls_select_own ON calls USING ((SELECT auth.uid()) = user_id);

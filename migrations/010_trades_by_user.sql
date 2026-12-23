-- the ledger adds up an account's recent purchases on every buy. this index finds them without
-- reading the whole trade log. nothing breaks without it.
-- safe to run more than once.

CREATE INDEX IF NOT EXISTS idx_transactions_user_time ON transactions (user_id, created_at DESC);

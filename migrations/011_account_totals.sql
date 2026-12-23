-- what the portfolio page needs to split an account's gain or loss into parts that add up: the
-- cash each account started with, exact average prices, and what sold shares had cost.
-- run it before the ledger that reads these columns ships. the ledger from before it keeps
-- working, but it rounds average prices and doesn't record what its sales cost, so run this
-- once more when the new one is live.
-- safe to run more than once.

-- the cash an account opened with: $10,000 before migration 005, $100,000 since. every change
-- to a balance is a trade or a call, so undoing them all gives it back
ALTER TABLE users ADD COLUMN IF NOT EXISTS starting_cash numeric(15, 2);
UPDATE users u SET starting_cash = u.cash_balance
    + COALESCE((SELECT sum(CASE t.action WHEN 'BUY' THEN 1 ELSE -1 END * t.shares * t.execution_price)
                FROM transactions t WHERE t.user_id = u.id), 0)
    + COALESCE((SELECT sum(c.stake - COALESCE(c.payout, 0)) FROM calls c WHERE c.user_id = u.id), 0)
WHERE starting_cash IS NULL;
ALTER TABLE users ALTER COLUMN starting_cash SET DEFAULT 100000.00;
ALTER TABLE users ALTER COLUMN starting_cash SET NOT NULL;

-- the average price paid, no longer rounded to the cent
ALTER TABLE portfolios ALTER COLUMN average_price TYPE numeric;

-- on a sale, what the shares sold had cost: their number times the average price at the time. a
-- formula change scales average_price, but never this. null when it can't be worked out
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS cost numeric;

-- replays every holding's trades to fill in `cost` on earlier sales and to undo the rounding in
-- average_price. shares held when PRICING-2 came in had their average scaled (see
-- data-engine/backfill.py), so from there on the average is a * scale + b, where a is the average
-- before it and b comes from later buys. price_adjustments has the scale for shares bought since
-- 27 august, when the formula before that came in. for older ones it's worked out from the
-- average on record, and the cost stays null when the holding has been sold out and bought
-- again. later switches (see data-engine/switch_pricing.py) scaled every share held by the exact
-- ratio of the two prices. a holding that doesn't match its trades is left alone
DO $$
DECLARE
    holding record;
    step record;
    held int;
    a numeric;
    b numeric;
    buys int;
    old_buy boolean;
    scales numeric[];   -- one for each time the holding was opened
    sales uuid[];
    sale_opening int[];
    sale_a numeric[];
    sale_b numeric[];
    n int;
    average numeric;
    slack numeric;
BEGIN
    FOR holding IN SELECT * FROM portfolios FOR UPDATE LOOP
        held := 0; n := 0; scales := '{}';
        sales := '{}'; sale_opening := '{}'; sale_a := '{}'; sale_b := '{}';

        FOR step IN
            SELECT * FROM (
                SELECT id, action, shares, execution_price AS price, cost, created_at AS at FROM transactions
                WHERE user_id = holding.user_id AND ticker = holding.ticker
                UNION ALL
                SELECT NULL, 'SWITCH', NULL, ratio, NULL, switched_at FROM price_adjustments
                WHERE ticker = holding.ticker AND to_version = 'PRICING-2'
                UNION ALL
                SELECT NULL, 'SCALE', NULL, new_price / old_price, NULL, switched_at FROM price_adjustments
                WHERE ticker = holding.ticker AND to_version <> 'PRICING-2'
            ) steps
            ORDER BY at, action NOT IN ('SWITCH', 'SCALE'), action, id
        LOOP
            IF step.action = 'SWITCH' THEN
                IF held > 0 THEN
                    a := b;
                    b := 0;
                    IF NOT old_buy THEN scales[n] := step.price; END IF;
                END IF;
            ELSIF step.action = 'SCALE' THEN
                a := a * step.price;
                b := b * step.price;
            ELSIF step.action = 'BUY' THEN
                IF held = 0 THEN
                    n := n + 1;
                    scales[n] := NULL; a := 0; b := 0; buys := 0; old_buy := FALSE;
                END IF;
                a := held * a / (held + step.shares);
                b := (held * b + step.shares * step.price) / (held + step.shares);
                held := held + step.shares;
                buys := buys + 1;
                old_buy := old_buy OR step.at < '2026-08-27 16:00+00';
            ELSE
                held := held - step.shares;
                EXIT WHEN held < 0;
                IF step.cost IS NULL THEN
                    sales := sales || step.id;
                    sale_opening := sale_opening || n;
                    sale_a := sale_a || step.shares * a;
                    sale_b := sale_b || step.shares * b;
                END IF;
            END IF;
        END LOOP;
        CONTINUE WHEN n = 0 OR held <> holding.shares;

        -- each buy, and the scaling, could round the average by half a cent
        slack := 0.005 * (buys + 1);
        average := b + a * scales[n];
        IF a > 0 AND (average IS NULL OR abs(average - holding.average_price) > slack) THEN
            scales[n] := (holding.average_price - b) / a;
            average := holding.average_price;
        ELSIF a = 0 THEN
            average := b;
        END IF;

        IF abs(average - holding.average_price) > slack THEN
            n := n - 1; -- the current shares don't match their trades, but earlier ones can
        ELSIF abs(average - holding.average_price) > 0.000001 THEN
            UPDATE portfolios SET average_price = average WHERE id = holding.id;
        END IF;

        UPDATE transactions t
        SET cost = s.from_b + CASE WHEN s.from_a = 0 THEN 0 ELSE s.from_a * scales[s.opening] END
        FROM unnest(sales, sale_opening, sale_a, sale_b) AS s(id, opening, from_a, from_b)
        WHERE t.id = s.id AND s.opening <= n AND (s.from_a = 0 OR scales[s.opening] > 0);
    END LOOP;
END
$$;

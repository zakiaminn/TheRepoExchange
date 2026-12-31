-- deletes one listing's prices from more than 90 days ago, except the last one of each day, which
-- is the one its chart draws. days start at midnight in the database's time zone, like the chart's.
-- the worker runs it, and ledger/integration/thinning.test.js checks that the site shows the same
-- afterwards. it passes over rows that something else has locked, so two runs at once split the work.
DELETE FROM price_history WHERE id IN (
    SELECT h.id
    FROM price_history h
    WHERE h.ticker = %(ticker)s
      AND h.pricing_version IS NOT NULL
      AND h.created_at < LEAST(
          now() - interval '90 days',
          -- the star counts an inactive listing's last price came from, up to a week before it. its
          -- page shows them, and a new formula reads them again. any reading from before the eighth
          -- day that's still needed is the last one of its day
          (SELECT priced_at - interval '8 days' FROM repositories WHERE ticker = %(ticker)s),
          -- the 10 prices in the sparkline of a listing that comes back
          COALESCE((SELECT created_at FROM price_history
                    WHERE ticker = %(ticker)s AND pricing_version IS NOT NULL
                    ORDER BY created_at DESC OFFSET 9 LIMIT 1), '-infinity'),
          -- what an open call is judged on: its repo's first star count after the deadline, and the
          -- hours the main listings were priced in since then
          (SELECT min(deadline) FROM calls WHERE status = 'open')
      )
      -- there's a later price from the same day, with a star count if this one has one. this is one
      -- index lookup for each row
      AND (
          SELECT TRUE FROM price_history later
          WHERE later.ticker = h.ticker AND later.pricing_version IS NOT NULL
            AND later.created_at > h.created_at AND later.created_at < h.created_at::date + 1
            AND (later.stars IS NOT NULL OR h.stars IS NULL)
          LIMIT 1
      )
    ORDER BY h.created_at
    LIMIT 1000
    FOR UPDATE OF h SKIP LOCKED
)

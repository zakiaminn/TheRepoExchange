-- what PRICING-3 needs. its price depends on how many stars a repo had a day and a week before,
-- so a listing keeps the two counts its price was worked out with, and the day its repo was
-- created, which stands in for readings from before it was listed.
-- run it before the ledger and the worker that price with PRICING-3 ship. it changes nothing for
-- the ones from before it.
-- safe to run more than once.

ALTER TABLE repositories
  ADD COLUMN IF NOT EXISTS stars_day_ago   integer,
  ADD COLUMN IF NOT EXISTS stars_week_ago  integer,
  ADD COLUMN IF NOT EXISTS repo_created_at timestamptz;

-- a trade that waits for its listing to change formula is timed after the change, not from when
-- it started waiting
ALTER TABLE transactions ALTER COLUMN created_at SET DEFAULT clock_timestamp();

-- a listing's holders have their entry prices scaled when it moves to PRICING-3 (see
-- data-engine/switch_pricing.py). a pass that's still running the older worker can't put a
-- PRICING-2 price back on it after that: the update fails and that worker skips the listing.
-- going back on purpose sets trx.switching_back first
CREATE OR REPLACE FUNCTION public.keep_pricing_version()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path = ''
AS $function$
BEGIN
  IF OLD.pricing_version = 'PRICING-3' AND NEW.pricing_version = 'PRICING-2'
     AND current_setting('trx.switching_back', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION '% is priced with PRICING-3 and can''t take a PRICING-2 price', OLD.ticker;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS keep_pricing_version ON repositories;
CREATE TRIGGER keep_pricing_version
  BEFORE UPDATE OF pricing_version ON repositories
  FOR EACH ROW EXECUTE FUNCTION public.keep_pricing_version();

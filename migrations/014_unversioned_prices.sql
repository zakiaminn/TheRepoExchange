-- deletes the prices from 18 april to 25 september 2026 that don't say which formula they came
-- from: 412,039 rows on the live database. charts leave them out, and none has a star count, so no
-- price or call uses them. only an export can bring them back.
-- it stops and deletes nothing if one of them has a star count or is newer than 25 september, or
-- if there are more than 412,039.
-- safe to run more than once.

DO $$
DECLARE
    found   bigint;
    starred bigint;
    newer   bigint;
BEGIN
    SELECT count(*), count(stars), count(*) FILTER (WHERE (created_at < '2026-09-26 00:00+00') IS NOT TRUE)
    INTO found, starred, newer
    FROM price_history WHERE pricing_version IS NULL;

    IF starred > 0 OR newer > 0 OR found > 412039 THEN
        RAISE EXCEPTION 'nothing was deleted: of % prices without a version (412039 expected at most), % have a star count and % are newer than 25 september 2026 or have no date',
            found, starred, newer;
    END IF;

    DELETE FROM price_history
    WHERE pricing_version IS NULL AND stars IS NULL AND created_at < '2026-09-26 00:00+00';
END $$;

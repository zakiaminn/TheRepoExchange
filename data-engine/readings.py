"""a listing's star counts from a day and a week before a price, out of the readings the worker
keeps in price_history."""

from pricing import past_stars

# the readings on either side of each moment
AROUND = """
    SELECT d.days, b.created_at, b.stars, a.created_at, a.stars
    FROM (VALUES (1), (7)) AS d (days)
    LEFT JOIN LATERAL (
        SELECT created_at, stars FROM price_history
        WHERE ticker = %(ticker)s AND stars IS NOT NULL
          AND created_at <= %(at)s::timestamptz - d.days * interval '24 hours'
        ORDER BY created_at DESC LIMIT 1
    ) b ON TRUE
    LEFT JOIN LATERAL (
        SELECT created_at, stars FROM price_history
        WHERE ticker = %(ticker)s AND stars IS NOT NULL
          AND created_at > %(at)s::timestamptz - d.days * interval '24 hours' AND created_at < %(at)s
        ORDER BY created_at LIMIT 1
    ) a ON TRUE
    ORDER BY d.days
"""


def past_counts(cursor, ticker, at, stars, created):
    """the star counts a day and a week before `at`, when the repo had `stars`. a count is None
    if the listing's readings don't reach that far back and the creation date isn't known."""
    cursor.execute(AROUND, {"ticker": ticker, "at": at})
    return [
        past_stars(days, (at, stars), before_at and (before_at, before), after_at and (after_at, after), created)
        for days, before_at, before, after_at, after in cursor.fetchall()
    ]

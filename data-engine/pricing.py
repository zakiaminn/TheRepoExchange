"""the repo pricing formula, the python copy of ledger/pricing.js. both are tested
against the same cases in pricing/fixtures.json. raw numbers in, a price out, no
network, no database.
"""

import math
from datetime import timedelta

PRICING_VERSION = "PRICING-3"

# weights are in dollars.
W_STAR = 0.001
W_FORK = 0.01
W_WATCH = 0.05
W_PR = 1.00
W_ISSUE = 1.00

ISSUE_DRAG_CAP = 0.60   # issue drag can remove at most 60% of gross
BASE_LISTING = 5.00     # every listing starts here
PRICE_FLOOR = 1.00      # marks never price below this

GROWTH_BASE = 0.90      # the growth multiplier of a repo that isn't gaining stars
W_GROWTH = 0.30         # and what it adds per ln(1 + weekly growth in percent)
WEEK_WEIGHT = 0.75      # how much of the weekly pace comes from the last 7 days,
DAY_WEIGHT = 0.25       # and from the last day
GROWTH_MIN_STARS = 5000 # a repo with fewer is measured as if it had this many
GROWTH_CAP = 100.0      # percent a week

# a past star count is a single reading if there's one this close before the moment
READING_REACH = timedelta(hours=3)


def _round_half_up(x):
    """round to the cent, half away from zero, to match js Math.round(x*100)/100 for
    the non-negative prices we deal with. python's built-in round() is banker's
    rounding, which would disagree with the ledger on exact half-cents."""
    return math.floor(x * 100 + 0.5) / 100


def activity(n):
    """open prs and open issues count as ln(1 + n), so a few thousand of either moves the
    price by a few dollars instead of a few thousand."""
    return math.log1p(max(0, n))


def past_stars(days, now, before=None, after=None, created=None):
    """a repo's star count `days` days before `now`, which is a (time, stars) reading like
    `before` and `after`, the readings on either side of that moment. a gap in the readings is
    filled with a straight line. before the first one, the line starts at no stars on the day
    the repo was created. None if there's nothing to go on."""
    at = now[0] - timedelta(days=days)
    if before and at - before[0] <= READING_REACH:
        return before[1]
    start = before or ((created, 0) if created else None)
    if start is None:
        return None
    if at <= start[0]:
        return start[1]
    end = after or now
    part = (at - start[0]).total_seconds() / (end[0] - start[0]).total_seconds()
    return math.floor(start[1] + (end[1] - start[1]) * part + 0.5)


def weekly_growth(stars, stars_day_ago, stars_week_ago):
    """how fast a repo gains stars, in percent of its stars a week, from 0 to 100. three
    quarters of it is the last 7 days and a quarter is the last day times 7. a missing count
    reads as no growth."""
    week = stars - (stars if stars_week_ago is None else stars_week_ago)
    day = stars - (stars if stars_day_ago is None else stars_day_ago)
    pace = WEEK_WEIGHT * week + DAY_WEIGHT * 7 * day
    return min(GROWTH_CAP, max(0.0, 100 * pace / max(stars, GROWTH_MIN_STARS)))


def growth_multiplier(growth):
    """what the size of a repo is multiplied by: 0.90 with no growth, 1.11 at 1% a week."""
    return GROWTH_BASE + W_GROWTH * math.log1p(growth)


def size_value(stars, forks, watchers, open_issues, open_prs):
    """what a repo's totals come to, in dollars, before growth."""
    gross = (BASE_LISTING
             + stars * W_STAR
             + forks * W_FORK
             + watchers * W_WATCH
             + activity(open_prs) * W_PR)
    return gross - min(activity(open_issues) * W_ISSUE, ISSUE_DRAG_CAP * gross)


def compute_price(stars, forks, watchers, open_issues, open_prs, stars_day_ago=None, stars_week_ago=None):
    """a repo's price from its raw metrics. watchers and open_prs can be None, in which case
    they're estimated."""
    stars = stars or 0
    forks = forks or 0
    open_issues = open_issues or 0

    if watchers is None:
        watchers = stars * 0.03
    if open_prs is None:
        est_prs = open_issues * 0.15
        open_prs = est_prs
        open_issues = max(0.0, open_issues - est_prs)

    size = size_value(stars, forks, watchers, open_issues, open_prs)
    price = size * growth_multiplier(weekly_growth(stars, stars_day_ago, stars_week_ago))
    return _round_half_up(max(PRICE_FLOOR, price))

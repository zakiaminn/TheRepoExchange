# The Repo Exchange (TRX)

TRX is a simulated market where GitHub repositories trade like stocks. Every hour, a public formula sets each repo's price from its stars, forks, watchers, open pull requests, open issues and how fast it's gaining stars. You get $100,000 of play money to trade with.

**Live at [therepo.exchange](https://therepo.exchange).** Anyone can browse the listings, and the "Try a demo account" button lets you trade without an email address.

<p>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/listings-dark.webp">
  <img src="docs/listings-light.webp" alt="The listings page: 161 listings, each with its price, its recent move, its star count, a small chart and a Buy button, under buttons to open an account, try a demo account or sign in">
</picture>
</p>

Everything is simulated. The money can't be deposited, withdrawn or transferred, and no listing is a security.

## How it works

The main listings come from four GitHub searches that run every hour: machine learning, Rust and C++, TypeScript and JavaScript, and repos created in the last 30 days. You can also add any public repo. It's priced the same way, and it only shows up on your own listings page.

You buy and sell shares at the current price, up to a [limit](#buying-limits) that depends on the repo's stars. You can also open a [call](#calls), a bet that a repo reaches a star count by a date.

I built it so every number can be checked. Each listing page works its price out line by line, says where every number came from, and adds up to the price you trade at. This is ggml-org/llama.cpp on 23 December 2026:

<p>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/valuation-dark.webp">
  <img src="docs/valuation-light.webp" width="560" alt="The valuation of ggml-org/llama.cpp. The base, stars, forks, watchers and open PRs add up to $476.83, and open issues take off $6.80, which leaves a size of $470.03. Its star counts from 7 days and 1 day before give a growth multiplier of 1.0587, and the price is $497.61.">
</picture>
</p>

If you're here for the engineering, start with these:

- [Buying limits](#buying-limits): an owner can move their own repo's price, so the ledger limits what that can earn.
- [Trades](#trades): how two orders are stopped from spending the same cash.
- [Changing the formula](#changing-the-formula): every price changes at once, and nobody's percentage gain or loss does.
- [Running on the hour](#running-on-the-hour): why pricing stopped for 44 days, and what checks it now.
- [Known issues](#known-issues): what's still wrong, and what gaming a price can still earn.

## Stack

- **Frontend:** Next.js and Tailwind, on Vercel
- **Ledger:** Node and Express, on Render behind Cloudflare. Every database read and write from the browser goes through it.
- **Worker:** Python, run on GitHub Actions. It finds the repos and prices them.
- **Scheduler:** a Cloudflare Worker that starts the hourly jobs
- **Database and auth:** Postgres and Supabase Auth, with Resend for email

## Pricing

A price is the size of a repo times how fast it's growing. The formula is versioned, and this is PRICING-3:

```
gross  = 5.00
       + 0.001 × stars
       + 0.01  × forks
       + 0.05  × watchers
       + 1.00  × ln(1 + open PRs)

size   = gross - min(1.00 × ln(1 + open issues), 0.6 × gross)

pace   = 0.75 × stars gained in the last 7 days
       + 0.25 × 7 × stars gained in the last day

growth = 100 × pace / max(stars, 5000), kept between 0 and 100

price  = max(1.00, size × (0.90 + 0.30 × ln(1 + growth)))
```

Growth is a percentage a week. A repo that isn't gaining stars is priced at 0.90 times its size, one growing by 1% a week at 1.11 times, and one growing by 10% at 1.62 times. So a price falls when growth slows, even while stars are still coming in.

Open PRs and issues are on a log scale so they can't dominate a large repo's price. A repo with under 5,000 stars has its growth measured against 5,000, so a few new stars can't multiply a small one's price.

A repo's page on GitHub only shows its current star count, so the two earlier counts come from TRX's own hourly readings. If a reading is missing, the count is taken from a straight line between the ones on either side. For a repo that's new to TRX, the line starts at 0 stars on the day it was created.

I chose the numbers by running candidates over TRX's hourly history from 10 November to 23 December 2026. A typical listing moves 2.6% in a week, against 0.8% under the formula before it. The last day is in there because 7 days alone react too late: a repo that had just taken off was up again three days later about 85% of the time, so buying it was close to a sure thing. With the last day in, it's about half. That's six weeks of one winter, so other months could look different.

The formula exists three times: in the [ledger](ledger/pricing.js), which prices repos people add, in the [worker](data-engine/pricing.py), which prices everything each hour, and in the [frontend](frontend/src/lib/pricing.ts), which works the price out on each listing page. All three are tested against [the same cases](pricing/fixtures.json). Setting that up showed that the Node and Python copies of an earlier formula disagreed in two places, one of them how they rounded half-cents.

## Buying limits

A repo's owner controls its open issues and PRs, so they can move its price. On an empty repo, closing 20 issues and opening 50 PRs multiplies the price by about 4.5. Without a limit, an owner could buy before that change, sell after it, and repeat it every hour with their whole balance. The same change adds about 26% to a repo with 10,000 stars and 300 watchers. Stars from friends or other accounts move a price further, because they count as growth too.

So the ledger limits how much of a repo an account can buy, by the repo's star count:

- **5,000 stars or more:** $0.10 per star in each repo. That's $1,000 at 10,000 stars.
- **Under 5,000 stars:** $100 across all of them together. Anyone can create any number of small repos, so a limit on each one wouldn't hold.
- **Added by someone in the last 7 days:** part of the same $100, whatever its size. Until TRX has a week of readings, the price assumes the repo has always grown at the same pace. One that took off yesterday would be listed too low, and the person adding it would know.

The limit covers what you hold, at what you paid for it, and separately what you buy in any 7 days. The first stops a position being built up slowly, and the second stops the same money going round every hour. It's in dollars, so a bigger balance doesn't raise it. Selling has no limit.

The rule is in [ledger/limits.js](ledger/limits.js), and [its integration tests](ledger/integration/limits.test.js) play out the trick above and the ways around the limit.

## Calls

A call is a bet that a repo reaches a star count by a date, for example that one with 10,000 stars reaches 12,000 within 30 days. It pays even money: a correct call returns twice the stake and a wrong one loses it.

That only works if the target isn't a sure thing, so the ledger sets a floor on it. The floor takes the fastest of the repo's recent paces (the last week's, the last day's, and 60% of the last six hours') and projects it to the deadline. The projection slows down as the gain gets large next to the repo's size, since a repo with 10,000 stars that gains 1,000 in a day rarely keeps it up for a month. A short call has to reach 90% of the projection, and one of 45 days or more all of it.

I set those numbers by trying rules on past star counts. On TRX's hourly counts from 10 November to 23 December 2026, a call of up to 30 days at the floor would have won about three times in ten. On GH Archive's record of new stars from 2019 to 2024, with calls of a day to a year, it was about one in three.

Calls are open on the main listings, for repos with at least 1,000 stars, a day of star history and a count under two hours old. Stakes are capped at $10,000, both for one call and across all your open ones.

A call is judged on the first star count recorded after the deadline. If the repo has gone private or been deleted, it's judged on the last count on record, so hiding a repo can't turn a losing call into a refund. That only happens once the worker has priced at least half of the main listings in six separate hours since the deadline, so an outage can't settle a call on an old number.

The hourly job that settles calls claims rows with `SKIP LOCKED`, so overlapping runs split the work instead of paying twice. All the results are written together. If that fails, each call is written on its own, so one bad row can't hold up the rest. The rules are in [ledger/calls.js](ledger/calls.js).

## Engineering notes

#### Trades

The client's price is never trusted. The ledger reads the price again, rejects the order if it moved more than 1% since you opened the ticket, and fills it in one transaction. That transaction locks the listing so its price can't change partway, then your account, then the holding. With the account locked, two orders can't spend the same cash or the same buying limit. If Postgres aborts it to break a deadlock, the ledger tries again.

#### Totals that add up

<p>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/portfolio-dark.webp">
  <img src="docs/portfolio-light.webp" alt="The portfolio page of a test account worth $101,880.03. Cash, positions and open calls add up to that, and shares held (+$1,569.98), shares sold (+$310.05) and settled calls ($0.00) add up to its total change of +$1,880.03.">
</picture>
</p>

The portfolio page (this one is a test account on a local copy) splits an account's gain or loss into shares held, shares sold and settled calls, and the parts add up to the total to the cent. For that, average prices are stored unrounded, and each sale records what its shares had cost. [Migration 011](migrations/011_account_totals.sql) worked that out for older sales by replaying each account's trades. Where it couldn't, the page says how many sales are missing.

#### Changing the formula

A new formula changes every price at once, and that shouldn't hand anyone a gain or a loss. So when a listing moves to it, the average price of everyone holding it is scaled by the same ratio, in the same transaction. The percentage each holding is up or down stays the same. What an account is worth does change, and that gets its own line on the portfolio page.

Trades and pricing passes keep going while [the script](data-engine/switch_pricing.py) moves the listings one at a time. An order for a listing that's moving waits for it, then fills at the new price or is refused because the price changed. If an older copy of the worker is still running, the database refuses its price for a listing that has already moved. Running the script twice changes nothing, and it can put everything back. [Its tests](data-engine/test_switch_db.py) cover each of those.

#### Price history

When the formula changes, older prices on the chart are scaled by that listing's own price change, the way stock charts adjust for a split, and the listing page says so under the chart. It's an approximation, because one ratio can't account for how a listing's growth, PRs and issues moved before the change.

There are no prices from 27 September to 10 November 2026, because [the hourly job wasn't running](#running-on-the-hour). Nothing before 27 August is shown either, because a second copy of the worker was writing prices from a different formula at the same time and the two can't be told apart. A few small repos whose old prices swung with every batch of PRs start later than the rest.

Prices stay hourly for 90 days. After that, only the last one of each day is kept, which is the one the chart draws. The worker deletes the others at the end of a pass, for a 24th of the listings at a time. Hourly prices that something still needs stay longer, like the star counts an open call will be judged on. [The test](ledger/integration/thinning.test.js) checks that charts, the board and calls come out the same.

#### Running on the hour

GitHub Actions can run a workflow on a schedule, but it delays those runs when it's busy. In late September, with the pricing job set to run every hour, the median gap between runs was four hours. Calls need a star count under two hours old, so gaps like that keep them closed.

A small Cloudflare Worker in [scheduler/](scheduler/) now keeps the schedule. It starts pricing on the hour and call settlement at half past, through GitHub's API.

Then pricing stopped for 44 days, from 27 September to 10 November. The Worker's GitHub token wasn't allowed to start workflows, so GitHub refused every request, and the only record was in the Worker's own logs. Now [a separate workflow](.github/workflows/watchdog.yml) on GitHub's own schedule checks the newest price every three hours. If it's more than three hours old the workflow fails, and GitHub emails me. The listings page also says when prices are late.

#### One repo per listing

GitHub lets an owner rename a repo and then give its old name to another one. The worker used to price whichever repo had a listing's name. So an owner could list a tiny repo for a few dollars, buy it, rename a bigger one into its place and sell at the bigger one's price.

Now each listing keeps GitHub's id for the repo it started with, which a rename doesn't change. When the name leads to a different id, the listing comes down: it gets no new prices and can't be bought, and anyone holding it can sell at its last price. If the first repo gets its name back, the listing is back within a day.

#### Failures partway through a pass

A pricing pass used to make a few hundred GitHub requests, one after another, and take six or seven minutes. Now it reads 25 repos per request. Rate-limited requests, server errors and dropped connections are tried again after a growing delay, or after the wait GitHub asks for when it gives one. If a batch still fails, the rest of that pass reads one repo at a time, the way it used to. Each listing commits on its own, so a run that gets cut off keeps what it already priced.

A batch can't tell a deleted repo from a blocked one, and it can come back with an error for one repo and numbers for the others. So a listing only comes down once a request for that repo alone confirms it's deleted, private, blocked or replaced. After that the worker looks for it once a day, or every hour if someone holds shares in it, has an open call on it, or it came down less than a day ago.

The database connection can drop too. On 16 December one dropped connection ended the run, and every listing after that point kept its old price until the next hour. Now the worker reconnects and repeats the listing it was on. A drop can hide a commit that went through, so the repeat looks for the price point first, and a listing never gets two from one pass. [The test](data-engine/test_worker_db.py) cuts a real connection at each of those moments.

#### Polling

Prices change once an hour, so the listings page asks for them every five minutes, and not at all while its tab is hidden. It used to ask every five seconds. Opening an order ticket asks too, so the ticket's price is less than a minute behind, even if the page's was older. The ledger caches the response for five seconds and Cloudflare for 30, so Postgres sees at most one listings query every five seconds, however many tabs are open.

#### Accounts and demo accounts

Supabase handles sign-in. When someone reads their own data, the ledger checks the token's signature and expiry itself and uses the user id inside it, so a read can keep working until the token expires after they sign out on another device. For anything that writes or deletes, it asks Supabase whether the session is still there. Row level security is on for every table as a second layer.

A demo account is a Supabase anonymous user with its own $100,000, and its orders go through the same checks as any other. It opens with shares in up to four listings, so there's something to look at. Signing out deletes it, after a warning, and an hourly job deletes the ones more than seven days old. Opening one goes through the same bot check as signing in, and Supabase limits how many one address can open in an hour.

Adding an email address keeps the account and its trades. The clean-up locks a user before it deletes anything and only ever matches anonymous ones, so it can't take an account that's being confirmed at the same moment. [The tests](ledger/integration/demo-removal.test.js) run the two against each other.

## Design

Words are set in Bricolage Grotesque and numbers in Spline Sans Mono, with tabular figures and a real minus sign so columns line up. There's one accent colour, Sulfur (`#DCEC3A`), on a Chalk ground (`#FAFAF9`), and tables use hairline rules instead of cards.

## Known issues

#### Moving a price

Owners can still move their own repo's price and earn from it, up to the [buying limits](#buying-limits). This is the most each of three examples can earn in a week, worked out from the listings' numbers in December 2026:

| What the owner does | All their repos under 5,000 stars | One main listing |
| --- | --- | --- |
| Closes 20 issues and opens 50 PRs | $350 | $530 |
| The same, while 50 accounts star, fork and watch it | $750 | $1,250 |
| Goes from 1,000 open issues to 1,000 open PRs | $500 | $1,730 |

An owner with several repos over 5,000 stars can do it on each. None of it compounds.

- Stars can be bought, and nothing here can tell a bought star from a real one. For a repo with 10,000 stars that wasn't growing, buying 1,000 in a day about doubles its price and earns about $1,100 at the limit. At 100,000 stars, 10,000 bought stars earn about $11,000.
- Someone who reads GitHub's live star counts knows roughly what the next price will be. Over the four weeks to 23 December, a bot that knew every next price exactly and traded within the limits would have earned about $4,000 a week.
- When GitHub removes stars from many repos at once, growth reads as zero for a week and then recovers, on a schedule anyone can work out. After it did that on 15 December, buying the affected listings would have earned $5,000 to $6,000 over the next eight days.
- Growth stops counting stars a day and a week after they arrive, so a price can fall with nothing happening on GitHub that hour.

#### Calls

- The floor doesn't fit every repo equally well. Repos gain fewer stars at weekends, so on the hourly counts, 1 to 3 day calls opened from Sunday to Tuesday won more than half the time when the repo was growing steadily. Counting weekend days as less moved that to other days instead of fixing it.
- Slow repos are harder. A target has to be at least 10 stars above today's count, so for a repo gaining under 10 a day, a 1-day call at the floor won about one time in ten. It also means a call on a repo that isn't growing can be won with 10 bought stars.
- The floor uses the latest hourly count, so someone who sees a repo take off on GitHub can open a call before the floor catches up. In about 2% of 1-day calls the repo gained a fifth of what it needed within the next hour, and 63% of those would have won.

#### Listings and accounts

- As of December 2026, seven repos are listed twice, under an old name and the current one (facebook/react and react/react). The listings page shows one of each, but both are still priced and each has its own page.
- When another repo takes a listing's name and the listing comes down, the new repo can't be listed under that name. The first one can be listed again under its new name, but shares in the old listing don't move to it.
- Nothing caps the total number of demo accounts, only how fast one address can open them. Someone with many addresses could open a lot, and each stays for up to seven days.
- Listing pages are rendered in the browser and marked noindex, so search engines don't list them.

## Next

- Odds for calls, priced from each repo's star history instead of a flat even money. The worker records that history now.

## Setup

These steps run the whole app on your own machine, with your own database. Start each one from the root of the repo. You need Node 24, Python 3.12, `psql`, and two free accounts:

- **Supabase**, for Postgres and sign-in. Create a project and keep its database password.
- **GitHub**, for a personal access token. It only reads public repos, so it needs no extra permissions.

#### 1. Database

Press Connect in the Supabase dashboard and copy the session pooler connection string. Put your database password in it, then run every migration in order:

```
export DATABASE_URL='postgresql://...'
cat migrations/*.sql | psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1
```

The files run in one transaction, so a failure leaves nothing half done, and running them again is safe.

#### 2. Environment variables

Each service reads its own file. Git ignores all three.

| File | Variable | Value |
| --- | --- | --- |
| `ledger/.env` | `DATABASE_URL` | the connection string from step 1 |
| | `SUPABASE_URL` | the project's URL |
| | `SUPABASE_ANON_KEY` | the project's publishable (anon) key |
| | `CRON_SECRET` | any long random string, sent by whatever settles calls and removes old demo accounts |
| | `GITHUB_TOKEN` | optional, raises GitHub's limit for repos people add |
| | `CLIENT_ORIGIN` | optional, the sites allowed to call the ledger, separated by commas (default `http://localhost:3000`) |
| `data-engine/.env` | `DATABASE_URL` | the same connection string |
| | `GITHUB_TOKEN` | your GitHub token |
| `frontend/.env.local` | `NEXT_PUBLIC_SUPABASE_URL` | the project's URL |
| | `NEXT_PUBLIC_SUPABASE_ANON_KEY` | the project's publishable (anon) key |
| | `NEXT_PUBLIC_API_URL` | `http://localhost:8080` |
| | `NEXT_PUBLIC_SITE_URL` | optional, the address used in page metadata |
| | `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | optional, turns on Cloudflare's bot check for sign-in and demo accounts |
| | `NEXT_PUBLIC_GOOGLE_CLIENT_ID` | optional, the Google provider's client ID, for signing in with Google's own button |

#### 3. Prices

The worker finds repos on GitHub, prices them and exits. The first run lists up to 40.

```
cd data-engine
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python worker.py --once
```

Without `--once` it keeps running and prices everything once an hour. Calls need that, because a repo only takes them once it has a day of star counts.

#### 4. Ledger

```
cd ledger
npm ci
npm start
```

It runs at `http://localhost:8080`, and `/api/discovery` there returns the listings.

To settle calls that are past their deadline, send it the `CRON_SECRET` from `ledger/.env`:

```
export CRON_SECRET='...'
curl -X POST http://localhost:8080/api/calls/settle -H "x-cron-secret: $CRON_SECRET"
```

Posting to `/api/demo/cleanup` the same way deletes the demo accounts that are more than seven days old.

#### 5. Frontend

```
cd frontend
npm ci
npm run dev
```

Open `http://localhost:3000` and create an account. Until you set up your own email provider, Supabase only sends confirmation emails to members of your Supabase organization, so sign up with that address, or turn off email confirmation in the project's sign-in settings.

Three more parts of sign-in need setting up in Supabase:

- **Google button:** the Google provider, with `http://localhost:3000/**` in the allowed redirect URLs. To use Google's own button, set `NEXT_PUBLIC_GOOGLE_CLIENT_ID` and add `http://localhost` and `http://localhost:3000` to the Google client's authorized JavaScript origins. Without the variable, or when the button is blocked, sign-in goes through a redirect to Supabase's address.
- **Password resets:** [frontend/emails/reset-password.html](frontend/emails/reset-password.html) as the reset email's template.
- **Demo accounts:** [frontend/emails/change-email.html](frontend/emails/change-email.html) as the template for changing an email address, and then anonymous sign-ins turned on. The demo button stays hidden until they are.

#### Hosting

- **Frontend:** a Vercel project with `frontend` as its root and the variables above.
- **Ledger:** a Render service from [render.yaml](render.yaml), which lists its variables. The live one is reached through Cloudflare, which caches `/api/discovery`.
- **Jobs:** the pricing and settlement workflows read the repository secrets `DATABASE_URL`, `GH_TOKEN_TRX` (the worker's GitHub token) and `CRON_SECRET`. The ledger's address is written in the settlement and watchdog workflows.
- **Scheduler:** run `npx wrangler deploy` in `scheduler/`, then `npx wrangler secret put GITHUB_TOKEN` with a token that can start workflows (Actions: read and write). `REPO` and `LEDGER_URL` are in [scheduler/wrangler.jsonc](scheduler/wrangler.jsonc).

## Tests

These need no database. The Python ones need the packages in `data-engine/requirements.txt`.

```
(cd ledger && npm test)
python3 data-engine/test_pricing.py
python3 data-engine/test_worker.py
```

The integration tests run the real ledger against a real Postgres, with local stand-ins for Supabase sign-in and GitHub, including orders and settlements that arrive at the same moment. The worker's database tests use the same Postgres. Each creates its own database from `migrations/` and drops it at the end. Start one on port 55432, give it a few seconds to come up, then run them:

```
docker run --rm -d --name trx-test-db -p 55432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17
(cd ledger && npm run test:integration)
python3 data-engine/test_worker_db.py
python3 data-engine/test_switch_db.py
```

To use another Postgres (14 or later), set `TEST_DATABASE_URL`. The tests stop if it isn't on your own machine.

GitHub runs all of these on every pull request, and on `main` after a merge, along with the frontend's type check, lint and build ([tests.yml](.github/workflows/tests.yml)).

## License

[AGPL-3.0](LICENSE)

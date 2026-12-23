# The Repo Exchange (TRX)

TRX is a simulated market where GitHub repositories trade like stocks. Each price comes from five public numbers on the repo (stars, forks, watchers, open pull requests and open issues) and how fast it's gaining stars, put through one formula that lives in this repo, so you can check any price yourself.

**Live:** [therepo.exchange](https://therepo.exchange)

![The listings page: every repo with its price, move and star count](docs/listings.png)

> Everything is simulated. Accounts start with $100,000 of play money that can't be deposited, withdrawn or transferred, and no listing is a security.

## How it works

You sign up, get $100,000 of simulated cash, and buy and sell shares in repositories. To look around first, you can open a [demo account](#demo-accounts) without an email address. A worker recalculates every price once an hour from the GitHub API. You can also open calls: stake cash on a repo reaching a star count by a date, settled against GitHub's count after the deadline.

I built it so every number can be checked. Each listing page shows its price worked out line by line, with where every number came from, and the lines add up to the price you trade at.

<img src="docs/listing-valuation.png" alt="A listing page: price history, then the valuation worked out line by line from stars, forks, watchers, open PRs and open issues" width="640">

The main listings come from four GitHub searches the worker runs every hour (machine learning, Rust and C++, TypeScript and JavaScript, and repos created in the last 30 days). Once a new repo passes 30 days it moves to its own section, "More repos". You can also add any public repo to your own listings. It's priced the same way, and it only shows up on your listings page.

## Pricing

A price is the size of a repo times how fast it's growing. The formula is versioned (currently PRICING-3):

```
gross = 5.00
      + 0.001 × stars
      + 0.01  × forks
      + 0.05  × watchers
      + 1.00  × ln(1 + open PRs)

size = gross - min(1.00 × ln(1 + open issues), 0.6 × gross)

pace = 0.75 × stars gained in the last 7 days
     + 0.25 × 7 × stars gained in the last day

growth = 100 × pace / max(stars, 5000), kept between 0 and 100

price = max(1.00, size × (0.90 + 0.30 × ln(1 + growth)))
```

Growth is a percentage a week. A repo that isn't gaining stars is priced at 0.90 times its size, one growing by 1% a week at 1.11 times, and one growing by 10% at 1.62 times. So a price falls when growth slows, even while stars are still coming in. Losing stars counts as no growth. A repo with under 5,000 stars is measured against 5,000, so a few new stars can't multiply a small one's price. Prices round to the cent.

A repo's page on GitHub only shows its current star count, so the two earlier counts come from TRX's own hourly readings, and the listing page gives the time of each. When there's no reading from the 3 hours before that moment, the count is taken from a straight line between the readings on either side. If the repo wasn't listed yet, the line starts at 0 stars on the day it was created.

I chose the numbers by running candidates over TRX's hourly history, 179 main listings from 10 November to 23 December 2026. With these, a typical listing moves 2.6% in a week, against 0.8% under PRICING-2, and a week is a little more likely to be down than up. The last day has a quarter of the weight because 7 days alone react too late: whatever had just taken off was up again three days later 88% of the time. With the last day in, that's 51%. It's six weeks of one winter, so other months could look different.

Open PRs and issues are log-scaled so they can't dominate a large repo's price: 5,000 open PRs add about $8.50 to its size. That's still several times the price of a small repo, which is why there are [buying limits](#buying-limits).

Worked example: 10,000 stars, up from 9,900 a week ago and 9,986 a day ago, with 500 forks, 300 watchers, 20 open PRs and 10 open issues.

```
size   = 5.00 + 10.00 + 5.00 + 15.00 + ln(21) - ln(11) = 35.65
pace   = 0.75 × 100 + 0.25 × 7 × 14 = 99.5 stars a week
growth = 100 × 99.5 / 10,000 = 0.995% a week
price  = 35.65 × (0.90 + 0.30 × ln(1.995)) = 39.47
```

The formula is in [ledger/pricing.js](ledger/pricing.js), [data-engine/pricing.py](data-engine/pricing.py) and [frontend/src/lib/pricing.ts](frontend/src/lib/pricing.ts). All three are tested against the same cases in [pricing/fixtures.json](pricing/fixtures.json).

## Buying limits

A repo's owner controls its open issues and PRs, so they can move its price. On an empty repo, closing 20 issues and opening 50 PRs takes the price from $1.80 to $8.04. Without a limit, buying before that change and selling after it would multiply a whole balance by about 4.5, and it could be repeated every hour. The same change adds 26% to a repo with 10,000 stars and 300 watchers, and 5% to one with 50,000 stars and 1,500 watchers. Stars from friends or other accounts move a price further, because they count as growth too.

So the ledger limits how much of a repo an account can buy, by its star count:

- **5,000 stars or more:** $0.10 per star in each repo. That's $1,000 at 10,000 stars and $10,000 at 100,000.
- **Under 5,000 stars:** $100 across all of them together. Anyone can create any number of small repos, so a limit on each one wouldn't hold.
- **Added by someone in the last 7 days:** part of the same $100, whatever its size. Until TRX has a week of readings, the price assumes the repo has grown at the same pace since it was created. An old repo that took off yesterday would be listed too low, and the person adding it would know.

The limit covers what you hold, at what you paid for it, and separately what you buy in any 7 days. The first stops a position being built up slowly, and the second stops the same money going round every hour. It's in dollars, so a bigger balance doesn't raise it. Selling has no limit.

The order ticket shows what's left before you buy. The rule is in [ledger/limits.js](ledger/limits.js), and [the integration tests](ledger/integration/limits.test.js) play out the trick above and the ways around the limit.

## Calls

A repo's price moves slowly, but its star count can move a lot in a few weeks. A call is a bet on that: "facebook/react reaches 260,000 stars by 1 December". It's even money for now, so a correct call pays twice the stake and a wrong one loses it.

Even money only works if the target isn't a sure thing, so the ledger sets a floor on it:

- Calls are open on the main listings only, for repos with at least 1,000 stars.
- A repo needs a day of star history first, and its latest star count has to be under two hours old.
- The target can't be lower than a floor that depends on the repo's recent pace and the length of the call.
- Stakes are capped at $10,000 per call and $10,000 across your open calls.

The floor starts from the fastest of three paces: the last week's, the last day's, and 60% of the last six hours'. It projects that to the deadline and slows it down as the gain gets large next to the repo's size, since a repo with 10,000 stars that gains 1,000 in a day rarely keeps it up for a month. A call of a few days needs about 90% of the projection, and one of 45 days or more needs all of it. The floor is always at least 10 stars above today's count.

Those numbers come from trying rules on past star counts. This is how often a call at the floor would have won:

| Length of the call | 1 day | 3 days | 7 days | 14 days | 30 days | 90 days | 1 year |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TRX's hourly counts, 10 November to 23 December 2026 | 29% | 30% | 30% | 27% | 26% | | |
| GH Archive's record of new stars, 2019 to 2024 | 35% | 33% | 34% | 33% | 34% | 33% | 35% |

The first row is 165 main listings, with a call every six hours. The second is 1,996 calls opened on 14 dates. The floor before this one added a flat 1% to the projection, and on the same hourly counts a 2-day call at it won under 2% of the time.

After the deadline, the call is judged on the first star count the worker records. If the worker has priced the main listings in six separate hours since then and this repo still has no count (it went private, or was deleted), it's judged on the last count on record. Hiding a repo can't turn a losing call into a refund. An hour only counts if at least half of the main listings were priced in it, so an outage can't settle a call on an old number.

The rules are in [ledger/calls.js](ledger/calls.js), with tests in [ledger/calls.test.js](ledger/calls.test.js).

## Stack

- **Frontend:** Next.js and Tailwind, on Vercel
- **Ledger:** Node and Express, on Render
- **Worker:** Python, run on GitHub Actions
- **Scheduler:** a Cloudflare Worker cron that starts the hourly jobs
- **Database and auth:** Postgres and Supabase Auth, with Resend for email

## Engineering notes

#### GitHub rate limits

The worker makes a few hundred GitHub requests per run: one per listing for its metrics and one for its open PR count. It reads the PR count from the pagination header of a one-item page, so a repo with 5,000 open PRs still costs one request. Rate-limited requests, server errors and dropped connections back off exponentially, and GitHub's `Retry-After` or reset time wins when it sends one. Each listing commits on its own, so a run that gets cut off keeps what it already priced.

#### Dropped connections

A pricing pass takes about seven minutes, and the database connection can drop partway. When it does, the worker reconnects and repeats the listing it was on. A drop can also hide a commit that went through, so the repeat checks for the price point first and a listing never gets two from one pass. If the database stays unreachable for about two minutes the run fails with an error.

On 16 December it didn't do this. One dropped connection ended the run, and every listing after that point kept its old price until the next hour. The [test for it](data-engine/test_worker_db.py) cuts a real connection at each of those moments.

#### One repo per listing

GitHub lets an owner rename a repo and then give its old name to another one. The worker used to price whichever repo had a listing's name, so an owner could list a tiny repo for a few dollars, buy it, rename a bigger one into its place and sell at the bigger one's price. The jump in stars could win a call too.

Now each listing keeps GitHub's id for the repo it started with. A rename doesn't change the id, so a renamed repo is still priced. When the name leads to a repo with a different id, the listing is taken down. It gets no new prices or star counts and can't be bought, and anyone holding it can sell at its last price. Open calls on it are judged on its last star count, the same as for a repo that was hidden. The listing comes back if the first repo gets its name back.

#### Running on the hour

GitHub Actions can run a workflow on a cron schedule, but GitHub delays those runs when Actions is busy. Between 24 and 27 September the hourly pricing job ran 17 times in 58 hours, with a median gap of almost four hours. Calls need a star count under two hours old, so that kept them closed for most of each gap.

A small Cloudflare Worker in [scheduler/](scheduler/) now keeps the schedule. On the hour it starts the pricing workflow through GitHub's API, at half past it starts call settlement and the demo account clean-up, and every ten minutes it pings the ledger's health check.

Pricing still stopped for 44 days, from 27 September to 10 November. The Worker's GitHub token wasn't allowed to start workflows, so GitHub refused every request, and the only record was in the Worker's own logs. A separate workflow on GitHub's own cron now checks the newest price every few hours and fails if it's more than three hours old, which sends an email. The listings page shows when prices were calculated, and says so when an update is late.

#### One formula in three places

The ledger prices repos people add, the worker prices everything each hour, and the frontend rebuilds the price on each listing page. All three are tested against the same fixture cases. Setting that up turned up two places where the Node and Python copies of an earlier formula disagreed: one counted the time since the last push in fractional days and the other in whole days, and they rounded half-cents differently.

#### Price history

A new listing starts with a single price and the worker adds one every hour. Each point records which formula version made it.

When the formula changes, older prices are scaled by each listing's own price change at the switch, the way stock charts adjust for a split, and the listing page says so under the chart. Prices from 25 September on that came from PRICING-2 are scaled once. Ones from 27 August to 25 September came from the formula before that, and are scaled for both changes. It's an approximation: one ratio per listing can't account for how its growth, or its open PRs and issues, moved before the switch.

#### Changing the formula

A new formula changes every price at once, and that shouldn't hand anyone a gain or a loss. So when a listing moves to it, the average price of everyone holding it is scaled by the same ratio, in the same transaction. The percentage each holding is up or down stays the same. What an account is worth does change, and that has its own line on the portfolio page.

Trades and pricing passes keep going while [the script](data-engine/switch_pricing.py) works through the listings one at a time. An order for a listing that's moving waits for it, then fills at the new price or is refused because the price changed. A pass that reaches a listing first moves it the same way. If an older copy of the worker is still running, the database refuses its price for a listing that has already moved. Each listing's row says which formula it's on, so running the script twice changes nothing, and it can put everything back. [Its tests](data-engine/test_switch_db.py) cover each of those.

Some history is left out. Before 27 August, a second copy of the worker was writing prices from a different formula at the same time, and the two can't be told apart. A few small repos whose old prices swung with every batch of PRs have no older history either. The ratios are stored with the data, and [data-engine/backfill.py](data-engine/backfill.py) is the script that scaled the prices from before 25 September.

The worker also records the star count with each point. Growth is worked out from those readings, and calls are settled against them.

#### Polling and the database

Prices change once an hour, so the listings page asks the ledger for them every five minutes. It used to ask every five seconds, 720 times for each new set of prices. It stops while the tab is hidden and asks again when you come back to it. Opening an order ticket asks too, so the ticket gets the current price even if the page was a few minutes behind, and says so if the price changed. A request that fails is tried again after 30 seconds.

The ledger caches that response for five seconds, and requests that arrive during a refresh wait on the same query. So Postgres sees at most one listings query every five seconds, however many tabs are open. Rate limits count per visitor, using the client address Cloudflare passes along, or per account once you're signed in.

#### Trades are checked on the server

The client's price is never trusted. The ledger re-reads the price, rejects the order if it moved more than 1% since you opened the ticket, and fills it in one transaction. That transaction holds the listing's price still, and locks your account row before the holding, so two orders can't spend the same cash or the same buying limit, and it retries if Postgres aborts it to break a deadlock. The response carries the price you actually got.

#### Totals that add up

The portfolio page splits an account's gain or loss since it opened into shares held, shares sold and settled calls, plus the formula change for accounts that held shares through it. The parts add up to the total to the cent. For that, average prices are stored unrounded, so buying at the current price never changes your profit or loss, and each sale records what its shares had cost, so scaling entry prices later can't rewrite a profit already taken. [Migration 011](migrations/011_account_totals.sql) worked that out for older sales by replaying each account's trades. Where it couldn't, the page says how many sales are missing.

#### Settling calls

An hourly job settles calls past their deadline. It claims rows with `SKIP LOCKED` and only touches calls that are still open, so overlapping runs split the work instead of paying twice. Each call settles inside its own savepoint, so one bad row can't hold up everyone else's.

#### Auth

Supabase handles sign-in. The browser never queries the database: every read and write goes through the ledger, which verifies the Supabase token and uses the user id inside it. Row level security is on for every table as a second layer.

#### Demo accounts

The order ticket and the portfolio need an account, so there's a button that opens one without an email address. It's a real account, a Supabase anonymous user with its own $100,000, and its orders go through the same checks as any other. It opens with shares in up to four listings: the one with the most stars in each section of the listings page, starting from the top. The ledger buys them at the current price with at most half of each buying limit, and they're in the trade log like any other order.

With no email or password, nobody could sign in to it again. So signing out deletes it, after a warning, and an hourly job deletes the ones that are more than seven days old. That takes the account's trades and calls with it, and any repo it added that no other account has.

Adding an email address keeps it. Supabase confirms the address and marks the same user as no longer anonymous, so its trades stay where they are. The clean-up locks that user before it deletes anything and only ever matches anonymous ones, so it can't take an account that's being confirmed at the same moment. [The tests](ledger/integration/demo-removal.test.js) run the two against each other.

Anyone can press the button, so opening one goes through the same bot check as signing in, and Supabase limits how many one address can open in an hour. A demo account can add 3 repos to its listings instead of 20, and one address can add 10 a day from demo accounts, because the worker prices every added repo every hour. The site only shows the button while the ledger reports that Supabase allows anonymous sign-ins.

## Design

Words are set in Bricolage Grotesque and numbers in Spline Sans Mono, with tabular figures and a real minus sign so columns line up. There's one accent colour, Sulfur (`#DCEC3A`), on a Chalk ground (`#FAFAF9`), and tables use hairline rules instead of cards.

## Known issues

- A few repos are listed twice, under an old name and the current one (facebook/react and react/react). The listings page matches them on GitHub's node id and hides one, but both are still priced and each has its own page.
- When another repo takes a listing's name and the listing comes down, the new repo can't be listed under that name. The first one can be listed again under its new name, but shares in the old listing don't move to it.
- Owners can still move their own repo's price and earn from it, up to the [buying limits](#buying-limits). Closing 20 issues and opening 50 PRs earns up to about $350 a week across all repos under 5,000 stars, and up to about $530 on one of the main listings, worked out from their numbers in December 2026. If 50 more accounts star, fork and watch the repo at the same time, that's about $750 and $1,250. Going from 1,000 open issues to 1,000 open PRs earns up to about $500 on the small ones and $1,730 on a main listing. An owner with several repos over 5,000 stars can do it on each. None of it compounds.
- Stars can be bought, and nothing here can tell a bought star from a real one. They count as growth, so buying 1,000 in a day for a repo with 10,000 stars that wasn't growing about doubles its price, and earns about $1,100 at the limit. At 100,000 stars, 10,000 bought stars would earn about $11,000. A call on a repo that isn't growing can be won with 10 of them.
- Someone who reads GitHub's live star counts knows roughly what the next hourly price will be. Over the four weeks to 23 December, a bot that knew every next price exactly and traded within the limits would have earned about $3,700 a week.
- When GitHub removes stars from many repos at once, growth reads as zero for a week and then recovers, on a schedule anyone can work out. After it did that on 15 December, buying the affected listings would have earned about $4,900 over the next eight days.
- Growth stops counting stars a day and a week after they arrive, so a price can fall with nothing happening on GitHub that hour.
- Calls use even money, and the floor doesn't fit every repo equally well. Repos gain fewer stars at weekends, so on the hourly counts, 1 to 3 day calls opened on a Sunday or Monday won about 60% of the time when the repo was growing steadily. Counting weekend days as less moved that to other days instead of fixing it. Slow repos are harder: under 10 stars a day, the 10 star minimum means a 1-day call at the floor won 9% of the time.
- The floor uses the latest hourly count, so someone who sees a repo take off on GitHub can open a call before the floor catches up. In about 2% of 1-day calls the repo gained a fifth of what it needed within the next hour, and 63% of those would have won.
- Nothing caps the total number of demo accounts, only how fast one address can open them. Someone with many addresses could open a lot, and each stays for up to seven days.
- Listing pages are rendered in the browser and marked noindex, so search engines don't list them.

## Next

- Odds for calls, priced from each repo's star history instead of a flat even money. The worker records that history now.

## Setup

These steps run the whole app on your own machine, with your own database. You need Node 24, Python 3.12, `psql`, and two free accounts:

- **Supabase**, for Postgres and sign-in. Create a project and keep its database password.
- **GitHub**, for a personal access token. It only reads public repos, so it needs no extra permissions.

#### 1. Database

Press Connect in the Supabase dashboard and copy the session pooler connection string. Put your database password in it, then run every migration in order from the root of the repo:

```
export DATABASE_URL='postgresql://...'
cat migrations/*.sql | psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1
```

This creates the tables and the trigger that opens an account with $100,000 when someone signs up. The files run in one transaction, so a failure leaves nothing half done, and running them again is safe.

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

#### 3. Prices

The worker finds repos on GitHub, prices them and exits. The first run lists up to 40.

```
cd data-engine
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python worker.py --once
```

Without `--once` it keeps running and prices everything once an hour. Calls need that, because a repo only takes calls once it has a day of star counts.

#### 4. Ledger

```
cd ledger
npm ci
npm start
```

It runs at `http://localhost:8080`, and `/api/discovery` there returns the listings.

To settle calls that are past their deadline, send it the secret from `ledger/.env`:

```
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

Three more parts of sign-in need setting up in Supabase. The Google button needs the Google provider, with `http://localhost:3000/**` in the allowed redirect URLs. Password resets need [frontend/emails/reset-password.html](frontend/emails/reset-password.html) as the reset email's template. Demo accounts need [frontend/emails/change-email.html](frontend/emails/change-email.html) as the template for changing an email address, and then anonymous sign-ins turned on. The demo button stays hidden until they are.

#### Hosting

- **Frontend:** a Vercel project with `frontend` as its root and the variables above.
- **Ledger:** a Render service from [render.yaml](render.yaml), which lists its variables.
- **Jobs:** the pricing and settlement workflows read the repository secrets `DATABASE_URL`, `GH_TOKEN_TRX` (the worker's GitHub token) and `CRON_SECRET`. The ledger's address is written in the settlement and watchdog workflows.
- **Scheduler:** run `npx wrangler deploy` in `scheduler/`, then `npx wrangler secret put GITHUB_TOKEN` with a token that can start workflows (Actions: read and write). `REPO` and `LEDGER_URL` are in [scheduler/wrangler.jsonc](scheduler/wrangler.jsonc).

## Tests

These need no database. The Python ones need the packages in `data-engine/requirements.txt`.

```
cd ledger && npm test               # call rules, buying limits, account totals and demo accounts, plus the fixtures in the Node and TypeScript pricers (Node 24)
python3 data-engine/test_pricing.py # the fixtures in the Python pricer
python3 data-engine/test_worker.py  # blocked, renamed, replaced and ageing repos
```

The integration tests run the real ledger against a real Postgres, with local stand-ins for Supabase sign-in and GitHub. They cover trades, buying limits, account totals, demo accounts, calls, settlement, the listings and the migrations, including orders and settlements that arrive at the same moment. Each file creates its own database from `migrations/` and drops it at the end. Start a Postgres on port 55432, give it a few seconds to come up, then run them:

```
docker run --rm -d --name trx-test-db -p 55432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17
cd ledger && npm run test:integration
```

The worker's own database tests use the same Postgres. The first cuts its connection partway through a pass, gives a listing's name to another repo, and checks what gets priced. The second moves listings to a new formula and back, with trades and passes landing around it:

```
python3 data-engine/test_worker_db.py
python3 data-engine/test_switch_db.py
```

To use another Postgres (14 or later), set `TEST_DATABASE_URL`. The tests stop if it isn't on your own machine.

GitHub runs all of these on every push and pull request, along with the frontend's type check, lint and build ([tests.yml](.github/workflows/tests.yml)).

## License

[AGPL-3.0](LICENSE)

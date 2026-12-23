// checks ledger/pricing.js and frontend/src/lib/pricing.ts against every case in
// pricing/fixtures.json, and that the listing page's breakdown adds up. data-engine/test_pricing.py
// runs the same cases against the python pricer. plain node, exits non-zero on failure

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const ledger = require('./pricing');

const fx = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'pricing', 'fixtures.json'), 'utf8')
);

const ms = (reading) => reading && { at: Date.parse(reading.at), stars: reading.stars };

let failures = 0;
function check(name, got, expected) {
    if (got === expected) return console.log(`ok    ${name}  ->  ${got}`);
    failures++;
    console.error(`FAIL  ${name}\n      expected ${expected}, got ${got}`);
}

// runs every case through one pricer
function checkPricer(label, { computePrice, pastStars, PRICING_VERSION }) {
    check(`${label}: version`, PRICING_VERSION, fx.version);
    for (const c of fx.cases) check(`${label}: ${c.name}`, computePrice(c.input), c.expected);
    for (const c of fx.pastStars) {
        const i = c.input;
        check(`${label}: ${c.name}`, pastStars({
            days: i.days, now: ms(i.now), before: ms(i.before), after: ms(i.after),
            created: i.created && Date.parse(i.created),
        }), c.expected);
    }
}

// what the ledger sends the listing page for a repo priced at 14:05 on 23 december
const priced = '2026-12-23T14:05:00Z';
const asset = {
    raw_stars: 10000, raw_forks: 500, raw_watchers: 300, raw_open_issues: 10, raw_open_prs: 20,
    stars_day_ago: 9986, stars_week_ago: 9900, priced_at: priced, repo_created_at: '2020-01-01T00:00:00Z',
    pricing_version: ledger.PRICING_VERSION,
};
const readings = [
    { days: 1, before: { at: '2026-12-22T14:04:00Z', stars: 9986 }, after: { at: '2026-12-22T15:04:00Z', stars: 9987 } },
    { days: 7, before: { at: '2026-12-16T14:03:00Z', stars: 9900 }, after: { at: '2026-12-16T15:03:00Z', stars: 9901 } },
];

function checkBreakdown({ deriveValuation }) {
    const mark = ledger.computePrice({
        stars: 10000, forks: 500, watchers: 300, openIssues: 10, openPrs: 20, starsDayAgo: 9986, starsWeekAgo: 9900,
    });
    const v = deriveValuation(asset, readings, mark);
    check('breakdown: rebuilds the price', v.reconciles, true);
    check('breakdown: a count from one reading', `${v.growth.week.source} ${v.growth.week.from.at} ${v.growth.week.gained}`, 'reading 2026-12-16T14:03:00Z 100');
    check('breakdown: a different price is noticed', deriveValuation(asset, readings, mark + 0.02).reconciles, false);
    check('breakdown: so is a past count its readings do not give', deriveValuation({ ...asset, stars_week_ago: 9000 }, readings, mark).reconciles, false);
    check('breakdown: a price without past counts does not add up', deriveValuation({ ...asset, stars_day_ago: null, stars_week_ago: null }, [], mark).reconciles, false);

    check('breakdown: nor does one from the formula before', deriveValuation({ ...asset, pricing_version: 'PRICING-2' }, readings, mark).reconciles, false);

    const fresh = { ...asset, repo_created_at: '2026-09-14T14:05:00Z', stars_day_ago: 9900, stars_week_ago: 9300 };
    const none = [{ days: 1, before: null, after: null }, { days: 7, before: null, after: null }];
    const first = ledger.computePrice({
        stars: 10000, forks: 500, watchers: 300, openIssues: 10, openPrs: 20, starsDayAgo: 9900, starsWeekAgo: 9300,
    });
    const w = deriveValuation(fresh, none, first);
    check('breakdown: a new listing adds up from its creation date', `${w.reconciles} ${w.growth.week.source} ${w.growth.week.from.stars}`, 'true created 0');
}

(async () => {
    // node 24 runs .ts files directly by stripping the types
    const frontend = await import(
        pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'lib', 'pricing.ts')).href
    );
    checkPricer('ledger', ledger);
    checkPricer('frontend', frontend);
    checkBreakdown(frontend);

    if (failures) {
        console.error(`\n${failures} pricing check(s) FAILED (${fx.version})`);
        process.exit(1);
    }
    console.log(`\nAll ${fx.cases.length + fx.pastStars.length} pricing fixtures pass in both copies (${fx.version}).`);
})();

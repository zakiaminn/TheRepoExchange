// tests for the repo calls rules. plain node, exits non-zero on failure

const assert = require('assert');
const {
    starVelocity, minTarget, eligibility, validateOpen, resolveStars, settle, voidRefund,
    PAYOUT_MULTIPLIER, SETTLE_GRACE_HOURS, MAX_TARGET_STARS,
} = require('./calls');

const NOW = Date.parse('2026-09-10T00:00:00Z');
const hour = 60 * 60 * 1000;
const day = 24 * hour;

let failures = 0;
function check(name, fn) {
    try { fn(); console.log(`ok    ${name}`); }
    catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

// starVelocity
check('no velocity until the readings span a day', () => {
    assert.strictEqual(starVelocity([]), null);
    assert.strictEqual(starVelocity([{ at: NOW - 23 * hour, stars: 100 }, { at: NOW, stars: 200 }]), null);
});
check('velocity is stars per day across the window', () => {
    const v = starVelocity([{ at: NOW - 4 * day, stars: 1000 }, { at: NOW, stars: 1400 }]);
    assert.strictEqual(v, 100);
});
check('velocity takes the faster of the last day and the whole window', () => {
    const readings = [
        { at: NOW - 6 * day, stars: 10000 },
        { at: NOW - 1 * day, stars: 10050 },
        { at: NOW, stars: 12050 },
    ];
    assert.strictEqual(starVelocity(readings), 2000);
});
check('velocity follows a jump in the last six hours, at 60% of its pace', () => {
    const readings = [
        { at: NOW - 3 * day, stars: 10000 },
        { at: NOW - 1 * day, stars: 10100 },
        { at: NOW - 6 * hour, stars: 10130 },
        { at: NOW - 5 * hour, stars: 10131 },
        { at: NOW, stars: 10630 },
    ];
    // 500 stars in six hours is 2,000 a day
    assert.strictEqual(starVelocity(readings), 1200);
});
check('shrinking star counts give zero, not a negative pace', () => {
    assert.strictEqual(starVelocity([{ at: NOW - 2 * day, stars: 500 }, { at: NOW, stars: 480 }]), 0);
});

// minTarget
const target = (currentStars, velocityPerDay, days) => minTarget({ currentStars, velocityPerDay, horizonMs: days * day });
check('a short call needs about 90% of the projected growth, and a 45 day one all of it', () => {
    // react's size and pace, where slowing down barely matters
    assert.strictEqual(target(245000, 40, 2), 245000 + 73);
    assert.strictEqual(target(245000, 40, 45), 245000 + 1794);
});
check('the lowest target is at least 10 stars away', () => {
    assert.strictEqual(target(5000, 0, 2), 5010);
    assert.strictEqual(target(5000, 3, 1), 5010);
    assert.strictEqual(target(5000, 0, 365), 5010);
});
check('growth slows down as it gets large next to the repo', () => {
    // 1,000 a day for 30 days on 10,000 stars is 30,000 projected, and ln(4) of 10,000 slowed down
    assert.strictEqual(target(10000, 1000, 30), 10000 + Math.ceil(10000 * Math.log(4) * (0.9 + 0.1 * 30 / 45)));
    assert.strictEqual(target(0, 1000, 30), 10);
});
check('a longer call or a faster pace never lowers the target', () => {
    for (const stars of [1000, 20000, 250000]) {
        for (const pace of [0, 2, 50, 3000]) {
            for (let days = 1; days < 365; days += 7) {
                assert.ok(target(stars, pace, days + 7) >= target(stars, pace, days));
                assert.ok(target(stars, pace + 1, days) >= target(stars, pace, days));
            }
        }
    }
});

// eligibility
const fresh = { source: 'worker', isActive: true, currentStars: 5000, pricedAtMs: NOW - hour, velocityPerDay: 10, now: NOW };
check('an established, freshly read worker listing is eligible', () => {
    assert.deepStrictEqual(eligibility(fresh), { ok: true });
});
check('a repo someone added from the app is not eligible', () => {
    assert.strictEqual(eligibility({ ...fresh, source: 'user' }).ok, false);
});
check('an inactive repo is not eligible', () => {
    assert.strictEqual(eligibility({ ...fresh, isActive: false }).ok, false);
});
check('a repo under 1,000 stars is not eligible', () => {
    assert.strictEqual(eligibility({ ...fresh, currentStars: 999 }).ok, false);
});
check('a stale star count is not eligible', () => {
    assert.strictEqual(eligibility({ ...fresh, pricedAtMs: NOW - 3 * hour }).ok, false);
});
check('a repo without a day of star history is not eligible', () => {
    assert.strictEqual(eligibility({ ...fresh, velocityPerDay: null }).ok, false);
});

// validateOpen
const base = { stake: 250, currentStars: 75000, velocityPerDay: 0, deadlineMs: NOW + 30 * day, now: NOW };
check('accepts a call at the min target', () => {
    const r = validateOpen({ ...base, targetStars: 75010 });
    assert.deepStrictEqual(r, { ok: true, stake: 250, targetStars: 75010, minTarget: 75010 });
});
check('rejects a target already met or one star away', () => {
    assert.strictEqual(validateOpen({ ...base, targetStars: 75000 }).ok, false);
    assert.strictEqual(validateOpen({ ...base, targetStars: 75001 }).ok, false);
});
check('rejects a target under the projected growth, and names the lowest one', () => {
    // 100 stars a day for 30 days is 3,000, slowed down to 2,942, and 96.7% of that is 2,844
    const r = validateOpen({ ...base, velocityPerDay: 100, targetStars: 77843 });
    assert.deepStrictEqual(r, { ok: false, error: 'Target must be at least 77,844 stars for that deadline.' });
    assert.strictEqual(validateOpen({ ...base, velocityPerDay: 100, targetStars: 77844 }).ok, true);
});
check('rounds the stake to the cent', () => {
    const r = validateOpen({ ...base, stake: 10.005, targetStars: 80000 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.stake, 10.01);
});
check('rejects a non-integer or non-positive target', () => {
    assert.strictEqual(validateOpen({ ...base, targetStars: 80000.5 }).ok, false);
    assert.strictEqual(validateOpen({ ...base, targetStars: 0 }).ok, false);
});
check('rejects a target too large to be exact, and names the highest one', () => {
    assert.strictEqual(validateOpen({ ...base, targetStars: MAX_TARGET_STARS }).ok, true);
    for (const targetStars of [MAX_TARGET_STARS + 1, 9.3e18, 1e300, '1e300']) {
        assert.deepStrictEqual(validateOpen({ ...base, targetStars }),
            { ok: false, error: 'Target can be at most 9,007,199,254,740,991 stars.' });
    }
});
check('rejects a target or a stake that is a list or an object', () => {
    for (const value of [null, [80000], {}, { toString: 1, valueOf: 1 }]) {
        assert.strictEqual(validateOpen({ ...base, targetStars: value }).ok, false);
        assert.strictEqual(validateOpen({ ...base, stake: value, targetStars: 80000 }).ok, false);
    }
});
check('rejects a stake out of range', () => {
    assert.strictEqual(validateOpen({ ...base, stake: 0.5, targetStars: 80000 }).ok, false);
    assert.strictEqual(validateOpen({ ...base, stake: 10000.01, targetStars: 80000 }).ok, false);
    assert.strictEqual(validateOpen({ ...base, stake: Infinity, targetStars: 80000 }).ok, false);
});
check('caps the total stake across open calls', () => {
    assert.strictEqual(validateOpen({ ...base, stake: 2000, openStake: 8000, targetStars: 80000 }).ok, true);
    const r = validateOpen({ ...base, stake: 2000.01, openStake: 8000, targetStars: 80000 });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /\$8,000\.00 open/);
});
check('rejects a deadline too soon or too far out', () => {
    assert.strictEqual(validateOpen({ ...base, targetStars: 80000, deadlineMs: NOW + 1000 }).ok, false);
    assert.strictEqual(validateOpen({ ...base, targetStars: 80000, deadlineMs: NOW + 400 * day }).ok, false);
});

// resolveStars
check('uses the first reading after the deadline', () => {
    assert.deepStrictEqual(resolveStars({ readingAfter: { stars: 81000 }, pricedHours: 0, lastKnownStars: 90000 }), { stars: 81000 });
});
check('waits for a reading until pricing has run in six hours since the deadline', () => {
    assert.strictEqual(SETTLE_GRACE_HOURS, 6);
    for (const pricedHours of [0, 1, 5]) {
        assert.strictEqual(resolveStars({ readingAfter: null, pricedHours, lastKnownStars: 79000 }), 'wait');
        assert.strictEqual(resolveStars({ readingAfter: null, pricedHours, lastKnownStars: null }), 'wait');
    }
});
check('waits when the hours of pricing are unknown', () => {
    assert.strictEqual(resolveStars({ readingAfter: null, lastKnownStars: 79000 }), 'wait');
});
check('then falls back to the last known count, so a hidden repo is still judged', () => {
    assert.deepStrictEqual(resolveStars({ readingAfter: null, pricedHours: 6, lastKnownStars: 79000 }), { stars: 79000 });
});
check('voids only when there is no star data at all', () => {
    assert.strictEqual(resolveStars({ readingAfter: null, pricedHours: 6, lastKnownStars: null }), 'void');
});

// settle
check('a met target wins and returns 2x the stake', () => {
    assert.deepStrictEqual(settle({ targetStars: 80000, stake: 250, resolvedStars: 80000 }), { status: 'won', payout: 500 });
    assert.deepStrictEqual(settle({ targetStars: 80000, stake: 250, resolvedStars: 81234 }), { status: 'won', payout: 500 });
});
check('a missed target loses and returns nothing', () => {
    assert.deepStrictEqual(settle({ targetStars: 80000, stake: 250, resolvedStars: 79999 }), { status: 'lost', payout: 0 });
});
check('payout multiplier is even-money (2x)', () => {
    assert.strictEqual(PAYOUT_MULTIPLIER, 2);
    assert.strictEqual(settle({ targetStars: 1, stake: 33.33, resolvedStars: 1 }).payout, 66.66);
});

// voidRefund
check('a void refunds exactly the stake', () => {
    assert.deepStrictEqual(voidRefund({ stake: 250 }), { status: 'void', payout: 250 });
});

// the calls form works out the min target with its own copy of the rule
(async () => {
    const path = require('path');
    const { pathToFileURL } = require('url');
    const frontend = await import(
        pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'lib', 'calls.ts')).href
    );
    check('the frontend min target matches the ledger', () => {
        const cases = [
            [50000, 100, 30 * day], [200, 0, 2 * day], [75000, 2000, 30 * day],
            [1234, 17.5, 3.5 * day], [999999, 0.2, 364 * day], [245000, 41.7, 1.02 * day],
            [1100, 5000, 7 * day], [60000, 33.3, 44.9 * day], [60000, 33.3, 45.1 * day],
            [0, 10, day], [5000, -3, 9 * day], [5000, 20, -day],
        ];
        for (const [currentStars, velocityPerDay, horizonMs] of cases) {
            assert.strictEqual(
                frontend.minTarget(currentStars, velocityPerDay, horizonMs),
                minTarget({ currentStars, velocityPerDay, horizonMs })
            );
        }
    });

    if (failures) {
        console.error(`\n${failures} test(s) FAILED`);
        process.exit(1);
    }
    console.log(`\nAll Repo Calls tests pass.`);
})();

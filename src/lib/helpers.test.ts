import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    beaufort,
    budgetAllows,
    cloudsPercent,
    dayLength,
    disabledGroupPaths,
    extractValue,
    formatDate,
    iconUrl,
    isoTime,
    localParts,
    parseApiDate,
    remainingCalls,
    round,
    scheduleOffsetMinutes,
    shiftMinutes,
    smallestGapHours,
    timeToMinutes,
} from './helpers';

const ICONS = 'https://cs3.wettercomassets.com/wcomv5/images/icons/weather';

describe('helpers', () => {
    describe('extractValue()', () => {
        it('returns plain numbers unchanged', () => {
            assert.equal(extractValue(21), 21);
            assert.equal(extractValue(-3.5), -3.5);
        });

        it('unwraps the nested API value objects', () => {
            assert.equal(extractValue({ value: 7 }), 7);
            assert.equal(extractValue({ avg: 12.5 }), 12.5);
            assert.equal(extractValue({ min: 1, max: 8, avg: 4 }), 4, 'avg wins over min/max');
            assert.equal(extractValue({ value: null, avg: 3 }), 3, 'null members are skipped');
        });

        it('falls back to 0 for null, undefined and garbage', () => {
            assert.equal(extractValue(null), 0);
            assert.equal(extractValue(undefined), 0);
            assert.equal(extractValue(NaN), 0);
            assert.equal(extractValue({}), 0);
            assert.equal(extractValue('not a number'), 0);
        });
    });

    describe('parseApiDate()', () => {
        it('reads a bare YYYY-MM-DD as local midnight, not UTC', () => {
            const date = parseApiDate('2026-08-06');
            assert.notEqual(date, null);
            assert.equal(date!.getFullYear(), 2026);
            assert.equal(date!.getMonth(), 7);
            assert.equal(date!.getDate(), 6, 'must not roll back a day west of UTC');
        });

        it('returns null for unusable input', () => {
            assert.equal(parseApiDate(''), null);
            assert.equal(parseApiDate('nonsense'), null);
        });
    });

    describe('formatDate()', () => {
        it('formats as DD.MM.YYYY', () => {
            assert.equal(formatDate('2026-08-06'), '06.08.2026');
        });
    });

    describe('iconUrl()', () => {
        it('prefers the file name delivered by the API', () => {
            assert.equal(iconUrl({ state: 63, icon: 'd_e_63.svg' }, ICONS), `${ICONS}/d_e_63.svg`);
            assert.equal(iconUrl({ state: 0, icon: 'n_0.svg' }, ICONS), `${ICONS}/n_0.svg`, 'night icons must survive');
        });

        it('builds a fallback name only when the API omits the icon', () => {
            assert.equal(iconUrl({ state: 1 }, ICONS), `${ICONS}/d_1.svg`);
            assert.equal(iconUrl({ state: 1 }, ICONS, true), `${ICONS}/n_1.svg`);
            assert.equal(iconUrl(null, ICONS), `${ICONS}/d_999.svg`);
        });
    });

    describe('cloudsPercent()', () => {
        it('uses avg for summary and space items', () => {
            assert.equal(cloudsPercent({ min: 0, max: 37.5, avg: 12.5 }), 12.5);
        });

        it('converts hourly oktas into percent', () => {
            assert.equal(cloudsPercent({ low: 0, middle: 37.5, high: 50, eights: 6 }), 75);
            assert.equal(cloudsPercent({ eights: 8 }), 100);
        });
    });

    describe('localParts()', () => {
        it('resolves the hour in the location time zone, not the host time zone', () => {
            const parts = localParts('2026-08-06T12:00:00.000Z', 'Europe/Berlin');
            assert.deepEqual(parts, { date: '2026-08-06', hour: '14' });
        });

        it('crosses the date line correctly', () => {
            const parts = localParts('2026-08-06T12:30:00.000Z', 'Pacific/Auckland');
            assert.deepEqual(parts, { date: '2026-08-07', hour: '00' });
        });

        it('returns null for unusable timestamps', () => {
            assert.equal(localParts('', 'Europe/Berlin'), null);
            assert.equal(localParts('nonsense', 'Europe/Berlin'), null);
        });
    });

    describe('isoTime() and dayLength()', () => {
        it('extracts HH:MM from an offset-carrying ISO string', () => {
            assert.equal(isoTime('2026-08-06T06:17:49+02:00'), '06:17');
            assert.equal(isoTime(null), '');
        });

        it('computes the day length', () => {
            assert.equal(dayLength('2026-08-06T06:00:00+02:00', '2026-08-06T20:30:00+02:00'), 14.5);
            assert.equal(dayLength(null, null), 0);
        });
    });

    describe('timeToMinutes() and smallestGapHours()', () => {
        it('parses HH:MM and rejects nonsense', () => {
            assert.equal(timeToMinutes('01:10'), 70);
            assert.equal(timeToMinutes('18:40'), 1120);
            assert.equal(timeToMinutes('25:00'), null);
            assert.equal(timeToMinutes('abc'), null);
        });

        it('measures the smallest gap around the 24 h clock', () => {
            // 01:10 / 11:40 / 18:40 → 10.5 h, 7 h, 6.5 h
            const gap = smallestGapHours([70, 700, 1120]);
            assert.equal(gap, 6.5);
        });

        it('detects the v2 scheduling bug: 04:15 and 15:15 are only 11 h apart', () => {
            assert.equal(smallestGapHours([255, 915]), 11);
        });
    });

    describe('scheduleOffsetMinutes() and shiftMinutes()', () => {
        it('is stable for the same seed', () => {
            const a = scheduleOffsetMinutes('4b1e0c2a-9d55-4f8e-a1c7-0b2d3e4f5a6b', 15);
            const b = scheduleOffsetMinutes('4b1e0c2a-9d55-4f8e-a1c7-0b2d3e4f5a6b', 15);
            assert.equal(a, b, 'a restart must not move the schedule');
        });

        it('stays inside the requested window', () => {
            for (let i = 0; i < 500; i++) {
                const offset = scheduleOffsetMinutes(`installation-${i}`, 15);
                assert.ok(offset >= -15);
                assert.ok(offset <= 15);
            }
        });

        it('spreads different installations over the whole window', () => {
            const seen = new Set<number>();
            for (let i = 0; i < 500; i++) {
                seen.add(scheduleOffsetMinutes(`installation-${i}`, 15));
            }
            // 31 possible values; anything close to that means the hash is not
            // clustering. A poor hash would collapse to a handful of buckets.
            assert.ok(seen.size >= 25, `only ${seen.size} distinct offsets`);
        });

        it('returns 0 when no spread is wanted', () => {
            assert.equal(scheduleOffsetMinutes('whatever', 0), 0);
        });

        it('wraps around midnight in both directions', () => {
            assert.equal(shiftMinutes(10, -15), 1435, '00:10 minus 15 min is 23:55');
            assert.equal(shiftMinutes(1435, 15), 10, '23:55 plus 15 min is 00:10');
            assert.equal(shiftMinutes(70, 0), 70);
        });

        it('keeps the gaps between the fetch times unchanged', () => {
            const times = [70, 700, 1120]; // 01:10, 11:40, 18:40
            const before = smallestGapHours(times);
            for (const offset of [-15, -7, 0, 3, 15]) {
                const shifted = times.map((t) => shiftMinutes(t, offset));
                assert.equal(smallestGapHours(shifted), before, `offset ${offset} changed the smallest gap`);
            }
        });
    });

    describe('beaufort()', () => {
        it('follows the km/h table at every boundary', () => {
            const table: [number, number][] = [
                [0, 0],
                [1, 1],
                [5, 1],
                [6, 2],
                [11, 2],
                [12, 3],
                [19, 3],
                [20, 4],
                [28, 4],
                [29, 5],
                [38, 5],
                [39, 6],
                [49, 6],
                [50, 7],
                [61, 7],
                [62, 8],
                [74, 8],
                [75, 9],
                [88, 9],
                [89, 10],
                [102, 10],
                [103, 11],
                [117, 11],
                [118, 12],
                [250, 12],
            ];
            for (const [kmh, force] of table) {
                assert.equal(beaufort(kmh), force, `${kmh} km/h`);
            }
        });

        it('rounds decimals instead of dropping them into the gap between two forces', () => {
            assert.equal(beaufort(5.4), 1);
            assert.equal(beaufort(5.5), 2);
            assert.equal(beaufort(0.4), 0);
            assert.equal(beaufort(117.6), 12);
        });

        it('reads the API value objects and survives garbage', () => {
            assert.equal(beaufort({ value: 38.6 }), 6);
            assert.equal(beaufort(null), 0);
            assert.equal(beaufort(undefined), 0);
            assert.equal(beaufort('windy'), 0);
            assert.equal(beaufort(-3), 0);
        });
    });

    describe('round()', () => {
        it('removes float noise and survives NaN', () => {
            assert.equal(round(5.137, 2), 5.14);
            assert.equal(round(12.34567, 1), 12.3);
            assert.equal(round(NaN), 0);
            assert.equal(round(Infinity), 0);
        });
    });

    describe('remainingCalls()', () => {
        it('counts down to 0 and never below', () => {
            assert.equal(remainingCalls(0, 100), 100, 'a fresh month has everything left');
            assert.equal(remainingCalls(94, 100), 6);
            assert.equal(remainingCalls(100, 100), 0);
            assert.equal(remainingCalls(120, 100), 0);
        });

        it('never runs out without a limit, so that retries stay possible', () => {
            assert.equal(remainingCalls(0, 0), Infinity);
            assert.equal(remainingCalls(9999, 0), Infinity);
        });
    });

    describe('budgetAllows()', () => {
        const limit = 100;

        it('permits three fetches a day for a whole clean month', () => {
            let usage = 0;
            for (let day = 1; day <= 31; day++) {
                for (const tier of [1, 2, 3]) {
                    const verdict = budgetAllows(usage, limit, tier, new Date(2026, 7, day, 12));
                    if (verdict.allowed) {
                        usage++;
                    }
                }
            }
            assert.equal(usage, 93);
        });

        it('never exceeds the limit, whatever the starting point', () => {
            for (const start of [0, 10, 20, 40, 70, 95]) {
                let usage = start;
                for (let day = 1; day <= 31; day++) {
                    for (const tier of [1, 2, 3]) {
                        if (budgetAllows(usage, limit, tier, new Date(2026, 7, day, 12)).allowed) {
                            usage++;
                        }
                    }
                }
                assert.ok(usage <= limit, `starting from ${start}`);
            }
        });

        it('drops the lowest priority first', () => {
            // 6 August → 26 days left including today.
            // tier 3 needs 78 more calls, tier 2 needs 52, tier 1 needs 26.
            const now = new Date(2026, 7, 6, 12);
            assert.equal(budgetAllows(40, limit, 3, now).allowed, false, 'tier 3 goes first');
            assert.equal(budgetAllows(40, limit, 2, now).allowed, true, 'tier 2 still fits');
            assert.equal(budgetAllows(40, limit, 1, now).allowed, true, 'tier 1 survives longest');
        });

        it('stops everything once the hard limit is reached', () => {
            const now = new Date(2026, 7, 8, 12);
            assert.deepEqual(budgetAllows(100, limit, 1, now), { allowed: false, mode: 'limit' });
            assert.equal(budgetAllows(120, limit, 1, now).allowed, false);
        });

        it('treats a limit of 0 as "no limit configured"', () => {
            assert.equal(budgetAllows(9999, 0, 3, new Date(2026, 7, 6, 12)).allowed, true);
        });

        it('falls back to every other day instead of stopping completely', () => {
            assert.equal(budgetAllows(95, limit, 1, new Date(2026, 7, 7, 12)).allowed, false, 'odd day');
            assert.equal(budgetAllows(95, limit, 1, new Date(2026, 7, 8, 12)).allowed, true, 'even day');
        });
    });

    describe('disabledGroupPaths()', () => {
        const defaults = JSON.parse(readFileSync(join(__dirname, '../../io-package.json'), 'utf8')).native as ioBroker.AdapterConfig;

        // Object tree of an instance that once had every group switched on for all days.
        const tree = (days: number): string[] => {
            const ids = ['info', 'info.connection', 'info.location', 'forecast_json', 'hourly_json', 'current', 'current.temp', 'current.sunrise'];
            for (let day = 0; day < days; day++) {
                ids.push(`day_${day}`, `day_${day}.temp_max`, `day_${day}.warn_active`);
                ids.push(`day_${day}.astro`, `day_${day}.astro.sunrise`);
                ids.push(`day_${day}.spaces`, `day_${day}.spaces.night`, `day_${day}.spaces.night.temp_max`);
                ids.push(`day_${day}.hourly`, `day_${day}.hourly.00`, `day_${day}.hourly.00.valid`);
            }
            return ids;
        };

        it('deletes nothing while all groups are on', () => {
            assert.deepEqual(disabledGroupPaths(tree(2), defaults), []);
            assert.deepEqual(disabledGroupPaths(tree(14), { ...defaults, hourlyDays: 14 }), []);
        });

        it('deletes nothing when an option is missing in the settings', () => {
            assert.deepEqual(disabledGroupPaths(tree(14), {}), []);
            const empty = { hourlyDays: undefined, enableHourly: undefined, enableSpaces: null, enableAstro: undefined, enableCurrent: null, enableJson: undefined };
            assert.deepEqual(disabledGroupPaths(tree(14), empty as any), []);
            for (const hourlyDays of [null, '', ' ', 'two', NaN]) {
                assert.deepEqual(disabledGroupPaths(tree(14), { ...defaults, hourlyDays } as any), [], `hourlyDays ${String(hourlyDays)}`);
            }
        });

        it('takes only an explicit false as switched off', () => {
            for (const value of [true, 'false', 0, 1, '']) {
                const config = { enableHourly: value, enableSpaces: value, enableAstro: value, enableCurrent: value, enableJson: value };
                assert.deepEqual(disabledGroupPaths(tree(2), config as any), [], `value ${JSON.stringify(value)}`);
            }
        });

        it('deletes the hourly values of the days that are no longer covered', () => {
            assert.deepEqual(disabledGroupPaths(tree(4), { ...defaults, hourlyDays: 2 }), ['day_2.hourly', 'day_3.hourly']);
            assert.deepEqual(disabledGroupPaths(tree(3), { ...defaults, hourlyDays: '1' } as any), ['day_1.hourly', 'day_2.hourly'], 'number stored as text');
        });

        it('rounds the hourly days like the code that writes them', () => {
            assert.deepEqual(disabledGroupPaths(tree(4), { ...defaults, hourlyDays: 2.5 }), ['day_3.hourly']);
            assert.deepEqual(disabledGroupPaths(tree(4), { ...defaults, hourlyDays: 2.4 }), ['day_2.hourly', 'day_3.hourly']);
        });

        it('compares the day as a number', () => {
            const paths = disabledGroupPaths(tree(14), { ...defaults, hourlyDays: 9 });
            assert.deepEqual(paths, ['day_9.hourly', 'day_10.hourly', 'day_11.hourly', 'day_12.hourly', 'day_13.hourly']);
        });

        it('deletes "current" together with the hourly values it is copied from', () => {
            assert.deepEqual(disabledGroupPaths(tree(2), { ...defaults, enableHourly: false }), ['current', 'day_0.hourly', 'day_1.hourly']);
            assert.deepEqual(disabledGroupPaths(tree(1), { ...defaults, hourlyDays: 0 }), ['current', 'day_0.hourly']);
            assert.deepEqual(disabledGroupPaths(tree(2), { ...defaults, enableCurrent: false }), ['current']);
        });

        it('deletes only the group that was switched off', () => {
            assert.deepEqual(disabledGroupPaths(tree(2), { ...defaults, enableSpaces: false }), ['day_0.spaces', 'day_1.spaces']);
            assert.deepEqual(disabledGroupPaths(tree(2), { ...defaults, enableAstro: false }), ['day_0.astro', 'day_1.astro']);
            assert.deepEqual(disabledGroupPaths(tree(2), { ...defaults, enableJson: false }), ['forecast_json', 'hourly_json']);
        });

        it('leaves daily values, info and foreign ids alone when everything is off', () => {
            const off = { enableHourly: false, enableSpaces: false, enableAstro: false, enableCurrent: false, enableJson: false, enableWarnings: false, enableExtended: false, enableSnow: false };
            const others = ['day_0.hourly_note', 'day_x.hourly', 'my_day_0.hourly', 'currently', 'current_note', 'info.current', 'forecast_json.copy', 'astro', 'spaces.night'];
            assert.deepEqual(disabledGroupPaths([...tree(1), ...others], off), ['current', 'day_0.astro', 'day_0.hourly', 'day_0.spaces', 'forecast_json', 'hourly_json']);
        });

        it('finds what an interrupted deletion left behind', () => {
            assert.deepEqual(disabledGroupPaths(['day_1.hourly.23.temp', 'current.wind_bft'], { ...defaults, enableHourly: false }), ['current', 'day_1.hourly']);
        });

        it('returns nothing when there is nothing left to delete', () => {
            assert.deepEqual(disabledGroupPaths([], { ...defaults, enableHourly: false }), []);
            assert.deepEqual(disabledGroupPaths(['info.status', 'day_0', 'day_0.temp_max'], { ...defaults, enableHourly: false }), []);
        });
    });
});

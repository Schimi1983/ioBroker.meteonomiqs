/*
 * ioBroker.meteonomiqs
 *
 * Weather forecast from wetter.com via the Meteonomiqs Public Weather API v4.0.
 * https://doc.meteonomiqs.com/doc/forecast_v4_0.html
 *
 * Design notes worth knowing before changing things:
 *
 *  - One API call returns summary + spaces + hourly. Every state this adapter
 *    creates comes out of that single response, so enabling more groups never
 *    costs additional quota.
 *  - Free plans are capped (100 calls/month by default). Fetches therefore carry
 *    a priority tier; when the budget gets tight the lowest tier drops out first
 *    instead of the adapter stalling for the rest of the month.
 *  - `current` is refreshed hourly from the already-written hourly states, not
 *    from the cached payload. That way it survives an adapter restart and never
 *    triggers a request.
 */

import * as utils from '@iobroker/adapter-core';
import { ASTRO_FIELDS, CURRENT_EXTRA, DAY_FIELDS, HOUR_FIELDS, LEGACY_SPACE_FIELDS, roleFor, SPACE_FIELDS, SPACE_SEGMENTS } from './lib/fields';
import {
    budgetAllows,
    cloudsPercent,
    coerceValue,
    dayKey,
    disabledGroupPaths,
    extractValue,
    formatDate,
    getDayName,
    iconUrl,
    isoTime,
    localParts,
    monthKey,
    pad,
    remainingCalls,
    round,
    scheduleOffsetMinutes,
    shiftMinutes,
    smallestGapHours,
    timeToMinutes,
} from './lib/helpers';
import type { Translated } from './lib/i18n';
import { NOW_PREFIX, dayHourPrefix, dayLabel, dayPrefix, daySegmentPrefix, hourLabel, label, prefixed, segmentLabel } from './lib/i18n';
import type { TimerHandle } from './lib/scheduler';
import { scheduleDaily, scheduleHourly } from './lib/scheduler';
import type { ApiForecast, ApiHourlyItem, ApiSpacesDay, ApiSummaryItem, FetchReason, FieldDef, FieldGroup, RenderContext, UpdateTime } from './lib/types';

const BASE_URL = 'https://forecast.meteonomiqs.com/v4_0';
const ICON_BASE_URL = 'https://cs3.wettercomassets.com/wcomv5/images/icons/weather';
const MAX_FORECAST_DAYS = 14;
const CLEANUP_UP_TO_DAY = 25;
const RETRY_DELAY_MS = 30000;
/**
 * How long a stored forecast still counts as usable after a restart. A day plus
 * two hours of slack covers every normal schedule; anything older should show up
 * as disconnected rather than pretending the data is current.
 */
const FORECAST_USABLE_FOR_MS = 26 * 60 * 60 * 1000;
/**
 * Every installation ships with the same default fetch times. Without a spread,
 * all of them would call the API in the very same minute. Fifteen minutes either
 * way distributes the load over half an hour and is far too small to matter for
 * a weather forecast.
 */
const SCHEDULE_SPREAD_MINUTES = 15;

class WetterComAdapter extends utils.Adapter {
    private timers: TimerHandle[] = [];
    private ensured = new Set<string>();
    /**
     * States whose next write must be unconditional because their stored value
     * still carries a quality other than "good". See `writeState()`.
     */
    private pendingQualityFix = new Set<string>();
    private isFetching = false;
    /** Ends the running API request on unload. */
    private requestAbort: AbortController | null = null;
    private authFailed = false;
    private unloaded = false;

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'meteonomiqs' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ---------------------------------------------------------------- lifecycle

    private async onReady(): Promise<void> {
        await this.setStateAsync('info.connection', { val: false, ack: true });

        const times = this.parseUpdateTimes();
        if (times.length === 0) {
            this.log.error('No valid update times configured. Please check the instance settings.');
            return;
        }

        this.validateSchedule(times);

        await this.ensureInfoStates();
        // Here and not only after a fetch, because the startup fetch may be
        // skipped by the cooldown. Before the first subscription and timer, so
        // it never runs at the same time as a fetch.
        await this.cleanupDisabledGroups();
        if (this.unloaded) {
            return;
        }
        this.subscribeStates('info.force_update');
        this.subscribeStates('info.reset_counter');
        // `ensured` remembers which objects exist so they are not looked up
        // again on every write. If someone deletes a state or a whole day in
        // the object browser while the adapter runs, that memory has to be
        // corrected, otherwise the object only comes back after a restart and
        // every write in between ends up as "has no existing object".
        this.subscribeObjects('*');

        const offset = await this.resolveScheduleOffset();
        const planned: string[] = [];

        for (const entry of times) {
            const minutes = timeToMinutes(entry.time);
            if (minutes === null) {
                continue;
            }
            // The same offset is applied to every time, so the gaps between the
            // fetches - and with them the cooldown check - stay exactly as
            // configured.
            const shifted = shiftMinutes(minutes, offset);
            planned.push(`${pad(Math.floor(shifted / 60))}:${pad(shifted % 60)} (tier ${entry.tier})`);
            const handle = scheduleDaily(this, Math.floor(shifted / 60), shifted % 60, () => {
                void this.fetchForecast('scheduled', entry.tier, entry.time);
            });
            this.timers.push(handle);
        }

        this.log.info(`Fetch schedule: ${planned.join(', ')} - shifted by ${offset >= 0 ? '+' : ''}${offset} min against the configured times so that not every installation calls the API in the same minute.`);

        // Daily period roll so the counters flip over promptly in the UI. The
        // actual reset is additionally done lazily on every budget check, so a
        // host that was switched off at midnight does not break the counters.
        this.timers.push(scheduleDaily(this, 0, 1, () => void this.rollPeriods()));

        if (this.currentEnabled) {
            this.timers.push(scheduleHourly(this, 1, () => void this.updateCurrent('hourly')));
        } else if (this.config.enableCurrent) {
            this.log.info('The folder "current" is switched off: it needs hourly values for at least one day (instance settings, tab "Data").');
        }

        const skipped = await this.fetchForecast('startup');
        if (this.unloaded) {
            return;
        }

        // `current` must not depend on the startup fetch: that fetch is skipped
        // whenever the cooldown, the budget or a missing key says so.
        await this.updateCurrent('startup');

        // Without this, every restart would leave the instance marked as offline
        // in the admin until the next scheduled fetch, which can be more than ten
        // hours away with the default schedule. Only for a skipped fetch: after a
        // rejected key or a network error the instance has to stay disconnected.
        if (skipped && !this.unloaded) {
            await this.updateConnectionByForecastAge();
        }
    }

    /**
     * Per-installation offset for the fetch times.
     *
     * Seeded with the ioBroker installation UUID so the value is stable across
     * restarts but differs between users. Falls back to the namespace when the
     * UUID cannot be read, which at least separates several instances on the
     * same host.
     *
     * @returns Offset in minutes.
     */
    private async resolveScheduleOffset(): Promise<number> {
        // Explicitly widened: adapter-core types `namespace` as the template
        // literal `${string}.${number}`, so the inferred type would reject the
        // plain string coming from the UUID.
        let seed: string = this.namespace;
        try {
            const meta = await this.getForeignObjectAsync('system.meta.uuid');
            const uuid = meta?.native?.uuid;
            if (typeof uuid === 'string' && uuid.length > 0) {
                seed = uuid;
            }
        } catch (e) {
            this.log.debug(`Could not read system.meta.uuid, falling back to the namespace: ${String(e)}`);
        }
        return scheduleOffsetMinutes(seed, SCHEDULE_SPREAD_MINUTES);
    }

    /**
     * Reports the instance as connected as long as the stored forecast is usable.
     *
     * For the cases in which no new forecast arrived although the key and the
     * network are fine: a fetch skipped by the cooldown or the budget tiers, or
     * an answer of the server without a forecast. A single such answer is no
     * reason to show the instance as disconnected until the next fetch, an
     * outage that lasts longer than a day is.
     */
    private async updateConnectionByForecastAge(): Promise<void> {
        const lastSync = await this.getNumber('info.last_sync_ts');
        const usable = lastSync > 0 && Date.now() - lastSync <= FORECAST_USABLE_FOR_MS;
        await this.setStateChangedAsync('info.connection', { val: usable, ack: true });
        this.log.debug(`No new forecast, the stored one is ${usable ? 'still current — reporting as connected' : 'outdated — reporting as disconnected'}.`);
    }

    /**
     * Forgets deleted objects, so the next fetch creates them again.
     *
     * @param id Full object id.
     * @param obj The object, or null/undefined when it was deleted.
     */
    private onObjectChange(id: string, obj: ioBroker.Object | null | undefined): void {
        if (obj) {
            return;
        }
        const prefix = `${this.namespace}.`;
        const relative = id.startsWith(prefix) ? id.slice(prefix.length) : id;
        if (this.ensured.delete(relative)) {
            this.pendingQualityFix.delete(relative);
            this.log.debug(`Object deleted, will be recreated on the next fetch: ${relative}`);
        }
    }

    private onUnload(callback: () => void): void {
        try {
            this.unloaded = true;
            for (const timer of this.timers) {
                timer.cancel();
            }
            this.timers = [];
            // In compact mode the process goes on, so the request would as well.
            this.requestAbort?.abort();
            void this.setState('info.connection', { val: false, ack: true });
        } catch {
            // nothing we can do at this point
        } finally {
            callback();
        }
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.ack || state.val !== true) {
            return;
        }
        if (id.endsWith('info.force_update')) {
            void this.setStateAsync('info.force_update', { val: false, ack: true });
            this.authFailed = false;
            this.log.info('Manual update triggered (bypasses the cooldown, the monthly limit still applies).');
            void this.fetchForecast('manual');
        } else if (id.endsWith('info.reset_counter')) {
            void this.setStateAsync('info.reset_counter', { val: false, ack: true });
            this.log.warn('Monthly request counter reset to 0 by user request.');
            void this.setStateAsync('info.requests_month', { val: 0, ack: true });
            void this.setStateAsync('info.requests_month_period', { val: monthKey(new Date()), ack: true });
            void this.updateRequestsLeft(0);
        }
    }

    // ------------------------------------------------------------- configuration

    private parseUpdateTimes(): UpdateTime[] {
        const raw = Array.isArray(this.config.updateTimes) ? this.config.updateTimes : [];
        const result: UpdateTime[] = [];
        for (const entry of raw) {
            const minutes = timeToMinutes(String(entry?.time ?? ''));
            if (minutes === null) {
                this.log.warn(`Ignoring invalid update time "${String(entry?.time)}" (expected HH:MM).`);
                continue;
            }
            const tier = Math.max(1, Math.round(Number(entry?.tier) || 1));
            result.push({ time: String(entry.time).trim(), tier });
        }
        return result;
    }

    /** `current` is copied from the hourly values, so without them it counts as switched off. */
    private get currentEnabled(): boolean {
        return !!this.config.enableCurrent && !!this.config.enableHourly && !(Number(this.config.hourlyDays) < 1);
    }

    private get maxTier(): number {
        return this.parseUpdateTimes().reduce((max, entry) => Math.max(max, entry.tier), 1);
    }

    /**
     * Two checks that would otherwise only show up as "no data arrives":
     * is the cooldown shorter than the smallest gap between two fetches, and
     * does the chosen cadence fit into the monthly budget at all?
     *
     * @param times The configured update times with their priority tiers.
     */
    private validateSchedule(times: UpdateTime[]): void {
        const minutes = times.map((t) => timeToMinutes(t.time)).filter((m): m is number => m !== null);
        const plan = times.map((t) => `${t.time} (tier ${t.tier})`).join(' | ');
        this.log.info(`Update schedule: ${plan}`);

        const gap = smallestGapHours(minutes);
        const cooldown = Number(this.config.minHoursBetweenUpdates) || 0;
        if (times.length > 1 && cooldown >= gap) {
            this.log.error(
                `Configuration problem: the cooldown (${cooldown} h) is greater than or equal to the smallest gap between two update times (${gap.toFixed(1)} h). ` +
                    'At least one fetch will always be skipped. Please lower "Minimum hours between updates".',
            );
        }

        const perDay = this.maxTier;
        const limit = Number(this.config.monthlyLimit) || 0;
        const worstCase = perDay * 31;
        if (limit > 0 && worstCase > limit) {
            this.log.warn(`Budget warning: ${perDay} fetches per day add up to ${worstCase} calls in a 31-day month, but the limit is ${limit}. ` + 'The priority tiers will start dropping fetches towards the end of the month.');
        } else if (limit > 0) {
            this.log.info(`Budget: ${perDay} fetches/day = at most ${worstCase} calls/month out of ${limit} (${limit - worstCase} spare).`);
        }
    }

    private async resolveLocation(): Promise<{ lat: string; lon: string; lang: string } | null> {
        const system = await this.getForeignObjectAsync('system.config');
        const sysLang = (system?.common as any)?.language || 'en';
        const lang = String(this.config.language || '').trim() || sysLang;

        if (!this.config.useSystemLocation) {
            const lat = Number(this.config.latitude);
            const lon = Number(this.config.longitude);
            if (!isFinite(lat) || !isFinite(lon) || (lat === 0 && lon === 0)) {
                this.log.error('Manual coordinates are missing or invalid. Please check the instance settings.');
                return null;
            }
            return { lat: lat.toFixed(3), lon: lon.toFixed(3), lang };
        }

        const lat = Number((system?.common as any)?.latitude);
        const lon = Number((system?.common as any)?.longitude);
        if (!isFinite(lat) || !isFinite(lon)) {
            this.log.error('No location configured in the ioBroker system settings (Settings → System → Location).');
            return null;
        }
        return { lat: lat.toFixed(3), lon: lon.toFixed(3), lang };
    }

    // -------------------------------------------------------------- object tree

    private groupEnabled(group?: FieldGroup): boolean {
        switch (group) {
            case 'warn':
                return !!this.config.enableWarnings;
            case 'astro':
                return !!this.config.enableAstro;
            case 'extended':
                return !!this.config.enableExtended;
            case 'snow':
                return !!this.config.enableSnow;
            default:
                return true;
        }
    }

    private async ensureChannel(id: string, name: ioBroker.StringOrTranslated): Promise<void> {
        if (this.ensured.has(id)) {
            return;
        }
        const existing = await this.getObjectAsync(id);
        if (!existing) {
            await this.setObjectNotExistsAsync(id, { type: 'channel', common: { name }, native: {} });
        } else if (!WetterComAdapter.sameLabel(existing.common?.name, name)) {
            await this.extendObjectAsync(id, { common: { name } });
        }
        this.ensured.add(id);
    }

    private async ensureState(id: string, name: ioBroker.StringOrTranslated, type: ioBroker.CommonType, role: string, unit?: string, write = false, range: { min?: number; max?: number } = {}): Promise<void> {
        if (this.ensured.has(id)) {
            return;
        }
        // A button is write-only. `common.read: true` on role "button" makes the
        // admin offer it as a readable value as well, which the repository review
        // rejects — the state carries no information, it only triggers an action.
        const read = role !== 'button';
        const common = { name, type, role, unit: unit || undefined, read, write, min: range.min, max: range.max };
        const existing = await this.getObjectAsync(id);

        if (!existing) {
            await this.setObjectNotExistsAsync(id, {
                type: 'state',
                common: { ...common, def: WetterComAdapter.initValue(type) },
                native: {},
            });
        } else {
            const c = existing.common ?? ({} as ioBroker.StateCommon);
            const drifted = !WetterComAdapter.sameLabel(c.name, name) || c.type !== type || c.role !== role || (c.unit || undefined) !== common.unit || c.read !== read || c.write !== write || c.min !== common.min || c.max !== common.max;
            if (drifted) {
                // Metadata is owned by the adapter. Without this, a corrected
                // label, role or unit would only ever reach fresh installations.
                await this.extendObjectAsync(id, { common });
                this.log.debug(`Updated object metadata: ${id}`);
            }
        }

        // A state created from `common.def` is materialised with quality 0x20
        // ("substitute initial value"). If the first real value happens to equal
        // the default — 0 mm of rain, no warning, no snow — setStateChanged
        // skips the write and the state keeps that quality forever. The admin
        // then shows the value in orange and scripts reading `q` see it as not
        // measured. Remember such states and write them unconditionally once.
        const stored = await this.getStateAsync(id);
        if (!stored || (stored.q ?? 0) !== 0) {
            this.pendingQualityFix.add(id);
        }

        this.ensured.add(id);
    }

    /**
     * Writes a state value, forcing the write while the stored value still
     * carries a substituted quality.
     *
     * @param id State id relative to the adapter namespace.
     * @param val Value to store.
     * @returns Promise that resolves once the value is written.
     */
    private writeState(id: string, val: ioBroker.StateValue): Promise<unknown> {
        if (this.pendingQualityFix.has(id)) {
            this.pendingQualityFix.delete(id);
            return this.setStateAsync(id, { val, ack: true, q: 0 });
        }
        return this.setStateChangedAsync(id, { val, ack: true });
    }

    /**
     * Compares two state labels, which may be a plain string or a translation map.
     *
     * @param a First label.
     * @param b Second label.
     * @returns True when both describe the same label.
     */
    private static sameLabel(a: unknown, b: unknown): boolean {
        return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    }

    private static initValue(type: ioBroker.CommonType): ioBroker.StateValue {
        return type === 'number' ? 0 : type === 'boolean' ? false : '';
    }

    /**
     * Builds the translated state label.
     *
     * The prefix is translated as a whole rather than per language at the call
     * site — otherwise the English wording would end up in the German name.
     *
     * @param field Field definition carrying the English and German label.
     * @param field.name English label, which doubles as the translation key.
     * @param field.nameDe German label, used when the key is not in the table.
     * @param prefix Translated label prefix, e.g. "Now" / "Jetzt".
     * @returns The label in all supported languages.
     */
    private fieldName(field: { name: string; nameDe: string }, prefix: Translated): ioBroker.StringOrTranslated {
        return prefixed(prefix, label(field.name, field.nameDe));
    }

    /**
     * Creates and writes all fields of a table in one place.
     *
     * @param basePath State prefix the fields are created under.
     * @param prefix Translated label prefix, e.g. "Day 0" / "Tag 0".
     * @param fields The field table to render.
     * @param source API object the getters read from.
     * @param ctx Language, time zone and icon base URL.
     * @param buffer Collects the pending writes so they can be awaited together.
     * @param dayIndex Index N when rendered inside `day_N`; day fields then get the `.forecast.N` role.
     */
    private async renderFields(basePath: string, prefix: Translated, fields: FieldDef[], source: unknown, ctx: RenderContext, buffer: Promise<unknown>[], dayIndex?: number): Promise<void> {
        const active = fields.filter((f) => this.groupEnabled(f.group));

        for (const field of active) {
            await this.ensureState(`${basePath}.${field.id}`, prefixed(prefix, label(field.name, field.nameDe)), field.type, roleFor(field, dayIndex), field.unit, false, field);
        }

        for (const field of active) {
            let raw: unknown;
            try {
                raw = field.get(source, ctx);
            } catch (e) {
                raw = null;
                this.log.debug(`Field "${field.id}" could not be read: ${String(e)}`);
            }
            buffer.push(this.writeState(`${basePath}.${field.id}`, coerceValue(raw, field)));
        }
    }

    private async ensureInfoStates(): Promise<void> {
        const s = (id: string, en: string, de: string, type: ioBroker.CommonType, role: string, unit?: string, write = false): Promise<void> => this.ensureState(`info.${id}`, label(en, de), type, role, unit, write);

        await s('last_sync', 'Last update', 'Letztes Update', 'string', 'text');
        await s('last_sync_ts', 'Last update (timestamp)', 'Letztes Update (Timestamp)', 'number', 'value.time');
        await s('requests_month', 'Requests this month', 'Anfragen Monat', 'number', 'value');
        await s('requests_month_period', 'Billing month', 'Abrechnungsmonat', 'string', 'text');
        await s('requests_today', 'Requests today', 'Anfragen heute', 'number', 'value');
        await s('requests_today_date', 'Counting day', 'Zähltag', 'string', 'text');
        await s('requests_left', 'Remaining requests', 'Verbleibende Anfragen', 'number', 'value');
        await s('status', 'Status', 'Status', 'string', 'text');
        await s('last_error', 'Last error', 'Letzter Fehler', 'string', 'text');
        await s('forecast_date', 'Forecast issued (API)', 'Vorhersage erstellt (API)', 'string', 'date');
        await s('next_update', 'Next API update', 'Nächstes API-Update', 'string', 'date');
        await s('location', 'Location in use', 'Verwendeter Standort', 'string', 'location');
        await s('timezone', 'Time zone of the location', 'Zeitzone des Standorts', 'string', 'text');
        await s('elevation', 'Elevation', 'Höhe über NN', 'number', 'value', 'm');
        await s('force_update', 'Update now', 'Jetzt aktualisieren', 'boolean', 'button', undefined, true);
        await s('reset_counter', 'Reset monthly counter', 'Monatszähler zurücksetzen', 'boolean', 'button', undefined, true);

        if (this.config.enableJson) {
            await this.ensureState('forecast_json', label('Forecast (JSON)'), 'string', 'weather.json');
            await this.ensureState('hourly_json', label('Hourly values (JSON)'), 'string', 'weather.json');
        }
    }

    // ------------------------------------------------------------------- budget

    private async getNumber(id: string, fallback = 0): Promise<number> {
        const state = await this.getStateAsync(id);
        return state && state.val !== null && state.val !== undefined ? Number(state.val) : fallback;
    }

    /**
     * Resets the monthly and daily counters using period markers rather than a
     * midnight trigger — a host that is off at the turn of the month would
     * otherwise keep a stale counter and stall for the whole next month.
     */
    private async rollPeriods(): Promise<void> {
        const now = new Date();

        const month = monthKey(now);
        const storedMonth = await this.getStateAsync('info.requests_month_period');
        if (String(storedMonth?.val ?? '') !== month) {
            if (storedMonth?.val) {
                this.log.info(`New billing month detected (${String(storedMonth.val)} → ${month}). Monthly counter reset.`);
            }
            await this.setStateAsync('info.requests_month', { val: 0, ack: true });
            await this.setStateAsync('info.requests_month_period', { val: month, ack: true });
            await this.updateRequestsLeft(0);
        }

        const day = dayKey(now);
        const storedDay = await this.getStateAsync('info.requests_today_date');
        if (String(storedDay?.val ?? '') !== day) {
            await this.setStateAsync('info.requests_today', { val: 0, ack: true });
            await this.setStateAsync('info.requests_today_date', { val: day, ack: true });
        }
    }

    private async checkBudget(reason: FetchReason, tier: number, label: string): Promise<boolean> {
        await this.rollPeriods();

        const limit = Number(this.config.monthlyLimit) || 0;
        const usage = await this.getNumber('info.requests_month');

        if (limit > 0 && usage >= limit) {
            this.log.warn(`Monthly limit reached (${usage}/${limit}). Paused until the 1st of next month.`);
            await this.setStateAsync('info.status', { val: 'monthly limit reached', ack: true });
            return false;
        }

        const automatic = reason === 'scheduled' || reason === 'startup';
        if (!automatic) {
            return true;
        }

        const cooldown = Number(this.config.minHoursBetweenUpdates) || 0;
        const lastTs = await this.getNumber('info.last_sync_ts');
        if (cooldown > 0 && lastTs > 0) {
            const hours = (Date.now() - lastTs) / 3600000;
            if (hours < cooldown) {
                // Info, not debug: a fetch swallowed by the cooldown used to be
                // visible only as an info.last_sync that did not move (e.g. the
                // first scheduled fetch after an update or a host restart).
                const what = reason === 'startup' ? 'Startup fetch' : `Fetch "${label}"`;
                this.log.info(`${what} skipped: last fetch ${hours.toFixed(1)} h ago, minimum gap is ${cooldown} h ("Minimum hours between updates").`);
                return false;
            }
        }

        if (limit <= 0) {
            return true;
        }

        // A startup fetch is treated as the lowest priority so it can never eat
        // into the reserve that keeps the scheduled fetches alive.
        const effectiveTier = reason === 'startup' ? this.maxTier : tier;
        const verdict = budgetAllows(usage, limit, effectiveTier, new Date());

        if (!verdict.allowed) {
            if (verdict.mode === 'saving') {
                this.log.warn(`Saving mode: "${label}" skipped — the remaining budget no longer carries ${effectiveTier} fetches/day until the end of the month (${usage}/${limit}).`);
            } else if (verdict.mode === 'emergency') {
                this.log.warn(`Emergency mode: "${label}" skipped, budget critical (${usage}/${limit}). Fetching on even days only.`);
            } else {
                this.log.warn(`"${label}" skipped, monthly limit reached (${usage}/${limit}).`);
            }
        }
        return verdict.allowed;
    }

    /**
     * Keeps `info.requests_left` in step with the monthly counter. Without a
     * limit there is nothing to count down, the state then shows 0.
     *
     * @param usage Calls already spent this month.
     */
    private async updateRequestsLeft(usage: number): Promise<void> {
        const left = remainingCalls(usage, Number(this.config.monthlyLimit) || 0);
        await this.setStateAsync('info.requests_left', { val: isFinite(left) ? left : 0, ack: true });
    }

    private async countRequest(): Promise<void> {
        await this.setStateAsync('info.requests_today', { val: (await this.getNumber('info.requests_today')) + 1, ack: true });
        const month = (await this.getNumber('info.requests_month')) + 1;
        await this.setStateAsync('info.requests_month', { val: month, ack: true });
        await this.updateRequestsLeft(month);
    }

    // -------------------------------------------------------------------- fetch

    private async httpGetJson(url: string, apiKey: string, lang: string): Promise<{ status: number; body: string }> {
        const timeoutMs = Math.max(5, Number(this.config.httpTimeout) || 20) * 1000;
        const controller = new AbortController();
        // this.setTimeout instead of the bare global: the adapter clears its own
        // timers on unload, and the repository checker asks for it (S5005).
        const timer = this.setTimeout(() => controller.abort(), timeoutMs);
        this.requestAbort = controller;
        try {
            const response = await fetch(url, {
                method: 'GET',
                headers: { 'x-api-key': apiKey, 'Accept-Language': lang, Accept: 'application/json' },
                signal: controller.signal,
            });
            const body = await response.text();
            return { status: response.status, body };
        } finally {
            this.clearTimeout(timer);
            this.requestAbort = null;
        }
    }

    /**
     * Fetches the forecast and writes it to the states.
     *
     * @param reason What triggered the fetch.
     * @param tier Priority of a scheduled fetch.
     * @param label Configured time of a scheduled fetch, for the log.
     * @returns True when no forecast was fetched although nothing is wrong, i.e. because of the cooldown or the monthly limit.
     */
    private async fetchForecast(reason: FetchReason, tier = 1, label = ''): Promise<boolean> {
        if (this.isFetching || this.unloaded) {
            this.log.debug('Fetch already running or adapter shutting down — skipped.');
            return false;
        }
        this.isFetching = true;

        try {
            await this.ensureInfoStates();

            if (this.authFailed && (reason === 'scheduled' || reason === 'startup')) {
                this.log.warn('Fetch skipped: the API key was rejected previously. Please correct it in the instance settings.');
                return false;
            }

            const apiKey = String(this.config.apiKey || '').trim();
            if (apiKey.length < 10) {
                this.log.error('No valid API key configured. Get one at https://www.meteonomiqs.com and enter it in the instance settings.');
                await this.setStateAsync('info.status', { val: 'no API key', ack: true });
                return false;
            }

            if (!(await this.checkBudget(reason, tier, label || reason))) {
                return true;
            }

            const location = await this.resolveLocation();
            if (!location) {
                await this.setStateAsync('info.status', { val: 'no location', ack: true });
                return false;
            }

            const forecastDays = Math.max(1, Math.min(Math.round(Number(this.config.forecastDays) || 7), MAX_FORECAST_DAYS));
            const url = `${BASE_URL}/forecast/${location.lat}/${location.lon}`;
            this.log.debug(`Fetching forecast (${label || reason}) for ${location.lat}/${location.lon}, ${forecastDays} days.`);

            const maxRetries = Math.max(0, Math.round(Number(this.config.maxRetries) || 0));
            const limit = Number(this.config.monthlyLimit) || 0;
            const reserve = Math.max(0, Number(this.config.reserveCalls) || 0);
            let payload: ApiForecast | null = null;

            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                let result: { status: number; body: string } | null = null;
                let networkError: unknown = null;

                try {
                    result = await this.httpGetJson(url, apiKey, location.lang);
                } catch (e) {
                    networkError = e;
                }
                if (this.unloaded) {
                    return false;
                }

                // Retries must not eat the emergency reserve.
                const mayRetry = attempt < maxRetries && remainingCalls(await this.getNumber('info.requests_month'), limit) > reserve;

                if (networkError || !result) {
                    const message = networkError instanceof Error ? networkError.message : String(networkError);
                    this.log[mayRetry ? 'warn' : 'error'](`Network error: ${message}`);
                    await this.setStateAsync('info.last_error', { val: message, ack: true });
                    if (mayRetry) {
                        await this.delay(RETRY_DELAY_MS);
                        continue;
                    }
                    await this.setStateAsync('info.status', { val: 'network error', ack: true });
                    await this.setStateAsync('info.connection', { val: false, ack: true });
                    return false;
                }

                // 401/403 are rejected by the gateway before metering, so they do not count.
                if (result.status !== 401 && result.status !== 403) {
                    await this.countRequest();
                }

                if (result.status === 429) {
                    this.log.error('API quota exhausted (HTTP 429). Setting the local counter to the configured limit.');
                    await this.setStateAsync('info.requests_month', { val: limit, ack: true });
                    await this.setStateAsync('info.status', { val: 'HTTP 429 — quota exhausted', ack: true });
                    await this.updateRequestsLeft(limit);
                    // Same situation as the monthly limit in checkBudget().
                    return true;
                }
                if (result.status === 401 || result.status === 403) {
                    this.authFailed = true;
                    this.log.error(`API key rejected (HTTP ${result.status}). Automatic fetches are paused until the key is changed.`);
                    await this.setStateAsync('info.status', { val: `HTTP ${result.status} — invalid key`, ack: true });
                    await this.setStateAsync('info.connection', { val: false, ack: true });
                    return false;
                }
                if (result.status >= 500) {
                    this.log[mayRetry ? 'warn' : 'error'](`Server error HTTP ${result.status}.`);
                    if (mayRetry) {
                        await this.delay(RETRY_DELAY_MS);
                        continue;
                    }
                    await this.setStateAsync('info.status', { val: `HTTP ${result.status}`, ack: true });
                    await this.updateConnectionByForecastAge();
                    return false;
                }
                if (result.status !== 200) {
                    this.log.error(`Unexpected status code HTTP ${result.status}.`);
                    await this.setStateAsync('info.status', { val: `HTTP ${result.status}`, ack: true });
                    await this.updateConnectionByForecastAge();
                    return false;
                }

                try {
                    payload = JSON.parse(result.body) as ApiForecast;
                } catch {
                    this.log.error('The API response could not be parsed as JSON.');
                    await this.setStateAsync('info.status', { val: 'JSON parse error', ack: true });
                    await this.updateConnectionByForecastAge();
                    return false;
                }
                break;
            }

            if (!payload || !Array.isArray(payload.summary) || payload.summary.length === 0) {
                this.log.error('The API response contains no forecast data.');
                await this.setStateAsync('info.status', { val: 'empty response', ack: true });
                await this.updateConnectionByForecastAge();
                return false;
            }

            this.authFailed = false;

            const now = new Date();
            await this.setStateAsync('info.last_sync', {
                val: `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}`,
                ack: true,
            });
            await this.setStateAsync('info.last_sync_ts', { val: now.getTime(), ack: true });

            const processedDays = await this.processForecast(payload, location.lang, forecastDays);
            this.log.info(`Forecast updated (${label || reason}): ${processedDays} days.`);

            await this.setStateAsync('info.status', { val: 'ok', ack: true });
            await this.setStateAsync('info.last_error', { val: '', ack: true });
            await this.setStateAsync('info.connection', { val: true, ack: true });
            return false;
        } catch (e) {
            if (this.unloaded) {
                return false;
            }
            const message = e instanceof Error ? e.message : String(e);
            this.log.error(`Unexpected error: ${message}`);
            await this.setStateAsync('info.last_error', { val: message, ack: true });
            return false;
        } finally {
            this.isFetching = false;
        }
    }

    // ------------------------------------------------------------------ process

    private async processForecast(data: ApiForecast, lang: string, forecastDays: number): Promise<number> {
        const tz = data.location?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
        const ctx: RenderContext = { lang, tz, iconBase: ICON_BASE_URL };

        await Promise.all([
            this.writeState('info.forecast_date', String(data.forecastDate ?? '')),
            this.writeState('info.next_update', String(data.nextUpdate ?? '')),
            this.writeState('info.timezone', tz),
            this.writeState('info.location', data.location?.coordinates ? `${data.location.coordinates.latitude}, ${data.location.coordinates.longitude}` : ''),
            this.writeState('info.elevation', round(extractValue(data.location?.coordinates?.elevation), 0)),
        ]);

        const summary = data.summary ?? [];
        const maxDays = Math.min(summary.length, forecastDays);

        // Day sections are matched by date, not by array index — the two arrays
        // are not guaranteed to line up.
        const spacesByDate = new Map<string, ApiSpacesDay>();
        for (const entry of data.spaces ?? []) {
            if (entry?.date) {
                spacesByDate.set(String(entry.date), entry);
            }
        }

        const hourlyByDate = new Map<string, ApiHourlyItem[]>();
        for (const hour of data.hourly ?? []) {
            const parts = localParts(hour.from ?? hour.dateWithTimezone ?? hour.date, tz);
            const key = parts ? parts.date : String(hour.date ?? '');
            if (!key) {
                continue;
            }
            hour.__hour = parts ? parts.hour : '00';
            hour.__time = `${hour.__hour}:00`;
            const list = hourlyByDate.get(key) ?? [];
            list.push(hour);
            hourlyByDate.set(key, list);
        }

        const jsonDays: Record<string, unknown>[] = [];
        const jsonHours: Record<string, unknown>[] = [];
        const hourlyDays = Math.max(0, Math.min(Math.round(Number(this.config.hourlyDays) || 0), maxDays));

        for (let index = 0; index < maxDays; index++) {
            const day: ApiSummaryItem | undefined = summary[index];
            if (!day) {
                continue;
            }

            const dayKeyIso = String(day.date ?? '');
            const dayPath = `day_${index}`;
            const buffer: Promise<unknown>[] = [];

            await this.ensureChannel(dayPath, dayLabel(index));
            await this.renderFields(dayPath, dayPrefix(index), DAY_FIELDS, day, ctx, buffer, index);

            if (this.config.enableAstro && day.astronomy) {
                const astroPath = `${dayPath}.astro`;
                await this.ensureChannel(astroPath, label('Sun & moon'));
                await this.renderFields(astroPath, dayPrefix(index), ASTRO_FIELDS, day.astronomy, ctx, buffer, index);
            }

            if (this.config.enableSpaces) {
                const spaceDay = spacesByDate.get(dayKeyIso);
                if (spaceDay) {
                    const spacesPath = `${dayPath}.spaces`;
                    await this.ensureChannel(spacesPath, label('Day sections'));
                    for (const segment of SPACE_SEGMENTS) {
                        const segmentData = spaceDay[segment];
                        if (!segmentData) {
                            continue;
                        }
                        const segmentPath = `${spacesPath}.${segment}`;
                        await this.ensureChannel(segmentPath, segmentLabel(segment));
                        await this.renderFields(segmentPath, daySegmentPrefix(index, segment), SPACE_FIELDS, segmentData, ctx, buffer);
                    }
                } else {
                    this.log.debug(`No day sections for ${dayKeyIso} in the API response.`);
                }
            }

            if (this.config.enableHourly && index < hourlyDays) {
                const hourlyPath = `${dayPath}.hourly`;
                await this.ensureChannel(hourlyPath, label('Hourly'));
                const hours = hourlyByDate.get(dayKeyIso) ?? [];
                const delivered = new Set<string>();

                for (const hour of hours) {
                    // Not named `label` any more: that now refers to the
                    // translation helper imported from ./lib/i18n.
                    const hourText = hour.__hour ?? '00';
                    delivered.add(hourText);
                    const hourPath = `${hourlyPath}.${hourText}`;
                    await this.ensureChannel(hourPath, hourLabel(hourText));
                    await this.renderFields(hourPath, dayHourPrefix(index, hourText), HOUR_FIELDS, hour, ctx, buffer);

                    if (this.config.enableJson && index === 0) {
                        jsonHours.push({
                            date: dayKeyIso,
                            time: hour.__time,
                            from: hour.from ?? '',
                            temp: round(extractValue(hour.temperature), 1),
                            icon: iconUrl(hour.weather, ICON_BASE_URL, !!hour.isNight),
                            text: hour.weather?.text ?? '',
                            precProb: round(extractValue(hour.prec?.probability), 0),
                            precSum: round(extractValue(hour.prec?.sum), 2),
                            wind: round(extractValue(hour.wind?.avg), 1),
                            gusts: round(extractValue(hour.wind?.gusts), 1),
                            humidity: round(extractValue(hour.relativeHumidity), 0),
                        });
                    }
                }

                // Hours no longer covered by the forecast keep their values but
                // are flagged, so bindings do not silently show stale data.
                for (let h = 0; h < 24; h++) {
                    const hourText = pad(h);
                    if (delivered.has(hourText)) {
                        continue;
                    }
                    const validId = `${hourlyPath}.${hourText}.valid`;
                    // `ensured` is empty after a restart, the state may exist nevertheless.
                    if (this.ensured.has(validId) || (await this.getObjectAsync(validId))) {
                        buffer.push(this.writeState(validId, false));
                    }
                }
            }

            if (this.config.enableJson) {
                jsonDays.push({
                    day: index,
                    date: formatDate(day.date),
                    dateIso: dayKeyIso,
                    dayName: getDayName(day.date, lang),
                    tempMin: round(extractValue(day.temperature?.min), 1),
                    tempMax: round(extractValue(day.temperature?.max), 1),
                    text: day.weather?.text ?? '',
                    icon: iconUrl(day.weather, ICON_BASE_URL, false),
                    state: round(extractValue(day.weather?.state), 0),
                    precProb: round(extractValue(day.prec?.probability), 0),
                    precSum: round(extractValue(day.prec?.sum), 2),
                    wind: round(extractValue(day.wind?.avg), 1),
                    gusts: round(extractValue(day.wind?.gusts), 1),
                    windDir: day.wind?.text ?? '',
                    sunHours: round(extractValue(day.sunHours), 1),
                    clouds: round(cloudsPercent(day.clouds), 0),
                    humidity: round(extractValue(day.relativeHumidity), 0),
                    pressure: round(extractValue(day.pressure), 0),
                    sunrise: isoTime(day.astronomy?.sunrise),
                    sunset: isoTime(day.astronomy?.sunset),
                    warnActive: !!day.highestWarning,
                    warnText: day.highestWarning?.text ?? '',
                    warnSeverity: round(extractValue(day.highestWarning?.severityInt), 0),
                });
            }

            await Promise.all(buffer);
        }

        if (this.config.enableJson) {
            await Promise.all([this.writeState('forecast_json', JSON.stringify(jsonDays)), this.writeState('hourly_json', JSON.stringify(jsonHours))]);
        }

        await this.cleanupObsoleteDays(maxDays);
        await this.cleanupLegacySpaceFields(maxDays);
        await this.cleanupDisabledGroups();
        await this.updateCurrent('after fetch');
        return maxDays;
    }

    private async cleanupObsoleteDays(activeDays: number): Promise<void> {
        for (let index = activeDays; index <= CLEANUP_UP_TO_DAY; index++) {
            const path = `day_${index}`;
            const existing = await this.getObjectAsync(path);
            if (!existing) {
                continue;
            }
            await this.removeTree(path);
            this.log.debug(`Removed obsolete day folder: ${path}`);
        }
    }

    /**
     * Removes the data points of groups that are switched off in the settings.
     * Nothing writes them any more, so they would show their last values forever.
     *
     * A failure must neither stop the adapter nor spoil a successful fetch: what
     * is left is removed by the next run.
     */
    private async cleanupDisabledGroups(): Promise<void> {
        const removed: string[] = [];
        try {
            const prefix = `${this.namespace}.`;
            const { rows } = await this.getObjectListAsync({ startkey: prefix, endkey: `${prefix}\u9999` });
            const ids = rows.map((row) => row.id.slice(prefix.length));
            for (const path of disabledGroupPaths(ids, this.config)) {
                if (this.unloaded) {
                    break;
                }
                await this.removeTree(path);
                removed.push(path);
            }
        } catch (e) {
            if (!this.unloaded) {
                this.log.warn(`Data points of switched-off groups could not be removed: ${e instanceof Error ? e.message : String(e)}`);
            }
        }
        if (removed.length > 0) {
            this.log.info(`Removed the data points of groups that are switched off in the settings (tab "Data"): ${removed.join(', ')}`);
        }
    }

    /**
     * Deletes an object with everything below it and forgets that it existed.
     *
     * @param path Object id relative to the adapter namespace.
     */
    private async removeTree(path: string): Promise<void> {
        await this.delObjectAsync(path, { recursive: true });
        for (const cached of Array.from(this.ensured)) {
            if (cached === path || cached.startsWith(`${path}.`)) {
                this.ensured.delete(cached);
            }
        }
    }

    /**
     * Removes the day-section states that older versions created under their
     * short names. Renaming them left the old ids behind as orphans, which show
     * up in the object tree and in history selections.
     *
     * @param activeDays Number of day folders currently in use.
     */
    private async cleanupLegacySpaceFields(activeDays: number): Promise<void> {
        for (let index = 0; index < activeDays; index++) {
            for (const segment of SPACE_SEGMENTS) {
                for (const legacy of LEGACY_SPACE_FIELDS) {
                    const path = `day_${index}.spaces.${segment}.${legacy}`;
                    if (!(await this.getObjectAsync(path))) {
                        continue;
                    }
                    await this.delObjectAsync(path);
                    this.ensured.delete(path);
                    this.log.debug(`Removed renamed state: ${path}`);
                }
            }
        }
    }

    // ------------------------------------------------------------------ current

    /**
     * Fills `current.*` with the values of the hour in progress.
     *
     * The source is deliberately the already-written hourly states rather than
     * the cached payload: that way `current` still works right after an adapter
     * restart, without spending a request.
     *
     * The day is resolved through `date_iso` instead of a fixed index — between
     * midnight and the first fetch of the day, "today" still lives in day_1.
     *
     * @param reason What triggered the refresh; shown in the debug log.
     */
    private async updateCurrent(reason: string): Promise<void> {
        if (!this.currentEnabled) {
            return;
        }

        try {
            const base = 'current';
            await this.ensureChannel(base, label('Current hour'));

            const hourFields = HOUR_FIELDS.filter((f) => this.groupEnabled(f.group));
            for (const field of hourFields) {
                await this.ensureState(`${base}.${field.id}`, this.fieldName(field, NOW_PREFIX), field.type, field.role, field.unit, false, field);
            }
            for (const extra of CURRENT_EXTRA) {
                if (extra.astro && !this.config.enableAstro) {
                    continue;
                }
                await this.ensureState(`${base}.${extra.id}`, this.fieldName(extra, NOW_PREFIX), extra.type, extra.role, extra.unit);
            }
            await this.ensureState(`${base}.source`, prefixed(NOW_PREFIX, label('Source state')), 'string', 'text');
            await this.ensureState(`${base}.updated`, prefixed(NOW_PREFIX, label('Last copied')), 'string', 'text');

            const tzState = await this.getStateAsync('info.timezone');
            const tz = String(tzState?.val || '') || Intl.DateTimeFormat().resolvedOptions().timeZone;
            const now = localParts(new Date().toISOString(), tz);
            if (!now) {
                return;
            }

            let dayIndex = -1;
            const hourlyDays = Math.max(1, Math.round(Number(this.config.hourlyDays) || 1));
            for (let i = 0; i < hourlyDays; i++) {
                const state = await this.getStateAsync(`day_${i}.date_iso`);
                if (state && String(state.val) === now.date) {
                    dayIndex = i;
                    break;
                }
            }

            const buffer: Promise<unknown>[] = [];
            const sourceHour = dayIndex >= 0 ? `day_${dayIndex}.hourly.${now.hour}` : '';

            if (!sourceHour || !(await this.getObjectAsync(`${sourceHour}.time`))) {
                buffer.push(this.writeState(`${base}.valid`, false));
                await Promise.all(buffer);
                this.log.debug(`current: no hourly data available for ${now.date} ${now.hour}:00.`);
                return;
            }

            for (const field of hourFields) {
                await this.copyState(`${sourceHour}.${field.id}`, `${base}.${field.id}`, buffer);
            }
            for (const extra of CURRENT_EXTRA) {
                if (extra.astro && !this.config.enableAstro) {
                    continue;
                }
                await this.copyState(`day_${dayIndex}.${extra.from}`, `${base}.${extra.id}`, buffer);
            }

            const stamp = new Date();
            buffer.push(
                this.writeState(`${base}.source`, `${this.namespace}.${sourceHour}`),
                this.setStateAsync(`${base}.updated`, {
                    val: `${pad(stamp.getDate())}.${pad(stamp.getMonth() + 1)}.${stamp.getFullYear()} ${pad(stamp.getHours())}:${pad(stamp.getMinutes())}`,
                    ack: true,
                }),
            );

            await Promise.all(buffer);
            this.log.debug(`current updated (${reason}): ${now.date} ${now.hour}:00 from day_${dayIndex}.`);
        } catch (e) {
            this.log.error(`current could not be updated: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    private async copyState(from: string, to: string, buffer: Promise<unknown>[]): Promise<void> {
        const state = await this.getStateAsync(from);
        if (!state || state.val === null || state.val === undefined) {
            return;
        }
        buffer.push(this.writeState(to, state.val));
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new WetterComAdapter(options);
} else {
    (() => new WetterComAdapter())();
}

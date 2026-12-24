# Older changes
## 0.2.7 (2026-09-06)

- Raised the required `@iobroker/adapter-core` to `^3.4.3` (`[W0034]`) and the release-script license plugin to `^5.2.2` (`[S0064]`). Both caret ranges already resolved to those versions; only the declared minimums lagged behind, so nothing changes at runtime

## 0.2.6 (2026-08-16)

- The buttons `info.force_update` and `info.reset_counter` are write-only now. A state with role `button` carries no value to read, and `read: true` made the admin offer it as a readable one (repository review)
- The `warn_severity_int` states in the day, day-section and hourly subtrees carry the generic `value` role. `value.severity` is not part of the ioBroker role catalogue (repository review)
- Both corrections reach existing installations on the next adapter start — the object metadata is compared and rewritten on drift

## 0.2.5 (2026-08-16)

- The field tables are covered by tests now: 138 of them, running every getter against a hand-built API response, plus the structural rules — unique ids, both label languages, roles from the ioBroker catalogue, unit and precision only on numbers. Every leaf of the fixture carries a value that appears nowhere else, so a getter reading `min` where it should read `max` cannot pass
- The admin translations moved to the short i18n form, `admin/i18n/<lang>.json` instead of `admin/i18n/<lang>/translations.json` (`[S5601]`)
- Added `.vscode/settings.json` with the ioBroker JSON schemas for `io-package.json` and `jsonConfig.json` (`[S4036]`)
- Nothing changes for an installation: no state, no role, no unit and no configuration option is affected

## 0.2.4 (2026-08-16)

- Raised the minimum admin version to 7.8.23 and `@types/node` to the major that matches `engines.node` — both proposed by the ioBroker bot

## 0.2.3 (2026-08-16)

- Installing from GitHub works again without an install lifecycle script. The compiled `build/` folder is committed to the repository, which is what the repository checker asks for (`[E5019]`), so the `prepare` script added in 0.2.1 could be dropped again (`[E0092]`)
- Trimmed `common.news` in io-package.json to the seven entries the repository builder keeps (`[E1032]`); the older ones moved to CHANGELOG_OLD.md (`[W6020]`)

## 0.2.2 (2026-08-16)

- Removed `mocha` from the devDependencies. It is a dependency of `@iobroker/testing`, so npm hoists it and the test scripts still find the binary — this clears the last error the repository checker reported (`[E0063]`)

## 0.2.1 (2026-08-16)

- The adapter can be installed straight from GitHub again. Since the compiled `build/` folder was removed from the repository (`[E5019]`), a GitHub installation had nothing to start; a `prepare` script now makes npm compile the TypeScript sources during such an installation. Installing from npm is unaffected — the published package already contains the compiled files

## 0.1.8 (2026-08-16)

- Corrected four state roles that are not part of the ioBroker role catalogue and were rejected by the object structure check (`[E1008]`): `weather.direction` → `weather.direction.wind`, `value.speed.wind.max` → `value.speed.max.wind` (note the word order), `value.precipitation.probability` → `value.precipitation.chance`, and `value.sun` → `value`, since the catalogue has no role for sunshine duration. Existing installations pick the change up on the next adapter start

## 0.1.7 (2026-08-16)

- Removed `chai`, `@types/chai` and `@types/mocha` from the devDependencies — they come with `@iobroker/testing` and resolve fine without being declared. `mocha` has to stay declared because npm only links the binaries of direct dependencies, but its version now matches the range `@iobroker/testing` asks for, so a single copy is installed instead of the two that `^10` alongside `^11` used to produce (partly resolves `[E0063]`)

## 0.1.6 (2026-08-16)

- The fetch times now carry a per-installation offset of up to 15 minutes, derived from the ioBroker installation UUID. Every installation used to call the API in the very same minute; the offset is deterministic, so it survives restarts, and it is applied to all times equally, which leaves the gaps between them — and the cooldown check — untouched

## 0.1.5 (2026-08-15)

- Values that match their default are no longer left with quality `0x20` ("substitute initial value"). A state created from `common.def` starts out substituted, and `setStateChanged` skipped the first write whenever the real value happened to be `0` or `false` — so states like `prec_sum`, `warn_active` or `sun_hours` stayed flagged as not-measured and showed up orange in the admin
- `info.connection` is no longer reported as false after a restart whose startup fetch was skipped by the cooldown — a skipped fetch is not a failure, and the stored forecast stays usable for 26 hours
- Fixed the German state labels in `current.*` — they carried the English prefix ("Now: Temperatur" instead of "Jetzt: Temperatur")
- Object metadata (label, role, unit) is now updated on existing states instead of only on first creation, so corrections reach installed instances
- **Breaking:** renamed `day_N.spaces.*.icon` to `weather_icon` and `.text` to `weather_text` for one naming scheme across the whole tree; the old states are removed automatically
- Added `wind_significant` for day, day section and hour — the flag behind the `_w_` icon variant, which is not covered by the warning states
- Raised the mocha timeout; the first `Intl` call is slow enough on cold Windows runners to trip the 2 s default
- Decoupled `tsconfig.json` from `@tsconfig/node22`; all compiler options are now declared explicitly
- Raised TypeScript to 5.9.3
- Restored `mocha` and `chai` in the devDependencies so `npm test` resolves the mocha binary
- CI: `testing-action-check@v2`, type check enabled, and the 25 unit tests are no longer skipped

## 0.1.1

- Renamed the adapter to `meteonomiqs` (npm blocks names similar to the existing `iobroker.wettercom`)
- Resolved all ESLint errors: `no-base-to-string`, empty JSDoc blocks, unused type import
- Restricted Dependabot to patch and minor updates

## 0.1.0

- Initial release
- Forecast for up to 14 days, day sections, hourly values
- `current` folder with the hour in progress, refreshed hourly without an API call
- Weather warnings, sun and moon data, pressure, dew point, wind chill, snow
- JSON aggregates for VIS and jarvis
- Budget management with priority tiers, cooldown and emergency reserve
- Admin UI (JSON Config) in 11 languages

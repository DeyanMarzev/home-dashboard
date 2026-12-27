# 03 · Sources and freshness

## The source registry: `config/sources.yaml`

This file is the source of truth. On startup, `collector` and `api` read it, validate it with zod, and upsert it into the `sources` table. Disabling a source = `enabled: false`.

```yaml
sources:
  room_sensors:
    name: Room sensors
    kind: sensor            # pushed over MQTT
    expected_delay: 0s
    push_interval: 30s      # how often sensors normally report (used for the Live window)
    mqtt_topic: home/sensors/+/+     # home/sensors/<entity>/<metric>

  pi_stats:
    name: Raspberry Pi
    kind: local
    poll: 1m
    expected_delay: 0s

  boiler_probes:
    name: Boiler pipe probes
    kind: local
    poll: 30s
    expected_delay: 0s

  nest:
    name: Nest thermostat
    kind: api
    poll: 2m
    expected_delay: 0s

  open_meteo:
    name: Open-Meteo weather
    kind: api
    poll: 15m
    expected_delay: 0s

  carbon_intensity:
    name: Grid carbon intensity
    kind: api
    poll: 30m
    expected_delay: 0s

  smart_meters:
    name: Smart meters
    kind: api
    poll: 6h
    expected_delay: 1d       # readings arrive the next day
    grace: 12h

  thames_water:
    name: Thames Water
    kind: scrape
    poll: "cron: 0 6 * * *"  # daily 06:00 Europe/London
    expected_delay: 3d
    grace: 1d
```

Durations use the format `30s`, `15m`, `6h`, `1d` (`1d` = exactly 24 h). `poll` may also be a cron string (Europe/London).

Validation (`packages/shared/src/registry.ts`, every problem reported at once; api and collector refuse to start on an invalid registry):

- Keys allowed per source: `name`, `description` (shown in the data sources table), `kind`, `poll`, `push_interval`, `expected_delay` (default `0s`), `grace`, `enabled` (default `true`), `mqtt_topic`, `options`. Unknown keys are errors, so typos are caught.
- `options`: free-form, non-secret settings for the source's collector (secrets go in `.env`).
- `kind: sensor` (push) needs `push_interval` and no `poll`; every other kind needs `poll`.
- A live-capable source (`expected_delay` ≤ 15m) can't use a cron `poll`: its Live window comes from the poll interval.
- Removing a source from the file disables it in the database; its history stays.
- Sources whose collector isn't built yet are listed with `enabled: false`.

## Freshness: one rule for every source

Implemented once in `packages/shared/src/freshness.ts`, used by the API (in responses) and the web app (to re-tick badges every minute without refetching). Fully unit-tested, including clock-change days.

### Inputs

- `expected_delay`, `poll` / `push_interval`, optional `grace` from the registry.
- `data_to`: the newest point the data covers. For `gauge`/`state` series = latest `ts`. For `interval_total` = latest `ts + interval`.
- `now`.

### Rules

```
LIVE_THRESHOLD = 15 minutes

lag = now - data_to

if expected_delay <= LIVE_THRESHOLD:                 # a live-capable source
    window = max(3 × (poll or push_interval), 5 minutes)
    state  = lag <= window ? 'live' : 'late'
else:                                                 # a delayed source
    grace  = source.grace ?? 12 hours
    state  = lag <= expected_delay + grace ? 'delayed' : 'late'
```

### Output (`Freshness` type)

```ts
type FreshnessState = 'live' | 'delayed' | 'late';

interface Freshness {
  state: FreshnessState;
  dataTo: string | null;     // ISO timestamp, UTC; null = never reported
  lagSeconds: number | null;
  daysBehind: number | null; // whole calendar days between the last day covered and today, in Europe/London
  label: string;             // ready to render, see below
  compactLabel: string;      // for tiles
}
```

### Labels

| State | Label | Example |
|---|---|---|
| live | `Live` | Live |
| delayed | `Data to {d MMM} · {n} day(s) behind` | Data to 5 Nov · 1 day behind |
| delayed (compact, for tiles) | `{n} day(s) behind` | 3 days behind |
| delayed, already covers today | `Data to {d MMM} · up to date` (compact: `Up to date`) | Data to 6 Nov · up to date |
| late | `No data since {HH:mm}` if today, else `No data since {d MMM}` (same compact) | No data since 13:10 |
| never reported | `No data yet` (state `late`) | No data yet |

"The last day covered" is the London date of `dataTo` for gauges, and of `dataTo` minus 1 ms for `interval_total` series, so half-hourly data ending at 00:00 on 6 Nov reads "Data to 5 Nov". Month names are fixed English abbreviations (`Sep`, not ICU's `Sept`). `retick(freshness, policy, now)` recomputes a freshness for a later moment (the web app's badges use it every 30 s). The implementation (`freshness(policy, latest, now)`, `retick`, `combineFreshness`, `freshnessPolicy(source)`) is in `packages/shared/src/freshness.ts` and `registry.ts`.

### Combining

A panel or tile built from several series shows the **worst** state: `late` > `delayed` > `live`. For two delayed series with different `dataTo`, show the oldest. Expose `combineFreshness(list)` from the shared package.

### Which series count

A source's freshness is that of its newest series (the one whose data reaches furthest). **Metrics named `forecast_*` never count**: they are predictions with future timestamps and would make a dead source look Live (`packages/db/src/latest.ts`). Collectors must name forecasts that way.

### Late → events

The `collector` checks freshness every 5 minutes (first check 5 minutes after startup; `apps/collector/src/late-check.ts`). When a source goes `late`, it inserts an `events` row (`kind: 'source_late'`, level `warning`, message e.g. "Room sensors: no data since 13:10", `data` = the freshness object), and resolves it when the source recovers. No duplicate open events per source (unique index). A source that never reported counts as late ("no data yet"). Disabled sources never stay late. Inserting or resolving an event sends `NOTIFY events, '<id>'`.

## The collector process

`apps/collector` runs every enabled source that has a module in `src/sources/index.ts`:

- **Pull sources** (`PullLoop`): interval sources run immediately at startup (2 s apart), then at a fixed rate; cron sources at the next match in Europe/London. Each run gets a time limit (its poll interval, 30 s–5 min; 10 min for cron) and an `AbortSignal`, and is logged to `collector_runs` (start, finish, ok, rows, error ≤ 500 chars).
- **Retries**: after a failure the next attempt waits min(poll, 5 min), doubling each consecutive failure, capped at poll × 4 (1 day for cron). Source-specific limits (e.g. Thames Water's 3 logins a day) belong in the source's module.
- **Push sources** (MQTT): one summary row per minute in `collector_runs` (rows written, last error), not one per 1 s write.
- Errors anywhere are caught and logged; one source failing never affects another. `collector_runs` older than 30 days are pruned every 6 h.
- An enabled source without a module, or a module not in the registry, is logged as a warning at startup.

## Adding a new source (checklist)

1. Add an entry to `config/sources.yaml`.
2. Create `apps/collector/src/sources/<id>/` with:
   - `index.ts` exporting a `Collector` (`id`, `run(ctx)` for pull sources or `subscribe(ctx)` for push sources).
   - `parse.ts`: pure function, raw payload → `ReadingInput[]` (`{ metric, entity, unit, valueType, interval?, ts, value }`).
   - `__fixtures__/` with at least one recorded real payload (secrets removed) and `parse.test.ts`.
3. Add any env vars to `.env.example` with comments.
4. Done: series are created on first write; freshness, API and UI pick it up automatically.

```ts
interface CollectorContext {
  source: SourceConfig;
  writeReadings(r: ReadingInput[]): Promise<number>;  // batches, upserts, creates series, NOTIFYs
  log: Logger;
  env: Env;
  lastDataTo(metric: string, entity?: string): Promise<Date | null>; // resume from where we left off
}
```

## Planned sources

### room_sensors (push, MQTT): live

- Topic `home/sensors/<entity>/<metric>`, payload JSON `{ "value": 20.6, "ts": "2026-11-06T13:41:00Z", "rssi": -48 }`. `ts` optional (default: receive time). `rssi` becomes a `wifi_rssi` series for that entity (feeds the Wi-Fi "signal by room" panel).
- Also accepted: a bare number payload (`20.6`), common in ESP32 firmware.
- Units are fixed per metric: `temperature` °C, `humidity` %, `co2` ppm, `pressure` hPa, `battery` % (battery-powered sensors: charge left; shown on the room's card, and `sensor_battery_low` in `config/alerts.yaml` warns). Unknown metrics are rejected.
- Rejected and logged (grouped per reason at each flush), never stored: bad topics, non-snake_case entities, non-JSON, `ts` without a zone, `ts` more than 5 min in the future or 7 days in the past (a sensor that never got NTP time), `rssi` outside −120…0.
- Clients connect with MQTT 3.1.1, the most widely supported version; Mosquitto accepts 3.1.1 and 5. Sensors use `MQTT_SENSOR_USERNAME` (publish-only on `home/sensors/#`).
- Writes are batched every 1 s. If the database is down, up to 20,000 readings are kept and retried; beyond that the oldest are dropped and the drop is reported in `collector_runs`.
- **Fake sensor** (`apps/collector/src/tools/fake-sensor.ts`, built into the collector image rather than `scripts/` so it can run on the Pi): publishes realistic values for `living_room`, `kitchen`, `bedroom` every 30 s through the same topic contract. Local: `pnpm fake-sensor`. Pi: `docker compose --profile fake up -d fake-sensor`. To test alerts, `--co2-spike <room> [--ppm 1600] [--minutes 20]` holds one room's CO₂ there, then lets it fall back (any room name, e.g. `bedroom`); on the Pi: `docker compose --profile fake run --rm fake-sensor node dist/tools/fake-sensor.js --co2-spike bedroom --ppm 1600 --minutes 30`.
- Entities from the mockup: `living_room`, `kitchen`, `bedroom`. Metrics: `temperature`, `humidity`, `co2`, `pressure`.
- Hardware (2026-11-14): ESP32 + BME280 (temperature, humidity, pressure) + SenseAir S8 (CO₂) + TFT screen + Telegram bot, in the kitchen. Firmware in `firmware/room-sensor/` (Arduino IDE): publishes every 30 s per this contract with the sensors' MQTT login, `rssi` on the temperature message, `ts` once NTP has answered; never blocks on Wi-Fi/MQTT/Telegram. Secrets in its git-ignored `secrets.h`.
- Battery hardware (2026-12-24): Adafruit Feather ESP32-S2 + Adafruit STCC4/SHT41 (CO₂, temperature, humidity) + LiPo, for the office. Firmware in `firmware/room-sensor-battery/`: deep-sleeps and publishes every 2 minutes, inside the 5-minute Live window with one lost report to spare. Sends no `ts`. The STCC4 measures continuously throughout: its single-shot mode read 1,000-1,500 ppm above the kitchen's S8 (2026-12-27). The source stays Live while any sensor reports, so one stopped sensor shows on its own readings' badges, not as a `source_late` event.

### pi_stats (local): live

- CPU temperature (`/host/sys/class/thermal/thermal_zone0/temp`, millidegrees).
- Throttle flags (`get_throttled` bitmask): store as `state` series `throttle_flags`; the API decodes bits: 0 under-voltage now, 1 frequency capped now, 2 throttled now, 3 soft temp limit now, 16–19 the same "has occurred since boot". Kernel 6.12+ (the owner's Pi, 2026-11-08) no longer has `get_throttled`: then the collector reads `in0_lcrit_alarm` of the hwmon device named `rpi_volt` and stores `under_voltage` (state 0/1, under-voltage now only). `powerState()` in `packages/shared` turns either into what the pages show, without claiming "never" for history the kernel doesn't report.
- Memory (`/host/proc/meminfo`), load (`/host/proc/loadavg`), uptime, disk usage for `/` and `/mnt/ssd` (`statfs`), database size (`pg_database_size`).
- Series (entity `pi` unless noted): `cpu_temperature` °C · `throttle_flags` (state, `flags`) or `under_voltage` (state, `flag`) · `memory_total`, `memory_used` MB (used = total − available) · `load_1m`, `load_5m`, `load_15m` · `uptime` s · `disk_used`, `disk_free` GB for entities `sd_card` and `ssd` (free = available to non-root, as `df` shows; `ssd` is skipped while the data directory is on the SD card itself) · `database_size` MB.
- With `HEALTHCHECK_PING_URL` set, the collector's outside check (`watchdog.ts`, `docs/06` § 11) also stores `outside_check_in` (state: 1 checked in, 0 couldn't reach healthchecks.io) on entity `pi` every 5 minutes.
- Raises a `pi_undervoltage` warning event while the Pi reports under-voltage now (throttle bit 0, or the `rpi_volt` alarm) and resolves it when that clears (`underVoltageNow()` in `parse.ts`; notifies admins through its rule from M11).
- The thermal and throttle files only exist on a Pi; if missing, those two metrics are skipped with one warning. The fixture in `__fixtures__/` is representative; replace it with a capture from the Pi.

### boiler_probes (local): live

- Two DS18B20 on 1-Wire: `/sys/bus/w1/devices/28-*/temperature` (millidegrees). Map sensor IDs to `boiler_flow` / `boiler_return` via env (`BOILER_FLOW_W1_ID`, `BOILER_RETURN_W1_ID`).
- Hardware not installed yet: the collector must handle "no devices" quietly (log once, no crash).
- **Left out of `config/sources.yaml` until the probes are bought (owner, 2026-11-15)**: the entry is there commented out. The UI shows probe parts (Heating page pipe chart and condensing tile, the Overview heating card's flow/return) only while `boiler_probes` is in the registry, so uncommenting it brings them back with no code change. The collector module and its tests stay.
- Implemented (`apps/collector/src/sources/boiler_probes/`): reads `temperature` (or `w1_slave` on older kernels, CRC checked) under `/host/sys/bus/w1/devices`. Rejects the 85 °C power-on value and −127 °C (disconnected). A configured probe that's missing fails the run (the other probe's reading is still stored). Series: `temperature` on entities `boiler_flow` and `boiler_return`.

### nest (Google Smart Device Management API): live

- OAuth2 refresh token flow. Env: `NEST_PROJECT_ID`, `NEST_CLIENT_ID`, `NEST_CLIENT_SECRET`, `NEST_REFRESH_TOKEN`. Device is a Nest Learning Thermostat 3rd gen.
- `GET https://smartdevicemanagement.googleapis.com/v1/enterprises/{project}/devices`.
- Traits → series (entity `hallway` unless noted):
  - `sdm.devices.traits.Temperature.ambientTemperatureCelsius` → `temperature`
  - `sdm.devices.traits.Humidity.ambientHumidityPercent` → `humidity`
  - `sdm.devices.traits.ThermostatTemperatureSetpoint.heatCelsius` → `target_temperature`
  - `sdm.devices.traits.ThermostatHvac.status` → `hvac_heating` (state on entity `boiler`: 1 when `HEATING`, else 0)
  - `sdm.devices.traits.ThermostatMode.mode`, `ThermostatEco.mode` → states
- Poll every 2 min; on HTTP 429 back off. Refresh access token before expiry; log refresh failures as events.
- Boiler running time, cycles and "warm-up rate" are derived from `hvac_heating` + temperatures at query time.
- Implemented (`apps/collector/src/sources/nest/`): token from `https://oauth2.googleapis.com/token`, cached until 2 min before expiry; a refused refresh token opens one `nest_auth` alert event (resolved on the next success). An offline thermostat fails the run instead of storing stale values as current. SDM has no timestamps: readings are stamped with the poll time. Entity = the room's display name in snake_case (override with `options.entity`). Extra states: `thermostat_mode` (0 off, 1 heat, 2 cool, 3 heat-cool), `eco_mode` (0 off, 1 manual eco). No `target_temperature` while eco is on or the mode is off.
- SDM doesn't expose the schedule, so the Heating page shows the target temperatures observed so far today, not the plan.

### open_meteo: live

- `https://api.open-meteo.com/v1/forecast` with `latitude`, `longitude` from env (`HOME_LAT`, `HOME_LON`): current conditions, the next 24 hours hourly and 7 days daily (`OPEN_METEO_QUERY` in `open_meteo/parse.ts`).
- No API key. Entity `outdoor`. Requested with `timeformat=unixtime` (no time zone ambiguity), `timezone=Europe/London` (only sets the daily forecast's day boundaries) and `wind_speed_unit=kmh`. The parser fails if Open-Meteo answers any field in other units.
- Current: `temperature`, `apparent_temperature` °C, `humidity`, `cloud_cover` %, `precipitation` mm, `weather_code` (state, `wmo`), `pressure` hPa (mean sea level), `wind_speed`, `wind_gust` km/h, `wind_direction` ° (where it blows from), `is_day` (state).
- Forecasts are separate `forecast_*` metrics, so they're never confused with measurements (freshness ignores them). Hourly, next 24 h: `forecast_temperature`, `forecast_precipitation_probability`, `forecast_weather_code`, `forecast_wind_speed`, `forecast_wind_gust`, `forecast_is_day`. Daily, 7 London days, each stamped at its London midnight: `forecast_day_weather_code`, `forecast_day_temperature_max` / `_min`, `forecast_day_precipitation` (mm), `forecast_day_precipitation_probability`, `forecast_day_wind_speed_max`, `forecast_day_wind_gust_max`, and `forecast_day_sunrise` / `_sunset` as seconds after that midnight (so the instant is exact even on clock-change days).

### met_office_warnings (Met Office RSS): live

- `https://www.metoffice.gov.uk/public/data/PWSCache/WarningsRSS/Region/<region>`, every 15 min, no key, conditional GET (`ETag`/`Last-Modified`). Settings in the registry: `options.region` (`se` = London & South East England) and `options.areas` (`[Waltham Forest]`). `MET_OFFICE_FEED_URL` (env, dev/test) reads another URL or a local file instead.
- Item: title "Yellow|Amber|Red warning of <type> affecting <region>", description "<title>: <areas, comma-separated> valid from HHMM Ddd D Mon to HHMM Ddd D Mon" (London time, no year), link with the warning's `id=`. Parsed strictly (`parse.ts`): anything else fails the run, so the source turns Late rather than a warning being lost.
- A warning counts for the home if it names one of `areas`, or London / Greater London as a whole; with no areas configured, or none in the item, every warning counts (logged).
- Each one opens a `weather_warning` event (entity `w_<uuid>`; yellow = `warning`, amber/red = `alert`, so a colour change escalates); events of warnings that ended or were withdrawn are resolved. Notifies through the `weather_warning` rule (`docs/10` §4).
- Readings every run so it's Live with no warnings: `active_warnings` (gauge, `warnings`) and `warning_level` (state: 0 none, 1 yellow, 2 amber, 3 red), entity `home_area`.
- Fixtures: real feeds with no warning and with one (South West England), and a constructed London one in the real format (`__fixtures__/README.md`).

### air_quality: live

- `https://air-quality-api.open-meteo.com/v1/air-quality` (CAMS European model, about 10 km grid; no API key), same `HOME_LAT` / `HOME_LON`, hourly `pm2_5`, `pm10`, `nitrogen_dioxide`, `ozone`, `sulphur_dioxide` from a day back to two days ahead. Poll 1 h. Units must be µg/m³ (Open-Meteo writes the Greek μ).
- Series (entity `outdoor`): the five concentrations hourly up to now (`pm2_5`, `pm10`, `no2`, `o3`, `so2`, µg/m³); `daqi` (state 1–10) and `daqi_pollutant` (state: 1 ozone, 2 NO₂, 3 SO₂, 4 PM2.5, 5 PM10) for each hour up to now; `forecast_daqi` for the hours after.
- The UK Daily Air Quality Index as DEFRA defines it (`packages/shared/src/air-quality.ts`, bands checked against uk-air.defra.gov.uk 2026-11-11): each pollutant's mean over its own period (ozone a running 8 h, NO₂ hourly, SO₂ 15 min (hourly is the finest available), PM2.5 and PM10 a running 24 h) falls in a band 1–10; the index is the worst band. 1–3 Low, 4–6 Moderate, 7–9 High, 10 Very high. An hour needs a full 24 h of particle history.

### carbon_intensity (NESO Carbon Intensity API): live

- Regional current value and 48 h forecast by postcode outcode (env `HOME_POSTCODE_OUTCODE`).
- `https://api.carbonintensity.org.uk/regional/postcode/{outcode}` (current) and `/regional/intensity/{from}/fw48h/postcode/{outcode}` (forecast). Verified 2026-11-07: current returns `data` as a list of one region, forecast returns the region object; timestamps like `2026-11-07T11:30Z`.
- Series: `intensity` gCO₂/kWh (entity `grid`, ts = start of the current half-hour), `intensity_index` (state 0 very low … 4 very high), `generation_share` % per fuel (entity = fuel: `gas`, `wind`, `solar`, …), `forecast_intensity` gCO₂/kWh for the next 48 h. Regional values are forecasts by nature; NESO publishes no regional actuals.
- Also store generation mix if cheap. Used for "greenest window" and for per-half-hour emissions of the household's electricity.

### smart_meters: 1 day behind

- Electricity and gas, half-hourly `interval_total` kWh. Data for day D arrives on day D+1.
- Provider: **Bright** (Hildebrand Glowmarkt API, free, DCC data; owner's choice 2026-11-07). Behind the interface `MeterProvider { fetch(from, to): ReadingInput[] }`, with a `fake` provider for development. No solar export and no Glow in-home display, so there is no live electricity feed: import only, 1 day behind.
- Each run fetches from `lastDataTo - 2 days` to now (overlap is safe because writes are upserts).
- Gas from some providers comes in m³: convert with `kWh = m³ × 1.02264 × CV / 3.6` (CV default 39.5, configurable).
- Implemented (`apps/collector/src/sources/smart_meters/`): `METER_PROVIDER` picks a provider from `PROVIDERS` (`bright`, or `fake`). The first run backfills 30 days; later runs re-fetch from 2 days before the older fuel's `lastDataTo`. Series: `energy_import` on `electricity` and `gas`, interval_total, 30 min, kWh (`gasKwhFromM3` in `packages/shared` for m³ providers).
- The `fake` provider is deterministic (the same half-hour always gets the same value) and, like a real feed, a day behind: it returns nothing after London midnight today. It's sample data for development only: never set `METER_PROVIDER=fake` on the Pi.
- `bright` (`providers/bright.ts`), format from community clients (the `glowmarkt` crate, `pyglowmarkt`), confirmed against a capture from the owner's account on 2026-11-08 (`dist/tools/bright-capture.js`; fixtures in `__fixtures__/`):
  - Login: `POST https://api.glowmarkt.com/api/v0-1/auth` with `BRIGHT_USERNAME`/`BRIGHT_PASSWORD` and the Bright app's public `applicationId` header; the token (7 days) is sent as a `token` header and renewed a day early. A refused login says to check the two settings, without repeating them.
  - Resources: `GET virtualentity`, then `virtualentity/{veId}/resources`; classifiers `electricity.consumption` → `electricity`, `gas.consumption` → `gas` (cost resources are ignored: costs come from our own tariffs). Cached until Bright answers 401/404.
  - Each run: `GET resource/{id}/catchup` (asks Bright to pull the newest data from the meter; best effort), then `resource/{id}/readings?period=PT30M&function=sum&offset=0` in UTC chunks of at most 10 days (Glowmarkt's limit), never past now. Data is `[[unixSeconds, kWh | null], …]` with the timestamp at the start of the half-hour; `null` is skipped and gas in m³ (if a meter ever reports it) is converted.
  - Glowmarkt fills half-hours it hasn't received yet with 0 (confirmed: at 19:30 it had data to 01:00 and padded the rest with integer `0`, for both fuels). A house always uses some electricity, so readings of both fuels after the last non-zero electricity half-hour are dropped; they arrive on a later run (the 2-day overlap re-fetches them).
- Adding another provider: a file in `providers/` implementing `MeterProvider`, a parser test with a recorded payload, its env vars in `.env.example`, an entry in `PROVIDERS`. Nothing else changes.

### thames_water (scrape): 3 days behind

- No official API. Log into the customer account and fetch hourly usage (unofficial endpoint used by the account web pages). Env: `THAMES_EMAIL`, `THAMES_PASSWORD`, `THAMES_ACCOUNT_NUMBER`, `THAMES_METER_ID`.
- Daily at 06:00 Europe/London; fetch the last 7 days each run (upsert).
- Treat as fragile: strict parsing, clear error messages, never retry more than 3× per day (avoid account lockout).
- Derived: night-time leak check = minimum hourly volume between 00:00 and 05:00 for each night; alert if > 0 for 3 nights in a row.
- Implemented (`apps/collector/src/sources/thames_water/`): `WATER_PROVIDER` picks `thames` (real) or `fake` (sample data, 3 days behind, deterministic; refused when `NODE_ENV=production`, as is `METER_PROVIDER=fake`).
- `thames` (`providers/thames.ts`, `thames-parse.ts`): ported from the MIT-licensed `thameswaterapi` Python client (github.com/jelmer/thameswaterapi, October 2026), confirmed against the owner's account on 2026-11-10 (`dist/tools/thames-capture.js`: whole days only, about 3 days behind, whole litres, no padding). Each run signs in with the password (Azure AD B2C `B2C_1_tw_website_signin` with PKCE → id token → myaccount session via two POSTs to `/login`), visits `/mydashboard/my-meters-usage?contractAccountNumber=` (it scopes the session; the AJAX endpoints don't answer JSON without it), lists meters with `/ajax/waterMeter/getMeters` (first one, or `THAMES_METER_ID`), fetches `/ajax/waterMeter/getSmartWaterMeterConsumptions?granularity=H` for the 7 London days up to yesterday, and signs out. Account: `THAMES_ACCOUNT_NUMBER`, else the id token's default. Lines are `{Label: "H:00", Usage: litres, Read: meter litres}`: the day advances at each `0:00`, a repeated label on the October change is the second 01:00, and a day's last `Read` / 1000 becomes that day's `meter_reading` (m³) at the end of its last hour. `IsDataAvailable: false` fails the run with a message (not a smart meter account?). Errors name the step and status only. Before fetching, the collector counts today's real attempts in `collector_runs` (failed runs, or runs that wrote rows) and skips the run once there have been 3, so backoff retries can never lock the account; this survives restarts. Series: `volume` (L, interval_total 1 h) and `meter_reading` (m³, gauge) on entity `mains`.
- Water rates (`thames_water/tariff.ts`, `addPublishedTariff` in `packages/db`): each `thames` run also reads Thames Water's public metered-customers page (no login; patterns as in `thameswaterapi`) and adds a `water` tariff: clean water + wastewater per m³ as `unit_rate_pence`, the two yearly fixed charges ÷ 365 as `standing_pence`, from the date the page states. The previous water row then ends the day before, so dates never overlap; it's skipped when a water row already starts on or after that date (rates the owner entered win) and records an info `tariff_updated` event when added. Option `surface_water_rebate: true` uses the lower wastewater fixed charge. Best effort: a failure is logged, the readings are still written. 2026-27: 420.67 p/m³, 53.425 p a day, from 1 April 2026.
- Leak check (`packages/shared/src/water.ts`): after each fetch, the quietest hour of each complete night (London 00:00–05:00) is checked; 3 nights in a row above 0 L opens one `water_leak` alert event, which resolves when a night is back to zero.

### roborock (Roborock S8 vacuum): live

- Shown on the Misc page as a month calendar: which floor the robot cleaned each day, one colour per floor, with each day's runs on tap.
- **Python helper** (`docker/roborock/helper.py`, its own container; owner's choice 2026-11-15, see docs/01): python-roborock (the library Home Assistant uses, pinned in `requirements.txt`) does the sign-in and the robot's encrypted protocol (local connection, MQTT as fallback). Roborock accounts need a code sent by email (password login answers `need two-step validate`, code 2031), so the sign-in is one-time and interactive (docs/06 § 5h); the saved session (`DATA_DIR/roborock/session.json`, mode 600) holds a token, not the password. The helper only sends `get_status`, `get_clean_summary`, `get_multi_maps_list` and `get_clean_record [id]` (each finished run fetched once), and answers `GET /snapshot` with them as they came (`{ status, summary, maps, records }`) on `roborock:8080` (compose network only). No session or a refused one → HTTP 401 with a message; robot errors → 502; no answer in 90 s → 504. `ROBOROCK_DEVICE_ID` picks a vacuum if the account has several.
- **Collector** (`apps/collector/src/sources/roborock/`), poll 1 h: GETs the snapshot; a 401 opens one `roborock_auth` alert event (resolved on the next success). Format confirmed against the owner's S8 on 2026-11-15 (fixture invented in that shape):
  - The robot keeps its last 20 runs (`summary.records`, ids = start times in Unix seconds). A record: `begin`, `end` (Unix s), `duration` (s), `area` (mm²), `map_flag` (-1 or absent for runs without a map: the robot on a landing between floors, or a single-room clean; the first parser accepted only absent and left out 6 of the owner's 20 runs, fixed the same day), plus `complete`, `finish_reason` etc. (not stored).
  - Maps: `maps.map_info[] { mapFlag, name }`; the owner's are 0 "Top floor", 1 "Ground Floor" (a "First Floor" map was deleted and may be re-created).
  - Series per run, stamped at the run's start, entity = the floor: `clean_minutes` (min) and `clean_area` (m²), gauges, label = the map's name. Entity = the map's name in snake_case (`ground_floor`, `first_floor`, `top_floor`); `no_map` for runs without a map; `map_<flag>` for a map with no name or one deleted since. Runs under 60 s are false starts and left out. A record in another shape is left out with a warning naming the field (never the values), not a failed run. Only runs newer than the floor's stored ones are written (history builds up from the first run; raw runs are kept 90 days, daily totals forever).
  - `battery` % on entity `vacuum`, stamped with the poll time, so the source is Live while the robot answers.
  - `state` on entity `vacuum` (value type `state`, unit `code`): `get_status.state` as sent, stamped with the poll time. `vacuumState()` in `packages/shared/src/vacuum.ts` names the code and says where the robot is: `docked` (charging 8, fully charged 100, emptying the bin 22, washing the mop 23), `busy` (cleaning, returning, docking…), `stranded` (off the charger 2, idle 3, charging problem 9, paused 10, error 12, shutting down 13) or `unknown`.
  - **Not charging warning:** when a poll finds the robot `stranded`, the collector opens a `warning` event `vacuum_not_charging` ("Vacuum isn't charging · Idle at 14:02, battery 63%. Check it's on its dock"), shown on the Overview's alert strip; the next poll that finds it docked or busy resolves it. No state in the snapshot leaves the event as it is; an unknown code resolves it. A robot that has run completely flat stops answering: the source then goes stale and the run fails, rather than raising this warning.
  - From M11, `vacuum_not_charging` and `roborock_auth` notify phones through rules of the same id, and `vacuum_battery_low` (below 50 % for 6 h) is a backup on `battery` (`docs/10` §3).
- The Misc calendar colours floors by entity: `ground_floor` teal, `first_floor` amber, `top_floor` violet, `no_map` grey; other maps get the next free colour.

### Later sources (separate milestones)

- `wifi` (netprobe container): Pi's own link (`iw dev wlan0 link`), channel scan (`iw dev wlan0 scan`), device count (`arp-scan --localnet`), ping latency/loss to router and 1.1.1.1. Router API if the owner's router supports one (open question).
- `speed_test`: daily at 12:00 (Ookla CLI arm64 or equivalent).
- Implemented (M9): the `netprobe` container (`apps/collector/src/netprobe/`) measures and publishes `{ readings, errors }` to MQTT; the collector's `wifi` and `speed_test` modules (one shared `mqttReadingsCollector`) write the readings and record the errors in `collector_runs`. Both are push sources (`kind: local` with `push_interval`).
  - Every 5 min (`wifi`): `wifi_rssi` dBm and `wifi_bitrate` Mbit/s on `pi` (skipped on Ethernet); `latency` ms and `packet_loss` % on `router` and `internet` (`ping -c 10` to the gateway and `PING_TARGET`); `devices_connected` (and `devices_wifi` / `devices_wired` from the router) on `network`.
  - Devices: with `ROUTER_PASSWORD`, the Linksys MX4200's local JNAP API (`devicelist/GetDevices3`: clients with an active connection, excluding the router and mesh nodes); otherwise `arp-scan --localnet`. Format confirmed with a capture from the owner's MX4200 (2026-11-09; fixture `netprobe/__fixtures__/jnap-mx4200.json`).
  - Per device (router only, `parseRouterSnapshot` + `routerReadings`): GetDevices3 joined by MAC with `networkconnections/GetNetworkConnections2` (the main router's Wi-Fi clients, with band, `signalDecibels`, `negotiatedMbps`). Entity `device_<router device id>`, series label = the name given in the Linksys app, else the router's detected name, else "Unknown (maker)". Metrics: `device_band` (state, GHz: 2.4/5/6, 0 = wired), `device_signal` dBm, `device_link_speed` Mbit/s, `device_via_satellite` (state 0/1). Clients of a satellite node aren't in the main router's list: band only (`nodes/networkconnections/GetNodesWirelessNetworkConnections2` and `nodes/diagnostics/GetBackhaulInfo2` answer `_ErrorUnknownAction` on the MX4200; `router-capture.js` also tries the older names). A satellite's own link to the main router is in that list too: `backhaul_band`, `backhaul_signal`, `backhaul_link_speed` on `node_<router device id>`.
  - Every 30 min (`wifi`): `iw dev wlan0 scan` → per band (`band_2_4ghz`, `band_5ghz`, `band_6ghz`): `neighbour_networks`, `neighbours_on_channel`, and `wifi_channel` (state). Networks with our own SSID (mesh nodes) aren't neighbours.
  - Daily 12:00 London (`speed_test`): Cloudflare's speed endpoints over HTTPS, transferred by `curl` (streams to /dev/null, so memory stays flat: buffering the 25 MB download in Node peaked at ~160 MB, past netprobe's 96 MB limit, and Docker killed it mid-test; fixed 2026-11-11). Latency = median of 5 × (first byte − request sent); download = 25 MB ÷ time receiving; upload = 10 MB (from a zero file in netprobe's tmpfs /tmp) ÷ (time sending − one round trip): `download`, `upload` Mbit/s on `internet`, `latency` ms on `speed_test`. The 12:00 job never overlaps itself, logs "speed test started/finished", and can't take netprobe down if it throws.
  - Room sensors' `wifi_rssi` (room_sensors) completes the "signal by room" list.
  - **New-device alert** (`docs/10` §5, built 21 Nov 2026): every 5-minute round also runs `arp-scan --localnet --plain` (router or not; no `--quiet`, so the maker comes from arp-scan's bundled IEEE OUI list) and adds `devices: [{ mac, ip, vendor, hostname, wired }]` to the message, with names and wired/Wi-Fi from the router when its API is set up (`netprobe/devices.ts`). A round whose ARP scan failed sends no list. The collector's `wifi` module records it in `network_devices` and raises `network_new_device` events (`sources/wifi/new-devices.ts`).
- `smart_plugs`: per-appliance power/energy (brand is an open question; Shelly and Tapo have local APIs).

# 02 · Data model

PostgreSQL 17 + TimescaleDB. One generic readings table for every source, so adding a source never needs a schema change.

## Concepts

- **Source**: where data comes from (`room_sensors`, `nest`, `smart_meters`). Defined in `config/sources.yaml`, mirrored into the `sources` table at startup.
- **Series**: one stream of numbers from a source: a *metric* for an *entity* (`room_sensors` / `co2` / `kitchen`). Created automatically the first time a collector writes it.
- **Reading**: one value of a series at a time `ts`.

## Value types

| `value_type` | Meaning | Example | How to aggregate |
|---|---|---|---|
| `gauge` | Instantaneous measurement | temperature, CO₂, signal | avg / min / max |
| `interval_total` | Amount used during `[ts, ts + interval)` | kWh per 30 min, litres per hour | sum |
| `state` | Numeric code for a state | boiler 0 = off, 1 = heating | duration in state |

## Schema (migration `001_init.sql`)

The migration files in `db/migrations/` are the source of truth; this block mirrors `001_init.sql`.

```sql
CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE TABLE sources (
  id               text PRIMARY KEY,                -- 'smart_meters'
  name             text NOT NULL,                   -- 'Smart meters'
  kind             text NOT NULL CHECK (kind IN ('sensor','api','scrape','local','derived')),
  poll_interval    interval,                        -- NULL for push and cron-scheduled sources
  expected_delay   interval NOT NULL DEFAULT '0',   -- how far behind data normally is
  grace            interval,                        -- override; NULL = default rule
  enabled          boolean NOT NULL DEFAULT true,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE series (
  id          serial PRIMARY KEY,
  source_id   text NOT NULL REFERENCES sources(id),
  metric      text NOT NULL,                        -- 'temperature'
  entity      text NOT NULL DEFAULT '',             -- 'living_room'
  unit        text NOT NULL,                        -- '°C'
  value_type  text NOT NULL CHECK (value_type IN ('gauge','interval_total','state')),
  interval    interval,                             -- required for interval_total
  label       text,                                 -- optional display name
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, metric, entity),
  CHECK ((value_type = 'interval_total') = (interval IS NOT NULL))
);

CREATE TABLE readings (
  series_id    int NOT NULL REFERENCES series(id),
  ts           timestamptz NOT NULL,                -- time the value is FOR
  value        double precision NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),  -- when we stored it
  PRIMARY KEY (series_id, ts)
);
-- No default ts index: every query filters by series_id, so the primary key covers them.
SELECT create_hypertable('readings', by_range('ts', INTERVAL '7 days'), create_default_indexes => false);

-- Upsert pattern used by every collector:
-- INSERT INTO readings (series_id, ts, value) VALUES ...
-- ON CONFLICT (series_id, ts) DO UPDATE SET value = EXCLUDED.value, received_at = now();

-- No separate (series_id, ts DESC) index: the primary key serves "latest per series" with a
-- backward scan, and every extra index costs writes on the Pi.

CREATE TABLE collector_runs (
  id           bigserial PRIMARY KEY,
  source_id    text NOT NULL REFERENCES sources(id),
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz,
  ok           boolean,
  rows_written int,
  error        text
);
CREATE INDEX ON collector_runs (source_id, started_at DESC);

CREATE TABLE events (
  id         bigserial PRIMARY KEY,
  ts         timestamptz NOT NULL DEFAULT now(),
  level      text NOT NULL CHECK (level IN ('info','warning','alert')),
  source_id  text REFERENCES sources(id),
  kind       text NOT NULL,                         -- 'co2_high', 'source_late', 'new_device'
  message    text NOT NULL,
  data       jsonb,
  resolved_at timestamptz
);
CREATE INDEX ON events (ts DESC);
-- At most one open event of a kind per source (e.g. one open 'source_late').
CREATE UNIQUE INDEX events_one_open_per_source_kind ON events (source_id, kind) WHERE resolved_at IS NULL;

CREATE TABLE tariffs (
  id               serial PRIMARY KEY,
  fuel             text NOT NULL CHECK (fuel IN ('electricity','gas','water')),
  unit_rate_pence  numeric(8,3) NOT NULL,          -- per kWh (or per m³ for water)
  standing_pence   numeric(8,3) NOT NULL DEFAULT 0,-- per day
  valid_from       date NOT NULL,
  valid_to         date
);
```

## Users and notifications (migration `004_users_notifications.sql`, M11)

**Migration `004` (M11 step 2, 21 Nov 2026; reviewed by the owner without changes).** Tables for `docs/09` (users, push, alert rules) and `docs/10`. Rules themselves live in `config/alerts.yaml`; the database only holds the household's overrides, each person's choices and the engine's state, so `rule_id` columns are plain text (no foreign key: a rule removed from the YAML is simply ignored).

### Changes to `events`

What's built stays: `openEvent()` / `resolveEvent()` in `packages/db/src/events.ts` remain the only writers from TypeScript, `source_id` keeps meaning "which source raised it", and existing kinds (`source_late`, `nest_auth`, `water_leak`, `backup`, `roborock_auth`, `vacuum_not_charging`, `tariff_updated`) keep their names.

```sql
ALTER TABLE events
  ADD COLUMN entity                 text NOT NULL DEFAULT '',  -- 'kitchen', a MAC, a warning id; '' = source-wide
  ADD COLUMN rule_id                text,                      -- set when the event should notify (below)
  ADD COLUMN escalated_at           timestamptz,
  ADD COLUMN dispatched_at          timestamptz,               -- opened/escalated push handled
  ADD COLUMN resolved_dispatched_at timestamptz;               -- resolved push handled

-- One open event per source + kind + entity (was: per source + kind). Rows without a source
-- (backups) stay unconstrained, as today: NULLs are distinct.
DROP INDEX events_one_open_per_source_kind;
CREATE UNIQUE INDEX events_one_open ON events (source_id, kind, entity) WHERE resolved_at IS NULL;

-- Dispatcher work queue: only rows that notify.
CREATE INDEX events_to_dispatch ON events (ts)
  WHERE rule_id IS NOT NULL AND (dispatched_at IS NULL OR resolved_dispatched_at IS NULL);

-- NOTIFY 'events' with the id on insert and when level, resolved_at or escalated_at change.
-- Replaces the explicit pg_notify in openEvent/resolveEvent, and also covers scripts/backup.sh,
-- whose plain INSERTs don't notify today. The SSE stream listens on the same channel.
CREATE FUNCTION events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('events', NEW.id::text);
  RETURN NULL;
END $$;
CREATE TRIGGER events_notify_insert AFTER INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION events_notify();
CREATE TRIGGER events_notify_update AFTER UPDATE OF level, resolved_at, escalated_at ON events
  FOR EACH ROW EXECUTE FUNCTION events_notify();
```

- `rule_id`: set by the alert engine (`docs/09` §3, as built): it adopts open `warning`/`alert` events whose kind is a rule id, within an hour of them opening. `info` events (backup finished, tariff updated) never notify. Threshold rules write their own events with `rule_id` = the rule id, `source_id` = the series' source, `entity` = the series' entity.
- Existing rows keep `entity = ''` and `rule_id = NULL`, so nothing old is pushed when M11 is deployed.
- `level` only ever goes up while an event is open (no de-escalation), so for a resolved event it is the highest level reached (`docs/09` §4 rule 4).

### New tables

```sql
CREATE TABLE users (
  id                   serial PRIMARY KEY,
  email                text NOT NULL UNIQUE CHECK (email = lower(email)),  -- from the Access JWT
  name                 text,                                    -- editable display name
  role                 text NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
  enabled              boolean NOT NULL DEFAULT true,
  tz                   text NOT NULL DEFAULT 'Europe/London',
  quiet_start          time,                                    -- local time in tz; may cross midnight
  quiet_end            time,
  urgent_ignores_quiet boolean NOT NULL DEFAULT true,
  paused_until         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  last_seen_at         timestamptz,                             -- updated at most every 5 min
  CHECK ((quiet_start IS NULL) = (quiet_end IS NULL))
);
-- ADMIN_EMAILS users are made admin on every sign-in and are "roleLocked" (computed from the
-- env, not stored).

CREATE TABLE push_subscriptions (
  id              serial PRIMARY KEY,
  user_id         int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint        text NOT NULL UNIQUE,     -- upsert on endpoint; re-links the phone if someone else signs in
  p256dh          text NOT NULL,            -- never logged
  auth            text NOT NULL,            -- never logged
  label           text NOT NULL,            -- "Chrome on Android", renamed by the user
  user_agent      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_success_at timestamptz,
  failure_count   int NOT NULL DEFAULT 0
);
CREATE INDEX ON push_subscriptions (user_id);

-- One row per user per rule, only once the user changes something (no row = rule defaults).
CREATE TABLE user_alert_prefs (
  user_id         int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rule_id         text NOT NULL,
  enabled         boolean NOT NULL,
  min_level       text NOT NULL CHECK (min_level IN ('warning','alert')),
  entities        text[],                   -- NULL = all
  notify_resolved boolean NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, rule_id)
);

-- Admin changes on top of the YAML (deep-merged; validated with the rule's zod schema).
CREATE TABLE alert_rule_overrides (
  rule_id    text PRIMARY KEY,
  params     jsonb NOT NULL,                -- { enabled?, warning?, alert?, clear?, options? }
  updated_by int REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- After a change: NOTIFY alert_rules_changed (the collector reloads).

-- Threshold engine state, one row per rule and series. Loaded at collector start.
CREATE TABLE alert_state (
  rule_id       text NOT NULL,
  series_id     int NOT NULL REFERENCES series(id) ON DELETE CASCADE,
  warning_since timestamptz,                -- first reading beyond warning, cleared when back inside
  alert_since   timestamptz,                -- same for alert
  clear_since   timestamptz,                -- first reading inside clear while an event is open
  last_value    double precision,
  last_ts       timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rule_id, series_id)
);

CREATE TABLE notification_log (
  id              bigserial PRIMARY KEY,
  ts              timestamptz NOT NULL DEFAULT now(),
  event_id        bigint REFERENCES events(id) ON DELETE CASCADE,  -- NULL for test pushes
  user_id         int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id int REFERENCES push_subscriptions(id) ON DELETE SET NULL,
  phase           text NOT NULL CHECK (phase IN ('opened','escalated','resolved','test','rate_limit')),
  status          text NOT NULL CHECK (status IN ('sent','failed','gone',
                    'skipped_disabled','skipped_level','skipped_entity','skipped_paused',
                    'skipped_quiet','skipped_rate_limited')),
  error           text                      -- short reason; never the endpoint or keys
);
CREATE INDEX ON notification_log (ts DESC);
CREATE INDEX ON notification_log (user_id, ts DESC);   -- rate limit: pushes per user per hour
-- Rows older than 90 days are deleted daily.
```

### Choices made

- **`alert_state` per series**, not per `(rule, entity)` as `docs/09` §3 says: a room with both a room sensor and the Nest (same entity, two sources) then gets two independent state machines instead of mixing two sensors' readings. Today no entity has two sources for the same metric, so the difference only matters later.
- **"Back to normal" is off by default** for every rule (`docs/09` doesn't say). People switch it on per rule.
- **Backups:** `scripts/backup.sh` keeps inserting plain rows (`source_id` NULL). After a good backup it will resolve any open `backup` warning, so the Overview strip stops showing an old failure (today it stays forever).
- `alert_state` is created but **not used**: the engine re-evaluates threshold rules from the stored readings every minute instead (`docs/09` §3), so there's no state to keep. Leave it until a later migration drops it.
- Migration `007_reports.sql` adds `reports` (kind, London date, headline, highlights, attention, tip, the digest it was written from, model, token counts; one per kind and date) for the morning and weekly reports (`docs/11-reports.md`).
- Migration `006_network_device_watches.sql` adds `network_devices.present` and `network_device_watches (user_id, mac, on_connect, on_leave)` for the per-person "tell me when it connects / leaves" reminders (`docs/10` §5).
- `network_devices` (`docs/10` §5) is migration `005_network_devices.sql` (it references `users`): one row per MAC ever seen, with first/last seen, last IP, router name, maker, randomised, wired, an admin's label, and whether it's known (and who said so).

## Migrations

- Plain numbered SQL files in `db/migrations/` (`001_init.sql`, `002_...`), applied in order at startup by **both** `api` and `collector` (`packages/db/src/migrate.ts`), recorded in `schema_migrations` (version, name, sha256 checksum).
- Each file runs in **one transaction** holding a transaction-level advisory lock, so two processes starting at once can't both apply it. Anything that can't run in a transaction is not allowed in a migration (e.g. a continuous aggregate `WITH DATA`).
- **Never edit an applied migration.** The runner compares checksums and refuses to start if one changed. Add a new file instead.
- Tests run the migrations on PGlite (real Postgres in WebAssembly) with TimescaleDB's two functions in `001` stubbed and `002` skipped, and on real TimescaleDB when `TEST_DATABASE_URL` is set (see `packages/db/src/test/database.ts`).

## Writing readings

`createReadingWriter(sql).write(sourceId, readings)` in `packages/db/src/readings.ts` is the only way collectors write data:

- Validates every reading (`ReadingInputSchema` in `packages/shared`): snake_case keys, finite values, timestamps with a zone, `interval` exactly when `interval_total`. One bad reading rejects the whole batch.
- Creates missing series; rejects a reading whose unit, value type or interval differs from its existing series.
- Upserts on `(series_id, ts)` in chunks of 5,000 rows; repeated timestamps within a batch keep the last value.
- `NOTIFY readings` with `{"seriesId", "ts", "value"}` for the newest point of each series in the batch, in the same transaction (delivered on commit).
- All of it in one transaction: a failed batch writes nothing.

## Freshness view

The API computes freshness in TypeScript (shared logic), but needs the latest timestamp per series cheaply:

```sql
CREATE VIEW series_latest AS
SELECT s.id AS series_id, s.source_id, l.ts AS latest_ts, l.value, l.received_at
FROM series s
LEFT JOIN LATERAL (
  SELECT ts, value, received_at FROM readings r
  WHERE r.series_id = s.id ORDER BY ts DESC LIMIT 1
) l ON true;
```

For `interval_total` series, the `dataTo` used for freshness is `latest_ts + interval` (the end of the last complete interval). The shared logic handles that from the series' `interval`.

## Aggregates, compression, retention (migration `002_timescale_policies.sql`)

```sql
CREATE MATERIALIZED VIEW readings_hourly
WITH (timescaledb.continuous) AS
SELECT series_id,
       time_bucket(INTERVAL '1 hour', ts) AS bucket,
       avg(value) AS avg, min(value) AS min, max(value) AS max,
       sum(value) AS sum, count(*) AS n
FROM readings
GROUP BY series_id, bucket
WITH NO DATA;   -- WITH DATA can't run inside the migration's transaction; the policy fills it

SELECT add_continuous_aggregate_policy('readings_hourly',
  start_offset => INTERVAL '10 days',      -- covers late-arriving data (Thames is 3+ days late)
  end_offset   => INTERVAL '1 hour',
  schedule_interval => INTERVAL '30 minutes');

-- TimescaleDB ≥ 2.18 names ("columnstore" = compression); checked against 2.31.
ALTER TABLE readings SET (timescaledb.enable_columnstore = true, timescaledb.segmentby = 'series_id');
CALL add_columnstore_policy('readings', after => INTERVAL '14 days');   -- after late data has landed
SELECT add_retention_policy('readings', INTERVAL '90 days');      -- raw kept 90 days
-- readings_hourly is kept forever.
```

Migration `003_hourly_realtime.sql` turns on real-time aggregation (`timescaledb.materialized_only = false`): since TimescaleDB 2.13 continuous aggregates are materialized-only by default, and with the refresh policy stopping an hour short of now, the latest hour(s) would otherwise be missing from every chart.

The refresh policy only looks back 10 days, so history written later than that (a source's first backfill, such as the Roborock's last 20 runs going back weeks) would never be materialized. The reading writer (`packages/db/src/readings.ts`) handles it: when a batch has rows older than the policy's window, it calls `refresh_continuous_aggregate` once for that span after the commit (TimescaleDB only; a failure is logged and the rows stay written).

The API's queries use plain Postgres (`date_bin`, `date_trunc(..., tz)`) rather than `time_bucket`, so they run unchanged on PGlite in tests.

Daily totals for the UI are computed from `readings_hourly` using Europe/London day boundaries:

```sql
SELECT time_bucket(INTERVAL '1 day', bucket, 'Europe/London') AS day, sum(sum)
FROM readings_hourly WHERE series_id = $1 AND bucket >= $2 GROUP BY day ORDER BY day;
```

## Query rules for the API

- Range ≤ 48 h and raw requested → `readings`.
- Otherwise → `readings_hourly`, bucketed further in SQL (`1 day`, Europe/London).
- Downsample to at most ~600 points per series per response.
- `gauge` series aggregate with avg (plus min/max when asked); `interval_total` with sum; `state` with time-weighted share.

## Example series

| source_id | metric | entity | unit | value_type | interval |
|---|---|---|---|---|---|
| room_sensors | temperature | living_room | °C | gauge | |
| room_sensors | co2 | kitchen | ppm | gauge | |
| nest | target_temperature | hallway | °C | gauge | |
| nest | hvac_heating | boiler | state | state | |
| boiler_probes | temperature | boiler_flow | °C | gauge | |
| smart_meters | energy_import | electricity | kWh | interval_total | 30 min |
| smart_meters | energy_import | gas | kWh | interval_total | 30 min |
| thames_water | volume | mains | L | interval_total | 1 hour |
| pi_stats | cpu_temperature | pi | °C | gauge | |
| carbon_intensity | intensity | grid | gCO₂/kWh | gauge | |

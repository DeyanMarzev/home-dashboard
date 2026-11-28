import { loadMiscFile, type Sql } from '@home/db';
import {
  addLondonDays,
  describeWeather,
  formatLondonTime,
  humanise,
  londonDateString,
  londonMidnight,
  toMiscResponse,
  upcomingCollections,
  vacuumState,
  type Registry,
  type ReportKind,
} from '@home/shared';
import type { FreshnessService } from '../freshness.js';
import { findSeries, latestOf } from '../queries.js';
import { energySummary } from '../routes/energy.js';
import { heatingSummary } from '../routes/heating.js';
import { waterSummary } from '../routes/water.js';

/**
 * The facts a report is written from (docs/11-reports.md): computed here, so every number is
 * the dashboard's own, never the writer's. Kept small (a few thousand tokens) and private:
 * no MAC or IP addresses, no device names, no email addresses, nobody's comings and goings.
 * Each section is built on its own; one that fails is listed in `problems` and left out.
 */
export interface ReportDigest {
  kind: ReportKind;
  /** The London morning it's for. */
  date: string;
  /** What "the period" means: the last 24 hours, or the last 7 days. */
  period: { from: string; to: string; description: string };
  rooms: RoomFacts[];
  outdoor: { minC: number; maxC: number } | null;
  heating: unknown;
  energy: unknown;
  water: unknown;
  network: unknown;
  alerts: { level: string; what: string; opened: string; ended: string | null }[];
  vacuum: unknown;
  system: unknown;
  today: unknown;
  problems: string[];
}

interface RoomFacts {
  room: string;
  temperatureC?: Stats;
  humidityPercent?: Stats;
  co2Ppm?: Stats & { minutesAbove1000: number };
  /** e.g. "live", "no data for 3 h". */
  data: string;
}
interface Stats {
  min: number;
  max: number;
  avg: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const pounds = (pence: number | null | undefined) =>
  pence === null || pence === undefined ? null : `£${(pence / 100).toFixed(2)}`;
const when = (d: Date) => `${londonDateString(d)} ${formatLondonTime(d)}`;

export interface DigestDeps {
  db: Sql;
  registry: Registry;
  freshness: FreshnessService;
  miscFile?: string;
}

export async function buildDigest(
  deps: DigestDeps,
  kind: ReportKind,
  now: Date,
): Promise<ReportDigest> {
  const { db, registry, freshness } = deps;
  const today = londonDateString(now);
  const yesterday = addLondonDays(today, -1);
  const days = kind === 'weekly' ? 7 : 1;
  const from = new Date(now.getTime() - days * 86_400_000);
  const problems: string[] = [];
  const section = async <T>(name: string, build: () => Promise<T>): Promise<T | null> => {
    try {
      return await build();
    } catch (err) {
      problems.push(`${name}: ${(err as Error).message.slice(0, 120)}`);
      return null;
    }
  };
  const freshnessLabel = (sourceId: string, ts: Date | null) =>
    freshness.of(sourceId, ts ? { ts } : null).label;

  // --- Rooms: the sensors and the Nest ------------------------------------------------------
  const rooms =
    (await section('rooms', async () => {
      const series = (
        await Promise.all(
          ['temperature', 'humidity', 'co2'].map((metric) => findSeries(db, { metric })),
        )
      )
        .flat()
        .filter((s) => ['room_sensors', 'nest'].includes(s.meta.sourceId));
      const ids = series.map((s) => s.meta.id);
      if (ids.length === 0) return [];
      const stats = await db<{ series_id: number; min: number; max: number; avg: number }[]>`
        select series_id, min(value) as min, max(value) as max, avg(value) as avg
        from readings where series_id = any(${ids}::int[]) and ts >= ${from} and ts < ${now}
        group by series_id`;
      // Time above 1000 ppm: the gaps between readings, each capped at 5 minutes.
      const above = await db<{ series_id: number; minutes: number }[]>`
        select series_id,
               coalesce(sum(least(extract(epoch from next_ts - ts), 300))
                        filter (where value > 1000), 0) / 60 as minutes
        from (select series_id, ts, value, lead(ts) over (partition by series_id order by ts) as next_ts
              from readings where series_id = any(${ids}::int[]) and ts >= ${from} and ts < ${now}) x
        group by series_id`;
      const latest = await latestOf(db, ids);
      const byRoom = new Map<string, RoomFacts>();
      for (const s of series) {
        const st = stats.find((x) => x.series_id === s.meta.id);
        if (!st) continue;
        const room = byRoom.get(s.meta.entity) ?? {
          room: s.meta.label ?? humanise(s.meta.entity),
          data: freshnessLabel(s.meta.sourceId, latest.get(s.meta.id)?.ts ?? null),
        };
        const v: Stats = { min: r1(st.min), max: r1(st.max), avg: r1(st.avg) };
        if (s.meta.metric === 'temperature') room.temperatureC = v;
        if (s.meta.metric === 'humidity') room.humidityPercent = v;
        if (s.meta.metric === 'co2') {
          const minutes = above.find((x) => x.series_id === s.meta.id)?.minutes ?? 0;
          room.co2Ppm = {
            ...v,
            min: Math.round(v.min),
            max: Math.round(v.max),
            avg: Math.round(v.avg),
            minutesAbove1000: Math.round(minutes),
          };
        }
        byRoom.set(s.meta.entity, room);
      }
      return [...byRoom.values()];
    })) ?? [];

  const outdoor = await section('outdoor', async () => {
    const [s] = await findSeries(db, {
      source: 'open_meteo',
      metric: 'temperature',
      entity: 'outdoor',
    });
    if (!s) return null;
    const [row] = await db<{ min: number | null; max: number | null }[]>`
      select min(value) as min, max(value) as max from readings
      where series_id = ${s.meta.id} and ts >= ${from} and ts < ${now}`;
    return row?.min === null || row?.min === undefined
      ? null
      : { minC: r1(row.min), maxC: r1(row.max!) };
  });

  // --- Heating, energy, water: the same summaries the pages show ------------------------------
  const heating = await section('heating', async () => {
    const h = await heatingSummary(db, registry, freshness, yesterday, now);
    const week = h.days.slice(-days);
    return {
      period: kind === 'weekly' ? 'last 7 days' : `yesterday (${yesterday})`,
      boilerMinutes: week.reduce((a, d) => a + d.minutesOn, 0),
      boilerCycles: week.reduce((a, d) => a + d.cycles, 0),
      ...(kind === 'daily' && { shortCycles: h.boiler.shortCycles }),
      ...(kind === 'weekly' && {
        byDay: h.days.map((d) => ({ date: d.date, minutes: d.minutesOn })),
      }),
      data: h.freshness?.label ?? 'no data',
    };
  });

  const energy = await section('energy', async () => {
    const e = await energySummary(db, freshness, { days: 15 }, now);
    if (!e.latestDay) return { data: e.freshness?.label ?? 'no data yet' };
    const complete = e.days.filter((d) => d.complete);
    const day = (d: (typeof e.days)[number]) => ({
      date: d.date,
      electricityKwh: d.electricity ? r1(d.electricity.kwh) : null,
      gasKwh: d.gas ? r1(d.gas.kwh) : null,
      cost: pounds(
        [d.electricity, d.gas].reduce<number | null>(
          (sum, f) =>
            f && f.energyPence !== null ? (sum ?? 0) + f.energyPence + (f.standingPence ?? 0) : sum,
          null,
        ),
      ),
    });
    const avg = (list: typeof complete, f: 'electricity' | 'gas') =>
      list.length ? r1(list.reduce((a, d) => a + (d[f]?.kwh ?? 0), 0) / list.length) : null;
    const lastWeek = complete.slice(-7);
    const weekBefore = complete.slice(-14, -7);
    return {
      data: e.freshness?.label ?? '',
      latestDay: day(e.days.find((d) => d.date === e.latestDay)!),
      ...(kind === 'weekly'
        ? {
            last7Days: {
              electricityKwh: r1(lastWeek.reduce((a, d) => a + (d.electricity?.kwh ?? 0), 0)),
              gasKwh: r1(lastWeek.reduce((a, d) => a + (d.gas?.kwh ?? 0), 0)),
            },
            previous7Days: {
              electricityKwh: r1(weekBefore.reduce((a, d) => a + (d.electricity?.kwh ?? 0), 0)),
              gasKwh: r1(weekBefore.reduce((a, d) => a + (d.gas?.kwh ?? 0), 0)),
            },
          }
        : {
            dailyAverageLast7: {
              electricityKwh: avg(lastWeek, 'electricity'),
              gasKwh: avg(lastWeek, 'gas'),
            },
          }),
      monthToDate: pounds(e.month.costPence),
      monthProjected: pounds(e.month.projectedPence),
      overnightBaseloadW: e.baseload?.watts ?? null,
    };
  });

  const water = await section('water', async () => {
    const w = await waterSummary(db, freshness, { days: 15 }, now);
    if (!w.latestDay) return { data: w.freshness?.label ?? 'no data yet' };
    const complete = w.days.filter((d) => d.complete && d.litres !== null);
    const last7 = complete.slice(-7);
    return {
      data: w.freshness?.label ?? '',
      latestDay: {
        date: w.latestDay,
        litres: w.days.find((d) => d.date === w.latestDay)?.litres ?? null,
      },
      dailyAverageLast7Litres: last7.length
        ? Math.round(last7.reduce((a, d) => a + d.litres!, 0) / last7.length)
        : null,
      leakCheck: w.leak.state,
    };
  });

  // --- Network: counts and speeds only ---------------------------------------------------------
  const network = await section('network', async () => {
    const pick = async (source: string, metric: string, entity?: string) => {
      const [s] = await findSeries(db, { source, metric, ...(entity !== undefined && { entity }) });
      if (!s) return null;
      const l = (await latestOf(db, [s.meta.id])).get(s.meta.id);
      return l ? { value: r1(l.value), at: when(l.ts) } : null;
    };
    const [newDevices] = await db<{ n: number }[]>`
      select count(*)::int as n from events
      where kind = 'network_new_device' and ts >= ${from} and ts < ${now}`;
    return {
      devicesConnectedNow: (await pick('wifi', 'devices_connected', 'network'))?.value ?? null,
      latencyToInternetMs: (await pick('wifi', 'latency', 'internet'))?.value ?? null,
      lastSpeedTest: {
        downloadMbps: (await pick('speed_test', 'download'))?.value ?? null,
        uploadMbps: (await pick('speed_test', 'upload'))?.value ?? null,
      },
      newDevicesSeen: newDevices?.n ?? 0,
    };
  });

  // --- What happened: alerts opened or closed in the period ------------------------------------
  const alerts =
    (await section('alerts', async () => {
      const rows = await db<
        { level: string; message: string; ts: Date; resolved_at: Date | null }[]
      >`
        select level, message, ts, resolved_at from events
        where level in ('warning', 'alert')
          and kind not in ('daily_report', 'weekly_report', 'network_new_device',
                           'network_device_connected', 'network_device_left')
          and (ts >= ${from} or resolved_at >= ${from} or resolved_at is null)
        order by ts desc limit 15`;
      return rows.map((e) => ({
        level: e.level === 'alert' ? 'urgent' : 'warning',
        what: e.message,
        opened: when(e.ts),
        ended: e.resolved_at ? when(e.resolved_at) : null,
      }));
    })) ?? [];

  const vacuum = await section('vacuum', async () => {
    const series = await findSeries(db, { source: 'roborock' });
    if (series.length === 0) return null;
    const minutes = series.filter((s) => s.meta.metric === 'clean_minutes');
    const runs = minutes.length
      ? await db<{ series_id: number; n: number; total: number }[]>`
          select series_id, count(*)::int as n, sum(value) as total from readings
          where series_id = any(${minutes.map((s) => s.meta.id)}::int[]) and ts >= ${from} and ts < ${now}
          group by series_id`
      : [];
    const own = (metric: string) =>
      series.find((s) => s.meta.metric === metric && s.meta.entity === 'vacuum');
    const latest = await latestOf(
      db,
      [own('battery'), own('state')].filter(Boolean).map((s) => s!.meta.id),
    );
    const battery = own('battery') ? latest.get(own('battery')!.meta.id)?.value : undefined;
    const state = own('state') ? latest.get(own('state')!.meta.id)?.value : undefined;
    return {
      runs: runs.map((r) => {
        const s = minutes.find((m) => m.meta.id === r.series_id)!;
        return {
          floor: s.meta.label ?? humanise(s.meta.entity),
          cleans: r.n,
          minutes: Math.round(r.total),
        };
      }),
      batteryNowPercent: battery ?? null,
      stateNow: state === undefined ? null : vacuumState(state).label,
    };
  });

  const system = await section('system', async () => {
    const [cpu] = await findSeries(db, { source: 'pi_stats', metric: 'cpu_temperature' });
    const [hot] = cpu
      ? await db<{ max: number | null }[]>`
          select max(value) as max from readings
          where series_id = ${cpu.meta.id} and ts >= ${from} and ts < ${now}`
      : [];
    const [backup] = await db<{ level: string; message: string; ts: Date }[]>`
      select level, message, ts from events where kind = 'backup' order by ts desc limit 1`;
    const sources = registry.sources.filter((s) => s.enabled).length;
    const [late] = await db<{ n: number }[]>`
      select count(*)::int as n from events where kind = 'source_late' and resolved_at is null`;
    return {
      piCpuMaxC: hot?.max === null || hot?.max === undefined ? null : r1(hot.max),
      lastBackup: backup ? { ok: backup.level === 'info', at: when(backup.ts) } : null,
      dataSourcesStoppedNow: `${late?.n ?? 0} of ${sources}`,
    };
  });

  // --- Today: weather forecast, Met Office warnings, bins ---------------------------------------
  const todayFacts = await section('today', async () => {
    const midnight = londonMidnight(today);
    const forecast = await db<{ metric: string; value: number }[]>`
      select s.metric, r.value from readings r join series s on s.id = r.series_id
      where s.source_id = 'open_meteo' and s.entity = 'outdoor' and s.metric like 'forecast_day_%'
        and r.ts = ${midnight}`;
    const f = Object.fromEntries(
      forecast.map((x) => [x.metric.replace('forecast_day_', ''), x.value]),
    );
    const warnings = await db<{ message: string }[]>`
      select message from events where kind = 'weather_warning' and resolved_at is null`;
    let bins: { when: string; bins: string[] }[] = [];
    if (deps.miscFile) {
      const misc = toMiscResponse(await loadMiscFile(deps.miscFile));
      bins = upcomingCollections(misc.bins, today, 2).map((c) => ({
        when: c.date === today ? 'today' : 'tomorrow',
        bins: c.bins.map((b) => b.name),
      }));
    }
    return {
      weather:
        forecast.length === 0
          ? null
          : {
              summary: f.weather_code === undefined ? null : describeWeather(f.weather_code),
              minC: f.temperature_min ?? null,
              maxC: f.temperature_max ?? null,
              rainChancePercent: f.precipitation_probability ?? null,
              rainMm: f.precipitation ?? null,
              maxGustKmh: f.wind_gust_max ?? null,
            },
      metOfficeWarnings: warnings.map((w) => w.message),
      binCollections: bins,
    };
  });

  return {
    kind,
    date: today,
    period: {
      from: when(from),
      to: when(now),
      description: kind === 'weekly' ? 'the last 7 days' : 'the last 24 hours',
    },
    rooms,
    outdoor,
    heating,
    energy,
    water,
    network,
    alerts,
    vacuum,
    system,
    today: todayFacts,
    problems,
  };
}

import Anthropic from '@anthropic-ai/sdk';
import { createReadingWriter, loadRegistryFile, migrate, openEvent, syncSources } from '@home/db';
import { SOURCES_FILE, startPglite, type TestDatabase } from '@home/db/testing';
import { ReportSchema, type ReadingInput, type ReportText } from '@home/shared';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../config.js';
import { buildServer } from '../server.js';
import type { ReportDigest } from './digest.js';
import { reportKindFor } from './service.js';
import {
  apiReason,
  digestForModel,
  minutesInWords,
  plainReport,
  SYSTEM_PROMPT,
  writeReport,
  type ReportModelClient,
} from './writer.js';

const log = pino({ level: 'silent' }) as unknown as FastifyBaseLogger;

const digest = (over: Partial<ReportDigest> = {}): ReportDigest => ({
  kind: 'daily',
  date: '2026-11-30',
  period: { from: '2026-11-29 07:00', to: '2026-11-30 07:00', description: 'the last 24 hours' },
  rooms: [
    {
      room: 'Kitchen',
      temperatureC: { min: 17.2, max: 21.4, avg: 19.6 },
      co2Ppm: { min: 450, max: 1340, avg: 820, minutesAbove1000: 95 },
      data: 'Live',
    },
    { room: 'Hallway', temperatureC: { min: 18.1, max: 20.9, avg: 19.8 }, data: 'Live' },
  ],
  outdoor: { minC: 3.1, maxC: 8.4 },
  heating: { boilerMinutes: 212, period: 'yesterday (2026-11-29)' },
  energy: { latestDay: { date: '2026-11-29', electricityKwh: 9.8, gasKwh: 41.2, cost: '£5.12' } },
  water: { leakCheck: 'ok' },
  network: null,
  alerts: [],
  vacuum: null,
  system: null,
  today: {
    weather: {
      summary: 'Light rain',
      minC: 4,
      maxC: 9,
      rainChancePercent: 70,
      rainMm: 2,
      maxGustKmh: 40,
    },
    metOfficeWarnings: [],
    binCollections: [{ when: 'tomorrow', bins: ['Green', 'Black'] }],
  },
  problems: [],
  ...over,
});

describe('reportKindFor', () => {
  it('writes the weekly report on Sundays, the daily one otherwise', () => {
    expect(reportKindFor('2026-11-29')).toBe('weekly'); // a Sunday
    expect(reportKindFor('2026-11-30')).toBe('daily');
    expect(reportKindFor('2026-12-05')).toBe('daily');
  });
});

describe('plainReport (no AI)', () => {
  it('leads with what needs doing, then the notable facts', () => {
    expect(plainReport(digest())).toEqual({
      headline: 'Bins tomorrow: Green, Black.',
      highlights: [
        'Today: light rain, 4–9 °C, 70% chance of rain.',
        'Kitchen: CO₂ above 1000 ppm for 1 hour and 35 minutes (peak 1340 ppm).',
        'Rooms ranged 17.2–21.4 °C over the last 24 hours.',
        'Energy on 2026-11-29: 9.8 kWh electricity, 41.2 kWh gas (£5.12).',
        'Boiler on for 3 hours and 32 minutes yesterday.',
      ],
      attention: ['Bins tomorrow: Green, Black.'],
      tip: null,
    });
  });

  it('copes with an empty house', () => {
    const empty = digest({ rooms: [], energy: null, heating: null, water: null, today: null });
    expect(plainReport(empty)).toMatchObject({ headline: 'All quiet at home.', highlights: [] });
  });
});

describe('durations in hours and minutes', () => {
  it('writes minutes out in words', () => {
    expect(minutesInWords(888)).toBe('14 hours and 48 minutes');
    expect(minutesInWords(468)).toBe('7 hours and 48 minutes');
    expect(minutesInWords(61)).toBe('1 hour and 1 minute');
    expect(minutesInWords(120)).toBe('2 hours');
    expect(minutesInWords(45)).toBe('45 minutes');
    expect(minutesInWords(0)).toBe('0 minutes');
    expect(minutesInWords(59.6)).toBe('1 hour');
  });

  it('gives the model durations in words, not numbers of minutes', () => {
    const text = digestForModel(digest());
    expect(text).toContain('"boilerMinutes":"3 hours and 32 minutes"');
    expect(text).toContain('"minutesAbove1000":"1 hour and 35 minutes"');
    expect(text).not.toMatch(/"[A-Za-z]*[Mm]inutes[A-Za-z0-9]*":\d/);
  });
});

describe('writeReport', () => {
  const text: ReportText = {
    headline: '  The kitchen got stuffy last night.  ',
    highlights: ['CO₂ peaked at 1,340 ppm.', '', 'Light rain today.'],
    attention: ['Bins go out tonight.'],
    tip: 'Leave the kitchen window on the latch.',
  };
  const fake = (respond: () => unknown): ReportModelClient & { calls: unknown[] } => {
    const calls: unknown[] = [];
    return {
      calls,
      messages: {
        parse: ((params: unknown) => {
          calls.push(params);
          return Promise.resolve(respond());
        }) as unknown as ReportModelClient['messages']['parse'],
      },
    };
  };
  const ok = () => ({
    stop_reason: 'end_turn',
    stop_details: null,
    parsed_output: text,
    model: 'claude-haiku-5-5',
    usage: { input_tokens: 3100, output_tokens: 420 },
  });

  it('uses the model, with the fixed system prompt, and tidies its answer', async () => {
    const client = fake(ok);
    const out = await writeReport(digest(), { client, model: 'claude-haiku-5-5', log });
    expect(out).toEqual({
      text: {
        headline: 'The kitchen got stuffy last night.',
        highlights: ['CO₂ peaked at 1,340 ppm.', 'Light rain today.'],
        attention: ['Bins go out tonight.'],
        tip: 'Leave the kitchen window on the latch.',
      },
      model: 'claude-haiku-5-5',
      inputTokens: 3100,
      outputTokens: 420,
    });
    expect(client.calls[0]).toMatchObject({
      model: 'claude-haiku-5-5',
      system: SYSTEM_PROMPT,
      output_config: { effort: 'medium' },
    });
  });

  it('falls back to the plain report on a refusal, an unusable answer or an API error', async () => {
    const plain = plainReport(digest());
    for (const respond of [
      () => ({ ...ok(), stop_reason: 'refusal', stop_details: { category: null } }),
      () => ({ ...ok(), parsed_output: null }),
      () => ({ ...ok(), stop_reason: 'max_tokens' }),
      () => {
        throw new Anthropic.APIConnectionError({ message: 'offline' });
      },
    ]) {
      const out = await writeReport(digest(), { client: fake(respond), model: 'm', log });
      expect(out).toEqual({ text: plain, model: null, inputTokens: null, outputTokens: null });
    }
  });

  it("logs Anthropic's reason for an API error, never a key", () => {
    const err = new Anthropic.BadRequestError(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Your credit balance is too low to access the Anthropic API.',
        },
      },
      undefined,
      new Headers(),
    );
    expect(apiReason(err)).toBe('Your credit balance is too low to access the Anthropic API.');
    const leaky = new Anthropic.AuthenticationError(
      401,
      {
        type: 'error',
        error: {
          type: 'authentication_error',
          message: 'invalid x-api-key sk-ant-api03-abc_DEF-123',
        },
      },
      undefined,
      new Headers(),
    );
    expect(apiReason(leaky)).toBe('invalid x-api-key [key]');
  });

  it('writes the plain report without an API key', async () => {
    expect((await writeReport(digest(), { client: null, model: 'm', log })).model).toBeNull();
  });
});

describe('reports end to end (PGlite)', () => {
  let db: TestDatabase;
  let app: FastifyInstance;
  const config: Config = {
    env: 'test',
    port: 3000,
    logLevel: 'silent',
    version: 'test',
    publicDir: null,
    auth: { disabled: true },
    users: { adminEmails: [], devUserEmail: 'dev@localhost' },
    push: null,
  };

  beforeAll(async () => {
    db = await startPglite();
    const registry = await loadRegistryFile(SOURCES_FILE);
    await migrate(db.sql, db.migrationsDir);
    await syncSources(db.sql, registry);
    const now = Date.now();
    const co2: ReadingInput[] = Array.from({ length: 240 }, (_, i) => ({
      metric: 'co2',
      entity: 'kitchen',
      unit: 'ppm',
      valueType: 'gauge',
      ts: new Date(now - (240 - i) * 30_000),
      value: i < 120 ? 1200 : 800, // an hour above 1000, then an hour below
    }));
    await createReadingWriter(db.sql).write('room_sensors', co2);
    await openEvent(db.sql, {
      level: 'warning',
      sourceId: 'roborock',
      kind: 'vacuum_not_charging',
      message: "Vacuum isn't charging · Idle at 06:10",
    });
    app = await buildServer(config, {
      db: db.sql,
      registry,
      reportClient: null,
      notifications: { listen: () => Promise.resolve(() => Promise.resolve()) },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await db?.close();
  });

  it('writes a report from the database, keeps it, and announces it (off the alerts strip)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/reports/run',
      payload: { kind: 'daily' },
    });
    expect(res.statusCode).toBe(200);
    const report = ReportSchema.parse(res.json());
    expect(report).toMatchObject({ kind: 'daily', model: null });
    expect(report.attention).toContain("Vacuum isn't charging: Idle at 06:10");
    expect(report.highlights.join(' ')).toMatch(/Kitchen: CO₂ above 1000 ppm for 1 hour \(/);

    const [stored] = await db.sql<{ digest: ReportDigest }[]>`select digest from reports`;
    expect(stored!.digest.rooms[0]).toMatchObject({
      room: 'Kitchen',
      co2Ppm: { max: 1200, minutesAbove1000: 60 },
    });
    // The digest holds no addresses of any kind.
    expect(JSON.stringify(stored!.digest)).not.toMatch(/@|([0-9a-f]{2}:){5}|\d+\.\d+\.\d+\.\d+/i);

    const events = await db.sql<{ kind: string; rule_id: string; data: { reminder: boolean } }[]>`
      select kind, rule_id, data from events where kind = 'daily_report' and resolved_at is null`;
    expect(events).toEqual([
      expect.objectContaining({
        rule_id: 'daily_report',
        data: expect.objectContaining({ reminder: true }) as unknown,
      }),
    ]);
  });

  it('replaces a rerun of the same morning, and keeps one open notification', async () => {
    await app.inject({ method: 'POST', url: '/api/reports/run', payload: { kind: 'daily' } });
    const [count] = await db.sql<{ n: number }[]>`select count(*)::int as n from reports`;
    expect(count?.n).toBe(1);
    const open =
      await db.sql`select 1 from events where kind = 'daily_report' and resolved_at is null`;
    expect(open).toHaveLength(1);
  });

  it('lists reports and gives this morning’s', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/reports' });
    expect(list.json<{ items: unknown[] }>().items).toHaveLength(1);
    const today = await app.inject({ method: 'GET', url: '/api/reports/today' });
    // Today's kind depends on the weekday: on a Sunday the daily one isn't "today's".
    const body = today.json<{ report: { kind: string } | null }>();
    expect(body.report === null || body.report.kind === 'daily').toBe(true);
    expect(
      (await app.inject({ method: 'POST', url: '/api/reports/run', payload: { kind: 'monthly' } }))
        .statusCode,
    ).toBe(400);
  });
});

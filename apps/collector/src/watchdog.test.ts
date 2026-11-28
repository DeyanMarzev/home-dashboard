import type { Sql } from '@home/db';
import { ReadingInputSchema, type ReadingInput } from '@home/shared';
import { pino } from 'pino';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { checkIn, checkInHost } from './watchdog.js';

const URL_WITH_SECRET = 'https://hc-ping.com/5c8f0c9e-1111-4222-8333-944455556666';
const dbUp = (() => Promise.resolve([])) as unknown as Sql;
const dbDown = (() => Promise.reject(new Error('connection refused'))) as unknown as Sql;

function harness(respond: (url: string) => Promise<Response>, db = dbUp) {
  const calls: string[] = [];
  const recorded: ReadingInput[] = [];
  let logs = '';
  const log = pino(
    { level: 'info' },
    new Writable({
      write(chunk: Buffer, _enc, done) {
        logs += chunk.toString();
        done();
      },
    }),
  );
  const run = () =>
    checkIn({
      url: URL_WITH_SECRET,
      db,
      log,
      record: (r) => {
        recorded.push(...r);
        return Promise.resolve();
      },
      fetch: ((url: string) => {
        calls.push(url);
        return respond(url);
      }) as typeof fetch,
      now: () => new Date('2026-11-30T14:05:00Z'),
    });
  return { run, calls, recorded, logs: () => logs };
}

describe('checkIn (the outside check)', () => {
  it('checks in and records it for the System page', async () => {
    const h = harness(() => Promise.resolve(new Response('OK')));
    expect(await h.run()).toBe('ok');
    expect(h.calls).toEqual([URL_WITH_SECRET]);
    expect(h.recorded).toMatchObject([{ metric: 'outside_check_in', entity: 'pi', value: 1 }]);
    expect(ReadingInputSchema.safeParse(h.recorded[0]).success).toBe(true);
  });

  it('reports a database that does not answer straight away, as /fail', async () => {
    const h = harness(() => Promise.resolve(new Response('OK')), dbDown);
    expect(await h.run()).toBe('fail');
    expect(h.calls).toEqual([`${URL_WITH_SECRET}/fail`]);
    expect(h.recorded).toEqual([]); // nowhere to record it
  });

  it('records 0 when the outside check cannot be reached or refuses, and never logs the URL', async () => {
    const offline = harness(() => Promise.reject(new TypeError('fetch failed')));
    expect(await offline.run()).toBe('unreachable');
    expect(offline.recorded).toMatchObject([{ value: 0 }]);
    const refused = harness(() => Promise.resolve(new Response('not found', { status: 404 })));
    expect(await refused.run()).toBe('unreachable');
    for (const h of [offline, refused]) {
      expect(h.logs()).toContain('hc-ping.com');
      expect(h.logs()).not.toContain('5c8f0c9e');
    }
  });

  it('shows only the host', () => {
    expect(checkInHost(URL_WITH_SECRET)).toBe('hc-ping.com');
    expect(checkInHost('nonsense')).toBe('invalid url');
  });
});

import { pingDb, type Sql } from '@home/db';
import type { ReadingInput } from '@home/shared';
import type { Logger } from 'pino';
import { USER_AGENT } from './http.js';

/**
 * The outside check (docs/09 §8, docs/06 § 11): the Pi can't report its own death, so every
 * 5 minutes it checks in with a service outside the house (healthchecks.io). When check-ins
 * stop (no power, a crash, no internet, the collector or database stuck), that service sends
 * the owner a message. A database that doesn't answer reports `/fail` straight away.
 */
export const CHECK_IN_MS = 5 * 60_000;
export const CHECK_IN_METRIC = 'outside_check_in';

export type CheckInResult = 'ok' | 'fail' | 'unreachable';

export interface CheckInDeps {
  /** HEALTHCHECK_PING_URL: holds a secret id, so it's never logged. */
  url: string;
  db: Sql;
  log: Logger;
  /** Stores the result for the System page (pi_stats, `outside_check_in`). */
  record: (readings: ReadingInput[]) => Promise<unknown>;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** "hc-ping.com": what the logs may say about where check-ins go. */
export function checkInHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid url';
  }
}

export async function checkIn(d: CheckInDeps): Promise<CheckInResult> {
  const dbOk = await pingDb(d.db);
  const target = dbOk ? d.url : `${d.url.replace(/\/+$/, '')}/fail`;
  let reached = false;
  try {
    const res = await (d.fetch ?? fetch)(target, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'user-agent': USER_AGENT },
    });
    await res.body?.cancel();
    reached = res.ok;
    if (!res.ok)
      d.log.warn(
        { host: checkInHost(d.url), status: res.status },
        'outside check refused the check-in',
      );
  } catch (err) {
    // Usually the home internet: the outside check will notice the silence on its own.
    d.log.warn(
      { host: checkInHost(d.url), error: (err as Error).name },
      'outside check unreachable',
    );
  }
  if (!dbOk) {
    d.log.error('database not answering: told the outside check');
    return 'fail';
  }
  await d.record([
    {
      metric: CHECK_IN_METRIC,
      entity: 'pi',
      unit: 'flag',
      valueType: 'state',
      ts: (d.now ?? (() => new Date()))(),
      value: reached ? 1 : 0,
      label: '1 = checked in, 0 = could not reach the outside check',
    },
  ]);
  return reached ? 'ok' : 'unreachable';
}

/**
 * Records what the washing machine sends, for the parser fixtures and run-detection tests
 * (docs/12-washing-machine.md §3 step 1). Names, ids and serial numbers are redacted. On the Pi,
 * after signing in with smartthings-token.js:
 *
 *   docker compose exec -T collector node dist/tools/smartthings-capture.js > washer.json
 *     The device list, the washer's full status and its recent history (if SmartThings answers).
 *
 *   docker compose exec -T collector node dist/tools/smartthings-capture.js --watch 240 > washer-watch.jsonl
 *     Start it just before a wash: one line with the full status, then a line every time
 *     something changes (checked every 30 s), until the minutes are up or Ctrl+C.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { loadCollectorEnv } from '../env.js';
import { describeError } from '../errors.js';
import {
  fetchDeviceHistory,
  fetchDeviceList,
  fetchDeviceStatus,
  parseDevices,
  pickWasher,
} from '../sources/smartthings/api.js';
import {
  clientFromEnv,
  getAccessToken,
  SmartThingsAuthError,
  tokenFileFromEnv,
} from '../sources/smartthings/auth.js';
import {
  changedAttributes,
  flattenStatus,
  namesIn,
  redactCapture,
} from '../sources/smartthings/capture.js';

const WATCH_EVERY_MS = 30_000;

const env = loadCollectorEnv(process.env);
const client = clientFromEnv(env);
const file = tokenFileFromEnv(env);
const token = () => getAccessToken(client, file, AbortSignal.timeout(30_000));
const timeout = () => AbortSignal.timeout(30_000);

async function findWasher() {
  const raw = await fetchDeviceList(await token(), timeout());
  const washer = pickWasher(parseDevices(raw), env.SMARTTHINGS_DEVICE_ID);
  if (!washer) {
    throw new Error(
      env.SMARTTHINGS_DEVICE_ID
        ? 'SMARTTHINGS_DEVICE_ID matches no device on the account'
        : 'No washer on the account: set SMARTTHINGS_DEVICE_ID (smartthings-token.js lists the devices)',
    );
  }
  return { raw, washer };
}

async function snapshot(): Promise<void> {
  const { raw, washer } = await findWasher();
  const status = await fetchDeviceStatus(washer.deviceId, await token(), timeout());
  let history: unknown;
  if (washer.locationId) {
    try {
      history = {
        ok: true,
        body: await fetchDeviceHistory(
          washer.locationId,
          washer.deviceId,
          await token(),
          timeout(),
        ),
      };
    } catch (err) {
      if (err instanceof SmartThingsAuthError) throw err;
      history = { ok: false, error: describeError(err) };
    }
  } else {
    history = { ok: false, error: 'the device has no locationId' };
  }
  const capture = {
    capturedAt: new Date().toISOString(),
    devices: raw,
    washer: { deviceId: washer.deviceId, status, history },
  };
  console.log(redactCapture(capture));
}

async function watch(minutes: number): Promise<void> {
  const { raw, washer } = await findWasher();
  const names = namesIn(raw);
  const until = Date.now() + minutes * 60_000;
  let stop = false;
  process.on('SIGINT', () => (stop = true));
  process.on('SIGTERM', () => (stop = true));
  console.error(`Watching for ${minutes} min (Ctrl+C to stop)…`);

  let before: ReturnType<typeof flattenStatus> | null = null;
  while (!stop && Date.now() < until) {
    const t = new Date().toISOString();
    try {
      const status = await fetchDeviceStatus(washer.deviceId, await token(), timeout());
      const after = flattenStatus(status);
      if (before === null) {
        console.log(redactCapture({ t, status }, names, 0));
      } else {
        const changes = changedAttributes(before, after);
        if (Object.keys(changes).length > 0) {
          console.log(redactCapture({ t, changes }, names, 0));
          console.error(`${t} ${Object.keys(changes).length} change(s)`);
        }
      }
      before = after;
    } catch (err) {
      if (err instanceof SmartThingsAuthError) throw err;
      console.log(JSON.stringify({ t, error: describeError(err) }));
    }
    await sleep(WATCH_EVERY_MS).catch(() => undefined);
  }
  console.error('Done.');
}

try {
  if (process.argv[2] === '--watch') {
    const minutes = Number(process.argv[3] ?? 240);
    if (!Number.isFinite(minutes) || minutes <= 0)
      throw new Error('--watch takes a number of minutes');
    await watch(minutes);
  } else {
    await snapshot();
  }
} catch (err) {
  console.error(describeError(err));
  process.exitCode = 1;
}

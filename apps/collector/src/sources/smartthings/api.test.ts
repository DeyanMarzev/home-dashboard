import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchDeviceList,
  isWasher,
  parseDevices,
  pickWasher,
  smartThingsGet,
  SmartThingsHttpError,
} from './api.js';
import { SmartThingsAuthError } from './auth.js';

const sample = JSON.parse(
  readFileSync(new URL('./__fixtures__/devices-sample.json', import.meta.url), 'utf8'),
) as { items: unknown[] };
const signal = new AbortController().signal;
const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

describe('picking the washer', () => {
  const devices = parseDevices(sample.items);

  it('finds the washer by its category or OCF type, not the TV', () => {
    expect(devices.map(isWasher)).toEqual([true, false]);
    expect(pickWasher(devices, undefined)?.label).toBe('Washing machine');
  });

  it('uses SMARTTHINGS_DEVICE_ID when given, and nothing when it matches no device', () => {
    expect(pickWasher(devices, '6f1c0a52-0000-4000-8000-000000000002')?.label).toBe(
      'Living room TV',
    );
    expect(pickWasher(devices, 'nope')).toBeUndefined();
  });

  it('skips list items without a deviceId instead of failing', () => {
    expect(parseDevices([{ label: 'x' }, ...sample.items])).toHaveLength(2);
  });
});

describe('smartThingsGet', () => {
  it('sends the bearer token and follows the device list paging', async () => {
    const fetch = vi.fn((url: string) =>
      url.endsWith('/devices')
        ? reply(200, {
            items: [sample.items[0]],
            _links: { next: { href: 'https://api.smartthings.com/v1/devices?page=1' } },
          })
        : reply(200, { items: [sample.items[1]], _links: { next: null } }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(await fetchDeviceList('tok-1', signal)).toHaveLength(2);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      'https://api.smartthings.com/v1/devices',
      'https://api.smartthings.com/v1/devices?page=1',
    ]);
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-1');
  });

  it('turns a 401 into a sign-in error and other failures into an HTTP error without ids', async () => {
    vi.stubGlobal('fetch', () => reply(401, {}));
    await expect(smartThingsGet('/devices', 't', signal)).rejects.toBeInstanceOf(
      SmartThingsAuthError,
    );
    vi.stubGlobal('fetch', () => reply(503, {}));
    const err = await smartThingsGet(
      '/devices/6f1c0a52-0000-4000-8000-000000000001/status',
      't',
      signal,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmartThingsHttpError);
    expect((err as Error).message).toBe('SmartThings /devices/{id}/status answered HTTP 503');
  });
});

/**
 * The few SmartThings REST calls the dashboard makes (docs/12-washing-machine.md §1), all GETs.
 * Errors name the path and status only, never the token or the response body.
 */
import { z } from 'zod';
import { USER_AGENT } from '../../http.js';
import { SmartThingsAuthError } from './auth.js';

export const API_BASE = 'https://api.smartthings.com/v1';

export class SmartThingsHttpError extends Error {
  override name = 'SmartThingsHttpError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** GET a path under /v1 (with its query). 401 = the token was refused: sign in again. */
export async function smartThingsGet(
  path: string,
  token: string,
  signal: AbortSignal,
): Promise<unknown> {
  const res = await fetch(`${API_BASE}${path}`, {
    signal,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'user-agent': USER_AGENT,
    },
  });
  const label = path.split('?')[0]!.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '{id}');
  if (res.status === 401) {
    await res.body?.cancel();
    throw new SmartThingsAuthError(
      'SmartThings refused the access token (HTTP 401). Sign in again: docs/06 § 5i step 3.',
    );
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new SmartThingsHttpError(res.status, `SmartThings ${label} answered HTTP ${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`SmartThings ${label} sent a response that is not JSON`);
  }
}

// --- Devices ------------------------------------------------------------------------------

const DeviceSchema = z.looseObject({
  deviceId: z.string(),
  name: z.string().optional(),
  label: z.string().optional(),
  locationId: z.string().optional(),
  manufacturerName: z.string().optional(),
  ocf: z.looseObject({ ocfDeviceType: z.string().optional() }).optional(),
  components: z
    .array(
      z.looseObject({
        id: z.string(),
        categories: z.array(z.looseObject({ name: z.string() })).optional(),
      }),
    )
    .optional(),
});
export type SmartThingsDevice = z.infer<typeof DeviceSchema>;

const DeviceListSchema = z.looseObject({
  items: z.array(z.unknown()),
  _links: z.looseObject({ next: z.looseObject({ href: z.string() }).nullish() }).nullish(),
});

/** Every device on the account (follows paging), as sent: the capture keeps the raw shape. */
export async function fetchDeviceList(token: string, signal: AbortSignal): Promise<unknown[]> {
  const items: unknown[] = [];
  let path: string | null = '/devices';
  for (let page = 0; path && page < 20; page++) {
    const body = DeviceListSchema.parse(await smartThingsGet(path, token, signal));
    items.push(...body.items);
    const next = body._links?.next?.href;
    path = next ? next.replace(/^https:\/\/api\.smartthings\.com\/v1/, '') : null;
  }
  return items;
}

export function parseDevices(items: readonly unknown[]): SmartThingsDevice[] {
  return items.flatMap((item) => {
    const parsed = DeviceSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

/** A washer or washer-dryer: by category, or the OCF device type (`oic.d.washer`). */
export function isWasher(device: SmartThingsDevice): boolean {
  if (/washer/i.test(device.ocf?.ocfDeviceType ?? '')) return true;
  return (device.components ?? []).some((c) =>
    (c.categories ?? []).some((cat) => /washer/i.test(cat.name)),
  );
}

/** SMARTTHINGS_DEVICE_ID if given, else the first washer on the account. */
export function pickWasher(
  devices: readonly SmartThingsDevice[],
  deviceId: string | undefined,
): SmartThingsDevice | undefined {
  if (deviceId) return devices.find((d) => d.deviceId === deviceId);
  return devices.find(isWasher);
}

export async function fetchDeviceStatus(
  deviceId: string,
  token: string,
  signal: AbortSignal,
): Promise<unknown> {
  return smartThingsGet(`/devices/${encodeURIComponent(deviceId)}/status`, token, signal);
}

/**
 * The device's recent activity, as the app's history list shows it (about 7 days). Not in
 * SmartThings' public reference, so it may not answer for an OAuth-In app's token: the capture
 * records what happens (docs/12 §1).
 */
export async function fetchDeviceHistory(
  locationId: string,
  deviceId: string,
  token: string,
  signal: AbortSignal,
): Promise<unknown> {
  const q = new URLSearchParams({ locationId, deviceId, limit: '200' });
  return smartThingsGet(`/history/devices?${q.toString()}`, token, signal);
}

/**
 * Redaction for smartthings-capture (docs/12 §3 step 1): its output becomes parser fixtures in a
 * public repo. On top of the shared redactor (ids, serial numbers, addresses, e-mails…):
 * - every UUID becomes a stable placeholder, under any key (SmartThings puts device ids in
 *   values such as `ocf.di`, `presentationId` and history links);
 * - the names people gave things (device and room labels, the location's name) are replaced
 *   wherever they appear, including inside longer strings such as history text.
 */
import { redactor } from '../../tools/redact.js';

const CLOCK = /^\d{1,3}:\d{2}(:\d{2})?$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Keys holding a name someone typed. `name` is left: on devices it's the type ("[washer] Samsung"). */
const NAME_KEYS = new Set(['label', 'deviceName', 'locationName', 'roomName', 'n', 'nickname']);

function collectNames(value: unknown, out: Set<string>, key = ''): void {
  if (typeof value === 'string') {
    if (NAME_KEYS.has(key) && value.trim().length >= 2) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectNames(v, out, key);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectNames(v, out, k);
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** All the typed names in a capture (device and room labels…), to redact them elsewhere too. */
export function namesIn(capture: unknown): Set<string> {
  const names = new Set<string>();
  collectNames(capture, names);
  return names;
}

/**
 * Redacted JSON of a whole capture. `extraNames` are redacted too (the watch mode passes the
 * device list's names, which its status lines don't contain). `indent` 0 = one line.
 */
export function redactCapture(
  capture: unknown,
  extraNames: Iterable<string> = [],
  indent = 2,
): string {
  const names = namesIn(capture);
  for (const n of extraNames) names.add(n);
  // Longest first, so "Washer dryer" is replaced before "Washer".
  const nameList = [...names].sort((a, b) => b.length - a.length);
  const nameIds = new Map(nameList.map((n, i) => [n, `Name ${i + 1}`]));
  const namePattern = nameList.length > 0 ? new RegExp(nameList.map(escape).join('|'), 'g') : null;
  const uuids = new Map<string, string>();
  const uuidFor = (u: string) => {
    const key = u.toLowerCase();
    if (!uuids.has(key)) {
      uuids.set(key, `00000000-0000-4000-8000-${String(uuids.size + 1).padStart(12, '0')}`);
    }
    return uuids.get(key)!;
  };
  const base = redactor();
  return JSON.stringify(
    capture,
    (key, value: unknown) => {
      const shared = base(key, value);
      // Clock times ("01:45:00", remaining time) look like IPv6 to the shared redactor.
      if (shared === 'fd00::x' && typeof value === 'string' && CLOCK.test(value)) return value;
      if (shared === 'REDACTED') return shared; // personal key or value: gone whatever it holds
      if (typeof value === 'string') {
        let v = value.replace(UUID, uuidFor);
        if (namePattern) v = v.replace(namePattern, (m) => nameIds.get(m) ?? 'Name');
        // UUIDs get the same placeholder under every key (the shared redactor numbers ids per
        // key, which would lose that `ocf.di` is the same device as `deviceId`).
        if (v !== value) return v;
      }
      return shared;
    },
    indent || undefined,
  );
}

/** One attribute as `GET /devices/{id}/status` sends it. */
export type StatusAttribute = {
  value?: unknown;
  unit?: string;
  timestamp?: string;
  data?: unknown;
};

/**
 * A status flattened to `component/capability/attribute` → attribute, for the watch mode's
 * "what changed" lines. Anything not in the expected nesting is skipped.
 */
export function flattenStatus(status: unknown): Map<string, StatusAttribute> {
  const out = new Map<string, StatusAttribute>();
  const components = (status as { components?: unknown } | null)?.components;
  const entries = (v: unknown): [string, unknown][] =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : [];
  for (const [component, caps] of entries(components)) {
    for (const [capability, attrs] of entries(caps)) {
      for (const [attribute, value] of entries(attrs)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          out.set(`${component}/${capability}/${attribute}`, value);
        }
      }
    }
  }
  return out;
}

/** The attributes whose value, unit or data changed between two flattened statuses. */
export function changedAttributes(
  before: Map<string, StatusAttribute>,
  after: Map<string, StatusAttribute>,
): Record<string, StatusAttribute | null> {
  const strip = (a: StatusAttribute | undefined) =>
    a === undefined ? undefined : JSON.stringify({ value: a.value, unit: a.unit, data: a.data });
  const changes: Record<string, StatusAttribute | null> = {};
  for (const [key, attr] of after) {
    if (strip(before.get(key)) !== strip(attr)) changes[key] = attr;
  }
  for (const key of before.keys()) if (!after.has(key)) changes[key] = null;
  return changes;
}

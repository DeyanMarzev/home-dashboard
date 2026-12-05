import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { changedAttributes, flattenStatus, redactCapture } from './capture.js';

const sample = JSON.parse(
  readFileSync(new URL('./__fixtures__/devices-sample.json', import.meta.url), 'utf8'),
) as { items: unknown[] };

describe('redactCapture', () => {
  const status = {
    components: {
      main: {
        washerOperatingState: {
          machineState: { value: 'run', timestamp: '2026-12-05T09:14:02.000Z' },
          remainingTimeStr: { value: '01:45:00' },
        },
        ocf: {
          di: { value: '6f1c0a52-0000-4000-8000-000000000001' },
          n: { value: 'Washing machine' },
        },
        'samsungce.deviceIdentification': { serialNumber: { value: '0ABC123DEF' } },
      },
    },
  };
  const history = {
    items: [
      { deviceName: 'Washing machine', text: 'Washing machine machine state is run', value: 'run' },
    ],
  };
  const out = redactCapture({ devices: sample.items, washer: { status, history } });
  const parsed = JSON.parse(out) as {
    devices: {
      deviceId: string;
      label: string;
      ocf: { name: string };
      components: { categories: { name: string }[] }[];
    }[];
    washer: { status: typeof status; history: typeof history };
  };

  it('leaves no typed names, ids or serial numbers in the output', () => {
    for (const secret of [
      'Washing machine',
      'Living room TV',
      '6f1c0a52',
      '0b8e2a7c',
      '9a8b7c6d',
      '0ABC123DEF',
    ]) {
      expect(out).not.toContain(secret);
    }
  });

  it('gives a UUID the same placeholder under every key, so devices still line up', () => {
    const id = parsed.devices[0]!.deviceId;
    expect(id).toBe('00000000-0000-4000-8000-000000000001');
    expect(parsed.washer.status.components.main.ocf.di.value).toBe(id);
  });

  it('replaces names inside longer text and keeps what the parser needs', () => {
    expect(parsed.washer.history.items[0]!.text).toMatch(/^Name \d+ machine state is run$/);
    expect(parsed.devices[0]!.components[0]!.categories[0]!.name).toBe('Washer');
    const wos = parsed.washer.status.components.main.washerOperatingState;
    expect(wos.machineState).toEqual({ value: 'run', timestamp: '2026-12-05T09:14:02.000Z' });
    expect(wos.remainingTimeStr.value).toBe('01:45:00');
  });

  it('redacts names passed in from elsewhere (the watch lines)', () => {
    expect(redactCapture({ t: 'x', text: 'Washing machine done' }, ['Washing machine'], 0)).toBe(
      '{"t":"x","text":"Name 1 done"}',
    );
  });
});

describe('watch helpers', () => {
  const at = (machineState: string, ts: string, energy: number) => ({
    components: {
      main: {
        washerOperatingState: { machineState: { value: machineState, timestamp: ts } },
        powerConsumptionReport: { powerConsumption: { value: { energy } } },
      },
    },
  });

  it('lists only the attributes whose value changed', () => {
    const a = flattenStatus(at('stop', 't0', 100));
    const b = flattenStatus(at('run', 't1', 100));
    expect(Object.keys(changedAttributes(a, b))).toEqual([
      'main/washerOperatingState/machineState',
    ]);
    expect(changedAttributes(b, flattenStatus(at('run', 't1', 120)))).toEqual({
      'main/powerConsumptionReport/powerConsumption': { value: { energy: 120 } },
    });
    expect(changedAttributes(b, b)).toEqual({});
  });

  it('ignores a status without components', () => {
    expect(flattenStatus(null).size).toBe(0);
    expect(flattenStatus({ components: 'x' }).size).toBe(0);
  });
});

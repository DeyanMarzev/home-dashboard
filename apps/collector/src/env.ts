import { z } from 'zod';

// Compose passes unset optional variables as empty strings (`${VAR:-}`).
const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(blankToUndefined, z.string().trim().optional());
const optionalNumber = (min: number, max: number) =>
  z.preprocess(blankToUndefined, z.coerce.number().min(min).max(max).optional());

const EnvSchema = z.object({
  // `production` on the Pi (docker-compose.yml): sample-data providers refuse to run there.
  NODE_ENV: z.preprocess(blankToUndefined, z.string().trim().default('development')),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  MQTT_URL: z.preprocess(blankToUndefined, z.string().url().default('mqtt://localhost:1883')),
  MQTT_USERNAME: optionalString,
  MQTT_PASSWORD: optionalString,

  // Home location (docs/08 question 5): set in .env, never hardcoded.
  HOME_LAT: optionalNumber(-90, 90),
  HOME_LON: optionalNumber(-180, 180),
  HOME_POSTCODE_OUTCODE: z.preprocess(
    blankToUndefined,
    z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{1,2}[0-9][A-Z0-9]?$/, 'expected the first half of a UK postcode, e.g. SW1A')
      .optional(),
  ),

  // Nest (Google Smart Device Management API). Secrets: never logged.
  NEST_PROJECT_ID: optionalString,
  NEST_CLIENT_ID: optionalString,
  NEST_CLIENT_SECRET: optionalString,
  NEST_REFRESH_TOKEN: optionalString,

  // Smart meters: which MeterProvider fetches the data (docs/08 question 3).
  METER_PROVIDER: z.preprocess(blankToUndefined, z.string().trim().default('fake')),
  // Bright (Hildebrand Glowmarkt): the Bright app login. Secrets: never logged.
  BRIGHT_USERNAME: optionalString,
  BRIGHT_PASSWORD: optionalString,

  // Thames Water: which WaterProvider fetches the data (`fake` until the real one is built).
  WATER_PROVIDER: z.preprocess(blankToUndefined, z.string().trim().default('fake')),
  THAMES_EMAIL: optionalString,
  THAMES_PASSWORD: optionalString,
  THAMES_ACCOUNT_NUMBER: optionalString,
  THAMES_METER_ID: optionalString,

  // Roborock vacuum: the python-roborock helper container (docker/roborock), compose network only.
  ROBOROCK_HELPER_URL: z.preprocess(
    blankToUndefined,
    z.string().url().default('http://localhost:8080'),
  ),

  // Samsung SmartThings (washing machine, docs/12 §2): the private OAuth-In app's client and
  // redirect URI. Secrets: never logged. The rotating tokens live in SMARTTHINGS_TOKEN_FILE
  // (compose: $DATA_DIR/smartthings/tokens.json), not here.
  SMARTTHINGS_CLIENT_ID: optionalString,
  SMARTTHINGS_CLIENT_SECRET: optionalString,
  SMARTTHINGS_REDIRECT_URI: z.preprocess(
    blankToUndefined,
    z.url({ protocol: /^https$/ }).optional(),
  ),
  SMARTTHINGS_DEVICE_ID: optionalString,
  SMARTTHINGS_TOKEN_FILE: optionalString,

  // The outside check (docs/06 § 11): healthchecks.io ping URL. Holds a secret id: never logged.
  HEALTHCHECK_PING_URL: z.preprocess(blankToUndefined, z.url({ protocol: /^https$/ }).optional()),

  // Met Office warnings: dev/test only, a feed URL or a local file instead of the real feed.
  MET_OFFICE_FEED_URL: optionalString,

  // DS18B20 boiler pipe probes (1-Wire ids like 28-0123456789ab). Unset until fitted.
  BOILER_FLOW_W1_ID: optionalString,
  BOILER_RETURN_W1_ID: optionalString,

  // Host paths, mounted read-only into the container (docker-compose.yml).
  HOST_SYS: z.preprocess(blankToUndefined, z.string().default('/sys')),
  HOST_PROC: z.preprocess(blankToUndefined, z.string().default('/proc')),
  HOST_ROOTFS: z.preprocess(blankToUndefined, z.string().default('/')),
  HOST_DATA_DIR: optionalString,
});

export type CollectorEnv = z.infer<typeof EnvSchema>;

export class EnvError extends Error {
  override name = 'EnvError';
}

export function loadCollectorEnv(env: Record<string, string | undefined>): CollectorEnv {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new EnvError(`Invalid environment:\n  - ${problems.join('\n  - ')}`);
  }
  return parsed.data;
}

/** Sample-data providers must never write invented numbers into the real database. */
export function refuseFakeInProduction(
  env: CollectorEnv,
  provider: string,
  setting: string,
  real: string,
): void {
  if (provider === 'fake' && env.NODE_ENV === 'production') {
    throw new Error(
      `${setting}=fake gives invented sample data (development only): set ${setting}=${real} in .env on the Pi`,
    );
  }
}

/** For collectors: a required setting, with a message saying where to set it. */
export function requireSetting<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`${name} is not set (add it to .env on the Pi)`);
  return value;
}

import fastifyCompress from '@fastify/compress';
import { loadAlertsFile, loadMiscFile, MiscFileError, pingDb, type Sql } from '@home/db';
import { toMiscResponse, type Registry } from '@home/shared';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyRequest,
} from 'fastify';
import type { JWTVerifyGetKey } from 'jose';
import { pino, type DestinationStream } from 'pino';
import { registerAccessAuth } from './auth.js';
import type { Config } from './config.js';
import { HttpError, registerErrorHandler } from './errors.js';
import { FreshnessService } from './freshness.js';
import { WebPushChannel, type Channel } from './push/channel.js';
import { Dispatcher } from './push/dispatcher.js';
import { RulesStore } from './push/rules.js';
import { registerDataRoutes } from './routes/data.js';
import { registerAlertRoutes } from './routes/alerts.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerReportRoutes } from './routes/reports.js';
import { ReportService } from './reports/service.js';
import Anthropic from '@anthropic-ai/sdk';
import { registerNetworkRoutes } from './routes/network.js';
import { registerEnergyRoutes } from './routes/energy.js';
import { registerHeatingRoutes } from './routes/heating.js';
import { registerUserRoutes } from './routes/users.js';
import { registerWaterRoutes } from './routes/water.js';
import { postgresNotifications, StreamHub, type NotificationSource } from './stream.js';
import { registerUsers } from './users.js';
import { registerWebApp } from './web-app.js';

export interface ServerDeps {
  /** Database pool; without one, only /api/health (reporting the database as down) is served. */
  db?: Sql;
  /** The source registry, needed for data routes (freshness policies). */
  registry?: Registry;
  /** Override Cloudflare's signing keys (tests). */
  accessKeys?: JWTVerifyGetKey;
  /** Clock (tests). */
  now?: () => Date;
  /** Override Postgres LISTEN (tests). */
  notifications?: NotificationSource;
  logger?: FastifyBaseLogger;
  /** config/misc.yaml (GET /api/misc); without it the Misc page is empty. */
  miscFile?: string;
  /** config/alerts.yaml: with it (and a database) the push dispatcher runs (docs/09 §5). */
  alertsFile?: string;
  /** How pushes leave (tests: a fake). Default: Web Push when VAPID keys are set. */
  channel?: Channel | null;
  /** Write the morning/weekly reports on schedule (docs/11-reports.md). Off unless asked. */
  scheduleReports?: boolean;
  /** Override the AI client for reports (tests). Default: from ANTHROPIC_API_KEY. */
  reportClient?: ConstructorParameters<typeof ReportService>[0]['client'];
}

// Everything the web app loads is same-origin (fonts are self-hosted). Inline styles are
// allowed because ECharts' SVG renderer writes style attributes.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy': CONTENT_SECURITY_POLICY,
};

/** Query parameters whose values never go in the request log (an OAuth callback's ?code=…). */
const SECRET_PARAM = /^(code|state|token|access_token|refresh_token|id_token|secret|key)$/i;

/** The URL for the request log, with secret-looking query values replaced (CLAUDE.md rule 6). */
export function urlForLog(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  let hidden = false;
  for (const key of new Set(params.keys())) {
    if (SECRET_PARAM.test(key)) {
      params.set(key, 'REDACTED');
      hidden = true;
    }
  }
  return hidden ? `${url.slice(0, q)}?${params.toString()}` : url;
}

export function createLogger(level: string, destination?: DestinationStream): FastifyBaseLogger {
  return pino(
    {
      level,
      redact: ['req.headers["cf-access-jwt-assertion"]', 'req.headers.cookie'],
      serializers: {
        // Fastify's default request fields, with the URL through urlForLog.
        req: (req: FastifyRequest) => ({
          method: req.method,
          url: urlForLog(req.url),
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort,
        }),
      },
    },
    destination,
  );
}

export async function buildServer(config: Config, deps: ServerDeps = {}): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: deps.logger ?? createLogger(config.logLevel),
    // Only reachable via cloudflared on the Docker network (or 127.0.0.1 on the Pi).
    trustProxy: true,
    // Open SSE streams would otherwise hold shutdown forever.
    forceCloseConnections: true,
  });

  registerErrorHandler(app);

  app.addHook('onSend', async (_request, reply) => {
    reply.headers(SECURITY_HEADERS);
  });

  // Before any route, so every route (and the 404 handler) is behind it.
  registerAccessAuth(app, config.auth, deps.accessKeys);

  // Gzip JSON and assets (docs/04 § Performance). Must come before @fastify/static.
  await app.register(fastifyCompress, { threshold: 1024 });

  // Unauthenticated (Docker healthcheck). Returns no data.
  app.get('/api/health', { logLevel: 'warn' }, async () => ({
    ok: true,
    db: deps.db && (await pingDb(deps.db)) ? 'up' : 'down',
    version: config.version,
  }));

  // The Misc page: read on each request, so edits to the file apply straight away.
  app.get('/api/misc', async () => {
    if (!deps.miscFile) return toMiscResponse({ bins: [] });
    try {
      return toMiscResponse(await loadMiscFile(deps.miscFile));
    } catch (err) {
      // A typo in the file: say what's wrong (it's the owner's own config, nothing secret).
      if (err instanceof MiscFileError) throw new HttpError(500, 'BAD_CONFIG', err.message);
      throw err;
    }
  });

  if (deps.db) {
    // After the Access check: every /api request gets its user (docs/09 §2).
    const directory = registerUsers(app, {
      db: deps.db,
      users: config.users ?? { adminEmails: [], devUserEmail: 'dev@localhost' },
      authDisabled: config.auth.disabled,
    });
    registerUserRoutes(app, {
      db: deps.db,
      directory,
      vapidPublicKey: config.push?.publicKey ?? null,
    });

    // Alert rules (config/alerts.yaml + admin overrides): for Settings and the dispatcher.
    const notifications = deps.notifications ?? postgresNotifications(deps.db);
    let rules: RulesStore | null = null;
    if (deps.alertsFile) {
      let file = null;
      try {
        file = await loadAlertsFile(deps.alertsFile);
      } catch (err) {
        app.log.error({ err }, 'alert rules not loaded: no alerts in Settings or on phones');
      }
      const store = new RulesStore({ db: deps.db, file, log: app.log });
      rules = store;
      app.addHook('onReady', () => store.start(notifications));
      app.addHook('onClose', () => store.stop());
    }

    // Push notifications: off without keys (development only).
    const channel =
      deps.channel !== undefined
        ? deps.channel
        : config.push
          ? new WebPushChannel(config.push)
          : null;
    let dispatcher: Dispatcher | null = null;
    if (channel && rules) {
      const store = rules;
      const d = new Dispatcher({ db: deps.db, channel, rules: () => store.get(), log: app.log });
      dispatcher = d;
      app.addHook('onReady', () => d.start(notifications));
      app.addHook('onClose', () => d.stop());
    } else if (!channel) {
      app.log.warn('VAPID keys not set: push notifications are off');
    }
    registerDeviceRoutes(app, { db: deps.db, dispatcher });
    registerAlertRoutes(app, { db: deps.db, rules, registry: deps.registry ?? null });
    registerNetworkRoutes(app, { db: deps.db, rules });
  }

  if (deps.db && deps.registry) {
    const now = deps.now ?? (() => new Date());
    const freshness = new FreshnessService(deps.registry, now);
    registerDataRoutes(app, { db: deps.db, registry: deps.registry, freshness, now });
    registerHeatingRoutes(app, { db: deps.db, registry: deps.registry, freshness, now });

    const reportsConfig = config.reports ?? { apiKey: null, model: 'claude-haiku-5-5' };
    const reports = new ReportService({
      db: deps.db,
      registry: deps.registry,
      freshness,
      ...(deps.miscFile && { miscFile: deps.miscFile }),
      client:
        deps.reportClient !== undefined
          ? deps.reportClient
          : reportsConfig.apiKey
            ? new Anthropic({ apiKey: reportsConfig.apiKey, timeout: 120_000, maxRetries: 2 })
            : null,
      model: reportsConfig.model,
      log: app.log,
    });
    registerReportRoutes(app, { db: deps.db, reports, now });
    if (deps.scheduleReports) {
      app.addHook('onReady', (done) => {
        reports.start();
        done();
      });
      app.addHook('onClose', (_app, done) => {
        reports.stop();
        done();
      });
    }
    registerEnergyRoutes(app, { db: deps.db, freshness, now });
    registerWaterRoutes(app, { db: deps.db, freshness, now });

    const hub = new StreamHub({
      db: deps.db,
      registry: deps.registry,
      freshness,
      notifications: deps.notifications ?? postgresNotifications(deps.db),
      log: app.log,
    });
    app.addHook('onReady', () => hub.start());
    app.addHook('onClose', () => hub.stop());

    app.get('/api/stream', { compress: false, logLevel: 'warn' }, (request, reply) => {
      if (hub.clientCount >= 50)
        throw new HttpError(503, 'SERVICE_UNAVAILABLE', 'Too many live connections');
      reply.hijack(); // we write the response ourselves; onSend hooks don't run
      reply.raw.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      hub.addClient(reply.raw);
      request.log.debug({ clients: hub.clientCount }, 'stream client connected');
    });
  }

  await registerWebApp(app, config.publicDir);

  return app;
}

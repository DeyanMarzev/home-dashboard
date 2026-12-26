# Home Dashboard

A self-hosted dashboard for one house, running on a Raspberry Pi 4: room sensors, heating, gas and electricity, water, weather, Wi-Fi, a robot vacuum and the Pi's own health, in one web app that installs on phones and sends notifications.

The data comes from many places, and some of it arrives days late (smart meters a day behind, the water meter three). So **every number says how fresh it is**: a badge computed from the source's schedule and the newest reading, never fixed text.

| Badge | Meaning |
|---|---|
| `Live` | Arriving on schedule |
| `Data to 5 Nov · 1 day behind` | A delayed source, as up to date as it gets |
| `No data since 13:10` | Something stopped: an alert in the app and a push to admins |

Built for one household, not as a product. Shared in case the ideas or code are useful to someone building something similar.

![The Overview page: indoor and outdoor temperature, humidity, CO₂, energy and water tiles with freshness badges, this morning's report, weather and heating](docs/screenshots/overview.png)

<table>
  <tr>
    <td><img src="docs/screenshots/rooms.png" alt="Rooms: each room's temperature, humidity and CO₂ with 24-hour charts" /></td>
    <td><img src="docs/screenshots/heating.png" alt="Heating: the boiler's state, today's target temperatures and running time per day" /></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/weather.png" alt="Weather: conditions now, air quality, the next 24 hours and 7 days" /></td>
    <td><img src="docs/screenshots/energy.png" alt="Energy: electricity and gas by hour and by day, a day behind" /></td>
  </tr>
</table>

## What it shows

- **Overview**: the important numbers on one page, today's report, open alerts, weather, and the greenest time to run appliances (grid carbon intensity).
- **Rooms**: temperature, humidity, CO₂ and pressure per room, from ESP32 sensors over MQTT (firmware in `firmware/room-sensor/`, and `firmware/room-sensor-battery/` for a battery-powered one).
- **Heating**: the Nest thermostat (target, humidity, when the boiler ran).
- **Energy**: half-hourly electricity and gas from the smart meters, with costs from the tariff.
- **Water**: hourly use from the water company's account, with a night-time leak check.
- **Weather**: forecast, air quality and pollutants, Met Office severe weather warnings.
- **Wi-Fi**: signal, latency, devices on the network (from the router's local API), a daily speed test, and an alert when a new device joins.
- **Misc**: bin days, and a calendar of the robot vacuum's cleaning runs per floor.
- **System**: the Pi's temperature, memory and disks, and every data source's last run.
- **Reports**: a short report every morning at 07:00 (a weekly one on Sundays), written by Claude from the dashboard's own facts, with a plain version when there's no API key.

As an installed phone app (PWA), each person picks which alerts they get, at what level and outside their own quiet hours: CO₂ too high, rooms too cold, a possible water leak, weather warnings, the vacuum stuck off its dock, a source that stopped.

## How it's built

```
sensors ──MQTT──► mosquitto ──┐
cloud APIs ───────────────────┼──► collector ──► PostgreSQL + TimescaleDB ◄── api ──► web app / phones
router, Pi, vacuum ───────────┘                                               │
                                                        Cloudflare Tunnel + Access (login)
```

- **TypeScript everywhere** (strict, ESM, Node.js 24), a pnpm monorepo:
  - `packages/shared`: types, zod schemas, the freshness logic, unit conversions (used by the server and the browser);
  - `packages/db`: migrations, the source registry, reading writes;
  - `apps/collector`: every data source on its own schedule, plus the MQTT subscriber;
  - `apps/api`: Fastify 5 REST and Server-Sent Events, Web Push, the reports; serves the web app;
  - `apps/web`: React, Vite, TanStack Query, Apache ECharts.
- **PostgreSQL 17 + TimescaleDB**: raw readings (kept 90 days), an hourly rollup kept forever, daily totals on London days.
- **Docker Compose** on the Pi, with memory limits that fit in 4 GB alongside other things the Pi runs. Every image has a `linux/arm64` variant.
- **Cloudflare Tunnel and Access**: reachable from anywhere, nothing exposed on the home network, a login in front of everything.

A few rules the code sticks to:

- **Adding a source is config plus one collector module.** No API, schema or UI-logic changes. Sources are listed in `config/sources.yaml`.
- **Two timestamps on every reading**: the time the value is *for*, and when it was stored. Stored in UTC; days and charts in Europe/London, clock changes included.
- **Writes are idempotent**: late sources resend overlapping windows without duplicates.
- **One failing source never stops the others**: each run is timed, logged and retried with backoff.
- **Every parser is tested against a recorded sample payload**, with personal data replaced.

## Running it

Development (needs Node.js 22.12+, pnpm and Docker):

```bash
pnpm install
git config core.hooksPath scripts/git-hooks   # refuse commits and pushes that contain your secrets
cp .env.example .env        # every setting is described in it
pnpm dev:services           # PostgreSQL + TimescaleDB and Mosquitto in Docker
pnpm dev                    # api, web app and collector
pnpm fake-sensor            # optional: a pretend room sensor
```

Checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` (or `pnpm check` for all four).

On the Pi: `docker compose up -d --build`. The whole setup (SSD, Docker, Cloudflare, each data source's sign-in, backups) is in [`docs/06-pi-setup-and-deploy.md`](docs/06-pi-setup-and-deploy.md).

Some sources need accounts and sign-ins for specific UK services (Bright for the smart meters, Thames Water, Google Nest, Roborock). Each one is a separate module, so leaving one out, or swapping in a different provider, doesn't affect the rest.

## Docs

| Doc | What's in it |
|---|---|
| [`01-architecture`](docs/01-architecture.md) | Containers, network, memory budget |
| [`02-data-model`](docs/02-data-model.md) | Database schema, retention, rollups |
| [`03-sources-and-freshness`](docs/03-sources-and-freshness.md) | The source registry, the freshness rules, every source |
| [`04-api`](docs/04-api.md) | REST and SSE endpoints |
| [`05-frontend`](docs/05-frontend.md) | Pages, components, design tokens |
| [`06-pi-setup-and-deploy`](docs/06-pi-setup-and-deploy.md) | Setting up the Pi, deploying, backups |
| [`07-build-plan`](docs/07-build-plan.md) | Milestones and what "done" means for each |
| [`08-open-questions`](docs/08-open-questions.md) | Decisions made, and the ones still open |
| [`09-phone-app-and-notifications`](docs/09-phone-app-and-notifications.md) | The PWA, users and roles, alert rules, Web Push |
| [`10-extra-alerts`](docs/10-extra-alerts.md) | Vacuum, weather warning and new-device alerts |
| [`11-reports`](docs/11-reports.md) | The morning and weekly reports |

`CLAUDE.md` holds the working rules for the AI coding assistant ([Claude Code](https://claude.com/claude-code)) that writes most of this code with the owner.

## Licence

[MIT](LICENSE).

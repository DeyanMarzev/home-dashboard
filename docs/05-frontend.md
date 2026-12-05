# 05 · Frontend

React + Vite + TypeScript, TanStack Query for data, React Router for pages, Apache ECharts for charts. Served by the API at `https://home.deyan.uk`. Installed on phones as a PWA with Web Push (M11, `docs/09`), so: all URLs relative or from config, layouts must work at phone width (360–412 px).

The approved design is the HTML mockup in `docs/mockup/mockup/` (seven pages: `01-overview.html` … `07-system.html`, all sample data). Open them in a browser; spacing and colours are exact in their inline styles. The rules below capture it.

## Design tokens

Dark mode follows the system setting (`prefers-color-scheme`); there's no switch in the app. `styles.css` redefines the same tokens for dark (green-tinted neutrals, accents lightened to keep contrast; `--on-accent` is the text on accent fills). Charts read the tokens when drawn, so `Layout` remounts the page when the system switches (`lib/color-scheme.ts`), and chart tooltips use `tooltipStyle()`. Never hard-code a colour outside the tokens. `index.html` has a `theme-color` for each scheme. To screenshot in a given scheme with headless Edge: `--blink-settings=preferredColorScheme=0` (dark) or `=1` (light); otherwise it follows Windows.

```css
:root {
  --bg: #F3F4F1;          /* page */
  --surface: #FFFFFF;     /* cards */
  --surface-muted: #F6F7F4;
  --border: #E1E4DE;
  --border-strong: #CDD1CA;
  --grid: #ECEEE9;        /* chart gridlines */
  --text: #1B1F1D;
  --text-secondary: #3F4A44;
  --text-muted: #5A615C;  /* labels; passes 4.5:1 on white */

  --accent: #0F766E;      /* active controls, water, links */
  --heat: #C2410C;        /* indoor temp, gas, heating, boiler flow */
  --cool: #2563EB;        /* outdoor temp, electricity, boiler return */
  --good: #15803D;
  --warn: #B45309;
  --warn-text: #9A3412;
  --warn-bg: #FFF3EA;  --warn-border: #F5CDAF;

  /* freshness badges */
  --live-bg: #E3F2E7;    --live-text: #14532D;    --live-dot: #15803D;
  --delayed-bg: #FDF0E1; --delayed-text: #7C2D12;
  --late-bg: #FDE8E8;    --late-text: #991B1B;    --late-dot: #DC2626;

  --radius-card: 14px;
  --radius-control: 9px;
}
```

- Fonts: **Space Grotesk** (headings and big numbers, 500–700) and **Inter** (everything else, 400–600). Self-host the font files (no Google Fonts request at runtime, works offline in the Android app).
- Big numbers 34 px, card titles 18 px, labels 13 px, captions 12 px. Units are smaller and muted next to the number (`20.4°C`).
- Cards: white, 1 px border, 14 px radius, 16–20 px padding, 14 px gaps. No shadows, gradients or coloured left borders.
- Layout: max width 1360 px, 24 px side padding (16 px on phones). Rows are `flex-wrap` with `flex-basis` so cards stack on narrow screens. Wide tables scroll horizontally inside their card.
- Accessibility: real `<button>`/`<a>` elements, 44 px touch targets, charts have `aria-label` summaries, status is never shown by colour alone (dot + text, or icon + text).
- Dark mode: not in v1. Keep all colours as CSS variables so it can be added.

## Shared components

- **`FreshnessBadge`**: props `freshness`, `compact?`. Renders from `freshness.state` and `freshness.label` only.
  - live: green pill, 6 px dot, "Live".
  - delayed: amber pill, clock icon, label (compact: "1 day behind").
  - late: red pill, alert icon, "No data since 13:10".
  - Re-computes every 60 s client-side with the shared `freshness()` so a badge turns Late without a refetch.
- **`StatTile`**: label + badge row, big value + unit, one-line context. Optional status dot + text.
- **`Panel`**: card with title, badge next to the title, optional right-aligned meta text, body.
- **`TimeRangePills`**: 24h / 7d / 30d (page-specific options).
- **Charts** (ECharts wrappers, all themed from the tokens): `LineChart` (multi-series, optional dashed reference line, optional shaded bands e.g. "boiler firing"), `BarChart` (single or stacked, optional dashed average/baseline line, value labels on top for ≤ 14 bars), `ScatterChart` (with trend line), `Sparkline` (240×56, optional threshold line), `HBarList` (label, value, % bar).
- **`AlertStrip`**: amber (warning) or neutral (info) row from `events`.
- **`DataTable`**: simple table with status cells.

## Pages

Top bar on every page: page title, subtitle (date, "updated HH:mm"), section tabs (Overview, Rooms, Weather, Energy, Heating, Water, Wi-Fi, Misc, Reports, System), time range pills, and a gear link to Settings (`/settings`). At ≤ 640 px the tabs and gear are hidden and a bottom bar shows Overview, Rooms, Energy, Heating and More; More opens a sheet with Weather, Water, Wi-Fi, Misc, Reports, System and Settings (`components/BottomNav.tsx`, `lib/sections.ts`; `docs/09` §1).

Freshness placement: on pages that mix sources, every tile and panel has its own badge. On pages where everything has the same freshness, a single badge in the page subtitle ("Whole page live" / "Whole page: data to 3 Nov · 3 days behind"). Overview and Energy show a one-line key under the header explaining Live vs Delayed.

1. **Overview**: alerts strip; tiles: indoor temp (+ Nest target), outdoor, avg humidity (+ dew point / mould risk), CO₂, energy for the latest complete day, water for the latest day; weather card (now, today's high/low and rain chance, the next 12 hours in 3-hour steps, wind, air quality; links to the Weather page, which now has the temperature chart); heating card (flow/return, condensing, minutes on, cycles); room cards; electricity for the latest day by hour with baseload line; gas last 7 days; grid carbon now + greenest window; water last 7 days + leak check; Pi health card; data sources table (from `/api/sources`).
2. **Rooms**: warmest / coolest / highest CO₂ / pressure trend tiles; one card per room (temp, humidity, CO₂, dew point, temperature and CO₂ sparklines with 1000 ppm line, one-line advice); humidity by room over the page range (outdoor dashed, 40–60 % shaded) and a typical day beside it, rooms only (average for each London hour over the last 7 days, 3 weeks for the 30-day range, with each room's most humid hour; `components/HumidityPanels.tsx`); 24 h comparison table (range, avg humidity, CO₂ peak, time above 1000 ppm, mould risk).
3. **Energy**: tiles (latest day cost, month to date + projection, electricity and gas for the last 7 days with % change); stacked daily cost (electricity + gas, 14 days); where electricity went (smart plugs vs unmonitored); baseload (W, £/year); carbon for the period; tariff table with edit.
4. **Heating**: tiles (hallway now / target / mode, boiler state, minutes on today, condensing %); today's schedule bar with "now" marker; flow/return 24 h with 55 °C line; "worth trying" tips (rule-based); boiler minutes per day (7 days); gas vs outdoor temperature scatter with trend.
5. **Water**: delayed banner; tiles (latest day, 7-day average, 28-day total + meter reading, leak check); hour-by-hour for the latest day; 28 days with average line; night-time leak check table.
6. **Wi-Fi**: device count + band split; quality summary; latency + loss; speed; devices over 24 h; signal by room (from sensors' RSSI); device list (weakest first, unknown devices highlighted); channel congestion; download speed 7 days.
7. **System**: CPU temp (24 h chart with 80 °C line), throttle flags, disk + growth + projection, memory, load, uptime; collectors table (from `/api/sources`); storage and backups; API stats; recent events.

Derived numbers shown in the UI (dew point, mould risk, costs, projections, baseload, condensing %) are computed in `packages/shared` or the API, with unit tests, never ad hoc in components.

## Data loading

- One TanStack Query hook per endpoint (`useLatest`, `useReadings`, `useSources`, ...).
- SSE client updates the query cache for live series; polling fallback every 60 s.
- Skeleton states while loading; a Late badge (not an empty chart) when a series has no recent data; a clear empty state when a source has never reported.

## Implementation notes (M5)

- **Where things are:** `apps/web/src/styles.css` (tokens and component classes, values from the mockup), `components/` (`FreshnessBadge`, `StatTile`/`Panel`/`ProgressBar` in `Cards.tsx`, `PageHeader`, `AlertStrip`, `Status`, charts in `components/charts/`), `pages/` (Overview, Rooms, System; Energy, Heating, Water and Wi-Fi show which sources they wait for), `api/` (fetch client, one hook per endpoint, SSE provider), `model/` (pure view models, unit-tested).
- **Fonts:** Inter and Space Grotesk variable fonts are bundled from `@fontsource-variable/*` (no requests to Google; precached by the PWA's service worker from M11).
- **Freshness on screen:** every badge is `retick(freshness, policy, now)` from `packages/shared`, using the source's `policy` from `/api/sources` and one shared clock that ticks every 30 s (`lib/now.tsx`). A badge therefore turns Late on its own, with no refetch. Panels built from several series combine them (worst wins). Sources disabled in the registry show "Not connected" instead.
- **Live data:** `api/live.tsx` opens `/api/stream`; `reading` events patch cached `/api/latest` responses, `freshness` events patch `/api/sources`, `event` events refetch events. While the stream is down, latest values poll every 60 s (every 5 min as a safety net otherwise). Charts refetch every 5 minutes.
- **Expired Cloudflare session:** requests use `redirect: 'manual'`; Access's login redirect shows a banner asking to reload, instead of failing silently.
- **Derived numbers** (`packages/shared`, tested): `dewPoint` (Magnus), `mouldRisk` (high: avg RH ≥ 70 % or coldest temperature < 3 °C above the dew point; watch: ≥ 60 % or < 5 °C), `co2Level` (< 800 good, < 1,000 fair, < 1,500 high, else very high), `pressureTrend` (±1.5 hPa over 3 h), `roomAdvice`, `decodeThrottle`/`piStatus`, `daysUntilFull`, `lowestWindow` (greenest 4 h), `describeWeather` (WMO codes). Thresholds are rules of thumb; tune them there.
- **Time range pills** live in the URL (`?range=7d`), so a reload or a shared link keeps them.
- **Bundle:** about 1 MB of JavaScript (330 KB gzipped), mostly ECharts. Fine for the Pi and the phone; code-split the charts later if first load ever feels slow.
- **Heating page (M6):** tiles, today's *observed* target temperatures (SDM exposes no schedule, so the rest of the day shows "Not known yet" and there's no "next change"), flow/return with the 55 °C line, rule-based tips and 7-day runtime from `/api/summary/heating`; the gas-vs-outdoor scatter waits for smart meter data (M7). The Overview's temperature chart draws boiler-firing bands from `hvac_heating` with the same `stateRuns` the API uses.
- **Energy page (M7):** tiles (latest day incl. standing charges, month to date and projection, electricity and gas for the last 7 days with change on the week before), electricity and gas by hour for the latest complete day (each on its own scale, electricity with the baseload dashed) and per day over the range with the average dashed (as the Water page), daily cost stacked by fuel (excl. standing charges, as the mockup), baseload, carbon, and the electricity and gas tariff table with an editor (`components/TariffPanel.tsx` with `fuels`; saving sends the other fuels' rows back unchanged, since PUT replaces all; validated with `TariffsPutSchema`). "Where the electricity went" waits for smart plugs (question 7). The Overview's energy tile, hourly electricity (baseload dashed) and 7-day gas panels, and the Heating page's gas-vs-outdoor scatter (with a least-squares trend) use the same summary.
- **Water page (M8):** the water tariff (`TariffPanel fuels={['water']}`, Thames Water's published rates added automatically, editable) sits at the bottom, not on the Energy page.
- **Water page details:** a banner explaining the delay (from the source's expected delay and last successful run), tiles (latest day with peak hour and cost, 7-day average and change, 28-day total with cost and meter reading, leak check), hour by hour for the latest day, 28 days with the average dashed, and the last 5 nights of the leak check. The Overview's water tile and 7-day panel use the same summary.
- **Weather page:** now (condition icon, temperature and feels-like, today's high/low and rain chance, wind with direction, gusts, pressure with its 3-hour trend (steady within 1 hPa, "fast" from 3.5 hPa), humidity, rain, cloud, sunrise/sunset), air quality (UK DAQI 1–10 with band and the pollutant that set it, the worst forecast hour for the rest of today and tomorrow, the five pollutants), the next 24 hours (icon, temperature, rain chance, wind/gusts; scrolls sideways), the next 7 days (condition, rain chance and amount, gusts, low–high with a bar on the week's scale), the temperature chart moved from the Overview (`components/TemperaturePanel.tsx`: indoor, outdoor, Nest target, boiler firing), pressure and wind over the page range, and **Air pollutants** over the page range: PM2.5, PM10, NO₂, O₃ and SO₂ hourly on one µg/m³ axis (owner's request, 29 Nov 2026), five fixed colours `--aq-1..5` (the dataviz reference palette's first five slots, checked with its validator on these surfaces: worst colour-blind ΔE 11.1, light-mode contrast relieved by the legend, tooltip and the panel's value list), no DAQI threshold lines (each pollutant's applies to a different averaging period). Forecasts come from `/api/series` + `/api/readings` over future windows (`api/weather.ts`; `/api/latest` leaves `forecast_*` out). Weather icons: `components/WeatherIcon.tsx` from `weatherKind()` in `packages/shared`.
- **Settings (`/settings`, M11):** You (email, role); This device (install, notifications on/test/off); My alerts (grouped, switch per rule, expandable: level, rooms, back to normal, reset; "Open now" lines); Quiet hours and pause; My devices (rename, remove, failures); admins also Alert thresholds and Users. The System page adds Recent notifications for admins. Switches are real checkboxes with `role="switch"` (`components/Switch.tsx`); details in `docs/09` §7.
- **Wi-Fi page → Devices on the network (admins, `docs/10` §5):** one line per device (name, first seen, last seen "now" or how long ago), new ones first with a "New" chip; tap for all details, This is ours / Rename / Forget, and "Tell me when it connects / leaves" (`components/NetworkDevicesPanel.tsx`). Each row's id is its MAC: `/wifi#<mac>` (a notification's link) opens and scrolls to it.
- **Reports (`docs/11-reports.md`):** the Overview shows a one-line "Morning report" link under the alerts strip once the day's report exists (`components/TodayReport.tsx`); the Reports tab (`pages/Reports.tsx`, a section tab, under More on phones) lists the last month like an inbox, tap to open one (`components/ReportView.tsx`), each row's id the date for the push link.
- **Alerts strip (Overview):** open `warning`/`alert` events, head of the message in bold; weather warnings add "Details on Met Office" (their link, required by the website terms; `components/AlertStrip.tsx`).
- **Misc page:** household schedules that aren't readings, from `config/misc.yaml` via `GET /api/misc` (more items to come). Bin collection: the next day in large type with "in N days" ("Tomorrow: put them out tonight", "Today"), the bins as coloured wheelie-bin icons (`--bin-*` tokens, outlined so a black bin shows in dark mode), and the following collections over 6 weeks. Bank-holiday changes aren't known.
  - **Vacuum** (source `roborock`; hidden when it isn't in the registry): at the top, the robot's battery (% and a bar: green, amber when it's off its dock and not charging, red under 20 %), its state ("Charging", "Fully charged", "Idle"…, red dot when stranded off the dock) and "Checked N min ago" from `/api/latest?source=roborock&entity=vacuum` (`vacuumNow()` in `model/vacuum.ts`); then a month calendar (Monday first, ‹ › to change month, nothing after this month) where each day has a dot per floor the Roborock cleaned, from daily sums of `clean_minutes` (`bucket=1d`, `agg=sum`, London days). Colours by floor entity: `--floor-ground` teal, `--floor-first` amber, `--floor-top` violet, `--floor-none` grey for runs without a map; any other map is hatched grey rather than a fourth hue (checked with the dataviz palette validator: the three hues are colour-blind-separable in both themes). A legend names the floors. Tapping a day lists its runs from raw readings (start time, floor, minutes, m²; raw is kept 90 days); it opens on the latest day with runs. Helpers in `apps/web/src/model/vacuum.ts` (tested).
  - **Planned (M14, `docs/12` §5):** the calendar moves to its own "Calendar" panel and also shows washing machine cycles as a yellow box on each day it ran, plus a small Washing machine status panel.
- **Wi-Fi page (M9):** tiles (devices with Wi-Fi/wired split and peak, overall Wi-Fi quality from every measured radio, latency and loss, broadband speed), devices over the range, signal by room (room sensors + the Pi; bands from `signalQuality` in `packages/shared`), channels and neighbours per band, 7 days of download speed. A weak room (fair/poor) shows as an info alert. The per-device table (router only): connected devices from the newest netprobe round, weakest signal first, then the satellite's clients (band only), then wired; 8 shown with "Show all"; "Connected since" from `device_band` in 15-minute buckets over the last 2 days ("Over 2 days" beyond); the mesh backhaul as a line above (`model/wifi.ts`). The Overview's Pi card shows the Pi's Wi-Fi signal when known.
- **Local runs against PGlite:** set `DB_POOL_MAX=1` (see `.env.example`).
- **Not shown yet:** the System page's API request statistics (no data source; it shows status, version, database and live-update state instead), Wi-Fi signal on the Pi card (M9; shows the database size instead).
- **Checking layouts:** headless Edge or Chrome at 1440 px and 390 px. Windows won't size a browser window below about 500 px, so test phone width inside a 390 px iframe.


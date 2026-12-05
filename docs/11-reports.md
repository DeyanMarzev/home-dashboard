# 11 · Morning and weekly reports

Added 28 Nov 2026 at the owner's request. A short written summary of what's been happening at home, every morning at **07:00** London time, delivered as a push notification and shown in the app. On **Sundays** the **weekly report** (the last 7 days, compared with the week before) takes the morning report's place.

Owner's decisions (28 Nov 2026, also `docs/08`): written by **Claude Haiku 5.5** to start (`REPORT_MODEL`); 07:00 so it isn't held back by the usual 23:00–07:00 quiet hours; on for admins by default, switchable off by anyone in Settings → My alerts; network facts are counts and speeds only, nobody's comings and goings.

## How it works

Code: `apps/api/src/reports/` (`digest.ts`, `writer.ts`, `service.ts`), `apps/api/src/routes/reports.ts`, migration `007_reports.sql`.

1. **Digest** (`buildDigest`): the facts, computed by the dashboard, so every number is its own. It reuses the same summaries the Energy, Heating and Water pages show. Sections, each built on its own (one that fails is listed in `problems` and left out, the rest still go):
   - **Rooms** (room sensors and the Nest) over the period: temperature, humidity and CO₂ min/avg/max, minutes above 1000 ppm, and each room's freshness label.
   - **Outdoor** min/max temperature.
   - **Heating**: boiler minutes and cycles (yesterday, or the 7 days by day for weekly).
   - **Energy**: the latest complete day (kWh, cost) with its date and freshness ("1 day behind"), the 7-day daily average (weekly: this week against the week before), month to date and projection, overnight baseload.
   - **Water**: the latest complete day, 7-day average, leak check, with freshness ("3 days behind").
   - **Network**: devices connected now, latency, the last speed test, how many new devices were seen. **No** MAC or IP addresses, device names, or arrivals and departures.
   - **Alerts** open in or during the period (warnings and urgent; reminders and new-device alerts left out).
   - **Vacuum** runs per floor, battery and state now. **System**: the Pi's hottest CPU temperature, the last backup, how many data sources have stopped.
   - **Today**: the forecast (summary, min/max, rain chance, gusts), open Met Office warnings, bins today or tomorrow.
2. **Writer** (`writeReport`): with `ANTHROPIC_API_KEY` set, one Messages API call (`client.messages.parse`, `@anthropic-ai/sdk` 1.8.0) with a fixed system prompt (`SYSTEM_PROMPT`: use only the digest's facts, British English, short, say how old delayed data is) and the digest as JSON in the user message (`digestForModel`: every minutes field written out as "7 hours and 48 minutes", so reports never say "888 min"; the stored digest keeps the numbers), at effort `medium`, returning structured output (`ReportTextSchema`): `headline` (≤ 90 characters asked, 140 kept), 3–6 `highlights`, `attention` (things to do or watch), and at most one `tip`. A refusal, an unusable answer or any API error falls back to **`plainReport`**, a short factual report the dashboard writes itself (durations in hours and minutes too, `minutesInWords`), so a report always goes out. Without a key, every report is the plain one. Logs show status and token counts only, never the key or the digest.
3. **Stored** in `reports` (one per kind and morning; a rerun replaces it) with the digest it was written from, the model (null for plain) and the token counts.
4. **Announced**: an event `daily_report` / `weekly_report` (entity = the date, `data.reminder`, so it stays off the Overview's alerts strip) through the rules of the same names (`config/alerts.yaml`, group Reports, admins by default, no "back to normal"). Push: title "Morning report" / "Weekly report", body = the headline; tapping opens `/reports#<date>`. The previous report's event closes without a push.
5. **Schedule**: croner `0 7 * * *` Europe/London in the api. After a restart between 07:00 and noon, a missing report for that morning is written straight away.

## Cost

One call a day: about 3–6 thousand tokens in, under a thousand out. On Claude Haiku 5.5 ($0.10 / $0.50 per million tokens) that's well under a penny a day. `reports.input_tokens` / `output_tokens` record each report's use. Set a monthly spend limit in the Anthropic Console anyway. No prompt caching: one request a day gains nothing from it.

## In the app

- **Overview**: one line under the alerts strip from 07:00, "Morning report · 07:00" (Sundays: "Weekly report") and the headline (up to two lines); tapping it opens the Reports tab at that day (owner's request, 28 Nov 2026).
- **Reports tab** (`/reports`; a top tab on wide screens, under More on phones): the last month like an inbox, newest first: day ("Today", "Yesterday", "Thu 26 Nov"), a "Weekly" chip on weekly ones, the headline on one line, and a count of things to do or watch. Tapping a row opens the full report under it (what needs doing in amber, highlights, the tip, and who wrote it: "Written by Claude Haiku 5.5 at 07:00 from the dashboard's data", or "by the dashboard (no AI)"); `#<date>` (a notification's link) opens that day's.
- **Settings → My alerts → Reports**: Morning report and Weekly report switches.

## API

`GET /api/reports?kind=&limit=` · `GET /api/reports/today` (this morning's, or null) · `POST /api/reports/run { kind }` (admins: write one now, to try it; it calls the AI). Details in `docs/04`.

## Setup on the Pi

1. Anthropic Console (console.anthropic.com): create an API key, and set a monthly spend limit.
2. Add it to `.env`: `ANTHROPIC_API_KEY=...` (a secret: `.env` only). Optional: `REPORT_MODEL` to try another model.
3. `docker compose up -d --build`. To see one straight away: as an admin, `POST /api/reports/run` (or wait for 07:00).

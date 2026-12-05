# 12 · Washing machine (Samsung, via SmartThings)

Owner's request, 5 Dec 2026. Milestone M14 (`docs/07`). Step 1 (sign-in and capture tools) is built; the rest waits for the owner's capture.

Owner decisions (5 Dec 2026, also in `docs/08` → Decided #26):

- The machine is a **Samsung WD10T654DBH/S1** washer-dryer, connected to the owner's **SmartThings** account (the owner sees it running in the SmartThings phone app).
- Each day the machine ran gets a **yellow box on the existing Misc calendar**, the same calendar as the vacuum runs.
- A **"Washing done" push notification for everyone** when a cycle finishes.
- The owner will do the one-time SmartThings developer setup (§2).

## 1. What SmartThings gives us

SmartThings' cloud REST API (`https://api.smartthings.com/v1`) reports the same state the phone app shows. Each attribute in `GET /devices/{id}/status` comes as `{ value, timestamp }`. The timestamp is when the value last changed, so the start and end times are exact even with polling every 2 minutes.

Expected on this model (**to confirm with the capture**, §3 step 1; Samsung capabilities differ by model and firmware):

| Capability · attribute | What it is | Use |
|---|---|---|
| `washerOperatingState.machineState` | `run`, `pause`, `stop` | run detection |
| `washerOperatingState.washerJobState` | `none`, `weightSensing`, `wash`, `rinse`, `spin`, `drying`, `cooling`, `wrinklePrevent`, `finish`… | the stage now; "dried" flag |
| `washerOperatingState.completionTime` | ISO time it expects to finish | "done at 11:05" |
| `samsungce.washerCycle.washerCycle` | course code, e.g. `Table_00_Course_5B` | the cycle's name (lookup table, §4) |
| `powerConsumptionReport.powerConsumption` | `energy` (cumulative Wh), `deltaEnergy`, `power` (W) | kWh per cycle |
| `switch.switch` | on/off | not used |

**Device history** (`GET /history/devices?locationId=…&deviceId=…`, what the app's activity list uses, about 7 days): if the capture shows it answers for our token, it fills in cycles the Pi missed while it was down (§4 Missed cycles). Optional, not relied on.

## 2. Signing in (one-time, owner)

Owner steps: `docs/06` § 5i. Since the end of 2024, new SmartThings personal access tokens expire after 24 hours, so a token in `.env` doesn't last. The dashboard uses a private **OAuth-In app** ("API Access" app since CLI 3.0, created with `smartthings smartapps:create`, read-only scopes `r:devices:*` `r:locations:*`) and the authorization code flow once:

- `smartthings-token.js --link` saves a random `state` next to the tokens file and prints `https://api.smartthings.com/oauth/authorize?client_id=…&response_type=code&redirect_uri=…&scope=r:devices:*%20r:locations:*&state=…`.
- SmartThings sends the browser to `SMARTTHINGS_REDIRECT_URI` (`https://home.deyan.uk/smartthings/callback`), on our own domain behind Cloudflare Access, so the code never goes to a third party. The web app's page on that route only shows the address to copy; the API's request log hides `code` and `state` values (`urlForLog`).
- `smartthings-token.js '<address>'` checks the `state`, then exchanges the code at `POST https://api.smartthings.com/oauth/token` (client id and secret in the Basic auth header, `client_id` in the form as well: SmartThings answers `invalid_grant` when they're only in the form).

**Tokens** (`apps/collector/src/sources/smartthings/auth.ts`): the access token lasts about 24 h. Refresh tokens are **single-use**: each refresh returns a new pair and the old refresh token stops working; an unused one expires after about 29 days. So they can't live in `.env` as Nest's does: they're in `SMARTTHINGS_TOKEN_FILE` (`$DATA_DIR/smartthings/tokens.json` on the Pi, mode 600, written atomically before the new access token is used). That folder is the collector's only writable mount. The file is read on every call, never cached, so the capture tool and the collector can both refresh safely; if a refresh is refused because the other one refreshed first, the newer pair in the file is used. The tokens file isn't in the database, so it never goes into the Google Drive backup. A refused refresh (the Pi was off for about a month, or access was removed in the Samsung account) opens a `smartthings_auth` alert event (collector, step 2). Fix: sign in again.

## 3. Build order (M14)

1. **Sign-in and capture tools** (built 5 Dec 2026). `smartthings-token.js` (`--link`, then the address), `smartthings-capture.js` (device list + the washer's status + its history, or why history failed; `--watch <min>` writes the full status, then one line per change every 30 s, for recording a whole wash), redaction in `sources/smartthings/capture.ts` (UUIDs mapped consistently under every key, typed names replaced wherever they appear, plus the shared redactor), the `/smartthings/callback` page, the compose mount, `.env.example`, `docs/06` § 5i. **Then stop:** the owner signs in and sends `washer.json` and a `--watch` of one whole wash. Make up the fixture values in the capture's shape (public repo).
2. **Collector** `smartthings` from the capture (§4), with parser and run-detection tests.
3. **Calendar and status** on the Misc page (§5).
4. **Notification** rule `laundry_done` (§6). Check it on two phones.
5. **Optional:** history backfill, if the capture shows the endpoint works.

## 4. Collector (`apps/collector/src/sources/smartthings/`)

Registry entry (`config/sources.yaml`):

```yaml
  smartthings: # Samsung SmartThings cloud API; one-time sign-in (docs/12 §2)
    name: Washing machine
    description: Washer-dryer cycles (Samsung SmartThings)
    kind: api
    poll: 2m
    expected_delay: 0s
```

Env: `SMARTTHINGS_CLIENT_ID`, `SMARTTHINGS_CLIENT_SECRET`, optional `SMARTTHINGS_DEVICE_ID` (otherwise the first device whose type is a washer).

Each poll: refresh the token if needed, `GET /devices/{id}/status`, parse it strictly (an unknown shape or missing field fails the run with the field's name, never the values).

**Series, entity `washing_machine`:**

- Stamped with the poll time, so the source shows Live while SmartThings answers:
  - `state` (value type `state`, unit `code`): 0 stopped, 1 running, 2 paused.
  - `remaining_minutes` (min, gauge), only while running.
- One row per finished cycle, **stamped at the cycle's start** (like the vacuum's runs):
  - `cycle_minutes` (min, gauge): start to end, pauses included.
  - `cycle_energy` (kWh, gauge): the `energy` difference between end and start. Left out if the model doesn't report energy.
  - `cycle_course` (value type `state`, unit `code`): the course code as a number (`Course_5B` → 0x5B = 91). `laundryCycle()` in `packages/shared/src/laundry.ts` names it ("Cotton", "Eco 40-60", "Quick 15'"…; "Cycle 5B" when unknown). The table is filled from the capture and Samsung's course list for this model.
  - `cycle_dried` (value type `state`, 0/1): a `drying` stage was seen during the cycle.

**Run detection** (pure function, tested; state kept in memory):

- A cycle starts when `machineState` becomes `run` (start = that attribute's timestamp) and ends when it becomes `stop` (end = its timestamp). `pause` → `run` is the same cycle.
- Cycles under 5 minutes are false starts and are left out.
- **Restart mid-cycle:** on the first poll after a restart, a machine already running is picked up with the start time from `machineState`'s timestamp, so nothing is lost. The start energy is then unknown, so `cycle_energy` is left out for that cycle.
- **Missed cycles** (the Pi was down for a whole cycle): without the history endpoint, the latest `stop` timestamp alone can't tell when it started, so the cycle isn't recorded. With history (step 5), cycles from the last 7 days are rebuilt from its run/stop events.
- Writes upsert on `(series_id, ts)` as everywhere, so re-detecting a cycle never duplicates it.

## 5. Misc page

- **Calendar:** the vacuum's month calendar becomes the house calendar, in its own panel ("Calendar") below the Vacuum panel. It shows when either `roborock` or `smartthings` is in the registry.
  - A day with at least one wash gets a **yellow box**: the day square filled in `--laundry` (light and dark values checked with the dataviz palette validator; the day number stays readable on it). The floor dots stay on top.
  - Yellow sits close to the first floor's amber, but box vs dot keeps them apart. The validator check covers both themes.
  - Legend: "Washing" with a yellow square, next to the floors.
  - Data: daily sums of `cycle_minutes` (`bucket=1d`, `agg=sum`, London days) through the existing `/api/readings`. No API change.
  - Tapping a day lists vacuum runs and washes together, by start time: "09:14 · Cotton · 1 h 52 m · 0.9 kWh · dried". It opens on the latest day with anything on it.
- **Washing machine status**, a small panel next to Vacuum: "Running · Rinse · done at 11:05", "Paused", or "Idle · last run Tue 09:14", with "Checked N min ago" (freshness badge from the registry, rule 1). Helpers in `apps/web/src/model/laundry.ts` (tested).
- No Overview tile unless the owner asks.

## 6. Notification

Rule in `config/alerts.yaml`:

```yaml
  - id: laundry_done # raised by the smartthings collector when a cycle ends (docs/12 §6)
    group: devices
    name: Washing done
    description: When the washing machine finishes a cycle
    type: event
    level: warning
    resolvedNotice: false
    link: /misc
    defaults: { audience: all, minLevel: warning }
```

- Raised by the collector when a cycle ends (≥ 5 min). The same reminder pattern as the reports: the previous `laundry_done` event is closed without a push, then a new one opens with `data.reminder: true`, so it stays off the Overview's alerts strip. It's also closed when the next cycle starts.
- Title "Washing done", or "Washing and drying done" when `cycle_dried`. Body: "Cotton · 1 h 52 m · 0.9 kWh" (parts left out when unknown).
- It arrives within about 2 minutes of the end (the poll interval).

## 7. Tests

- Parser: the recorded status (`__fixtures__/status-running.json`, `status-stopped.json`, invented values in the captured shape), a status missing `washerOperatingState` (fails with the field's name).
- Run detection: start → finish; pause and resume; restart mid-cycle; a 3-minute false start; a stop seen with no start; energy left out when the start energy is unknown.
- Tokens: refresh writes the new refresh token before using the access token; refused refresh → one `smartthings_auth` event, resolved on the next success; no token or secret in logs.
- `laundryCycle()`: known codes, unknown code, bad string.
- Web: `laundryByDay()`, merged day list, status text.

## 8. Done when

- A real wash shows as a yellow box on the right day, with the right start time, length and cycle name when tapped.
- Everyone's phone gets "Washing done" within about 3 minutes of the end, and switching the rule off in My alerts stops it.
- Restarting the collector mid-wash still records that wash once.
- The System page shows the source Live, and Late when SmartThings stops answering.

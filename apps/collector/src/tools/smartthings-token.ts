/**
 * The one-time SmartThings sign-in (docs/12-washing-machine.md §2). Uses SMARTTHINGS_CLIENT_ID,
 * SMARTTHINGS_CLIENT_SECRET and SMARTTHINGS_REDIRECT_URI from .env. On the Pi:
 *   docker compose exec collector node dist/tools/smartthings-token.js --link
 * Open the link it prints, allow access, then within a few minutes paste the whole address you
 * land on (keep the single quotes):
 *   docker compose exec collector node dist/tools/smartthings-token.js 'https://…/smartthings/callback?code=…'
 * The tokens go in SMARTTHINGS_TOKEN_FILE; nothing secret is printed.
 */
import { loadCollectorEnv } from '../env.js';
import { describeError } from '../errors.js';
import { fetchDeviceList, isWasher, parseDevices, pickWasher } from '../sources/smartthings/api.js';
import {
  authorizeUrl,
  clearPendingState,
  clientFromEnv,
  codeFromRedirect,
  exchangeAuthorizationCode,
  newState,
  readPendingState,
  savePendingState,
  tokenFileFromEnv,
  writeTokens,
} from '../sources/smartthings/auth.js';

const env = loadCollectorEnv(process.env);
const arg = process.argv[2] ?? '';

try {
  const client = clientFromEnv(env);
  const file = tokenFileFromEnv(env);

  if (arg === '--link' || arg === '') {
    const state = newState();
    await savePendingState(file, state);
    console.log('Open this link in a browser, sign in to Samsung and allow access:\n');
    console.log(authorizeUrl(client, state));
    console.log(
      "\nThen copy the whole address you land on and run (within a few minutes, keep the quotes):\n  docker compose exec collector node dist/tools/smartthings-token.js '<address>'",
    );
  } else {
    const code = codeFromRedirect(arg, await readPendingState(file));
    const signal = AbortSignal.timeout(30_000);
    const tokens = await exchangeAuthorizationCode(client, code, signal);
    await writeTokens(file, tokens);
    await clearPendingState(file);
    console.log(`Signed in. Tokens saved in ${file}.`);

    const devices = parseDevices(await fetchDeviceList(tokens.accessToken, signal));
    console.log(`\n${devices.length} device(s) on the account:`);
    for (const d of devices) {
      const kind = isWasher(d) ? '  ← washer' : '';
      console.log(`  ${d.label ?? d.name ?? '(no name)'} · ${d.deviceId}${kind}`);
    }
    const washer = pickWasher(devices, env.SMARTTHINGS_DEVICE_ID);
    console.log(
      washer
        ? `\nThe dashboard will use: ${washer.label ?? washer.name ?? washer.deviceId}`
        : env.SMARTTHINGS_DEVICE_ID
          ? '\nSMARTTHINGS_DEVICE_ID matches none of these: fix it in .env.'
          : '\nNo washer found: put the right device id in .env as SMARTTHINGS_DEVICE_ID.',
    );
  }
} catch (err) {
  console.error(describeError(err));
  process.exitCode = 1;
}

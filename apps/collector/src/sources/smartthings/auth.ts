/**
 * SmartThings sign-in (docs/12-washing-machine.md §2): a private "OAuth-In" app, the
 * authorization code flow once, then rotating refresh tokens kept in a file.
 *
 * - Access tokens last about 24 h. Refresh tokens are single-use: every refresh returns a new
 *   one and the old one stops working, and an unused one expires after about 29 days. So the
 *   pair can't live in .env (as Nest's does): it's in SMARTTHINGS_TOKEN_FILE ($DATA_DIR/smartthings
 *   on the Pi, the collector's only writable mount), written before the new access token is used.
 * - The file is read on every call, never cached in memory, so the capture tool and the
 *   collector can both refresh without one holding a refresh token the other has used up.
 * - Client id and secret go in the Basic auth header (SmartThings answers invalid_grant to a
 *   refresh with them only in the form), with client_id in the form too, as its docs show.
 * Tokens, the secret and codes are never logged or put in error messages.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { requireSetting, type CollectorEnv } from '../../env.js';
import { USER_AGENT } from '../../http.js';

export const AUTHORIZE_URL = 'https://api.smartthings.com/oauth/authorize';
export const TOKEN_URL = 'https://api.smartthings.com/oauth/token';
/** Read only: the dashboard never controls a device. The OAuth app must allow both. */
export const SCOPES = ['r:devices:*', 'r:locations:*'] as const;
/** Refresh this long before the access token expires, so a poll never uses one mid-expiry. */
const EARLY_REFRESH_MS = 10 * 60_000;

export interface SmartThingsClient {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function clientFromEnv(env: CollectorEnv): SmartThingsClient {
  return {
    clientId: requireSetting(env.SMARTTHINGS_CLIENT_ID, 'SMARTTHINGS_CLIENT_ID'),
    clientSecret: requireSetting(env.SMARTTHINGS_CLIENT_SECRET, 'SMARTTHINGS_CLIENT_SECRET'),
    redirectUri: requireSetting(env.SMARTTHINGS_REDIRECT_URI, 'SMARTTHINGS_REDIRECT_URI'),
  };
}

export function tokenFileFromEnv(env: CollectorEnv): string {
  return requireSetting(env.SMARTTHINGS_TOKEN_FILE, 'SMARTTHINGS_TOKEN_FILE');
}

/** Signed out, or SmartThings refused the sign-in: needs the owner (docs/12 §2), not a retry. */
export class SmartThingsAuthError extends Error {
  override name = 'SmartThingsAuthError';
}

const SIGN_IN_AGAIN = 'Sign in again: docs/06 § 5i step 3.';

const StoredTokensSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** Unix ms when the access token expires. */
  expiresAt: z.number(),
  installedAppId: z.string().optional(),
});
export type StoredTokens = z.infer<typeof StoredTokensSchema>;

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  installed_app_id: z.string().optional(),
});
const ErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() });

// --- The tokens file ---------------------------------------------------------------------

function fileError(err: unknown, file: string, action: string): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EROFS') {
    return new Error(
      `Can't ${action} ${file} (${code}). On the Pi: sudo install -d -o 1000 -g 1000 -m 700 "$DATA_DIR/smartthings", then docker compose up -d collector.`,
    );
  }
  return new Error(`Can't ${action} ${file} (${code ?? String(err)})`);
}

/** The stored tokens, or null when nobody has signed in yet. */
export async function readTokens(file: string): Promise<StoredTokens | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw fileError(err, file, 'read');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SmartThingsAuthError(`${file} is not valid JSON. ${SIGN_IN_AGAIN}`);
  }
  const parsed = StoredTokensSchema.safeParse(json);
  if (!parsed.success) {
    throw new SmartThingsAuthError(`${file} doesn't hold SmartThings tokens. ${SIGN_IN_AGAIN}`);
  }
  return parsed.data;
}

/** Atomic (temp file + rename in the same folder), mode 600. */
async function writePrivate(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw fileError(err, file, 'write');
  }
}

export async function writeTokens(file: string, tokens: StoredTokens): Promise<void> {
  await writePrivate(file, `${JSON.stringify(tokens, null, 2)}\n`);
}

// --- Sign-in link and the address SmartThings sends back -------------------------------------

/** Where `--link` keeps its `state` until the address comes back (next to the tokens). */
export function pendingStateFile(tokenFile: string): string {
  return join(dirname(tokenFile), 'pending-state');
}

export function newState(): string {
  return randomBytes(16).toString('hex');
}

export async function savePendingState(tokenFile: string, state: string): Promise<void> {
  await writePrivate(pendingStateFile(tokenFile), state);
}

/** The state `--link` saved, or null when there's none. */
export async function readPendingState(tokenFile: string): Promise<string | null> {
  try {
    return (await readFile(pendingStateFile(tokenFile), 'utf8')).trim() || null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw fileError(err, pendingStateFile(tokenFile), 'read');
  }
}

export async function clearPendingState(tokenFile: string): Promise<void> {
  await rm(pendingStateFile(tokenFile), { force: true });
}

export function authorizeUrl(
  client: Pick<SmartThingsClient, 'clientId' | 'redirectUri'>,
  state: string,
): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', client.redirectUri);
  url.searchParams.set('scope', SCOPES.join(' '));
  url.searchParams.set('state', state);
  // URLSearchParams writes spaces as "+"; SmartThings documents %20.
  return url.toString().replace(/\+/g, '%20');
}

/**
 * The code from the whole address SmartThings redirected to. Checks `state` against the one
 * `--link` saved (a mismatch means the address came from another sign-in).
 */
export function codeFromRedirect(input: string, expectedState: string | null): string {
  const text = input.trim();
  if (!/^https?:\/\//.test(text)) {
    throw new Error(
      'Paste the whole address you landed on after allowing access (it starts with https:// and contains ?code=…)',
    );
  }
  const params = new URL(text).searchParams;
  const error = params.get('error');
  if (error) {
    const why = params.get('error_description') ?? error;
    throw new SmartThingsAuthError(`SmartThings didn't sign in: ${why}. Run --link and try again.`);
  }
  const code = params.get('code');
  if (!code) throw new Error('That address has no ?code= in it: copy the whole address bar');
  if (expectedState === null) {
    throw new Error('No sign-in in progress: run the tool with --link first, then use that link');
  }
  if (params.get('state') !== expectedState) {
    throw new Error(
      "That address is from a different sign-in link (state doesn't match): use the link the last --link printed",
    );
  }
  return code;
}

// --- Token endpoint ------------------------------------------------------------------------

async function postToken(
  client: Pick<SmartThingsClient, 'clientId' | 'clientSecret'>,
  form: Record<string, string>,
  signal: AbortSignal,
  now: number,
): Promise<{ ok: true; tokens: StoredTokens } | { ok: false; status: number; reason: string }> {
  const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    signal,
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': USER_AGENT,
    },
    body: new URLSearchParams({ ...form, client_id: client.clientId }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = ErrorSchema.safeParse(body);
    // error_description can echo the token ("Invalid refresh token: …"): only the error code.
    return {
      ok: false,
      status: res.status,
      reason: err.success ? err.data.error : `HTTP ${res.status}`,
    };
  }
  const token = TokenResponseSchema.safeParse(body);
  if (!token.success) {
    throw new Error(
      'SmartThings sent a token response without access_token, refresh_token or expires_in',
    );
  }
  return {
    ok: true,
    tokens: {
      accessToken: token.data.access_token,
      refreshToken: token.data.refresh_token,
      expiresAt: now + token.data.expires_in * 1000,
      ...(token.data.installed_app_id ? { installedAppId: token.data.installed_app_id } : {}),
    },
  };
}

/** The one-time step: authorization code → tokens. Codes work once, for a few minutes. */
export async function exchangeAuthorizationCode(
  client: SmartThingsClient,
  code: string,
  signal: AbortSignal,
  now = Date.now(),
): Promise<StoredTokens> {
  const result = await postToken(
    client,
    { grant_type: 'authorization_code', code, redirect_uri: client.redirectUri },
    signal,
    now,
  );
  if (!result.ok) {
    throw new SmartThingsAuthError(
      `SmartThings refused the code (${result.reason}). Codes work once and only for a few minutes, and SMARTTHINGS_REDIRECT_URI must match the app's redirect URI exactly: run --link again and paste the new address straight away.`,
    );
  }
  return result.tokens;
}

/**
 * A valid access token. Refreshes when it's within 10 minutes of expiring, writing the new pair
 * to the file before returning. If SmartThings refuses the refresh token because another process
 * (the capture tool) refreshed first, the file has the newer pair: use that.
 */
export async function getAccessToken(
  client: SmartThingsClient,
  file: string,
  signal: AbortSignal,
  now = Date.now(),
): Promise<string> {
  const stored = await readTokens(file);
  if (!stored) {
    throw new SmartThingsAuthError(
      `Not signed in to SmartThings yet (no ${file}). Sign in: docs/06 § 5i step 3.`,
    );
  }
  if (stored.expiresAt - EARLY_REFRESH_MS > now) return stored.accessToken;

  const result = await postToken(
    client,
    { grant_type: 'refresh_token', refresh_token: stored.refreshToken },
    signal,
    now,
  );
  if (result.ok) {
    const tokens: StoredTokens = {
      ...(stored.installedAppId ? { installedAppId: stored.installedAppId } : {}),
      ...result.tokens,
    };
    await writeTokens(file, tokens);
    return tokens.accessToken;
  }
  if (result.status === 400 || result.status === 401) {
    const latest = await readTokens(file);
    if (latest && latest.refreshToken !== stored.refreshToken && latest.expiresAt > now) {
      return latest.accessToken;
    }
    throw new SmartThingsAuthError(
      `SmartThings refused the refresh token (${result.reason}): unused for more than about 29 days, or access was removed in the Samsung account. ${SIGN_IN_AGAIN}`,
    );
  }
  throw new Error(`SmartThings token endpoint answered ${result.reason}`);
}

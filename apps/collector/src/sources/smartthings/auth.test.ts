import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authorizeUrl,
  codeFromRedirect,
  exchangeAuthorizationCode,
  getAccessToken,
  readPendingState,
  readTokens,
  savePendingState,
  SmartThingsAuthError,
  writeTokens,
  type StoredTokens,
} from './auth.js';

const client = {
  clientId: 'client-id-x1',
  clientSecret: 'client-secret-x2',
  redirectUri: 'https://home.example/smartthings/callback',
};
const signal = new AbortController().signal;
const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const HOUR = 3600_000;

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'st-auth-'));
  file = join(dir, 'tokens.json');
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const stored = (over: Partial<StoredTokens> = {}): StoredTokens => ({
  accessToken: 'access-old',
  refreshToken: 'refresh-old-x3',
  expiresAt: 24 * HOUR,
  installedAppId: 'app-1',
  ...over,
});

describe('sign-in link and redirect', () => {
  it('builds the documented authorize URL with read-only scopes separated by %20', () => {
    const url = authorizeUrl(client, 'abc');
    expect(url).toBe(
      'https://api.smartthings.com/oauth/authorize?client_id=client-id-x1&response_type=code' +
        '&redirect_uri=https%3A%2F%2Fhome.example%2Fsmartthings%2Fcallback' +
        '&scope=r%3Adevices%3A*%20r%3Alocations%3A*&state=abc',
    );
  });

  it('takes the code from the address when the state matches', () => {
    const address = `${client.redirectUri}?code=c0de&state=s1`;
    expect(codeFromRedirect(address, 's1')).toBe('c0de');
    expect(() => codeFromRedirect(address, 's2')).toThrow(/different sign-in link/);
    expect(() => codeFromRedirect(address, null)).toThrow(/--link first/);
    expect(() => codeFromRedirect(`${client.redirectUri}?state=s1`, 's1')).toThrow(/no \?code=/);
    expect(() => codeFromRedirect('c0de', 's1')).toThrow(/whole address/);
  });

  it('reports a refusal sent back in the address', () => {
    expect(() =>
      codeFromRedirect(`${client.redirectUri}?error=access_denied&state=s1`, 's1'),
    ).toThrow(SmartThingsAuthError);
  });

  it('keeps the pending state next to the tokens file, private', async () => {
    expect(await readPendingState(file)).toBeNull();
    await savePendingState(file, 's1');
    expect(await readPendingState(file)).toBe('s1');
    expect(statSync(join(dir, 'pending-state')).mode & 0o777).toBe(0o600);
  });
});

describe('exchangeAuthorizationCode', () => {
  it('posts the code with Basic auth and client_id, and keeps the expiry and app id', async () => {
    const fetch = vi.fn(() =>
      reply(200, {
        access_token: 'a1',
        refresh_token: 'r1',
        expires_in: 86399,
        token_type: 'bearer',
        installed_app_id: 'app-1',
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const tokens = await exchangeAuthorizationCode(client, 'c0de', signal, 1000);
    expect(tokens).toEqual({
      accessToken: 'a1',
      refreshToken: 'r1',
      expiresAt: 1000 + 86399_000,
      installedAppId: 'app-1',
    });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.smartthings.com/oauth/token');
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${Buffer.from('client-id-x1:client-secret-x2').toString('base64')}`,
    );
    const body = init.body as URLSearchParams;
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      code: 'c0de',
      redirect_uri: client.redirectUri,
      client_id: 'client-id-x1',
    });
  });

  it('names the reason for a refused code, never the code or secret', async () => {
    vi.stubGlobal('fetch', () => reply(400, { error: 'invalid_grant' }));
    const err = await exchangeAuthorizationCode(client, 'c0de-x4', signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmartThingsAuthError);
    expect((err as Error).message).toMatch(/invalid_grant/);
    expect((err as Error).message).not.toMatch(/c0de-x4|client-secret-x2/);
  });
});

describe('getAccessToken', () => {
  it('says to sign in when there is no tokens file', async () => {
    await expect(getAccessToken(client, file, signal)).rejects.toThrow(/Not signed in/);
  });

  it('uses the stored token until 10 minutes before it expires, without calling SmartThings', async () => {
    await writeTokens(file, stored());
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await getAccessToken(client, file, signal, 23 * HOUR)).toBe('access-old');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refreshes near expiry and writes the new pair (mode 600) before returning', async () => {
    await writeTokens(file, stored());
    const fetch = vi.fn(() =>
      reply(200, { access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 86399 }),
    );
    vi.stubGlobal('fetch', fetch);
    const now = 24 * HOUR - 5 * 60_000;
    expect(await getAccessToken(client, file, signal, now)).toBe('access-new');
    const body = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1]
      .body as URLSearchParams;
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-old-x3',
      client_id: 'client-id-x1',
    });
    expect(await readTokens(file)).toEqual({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAt: now + 86399_000,
      installedAppId: 'app-1',
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('uses the newer pair from the file when another process refreshed first', async () => {
    await writeTokens(file, stored());
    vi.stubGlobal('fetch', async () => {
      // The capture tool refreshed between our read and our refresh.
      await writeTokens(
        file,
        stored({
          accessToken: 'access-other',
          refreshToken: 'refresh-other',
          expiresAt: 48 * HOUR,
        }),
      );
      return reply(401, {
        error: 'invalid_grant',
        error_description: 'Invalid refresh token: refresh-old-x3',
      });
    });
    expect(await getAccessToken(client, file, signal, 24 * HOUR)).toBe('access-other');
  });

  it('reports a refused refresh token as a sign-in error, without the token', async () => {
    await writeTokens(file, stored());
    vi.stubGlobal('fetch', () =>
      reply(401, {
        error: 'invalid_grant',
        error_description: 'Invalid refresh token: refresh-old-x3',
      }),
    );
    const err = await getAccessToken(client, file, signal, 24 * HOUR).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmartThingsAuthError);
    expect((err as Error).message).toMatch(/invalid_grant.*docs\/06 § 5i/);
    expect((err as Error).message).not.toMatch(/refresh-old-x3|client-secret-x2/);
  });

  it('treats a server error as retryable, not a sign-in problem', async () => {
    await writeTokens(file, stored());
    vi.stubGlobal('fetch', () => reply(503, {}));
    const err = await getAccessToken(client, file, signal, 24 * HOUR).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(SmartThingsAuthError);
    expect((err as Error).message).toMatch(/HTTP 503/);
  });

  it('rejects a damaged tokens file with the fix', async () => {
    writeFileSync(file, '{"accessToken": 1}');
    await expect(getAccessToken(client, file, signal)).rejects.toThrow(/Sign in again/);
    expect(readFileSync(file, 'utf8')).toBe('{"accessToken": 1}');
  });
});

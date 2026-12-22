import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import { asFetch, waitFor } from '../../../../test/test-utils';
import { ConfigService } from '../../configuration/config-service';
import {
  googleAiUltraCatalogProvider,
  googleAiUltraCooldownMs,
  googleAiUltraOAuth,
} from '../google-ai-ultra';
import { OAuthAuthManager } from '../oauth-auth-manager';
import { OAuthLoginSessionManager } from '../oauth-login-session';
import { isKnownOAuthProviderId, listOAuthProviders } from '../oauth-providers';

const ID = 'google-ai-ultra';
const ENV = {
  PLEXUS_GOOGLE_AI_ULTRA_CLIENT_ID: 'plexus-client-id',
  PLEXUS_GOOGLE_AI_ULTRA_CLIENT_SECRET: 'plexus-client-secret',
};
const QUOTA_SCOPE = 'https://www.googleapis.com/auth/generative-language.peruserquota';
const saved = Object.fromEntries(Object.keys(ENV).map((name) => [name, process.env[name]]));

function configureClient(configured: boolean) {
  for (const [name, value] of Object.entries(ENV)) {
    if (configured) process.env[name] = value;
    else delete process.env[name];
  }
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const proofClaims = (init: RequestInit | undefined) =>
  JSON.parse(
    Buffer.from(new Headers(init?.headers).get('dpop')!.split('.')[1]!, 'base64url').toString()
  );

beforeEach(() => configureClient(true));
afterEach(() => {
  OAuthAuthManager.resetForTesting();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('Google AI Ultra availability', () => {
  const listed = () => listOAuthProviders().some((provider) => provider.id === ID);

  it('is offered only when both client variables are set', () => {
    expect(listed()).toBe(true);
    delete process.env.PLEXUS_GOOGLE_AI_ULTRA_CLIENT_SECRET;
    expect(listed()).toBe(false);
  });

  it('stays a valid provider ID, and explains itself, without a client', async () => {
    configureClient(false);
    expect(isKnownOAuthProviderId(ID)).toBe(true);
    const credential = { type: 'oauth' as const, access: 'a', refresh: 'r', expires: 0 };
    await expect(googleAiUltraOAuth.toAuth(credential)).rejects.toThrow(/client not configured/);
  });

  it('contributes the plan models to the catalog', () => {
    const models = googleAiUltraCatalogProvider().getModels();
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((model) => model.api === 'google-interactions')).toBe(true);
  });
});

describe('Google AI Ultra sign-in', () => {
  it('signs in from a pasted URL, keeps the terms link, and stores the key', async () => {
    const stored = mock(async (..._args: any[]) => undefined);
    spyOn(ConfigService, 'getInstance').mockReturnValue({
      getAllOAuthProviders: async () => [],
      getOAuthCredentials: async () => null,
      setOAuthCredentials: stored,
    } as any);

    let nonce = '';
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async () =>
        Response.json({
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          expires_in: 3600,
          scope: `openid ${QUOTA_SCOPE}`,
          id_token: `h.${encode({
            iss: 'https://accounts.google.com',
            aud: ENV.PLEXUS_GOOGLE_AI_ULTRA_CLIENT_ID,
            nonce,
            exp: Math.floor(Date.now() / 1000) + 3600,
          })}.s`,
        })
      )
    );

    const sessions = new OAuthLoginSessionManager();
    const { id } = await sessions.createSession(ID, 'me');
    await waitFor(() => expect(sessions.getSession(id)?.status).toBe('awaiting_manual_code'));

    const session = sessions.getSession(id)!;
    const authUrl = new URL(session.authInfo!.url);
    expect(authUrl.searchParams.get('client_id')).toBe(ENV.PLEXUS_GOOGLE_AI_ULTRA_CLIENT_ID);
    expect(session.notices).toHaveLength(1);
    expect(session.notices[0]!.links[0]!.url).toContain('unpaid-services');

    nonce = authUrl.searchParams.get('nonce')!;
    const pasted = new URL(authUrl.searchParams.get('redirect_uri')!);
    pasted.searchParams.set('code', 'code-1');
    pasted.searchParams.set('state', authUrl.searchParams.get('state')!);
    await sessions.submitManualCode(id, pasted.toString());
    await waitFor(() => expect(sessions.getSession(id)?.status).toBe('success'));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [provider, account, credential] = stored.mock.calls[0]!;
    expect([provider, account]).toEqual([ID, 'me']);
    expect(credential.providerData.dpopKey).toMatchObject({ kty: 'EC', crv: 'P-256' });
  });

  it('refreshes after a restart with the stored key, retrying once for a nonce', async () => {
    const { privateKey } = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign']
    );
    const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', privateKey);
    const dpopKey = { kty, crv, x, y, d };
    const stored = mock(async (..._args: any[]) => undefined);
    spyOn(ConfigService, 'getInstance').mockReturnValue({
      getAllOAuthProviders: async () => [{ providerType: ID, accountId: 'me' }],
      getOAuthCredentials: async () => ({
        accessToken: 'old',
        refreshToken: 'refresh-1',
        // Inside Google's 5 minute window, outside the default 1 minute one.
        expiresAt: Date.now() + 3 * 60 * 1000,
        providerData: { dpopKey },
      }),
      setOAuthCredentials: stored,
    } as any);

    const proofs: any[] = [];
    spyOn(globalThis, 'fetch').mockImplementation(
      asFetch(async (_url: any, init?: RequestInit) => {
        proofs.push(proofClaims(init));
        return proofs.length === 1
          ? Response.json(
              { error: 'use_dpop_nonce' },
              { status: 400, headers: { 'dpop-nonce': 'nonce-1' } }
            )
          : Response.json({ access_token: 'new', expires_in: 3600 });
      })
    );

    const manager = OAuthAuthManager.getInstance();
    await manager.initialize();
    expect(await manager.getApiKey(ID, 'me')).toBe('new');
    expect(proofs.map((proof) => proof.nonce)).toEqual([undefined, 'nonce-1']);
    expect(stored.mock.calls[0]![2].providerData).toEqual({ dpopKey, dpopNonce: 'nonce-1' });
  });

  it('points to the admin UI when the 7-day sign-in has ended', async () => {
    const credential = { type: 'oauth' as const, access: 'a', refresh: 'r', expires: 0 };
    // No DPoP key: pi-ai reports this the same way as an expired grant.
    await expect(
      googleAiUltraOAuth.refresh(credential, new AbortController().signal)
    ).rejects.toThrow(/Sign in again from the provider in the Plexus admin UI/);
  });
});

describe('Google AI Ultra cooldowns', () => {
  const cooldown = (message: string, retryAfter?: string) =>
    googleAiUltraCooldownMs(
      new Headers(retryAfter ? { 'retry-after': retryAfter } : {}),
      JSON.stringify({ error: { code: 429, message, status: 'RESOURCE_EXHAUSTED' } }),
      'gemini-4-neon'
    );
  const MONTHLY = 'You have reached your monthly Google AI Ultra allowance.';

  it('is short for a per-minute limit', () => {
    expect(cooldown('Too many requests per minute')).toBe(60_000);
    expect(cooldown('Too many requests per minute', '12')).toBe(12_000);
  });

  it('is long for the monthly allowance, ignoring the short default Retry-After', () => {
    expect(cooldown(MONTHLY, '30')).toBe(3_600_000);
    expect(cooldown(MONTHLY, '86400')).toBe(86_400_000);
  });
});

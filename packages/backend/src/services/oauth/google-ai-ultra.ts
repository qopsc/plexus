/**
 * Google AI Ultra plan sign-in, on Plexus's own Google OAuth client.
 *
 * Google approves each app's client separately and does not let apps share one,
 * so neither pi-ai nor Plexus ships a client. The operator registers one with
 * Google and sets it through the environment; until then the provider is not
 * offered. Never fall back to another app's client here.
 */

import type { OAuthAuth, Provider } from '@earendil-works/pi-ai';
import { classifyGoogleInteractionsError } from '@earendil-works/pi-ai/api/google-interactions-errors';
import {
  type GoogleAiUltraClient,
  googleAiUltraProvider,
} from '@earendil-works/pi-ai/providers/google-ai-ultra';

export const GOOGLE_AI_ULTRA_PROVIDER_ID = 'google-ai-ultra';

const CLIENT_ID_ENV = 'PLEXUS_GOOGLE_AI_ULTRA_CLIENT_ID';
const CLIENT_SECRET_ENV = 'PLEXUS_GOOGLE_AI_ULTRA_CLIENT_SECRET';

function readClient(): GoogleAiUltraClient | undefined {
  const clientId = process.env[CLIENT_ID_ENV]?.trim();
  const clientSecret = process.env[CLIENT_SECRET_ENV]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

export function isGoogleAiUltraConfigured(): boolean {
  return readClient() !== undefined;
}

function requireOAuth(): OAuthAuth {
  const client = readClient();
  if (!client) {
    throw new Error(
      `Google AI Ultra client not configured. Set ${CLIENT_ID_ENV} and ${CLIENT_SECRET_ENV} ` +
        `to a Google OAuth client that Google approved for this Plexus deployment.`
    );
  }
  return googleAiUltraProvider(client).auth.oauth!;
}

export const googleAiUltraOAuth: OAuthAuth = {
  name: 'Google AI Ultra plan',
  isSubscription: true,
  login: async (interaction) => requireOAuth().login(interaction),
  async refresh(credential, signal) {
    try {
      return await requireOAuth().refresh(credential, signal);
    } catch (error) {
      // pi-ai's text names a command of the Pi CLI.
      if (error instanceof Error && error.message.includes('Run /login')) {
        throw new Error(
          'Your Google AI Ultra plan sign-in is no longer valid. ' +
            'Sign in again from the provider in the Plexus admin UI.',
          { cause: error }
        );
      }
      throw error;
    }
  },
  async toAuth(credential) {
    const auth = await requireOAuth().toAuth(credential);
    // pi-ai returns only an Authorization header; Plexus dispatch wants the token.
    return { ...auth, apiKey: credential.access };
  },
};

/** The provider for the model catalog only: no sign-in goes through it. */
export function googleAiUltraCatalogProvider(): Provider {
  return googleAiUltraProvider({ clientId: '', clientSecret: '' }) as Provider;
}

const PER_MINUTE_COOLDOWN_MS = 60 * 1000;
const ALLOWANCE_COOLDOWN_MS = 60 * 60 * 1000;
// Google sends a short default Retry-After when it has no reset time.
const MIN_ALLOWANCE_RESET_MS = 5 * 60 * 1000;

/**
 * Cooldown for a 429. A per-minute limit clears quickly. A used-up monthly
 * allowance does not, and its Retry-After is only a reset time when it is long.
 */
export function googleAiUltraCooldownMs(headers: Headers, body: string, modelId: string): number {
  const retryAfterMs = Math.ceil(Number(headers.get('retry-after') ?? 0) * 1000) || 0;
  const { final } = classifyGoogleInteractionsError({ status: 429, headers, body, modelId });
  if (!final) return retryAfterMs > 0 ? retryAfterMs : PER_MINUTE_COOLDOWN_MS;
  return retryAfterMs >= MIN_ALLOWANCE_RESET_MS ? retryAfterMs : ALLOWANCE_COOLDOWN_MS;
}

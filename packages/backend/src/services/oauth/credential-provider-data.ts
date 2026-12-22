/**
 * Credential fields beyond access/refresh/expiry that a provider needs across
 * restarts. Only the fields listed here are persisted (encrypted, in
 * `oauth_credentials.provider_data`); anything else a login returns stays in
 * memory.
 */
const PERSISTED_CREDENTIAL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  // Google binds the refresh token to this key, so a refresh without it fails.
  'google-ai-ultra': ['dpopKey', 'dpopNonce'],
};

export function pickCredentialProviderData(
  provider: string,
  credentials: Readonly<Record<string, unknown>>
): Record<string, unknown> | undefined {
  const entries = (PERSISTED_CREDENTIAL_FIELDS[provider] ?? [])
    .filter((field) => credentials[field] !== undefined)
    .map((field) => [field, credentials[field]] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

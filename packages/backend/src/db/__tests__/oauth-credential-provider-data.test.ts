import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { creds, resetOAuthDatabase, rotated } from '../../../test/oauth-credential-test-utils';
import { rekeyMain } from '../../cli/rekey';
import { BackupService } from '../../services/configuration/backup-service';
import { ConfigService } from '../../services/configuration/config-service';
import { isEncrypted, resetEncryptionKeyCache } from '../../utils/encryption';
import { closeDatabase, getDatabase, getSchema } from '../client';
import type { ConfigRepository } from '../config-repository';
import { runEncryptionMigration } from '../encrypt-migration';

const PROVIDER = 'google-ai-ultra';
const providerData = {
  dpopKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'private-part' },
  dpopNonce: 'nonce-1',
};
const OLD_KEY = 'a'.repeat(64);
const NEW_KEY = 'c'.repeat(64);

function setKey(key: string | undefined) {
  if (key === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = key;
  resetEncryptionKeyCache();
}

async function storedProviderData(): Promise<string | null> {
  const rows = await getDatabase().select().from(getSchema().oauthCredentials);
  return rows[0]!.providerData;
}

describe('provider-specific OAuth credential data', () => {
  let repo: ConfigRepository;
  const originalKey = process.env.ENCRYPTION_KEY;
  const originalNewKey = process.env.NEW_ENCRYPTION_KEY;

  beforeEach(async () => {
    setKey(undefined);
    ConfigService.resetInstance();
    repo = await resetOAuthDatabase();
  });

  afterEach(async () => {
    // Encrypted rows would break later files that share this database.
    await repo.clearAllData();
    setKey(originalKey);
    if (originalNewKey === undefined) delete process.env.NEW_ENCRYPTION_KEY;
    else process.env.NEW_ENCRYPTION_KEY = originalNewKey;
    ConfigService.resetInstance();
    await closeDatabase();
  });

  it('round-trips on insert and refresh, encrypted at rest', async () => {
    setKey(OLD_KEY);
    await repo.setOAuthCredentials(PROVIDER, 'me', { ...creds, providerData });
    expect((await repo.getOAuthCredentials(PROVIDER, 'me'))?.providerData).toEqual(providerData);

    const next = { ...providerData, dpopNonce: 'nonce-2' };
    await repo.setOAuthCredentials(PROVIDER, 'me', { ...rotated, providerData: next });
    expect((await repo.getOAuthCredentials(PROVIDER, 'me'))?.providerData).toEqual(next);

    const stored = await storedProviderData();
    expect(isEncrypted(stored!)).toBe(true);
    expect(stored).not.toContain('private-part');
  });

  it('is absent for providers that store none', async () => {
    await repo.setOAuthCredentials('meta', 'me', creds);
    expect(await repo.getOAuthCredentials('meta', 'me')).not.toHaveProperty('providerData');
  });

  it('survives a config backup and restore', async () => {
    await repo.setOAuthCredentials(PROVIDER, 'me', { ...creds, providerData });
    const envelope = await new BackupService().exportConfigBackup();
    await repo.clearAllData();
    expect(await repo.getOAuthCredentials(PROVIDER, 'me')).toBeNull();

    await new BackupService().restoreConfigBackup(envelope);
    expect((await repo.getOAuthCredentials(PROVIDER, 'me'))?.providerData).toEqual(providerData);
  });

  it('is encrypted by the migration and survives a key change', async () => {
    await repo.setOAuthCredentials(PROVIDER, 'me', { ...creds, providerData });
    expect(isEncrypted((await storedProviderData())!)).toBe(false);

    setKey(OLD_KEY);
    await runEncryptionMigration();
    const before = await storedProviderData();
    expect(isEncrypted(before!)).toBe(true);

    process.env.NEW_ENCRYPTION_KEY = NEW_KEY;
    await rekeyMain();
    expect(await storedProviderData()).not.toBe(before);
    setKey(NEW_KEY);
    expect((await repo.getOAuthCredentials(PROVIDER, 'me'))?.providerData).toEqual(providerData);
  });
});

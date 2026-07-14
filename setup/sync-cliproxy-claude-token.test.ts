import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { buildClaudeAuth, decryptOneCliSecret } from './sync-cliproxy-claude-token.js';

function encrypt(value: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64')).join(':');
}

describe('CLIProxyAPI Claude credential sync', () => {
  it('decrypts OneCLI AES-256-GCM secret storage', () => {
    const key = crypto.randomBytes(32);
    const token = `sk-ant-oat01-${'x'.repeat(120)}`;

    expect(decryptOneCliSecret(encrypt(token, key), key.toString('base64'))).toBe(token);
  });

  it('builds a non-refreshing Claude auth record for a setup token', () => {
    const token = `sk-ant-oat01-${'x'.repeat(120)}`;
    const auth = buildClaudeAuth(token, new Date('2026-07-15T00:00:00Z'));

    expect(auth.access_token).toBe(token);
    expect(auth.refresh_token).toBe('');
    expect(auth.type).toBe('claude');
    expect(auth.expired).toBe('2099-01-01T00:00:00Z');
  });
});

#!/usr/bin/env tsx
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

interface ClaudeAuthRecord {
  id_token: string;
  access_token: string;
  refresh_token: string;
  last_refresh: string;
  email: string;
  type: 'claude';
  expired: string;
}

export function decryptOneCliSecret(encrypted: string, keyB64: string): string {
  const [ivB64, tagB64, ciphertextB64] = encrypted.trim().split(':');
  if (!ivB64 || !tagB64 || !ciphertextB64) {
    throw new Error('Unexpected OneCLI encrypted secret format');
  }
  const key = Buffer.from(keyB64.trim(), 'base64');
  if (key.length !== 32) throw new Error('Unexpected OneCLI encryption key length');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function buildClaudeAuth(token: string, now = new Date()): ClaudeAuthRecord {
  if (!token.startsWith('sk-ant-oat') || token.length < 100) {
    throw new Error('OneCLI Anthropic-Direct value is not an OAuth setup token');
  }
  return {
    id_token: '',
    access_token: token,
    refresh_token: '',
    last_refresh: now.toISOString(),
    email: 'onecli-direct@local',
    type: 'claude',
    expired: '2099-01-01T00:00:00Z',
  };
}

function readOneCliEncryptionKey(): string {
  const script =
    "const fs=require('fs');const rows=fs.readFileSync('/proc/1/environ','utf8').split('\\0');" +
    "const row=rows.find(x=>x.startsWith('SECRET_ENCRYPTION_KEY='));" +
    "if(!row)process.exit(2);process.stdout.write(row.slice(row.indexOf('=')+1));";
  return execFileSync('docker', ['exec', 'onecli', 'node', '-e', script], { encoding: 'utf8' }).trim();
}

function readEncryptedAnthropicToken(): string {
  const query =
    "select encrypted_value from secrets where name='Anthropic-Direct' " +
    "and type='anthropic' and host_pattern like '%api.anthropic.com%' " +
    'order by updated_at desc limit 1';
  const command = `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc ${JSON.stringify(query)}`;
  const value = execFileSync('docker', ['exec', 'onecli-postgres-1', 'sh', '-lc', command], {
    encoding: 'utf8',
  }).trim();
  if (!value) throw new Error('OneCLI Anthropic-Direct secret was not found');
  return value;
}

export function syncClaudeCredential(
  output = path.join(process.env.HOME ?? '/home/ejclaw', '.cli-proxy-api', 'claude-onecli-direct.json'),
): { updated: boolean; output: string; tokenLength: number } {
  const token = decryptOneCliSecret(readEncryptedAnthropicToken(), readOneCliEncryptionKey());
  const auth = buildClaudeAuth(token);
  let existingToken: string | undefined;
  if (fs.existsSync(output)) {
    try {
      existingToken = (JSON.parse(fs.readFileSync(output, 'utf8')) as Partial<ClaudeAuthRecord>).access_token;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      existingToken = undefined;
    }
  }
  if (existingToken === token) return { updated: false, output, tokenLength: token.length };

  fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
  const temp = `${output}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, output);
  fs.chmodSync(output, 0o600);
  return { updated: true, output, tokenLength: token.length };
}

function main(): void {
  const result = syncClaudeCredential(process.argv[2]);
  console.log(JSON.stringify({ ok: true, ...result, tokenType: 'anthropic-oauth-setup-token' }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

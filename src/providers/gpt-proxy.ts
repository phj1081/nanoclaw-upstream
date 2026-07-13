/** GPT/Codex subscription pool through CLIProxyAPI's Anthropic-compatible endpoint. */
import { readEnvFile } from '../env.js';
import { registerProviderContainerConfig } from './provider-container-registry.js';

registerProviderContainerConfig('gpt-proxy', () => {
  const dotenv = readEnvFile(['CLIPROXY_BASE_URL']);
  if (!dotenv.CLIPROXY_BASE_URL) {
    throw new Error('CLIPROXY_BASE_URL is required for the gpt-proxy provider');
  }
  return {
    env: {
      ANTHROPIC_BASE_URL: dotenv.CLIPROXY_BASE_URL,
      ANTHROPIC_AUTH_TOKEN: 'placeholder',
    },
  };
});

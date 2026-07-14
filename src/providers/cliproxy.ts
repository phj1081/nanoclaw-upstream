/**
 * Unified Claude/Fable/GPT routing through CLIProxyAPI's
 * Anthropic-compatible endpoint.
 */
import { readEnvFile } from '../env.js';
import { registerProviderContainerConfig, type ProviderContainerContribution } from './provider-container-registry.js';

export function createCLIProxyContainerConfig(): ProviderContainerContribution {
  const dotenv = readEnvFile(['CLIPROXY_BASE_URL']);
  if (!dotenv.CLIPROXY_BASE_URL) {
    throw new Error('CLIPROXY_BASE_URL is required for the cliproxy provider');
  }
  return {
    env: {
      ANTHROPIC_BASE_URL: dotenv.CLIPROXY_BASE_URL,
      ANTHROPIC_AUTH_TOKEN: 'placeholder',
      NANOCLAW_UNIFIED_MODEL_ROUTER: '1',
    },
  };
}

registerProviderContainerConfig('cliproxy', createCLIProxyContainerConfig);

import { describe, expect, it } from 'vitest';
import './index.js';
import { getProviderContainerConfig } from './provider-container-registry.js';

const context = {
  sessionDir: '/tmp/session',
  agentGroupId: 'ag-test',
  groupDir: '/tmp/group',
  selectedSkills: [],
  hostEnv: {},
};

describe('CLIProxyAPI provider', () => {
  it('registers the generic cliproxy provider with the Anthropic-compatible endpoint', () => {
    const provider = getProviderContainerConfig('cliproxy');

    expect(provider).toBeDefined();
    const contribution = provider!(context);
    expect(contribution.env).toEqual({
      ANTHROPIC_BASE_URL: expect.stringContaining(':8317'),
      ANTHROPIC_AUTH_TOKEN: 'placeholder',
      NANOCLAW_UNIFIED_MODEL_ROUTER: '1',
    });
  });

  it('keeps gpt-proxy as a backward-compatible alias', () => {
    const provider = getProviderContainerConfig('gpt-proxy');

    expect(provider).toBeDefined();
    expect(provider!(context)).toEqual(getProviderContainerConfig('cliproxy')!(context));
  });
});

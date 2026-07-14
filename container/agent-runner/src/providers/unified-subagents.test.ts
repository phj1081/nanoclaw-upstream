import { describe, expect, it } from 'bun:test';

import { ClaudeProvider } from './claude.js';
import { UNIFIED_SUBAGENTS } from './unified-subagents.js';

describe('unified model-router subagents', () => {
  it('defines native Fable and GPT workers with explicit model IDs', () => {
    expect(UNIFIED_SUBAGENTS['fable-worker']?.model).toBe('claude-fable-5');
    expect(UNIFIED_SUBAGENTS['gpt-worker']?.model).toBe('gpt-5.6-sol');
  });

  it('exposes cross-model workers only when the unified router marker is present', () => {
    const direct = new ClaudeProvider();
    const unified = new ClaudeProvider({ env: { NANOCLAW_UNIFIED_MODEL_ROUTER: '1' } });

    expect(direct.getConfiguredSubagents()).toBeUndefined();
    expect(unified.getConfiguredSubagents()).toBe(UNIFIED_SUBAGENTS);
  });
});

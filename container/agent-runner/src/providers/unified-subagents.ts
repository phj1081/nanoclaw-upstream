import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';

const GENERAL_PURPOSE_PROMPT =
  'You are an isolated general-purpose worker. Complete the assigned task independently, verify concrete claims with available tools, and return a concise result with evidence.';

export const UNIFIED_SUBAGENTS: Record<string, AgentDefinition> = {
  'fable-worker': {
    description: 'Use for an independent Fable 5 pass, creative judgment, writing, or cross-model verification.',
    prompt: GENERAL_PURPOSE_PROMPT,
    model: 'claude-fable-5',
  },
  'gpt-worker': {
    description: 'Use for an independent GPT 5.6 pass, coding, analysis, or cross-model verification.',
    prompt: GENERAL_PURPOSE_PROMPT,
    model: 'gpt-5.6-sol',
  },
};

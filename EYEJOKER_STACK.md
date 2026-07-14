# Eyejoker NanoClaw stack

This checkout is a thin local carry layer on NanoClaw upstream.

- Upstream base: `ef220b53` (`main`, MIT)
- Discord adapter: applied from upstream's `channels` branch via the bundled `add-discord` skill
- `cliproxy` provider: reuses the Claude Agent SDK harness while sending every Claude/Fable/GPT request to one private CLIProxyAPI Anthropic-compatible endpoint
- All agent groups use `cliproxy`; model IDs select the upstream (`claude-fable-5` → Anthropic subscription setup token, `gpt-5.6-sol` → Codex OAuth pool)
- Native Claude Code `Agent` workers are built in as `fable-worker` and `gpt-worker`, so one parent turn can run both models in the same subagent tree
- Legacy `gpt-proxy` remains a compatibility alias only

External runtime components are intentionally not vendored:

- CLIProxyAPI: `~/cliproxyapi`, bound only to Docker bridge `172.17.0.1:8317`
- Claude credential sync: `pnpm exec tsx setup/sync-cliproxy-claude-token.ts` decrypts the existing OneCLI `Anthropic-Direct` setup token in-process and atomically updates the ignored CLIProxyAPI auth file without printing the token
- ECC generated profile: `~/ecc-poc/.claude`; projection helper: `~/ecc-poc/sync-to-nanoclaw.sh`
- Host Executor: `~/nanoclaw-host-executor`; runtime socket and audit log under `~/.local/share/nanoclaw-host-executor`
- OneCLI: `~/.onecli`

Secrets stay in ignored/local files (`.env`, `~/.cli-proxy-api`, OneCLI vault). Never commit them.

## Verification

```bash
pnpm run build
pnpm exec vitest run src/providers/cliproxy.test.ts setup/sync-cliproxy-claude-token.test.ts
cd container/agent-runner && bunx tsc --noEmit && bun test src/providers/factory.test.ts src/providers/unified-subagents.test.ts
```

Runtime probes exercise the single endpoint with both Fable and GPT, a native mixed-model Agent tree, Discord channel delivery, Discord per-thread delivery, persistent session continuation, ECC observation capture, scheduled-task execution, and Host Executor MCP/audit logging.

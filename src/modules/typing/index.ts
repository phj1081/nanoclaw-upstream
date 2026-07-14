/**
 * Typing indicator refresh — default module.
 *
 * Most platforms expire a typing indicator after 5–10s, so a one-shot
 * call on message arrival goes stale long before the agent finishes
 * thinking. This module keeps it alive by re-firing `setTyping` on a
 * short interval — but only while the agent is actually WORKING, gated
 * on the heartbeat file's mtime after an initial grace period.
 *
 * After delivering a user-facing message, the refresh is paused for
 * POST_DELIVERY_PAUSE_MS so the client-side indicator can visually
 * clear.
 *
 * Default module status:
 *   - Lives in src/modules/ for signaling (not really core), but ships
 *     on main and is imported directly by core. No registry, no hook.
 *   - Removing requires editing src/router.ts, src/delivery.ts, and
 *     src/container-runner.ts to drop the calls.
 */
import fs from 'fs';

import { heartbeatPath, openOutboundDb } from '../../session-manager.js';
import {
  getActivityTail,
  getContainerState,
  getModelState,
  getProcessingClaims,
  getToolLogTail,
  type ActivityRow,
} from '../../db/session-db.js';

const TYPING_REFRESH_MS = 4000;
/**
 * EYEJOKER carry: after this long of continuous work without a user-facing
 * delivery, post a visible progress message and keep editing it — old-EJClaw
 * message-turn-controller UX: elapsed time at ~5s granularity plus a
 * Claude-Code-style tree of recent tool activity. Deleted when the real
 * answer arrives.
 */
const PROGRESS_AFTER_MS = 30_000;
const PROGRESS_EDIT_MS = 5_000;
/**
 * Grace window from startTypingRefresh: fire typing unconditionally
 * for this long regardless of heartbeat state. Covers container
 * spawn/wake latency (5–12s on cold start before first heartbeat).
 */
const TYPING_GRACE_MS = 15000;
/**
 * After the grace window, a heartbeat must be mtimed within this
 * many ms of now to count as "agent is working." Heartbeats land
 * every few hundred ms during active work, so 6s is well above
 * the working floor and small enough to stop typing quickly when
 * the agent goes idle.
 */
const HEARTBEAT_FRESH_MS = 6000;
/**
 * After we deliver a user-facing message, pause typing for this
 * long so the client-side indicator has time to visually clear.
 * Tuned for the longest common expiry (Discord ~10s). The interval
 * stays running; ticks inside the pause just skip the setTyping call.
 */
const POST_DELIVERY_PAUSE_MS = 10000;

interface TypingAdapter {
  setTyping?(channelType: string, platformId: string, threadId: string | null, instance?: string): Promise<void>;
  deliver?(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
    files?: unknown,
    instance?: string,
  ): Promise<string | undefined>;
}

interface TypingTarget {
  agentGroupId: string;
  channelType: string;
  platformId: string;
  threadId: string | null;
  /** Adapter instance that owns the chat; undefined = default (= channelType). */
  instance?: string;
  interval: NodeJS.Timeout;
  startedAt: number;
  pausedUntil: number; // epoch ms; 0 = not paused
  // EYEJOKER carry: visible progress message state
  progressMsgId: string | null;
  progressLastEditAt: number;
  progressPosting: boolean;
  progressLastBody?: string;
}

let adapter: TypingAdapter | null = null;
const typingRefreshers = new Map<string, TypingTarget>();

/**
 * Bind the typing module to the channel delivery adapter so it can
 * call `setTyping`. Called once by `src/delivery.ts` inside
 * `setDeliveryAdapter`. Passing a fresh adapter replaces the prior
 * binding and leaves active refreshers in place (they'll use the
 * new adapter on their next tick).
 */
export function setTypingAdapter(a: TypingAdapter): void {
  adapter = a;
}

async function triggerTyping(
  channelType: string,
  platformId: string,
  threadId: string | null,
  instance?: string,
): Promise<void> {
  try {
    await adapter?.setTyping?.(channelType, platformId, threadId, instance);
  } catch {
    // Typing is best-effort — don't let it fail delivery or routing.
  }
}

function isHeartbeatFresh(agentGroupId: string, sessionId: string): boolean {
  const hbPath = heartbeatPath(agentGroupId, sessionId);
  try {
    const stat = fs.statSync(hbPath);
    return Date.now() - stat.mtimeMs < HEARTBEAT_FRESH_MS;
  } catch {
    return false;
  }
}

// ── EYEJOKER carry: visible progress message ─────────────────────────
// Old-EJClaw style "⏳ 작업 중 — N분 · 도구" message: posted after
// PROGRESS_AFTER_MS of continuous work, edited every PROGRESS_EDIT_MS,
// deleted when the turn's real answer is delivered (see
// pauseTypingRefreshAfterDelivery). Best-effort: any failure disables
// the progress message for the rest of the turn but never breaks typing.

/** Max in-flight window for a tool with no declared timeout. */
const TOOL_IN_FLIGHT_DEFAULT_MS = 10 * 60_000;
/** Slack past a declared timeout before we stop trusting container_state. */
const TOOL_IN_FLIGHT_SLACK_MS = 60_000;

interface ToolInFlight {
  tool: string;
}

/**
 * EYEJOKER carry: during a long blocking tool call (e.g. a 3-minute Bash
 * build) the container's poll-loop heartbeat goes stale even though the
 * agent is very much working. container_state (written by the SDK
 * PreToolUse/PostToolUse hooks) is the authoritative "tool in flight"
 * signal — trust it while within the tool's declared timeout (+slack),
 * or a default cap when no timeout was declared.
 */
function toolInFlight(agentGroupId: string, sessionId: string): ToolInFlight | null {
  try {
    const outDb = openOutboundDb(agentGroupId, sessionId);
    try {
      const st = getContainerState(outDb);
      if (!st?.current_tool || !st.tool_started_at) return null;
      const startedAt = Date.parse(st.tool_started_at);
      if (Number.isNaN(startedAt)) return null;
      const windowMs =
        st.tool_declared_timeout_ms != null
          ? st.tool_declared_timeout_ms + TOOL_IN_FLIGHT_SLACK_MS
          : TOOL_IN_FLIGHT_DEFAULT_MS;
      if (Date.now() - startedAt > windowMs) return null;
      return { tool: st.current_tool };
    } finally {
      outDb.close();
    }
  } catch {
    return null;
  }
}

/**
 * EYEJOKER carry: an unfinished processing_ack claim means the container is
 * mid-turn (thinking between tool calls leaves both the heartbeat and
 * container_state quiet). Bounded by age so a crashed container's orphan
 * claim can't keep typing alive forever — host-sweep clears those anyway.
 */
const CLAIM_FRESH_MS = 30 * 60_000;
function turnActive(agentGroupId: string, sessionId: string): boolean {
  try {
    const outDb = openOutboundDb(agentGroupId, sessionId);
    try {
      const claims = getProcessingClaims(outDb);
      const now = Date.now();
      return claims.some((c) => {
        const t = Date.parse(c.status_changed);
        return !Number.isNaN(t) && now - t < CLAIM_FRESH_MS;
      });
    } finally {
      outDb.close();
    }
  } catch {
    return false;
  }
}

function toolLabelKo(tool: string | null | undefined): string {
  if (!tool) return '';
  const KO: Record<string, string> = {
    Bash: '명령 실행',
    Read: '파일 읽기',
    Write: '파일 쓰기',
    Edit: '파일 수정',
    Glob: '파일 탐색',
    Grep: '코드 검색',
    WebSearch: '웹 검색',
    WebFetch: '웹 조회',
    Task: '서브에이전트',
    Agent: '서브에이전트',
  };
  if (KO[tool]) return KO[tool];
  // MCP tools are named mcp__<server>__<tool> — show the server here and let
  // the caller render the tool name as the detail.
  if (tool.startsWith('mcp__')) {
    const server = tool.split('__')[1];
    return server ? `MCP ${server}` : 'MCP 도구';
  }
  return tool;
}

/** "claude-fable-5" → "fable-5", "claude-sonnet-4-5-20250929" → "sonnet-4-5". */
function shortModelLabel(model: string): string {
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

/** Old-EJClaw formatElapsedKorean, at ~5s granularity below the minute. */
function formatElapsedKorean(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000 / 5) * 5;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}시간`);
  if (minutes > 0) parts.push(`${minutes}분`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}초`);
  return parts.join(' ');
}

/**
 * Old-EJClaw composeProgressBody, ported to the activity_log source:
 *  - single track: header + ├/└ tree of recent activity (tools + text
 *    previews), current tool marked ←
 *  - multi subagent: one line per running/finished subagent (🔄/✅) with
 *    its latest activity, like the old SubagentTrack rendering
 */
function progressBody(entry: TypingTarget, sessionId: string): string {
  const elapsed = formatElapsedKorean(Date.now() - entry.startedAt);
  const inFlight = toolInFlight(entry.agentGroupId, sessionId);

  let rows: ActivityRow[] = [];
  let legacyTools: ReturnType<typeof getToolLogTail> = [];
  let modelState: { model: string; note: string | null } | null = null;
  try {
    const outDb = openOutboundDb(entry.agentGroupId, sessionId);
    try {
      const since = entry.startedAt - 2000;
      rows = getActivityTail(outDb, 60).filter((r) => Date.parse(r.started_at) >= since);
      if (rows.length === 0) {
        // Older container image without activity_log — fall back to tool_log.
        legacyTools = getToolLogTail(outDb, 8).filter((r) => Date.parse(r.started_at) >= since);
      }
      modelState = getModelState(outDb);
    } finally {
      outDb.close();
    }
  } catch {
    // No DB yet — header only.
  }

  // Header carries the main agent's current model; a ⚡ prefix flags that a
  // fallback transition happened (the transition itself also shows in the
  // activity tree as a ⚠️ row).
  const modelSuffix = modelState ? ` · ${modelState.note ? '⚡' : ''}${shortModelLabel(modelState.model)}` : '';
  const header = `⏳ **작업 중** — ${elapsed}${modelSuffix}`;

  const fmt = (r: { kind?: string; tool: string | null; detail: string | null }): string => {
    if (r.kind === 'text') return `💬 ${r.detail ?? ''}`;
    if (r.kind === 'model_change') return `⚠️ 모델 전환 ${r.detail ?? ''}`;
    const label = toolLabelKo(r.tool);
    return r.detail ? `${label} \`${r.detail}\`` : label;
  };

  // ── Subagent tracks (old SubagentTrack map) ──
  const subagents = new Map<string, { label: string; done: boolean; last: string | null; model: string | null }>();
  const mainRows: ActivityRow[] = [];
  for (const r of rows) {
    if (r.kind === 'agent_start') {
      subagents.set(r.agent_id, { label: r.detail || '작업 중...', done: false, last: null, model: null });
    } else if (r.kind === 'agent_done') {
      const t = subagents.get(r.agent_id);
      if (t) {
        t.done = true;
        t.last = null;
      }
    } else if (r.kind === 'agent_model') {
      const t = subagents.get(r.agent_id);
      if (t) t.model = r.detail;
    } else if (r.agent_id !== 'main') {
      const t = subagents.get(r.agent_id) ?? { label: '작업 중...', done: false, last: null, model: null };
      t.last = fmt(r);
      subagents.set(r.agent_id, t);
    } else {
      mainRows.push(r);
    }
  }

  // Subagent model tag: only shown when it differs from the main model —
  // inherit (the default) is noise.
  const mainShort = modelState ? shortModelLabel(modelState.model) : null;
  const trackLabel = (t: { label: string; model: string | null }): string =>
    t.model && t.model !== mainShort ? `${t.label} (${t.model})` : t.label;

  if (subagents.size > 1) {
    const lines = [header];
    for (const [, t] of subagents) {
      const icon = t.done ? '✅' : '🔄';
      const label = trackLabel(t);
      lines.push(t.last && !t.done ? `${icon} ${label} · ${t.last}` : `${icon} ${label}`);
    }
    return lines.join('\n');
  }

  // ── Single track: main + (optional) lone subagent inline ──
  const treeSource: Array<{ kind?: string; tool: string | null; detail: string | null }> =
    rows.length > 0 ? mainRows : legacyTools;
  if (subagents.size === 1) {
    const [, t] = [...subagents.entries()][0];
    const label = trackLabel(t);
    treeSource.push({ kind: 'tool', tool: 'Task', detail: t.done ? `${label} ✅` : label });
  }
  const recent = treeSource.slice(-4);
  const lines = [header];
  for (let i = 0; i < recent.length; i++) {
    const isLast = i === recent.length - 1;
    const marker = isLast && inFlight ? ' ←' : '';
    lines.push(`${isLast ? '└' : '├'} ${fmt(recent[i])}${marker}`);
  }
  if (lines.length === 1 && inFlight) {
    lines.push(`└ ${toolLabelKo(inFlight.tool)} ←`);
  }
  return lines.join('\n');
}

function tickProgress(sessionId: string, entry: TypingTarget): void {
  if (!adapter?.deliver || entry.progressPosting) return;
  const now = Date.now();
  if (now - entry.startedAt < PROGRESS_AFTER_MS) return;

  const send = (operation: 'post' | 'edit', body: string) => {
    entry.progressPosting = true;
    const content =
      operation === 'edit'
        ? JSON.stringify({ operation: 'edit', messageId: entry.progressMsgId, text: body })
        : JSON.stringify({ text: body });
    adapter!.deliver!(
      entry.channelType,
      entry.platformId,
      entry.threadId,
      'message',
      content,
      undefined,
      entry.instance,
    )
      .then((msgId) => {
        if (operation === 'post' && msgId) entry.progressMsgId = msgId;
        entry.progressLastEditAt = Date.now();
        entry.progressLastBody = body;
      })
      .catch(() => {
        // Editing a deleted message / adapter hiccup: stop trying this turn.
        entry.progressMsgId = entry.progressMsgId ?? 'failed';
        entry.progressLastEditAt = Number.MAX_SAFE_INTEGER;
      })
      .finally(() => {
        entry.progressPosting = false;
      });
  };

  if (!entry.progressMsgId) {
    send('post', progressBody(entry, sessionId));
  } else if (entry.progressMsgId !== 'failed' && now - entry.progressLastEditAt >= PROGRESS_EDIT_MS) {
    // Skip no-op edits: with 5s ticks the body is often unchanged (same
    // elapsed bucket, same tool) — don't burn platform rate limit on those.
    const body = progressBody(entry, sessionId);
    if (body !== entry.progressLastBody) send('edit', body);
  }
}

function clearProgress(sessionId: string, entry: TypingTarget): void {
  if (!entry.progressMsgId || entry.progressMsgId === 'failed' || !adapter?.deliver) {
    entry.progressMsgId = null;
    return;
  }
  const msgId = entry.progressMsgId;
  entry.progressMsgId = null;
  // Delete the placeholder outright (old-EJClaw behavior). Falls back to
  // editing it to a checkmark if the adapter can't delete.
  adapter
    .deliver(
      entry.channelType,
      entry.platformId,
      entry.threadId,
      'message',
      JSON.stringify({ operation: 'delete', messageId: msgId }),
      undefined,
      entry.instance,
    )
    .catch(() => {
      adapter
        ?.deliver?.(
          entry.channelType,
          entry.platformId,
          entry.threadId,
          'message',
          JSON.stringify({ operation: 'edit', messageId: msgId, text: '✅ 완료' }),
          undefined,
          entry.instance,
        )
        .catch(() => {});
    });
}

export function startTypingRefresh(
  sessionId: string,
  agentGroupId: string,
  channelType: string,
  platformId: string,
  threadId: string | null,
  instance?: string,
): void {
  const existing = typingRefreshers.get(sessionId);
  if (existing) {
    // Already refreshing. Fire an immediate tick for the new inbound
    // event and reset the grace window — the new message restarts
    // the container-wake latency budget. Also clear any lingering
    // post-delivery pause: a new inbound means the user expects
    // typing to show immediately.
    triggerTyping(channelType, platformId, threadId, instance).catch(() => {});
    existing.startedAt = Date.now();
    existing.pausedUntil = 0;
    // Keep the stored entry self-consistent: a re-trigger can arrive from
    // a different chat address (agent-shared sessions span messaging
    // groups, possibly on different platforms/instances), so the address
    // fields and the owning instance must move together — a torn entry
    // (old address + new instance) would hand e.g. a telegram platformId
    // to a Slack instance's setTyping on the next interval tick.
    existing.channelType = channelType;
    existing.platformId = platformId;
    existing.threadId = threadId;
    existing.instance = instance;
    return;
  }

  // Immediate tick + periodic refresh.
  triggerTyping(channelType, platformId, threadId, instance).catch(() => {});
  const startedAt = Date.now();
  const interval = setInterval(() => {
    const entry = typingRefreshers.get(sessionId);
    if (!entry) return; // stopped externally since this tick was scheduled

    // Inside a post-delivery pause: skip setTyping but keep the
    // interval running so we resume automatically once the pause
    // expires.
    if (entry.pausedUntil > Date.now()) return;

    const withinGrace = Date.now() - entry.startedAt < TYPING_GRACE_MS;
    // EYEJOKER carry: heartbeat goes stale during long blocking tool calls
    // and during model thinking between tools — container_state (tool in
    // flight) and processing_ack (turn claimed, mid-turn) cover those gaps
    // so typing + progress survive the whole turn.
    if (
      withinGrace ||
      isHeartbeatFresh(entry.agentGroupId, sessionId) ||
      toolInFlight(entry.agentGroupId, sessionId) !== null ||
      turnActive(entry.agentGroupId, sessionId)
    ) {
      triggerTyping(entry.channelType, entry.platformId, entry.threadId, entry.instance).catch(() => {});
      tickProgress(sessionId, entry); // EYEJOKER carry
      return;
    }

    // Out of grace AND heartbeat stale — agent is idle, stop refreshing.
    clearProgress(sessionId, entry); // EYEJOKER carry
    clearInterval(entry.interval);
    typingRefreshers.delete(sessionId);
  }, TYPING_REFRESH_MS);
  // unref so a stale refresher can't hold the event loop alive.
  interval.unref();
  typingRefreshers.set(sessionId, {
    agentGroupId,
    channelType,
    platformId,
    threadId,
    instance,
    interval,
    startedAt,
    pausedUntil: 0,
    progressMsgId: null,
    progressLastEditAt: 0,
    progressPosting: false,
  });
}

/**
 * Pause the typing refresh for POST_DELIVERY_PAUSE_MS. Called after
 * a user-facing message is delivered so the client-side indicator
 * has a chance to visually clear before the agent's next SDK event
 * pushes it back on. No-op if no refresh is active for this session.
 */
export function pauseTypingRefreshAfterDelivery(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  entry.pausedUntil = Date.now() + POST_DELIVERY_PAUSE_MS;
  // EYEJOKER carry: a real user-facing message just landed — the progress
  // placeholder is obsolete. Also reset the elapsed-time base so a follow-up
  // long stretch in the same session measures from the last delivery.
  clearProgress(sessionId, entry);
  entry.startedAt = Date.now();
  entry.progressLastEditAt = 0;
  entry.progressLastBody = undefined;
}

export function stopTypingRefresh(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  clearProgress(sessionId, entry); // EYEJOKER carry
  clearInterval(entry.interval);
  typingRefreshers.delete(sessionId);
}

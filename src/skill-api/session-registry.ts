// src/skill-api/session-registry.ts

import { createLogger } from "@utils/logger.ts";
import type { NormalizedEvent } from "../types/events.ts";
import type { WorkspaceInfo } from "../types/workspace.ts";
import type { PlatformAdapter } from "@platforms/platform-adapter.ts";
import type { SessionAuditWriter } from "@core/audit-logger.ts";
import type { WorkspaceManager } from "@core/workspace-manager.ts";
import type { DestinationGrant } from "@core/email-intent-preflight.ts";
import {
  type EmailResponseAccounting,
  EMPTY_EMAIL_RESPONSE,
  hasEmailResponseOrUncertainty,
  hasEmailSubmitted,
  recordEmailSubmission,
  recordEmailUncertainty,
} from "@core/email-response-accounting.ts";
import type { EmailSubmissionMetadata } from "../types/platform.ts";
import type { EmailReminderSession } from "../types/reminder.ts";
import type { EmailSpontaneousSession } from "@core/spontaneous-target.ts";

const logger = createLogger("SessionRegistry");

/** The read-only answer for a session that has no recorded grants. */
const EMPTY_GRANTS: readonly DestinationGrant[] = Object.freeze([]);

/**
 * Active session information
 */
export interface ActiveSession {
  /** Unique session identifier */
  id: string;
  /**
   * Per-session caller token (F13). Provisioned into the owning agent
   * subprocess's environment as `SKILL_API_TOKEN`; a Skill API request must
   * present this token (not merely a valid session ID) to be authorized.
   */
  callerToken: string;
  /** Platform (discord/misskey) */
  platform: string;
  /** Channel ID for replies */
  channelId: string;
  /** User ID who triggered the session */
  userId: string;
  /** Guild ID (if applicable) */
  guildId?: string;
  /** Whether this is a DM */
  isDm: boolean;
  /** Workspace info for memory operations */
  workspace: WorkspaceInfo;
  /** Reference to platform adapter */
  platformAdapter?: PlatformAdapter;
  /** Trigger event (undefined for spontaneous posts) */
  triggerEvent?: NormalizedEvent;
  /** Session start time */
  startedAt: Date;

  /** Whether reply has been sent */
  replySent: boolean;
  /** Whether a reaction was successfully requested for this session */
  reactionSent?: boolean;
  /** Whether at least one file was delivered via send-file (session-scoped response state) */
  fileSent: boolean;
  /** Number of replies sent in this session */
  replyCount: number;
  /** Number of edit-reply calls in this session */
  editCount: number;
  /** Number of successful send-file calls in this session (multi-file batch = 1) */
  fileSendCount: number;
  /** Number of successful memory-save calls in this session (crash-recovery ops note) */
  memorySaveCount?: number;
  /**
   * Acquisition-time permission mode ("restricted" | "native-yolo" | "yolo-switch").
   * Written once at OpenCode process acquisition/spawn and immutable thereafter;
   * OMP acquisitions record no ownership (OMP recovery reads none). Read and
   * verified by `restore-mode-owned-acp-sessions` on OpenCode reconnect/load.
   */
  permissionMode?: "restricted" | "native-yolo" | "yolo-switch";
  /**
   * Acquisition-time process/state namespace root path.
   * Written once at OpenCode process acquisition/spawn and immutable thereafter;
   * OMP acquisitions record no ownership (OMP recovery reads none). Read and
   * verified by `restore-mode-owned-acp-sessions` on OpenCode reconnect/load.
   */
  processNamespace?: string;
  /** Agent's global workspace path */
  agentWorkspacePath?: string;
  /** Last time this session was touched by an authenticated call (F13 idle TTL) */
  lastActivityAt: Date;
  /** Audit writer for this session (null if audit disabled) */
  auditWriter?: SessionAuditWriter;
  /** Callback to request agent process termination (doom-loop protection) */
  onTerminateRequest?: () => Promise<void>;
  /**
   * Recovery fence (crash recovery): while true, side-effect skill calls
   * (reply/file/reaction/memory mutations) for this session are rejected, so
   * orphaned tool children of a dead agent process cannot land duplicate
   * effects after the recovery decision has been made.
   */
  recoveryFenced?: boolean;
  /**
   * Side-effect skill calls currently executing (past the auth/fence gate,
   * handler running or platform delivery in flight). Crash recovery waits for
   * this to reach 0 before deciding whether the session has already responded.
   */
  inflightSideEffects?: number;
  /**
   * A trusted pre-delivery `send-reply` lint rejection of a validated staged
   * payload. Set only from the authenticated handler result, never cached, and
   * read by the owning turn to authorize the exceptional corrective prompt.
   */
  outboundReplyLintRejected?: boolean;
  /** Whether a chat text reply dispatch has begun in this session. */
  outboundReplyDispatchStarted?: boolean;
  /**
   * Armed exceptional corrective turn after an outbound-lint rejection. While
   * true, the host admits at most one new chat text dispatch for this session.
   */
  outboundReplyCorrectionActive?: boolean;
  /**
   * Last message ID sent via `send-reply` or `edit-reply` ONLY (including
   * Misskey's delete-and-recreate new ID). Consumed by `edit-reply` scoping
   * and the `get-message` fallback. A message delivered by `send-file` is
   * NEVER recorded here — see `lastFileMessageId`.
   */
  lastSentMessageId?: string;
  /**
   * Last message ID delivered by `send-file`, recorded ONLY when at least one
   * file was delivered (on Misskey chat partial delivery this is the last
   * *delivered* message ID). Consumed as the reply threading anchor and by
   * the `get-message` fallback. NEVER written by `send-reply`/`edit-reply`.
   */
  lastFileMessageId?: string;
  /**
   * The message ID the last text reply was created as a reply to (the reply
   * anchor in effect when `send-reply` succeeded). Recorded ONLY on a
   * successful `send-reply`; never changed by `edit-reply`, which consumes
   * it to preserve the edited reply's original thread parent.
   */
  lastReplyAnchorMessageId?: string;
  /** WorkspaceManager for channel workspace resolution */
  workspaceManager?: WorkspaceManager;
  /**
   * Whether this session may write channel-scoped memory (F15). Derived from
   * the configured channel-write policy at registration and copied into the
   * skill context to gate `memory-save --scope channel`.
   */
  canWriteChannelMemory?: boolean;
  /**
   * Durable email work id of this session's inbound email work (row 14), copied
   * from the typed event receipt at registration and exposed to skill handlers
   * through the skill context. Undefined for every non-email session.
   */
  emailWorkId?: string;
  /**
   * Host-bound identity of a scheduled email reminder session (row 23):
   * `{ reminderId, origin }`, written by the host scheduler before the agent
   * starts and never derived from a skill call. The reminder's email operation
   * is the stable `reminder:<id>` slot keyed by its reminder id, so a restarted
   * reminder reuses the durable journal operation instead of submitting again.
   * Undefined for every other session.
   */
  emailReminder?: EmailReminderSession;
  /**
   * Host-bound identity of an email spontaneous session (row 25): the durable
   * occurrence (tick) whose ONE logical outgoing email this session owns. Written
   * by the host before the agent starts and never derived from a skill call, so a
   * repeated tool call or a restarted tick is answered by the durable submission
   * journal instead of submitting a second message. Undefined for every other
   * session.
   */
  emailSpontaneous?: EmailSpontaneousSession;
  /**
   * Immutable third-party destination grants of this session (row 19). Written
   * exactly ONCE by the host, before the sending agent starts, through
   * {@link SessionRegistry.recordEmailDestinationGrants}; an empty array means
   * "this session has no third-party authorization" and latches that verdict.
   * Lives only as long as this registry entry, so grants die with the session,
   * and no caller can add, replace or widen one.
   */
  emailDestinationGrants?: readonly DestinationGrant[];
  /**
   * Explicit email response accounting of this session (row 22).
   *
   * Derived from recorded evidence only (`emailSubmission` metadata of an
   * executed skill and/or the durable row-13 lookup), never from a skill's
   * `success` flag: a lost HTTP response after SMTP acceptance must not read as
   * "nothing was sent". `submitted` counts as a session response; `unknown`
   * suppresses every automatic retry and is escalated to review-required by the
   * orchestrator. Undefined for every non-email session.
   */
  emailResponse?: EmailResponseAccounting;
}

/**
 * Session Registry - tracks active agent sessions
 */
/** Default idle timeout for a session before it is treated as absent (30 min). */
export const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60 * 1000;

export class SessionRegistry {
  private sessions: Map<string, ActiveSession> = new Map();
  private cleanupInterval?: ReturnType<typeof setInterval>;

  /**
   * @param timeoutMs idle timeout after which a session is treated as absent
   *   on {@link get} and reaped by the cleanup timer. Refreshed via {@link touch}
   *   on each authenticated call. Defaults to {@link DEFAULT_SESSION_TIMEOUT_MS},
   *   chosen to comfortably exceed the longest legitimate agent turn.
   */
  constructor(private readonly timeoutMs: number = DEFAULT_SESSION_TIMEOUT_MS) {}

  /**
   * Generate a secure session ID
   */
  generateSessionId(): string {
    const timestamp = Date.now().toString(36);
    const random = crypto.randomUUID().replace(/-/g, "");
    return `sess_${timestamp}_${random}`;
  }

  /**
   * Generate a high-entropy per-session caller token (F13), distinct from the
   * session ID. 256 bits from a CSPRNG, hex-encoded.
   */
  private generateCallerToken(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Return true if a session has been idle beyond the configured timeout.
   */
  private isExpired(session: ActiveSession, now = Date.now()): boolean {
    return now - session.lastActivityAt.getTime() > this.timeoutMs;
  }

  /**
   * Register a new session
   */
  register(
    session: Omit<
      ActiveSession,
      | "id"
      | "callerToken"
      | "startedAt"
      | "lastActivityAt"
      | "replySent"
      | "reactionSent"
      | "fileSent"
      | "replyCount"
      | "editCount"
      | "fileSendCount"
      | "memorySaveCount"
      | "emailDestinationGrants"
      | "emailResponse"
    >,
  ): string {
    const id = this.generateSessionId();
    const now = new Date();
    const activeSession: ActiveSession = {
      ...session,
      id,
      callerToken: this.generateCallerToken(),
      startedAt: now,
      lastActivityAt: now,
      replySent: false,
      reactionSent: false,
      fileSent: false,
      replyCount: 0,
      editCount: 0,
      fileSendCount: 0,
      memorySaveCount: 0,
      emailResponse: EMPTY_EMAIL_RESPONSE,
    };

    this.sessions.set(id, activeSession);

    logger.info("Session {sessionId} registered for {platform}:{channelId}", {
      sessionId: id,
      platform: session.platform,
      channelId: session.channelId,
      userId: session.userId,
    });

    return id;
  }

  /**
   * Get session by ID. A session idle beyond the configured `timeoutMs` is
   * treated as absent (and evicted): it is deleted and `undefined` is returned,
   * so a leaked session ID cannot be used indefinitely (F13).
   */
  get(sessionId: string): ActiveSession | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    if (this.isExpired(session)) {
      this.sessions.delete(sessionId);
      logger.debug("Session {sessionId} expired (idle timeout), evicted", { sessionId });
      return undefined;
    }
    return session;
  }

  /**
   * Retrieve the caller token for a session without applying idle expiry.
   * Used at spawn time to provision the token into the agent subprocess env.
   */
  getCallerToken(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.callerToken;
  }

  /**
   * Refresh a session's idle timer. Called on each authenticated Skill API
   * request so an actively-used session does not expire mid-turn.
   */
  touch(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastActivityAt = new Date();
    }
  }

  /**
   * Record this session's destination authorization exactly once (row 19).
   *
   * Host-only: the orchestrator calls this before the sending agent starts, and
   * the argument is the preflight's own frozen grant set. The FIRST call wins,
   * including an explicit empty array — the verdict "this session may not send
   * to any third party" is latched, so no later caller (a tool parameter, a
   * retry, a second derivation attempt) can add or enlarge a grant. There is no
   * API that appends to or replaces the recorded value.
   *
   * Returns false when the session is unknown or already recorded.
   */
  recordEmailDestinationGrants(
    sessionId: string,
    grants: readonly DestinationGrant[],
  ): boolean {
    const session = this.get(sessionId);
    if (!session || session.emailDestinationGrants !== undefined) return false;
    session.emailDestinationGrants = Object.freeze([...grants]);
    logger.debug("Destination grants recorded for session {sessionId}", {
      sessionId,
      count: session.emailDestinationGrants.length,
    });
    return true;
  }

  /**
   * Read this session's destination grants. Returns an empty frozen list when
   * the session is unknown, expired or was never recorded, so a caller can
   * never observe a mutable or partially recorded set.
   */
  emailDestinationGrantsOf(sessionId: string): readonly DestinationGrant[] {
    return this.get(sessionId)?.emailDestinationGrants ?? EMPTY_GRANTS;
  }

  /**
   * Start the periodic cleanup timer that reaps idle-expired sessions.
   * Must be started explicitly (e.g. by AgentCore) so that unit tests
   * constructing a registry directly do not leak a timer; {@link stop}
   * clears it.
   */
  startCleanupTimer(): void {
    if (this.cleanupInterval !== undefined) return;
    this.cleanupInterval = setInterval(() => this.reapExpired(), this.timeoutMs);
  }

  /**
   * Remove all idle-expired sessions from the registry.
   */
  private reapExpired(): void {
    const now = Date.now();
    let reaped = 0;
    for (const [id, session] of this.sessions) {
      if (this.isExpired(session, now)) {
        this.sessions.delete(id);
        reaped++;
      }
    }
    if (reaped > 0) {
      logger.debug("Reaped {count} idle-expired sessions", { count: reaped });
    }
  }

  /**
   * Check if session exists
   */
  has(sessionId: string): boolean {
    return this.get(sessionId) !== undefined;
  }

  /**
   * Mark reply as sent for a session
   * Returns true if session exists, false if session not found
   */
  markReplySent(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    session.replySent = true;
    logger.debug("Reply marked as sent for session {sessionId}", { sessionId });
    return true;
  }

  /**
   * Mark that at least one file was delivered in this session (session-scoped
   * response state, read by the orchestrator's missing-response check).
   * Returns true if the session exists.
   */
  markFileSent(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    session.fileSent = true;
    logger.debug("File send marked as sent for session {sessionId}", { sessionId });
    return true;
  }

  /**
   * Check if at least one file was delivered in this session.
   * Returns false if session not found.
   */
  hasFileSent(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session?.fileSent ?? false;
  }

  /**
   * Record one observed email submission into this session's accounting
   * (row 22). Called for every executed skill result that carries
   * `emailSubmission` metadata — whatever its success flag — and for a durable
   * row-13 lookup of the session's own logical operation slots.
   *
   * The recorded result is immutable and monotonic: a later observation can
   * never downgrade a `submitted`/`unknown` slot (see
   * {@link recordEmailSubmission}). Delivery flags and message-ID roles are
   * deliberately NOT touched here: a third-party submission must never write a
   * user reply anchor.
   *
   * Uses the raw map (like {@link markReplySent}) so a recorded effect is never
   * dropped because the entry idled past the expiry horizon.
   *
   * Returns true if the session exists.
   */
  recordEmailSubmission(
    sessionId: string,
    metadata: EmailSubmissionMetadata,
    actionSlot?: string,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.emailResponse = recordEmailSubmission(session.emailResponse, metadata, actionSlot);
    logger.debug("Email submission recorded ({Phase}) for session {sessionId}", {
      sessionId,
      Phase: metadata.phase,
      ActionSlot: actionSlot ?? "unknown",
    });
    return true;
  }

  /**
   * Latch this session's email outcome as unresolved (row 22): the durable
   * evidence could not be settled or read. No operation is invented — only the
   * uncertainty flag is set, which suppresses every automatic retry and forces
   * review-required instead of claiming success.
   */
  markEmailResponseUnknown(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.emailResponse = recordEmailUncertainty(session.emailResponse);
    return true;
  }

  /**
   * This session's email response accounting. A missing or expired session
   * reads as {@link EMPTY_EMAIL_RESPONSE}, so a caller can never observe a
   * partially recorded snapshot.
   */
  emailResponseOf(sessionId: string): EmailResponseAccounting {
    return this.sessions.get(sessionId)?.emailResponse ?? EMPTY_EMAIL_RESPONSE;
  }

  /** True when this session certainly submitted at least one email. */
  hasEmailSubmitted(sessionId: string): boolean {
    return hasEmailSubmitted(this.sessions.get(sessionId)?.emailResponse);
  }

  /**
   * True when this session's email state forbids an automatic retry: a
   * submission already happened, or an outcome is unresolved.
   */
  hasEmailResponseOrUncertainty(sessionId: string): boolean {
    return hasEmailResponseOrUncertainty(this.sessions.get(sessionId)?.emailResponse);
  }

  /**
   * Increment the reply count for a session.
   * Returns the new count, or -1 if session not found.
   */
  incrementReplyCount(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    if (!session) return -1;

    session.replyCount += 1;
    logger.debug("Reply count incremented to {replyCount} for session {sessionId}", {
      sessionId,
      replyCount: session.replyCount,
    });
    return session.replyCount;
  }

  /**
   * Get the current reply count for a session.
   * Returns 0 if session not found.
   */
  getReplyCount(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    return session?.replyCount ?? 0;
  }

  /**
   * Increment the edit count for a session.
   * Returns the new count, or -1 if session not found.
   */
  incrementEditCount(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    if (!session) return -1;

    session.editCount += 1;
    logger.debug("Edit count incremented to {editCount} for session {sessionId}", {
      sessionId,
      editCount: session.editCount,
    });
    return session.editCount;
  }

  /**
   * Get the current edit count for a session.
   * Returns 0 if session not found.
   */
  getEditCount(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    return session?.editCount ?? 0;
  }

  /**
   * Increment the send-file count for a session.
   * Used to reserve the per-session slot BEFORE execution (doom-loop-safe
   * against concurrent calls); rolled back via {@link decrementFileSendCount}
   * when nothing was delivered.
   * Returns the new count, or -1 if session not found.
   */
  incrementFileSendCount(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    if (!session) return -1;

    session.fileSendCount += 1;
    logger.debug("File send count incremented to {fileSendCount} for session {sessionId}", {
      sessionId,
      fileSendCount: session.fileSendCount,
    });
    return session.fileSendCount;
  }

  /**
   * Get the current send-file count for a session.
   * Returns 0 if session not found.
   */
  getFileSendCount(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    return session?.fileSendCount ?? 0;
  }

  /**
   * Decrement the send-file count (rollback when nothing was delivered).
   */
  decrementFileSendCount(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && session.fileSendCount > 0) {
      session.fileSendCount -= 1;
      logger.debug("File send count rolled back to {fileSendCount} for session {sessionId}", {
        sessionId,
        fileSendCount: session.fileSendCount,
      });
    }
  }

  /**
   * Check if reply was already sent
   */
  hasReplySent(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session?.replySent ?? false;
  }

  /**
   * Attach an audit writer to an existing session
   */
  setAuditWriter(sessionId: string, writer: SessionAuditWriter): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.auditWriter = writer;
    }
  }

  /**
   * Retrieve the audit writer attached to a session (undefined when audit is
   * disabled or the session is unknown/expired).
   */
  getAuditWriter(sessionId: string): SessionAuditWriter | undefined {
    return this.sessions.get(sessionId)?.auditWriter;
  }

  /**
   * Set a callback to terminate the agent process for a given session.
   * Called by SessionOrchestrator after creating the connector.
   */
  setTerminateCallback(sessionId: string, callback: () => Promise<void>): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.onTerminateRequest = callback;
    }
  }

  /**
   * Set the last message ID sent by the bot via send-reply/edit-reply in a session.
   */
  setLastSentMessageId(sessionId: string, messageId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastSentMessageId = messageId;
    }
  }

  /**
   * Record session ownership at acquisition.
   * Written for OpenCode acquisitions only — OMP recovery consumes its resolved
   * process mode as an audit observation and starts from the connector's own
   * options, so it needs no ownership record.
   * Immutable write-once contract: identical repeated values are harmless,
   * conflicting values are ignored and not allowed to overwrite the original values.
   */
  recordOwnership(
    sessionId: string,
    ownership: {
      permissionMode: "restricted" | "native-yolo" | "yolo-switch";
      processNamespace: string;
    },
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.permissionMode === undefined) {
      session.permissionMode = ownership.permissionMode;
    }
    if (session.processNamespace === undefined) {
      session.processNamespace = ownership.processNamespace;
    }
  }

  /**
   * Get the last message ID sent by the bot via send-reply/edit-reply in a session.
   */
  getLastSentMessageId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.lastSentMessageId;
  }

  /**
   * Set the last `send-file`-delivered message ID for a session (the reply
   * threading anchor for subsequent replies).
   */
  setLastFileMessageId(sessionId: string, messageId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastFileMessageId = messageId;
    }
  }

  /**
   * Get the last `send-file`-delivered message ID for a session.
   */
  getLastFileMessageId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.lastFileMessageId;
  }

  /**
   * Set the reply anchor recorded when the last text reply was created (set
   * only on `send-reply` success; never changed by `edit-reply`).
   */
  setLastReplyAnchorMessageId(sessionId: string, messageId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastReplyAnchorMessageId = messageId;
    }
  }

  /**
   * Get the reply anchor recorded when the last text reply was created.
   */
  getLastReplyAnchorMessageId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.lastReplyAnchorMessageId;
  }

  /**
   * Remove a session
   */
  remove(sessionId: string): void {
    this.sessions.delete(sessionId);
    logger.debug("Session {sessionId} removed", { sessionId });
  }

  /**
   * Get all currently-registered sessions.
   *
   * Note: this returns every entry still in the map, including sessions that
   * are past their idle timeout but not yet reaped. Idle expiry is enforced
   * lazily on {@link get} and by the cleanup timer; this accessor deliberately
   * does not filter, so callers that use it for liveness (e.g. workspace tmp
   * cleanup) err on the side of treating a session as still active.
   */
  getAll(): ActiveSession[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Check if there are any registered sessions for the given workspace key.
   * Used to determine if it's safe to clean up the workspace tmp directory.
   *
   * Like {@link getAll}, this counts every registered session (including ones
   * past their idle timeout but not yet reaped) so tmp cleanup never races
   * ahead of a still-running agent.
   */
  hasActiveSessionsForWorkspace(workspaceKey: string): boolean {
    for (const [, session] of this.sessions) {
      if (session.workspace.key === workspaceKey) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get all active sessions count
   */
  get activeCount(): number {
    return this.sessions.size;
  }

  /**
   * Stop the registry (cleanup)
   */
  stop(): void {
    if (this.cleanupInterval !== undefined) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }
    this.sessions.clear();
  }
}

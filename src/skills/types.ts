// src/skills/types.ts

import type { WorkspaceInfo } from "../types/workspace.ts";
import type { PlatformAdapter } from "@platforms/platform-adapter.ts";
import type { NoteRecallResult, ResolvedMemory } from "../types/memory.ts";
import type { PlatformMessage } from "../types/events.ts";
import type { WorkspaceManager } from "@core/workspace-manager.ts";
import type { DestinationGrant } from "@core/email-intent-preflight.ts";
import type { EmailSendContext, EmailSubmissionMetadata } from "../types/platform.ts";
import type { ReminderOrigin } from "../types/reminder.ts";
import type { MessageAttachmentPreparer } from "../types/context.ts";

/**
 * Skill call parameters (from external Agent)
 */
export interface SkillCall {
  name: string;
  parameters: Record<string, unknown>;
}

/**
 * Result of a skill execution
 */
export interface SkillResult {
  success: boolean;
  data?: unknown;
  error?: string;
  /**
   * Optional machine-readable error code (e.g. "SKILL_FILE_PATH_WORKSPACE_PREFIXED").
   * Passed through the Skill API response so shell skills can present typed
   * instructive errors to the agent.
   */
  code?: string;
  /**
   * Optional durable email submission metadata when a skill initiates or
   * resolves an outbound email operation.
   */
  emailSubmission?: EmailSubmissionMetadata;
}

/**
 * Context passed to skill handlers
 */
export interface SkillContext {
  workspace: WorkspaceInfo;
  platformAdapter: PlatformAdapter;
  channelId: string;
  userId: string;
  /**
   * Resolved reply anchor: `lastFileMessageId ?? triggerMessageId`. This is
   * the message the bot's outgoing messages (send-reply/send-file) thread to,
   * NOT necessarily the original trigger — use `triggerMessageId` when the
   * trigger identity is needed (e.g. react-message).
   */
  replyToMessageId?: string;
  /**
   * Original message ID that triggered this session (empty for triggerless
   * sessions). The fallback reply anchor and the target of `react-message`.
   */
  triggerMessageId?: string;
  /** Agent's global workspace path for searching notes */
  agentWorkspacePath?: string;
  /**
   * Last message ID sent via `send-reply`/`edit-reply` ONLY (never
   * `send-file`); consumed by `edit-reply` scoping and `get-message` fallback.
   */
  lastSentMessageId?: string;
  /**
   * Last message ID delivered by `send-file` (set only when at least one file
   * was delivered); the reply threading anchor for subsequent replies.
   */
  lastFileMessageId?: string;
  /**
   * The message ID the last text reply was created as a reply to; recorded on
   * `send-reply` success only and consumed by `edit-reply` to preserve the
   * edited reply's original thread parent.
   */
  lastReplyAnchorMessageId?: string;
  /** Workspace manager for channel workspace resolution */
  workspaceManager?: WorkspaceManager;
  /**
   * Whether this session is authorized to write channel-scoped memory (F15).
   * Gates `memory-save --scope channel`. Set per the configured channel-write
   * policy; when not set, channel writes are rejected.
   */
  canWriteChannelMemory?: boolean;
  /**
   * Durable email work id of this session's inbound email work (row 14).
   * Undefined for every non-email session.
   */
  emailWorkId?: string;
  /**
   * Host-assigned email operation context for outbound email sends
   * (`{ workId, actionSlot?, owner }`).
   *
   * Populated ONLY by the host session/scheduler that owns the work item; it is
   * never populated from tool parameters or platform-specific request data, so a
   * model cannot choose the logical operation an outgoing mail is bound to.
   * Undefined for every non-email session and for email sessions the host has
   * not bound (the email adapter then refuses to send).
   */
  emailSend?: EmailSendContext;
  /**
   * Host-resolved origin of the email reminder this session may set (row 23):
   * the originating owner thread and reply anchor record of THIS session.
   *
   * Populated by the host for an email session only, derived from the session
   * the host established — never from tool parameters or platform-specific
   * request data. An email `set-reminder` without it is refused, because a
   * reminder that cannot name its thread could only guess one later.
   */
  emailReminderOrigin?: ReminderOrigin;
  /**
   * Immutable third-party destination grants of this session (row 19), exactly
   * as the host recorded them before the agent started. READ-ONLY: a handler
   * may only match an outbound operation against a grant it already holds, and
   * no skill parameter — however named — can create, add to or widen this list.
   * Empty/undefined means this session holds no third-party authorization, so a
   * third-party send must be refused.
   */
  emailDestinationGrants?: readonly DestinationGrant[];
  /**
   * The Skill API session id of this call: the same literal the session prompt
   * renders as `--session-id` and the id that keys the session's payload staging
   * directory (`{workspace}/tmp/{sessionId}`). Handlers that must resolve that
   * staging directory (e.g. `send-email`'s session-contained attachments) read it
   * here instead of re-deriving an id from anything the model supplied.
   */
  sessionId?: string;
  /**
   * Host-bound preparation of owner-scoped email attachments carried by
   * messages this session retrieves (`fetch-context`, `get-message`).
   *
   * Injected by the Skill API from the authenticated session alone (owner and
   * canonical staging directory), only for an email session whose platform
   * runtime provides the capability. Handlers MUST fail closed, never return an
   * unstaged local reference, when it is absent.
   */
  prepareEmailMessages?: MessageAttachmentPreparer;
  /**
   * Host-bound admission check for a chat text platform dispatch, bound by the
   * Skill API from the authenticated Discord/Misskey session alone.
   *
   * `send-reply` calls it synchronously immediately before the platform send.
   * It records that a text dispatch has begun and, during an armed exceptional
   * corrective turn, refuses a second or competing dispatch. Absent for email
   * and for any unauthenticated context, which keeps existing behaviour.
   */
  beginChatReplyDispatch?: () => boolean;
}

/**
 * Skill handler function signature
 */
export type SkillHandler = (
  parameters: Record<string, unknown>,
  context: SkillContext,
) => Promise<SkillResult>;

/**
 * Parameters for memory-save skill
 */
export interface MemorySaveParams {
  content: string;
  visibility?: "public" | "private";
  importance?: "high" | "normal";
  tier?: string;
  category?: string;
  scope?: string;
  decay?: number;
}

/**
 * Parameters for memory-search skill
 */
export interface MemorySearchParams {
  query: string;
  limit?: number;
  category?: string;
  scope?: string;
}

/**
 * One memory entry of the memory-search skill result.
 *
 * It is the memory shape the skill has always returned (everything but the F15
 * `author` attribution) plus the recall diagnostics of the Deep Recall engine.
 */
export interface MemorySearchEntry extends Omit<ResolvedMemory, "author"> {
  /** Recall score, rounded to 3 decimals (Deep Recall, diagnostics). */
  score: number;
  /** Distinct query terms this memory matched, sorted. */
  matchedTerms: string[];
}

/**
 * Result for memory-search skill
 */
export interface MemorySearchResult {
  /** Memories in descending recall score order, no duplicate ids. */
  memories: MemorySearchEntry[];
  /**
   * Agent workspace note pointers, present only when the session has an agent
   * workspace. Empty when no note matched or the shared Deep Recall budget
   * admitted none.
   */
  agentNotes?: NoteRecallResult[];
}

/**
 * Parameters for memory-patch skill
 */
export interface MemoryPatchParams {
  memory_id: string;
  enabled?: boolean;
  visibility?: "public" | "private";
  importance?: "high" | "normal";
  relatedTo?: string[];
  supersedes?: string[];
  tier?: string;
  category?: string;
  decay?: number;
  /**
   * Scope to patch: "user" (default) or "channel".
   * Channel-scope patching requires the F15 canWriteChannelMemory capability.
   */
  scope?: string;
}

/**
 * Parameters for memory-export skill
 */
export interface MemoryExportParams {
  /** Output format: "markdown" (default) or "json" */
  format?: "markdown" | "json";
  /** Filter by importance: "high", "normal", or "all" (default: "all") */
  importance?: "high" | "normal" | "all";
  /** Only include enabled memories (default: true) */
  enabled_only?: boolean;
}

/**
 * Parameters for send-reply skill
 */
export interface SendReplyParams {
  message: string;
  /**
   * Absolute path of the agent-staged reply payload. When present on a covered
   * platform it is the authoritative source checked and delivered.
   */
  messageFilePath?: string;
  /** Acknowledge contextual Traditional Chinese converter review findings. */
  acceptReview?: boolean;
  attachments?: Array<{
    type: "image" | "file";
    url: string;
    filename?: string;
  }>;
}

/**
 * The composed message one `send-email` call asks for. Free text (recipient,
 * subject, body) arrives only through the session-contained request file the
 * script read — never as a shell argument.
 */
export interface SendEmailRequest {
  /**
   * The requested operation (`email-forward-skill`, row 21). Absent means the
   * original compose operation (`email-compose-skill`); `"forward"` asks the
   * handler to quote a designated stored source. It is a request MODE, never an
   * authorization: the grant decides whether the action may happen at all.
   */
  action?: "forward";
  /**
   * The stored source record the forward designates, as the host published it in
   * this session (its grant's `sourceRecordId`). Opaque internal identifier: the
   * handler resolves it through the owner-scoped message store only, and it
   * authorizes nothing by itself.
   */
  sourceRecordId?: string;
  /** Single mailbox address of the requested destination. */
  to: string;
  /** Single-line subject of the composed message. */
  subject: string;
  /** Composed message text (may be empty only when attachments are supplied). */
  body: string;
  /**
   * Optional explicitly selected attachment paths, each staged inside this
   * session's staging directory (`{workspace}/tmp/{sessionId}`).
   */
  attachments?: string[];
}

/**
 * Parameters for send-email skill.
 *
 * `grantId` names the host-recorded immutable destination grant the send is
 * matched against; omitting it is only valid when the destination is this
 * session's own verified sender (the ordinary reply target).
 */
export interface SendEmailParams {
  grantId?: string;
  request: SendEmailRequest;
}

/**
 * Parameters for edit-reply skill
 */
export interface EditReplyParams {
  /** ID of the message to edit (from send-reply result) */
  messageId: string;
  /** New message content */
  message: string;
  /**
   * Absolute path of the agent-staged reply payload. When present on a covered
   * platform it is the authoritative source checked and delivered.
   */
  messageFilePath?: string;
}

/**
 * Parameters for react-message skill
 */
export interface ReactMessageParams {
  /** Emoji to react with (Unicode character or platform-specific format) */
  emoji: string;
}

/**
 * Parameters for fetch-context skill
 */
export interface FetchContextParams {
  type: "recent_messages" | "search_messages" | "user_info";
  query?: string;
  limit?: number;
}

/**
 * Result for fetch-context skill
 */
export interface FetchContextResult {
  type: string;
  data: PlatformMessage[] | Record<string, unknown>;
}

/**
 * Parameters for get-message skill
 */
export interface GetMessageParams {
  /** ID of the message to fetch (optional, defaults to last sent message) */
  messageId?: string;
}

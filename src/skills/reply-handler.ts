// src/skills/reply-handler.ts

import { createLogger } from "@utils/logger.ts";
import type {
  EditReplyParams,
  GetMessageParams,
  SendReplyParams,
  SkillContext,
  SkillHandler,
  SkillResult,
} from "./types.ts";
import type { Attachment } from "../types/events.ts";
import type { OutboundLint, OutboundLintSource } from "./outbound-lint.ts";
import { sessionStagingDir } from "@core/session-staging.ts";

import { repliesSentTotal } from "@utils/metrics.ts";

const logger = createLogger("ReplyHandler");

/**
 * Strip XML-like tags from message content, keeping only inner text.
 * e.g. `<e>😆</e>` → `😆`, `<scenario>text</scenario>` → `text`
 */
export function stripXmlTags(message: string): string {
  return message.replace(/<\/?[a-zA-Z][a-zA-Z0-9_]*>/g, "");
}

/**
 * Convert literal backslash-n sequences to actual newline characters.
 * Agent output may contain escaped "\\n" (two chars: backslash + n)
 * that should be rendered as real line breaks in platform messages.
 */
export function unescapeNewlines(text: string): string {
  return text.replaceAll("\\n", "\n");
}

/**
 * Only the two adapters with a bounded message length (Discord 2,000 and
 * Misskey 3,000 characters) participate in outbound linting. Email and every
 * other platform bypass it entirely.
 */
export function isOutboundLintPlatform(context: SkillContext): boolean {
  const platform = context.platformAdapter.platform;
  return platform === "discord" || platform === "misskey";
}

export class ReplyHandler {
  private replySentMap: Map<string, boolean> = new Map();

  constructor(private readonly outboundLint?: OutboundLint) {}

  /**
   * Generate session key for tracking if reply was sent
   */
  private getSessionKey(context: SkillContext): string {
    return `${context.workspace.key}:${context.channelId}`;
  }

  /**
   * Check if reply was already sent for this session
   */
  private hasReplySentInternal(context: SkillContext): boolean {
    const key = this.getSessionKey(context);
    return this.replySentMap.get(key) ?? false;
  }

  /**
   * Check if reply was sent for a workspace/channel (public API)
   */
  hasReplySent(workspaceKey: string, channelId: string): boolean {
    const key = `${workspaceKey}:${channelId}`;
    return this.replySentMap.get(key) ?? false;
  }

  /**
   * Mark that reply was sent for this session
   */
  private markReplySent(context: SkillContext): void {
    const key = this.getSessionKey(context);
    this.replySentMap.set(key, true);
  }

  /**
   * Clear reply state for a session (call this when starting new interaction)
   */
  clearReplyState(workspaceKey: string, channelId: string): void {
    const key = `${workspaceKey}:${channelId}`;
    this.replySentMap.delete(key);
  }

  /**
   * Handle send-reply skill
   */
  handleSendReply: SkillHandler = async (
    parameters: Record<string, unknown>,
    context: SkillContext,
  ): Promise<SkillResult> => {
    try {
      const params = parameters as unknown as SendReplyParams;

      if (!params.message || typeof params.message !== "string") {
        return {
          success: false,
          error: "Missing or invalid 'message' parameter",
        };
      }

      if (params.message.trim().length === 0) {
        return {
          success: false,
          error: "Message cannot be empty",
        };
      }

      // Validate attachments if provided
      if (params.attachments) {
        if (!Array.isArray(params.attachments)) {
          return {
            success: false,
            error: "Invalid 'attachments' parameter. Must be an array",
          };
        }

        // For now, we'll note attachments but not implement full support
        if (params.attachments.length > 0) {
          logger.warn("Attachments provided but not yet fully supported", {
            workspaceKey: context.workspace.key,
            attachmentCount: params.attachments.length,
          });
        }
      }

      // Strip XML-like tags from message content, then convert literal \n to
      // actual newline characters.
      let formattedMessage = unescapeNewlines(stripXmlTags(params.message));

      if (this.outboundLint && isOutboundLintPlatform(context)) {
        const source = await this.outboundLint.readSource({
          text: params.message,
          payloadPath: params.messageFilePath,
          workspaceTmpRoot: context.workspace.tmpPath,
          stagingRoot: sessionStagingDir(context.workspace, context.sessionId),
        });
        if ("failure" in source) return source.failure;
        if (source.raw.trim().length === 0) {
          return {
            success: false,
            error: "Message cannot be empty",
          };
        }
        formattedMessage = unescapeNewlines(stripXmlTags(source.raw));
        const lint = await this.outboundLint.run(source, params.acceptReview === true);
        if (!lint.ok) return lint.result;
      }

      // The host admits at most one new chat text dispatch during an armed
      // corrective turn. This runs before the platform call so a refusal leaves
      // the platform untouched; an ordinary turn always admits.
      if (context.beginChatReplyDispatch !== undefined && !context.beginChatReplyDispatch()) {
        return {
          success: false,
          code: "SKILL_REPLY_DISPATCH_BLOCKED",
          error: "Another text reply dispatch already started for this turn; " +
            "this attempt was not sent.",
        };
      }

      // Send reply via platform adapter
      const result = await context.platformAdapter.sendReply(
        context.channelId,
        formattedMessage,
        {
          replyToMessageId: context.replyToMessageId,
          // Host-assigned email operation context only; a send without it is refused by the
          // email adapter instead of being guessed. Non-email platforms ignore it.
          emailSend: context.emailSend,
        },
      );

      if (!result.success) {
        logger.error("Failed to send reply via platform", {
          workspaceKey: context.workspace.key,
          channelId: context.channelId,
          error: result.error,
        });

        return {
          success: false,
          error: result.error ?? "Failed to send reply",
          // A failed or uncertain email submission is reported to the caller as such and is
          // never marked as a delivered reply (no `markReplySent` above).
          emailSubmission: result.emailSubmission,
        };
      }

      // Mark reply as sent
      this.markReplySent(context);
      repliesSentTotal.labels(context.workspace.components.platform).inc();

      logger.info("Reply sent via skill to channel {channelId} ({contentLength} chars)", {
        workspaceKey: context.workspace.key,
        channelId: context.channelId,
        messageId: result.messageId,
        contentLength: params.message.length,
      });

      return {
        success: true,
        data: {
          messageId: result.messageId,
          timestamp: new Date().toISOString(),
          nextAction: "You have done your job. EXIT IMMEDIATELY",
        },
        emailSubmission: result.emailSubmission,
      };
    } catch (error) {
      logger.error("Failed to send reply", {
        error: error instanceof Error ? error.message : String(error),
        workspaceKey: context.workspace.key,
        channelId: context.channelId,
      });

      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  };

  /**
   * Handle edit-reply skill
   */
  handleEditReply: SkillHandler = async (
    parameters: Record<string, unknown>,
    context: SkillContext,
  ): Promise<SkillResult> => {
    try {
      // A platform that cannot edit an already-sent message fails explicitly here, before the
      // session-state check: the capability is a platform fact, so even an edit attempted before
      // the first reply reports the real reason. No adapter call is made and no replacement
      // message is ever sent in place of an edit. Optional chaining: adapters predating the
      // capability flag (and test doubles) omit `capabilities` entirely and must still work.
      if (context.platformAdapter.capabilities?.supportsEditing === false) {
        return {
          success: false,
          code: "SKILL_EDIT_UNSUPPORTED",
          error:
            "Editing a sent message is not supported on this platform. The message was not changed and no replacement message was sent.",
        };
      }

      // Must have sent a reply first
      if (!this.hasReplySentInternal(context)) {
        return {
          success: false,
          error: "No reply has been sent yet. Use send-reply first.",
        };
      }

      const params = parameters as unknown as EditReplyParams;

      if (!params.messageId || typeof params.messageId !== "string") {
        return {
          success: false,
          error: "Missing or invalid 'messageId' parameter",
        };
      }

      // Scope edit-reply to the session's OWN most-recently-sent message (F7).
      // Without this, a session could pass an arbitrary bot-authored messageId and, on
      // Misskey, delete-and-recreate a note from another conversation. `lastSentMessageId`
      // is refreshed by the Skill API after every send-reply and edit-reply, so successive
      // in-session edits (including Misskey's new-ID-after-delete) still pass this check.
      if (params.messageId !== context.lastSentMessageId) {
        logger.warn(
          "Rejecting edit-reply for message {messageId} not matching session last-sent {lastSentMessageId}",
          {
            workspaceKey: context.workspace.key,
            channelId: context.channelId,
            messageId: params.messageId,
            lastSentMessageId: context.lastSentMessageId,
          },
        );
        return {
          success: false,
          error:
            "edit-reply can only edit this session's most recently sent message. The provided messageId does not match.",
        };
      }

      if (!params.message || typeof params.message !== "string") {
        return {
          success: false,
          error: "Missing or invalid 'message' parameter",
        };
      }

      if (params.message.trim().length === 0) {
        return {
          success: false,
          error: "Message cannot be empty",
        };
      }

      // Strip XML-like tags from message content, then convert literal \n to
      // actual newline characters.
      const outboundLint = this.outboundLint;
      let formattedMessage = unescapeNewlines(stripXmlTags(params.message));
      let lintSource: OutboundLintSource | undefined;

      if (outboundLint && isOutboundLintPlatform(context)) {
        const source = await outboundLint.readSource({
          text: params.message,
          payloadPath: params.messageFilePath,
          workspaceTmpRoot: context.workspace.tmpPath,
          stagingRoot: sessionStagingDir(context.workspace, context.sessionId),
        });
        if ("failure" in source) return source.failure;
        if (source.raw.trim().length === 0) {
          return {
            success: false,
            error: "Message cannot be empty",
          };
        }
        formattedMessage = unescapeNewlines(stripXmlTags(source.raw));
        lintSource = source;
      }

      // Fetch current message content and compare before editing
      try {
        const currentMessage = await context.platformAdapter.fetchMessage(
          context.channelId,
          params.messageId,
        );

        if (currentMessage && currentMessage.content === formattedMessage) {
          logger.info(
            "Edit-reply skipped: content unchanged for message {messageId}",
            {
              workspaceKey: context.workspace.key,
              channelId: context.channelId,
              messageId: params.messageId,
            },
          );

          return {
            success: false,
            error:
              "The edit content is the same as the current message content. No changes were made.",
          };
        }
      } catch {
        // fetchMessage failure should not block editing — proceed with the edit
      }

      // The check runs AFTER the unchanged-content short-circuit and OUTSIDE the
      // fetch try/catch: a fetch failure still reaches the checker, while a lint
      // failure is never swallowed.
      if (lintSource !== undefined && outboundLint) {
        const lint = await outboundLint.run(lintSource);
        if (!lint.ok) return lint.result;
      }

      // Edit message via platform adapter. Threading anchor: the reply's OWN
      // recorded anchor (`lastReplyAnchorMessageId` — the message it was
      // created as a reply to), falling back to the current resolved anchor.
      // This preserves the edited reply's original thread parent on Misskey's
      // delete-and-recreate: editing never rewrites thread topology.
      const result = await context.platformAdapter.editMessage(
        context.channelId,
        params.messageId,
        formattedMessage,
        context.lastReplyAnchorMessageId ?? context.replyToMessageId,
      );

      if (!result.success) {
        logger.error("Failed to edit reply via platform", {
          workspaceKey: context.workspace.key,
          channelId: context.channelId,
          messageId: params.messageId,
          error: result.error,
        });

        return {
          success: false,
          error: result.error ?? "Failed to edit reply",
        };
      }

      logger.info("Reply edited via skill for message {messageId} ({contentLength} chars)", {
        workspaceKey: context.workspace.key,
        channelId: context.channelId,
        messageId: params.messageId,
        contentLength: params.message.length,
      });

      return {
        success: true,
        data: {
          messageId: result.messageId,
          timestamp: new Date().toISOString(),
          nextAction: "You have done your job. EXIT IMMEDIATELY or you will be terminated.",
        },
      };
    } catch (error) {
      logger.error("Failed to edit reply", {
        error: error instanceof Error ? error.message : String(error),
        workspaceKey: context.workspace.key,
        channelId: context.channelId,
      });

      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  };

  /**
   * Handle get-message skill
   */
  handleGetMessage: SkillHandler = async (
    parameters: Record<string, unknown>,
    context: SkillContext,
  ): Promise<SkillResult> => {
    try {
      const params = parameters as unknown as GetMessageParams;

      // Use provided messageId or fall back to the session's last-sent text
      // reply, then to the last send-file-delivered message (so the agent can
      // re-inspect the file message it just sent without copying the ID).
      const messageId = params.messageId || context.lastSentMessageId ||
        context.lastFileMessageId;

      if (!messageId) {
        return {
          success: false,
          error: "Missing 'messageId' parameter and no message has been sent yet in this session.",
        };
      }

      // Fetch message from platform
      const message = await context.platformAdapter.fetchMessage(
        context.channelId,
        messageId,
      );

      if (!message) {
        return {
          success: false,
          error: `Message not found: ${messageId}`,
        };
      }

      // An email retrieval stages every owner-scoped attachment into THIS
      // calling session before the message is returned. Failure is explicit
      // and content-free; an unstaged/opaque reference is never reported as a
      // usable file.
      let preparedAttachments: Attachment[] | undefined;
      if (
        message.attachments?.some((attachment) => attachment.kind === "email-local")
      ) {
        const prepare = context.prepareEmailMessages;
        if (prepare === undefined) {
          return { success: false, error: "email_attachment_unavailable" };
        }
        try {
          const [prepared] = await prepare([message]);
          preparedAttachments = prepared.attachments;
        } catch {
          return { success: false, error: "email_attachment_unavailable" };
        }
      }

      return {
        success: true,
        data: {
          messageId: message.messageId,
          content: message.content,
          userId: message.userId,
          username: message.username,
          timestamp: message.timestamp.toISOString(),
          isBot: message.isBot,
          ...(preparedAttachments === undefined ? {} : { attachments: preparedAttachments }),
        },
      };
    } catch (error) {
      logger.error("Failed to get message", {
        error: error instanceof Error ? error.message : String(error),
        channelId: context.channelId,
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  };
}

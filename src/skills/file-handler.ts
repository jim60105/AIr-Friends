// src/skills/file-handler.ts

import { isAbsolute, resolve } from "node:path";
import { createLogger } from "@utils/logger.ts";
import { ErrorCode, SkillError } from "../types/errors.ts";
import { filesSentTotal } from "@utils/metrics.ts";
import type { SkillContext, SkillHandler, SkillResult } from "./types.ts";
import type { SendFilePayload } from "../types/platform.ts";
import type { SendFileSkillConfig } from "../types/config.ts";
import { isOutboundLintPlatform, stripXmlTags, unescapeNewlines } from "./reply-handler.ts";
import type { OutboundLint } from "./outbound-lint.ts";
import { convertOutboundImages } from "./outbound-image.ts";
import { sessionStagingDir } from "@core/session-staging.ts";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { isNotFoundError } from "../utils/fs-compat.ts";

const logger = createLogger("FileHandler");

/**
 * Escape a string for literal use inside a RegExp.
 */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class FileHandler {
  constructor(
    private readonly config: SendFileSkillConfig,
    private readonly outboundLint?: OutboundLint,
    private readonly convertImages: typeof convertOutboundImages = convertOutboundImages,
  ) {}

  handleSendFile: SkillHandler = async (
    parameters: Record<string, unknown>,
    context: SkillContext,
  ): Promise<SkillResult> => {
    // An email session's staged files are attachments of private correspondence:
    // their names and absolute paths never reach a diagnostic. Agent-facing error
    // text is unaffected (it is not a log or audit sink; the email audit
    // projection drops `skillResult.error`).
    const privateEmail = context.workspace?.components?.platform === "email";

    // 1. Check if skill is enabled
    if (!this.config.enabled) {
      return { success: false, error: "send-file skill is disabled" };
    }

    // 2. Validate parameters
    const filePaths = parameters.filePaths;
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      return {
        success: false,
        error: "Missing or invalid parameter: filePaths (must be a non-empty array)",
      };
    }
    if (filePaths.some((p) => typeof p !== "string" || p.trim() === "")) {
      return {
        success: false,
        error: "Invalid 'filePaths' parameter: every path must be a non-empty string",
      };
    }
    const caption = typeof parameters.caption === "string" ? parameters.caption : undefined;

    // 3. Batch count limit BEFORE reading any file bytes
    const maxFiles = this.config.maxFilesPerInvocation ?? 10;
    if (filePaths.length > maxFiles) {
      return {
        success: false,
        error:
          `Too many files: ${filePaths.length} exceeds the per-invocation limit of ${maxFiles}`,
      };
    }

    // 4. Preflight validation (all-or-nothing): every path is checked
    //    (traversal, boundary incl. symlink escape, extension) and stat'ed
    //    BEFORE any bytes are read.
    const validated: Array<{ filePath: string; fullPath: string }> = [];
    const maxFileSizeMb = this.config.maxFileSizeMb ?? 25;
    let totalBytes = 0;
    for (const filePath of filePaths) {
      // Path security validation (lexical)
      this.validateFilePath(filePath, context);

      // Extension whitelist check
      if (this.config.allowedExtensions && this.config.allowedExtensions.length > 0) {
        const ext = "." + filePath.split(".").pop()?.toLowerCase();
        if (!this.config.allowedExtensions.includes(ext)) {
          return {
            success: false,
            error: `File extension "${ext}" is not allowed. Allowed: ${
              this.config.allowedExtensions.join(", ")
            }`,
          };
        }
      }

      // Stat the file for size checks (no bytes read yet)
      const fullPath = resolve(context.workspace.path, filePath);
      let size: number;
      try {
        size = (await fsp.stat(fullPath)).size;
      } catch (error) {
        if (isNotFoundError(error)) {
          const guidance = await this.workspacePrefixGuidance(
            filePath,
            fullPath,
            context,
          );
          if (guidance) {
            return { success: false, code: "SKILL_FILE_PATH_WORKSPACE_PREFIXED", error: guidance };
          }
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (privateEmail) {
          logger.error("Failed to stat a staged attachment file", {
            code: "SKILL_ATTACHMENT_STAT_FAILED",
          });
        } else {
          logger.error("Failed to stat file {filePath}", { filePath: fullPath, error: msg });
        }
        return { success: false, error: `Failed to read file: ${msg}` };
      }

      // Per-file size limit
      const fileSizeMb = size / (1024 * 1024);
      if (maxFileSizeMb > 0 && fileSizeMb > maxFileSizeMb) {
        return {
          success: false,
          error: `File size ${fileSizeMb.toFixed(2)} MB exceeds limit of ${maxFileSizeMb} MB`,
        };
      }

      // Symlink-escape check: stat/readFile follow symlinks, so the REAL
      // path of the file must also be inside the workspace/agent-workspace
      // boundary — a workspace symlink pointing outside must not be sent.
      this.validateRealPath(fullPath, context);

      totalBytes += size;
      validated.push({ filePath, fullPath });
    }

    // 5. Aggregate batch size limit BEFORE reading any file bytes
    const maxTotalMb = this.config.maxTotalSizeMb ?? 50;
    const totalSizeMb = totalBytes / (1024 * 1024);
    if (maxTotalMb > 0 && totalSizeMb > maxTotalMb) {
      return {
        success: false,
        error: `Total file size ${
          totalSizeMb.toFixed(2)
        } MB exceeds batch limit of ${maxTotalMb} MB`,
      };
    }

    // 6. Caption content pipeline — identical to send-reply (strip XML tags,
    //    then unescape literal \n) so captions render like reply messages. It
    //    runs before any attachment byte is read, and the checked/staged file
    //    is authoritative over the posted caption.
    let comment = caption !== undefined ? unescapeNewlines(stripXmlTags(caption)) : undefined;
    if (
      this.outboundLint &&
      isOutboundLintPlatform(context) &&
      (caption !== undefined || parameters.captionFilePath !== undefined)
    ) {
      const source = await this.outboundLint.readSource({
        text: caption ?? "",
        payloadPath: parameters.captionFilePath,
        workspaceTmpRoot: context.workspace.tmpPath,
        stagingRoot: sessionStagingDir(context.workspace, context.sessionId),
      });
      if ("failure" in source) return source.failure;
      comment = unescapeNewlines(stripXmlTags(source.raw));
      if (comment.length > 0) {
        const lint = await this.outboundLint.run(source);
        if (!lint.ok) return lint.result;
      }
    }

    // 7. Read all files (still before any platform call — preflight all-or-nothing)
    let files: SendFilePayload[] = [];
    for (const { filePath, fullPath } of validated) {
      try {
        const fileContent = await fsp.readFile(fullPath);
        files.push({
          content: fileContent,
          fileName: filePath.split("/").pop() ?? filePath,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (privateEmail) {
          logger.error("Failed to read a staged attachment file", {
            code: "SKILL_ATTACHMENT_READ_FAILED",
          });
        } else {
          logger.error("Failed to read file {filePath}", { filePath: fullPath, error: msg });
        }
        return { success: false, error: `Failed to read file: ${msg}` };
      }
    }

    // 8. Discord and Misskey receive images as lossless WebP with their
    //    generation data preserved. Email attachments are sent as they are.
    const platform = context.platformAdapter.platform;
    if (platform === "discord" || platform === "misskey") {
      files = await this.convertImages(files, {
        maxFileBytes: maxFileSizeMb * 1024 * 1024,
        maxTotalBytes: maxTotalMb * 1024 * 1024,
      });
    }

    // 9. Send files via platform adapter
    const result = await context.platformAdapter.sendFile(
      context.channelId,
      files,
      {
        replyToMessageId: context.replyToMessageId,
        comment,
        // Host-assigned email operation context only; a send without it is refused by the
        // email adapter instead of being guessed. Non-email platforms ignore it.
        emailSend: context.emailSend,
      },
    );

    // Delivered file count: full success delivers the whole batch; a partial
    // failure (Misskey chat sends one message per file) delivers one file per
    // reported message ID.
    const deliveredCount = result.success ? files.length : (result.messageIds?.length ?? 0);

    if (deliveredCount === 0) {
      return {
        success: false,
        error: result.error ?? "Failed to send files",
        emailSubmission: result.emailSubmission,
      };
    }

    // 10. Update metrics (once per delivered file). Session response state
    //    (fileSent) is marked by the Skill API server per session.
    filesSentTotal.labels(context.workspace.components.platform).inc(deliveredCount);

    if (privateEmail) {
      // Email attachment names are private metadata: report the delivery count only.
      logger.info("Email attachments delivered via skill ({deliveredCount} delivered)", {
        deliveredCount,
        filesCount: files.length,
      });
    } else {
      logger.info("Files sent via skill: {fileNames} ({deliveredCount} delivered)", {
        workspaceKey: context.workspace.key,
        channelId: context.channelId,
        fileNames: files.map((f) => f.fileName).join(", "),
        deliveredCount,
        messageIds: result.messageIds?.join(","),
      });
    }

    if (!result.success) {
      // Partial delivery: report the platform error alongside the delivered IDs
      // so the agent sees what reached the platform.
      return {
        success: false,
        error: result.error ?? "Failed to send files (partial delivery)",
        data: {
          messageIds: result.messageIds,
          messageId: result.messageId,
          filesCount: deliveredCount,
        },
        emailSubmission: result.emailSubmission,
      };
    }

    return {
      success: true,
      data: {
        messageIds: result.messageIds,
        messageId: result.messageId ?? result.messageIds?.[result.messageIds.length - 1],
        filesCount: deliveredCount,
        nextAction:
          "If your text reply is still pending, send it now with send-reply — then EXIT IMMEDIATELY.",
      },
      emailSubmission: result.emailSubmission,
    };
  };

  /**
   * Self-referential workspace-prefix detection: the agent passed a
   * workspace-prefixed path (e.g. "data/workspaces/discord/123/out.png") from
   * inside that same workspace — the classic double-join after reading
   * absolute paths from logs. Triggered ONLY when: the input was RELATIVE,
   * the resolved path is inside the workspace boundary, stat failed with
   * ENOENT, and the workspace-relative resolution contains a segment-boundary
   * match of the workspace key ("discord/123/") — never a loose substring.
   *
   * Returns a self-contained guidance error, or null when the signature does
   * not match (the caller then falls back to the plain stat-failure error).
   */
  private async workspacePrefixGuidance(
    filePath: string,
    fullPath: string,
    context: SkillContext,
  ): Promise<string | null> {
    const wasRelative = !isAbsolute(filePath);
    if (!wasRelative) return null;

    const rootPrefix = resolve(context.workspace.path) + "/";
    if (!fullPath.startsWith(rootPrefix)) return null;

    const relFromRoot = fullPath.slice(rootPrefix.length);
    const keyToken = `${context.workspace.key}/`;
    const keyRe = new RegExp(`(^|/)${escapeRegExp(context.workspace.key)}/`);
    // Use exec() so the candidate is derived from the boundary-valid occurrence
    // itself — a raw indexOf() could select an earlier occurrence embedded inside
    // another segment (e.g. "baddiscord/123/.../discord/123/out.png").
    const match = keyRe.exec(relFromRoot);
    if (!match) return null;

    const keyStart = match.index + (match[1] ?? "").length;
    const candidate = relFromRoot.slice(keyStart + keyToken.length);

    const candidateExists = await pathExists(resolve(context.workspace.path, candidate));
    const didYouMean = candidateExists
      ? ` Did you mean --file-paths "${candidate}"?`
      : " Re-check the file path relative to the workspace root.";

    return (
      `--file-paths "${filePath}" resolves to ${fullPath} — it already contains the workspace ` +
      `path and was joined to the workspace root again. File paths must be RELATIVE to the ` +
      `workspace root (${context.workspace.path}), which is your working directory.` +
      didYouMean +
      " Absolute paths inside the workspace are also accepted."
    );
  }

  /**
   * Check that the REAL path of a file (after symlink resolution) is inside the
   * workspace or agent-workspace boundary. Lexical prefix checks are not enough:
   * stat/readFile follow symlinks, so a workspace symlink pointing outside
   * (e.g. `workspace/leak.pdf -> /etc/passwd`) must be rejected.
   */
  private validateRealPath(fullPath: string, context: SkillContext): void {
    let realPath: string;
    try {
      realPath = fs.realpathSync(fullPath);
    } catch {
      // File existence is validated by the earlier stat; a realPath failure here
      // (e.g. a broken symlink) is treated as an out-of-bounds/read failure.
      throw new SkillError(
        ErrorCode.SKILL_INVALID_PARAMS,
        "File path must be within workspace or agent-workspace boundary",
      );
    }

    const isWithin = (base: string): boolean => {
      let realBase: string;
      try {
        realBase = fs.realpathSync(base);
      } catch {
        return false;
      }
      return realPath === realBase || realPath.startsWith(realBase + "/");
    };

    if (
      !isWithin(context.workspace.path) &&
      !(context.agentWorkspacePath && isWithin(context.agentWorkspacePath))
    ) {
      throw new SkillError(
        ErrorCode.SKILL_INVALID_PARAMS,
        "File path must be within workspace or agent-workspace boundary",
      );
    }
  }

  private validateFilePath(filePath: string, context: SkillContext): void {
    if (filePath.includes("..")) {
      throw new SkillError(ErrorCode.SKILL_INVALID_PARAMS, "Path traversal not allowed");
    }

    const resolved = resolve(context.workspace.path, filePath);
    const workspacePrefix = resolve(context.workspace.path) + "/";
    const inWorkspace = resolved.startsWith(workspacePrefix);

    let inAgentWorkspace = false;
    if (context.agentWorkspacePath) {
      const agentPrefix = resolve(context.agentWorkspacePath) + "/";
      inAgentWorkspace = resolved.startsWith(agentPrefix);
    }

    if (!inWorkspace && !inAgentWorkspace) {
      throw new SkillError(
        ErrorCode.SKILL_INVALID_PARAMS,
        "File path must be within workspace or agent-workspace boundary",
      );
    }
  }
}

/**
 * Check whether a file exists (true on any successful stat, false on failure).
 */
async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

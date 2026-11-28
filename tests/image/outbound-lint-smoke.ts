// tests/image/outbound-lint-smoke.ts
//
// Final-image acceptance for the protected outbound-lint installation. The
// image smoke script mounts this file at /app/.outbound-lint-smoke.ts and runs
// it with `bun --no-env-file`, so every import below resolves from /app.
//
// It exercises the production AgentCore, its workspace manager, the real
// SkillRegistry and a recording Discord adapter. No Skill API listener and no
// external agent is started: the Skill API session fabrication stays in the
// dedicated integration suites.

import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentCore } from "@core/agent-core.ts";
import { sessionStagingDir } from "@core/session-staging.ts";
import type { SkillContext } from "@skills/types.ts";
import {
  OUTBOUND_LINT_REJECTED,
  OUTBOUND_PAYLOAD_INVALID,
  resolveBuiltinOutboundLintChecks,
} from "@skills/outbound-lint.ts";
import type { PlatformAdapter } from "../../src/platforms/platform-adapter.ts";
import type { Config } from "../../src/types/config.ts";
import type { WorkspaceInfo } from "../../src/types/workspace.ts";

class RecordingDiscordAdapter {
  readonly platform = "discord" as const;
  readonly capabilities = {
    canFetchHistory: true,
    canSearchMessages: false,
    supportsDm: true,
    supportsGuild: true,
    supportsReactions: true,
    maxMessageLength: 2_000,
  };
  readonly replies: string[] = [];

  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): Promise<void> {
    return Promise.resolve();
  }
  onEvent(): void {}
  offEvent(): void {}
  getConnectionStatus() {
    return { state: "connected" as const, reconnectAttempts: 0 };
  }
  getUsername(userId: string): Promise<string> {
    return Promise.resolve(`user_${userId}`);
  }
  isSelf(): boolean {
    return false;
  }
  fetchRecentMessages(): Promise<never[]> {
    return Promise.resolve([]);
  }
  fetchMessage(): Promise<null> {
    return Promise.resolve(null);
  }
  sendReply(_channelId: string, content: string) {
    this.replies.push(content);
    return Promise.resolve({ success: true, messageId: `smoke-${this.replies.length}` });
  }
  editMessage(_channelId: string, messageId: string, content: string) {
    this.replies.push(content);
    return Promise.resolve({ success: true, messageId });
  }
  sendFile() {
    return Promise.resolve({ success: false, error: "not used by this harness" });
  }
}

function createConfig(root: string): Config {
  return {
    platforms: {
      discord: { token: "smoke", enabled: false },
      misskey: { host: "smoke.invalid", token: "smoke", enabled: false },
    },
    agent: {
      model: "smoke",
      systemPromptPath: join(root, "system_reply.md"),
      tokenLimit: 20_000,
      defaultAgentType: "opencode",
      skillsDir: "/home/air/.agents/skills",
    },
    memory: {
      recentMessageLimit: 20,
      workingTierLimit: 20,
    },
    workspace: {
      repoPath: root,
      workspacesDir: "workspaces",
    },
    logging: { level: "FATAL" },
    replyPolicy: "all",
    channels: [],
  };
}

function serializedBytes(result: unknown): number {
  return Buffer.byteLength(
    `${JSON.stringify({ ...(result as Record<string, unknown>), statusCode: 400 })}\n`,
    "utf8",
  );
}

async function main(): Promise<void> {
  const root = await fsp.mkdtemp(join(tmpdir(), "outbound-lint-smoke-"));
  const plan = resolveBuiltinOutboundLintChecks();
  assert.notEqual(plan, null, "the protected built-in plan resolves in the stock image");
  assert.equal(plan?.length, 3);

  await fsp.writeFile(join(root, "system_reply.md"), "You are a smoke-test assistant.");
  const core = new AgentCore(createConfig(root));
  const adapter = new RecordingDiscordAdapter();
  try {
    const workspace: WorkspaceInfo = await core.getWorkspaceManager().getOrCreateWorkspace({
      platform: "discord",
      channelId: "smoke-channel",
      userId: "smoke-user",
      messageId: "smoke-trigger",
      isDm: false,
      guildId: "smoke-guild",
      content: "",
      timestamp: new Date(),
    });
    await fsp.mkdir(workspace.tmpPath, { recursive: true });
    const sessionId = "smoke-session";
    const stagingDir = sessionStagingDir(workspace, sessionId);
    await fsp.mkdir(stagingDir, { recursive: true });
    const context: SkillContext = {
      workspace,
      platformAdapter: adapter as unknown as PlatformAdapter,
      channelId: "smoke-channel",
      userId: "smoke-user",
      sessionId,
    };

    let sequence = 0;
    const stage = async (bytes: string | Buffer): Promise<string> => {
      sequence += 1;
      const path = join(stagingDir, `draft-${sequence}.md`);
      await fsp.writeFile(path, bytes);
      return path;
    };
    const send = (payloadPath: string, acceptReview = false) =>
      core.getSkillRegistry().executeSkill(
        "send-reply",
        {
          message: "posted field ignored by lint",
          messageFilePath: payloadPath,
          ...(acceptReview ? { acceptReview: true } : {}),
        },
        context,
      );

    const rejections: Array<[label: string, draft: string]> = [
      ["writing-style-guideline", "這是一段文字 — 測試。"],
      ["chinese-content-writing-guideline", "您"],
      ["chinese-traditional-conversion", "這次補不了了"],
    ];
    let styleDraftPath = "";
    for (const [label, draft] of rejections) {
      const before = adapter.replies.length;
      const draftPath = await stage(draft);
      if (label === "writing-style-guideline") styleDraftPath = draftPath;
      const result = await send(draftPath);
      assert.equal(result.success, false, `${label} rejects`);
      assert.equal(result.code, OUTBOUND_LINT_REJECTED, `${label} typed rejection`);
      const diagnostic = String((result.data as Record<string, unknown>).diagnostic ?? "");
      assert.match(diagnostic, new RegExp(`\\[${label}\\]`), `${label} label present`);
      assert.equal(diagnostic.includes(workspace.tmpPath), false, "no absolute payload path");
      assert.equal(adapter.replies.length, before, `${label} performs no platform write`);
      assert.ok(serializedBytes(result) <= 768, `${label} rejection fits 768 bytes`);
    }

    // Correct the rejected style draft in the SAME request session and retry
    // the same staged path; the corrected delivery lands without acceptance.
    await fsp.writeFile(styleDraftPath, "這是一段乾淨的文字。");
    const corrected = await send(styleDraftPath);
    assert.equal(corrected.success, true, "corrected style draft delivers");
    assert.equal(adapter.replies.at(-1), "這是一段乾淨的文字。");

    // Converter review: the rejection names the acknowledgement, and the same
    // staged file then delivers once the agent acknowledges the review.
    const reviewDraft = await stage("這次補不了了");
    const review = await send(reviewDraft);
    assert.equal(review.success, false);
    assert.equal(review.code, OUTBOUND_LINT_REJECTED);
    const reviewDiagnostic = String(
      (review.data as Record<string, unknown>).diagnostic ?? "",
    );
    assert.match(reviewDiagnostic, /--accept-review/, "review rejection names acknowledgement");
    const accepted = await send(reviewDraft, true);
    assert.equal(accepted.success, true, "acknowledged review delivers");
    assert.equal(adapter.replies.at(-1), "這次補不了了");

    // Invalid UTF-8 is refused before any checker launches or delivery occurs.
    const beforeInvalid = adapter.replies.length;
    const invalid = await send(await stage(Buffer.from([0xff, 0xfe, 0xfd])));
    assert.equal(invalid.success, false);
    assert.equal(invalid.code, OUTBOUND_PAYLOAD_INVALID);
    assert.equal(adapter.replies.length, beforeInvalid);

    // A deterministically convertible draft passes and is delivered unchanged:
    // the converter checks without rewriting the staged file.
    const convertibleDraft = "这个软件很好用。";
    const convertible = await send(await stage(convertibleDraft));
    assert.equal(convertible.success, true, "only deterministic conversions pass");
    assert.equal(adapter.replies.at(-1), convertibleDraft);
  } finally {
    await core.shutdown();
    await fsp.rm(root, { recursive: true, force: true });
  }
}

await main();
